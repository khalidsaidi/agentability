import { createHash } from "node:crypto";
import { FieldPath, getFirestore, Timestamp, type QueryDocumentSnapshot } from "firebase-admin/firestore";
import { defineSecret, defineString } from "firebase-functions/params";
import { logger } from "firebase-functions/v2";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import webpush, { type PushSubscription } from "web-push";
import { z } from "zod";
import { apnsConfigured, isApnsToken, sendApns, type ApnsDevice } from "./apns";

const region = "us-central1";
const origin = "https://agentability.org";
const serviceAccount = "site-check@agentability-prod-jenfjn.iam.gserviceaccount.com";
const publicKey = defineString("AGENTABILITY_PUSH_PUBLIC_KEY");
const subject = defineString("AGENTABILITY_PUSH_SUBJECT");
const privateKey = defineSecret("AGENTABILITY_PUSH_PRIVATE_KEY");
// The iOS app receives the same alerts through APNs (apns.ts reads these from the environment).
// Until all three are set, the app's registrations are refused with HTTP 503.
defineString("APNS_TEAM_ID", { default: "" });
defineString("APNS_KEY_ID", { default: "" });
const apnsPrivateKey = defineSecret("APNS_PRIVATE_KEY");
const bundleId = "com.agentability.app";
const topics = ["fieldtest", "index"] as const;
const topicSchema = z.enum(topics);
type Topic = z.infer<typeof topicSchema>;
const labels: Record<Topic, { title: string; body: string }> = {
  fieldtest: { title: "A new Agent Field Test is out", body: "Read today's errands, results and transcripts." },
  index: { title: "The AI-Readiness Index has been updated", body: "See the latest scores and site reports." },
};

function providerEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return false;
    if (url.hostname === "fcm.googleapis.com") return /^\/(?:fcm\/send|wp)\/[\w:-]+$/.test(url.pathname);
    return ["updates.push.services.mozilla.com", "web.push.apple.com"].includes(url.hostname) && url.pathname.length > 1;
  } catch {
    return false;
  }
}

const action = z.enum(["subscribe", "unsubscribe"]);
const preferences = z.array(topicSchema).max(topics.length);
// A browser sends its Web Push subscription; the iOS app sends its APNs device token.
const inputSchema = z.union([
  z.object({
    action,
    subscription: z.object({
      endpoint: z.string().max(2048).refine(providerEndpoint),
      keys: z.object({ p256dh: z.string().regex(/^B[A-Za-z0-9_-]{86}$/), auth: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
    }),
    topics: preferences,
  }),
  z.object({
    action,
    apns: z.object({
      token: z.string().refine(isApnsToken).transform((token) => token.toLowerCase()),
      bundleId: z.literal(bundleId),
      environment: z.enum(["production", "development"]),
    }),
    topics: preferences,
  }),
]);

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export const pushSubscription = onRequest({ region, serviceAccount, maxInstances: 2, invoker: "public", secrets: [apnsPrivateKey] }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (req.method === "GET") {
    res.json({ publicKey: publicKey.value() });
    return;
  }
  if (req.method !== "POST") {
    res.set("Allow", "GET, POST").sendStatus(405);
    return;
  }
  if (req.get("origin") !== origin) {
    res.sendStatus(403);
    return;
  }
  const token = req.get("authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  const input = req.rawBody.length <= 4096 && inputSchema.safeParse(req.body);
  if (!token || !input || !input.success || (input.data.action === "subscribe" && !input.data.topics.length)) {
    res.sendStatus(400);
    return;
  }
  const { action, topics: preferences } = input.data;
  // Web records are keyed by endpoint, iOS records by device token.
  const [device, key] = "apns" in input.data
    ? [{ apns: input.data.apns }, `apns:${input.data.apns.token}`]
    : [{ subscription: input.data.subscription }, input.data.subscription.endpoint];
  if ("apns" in device && action === "subscribe" && !apnsConfigured()) {
    // Never keep a device that could not be notified.
    res.status(503).json({ error: "Notifications for the iOS app are not set up on the server yet." });
    return;
  }
  const tokenHash = digest(token);
  const db = getFirestore();
  const ref = db.collection("pushSubscriptions").doc(digest(key));
  const allowed = await db.runTransaction(async (tx) => {
    const existing = await tx.get(ref);
    if (existing.exists && existing.get("tokenHash") !== tokenHash) return false;
    if (action === "unsubscribe") {
      if (existing.exists) tx.delete(ref);
    } else {
      tx.set(ref, { ...device, topics: [...new Set(preferences)], tokenHash, updatedAt: Timestamp.now() });
    }
    return true;
  });
  res.sendStatus(allowed ? 204 : 403);
});

const feedItem = z.object({ id: z.string().min(10).max(32), url: z.string().max(32) });
const feedSchema = z.object({ fieldtest: feedItem.nullable(), index: feedItem.nullable() });

function validPublishedItem(topic: Topic, id: string, path: string): boolean {
  if (topic === "fieldtest") return /^\d{4}-\d{2}-\d{2}$/.test(id) && path === `/fieldtest/${id}/`;
  return Number.isFinite(Date.parse(id)) && path === "/ai-index/";
}

// The deploy jobs publish the feed with the new site. Only a change on live
// Hosting creates a Firestore record, so failed deployments never send alerts.
export const watchPublishedUpdates = onSchedule({ schedule: "every 60 minutes", region, serviceAccount, maxInstances: 1 }, async () => {
  const response = await fetch(`${origin}/_app/push-feed.json`, { signal: AbortSignal.timeout(10_000) });
  if (response.status === 404) return; // Functions can be deployed ahead of Hosting.
  if (!response.ok) throw new Error(`Push feed returned HTTP ${response.status}`);
  const feed = feedSchema.parse(await response.json());
  const db = getFirestore();
  const state = db.collection("config").doc("pushFeed");
  await db.runTransaction(async (tx) => {
    const previous = await tx.get(state);
    for (const topic of topics) {
      const item = feed[topic];
      if (!item || !validPublishedItem(topic, item.id, item.url)) continue;
      const last = previous.get(topic) as string | undefined;
      if (last && Date.parse(item.id) <= Date.parse(last)) continue;
      tx.set(state, { [topic]: item.id }, { merge: true });
      if (!last) continue; // Establish a baseline without replaying existing content.
      tx.create(db.collection("pushEvents").doc(`${topic}-${digest(item.id)}`), {
        topic, url: item.url, publishedId: item.id,
        expiresAt: Timestamp.fromMillis(Date.now() + 2 * 86_400_000),
      });
    }
  });
});

export const notifyPublishedUpdate = onDocumentCreated({
  document: "pushEvents/{eventId}", region, serviceAccount, maxInstances: 1, timeoutSeconds: 540, secrets: [privateKey, apnsPrivateKey],
}, async (event) => {
  const item = event.data?.data();
  const topic = topicSchema.safeParse(item?.topic);
  if (!topic.success || typeof item?.url !== "string" || typeof item.publishedId !== "string" || !validPublishedItem(topic.data, item.publishedId, item.url)) return;
  const message = { ...labels[topic.data], url: item.url, tag: event.params.eventId };
  const payload = JSON.stringify(message);
  const vapidDetails = { subject: subject.value(), publicKey: publicKey.value(), privateKey: privateKey.value() };
  const db = getFirestore();
  let query = db.collection("pushSubscriptions").where("topics", "array-contains", topic.data);
  // Admin-created delivery checks can target a single enrolled test endpoint.
  if (item.targetSubscription !== undefined) {
    if (typeof item.targetSubscription !== "string" || !/^[a-f0-9]{64}$/.test(item.targetSubscription)) return;
    query = query.where(FieldPath.documentId(), "==", item.targetSubscription);
  }
  query = query.orderBy(FieldPath.documentId()).limit(100);
  let batch = await query.get();
  let sent = 0;
  let expired = 0;
  let failed = 0;
  let apnsFailure = "";
  // A concurrent preference update or resubscription may have replaced this record.
  async function prune(doc: QueryDocumentSnapshot): Promise<void> {
    try { await doc.ref.delete({ lastUpdateTime: doc.updateTime }); expired++; }
    catch { failed++; }
  }
  async function deliver(doc: QueryDocumentSnapshot): Promise<void> {
    try {
      const apns = doc.get("apns") as ApnsDevice | undefined;
      if (apns) {
        if (!isApnsToken(apns.token) || apns.bundleId !== bundleId) { failed++; return; }
        const result = await sendApns(apns, message);
        if (result.ok) sent++;
        else if (result.gone) await prune(doc);
        else { failed++; apnsFailure ||= `${result.status} ${result.reason}`; }
        return;
      }
      const subscription = doc.get("subscription") as PushSubscription;
      if (!providerEndpoint(subscription.endpoint)) { failed++; return; }
      await webpush.sendNotification(subscription, payload, { vapidDetails, TTL: 3600, timeout: 5000 });
      sent++;
    } catch (error) {
      if (error instanceof webpush.WebPushError && (error.statusCode === 404 || error.statusCode === 410)) {
        await prune(doc);
      } else {
        failed++;
      }
    }
  }
  while (!batch.empty) {
    for (let i = 0; i < batch.docs.length; i += 20) {
      await Promise.all(batch.docs.slice(i, i + 20).map(deliver));
    }
    if (batch.size < 100) break;
    batch = await query.startAfter(batch.docs.at(-1)!).get();
  }
  logger.info("Publication notifications processed", { event: event.params.eventId, sent, expired, failed, ...(apnsFailure ? { apnsFailure } : {}) });
});

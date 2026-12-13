// A cookieless page-view counter of our own. Each page sends one beacon to POST /api/hit with
// its path and the referring site's hostname. We keep only daily totals: no cookies, no IP
// address, no visitor ID, nothing that identifies a person. It counts the visits Google
// Analytics misses (it runs only for visitors who allow it).
//
// Totals live in Firestore at visits/{YYYY-MM-DD}_{shard}, ten shards a day so a traffic
// spike doesn't hit one document's write limit. Read them with functions/scripts/visits.ts.
import { onRequest } from "firebase-functions/v2/https";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PROJECT = "agentability-prod-jenfjn";
const SHARDS = 10;
const ALLOWED_ORIGINS = new Set(["https://agentability.org", "https://www.agentability.org"]);
// Crawlers, link previews and headless browsers rarely run the beacon, but some do.
const BOT_UA = /bot|crawl|spider|slurp|headless|preview|lighthouse|pagespeed|monitor|python|curl|wget|httpclient|okhttp/i;

export function cleanPath(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const path = input.split(/[?#]/)[0];
  if (path.length === 0 || path.length > 200 || !/^\/[A-Za-z0-9\-._~/%]*$/.test(path)) return null;
  return path;
}

export function cleanReferrer(input: unknown, ownHost = "agentability.org"): string | null {
  if (typeof input !== "string" || !input) return null;
  try {
    const host = new URL(input).hostname.toLowerCase().replace(/^www\./, "");
    if (!host || host.length > 100 || host === ownHost) return null;
    return host;
  } catch {
    return null;
  }
}

function parseBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === "object" && !Buffer.isBuffer(body)) return body as Record<string, unknown>;
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : typeof body === "string" ? body : "";
  try {
    const parsed = JSON.parse(text.slice(0, 2000));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export const hit = onRequest(
  {
    region: "us-central1",
    maxInstances: 2,
    concurrency: 80,
    memory: "256MiB",
    timeoutSeconds: 10,
    serviceAccount: `site-check@${PROJECT}.iam.gserviceaccount.com`,
    invoker: "public",
  },
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    // Only pages on this site count; anything else gets the same empty answer.
    const origin = req.get("origin") ?? "";
    if (req.method !== "POST" || (origin && !ALLOWED_ORIGINS.has(origin)) || BOT_UA.test(req.get("user-agent") ?? "")) {
      res.status(204).end();
      return;
    }
    const body = parseBody(req.body);
    const path = cleanPath(body.p);
    if (!path) {
      res.status(204).end();
      return;
    }
    const ref = cleanReferrer(body.r);
    const day = new Date().toISOString().slice(0, 10);
    const shard = Math.floor(Math.random() * SHARDS);
    try {
      // set() with merge takes map keys literally, so paths and hostnames need no escaping.
      await getFirestore()
        .collection("visits")
        .doc(`${day}_${shard}`)
        .set(
          { day, total: FieldValue.increment(1), paths: { [path]: FieldValue.increment(1) }, ...(ref ? { refs: { [ref]: FieldValue.increment(1) } } : {}) },
          { merge: true }
        );
    } catch {
      /* a lost count is better than a failing page */
    }
    res.status(204).end();
  }
);

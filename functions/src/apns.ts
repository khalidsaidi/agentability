// Sends alert notifications through Apple Push Notification service (APNs) with token-based auth.
// Dependency-free: Node's http2 and crypto only. The iOS app registers its device token through
// the same /api/push endpoint as browsers (functions/src/push.ts).
//
// Environment (declared as params and a secret in push.ts):
//   APNS_TEAM_ID      Apple Developer Team ID (10 characters)
//   APNS_KEY_ID       Key ID of the APNs auth key (.p8) created in the Apple Developer account
//   APNS_PRIVATE_KEY  Contents of that .p8 file (PEM; "\n" escapes are accepted)
import crypto from "node:crypto";
import http2 from "node:http2";

export type ApnsEnvironment = "production" | "development";
export interface ApnsDevice { token: string; bundleId: string; environment: ApnsEnvironment }
export interface ApnsMessage { title: string; body: string; url?: string; tag?: string }
/** `gone` means the token is dead and the record should be deleted. */
export interface ApnsResult { ok: boolean; status: number; reason: string; gone: boolean }

const HOSTS: Record<ApnsEnvironment, string> = { production: "https://api.push.apple.com", development: "https://api.sandbox.push.apple.com" };
const TOKEN_TTL_MS = 50 * 60 * 1000; // Apple rejects provider tokens older than 60 minutes
let cachedJwt: { value: string; issuedAt: number; keyId: string } | null = null;

function settings(): { teamId: string; keyId: string; privateKey: string } | null {
  const teamId = process.env.APNS_TEAM_ID;
  const keyId = process.env.APNS_KEY_ID;
  const privateKey = (process.env.APNS_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  return teamId && keyId && privateKey ? { teamId, keyId, privateKey } : null;
}

export function apnsConfigured(): boolean {
  return settings() !== null;
}

export function isApnsToken(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64,200}$/i.test(value);
}

function providerToken(now = Date.now()): string {
  const s = settings();
  if (!s) throw new Error("APNs is not configured");
  if (cachedJwt && cachedJwt.keyId === s.keyId && now - cachedJwt.issuedAt < TOKEN_TTL_MS) return cachedJwt.value;
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const unsigned = `${encode({ alg: "ES256", kid: s.keyId })}.${encode({ iss: s.teamId, iat: Math.floor(now / 1000) })}`;
  const signature = crypto.sign("sha256", Buffer.from(unsigned), { key: s.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  cachedJwt = { value: `${unsigned}.${signature}`, issuedAt: now, keyId: s.keyId };
  return cachedJwt.value;
}

export function sendApns(device: ApnsDevice, message: ApnsMessage): Promise<ApnsResult> {
  return new Promise((resolve) => {
    let jwt: string;
    try {
      jwt = providerToken();
    } catch (error) {
      resolve({ ok: false, status: 0, reason: error instanceof Error ? error.message : String(error), gone: false });
      return;
    }
    const aps: Record<string, unknown> = { alert: { title: message.title, body: message.body }, sound: "default" };
    if (message.tag) aps["thread-id"] = String(message.tag);
    const payload = JSON.stringify({ aps, url: message.url || "/" });

    const session = http2.connect(HOSTS[device.environment === "development" ? "development" : "production"]);
    let settled = false;
    const finish = (result: ApnsResult) => {
      if (settled) return;
      settled = true;
      session.close();
      resolve(result);
    };
    session.on("error", (error) => finish({ ok: false, status: 0, reason: error.message, gone: false }));
    const request = session.request({
      ":method": "POST",
      ":path": `/3/device/${device.token}`,
      authorization: `bearer ${jwt}`,
      "apns-topic": device.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + 24 * 60 * 60),
      ...(message.tag ? { "apns-collapse-id": String(message.tag).slice(0, 64) } : {}),
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    });
    let status = 0;
    let body = "";
    request.setEncoding("utf8");
    request.setTimeout(15000, () => { request.close(http2.constants.NGHTTP2_CANCEL); finish({ ok: false, status: 0, reason: "timeout", gone: false }); });
    request.on("response", (headers) => { status = Number(headers[":status"]); });
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("error", (error) => finish({ ok: false, status, reason: error.message, gone: false }));
    request.on("end", () => {
      let reason = "";
      try { reason = body ? String(JSON.parse(body).reason || "") : ""; } catch { reason = body.slice(0, 120); }
      // 410 Unregistered, or a token that can never work for this app.
      const gone = status === 410 || (status === 400 && (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic"));
      if (status === 403 && reason === "ExpiredProviderToken") cachedJwt = null;
      finish({ ok: status === 200, status, reason, gone });
    });
    request.end(payload);
  });
}

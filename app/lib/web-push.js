/**
 * Zero-dependency Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) using
 * Node 22 built-in node:crypto and fetch.
 *
 * VAPID keypair is auto-generated on first use and persisted at
 * <dataDir>/private/vapid.json (mode 0600).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "./queue.js";
import { listPushSubscriptions, markPushSubscriptionResult, deletePushSubscription } from "./db.js";

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const fromB64u = (str) => Buffer.from(String(str || ""), "base64url");

export function vapidPath(dataDir = getDataDir()) {
  return path.join(dataDir, "private", "vapid.json");
}

export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pubJwk = publicKey.export({ format: "jwk" });
  const privJwk = privateKey.export({ format: "jwk" });
  const x = fromB64u(pubJwk.x);
  const y = fromB64u(pubJwk.y);
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  return {
    publicKey: b64u(uncompressed),
    privateJwk: privJwk,
    publicJwk: pubJwk,
  };
}

export function getOrCreateVapidKeys(dataDir = getDataDir()) {
  const file = vapidPath(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed.publicKey === "string" && parsed.privateJwk) return parsed;
  } catch {
    /* generate below */
  }
  const keys = generateVapidKeys();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(keys, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  return keys;
}

export function buildVapidAuthHeader({ endpoint, subject, keys, nowSec = Math.floor(Date.now() / 1000) }) {
  const u = new URL(endpoint);
  const aud = `${u.protocol}//${u.host}`;
  const header = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64u(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject || "mailto:autofix@localhost" }));
  const input = `${header}.${claims}`;
  const privKey = crypto.createPrivateKey({ key: keys.privateJwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(input, "utf8"), { key: privKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${input}.${b64u(sig)}, k=${keys.publicKey}`;
}

/**
 * RFC 8291 aes128gcm content encryption for a single Web Push payload.
 * Returns raw encrypted body bytes ready for HTTP POST with Content-Encoding: aes128gcm.
 */
export function encryptPayload(payload, { p256dh, auth }, { salt, ecdh } = {}) {
  const uaPub = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  if (uaPub.length !== 65 || uaPub[0] !== 0x04) throw new Error("invalid p256dh public key");
  if (authSecret.length !== 16) throw new Error("invalid auth secret");

  const localEcdh = ecdh || crypto.createECDH("prime256v1");
  if (!ecdh) localEcdh.generateKeys();
  const asPub = localEcdh.getPublicKey(null, "uncompressed");
  const ecdhSecret = localEcdh.computeSecret(uaPub);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));

  const useSalt = salt ? Buffer.from(salt) : crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, useSalt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, useSalt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  const plain = Buffer.concat([Buffer.from(String(payload ?? ""), "utf8"), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + 65);
  useSalt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(65, 20);
  asPub.copy(header, 21);
  return Buffer.concat([header, encrypted, tag]);
}

export function isValidSubscription(sub) {
  if (!sub || typeof sub !== "object") return false;
  try {
    const u = new URL(String(sub.endpoint || ""));
    if (u.protocol !== "https:" && !(u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname))) return false;
  } catch {
    return false;
  }
  const keys = sub.keys || {};
  const p256dh = fromB64u(keys.p256dh || sub.p256dh || "");
  const auth = fromB64u(keys.auth || sub.auth || "");
  return p256dh.length === 65 && p256dh[0] === 0x04 && auth.length === 16;
}

export async function sendPush(sub, notification, { dataDir = getDataDir(), subject, fetchImpl = fetch } = {}) {
  const keys = getOrCreateVapidKeys(dataDir);
  const body = encryptPayload(JSON.stringify(notification), { p256dh: sub.p256dh, auth: sub.auth });
  const authHeader = buildVapidAuthHeader({
    endpoint: sub.endpoint,
    subject: subject || process.env.OPS_VAPID_SUBJECT || "mailto:autofix@heimcloud.local",
    keys,
  });
  const res = await fetchImpl(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: notification.urgency || "high",
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404 || res.status === 410) {
    return { ok: false, expired: true, status: res.status };
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    return { ok: false, expired: false, status: res.status, error: `HTTP ${res.status}${txt ? `: ${txt.slice(0, 120)}` : ""}` };
  }
  return { ok: true, status: res.status };
}

/** Fire-and-forget broadcast to all active PWA subscriptions. Never throws. */
export async function notifyAll(notification, opts = {}) {
  if (process.env.OPS_DISABLE_PUSH === "1") return { sent: 0, failed: 0, expired: 0 };
  let subs = [];
  try {
    subs = listPushSubscriptions();
  } catch {
    return { sent: 0, failed: 0, expired: 0 };
  }
  let sent = 0;
  let failed = 0;
  let expired = 0;
  for (const sub of subs) {
    try {
      const r = await sendPush(sub, notification, opts);
      if (r.ok) {
        sent += 1;
        markPushSubscriptionResult(sub.id, null);
      } else if (r.expired) {
        expired += 1;
        deletePushSubscription(sub.id);
      } else {
        failed += 1;
        markPushSubscriptionResult(sub.id, r.error || `HTTP ${r.status}`);
      }
    } catch (err) {
      failed += 1;
      markPushSubscriptionResult(sub.id, String(err && err.message ? err.message : err).slice(0, 200));
    }
  }
  return { sent, failed, expired };
}

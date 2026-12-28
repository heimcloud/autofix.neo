import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const testTmp = fs.mkdtempSync(path.join(os.tmpdir(), "neo-web-push-test-"));
process.env.OPS_DATA_DIR = testTmp;
process.env.OPS_DB_PATH = path.join(testTmp, "ops.sqlite");

const {
  getOrCreateVapidKeys,
  buildVapidAuthHeader,
  encryptPayload,
  notifyAll,
} = await import("../lib/web-push.js");
const { upsertPushSubscription, listPushSubscriptions, deletePushSubscription } = await import("../lib/db.js");

function decryptAes128Gcm(encryptedBuf, uaEcdh, authSecret) {
  const salt = encryptedBuf.subarray(0, 16);
  const rs = encryptedBuf.readUInt32BE(16);
  assert.equal(rs, 4096);
  const idlen = encryptedBuf[20];
  assert.equal(idlen, 65);
  const asPub = encryptedBuf.subarray(21, 21 + idlen);
  const cipherAndTag = encryptedBuf.subarray(21 + idlen);
  const ciphertext = cipherAndTag.subarray(0, cipherAndTag.length - 16);
  const tag = cipherAndTag.subarray(cipherAndTag.length - 16);

  const uaPub = uaEcdh.getPublicKey(null, "uncompressed");
  const ecdhSecret = uaEcdh.computeSecret(asPub);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(plain[plain.length - 1], 0x02);
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

test("VAPID keys persist cleanly and build a valid ES256 Authorization header", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neo-vapid-"));
  try {
    const k1 = getOrCreateVapidKeys(dir);
    const k2 = getOrCreateVapidKeys(dir);
    assert.equal(k1.publicKey, k2.publicKey);
    assert.equal(Buffer.from(k1.publicKey, "base64url").length, 65);

    const header = buildVapidAuthHeader({
      endpoint: "https://push.example.org/v1/abc",
      subject: "mailto:ops@example.org",
      keys: k1,
    });
    assert.match(header, /^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=[A-Za-z0-9_-]+$/);
    const jwt = header.split("t=")[1].split(",")[0];
    const [h, p, s] = jwt.split(".");
    const pubKey = crypto.createPublicKey({ key: k1.publicJwk, format: "jwk" });
    const ok = crypto.verify("sha256", Buffer.from(`${h}.${p}`, "utf8"), { key: pubKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"));
    assert.equal(ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RFC 8291 aes128gcm encryptPayload round-trips cleanly", () => {
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const payload = JSON.stringify({ title: "PR #40 needs approval", body: "Tap to open Inbox", url: "/admin/inbox" });
  const encrypted = encryptPayload(payload, {
    p256dh: ua.getPublicKey(null, "uncompressed").toString("base64url"),
    auth: auth.toString("base64url"),
  });
  const decrypted = decryptAes128Gcm(encrypted, ua, auth);
  assert.equal(decrypted, payload);
});

test("notifyAll delivers encrypted push and prunes 410 Gone subscriptions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neo-push-all-"));
  const prevData = process.env.OPS_DATA_DIR;
  process.env.OPS_DATA_DIR = dir;
  for (const existing of listPushSubscriptions()) deletePushSubscription(existing.id);

  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      if (req.url === "/gone") {
        res.statusCode = 410;
        res.end("gone");
      } else {
        res.statusCode = 201;
        res.end("");
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const ua1 = crypto.createECDH("prime256v1");
    ua1.generateKeys();
    const auth1 = crypto.randomBytes(16);
    const ua2 = crypto.createECDH("prime256v1");
    ua2.generateKeys();
    const auth2 = crypto.randomBytes(16);

    upsertPushSubscription({
      endpoint: `http://127.0.0.1:${port}/ok`,
      p256dh: ua1.getPublicKey(null, "uncompressed").toString("base64url"),
      auth: auth1.toString("base64url"),
      label: "Phone",
    });
    upsertPushSubscription({
      endpoint: `http://127.0.0.1:${port}/gone`,
      p256dh: ua2.getPublicKey(null, "uncompressed").toString("base64url"),
      auth: auth2.toString("base64url"),
      label: "Old Phone",
    });

    const out = await notifyAll({ title: "Hello phone", body: "Decision waiting", url: "/admin/inbox" });
    assert.equal(out.sent, 1);
    assert.equal(out.failed, 0);
    assert.equal(out.expired, 1);
    assert.equal(received.length, 2);

    const okReq = received.find((r) => r.url === "/ok");
    assert.equal(okReq.headers["content-encoding"], "aes128gcm");
    assert.match(okReq.headers.authorization, /^vapid t=/);
    const plain = JSON.parse(decryptAes128Gcm(okReq.body, ua1, auth1));
    assert.equal(plain.title, "Hello phone");
    assert.equal(plain.url, "/admin/inbox");

    // Expired subscription was removed automatically
    const left = listPushSubscriptions();
    assert.equal(left.length, 1);
    assert.equal(left[0].label, "Phone");
  } finally {
    server.closeAllConnections?.();
    server.close();
    for (const existing of listPushSubscriptions()) deletePushSubscription(existing.id);
    if (prevData === undefined) delete process.env.OPS_DATA_DIR;
    else process.env.OPS_DATA_DIR = prevData;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

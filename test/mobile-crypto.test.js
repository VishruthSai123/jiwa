const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const host = require("../app/mobile/crypto");

const webUrl = pathToFileURL(join(__dirname, "../relay/public/js/crypto.js")).href;
const web = () => import(webUrl);

test("host and phone produce identical canonical bytes, ids and fingerprints", async () => {
  const w = await web();
  const value = { b: [1, "x", { z: true, a: null }], a: "hello" };
  assert.equal(host.canonical(value), w.canonical(value));
  const identity = await w.generateIdentity();
  assert.equal(await w.hostIdFor(identity.publicJwk), host.hostIdFor(identity.publicJwk));
  assert.equal(await w.deviceIdFor(identity.publicJwk), host.deviceIdFor(identity.publicJwk));
  assert.equal(await w.fingerprint(identity.publicJwk), host.fingerprint(identity.publicJwk));
  const text = Buffer.from(identity.publicJwk.x + identity.publicJwk.y).toString("base64url").slice(0, 32);
  assert.equal(host.b64u(host.unb64u(text)), text);
  assert.deepEqual(host.b64u(await w.sha256("a", "b")), host.b64u(host.sha256("a", "b")));
  assert.equal(await w.b64u(await w.hmacSha256("key", "data")), host.b64u(host.hmac("key", "data")));
});

test("ECDSA signatures verify across host and phone and reject tampering", async () => {
  const w = await web();
  const phone = await w.generateIdentity();
  const desktop = host.generateIdentity();
  const message = "jiwa-session-auth/v1\0payload";
  const phoneSig = await w.signIdentity(phone.privateKey, w.utf8(message));
  assert.equal(host.verify(phone.publicJwk, message, phoneSig), true);
  assert.equal(host.verify(phone.publicJwk, message + "!", phoneSig), false);
  const desktopSig = host.sign(desktop.privateJwk, message);
  assert.equal(await w.verifyIdentity(desktop.publicJwk, w.utf8(message), desktopSig), true);
  assert.equal(await w.verifyIdentity(desktop.publicJwk, w.utf8(message + "!"), desktopSig), false);
  assert.equal(await w.verifyIdentity(desktop.publicJwk, w.utf8(message), new Uint8Array(10)), false);
});

test("P-256 ECDH, HKDF and HMAC agree in both implementations", async () => {
  const w = await web();
  const phone = await w.generateEcdh();
  const desktop = host.generateEcdh();
  const a = await w.ecdh(phone.privateKey, desktop.publicJwk);
  const b = host.ecdh(desktop.privateKey, phone.publicJwk);
  assert.deepEqual(Buffer.from(a), b);
  const salt = new Uint8Array(64).fill(7);
  const info = new TextEncoder().encode("jiwa-session/v1\0transcript");
  const left = await w.hkdf(a, salt, info, 80);
  const right = host.hkdf(b, salt, info, 80);
  assert.deepEqual(Buffer.from(left), right);
  assert.equal(left.length, 80);
});

test("sealed frames work in both directions and reject tamper, replay and wrong headers", async () => {
  const w = await web();
  const sessionId = new Uint8Array(16).fill(3);
  const keyA = new Uint8Array(32).fill(5);
  const keyB = new Uint8Array(32).fill(6);
  const webSend = await w.importAesKey(keyA, ["encrypt"]);
  const webRecv = await w.importAesKey(keyB, ["decrypt"]);
  const plaintext = new TextEncoder().encode('{"t":"ping"}');
  const phoneFrame = await w.sealFrame(webSend, sessionId, 0, 1, 0, plaintext);
  const opened = host.open(keyA, phoneFrame, {
    sessionId,
    direction: 0,
    kind: 1,
    counter: 0,
  });
  assert.equal(opened.plaintext.toString(), '{"t":"ping"}');
  assert.throws(() =>
    host.open(keyA, phoneFrame, { sessionId, direction: 0, kind: 1, counter: 1 }),
  );
  assert.throws(() =>
    host.open(keyA, phoneFrame, { sessionId, direction: 1, kind: 1, counter: 0 }),
  );
  const tampered = Buffer.from(phoneFrame);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() =>
    host.open(keyA, tampered, { sessionId, direction: 0, kind: 1, counter: 0 }),
  );
  const counterFrame = host.seal(keyB, sessionId, 1, 1, 9, Buffer.from("reply"));
  const phoneOpened = await w.openFrame(webRecv, counterFrame, {
    sessionId,
    direction: 1,
    kind: 1,
    counter: 9,
  });
  assert.equal(w.decodeText(phoneOpened.plaintext), "reply");
  await assert.rejects(() =>
    w.openFrame(webRecv, counterFrame, {
      sessionId,
      direction: 1,
      kind: 1,
      counter: 8,
    }),
  );
  await assert.rejects(() =>
    w.openFrame(webRecv, counterFrame, {
      sessionId,
      direction: 0,
      kind: 1,
      counter: 9,
    }),
  );
});

test("public key parsing accepts only canonical P-256 keys", () => {
  const { publicJwk } = host.generateIdentity();
  assert.deepEqual(host.cleanPublicJwk(publicJwk), publicJwk);
  assert.throws(() => host.cleanPublicJwk({ ...publicJwk, extra: true }));
  assert.throws(() => host.cleanPublicJwk({ ...publicJwk, crv: "P-384" }));
  assert.throws(() => host.cleanPublicJwk({ ...publicJwk, x: publicJwk.x + "A" }));
  assert.throws(() => host.unb64u("abcd", 2));
  assert.throws(() => host.unb64u("ab", 2));
});

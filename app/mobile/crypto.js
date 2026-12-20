// Cryptography for the phone bridge. Only Node's built-in crypto is used, and
// every primitive matches the browser WebCrypto module in relay/public/crypto.js.
const crypto = require("node:crypto");

const HEADER_LEN = 32;
const TAG_LEN = 16;
const IV_LEN = 12;
const FRAME_VERSION = 1;
const JWK_KEYS = "crv,kty,x,y";

function sha256(...parts) {
  const hash = crypto.createHash("sha256");
  for (const part of parts) hash.update(toBytes(part));
  return hash.digest();
}

function toBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  throw Error("Expected bytes or text.");
}

function b64u(value) {
  return toBytes(value).toString("base64url");
}

function unb64u(text, expectedLength) {
  if (typeof text !== "string" || !text || text.length > 8192)
    throw Error("Invalid encoding.");
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw Error("Invalid encoding.");
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) throw Error("Invalid encoding.");
  if (expectedLength != null && bytes.length !== expectedLength)
    throw Error("Invalid encoding.");
  return bytes;
}

// Sorted-key JSON with no whitespace. Both sides must produce identical bytes.
function canonical(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value)) throw Error("Invalid number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (type === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return (
      "{" +
      keys
        .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
        .join(",") +
      "}"
    );
  }
  throw Error("Unsupported value.");
}

function publicJwk(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid public key.");
  if (Object.keys(value).sort().join(",") !== JWK_KEYS)
    throw Error("Invalid public key.");
  if (value.kty !== "EC" || value.crv !== "P-256")
    throw Error("Only P-256 keys are supported.");
  unb64u(value.x, 32);
  unb64u(value.y, 32);
  const key = crypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: value.x, y: value.y },
    format: "jwk",
  });
  return { kty: "EC", crv: "P-256", x: value.x, y: value.y, _key: key };
}

function cleanPublicJwk(value) {
  const checked = publicJwk(value);
  return { kty: "EC", crv: "P-256", x: checked.x, y: checked.y };
}

function generateIdentity() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pub = cleanPublicJwk(publicKey.export({ format: "jwk" }));
  const priv = privateKey.export({ format: "jwk" });
  return { publicJwk: pub, privateJwk: priv };
}

function generateEcdh() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  return {
    publicJwk: cleanPublicJwk(publicKey.export({ format: "jwk" })),
    privateKey,
  };
}

function privateKeyFor(jwk) {
  if (!jwk || typeof jwk !== "object" || jwk.kty !== "EC" || jwk.crv !== "P-256")
    throw Error("Invalid private key.");
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    format: "jwk",
  });
}

function sign(privateJwk, message, dsaEncoding = "ieee-p1363") {
  const key = privateJwk?.type === "private" ? privateJwk : privateKeyFor(privateJwk);
  return crypto.sign("sha256", toBytes(message), {
    key,
    dsaEncoding,
  });
}

function verify(publicJwkValue, message, signature) {
  try {
    const key = publicJwk(publicJwkValue)._key;
    const sig = toBytes(signature);
    if (sig.length !== 64) return false;
    return crypto.verify(
      "sha256",
      toBytes(message),
      { key, dsaEncoding: "ieee-p1363" },
      sig,
    );
  } catch {
    return false;
  }
}

function ecdh(privateKey, peerPublicJwk) {
  const peer = publicJwk(peerPublicJwk)._key;
  return crypto.diffieHellman({ privateKey, publicKey: peer });
}

function hkdf(secret, salt, info, length) {
  return Buffer.from(
    crypto.hkdfSync("sha256", toBytes(secret), toBytes(salt), toBytes(info), length),
  );
}

function hmac(key, data) {
  return crypto.createHmac("sha256", toBytes(key)).update(toBytes(data)).digest();
}

function equalBytes(a, b) {
  const left = toBytes(a);
  const right = toBytes(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function fingerprint(publicValue) {
  const digest = sha256(
    "jiwa-key-fingerprint/v1\0",
    canonical(cleanPublicJwk(publicValue)),
  );
  return digest
    .subarray(0, 8)
    .toString("hex")
    .toUpperCase()
    .match(/.{4}/g)
    .join("-");
}

function idFor(label, publicValue) {
  return b64u(
    sha256(label + "\0", canonical(cleanPublicJwk(publicValue))).subarray(0, 16),
  );
}

function hostIdFor(publicValue) {
  return idFor("jiwa-host-id/v1", publicValue);
}

function deviceIdFor(publicValue) {
  return idFor("jiwa-device-id/v1", publicValue);
}

function frameHeader(sessionId, kind, dir, counter) {
  if (!Number.isSafeInteger(counter) || counter < 0)
    throw Error("Invalid frame counter.");
  if (!Number.isInteger(kind) || kind < 1 || kind > 255)
    throw Error("Invalid frame kind.");
  if (dir !== 0 && dir !== 1) throw Error("Invalid frame direction.");
  const id = toBytes(sessionId);
  if (id.length !== 16) throw Error("Invalid session id.");
  const header = Buffer.alloc(HEADER_LEN);
  id.copy(header, 0);
  header[16] = FRAME_VERSION;
  header[17] = kind;
  header[18] = dir;
  header.writeBigUInt64BE(BigInt(counter), 19);
  return header;
}

function frameIv(sessionId, dir, counter) {
  const iv = Buffer.alloc(IV_LEN);
  toBytes(sessionId).copy(iv, 0, 0, 4);
  iv[3] ^= dir & 0xff;
  iv.writeBigUInt64BE(BigInt(counter), 4);
  return iv;
}

function seal(key, sessionId, dir, kind, counter, plaintext) {
  const header = frameHeader(sessionId, kind, dir, counter);
  const iv = frameIv(sessionId, dir, counter);
  const cipher = crypto.createCipheriv("aes-256-gcm", toBytes(key), iv, {
    authTagLength: TAG_LEN,
  });
  cipher.setAAD(header);
  const body = Buffer.concat([
    cipher.update(toBytes(plaintext)),
    cipher.final(),
  ]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
}

function rejected() {
  const error = Error("Frame rejected.");
  error.code = "FRAME_REJECTED";
  return error;
}

function open(key, frame, { sessionId, direction: dir, kind, counter }) {
  try {
    const bytes = toBytes(frame);
    if (bytes.length < HEADER_LEN + TAG_LEN) throw rejected();
    const header = bytes.subarray(0, HEADER_LEN);
    const session = toBytes(sessionId);
    if (session.length !== 16) throw rejected();
    if (!header.subarray(0, 16).equals(session)) throw rejected();
    if (header[16] !== FRAME_VERSION) throw rejected();
    const frameKind = header[17];
    const frameDir = header[18];
    if (frameDir !== dir) throw rejected();
    if (kind != null && frameKind !== kind) throw rejected();
    for (let i = 27; i < HEADER_LEN; i++) if (header[i] !== 0) throw rejected();
    const actualCounter = Number(header.readBigUInt64BE(19));
    if (!Number.isSafeInteger(actualCounter) || actualCounter !== counter)
      throw rejected();
    const iv = frameIv(session, dir, counter);
    const body = bytes.subarray(HEADER_LEN, bytes.length - TAG_LEN);
    const tag = bytes.subarray(bytes.length - TAG_LEN);
    const decipher = crypto.createDecipheriv("aes-256-gcm", toBytes(key), iv, {
      authTagLength: TAG_LEN,
    });
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
    return { kind: frameKind, direction: frameDir, counter, plaintext };
  } catch (error) {
    if (error?.code === "FRAME_REJECTED") throw error;
    throw rejected();
  }
}

function transcriptHash(label, ...values) {
  return sha256(label + "\0", canonical(values.length === 1 ? values[0] : values));
}

function deriveSas(transcript) {
  const value = Number(sha256("jiwa-pair-sas/v1\0", transcript).readUInt32BE(0) % 1000000);
  return String(value).padStart(6, "0");
}

module.exports = {
  HEADER_LEN,
  canonical,
  sha256,
  b64u,
  unb64u,
  publicJwk,
  cleanPublicJwk,
  generateIdentity,
  generateEcdh,
  privateKeyFor,
  sign,
  verify,
  ecdh,
  hkdf,
  hmac,
  equalBytes,
  fingerprint,
  hostIdFor,
  deviceIdFor,
  frameHeader,
  frameIv,
  seal,
  open,
  transcriptHash,
  deriveSas,
};

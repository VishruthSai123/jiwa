// Browser-side cryptography for Jiwa Mobile. Mirrors app/mobile/crypto.js
// exactly, using WebCrypto only (P-256, HKDF-SHA256, AES-256-GCM).

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string") return enc.encode(value);
  throw Error("Expected bytes or text.");
}

export function concatBytes(...parts) {
  let length = 0;
  for (const part of parts) length += toBytes(part).length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    const bytes = toBytes(part);
    out.set(bytes, offset);
    offset += bytes.length;
  }
  return out;
}

export function utf8(value) {
  return enc.encode(String(value ?? ""));
}

export function b64u(value) {
  const bytes = toBytes(value);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(text, expectedLength) {
  if (typeof text !== "string" || !text || text.length > 8192)
    throw Error("Invalid encoding.");
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw Error("Invalid encoding.");
  let base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) base64 += "=";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (b64u(bytes) !== text) throw Error("Invalid encoding.");
  if (expectedLength != null && bytes.length !== expectedLength)
    throw Error("Invalid encoding.");
  return bytes;
}

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

// Sorted-key JSON with no whitespace; must match the Node implementation.
export function canonical(value) {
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

export async function sha256(...parts) {
  const data = parts.length === 1 ? toBytes(parts[0]) : concatBytes(...parts);
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data));
}

const JWK_KEYS = "crv,kty,x,y";

export function cleanJwk(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid public key.");
  if (Object.keys(value).sort().join(",") !== JWK_KEYS)
    throw Error("Invalid public key.");
  if (value.kty !== "EC" || value.crv !== "P-256")
    throw Error("Only P-256 keys are supported.");
  unb64u(value.x, 32);
  unb64u(value.y, 32);
  return { kty: "EC", crv: "P-256", x: value.x, y: value.y };
}

async function importVerifyKey(jwk) {
  return globalThis.crypto.subtle.importKey(
    "jwk",
    cleanJwk(jwk),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
}

async function importEcdhKey(jwk) {
  return globalThis.crypto.subtle.importKey(
    "jwk",
    cleanJwk(jwk),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
}

export async function generateIdentity() {
  const pair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const exported = await globalThis.crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicJwk: { kty: "EC", crv: "P-256", x: exported.x, y: exported.y },
  };
}

export async function signIdentity(privateKey, data) {
  const signature = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    toBytes(data),
  );
  return new Uint8Array(signature);
}

export async function verifyIdentity(publicJwk, data, signature) {
  try {
    const key = await importVerifyKey(publicJwk);
    const sig = toBytes(signature);
    if (sig.length !== 64) return false;
    return await globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      sig,
      toBytes(data),
    );
  } catch {
    return false;
  }
}

export async function generateEcdh() {
  const pair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const exported = await globalThis.crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicJwk: { kty: "EC", crv: "P-256", x: exported.x, y: exported.y },
  };
}

export async function ecdh(privateKey, peerPublicJwk) {
  const peer = await importEcdhKey(peerPublicJwk);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: "ECDH", public: peer },
    privateKey,
    256,
  );
  return new Uint8Array(bits);
}

export async function hkdf(secret, salt, infoBytes, length) {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    toBytes(secret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toBytes(salt),
      info: toBytes(infoBytes),
    },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function hmacSha256(key, data) {
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    toBytes(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", cryptoKey, toBytes(data)),
  );
}

export function equalBytes(a, b) {
  const left = toBytes(a);
  const right = toBytes(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++)
    diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

export async function fingerprint(publicJwk) {
  const digest = await sha256(
    utf8("jiwa-key-fingerprint/v1\0"),
    utf8(canonical(cleanJwk(publicJwk))),
  );
  return Array.from(digest.subarray(0, 8))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()
    .match(/.{4}/g)
    .join("-");
}

export async function hostIdFor(publicJwk) {
  const digest = await sha256(
    utf8("jiwa-host-id/v1\0"),
    utf8(canonical(cleanJwk(publicJwk))),
  );
  return b64u(digest.subarray(0, 16));
}

export async function deviceIdFor(publicJwk) {
  const digest = await sha256(
    utf8("jiwa-device-id/v1\0"),
    utf8(canonical(cleanJwk(publicJwk))),
  );
  return b64u(digest.subarray(0, 16));
}

export async function deriveSas(transcriptHash) {
  const digest = await sha256(utf8("jiwa-pair-sas/v1\0"), toBytes(transcriptHash));
  const view = new DataView(digest.buffer, digest.byteOffset, 4);
  return String(view.getUint32(0) % 1000000).padStart(6, "0");
}

function writeCounter(view, offset, counter) {
  const value = BigInt(counter);
  view.setBigUint64(offset, value, false);
}

export function frameHeader(sessionId, kind, dir, counter) {
  if (!Number.isSafeInteger(counter) || counter < 0)
    throw Error("Invalid frame counter.");
  const session = toBytes(sessionId);
  if (session.length !== 16) throw Error("Invalid session id.");
  if (!Number.isInteger(kind) || kind < 1 || kind > 255)
    throw Error("Invalid frame kind.");
  if (dir !== 0 && dir !== 1) throw Error("Invalid frame direction.");
  const header = new Uint8Array(32);
  header.set(session, 0);
  header[16] = 1;
  header[17] = kind;
  header[18] = dir;
  writeCounter(new DataView(header.buffer), 19, counter);
  return header;
}

export function frameIv(sessionId, dir, counter) {
  const session = toBytes(sessionId);
  const iv = new Uint8Array(12);
  iv.set(session.subarray(0, 4), 0);
  iv[3] ^= dir & 0xff;
  writeCounter(new DataView(iv.buffer), 4, counter);
  return iv;
}

export async function importAesKey(raw, usages = ["encrypt", "decrypt"]) {
  return globalThis.crypto.subtle.importKey(
    "raw",
    toBytes(raw),
    { name: "AES-GCM" },
    false,
    usages,
  );
}

export async function sealFrame(key, sessionId, dir, kind, counter, plaintext) {
  const header = frameHeader(sessionId, kind, dir, counter);
  const iv = frameIv(sessionId, dir, counter);
  const ciphertext = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: header,
        tagLength: 128,
      },
      key,
      toBytes(plaintext),
    ),
  );
  return concatBytes(header, ciphertext);
}

function rejected() {
  const error = Error("Frame rejected.");
  error.code = "FRAME_REJECTED";
  return error;
}

export async function openFrame(key, frame, { sessionId, direction, kind, counter }) {
  try {
    const bytes = toBytes(frame);
    if (bytes.length < 48) throw rejected();
    const header = bytes.subarray(0, 32);
    const session = toBytes(sessionId);
    if (session.length !== 16) throw rejected();
    for (let i = 0; i < 16; i++) if (header[i] !== session[i]) throw rejected();
    if (header[16] !== 1) throw rejected();
    const frameKind = header[17];
    const frameDir = header[18];
    if (frameDir !== direction) throw rejected();
    if (kind != null && frameKind !== kind) throw rejected();
    for (let i = 27; i < 32; i++) if (header[i] !== 0) throw rejected();
    const view = new DataView(header.buffer, header.byteOffset + 19, 8);
    const actual = Number(view.getBigUint64(0, false));
    if (!Number.isSafeInteger(actual) || actual !== counter) throw rejected();
    const iv = frameIv(session, direction, counter);
    const plaintext = new Uint8Array(
      await globalThis.crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: header,
          tagLength: 128,
        },
        key,
        bytes.subarray(32),
      ),
    );
    return { kind: frameKind, direction: frameDir, counter, plaintext };
  } catch (error) {
    if (error?.code === "FRAME_REJECTED") throw error;
    throw rejected();
  }
}

export function decodeText(bytes) {
  return dec.decode(toBytes(bytes));
}

// Pairing ceremonies: QR bundle (high-entropy secret, pinned host key) and the
// 6-digit fallback (relay lookup + desktop Allow with matching SAS).
import {
  V,
  HANDSHAKE,
  SCOPES,
  SEALED,
  CLOSE,
} from "./protocol.js";
import {
  b64u,
  unb64u,
  randomBytes,
  utf8,
  concatBytes,
  canonical,
  sha256,
  hmacSha256,
  equalBytes,
  cleanJwk,
  generateIdentity,
  verifyIdentity,
  generateEcdh,
  ecdh,
  hkdf,
  deviceIdFor,
  fingerprint,
} from "./crypto.js";

export function platformName() {
  const ua = String(navigator.userAgent || "");
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  return "web";
}

export function deviceLabel() {
  const platform = platformName();
  if (platform === "android") return "Android phone";
  if (platform === "ios") return "iPhone";
  return "Phone browser";
}

function cleanScopes(list) {
  return Array.isArray(list) ? SCOPES.filter((scope) => list.includes(scope)) : [];
}

function wsBase(origin) {
  return String(origin).replace(/^http/, "ws");
}

export function validateOffer(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("This pairing link is not valid.");
  if (value.v !== V) throw Error("Update Jiwa on your PC and try again.");
  if (typeof value.relay !== "string") throw Error("This pairing link is not valid.");
  let relay;
  try {
    relay = new URL(value.relay).origin;
  } catch {
    throw Error("This pairing link is not valid.");
  }
  unb64u(value.hostId, 16);
  unb64u(value.pairId, 16);
  if (typeof value.hostName !== "string" || !value.hostName.trim())
    throw Error("This pairing link is not valid.");
  cleanJwk(value.hostSignPub);
  const scopes = cleanScopes(value.scopes);
  if (!scopes.length) throw Error("This pairing link asks for no permissions.");
  if (!Number.isFinite(value.exp)) throw Error("This pairing link is not valid.");
  const offer = {
    v: V,
    relay,
    hostId: value.hostId,
    hostName: value.hostName.slice(0, 48),
    hostSignPub: cleanJwk(value.hostSignPub),
    pairId: value.pairId,
    scopes,
    exp: value.exp,
  };
  if (value.pairSecret != null) offer.pairSecret = b64u(unb64u(value.pairSecret, 32));
  return offer;
}

export function decodeOfferBundle(encoded) {
  const raw = unb64u(encoded, null);
  if (raw.length > 8192) throw Error("This pairing link is not valid.");
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw Error("This pairing link is not valid.");
  }
  return validateOffer(parsed);
}

export function offerFromHash(hash) {
  const value = String(hash || "");
  if (!value.startsWith("#p=")) return null;
  try {
    return decodeOfferBundle(value.slice(3));
  } catch {
    return null;
  }
}

function pairTimeoutError(code) {
  if (code === CLOSE.badCredential)
    return Error("This pairing code expired or was already used. Show a new code on your PC.");
  if (code === CLOSE.hostOffline)
    return Error("Your PC is offline. Make sure Jiwa is open and try again.");
  return Error("Pairing could not connect. Check that Jiwa is open and try again.");
}

async function runPairing(offer, { onPending, onStatus, timeoutMs = 25000 } = {}) {
  if (!offer || !offer.pairId || !offer.hostId)
    throw Error("This pairing link is not valid.");
  if (Number.isFinite(offer.exp) && offer.exp + 60000 < Date.now())
    throw Error("This pairing code expired. Show a new code on your PC.");
  const identity = await generateIdentity();
  const deviceId = await deviceIdFor(identity.publicJwk);
  const eph = await generateEcdh();
  const clientNonce = b64u(randomBytes(32));
  const relayToken = b64u(randomBytes(32));
  const tokenHash = b64u(
    await sha256(utf8("jiwa-relay-token/v1\0"), utf8(relayToken)),
  );
  const name = deviceLabel();
  const platform = platformName();
  const core = {
    v: V,
    pairId: offer.pairId,
    deviceId,
    name,
    platform,
    deviceSignPub: identity.publicJwk,
    ephPub: eph.publicJwk,
    clientNonce,
  };
  const requestBytes = canonical(core);
  const transcriptHash = await sha256(
    utf8("jiwa-pair-transcript/v1\0"),
    utf8(requestBytes),
  );
  let request;
  if (offer.pairSecret) {
    const proof = b64u(
      await hmacSha256(
        unb64u(offer.pairSecret, 32),
        concatBytes(utf8("jiwa-pair-request/v1\0"), utf8(requestBytes)),
      ),
    );
    request = { t: "pairRequest", ...core, proof };
  } else if (offer.code) {
    request = { t: "pairRequest", ...core, code: offer.code };
  } else {
    throw Error("This pairing link is not valid.");
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let pairKey = null;
    let expectedDone = null;
    let chain = Promise.resolve();
    const ws = new WebSocket(wsBase(offer.relay) + "/ws/device");
    ws.binaryType = "arraybuffer";
    const timer = setTimeout(() => finish(Error("Pairing timed out. Show a new code on your PC.")), timeoutMs);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      if (error) reject(error);
      else resolve(value);
    };
    const sendHandshake = (message) => {
      const body = utf8(JSON.stringify(message));
      const packet = new Uint8Array(1 + body.length);
      packet[0] = HANDSHAKE;
      packet.set(body, 1);
      ws.send(packet);
    };
    const handleHandshake = async (bytes) => {
      if (bytes.length > 16384) throw Error("Pairing reply was too large.");
      const message = JSON.parse(new TextDecoder().decode(bytes));
      if (!message || typeof message !== "object") throw Error("Invalid pairing reply.");
      if (message.t === "pairPending") {
        if (typeof message.sas !== "string" || !/^\d{6}$/.test(message.sas))
          throw Error("The PC sent an invalid confirmation.");
        onStatus?.("waiting");
        onPending?.(message.sas);
        return;
      }
      if (message.t === "pairDenied") {
        throw Error(String(message.reason || "Pairing was declined on the PC.").slice(0, 160));
      }
      if (message.t === "pairOk") {
        if (message.v !== V || message.pairId !== offer.pairId || message.deviceId !== deviceId)
          throw Error("The PC sent an invalid pairing reply.");
        const serverEph = cleanJwk(message.ephPub);
        const serverNonce = b64u(unb64u(message.serverNonce, 32));
        const sig = unb64u(message.sig, 64);
        const helloCore = {
          v: V,
          pairId: offer.pairId,
          deviceId,
          clientEphPub: eph.publicJwk,
          clientNonce,
          serverEphPub: serverEph,
          serverNonce,
        };
        const verified = await verifyIdentity(
          offer.hostSignPub,
          concatBytes(utf8("jiwa-pair-ok/v1\0"), utf8(canonical(helloCore))),
          sig,
        );
        if (!verified) throw Error("The computer's identity could not be verified.");
        const secret = await ecdh(eph.privateKey, serverEph);
        pairKey = await hkdf(
          secret,
          concatBytes(unb64u(clientNonce, 32), unb64u(serverNonce, 32)),
          concatBytes(utf8("jiwa-pair/v1\0"), transcriptHash),
          32,
        );
        const completeMac = b64u(
          await hmacSha256(
            pairKey,
            concatBytes(
              utf8("jiwa-pair-complete/v1\0"),
              utf8(canonical({ v: V, pairId: offer.pairId, deviceId, tokenHash })),
            ),
          ),
        );
        expectedDone = b64u(
          await hmacSha256(
            pairKey,
            concatBytes(
              utf8("jiwa-pair-done/v1\0"),
              utf8(canonical({ v: V, pairId: offer.pairId, deviceId })),
            ),
          ),
        );
        sendHandshake({
          t: "pairComplete",
          v: V,
          pairId: offer.pairId,
          deviceId,
          tokenHash,
          mac: completeMac,
        });
        return;
      }
      if (message.t === "pairDone") {
        if (
          !expectedDone ||
          message.v !== V ||
          message.pairId !== offer.pairId ||
          message.deviceId !== deviceId
        )
          throw Error("The PC sent an invalid pairing reply.");
        const mac = unb64u(message.mac, 32);
        if (!equalBytes(mac, unb64u(expectedDone, 32)))
          throw Error("The PC could not confirm the pairing.");
        const record = {
          hostId: offer.hostId,
          relay: offer.relay,
          hostName: offer.hostName,
          hostSignPub: offer.hostSignPub,
          hostFingerprint: await fingerprint(offer.hostSignPub),
          deviceId,
          deviceSignKey: identity.privateKey,
          deviceSignPub: identity.publicJwk,
          relayToken,
          scopes: offer.scopes.slice(),
          pairedAt: Date.now(),
        };
        finish(null, record);
        return;
      }
    };
    ws.onopen = () => {
      if (settled) return;
      onStatus?.("connecting");
      ws.send(
        JSON.stringify({
          t: "attach",
          v: V,
          hostId: offer.hostId,
          pairId: offer.pairId,
        }),
      );
    };
    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        const message = (() => {
          try {
            return JSON.parse(event.data);
          } catch {
            return null;
          }
        })();
        if (message?.t === "attached") {
          chain = chain
            .then(() => sendHandshake(request))
            .catch((error) => finish(error));
        }
        return;
      }
      chain = chain
        .then(async () => {
          if (settled) return;
          const bytes = new Uint8Array(
            event.data instanceof ArrayBuffer ? event.data : await event.data.arrayBuffer(),
          );
          if (!bytes.length) return;
          if (bytes[0] === HANDSHAKE) await handleHandshake(bytes.subarray(1));
          else if (bytes[0] === SEALED) throw Error("Unexpected encrypted pairing frame.");
        })
        .catch((error) => finish(error));
    };
    ws.onerror = () => finish(Error("Could not reach the relay. Check your connection and try again."));
    ws.onclose = (event) => {
      chain.finally(() => {
        if (!settled) finish(pairTimeoutError(event.code));
      });
    };
  });
}

export async function pairWithOffer(offer, handlers = {}) {
  if (!offer?.pairSecret)
    throw Error("This pairing link is incomplete. Show a new code on your PC.");
  if (offer.relay !== location.origin) {
    const target = new URL(offer.relay);
    throw Error(`Open ${target.host} in your browser to pair with this computer.`);
  }
  return runPairing(offer, handlers);
}

export async function pairWithCode(relayOrigin, rawCode, handlers = {}) {
  const code = String(rawCode || "").replace(/\D/g, "").slice(0, 6);
  if (!/^\d{6}$/.test(code)) throw Error("Enter the 6-digit code shown on your PC.");
  const base = new URL(relayOrigin).origin;
  handlers.onStatus?.("looking-up");
  let response;
  try {
    response = await fetch(base + "/api/pair/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
  } catch {
    throw Error("Could not reach the relay. Check your connection and try again.");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {}
  if (!response.ok || !data?.offer)
    throw Error(String(data?.error || "Code expired or not found.").slice(0, 140));
  const offer = validateOffer(data.offer);
  if (offer.relay !== base) throw Error("The relay returned an unexpected address.");
  offer.code = code;
  return runPairing(offer, handlers);
}

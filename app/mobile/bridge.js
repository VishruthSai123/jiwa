// Host side of Jiwa Mobile: relay connection, pairing, authenticated device
// sessions, scoped requests, voice/audio and screen frame fan-out.
const crypto = require("node:crypto");
const id = require("./crypto");
const P = require("./protocol");
const { MobileStore } = require("./store");

const text = (value) => Buffer.from(String(value ?? ""), "utf8");
const info = (label, hash) => Buffer.concat([text(label), hash]);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function cleanName(value, fallback = "Phone") {
  const out = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, P.maxDeviceName);
  return out || fallback;
}

function cleanPlatform(value) {
  const out = String(value ?? "web")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 16);
  return out || "web";
}

function cleanLine(value, max = 300) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalizeRelayUrl(input) {
  const raw = typeof input === "string" ? input.trim().replace(/\/+$/, "") : "";
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Error("Enter a relay URL like https://relay.example.com.");
  }
  if (url.username || url.password || url.search || url.hash)
    throw Error("Relay URL must not contain credentials, a query or a fragment.");
  if (url.pathname && url.pathname !== "/")
    throw Error("Relay URL must be an origin without a path.");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw Error("Use an https:// relay URL. http:// is allowed only for localhost.");
  return url.origin;
}

function wsOrigin(relayUrl) {
  return relayUrl.replace(/^http/, "ws");
}

function parseJson(value, max = 16384) {
  if (value.length > max) throw Error("Message too large.");
  const parsed = JSON.parse(value.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw Error("Invalid message.");
  return parsed;
}

class MobileBridge {
  constructor({
    file,
    storage,
    WebSocket,
    platform = process.platform,
    hostName,
    now = () => Date.now(),
    randomBytes = crypto.randomBytes,
    callbacks = {},
  }) {
    this.store = new MobileStore({ file, storage, hostName, now });
    this.WebSocket = WebSocket;
    this.platform = platform;
    this.now = now;
    this.randomBytes = randomBytes;
    this.cb = callbacks;
    this.record = null;
    this.closed = false;
    this.relay = {
      state: "off",
      error: "",
      ws: null,
      registered: false,
      attempt: 0,
      reconnectTimer: null,
      connectTimer: null,
      authRejected: false,
    };
    this.offer = null;
    this.pendingCompletions = new Map();
    this.sessions = new Map();
    this.screenSubs = new Map();
    this.screenLoop = null;
    this.screenWait = null;
    this.events = [];
    this.eventSeq = 0;
    this.transcript = { partial: "", heard: "", reply: "" };
    this.voiceOwner = null;
    this.pendingVoiceStart = false;
    this.wasReviewing = false;
    this.eventsTimer = null;
    this.watchdog = null;
    this.keepAwakeActive = false;
    this.keepAwakeWanted = false;
    this.timers = new Set();
  }

  // ---------- lifecycle and settings ----------

  start() {
    try {
      this.record = this.store.load();
      if (this.record) {
        try {
          this.record.relayUrl = normalizeRelayUrl(this.record.relayUrl);
        } catch {
          this.record.relayUrl = P.defaultRelayUrl;
        }
        if (this.record.enabled && this.available()) this.connectRelay();
      }
    } catch {
      this.record = null;
    }
    this.watchdog = setInterval(() => this.checkSessions(), P.limits.heartbeatMs);
    this.updateKeepAwake();
    this.emitChange();
  }

  available() {
    return this.store.available();
  }

  ensureRecord() {
    if (!this.store.available())
      throw Error(
        "Device encryption unavailable. Phone pairing can't be saved securely on this computer.",
      );
    if (!this.record) {
      this.record = this.store.load() || this.store.fresh();
      this.store.save(this.record);
    }
    return this.record;
  }

  save() {
    if (!this.record) return;
    this.store.save(this.record);
  }

  async enable(on) {
    if (typeof on !== "boolean") throw Error("Choose true or false.");
    if (on) {
      this.ensureRecord();
      this.record.enabled = true;
      this.save();
      this.relay.attempt = 0;
      this.relay.authRejected = false;
      this.relay.error = "";
      this.connectRelay();
    } else if (this.record) {
      this.record.enabled = false;
      this.save();
      this.stopRelay(true);
    }
    this.updateKeepAwake();
    this.emitChange();
  }

  async setRelayUrl(input) {
    const relayUrl = normalizeRelayUrl(input);
    this.ensureRecord();
    this.record.relayUrl = relayUrl;
    this.save();
    if (this.record.enabled) {
      this.stopRelay(false);
      this.relay.attempt = 0;
      this.relay.authRejected = false;
      this.connectRelay();
    }
    this.emitChange();
  }

  async setKeepAwake(on) {
    this.ensureRecord();
    this.record.keepAwake = !!on;
    this.save();
    this.updateKeepAwake();
    this.emitChange();
  }

  updateKeepAwake() {
    const wanted = !!(
      this.record?.enabled &&
      this.record.keepAwake &&
      (this.record.devices.length > 0 || this.offer || this.relay.registered)
    );
    if (wanted === this.keepAwakeActive) return;
    this.keepAwakeActive = wanted;
    try {
      this.cb.setKeepAwake?.(wanted);
    } catch {
      // Power saving control is best-effort.
    }
  }

  status() {
    const record = this.record;
    let relay = "off";
    if (!this.available()) relay = "unavailable";
    else if (!record?.enabled) relay = "off";
    else relay = this.relay.state || "off";
    return {
      available: this.available(),
      enabled: !!record?.enabled,
      relayUrl: record?.relayUrl || "",
      relay,
      relayError: this.relay.error || "",
      keepAwake: !!record?.keepAwake,
      keepAwakeActive: this.keepAwakeActive,
      hostId: record?.hostId || "",
      hostName: record?.hostName || this.store.hostName,
      fingerprint: record ? id.fingerprint(record.hostSignPub) : "",
      devices: (record?.devices || []).map((device) => ({
        id: device.id,
        name: device.name,
        platform: device.platform,
        scopes: device.scopes,
        pairedAt: device.pairedAt,
        lastSeenAt: device.lastSeenAt,
        connected: this.sessions.get(device.id)?.phase === "established",
      })),
      offer: this.offer
        ? {
            url: this.offer.url,
            code: this.offer.code,
            expiresAt: this.offer.exp,
            scopes: this.offer.scopes,
            pending: this.offer.pending
              ? {
                  id: this.offer.pending.id,
                  name: this.offer.pending.req.name,
                  platform: this.offer.pending.req.platform,
                  sas: this.offer.pending.sas,
                  expiresAt: this.offer.pending.exp,
                }
              : null,
          }
        : null,
      session: {
        connected: [...this.sessions.values()].filter(
          (session) => session.phase === "established",
        ).length,
        screenViewers: this.screenSubs.size,
        remoteVoice: !!this.voiceOwner,
      },
    };
  }

  emitChange() {
    if (this.closed) return;
    try {
      this.cb.onChange?.();
    } catch {
      // The dashboard refresh must never break the bridge.
    }
  }

  later(fn, ms) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  clearTimer(timer) {
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  // ---------- relay connection ----------

  stopRelay(pause) {
    this.clearTimer(this.relay.reconnectTimer);
    this.relay.reconnectTimer = null;
    this.clearTimer(this.relay.connectTimer);
    this.relay.connectTimer = null;
    const ws = this.relay.ws;
    this.relay.ws = null;
    this.relay.registered = false;
    if (ws) {
      try {
        if (pause && ws.readyState === 1)
          ws.send(JSON.stringify({ t: "channel.pause" }));
        if (ws.readyState === 1) ws.close(1000);
        else ws.terminate?.();
      } catch {
        try {
          ws.terminate?.();
        } catch {}
      }
    }
    this.handleRelayDown();
    if (!this.record?.enabled) this.relay.state = "off";
  }

  connectRelay() {
    if (this.closed || !this.record?.enabled) return;
    if (!this.available()) {
      this.relay.state = "unavailable";
      this.emitChange();
      return;
    }
    if (this.relay.ws) return;
    let relayUrl;
    try {
      relayUrl = normalizeRelayUrl(this.record.relayUrl);
    } catch {
      this.relay.state = "not_configured";
      this.relay.error = "Set a relay URL to connect.";
      this.emitChange();
      return;
    }
    this.relay.state = "connecting";
    this.relay.error = "";
    this.relay.authRejected = false;
    let ws;
    try {
      ws = new this.WebSocket(wsOrigin(relayUrl) + P.relayPaths.host, {
        handshakeTimeout: P.limits.hostRegisterTimeoutMs,
        perMessageDeflate: false,
      });
    } catch {
      this.relay.state = "offline";
      this.relay.error = "Relay unreachable. Retrying…";
      this.scheduleReconnect();
      this.emitChange();
      return;
    }
    this.relay.ws = ws;
    this.relay.registered = false;
    this.clearTimer(this.relay.connectTimer);
    this.relay.connectTimer = this.later(() => {
      if (this.relay.ws === ws && !this.relay.registered) {
        try {
          ws.terminate?.();
        } catch {}
      }
    }, P.limits.hostRegisterTimeoutMs);
    ws.on("open", () => {
      if (this.relay.ws !== ws || !this.record) return;
      const devices = {};
      for (const device of this.record.devices)
        devices[device.id] = device.tokenHash;
      this.sendRelay({
        t: "register",
        v: P.protocolVersion,
        hostId: this.record.hostId,
        hostToken: this.record.hostToken,
        devices,
      });
    });
    ws.on("message", (data, isBinary) => {
      if (this.relay.ws !== ws || this.closed) return;
      if (isBinary) {
        this.onRelayBinary(Buffer.from(data));
        return;
      }
      let message;
      try {
        message = parseJson(Buffer.from(data), 65536);
      } catch {
        return;
      }
      this.onRelayJson(message, ws);
    });
    ws.on("error", () => {});
    ws.on("close", (code) => {
      if (this.relay.ws !== ws) return;
      this.relay.ws = null;
      this.relay.registered = false;
      this.clearTimer(this.relay.connectTimer);
      this.relay.connectTimer = null;
      if (this.closed) return;
      const refused = this.relay.authRejected || code === P.closeCodes.badCredential;
      this.relay.authRejected = false;
      this.handleRelayDown();
      if (!this.record?.enabled) {
        this.relay.state = "off";
        this.relay.error = "";
      } else if (refused) {
        this.relay.state = "auth_error";
        this.relay.error =
          "The relay refused this host. Restart the relay or turn phone access off and on.";
      } else {
        this.relay.state = "offline";
        this.relay.error = "Relay unreachable. Retrying…";
        this.scheduleReconnect();
      }
      this.updateKeepAwake();
      this.emitChange();
    });
    this.emitChange();
  }

  scheduleReconnect() {
    if (this.closed || !this.record?.enabled || this.relay.reconnectTimer) return;
    const steps = [500, 1000, 2000, 3000, 5000, 8000, 10000];
    const base = steps[Math.min(this.relay.attempt, steps.length - 1)];
    this.relay.attempt++;
    const delay = base + Math.floor(Math.random() * 250);
    this.relay.reconnectTimer = this.later(() => {
      this.relay.reconnectTimer = null;
      this.connectRelay();
    }, delay);
  }

  sendRelay(message) {
    const ws = this.relay.ws;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  onRelayJson(message, ws) {
    if (message.t === "registered") {
      this.clearTimer(this.relay.connectTimer);
      this.relay.connectTimer = null;
      this.relay.registered = true;
      this.relay.state = "online";
      this.relay.error = "";
      this.relay.attempt = 0;
      this.updateKeepAwake();
      this.emitChange();
      return;
    }
    if (!this.relay.registered) {
      if (message.t === "error") {
        this.relay.authRejected = true;
        try {
          ws.close(P.closeCodes.badCredential);
        } catch {}
      }
      return;
    }
    if (message.t === "peer.attach") {
      if (
        typeof message.peer === "string" &&
        this.record?.devices.some((device) => device.id === message.peer)
      ) {
        // A phone replaced its socket. Its old session keys and counters no
        // longer apply, so the new lane always starts a fresh handshake.
        this.dropSession(message.peer, { closePeer: false });
        this.emitChange();
      }
      return;
    }
    if (message.t === "peer.detach") {
      if (typeof message.peer !== "string") return;
      this.onPeerDetached(message.peer);
      return;
    }
    if (message.t === "ping") {
      this.sendRelay({ t: "pong" });
      return;
    }
    // peer.attach, offer.added, device.registered, device.revoked and pong
    // need no host-side bookkeeping here.
  }

  onRelayBinary(wire) {
    if (wire.length < 17 || wire[0] !== 1) return;
    const peer = id.b64u(wire.subarray(1, 17));
    const payload = wire.subarray(17);
    if (payload.length === 0 || payload.length > P.maxE2eFrame) return;
    if (this.offer?.pairId === peer || this.pendingCompletions.has(peer)) {
      this.handlePairPayload(peer, payload);
      return;
    }
    if (!this.record) return;
    const device = this.record.devices.find((item) => item.id === peer);
    if (device) this.handleSessionPayload(device, peer, payload);
  }

  sendRelayBinary(peerB64, payload) {
    const ws = this.relay.ws;
    if (!ws || ws.readyState !== 1) throw Error("Relay offline.");
    const peer = id.unb64u(peerB64, 16);
    const wire = Buffer.allocUnsafe(17 + payload.length);
    wire[0] = 2;
    peer.copy(wire, 1);
    payload.copy(wire, 17);
    ws.send(wire);
  }

  handleRelayDown() {
    this.cleanupPairing();
    this.dropAllSessions(true);
    this.wakeScreenWait();
    this.updateKeepAwake();
  }

  closePeer(peerB64, code = P.closeCodes.protocol) {
    if (!this.relay.registered) return;
    this.sendRelay({ t: "peer.close", peer: peerB64, code });
  }

  onPeerDetached(peerB64) {
    if (this.offer?.pairId === peerB64) {
      this.cancelOffer();
      return;
    }
    if (this.offer?.pending?.peer === peerB64) {
      this.clearTimer(this.offer.pending.timer);
      this.offer.pending = null;
      this.emitChange();
    }
    const completion = this.pendingCompletions.get(peerB64);
    if (completion) {
      this.clearTimer(completion.timer);
      this.pendingCompletions.delete(peerB64);
    }
    if (this.record?.devices.some((device) => device.id === peerB64)) {
      this.dropSession(peerB64, { closePeer: false });
      this.emitChange();
    }
  }

  // ---------- pairing ----------

  startPairing(rawScopes) {
    const record = this.ensureRecord();
    if (!record.enabled)
      throw Error("Turn Phone access on before showing a pairing code.");
    if (this.relay.state !== "online" || !this.relay.registered)
      throw Error("The relay is not connected yet. Check the relay URL and try again.");
    const chosen = P.cleanScopes(rawScopes);
    if (!chosen.length) throw Error("Choose at least one phone permission.");
    if (this.record.devices.length >= P.maxDevices)
      throw Error("Too many paired phones. Revoke one first.");
    this.cancelOffer();
    const pairId = id.b64u(this.randomBytes(16));
    const pairSecret = id.b64u(this.randomBytes(32));
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const exp = this.now() + P.pairOfferTtlMs;
    const descriptor = {
      v: P.protocolVersion,
      relay: record.relayUrl,
      hostId: record.hostId,
      hostName: record.hostName,
      hostSignPub: record.hostSignPub,
      pairId,
      scopes: chosen,
      exp,
    };
    const bundle = id.b64u(JSON.stringify({ ...descriptor, pairSecret }));
    const offer = {
      pairId,
      peerB64: pairId,
      pairSecret,
      code,
      exp,
      scopes: chosen,
      descriptor,
      url: record.relayUrl + "/#p=" + bundle,
      attempts: 0,
      pending: null,
      timer: null,
    };
    offer.timer = this.later(() => {
      if (this.offer === offer) this.cancelOffer();
    }, P.pairOfferTtlMs);
    this.offer = offer;
    const sent = this.sendRelay({
      t: "offer.add",
      pairId,
      code,
      exp,
      descriptor,
    });
    if (!sent) {
      this.clearTimer(offer.timer);
      this.offer = null;
      throw Error("The relay is not connected yet. Try again.");
    }
    this.updateKeepAwake();
    this.emitChange();
    return this.status().offer;
  }

  cancelOffer(silent = false) {
    const offer = this.offer;
    if (!offer) return;
    this.clearTimer(offer.timer);
    if (offer.pending) {
      this.clearTimer(offer.pending.timer);
      if (!silent)
        this.sendPair(offer.pending.peer, {
          t: "pairDenied",
          v: P.protocolVersion,
          reason: "Pairing was cancelled on the PC.",
        });
      offer.pending = null;
    }
    this.offer = null;
    this.sendRelay({ t: "offer.cancel", pairId: offer.pairId });
    this.updateKeepAwake();
    if (!silent) this.emitChange();
  }

  cleanupPairing() {
    const offer = this.offer;
    if (offer) {
      this.clearTimer(offer.timer);
      if (offer.pending) this.clearTimer(offer.pending.timer);
      this.offer = null;
    }
    for (const completion of this.pendingCompletions.values()) {
      this.clearTimer(completion.timer);
      this.pendingCompletions.delete(completion.peer);
    }
  }

  async allowPairing(requestId, allow) {
    const offer = this.offer;
    const pending = offer?.pending;
    if (!pending || pending.id !== requestId)
      throw Error("That pairing request is no longer waiting.");
    this.clearTimer(pending.timer);
    if (!allow) {
      offer.pending = null;
      this.sendPair(pending.peer, {
        t: "pairDenied",
        v: P.protocolVersion,
        reason: "Pairing was declined on the PC.",
      });
      this.cancelOffer();
      return;
    }
    if (this.now() > offer.exp || this.now() > pending.exp) {
      offer.pending = null;
      this.sendPair(pending.peer, {
        t: "pairDenied",
        v: P.protocolVersion,
        reason: "This pairing code expired. Show a new code on your PC.",
      });
      this.cancelOffer();
      throw Error("This pairing code expired. Show a new code.");
    }
    offer.pending = null;
    this.completePairing(offer, pending.req, pending.transcriptHash);
  }

  sendPair(peerB64, message) {
    try {
      this.sendRelayBinary(peerB64, Buffer.concat([Buffer.from([P.handshake]), text(JSON.stringify(message))]));
    } catch {
      // A closed pairing lane needs no response.
    }
  }

  handlePairPayload(peerB64, payload) {
    if (payload[0] !== P.handshake) return;
    let msg;
    try {
      msg = parseJson(payload.subarray(1));
    } catch {
      return;
    }
    try {
      if (msg.t === "pairRequest") this.handlePairRequest(peerB64, msg);
      else if (msg.t === "pairComplete") this.handlePairComplete(peerB64, msg);
    } catch {
      // Never expose internal errors to the pairing peer.
      this.sendPair(peerB64, {
        t: "pairDenied",
        v: P.protocolVersion,
        reason: "Pairing could not be completed. Show a new code on your PC.",
      });
      if (this.offer?.pending?.peer === peerB64) this.cancelOffer();
    }
  }

  parsePairRequest(offer, msg) {
    if (!msg || msg.v !== P.protocolVersion || msg.pairId !== offer.pairId)
      throw Error("Invalid pairing request.");
    const deviceSignPub = id.cleanPublicJwk(msg.deviceSignPub);
    const ephPub = id.cleanPublicJwk(msg.ephPub);
    const deviceId = String(msg.deviceId || "");
    id.unb64u(deviceId, 16);
    if (deviceId !== id.deviceIdFor(deviceSignPub))
      throw Error("Device identity mismatch.");
    id.unb64u(msg.clientNonce, 32);
    const name = cleanName(msg.name);
    if (!name) throw Error("A device name is required.");
    const platform = cleanPlatform(msg.platform);
    const core = {
      v: P.protocolVersion,
      pairId: offer.pairId,
      deviceId,
      name,
      platform,
      deviceSignPub,
      ephPub,
      clientNonce: msg.clientNonce,
    };
    const requestBytes = id.canonical(core);
    const transcriptHash = id.sha256(
      "jiwa-pair-transcript/v1\0",
      requestBytes,
    );
    return { core, requestBytes, transcriptHash };
  }

  failPairAttempt(offer, peerB64, reason) {
    offer.attempts++;
    this.sendPair(peerB64, {
      t: "pairDenied",
      v: P.protocolVersion,
      reason,
    });
    if (offer.attempts >= P.pairingCodeAttempts) this.cancelOffer();
  }

  handlePairRequest(peerB64, msg) {
    const offer = this.offer;
    if (!offer || offer.peerB64 !== peerB64) {
      this.sendPair(peerB64, {
        t: "pairDenied",
        v: P.protocolVersion,
        reason: "This pairing code expired. Show a new code on your PC.",
      });
      return;
    }
    if (this.now() > offer.exp) {
      this.sendPair(peerB64, {
        t: "pairDenied",
        v: P.protocolVersion,
        reason: "This pairing code expired. Show a new code on your PC.",
      });
      this.cancelOffer();
      return;
    }
    let parsed;
    try {
      parsed = this.parsePairRequest(offer, msg);
    } catch {
      this.failPairAttempt(offer, peerB64, "Pairing could not be verified. Show a new code on your PC.");
      return;
    }
    const existing = this.record.devices.some(
      (device) => device.id === parsed.core.deviceId,
    );
    if (!existing && this.record.devices.length >= P.maxDevices) {
      this.sendPair(peerB64, {
        t: "pairDenied",
        v: P.protocolVersion,
        reason: "This PC has reached its paired phone limit.",
      });
      return;
    }
    if (typeof msg.proof === "string") {
      let valid = false;
      try {
        const expected = id.hmac(
          id.unb64u(offer.pairSecret, 32),
          info("jiwa-pair-request/v1\0", Buffer.from(parsed.requestBytes, "utf8")),
        );
        valid = id.equalBytes(id.unb64u(msg.proof, 32), expected);
      } catch {
        valid = false;
      }
      if (!valid) {
        this.failPairAttempt(offer, peerB64, "Pairing could not be verified. Show a new code on your PC.");
        return;
      }
      this.completePairing(offer, parsed.core, parsed.transcriptHash);
      return;
    }
    if (typeof msg.code === "string" && /^\d{6}$/.test(msg.code)) {
      if (!id.equalBytes(Buffer.from(msg.code), Buffer.from(offer.code))) {
        this.failPairAttempt(offer, peerB64, "Pairing code is not correct.");
        return;
      }
      if (offer.pending) {
        this.sendPair(peerB64, {
          t: "pairDenied",
          v: P.protocolVersion,
          reason: "Another pairing request is already waiting on the PC.",
        });
        return;
      }
      const sas = id.deriveSas(parsed.transcriptHash);
      const pending = {
        id: id.b64u(this.randomBytes(8)),
        peer: peerB64,
        pairId: offer.pairId,
        req: parsed.core,
        transcriptHash: parsed.transcriptHash,
        sas,
        exp: this.now() + Math.min(P.pairApprovalTtlMs, offer.exp - this.now()),
        timer: null,
      };
      pending.timer = this.later(() => {
        if (this.offer?.pending !== pending) return;
        this.offer.pending = null;
        this.sendPair(peerB64, {
          t: "pairDenied",
          v: P.protocolVersion,
          reason: "Pairing timed out. Show a new code on your PC.",
        });
        this.cancelOffer();
      }, Math.max(0, pending.exp - this.now()));
      offer.pending = pending;
      this.sendPair(peerB64, {
        t: "pairPending",
        v: P.protocolVersion,
        hostName: this.record.hostName,
        sas,
      });
      this.emitChange();
      return;
    }
    this.failPairAttempt(offer, peerB64, "Pairing could not be verified. Show a new code on your PC.");
  }

  completePairing(offer, req, transcriptHash) {
    const hostEph = id.generateEcdh();
    const serverNonce = id.b64u(this.randomBytes(32));
    const helloCore = {
      v: P.protocolVersion,
      pairId: offer.pairId,
      deviceId: req.deviceId,
      clientEphPub: req.ephPub,
      clientNonce: req.clientNonce,
      serverEphPub: hostEph.publicJwk,
      serverNonce,
    };
    const sig = id.b64u(
      id.sign(
        this.record.hostSignKey,
        info("jiwa-pair-ok/v1\0", Buffer.from(id.canonical(helloCore), "utf8")),
      ),
    );
    const secret = id.ecdh(hostEph.privateKey, req.ephPub);
    const salt = Buffer.concat([
      id.unb64u(req.clientNonce, 32),
      id.unb64u(serverNonce, 32),
    ]);
    const pairKey = id.hkdf(
      secret,
      salt,
      info("jiwa-pair/v1\0", transcriptHash),
      32,
    );
    const peerB64 = offer.peerB64;
    const completion = {
      peer: peerB64,
      pairId: offer.pairId,
      req,
      scopes: offer.scopes,
      pairKey,
      timer: null,
    };
    this.clearTimer(offer.timer);
    if (offer.pending) this.clearTimer(offer.pending.timer);
    this.offer = null;
    this.sendRelay({ t: "offer.cancel", pairId: offer.pairId });
    this.pendingCompletions.set(peerB64, completion);
    completion.timer = this.later(() => {
      if (this.pendingCompletions.get(peerB64) === completion) {
        this.pendingCompletions.delete(peerB64);
        this.closePeer(peerB64, P.closeCodes.protocol);
      }
    }, 15000);
    this.sendPair(peerB64, {
      t: "pairOk",
      v: P.protocolVersion,
      pairId: offer.pairId,
      deviceId: req.deviceId,
      ephPub: hostEph.publicJwk,
      serverNonce,
      sig,
    });
    this.updateKeepAwake();
    this.emitChange();
  }

  handlePairComplete(peerB64, msg) {
    const completion = this.pendingCompletions.get(peerB64);
    if (!completion) return;
    if (
      msg.v !== P.protocolVersion ||
      msg.pairId !== completion.pairId ||
      msg.deviceId !== completion.req.deviceId
    )
      throw Error("Invalid pairing completion.");
    id.unb64u(msg.tokenHash, P.maxTokenHashBytes);
    const expected = id.hmac(
      completion.pairKey,
      info(
        "jiwa-pair-complete/v1\0",
        Buffer.from(
          id.canonical({
            v: P.protocolVersion,
            pairId: completion.pairId,
            deviceId: completion.req.deviceId,
            tokenHash: msg.tokenHash,
          }),
          "utf8",
        ),
      ),
    );
    if (!id.equalBytes(id.unb64u(msg.mac, 32), expected)) {
      this.clearTimer(completion.timer);
      this.pendingCompletions.delete(peerB64);
      this.closePeer(peerB64, P.closeCodes.badCredential);
      return;
    }
    const req = completion.req;
    const device = {
      id: req.deviceId,
      name: req.name,
      platform: req.platform,
      signPub: req.deviceSignPub,
      tokenHash: msg.tokenHash,
      scopes: completion.scopes,
      pairedAt: this.now(),
      lastSeenAt: 0,
    };
    const previous = this.record.devices.filter((item) => item.id !== device.id);
    if (previous.length >= P.maxDevices) throw Error("Device limit reached.");
    const savePrevious = this.record.devices;
    this.record.devices = [...previous, device];
    try {
      this.save();
    } catch (error) {
      this.record.devices = savePrevious;
      throw error;
    }
    this.clearTimer(completion.timer);
    this.pendingCompletions.delete(peerB64);
    this.sendRelay({
      t: "device.register",
      deviceId: device.id,
      tokenHash: device.tokenHash,
    });
    const mac = id.b64u(
      id.hmac(
        completion.pairKey,
        info(
          "jiwa-pair-done/v1\0",
          Buffer.from(
            id.canonical({
              v: P.protocolVersion,
              pairId: completion.pairId,
              deviceId: req.deviceId,
            }),
            "utf8",
          ),
        ),
      ),
    );
    this.sendPair(peerB64, {
      t: "pairDone",
      v: P.protocolVersion,
      pairId: completion.pairId,
      deviceId: req.deviceId,
      mac,
    });
    this.pushEvent("pair", "Phone paired: " + device.name);
    this.updateKeepAwake();
    this.emitChange();
  }

  async revokeDevice(deviceId) {
    const record = this.ensureRecord();
    const index = record.devices.findIndex((device) => device.id === deviceId);
    if (index < 0) throw Error("That phone is already removed.");
    const [removed] = record.devices.splice(index, 1);
    this.save();
    if (this.voiceOwner === deviceId) {
      this.voiceOwner = null;
      try {
        this.cb.stop?.();
      } catch {}
    }
    this.sessions.delete(deviceId);
    this.screenSubs.delete(deviceId);
    this.wakeScreenWait();
    if (this.relay.registered)
      this.sendRelay({ t: "device.revoke", deviceId });
    this.pushEvent("pair", "Phone removed: " + removed.name);
    this.updateKeepAwake();
    this.emitChange();
    this.scheduleState();
  }

  // ---------- device sessions ----------

  handleSessionPayload(device, peerB64, payload) {
    let session = this.sessions.get(device.id);
    if (!session) {
      session = {
        deviceId: device.id,
        peer: peerB64,
        phase: "hello",
        createdAt: this.now(),
        lastSeenAt: this.now(),
        keys: null,
        transcriptHash: null,
        sendCounter: 0,
        recvCounter: 0,
        voicePending: Buffer.alloc(0),
        voiceRate: 24000,
      };
      this.sessions.set(device.id, session);
    }
    session.lastSeenAt = this.now();
    try {
      const type = payload[0];
      if (type === P.handshake) {
        this.handleSessionHandshake(session, device, parseJson(payload.subarray(1)));
      } else if (type === P.sealed) {
        if (session.phase !== "established" || !session.keys)
          throw Error("Session is not established.");
        const opened = id.open(
          session.keys.m2h,
          payload.subarray(1),
          {
            sessionId: session.keys.sessionId,
            direction: P.direction.deviceToHost,
            counter: session.recvCounter,
          },
        );
        session.recvCounter++;
        if (opened.kind === P.kind.control) {
          this.handleControl(session, device, parseJson(opened.plaintext));
        } else if (opened.kind === P.kind.audioIn) {
          this.handleAudioIn(session, opened.plaintext);
        } else {
          throw Error("Unexpected frame kind.");
        }
      } else {
        throw Error("Unknown payload.");
      }
    } catch (error) {
      this.dropSession(device.id, {
        closePeer: true,
        code:
          error?.code === "AUTH_REJECTED"
            ? P.closeCodes.badCredential
            : P.closeCodes.protocol,
      });
      this.emitChange();
    }
  }

  handleSessionHandshake(session, device, msg) {
    if (msg.v !== P.protocolVersion) throw Error("Unsupported version.");
    if (msg.t === "clientHello") {
      if (session.phase !== "hello" || session.helloSeen)
        throw Error("Unexpected handshake.");
      if (msg.deviceId !== device.id) throw Error("Device mismatch.");
      const clientEphPub = id.cleanPublicJwk(msg.ephPub);
      id.unb64u(msg.clientNonce, 32);
      const hostEph = id.generateEcdh();
      const serverNonce = id.b64u(this.randomBytes(32));
      const helloCore = {
        v: P.protocolVersion,
        deviceId: device.id,
        clientEphPub,
        clientNonce: msg.clientNonce,
        serverEphPub: hostEph.publicJwk,
        serverNonce,
      };
      const sigHost = id.b64u(
        id.sign(
          this.record.hostSignKey,
          info("jiwa-session-hello/v1\0", Buffer.from(id.canonical(helloCore), "utf8")),
        ),
      );
      const transcriptBytes = Buffer.from(
        id.canonical({ ...helloCore, sigHost }),
        "utf8",
      );
      const transcriptHash = id.sha256(
        "jiwa-session-transcript/v1\0",
        transcriptBytes,
      );
      const secret = id.ecdh(hostEph.privateKey, clientEphPub);
      const salt = Buffer.concat([
        id.unb64u(msg.clientNonce, 32),
        id.unb64u(serverNonce, 32),
      ]);
      const material = id.hkdf(
        secret,
        salt,
        info("jiwa-session/v1\0", transcriptHash),
        80,
      );
      session.keys = {
        m2h: material.subarray(0, 32),
        h2m: material.subarray(32, 64),
        sessionId: material.subarray(64, 80),
      };
      session.transcriptHash = transcriptHash;
      session.helloSeen = true;
      session.phase = "auth";
      this.sendHandshake(session.peer, {
        t: "serverHello",
        v: P.protocolVersion,
        deviceId: device.id,
        ephPub: hostEph.publicJwk,
        serverNonce,
        sig: sigHost,
      });
      return;
    }
    if (msg.t === "clientAuth") {
      if (session.phase !== "auth" || !session.keys)
        throw Error("Unexpected authentication.");
      const sig = id.unb64u(msg.sig, 64);
      const expected = info("jiwa-session-auth/v1\0", session.transcriptHash);
      if (!id.verify(device.signPub, expected, sig)) {
        const error = Error("Device authentication failed.");
        error.code = "AUTH_REJECTED";
        throw error;
      }
      session.phase = "established";
      session.sendCounter = 0;
      session.recvCounter = 0;
      session.lastSeenAt = this.now();
      device.lastSeenAt = this.now();
      try {
        this.save();
      } catch {
        // A session can continue even if the last-seen timestamp cannot be saved.
      }
      this.sendControl(session, { t: "authOk", v: P.protocolVersion });
      this.sendState(session);
      this.pushEvent("phone", "Phone connected: " + device.name);
      this.emitChange();
      return;
    }
    throw Error("Unknown handshake.");
  }

  sendHandshake(peerB64, message) {
    const body = text(JSON.stringify(message));
    if (body.length > 16384) throw Error("Handshake too large.");
    this.sendRelayBinary(
      peerB64,
      Buffer.concat([Buffer.from([P.handshake]), body]),
    );
  }

  sendSealed(session, kind, plaintext) {
    if (session.phase !== "established" || !session.keys)
      throw Error("Session is not established.");
    if (session.sendCounter >= Number.MAX_SAFE_INTEGER)
      throw Error("Frame counter exhausted.");
    const frame = id.seal(
      session.keys.h2m,
      session.keys.sessionId,
      P.direction.hostToDevice,
      kind,
      session.sendCounter,
      plaintext,
    );
    if (frame.length > P.maxE2eFrame) throw Error("Frame too large.");
    session.sendCounter++;
    this.sendRelayBinary(
      session.peer,
      Buffer.concat([Buffer.from([P.sealed]), frame]),
    );
  }

  sendControl(session, message) {
    const body = text(JSON.stringify(message));
    if (body.length > 64 * 1024) throw Error("Control message too large.");
    this.sendSealed(session, P.kind.control, body);
  }

  sendReply(session, requestId, ok, data, error) {
    if (requestId == null) return;
    try {
      this.sendControl(session, {
        t: "reply",
        id: requestId,
        ok: !!ok,
        ...(ok && data !== undefined ? { data } : {}),
        ...(!ok ? { error: cleanLine(error || "Request failed.", 200) } : {}),
      });
    } catch {
      // The session closed before the reply could be sent.
    }
  }

  dropSession(deviceId, { closePeer = false, code = P.closeCodes.protocol } = {}) {
    const session = this.sessions.get(deviceId);
    if (!session) return;
    this.sessions.delete(deviceId);
    const wasScreen = this.screenSubs.delete(deviceId);
    if (wasScreen) this.noteScreenStopped();
    const wasVoice = this.voiceOwner === deviceId;
    if (wasVoice) {
      this.voiceOwner = null;
      try {
        this.cb.stop?.();
      } catch {}
      this.pushEvent("voice", "Phone disconnected. Voice stopped.");
    }
    if (session.phase === "established" && this.record) {
      const device = this.record.devices.find((item) => item.id === deviceId);
      if (device) this.pushEvent("phone", "Phone disconnected: " + device.name);
    }
    if (closePeer) this.closePeer(session.peer, code);
    this.wakeScreenWait();
    this.updateKeepAwake();
    this.scheduleState();
  }

  dropAllSessions(stopVoice = false) {
    const owner = this.voiceOwner;
    for (const session of this.sessions.values()) {
      this.clearTimer(session.pingTimer);
      if (session.phase === "established" && this.record) {
        const device = this.record.devices.find((item) => item.id === session.deviceId);
        if (device) this.pushEvent("phone", "Phone disconnected: " + device.name);
      }
    }
    this.sessions.clear();
    this.screenSubs.clear();
    this.wakeScreenWait();
    this.voiceOwner = null;
    if (owner && stopVoice) {
      try {
        this.cb.stop?.();
      } catch {}
    }
    this.scheduleState();
  }

  checkSessions() {
    // Established sessions are kept alive by the relay socket and the phone's
    // pings. Only failed/abandoned handshakes are reaped here; closing live
    // sessions on a quiet timer caused false disconnects when a phone paused.
    const cutoff = this.now() - 30000;
    for (const session of [...this.sessions.values()]) {
      if (session.phase !== "established" && session.lastSeenAt < cutoff) {
        this.dropSession(session.deviceId, {
          closePeer: true,
          code: P.closeCodes.peerDropped,
        });
        this.emitChange();
      }
    }
  }

  // ---------- control requests ----------

  handleControl(session, device, msg) {
    if (!msg || typeof msg.t !== "string") throw Error("Invalid control message.");
    const requestId = Number.isInteger(msg.id) ? msg.id : null;
    const has = (scope) => device.scopes.includes(scope);
    const state = this.cb.getState?.() || {};
    switch (msg.t) {
      case "ping":
        if (requestId != null) this.sendReply(session, requestId, true, { pong: true });
        else this.sendControl(session, { t: "pong" });
        return;
      case "pong":
        return;
      case "state.get":
        this.sendState(session);
        return;
      case "voice.start": {
        if (!has("voice")) return this.sendReply(session, requestId, false, undefined, "Voice access is off for this phone.");
        if (this.pendingVoiceStart || this.voiceOwner || state.voice)
          return this.sendReply(session, requestId, false, undefined, state.voice || this.voiceOwner ? "Voice is already active on the PC." : "Voice is starting. Try again.");
        if (state.reviewing)
          return this.sendReply(session, requestId, false, undefined, "Waiting for approval on the PC.");
        if (state.busy)
          return this.sendReply(session, requestId, false, undefined, "The PC is busy. Try again when Jiwa is free.");
        if (!state.directVoice)
          return this.sendReply(session, requestId, false, undefined, "Connect a direct voice model on the PC first.");
        this.pendingVoiceStart = true;
        Promise.resolve()
          .then(() => this.cb.startVoice?.())
          .then((data) => {
            this.pendingVoiceStart = false;
            if (
              this.sessions.get(session.deviceId) !== session ||
              session.phase !== "established"
            ) {
              try {
                this.cb.stop?.();
              } catch {}
              return;
            }
            this.voiceOwner = session.deviceId;
            session.voicePending = Buffer.alloc(0);
            session.voiceRate = Number(data?.rate) > 0 ? Number(data.rate) : 24000;
            this.sendReply(session, requestId, true, {
              rate: session.voiceRate,
              chunkMs: 20,
            });
            this.pushEvent("voice", "Phone started voice");
            this.emitChange();
            this.scheduleState();
          })
          .catch((error) => {
            this.pendingVoiceStart = false;
            this.sendReply(
              session,
              requestId,
              false,
              undefined,
              error?.message || "Voice could not start on the PC.",
            );
            this.scheduleState();
          });
        return;
      }
      case "voice.stop": {
        if (!has("voice"))
          return this.sendReply(session, requestId, false, undefined, "Voice access is off for this phone.");
        this.sendReply(session, requestId, true, { stopped: true });
        try {
          this.cb.stop?.();
        } catch {}
        return;
      }
      case "voice.muted": {
        if (!has("voice"))
          return this.sendReply(session, requestId, false, undefined, "Voice access is off for this phone.");
        const on = msg.on === true;
        try {
          this.cb.setMuted?.(on);
          this.sendReply(session, requestId, true, { muted: on });
        } catch (error) {
          this.sendReply(session, requestId, false, undefined, error?.message || "Could not change the microphone.");
        }
        return;
      }
      case "screen.subscribe": {
        if (!has("screen"))
          return this.sendReply(session, requestId, false, undefined, "Screen access is off for this phone.");
        const on = msg.on === true;
        if (!on) {
          this.screenSubs.delete(session.deviceId);
          this.sendReply(session, requestId, true, { subscribed: false });
          if (!this.screenSubs.size) {
            this.noteScreenStopped();
            this.wakeScreenWait();
          }
          this.emitChange();
          this.scheduleState();
          return;
        }
        if (state.screenAvailable === false || !this.cb.captureFrame)
          return this.sendReply(session, requestId, false, undefined, "Screen viewing isn't available on this PC.");
        const count = this.screenSubs.size;
        const fps = clamp(Number(msg.fps) || 1, 1000 / P.maxScreenIntervalMs, 1000 / P.minScreenIntervalMs);
        this.screenSubs.set(session.deviceId, {
          intervalMs: Math.round(1000 / fps),
          seq: 0,
        });
        this.sendReply(session, requestId, true, { subscribed: true, fps: Math.round(fps * 10) / 10 });
        if (!count) {
          this.pushEvent("screen", "Phone started viewing the screen");
          this.cb.onScreenViewers?.(this.screenSubs.size);
        }
        this.ensureScreenLoop();
        this.emitChange();
        this.scheduleState();
        return;
      }
      case "command.send": {
        if (!has("commands"))
          return this.sendReply(session, requestId, false, undefined, "Command access is off for this phone.");
        const command = typeof msg.text === "string" ? msg.text.trim() : "";
        if (!command || command.length > P.maxCommandChars)
          return this.sendReply(session, requestId, false, undefined, "Use a command up to 5,000 characters.");
        if (state.reviewing)
          return this.sendReply(session, requestId, false, undefined, "Waiting for approval on the PC. Finish that first.");
        if (state.voice)
          return this.sendReply(session, requestId, false, undefined, "Jiwa is listening on the PC. Stop voice first.");
        if (state.busy)
          return this.sendReply(session, requestId, false, undefined, "The PC is busy. Try again when Jiwa is free.");
        try {
          const accepted = this.cb.command?.(command);
          if (accepted === false) throw Error("The PC is busy. Try again when Jiwa is free.");
          this.sendReply(session, requestId, true, { accepted: true });
          this.pushEvent("command", "Phone request: " + cleanLine(command, 160));
        } catch (error) {
          this.sendReply(session, requestId, false, undefined, error?.message || "The PC could not accept that command.");
        }
        return;
      }
      case "command.stop": {
        if (!has("commands") && !has("voice"))
          return this.sendReply(session, requestId, false, undefined, "Stop access is off for this phone.");
        this.sendReply(session, requestId, true, { stopped: true });
        try {
          this.cb.stop?.();
        } catch {}
        return;
      }
      case "device.unpair": {
        const record = this.record;
        const index = record.devices.findIndex((item) => item.id === device.id);
        if (index >= 0) {
          record.devices.splice(index, 1);
          this.save();
          this.sendRelay({ t: "device.revoke", deviceId: device.id });
          this.pushEvent("pair", "Phone removed: " + device.name);
        }
        this.sendReply(session, requestId, true, { removed: true });
        this.dropSession(device.id, { closePeer: false });
        this.updateKeepAwake();
        this.emitChange();
        return;
      }
      default:
        throw Error("Unknown control message.");
    }
  }

  handleAudioIn(session, bytes) {
    if (this.voiceOwner !== session.deviceId) return;
    if (!bytes.length) return;
    if (bytes.length % 2 !== 0 || bytes.length > P.maxAudioPacketBytes)
      throw Error("Invalid audio packet.");
    session.voicePending = Buffer.concat([session.voicePending, bytes]);
    if (session.voicePending.length > P.maxPendingVoiceBytes) {
      session.voicePending = Buffer.from(
        session.voicePending.subarray(
          session.voicePending.length - P.maxPendingVoiceBytes,
        ),
      );
    }
    const chunkBytes = Math.max(2, Math.round((session.voiceRate / 50) * 2));
    while (session.voicePending.length >= chunkBytes) {
      const chunk = Buffer.from(session.voicePending.subarray(0, chunkBytes));
      session.voicePending = session.voicePending.subarray(chunkBytes);
      try {
        this.cb.feedAudio?.(chunk);
      } catch {}
    }
  }

  // ---------- state and events ----------

  scheduleState() {
    if (this.closed || this.eventsTimer) return;
    this.eventsTimer = setTimeout(() => {
      this.eventsTimer = null;
      if (!this.closed) this.broadcastState();
    }, 60);
  }

  broadcastState() {
    if (!this.record) return;
    for (const session of this.sessions.values()) {
      if (session.phase !== "established") continue;
      try {
        this.sendState(session);
      } catch {
        this.dropSession(session.deviceId, {
          closePeer: true,
          code: P.closeCodes.protocol,
        });
      }
    }
  }

  sendState(session) {
    const device = this.record?.devices.find((item) => item.id === session.deviceId);
    if (!device) return;
    this.sendControl(session, { t: "state", state: this.buildSnapshot(session, device) });
  }

  buildSnapshot(session, device) {
    const host = this.cb.getState?.() || {};
    let owner = null;
    if (host.voice) {
      if (this.voiceOwner === session.deviceId) owner = "phone";
      else if (this.voiceOwner) owner = "other";
      else owner = "pc";
    }
    return {
      v: P.protocolVersion,
      hostId: this.record.hostId,
      hostName: this.record.hostName,
      scopes: device.scopes.slice(),
      state: {
        status: host.status || "idle",
        headline: cleanLine(host.headline || "Ready", 160),
        active: !!host.active,
        busy: !!host.busy,
        reviewing: !!host.reviewing,
        voice: {
          active: !!host.voice,
          owner,
          muted: !!host.muted,
          model: cleanLine(host.sessionModel || "", 80),
        },
        plan: host.planProgress || null,
        transcript: { ...this.transcript },
        screenViewers: this.screenSubs.size,
      },
      capabilities: {
        voice: !!host.directVoice,
        screen: host.screenAvailable !== false,
        commands: true,
      },
      eventSeq: this.eventSeq,
      events: this.events.slice(-P.eventLimit),
      serverTime: this.now(),
    };
  }

  pushEvent(kind, textValue) {
    const clean = cleanLine(textValue, 300);
    if (!clean) return;
    const event = { seq: ++this.eventSeq, at: this.now(), kind: cleanLine(kind, 24) || "note", text: clean };
    this.events.push(event);
    while (this.events.length > P.eventLimit) this.events.shift();
    for (const session of this.sessions.values()) {
      if (session.phase !== "established") continue;
      try {
        this.sendControl(session, { t: "event", event });
      } catch {
        this.dropSession(session.deviceId, {
          closePeer: true,
          code: P.closeCodes.protocol,
        });
      }
    }
    this.scheduleState();
  }

  // ---------- main process hooks ----------

  onUi(name, data) {
    switch (name) {
      case "partial":
        this.transcript.partial = cleanLine(data, 500);
        this.scheduleState();
        break;
      case "heard":
        this.transcript.heard = cleanLine(data, 500);
        this.transcript.partial = this.transcript.heard;
        this.scheduleState();
        break;
      case "answering":
        this.transcript.reply = cleanLine(data, 6000);
        this.transcript.partial = "";
        this.scheduleState();
        break;
      case "status":
      case "listening":
      case "busy":
      case "muted":
        this.scheduleState();
        break;
      case "review": {
        const reviewing = !!data;
        if (reviewing && !this.wasReviewing)
          this.pushEvent("review", "Waiting for approval on the PC");
        this.wasReviewing = reviewing;
        this.scheduleState();
        break;
      }
      case "end": {
        const info = data && typeof data === "object" ? data : {};
        const body =
          info.kind === "notice"
            ? cleanLine(info.notice?.title || info.notice?.text || "Notice", 300)
            : cleanLine(info.text, 300);
        if (info.kind === "reply" && typeof info.text === "string")
          this.transcript.reply = cleanLine(info.text, 6000);
        if (info.kind !== "paused") this.transcript.partial = "";
        this.transcript.heard = "";
        this.pushEvent(info.kind || "note", body || "Done");
        break;
      }
      case "reset":
      case "cancel":
      case "stop":
        this.transcript.partial = "";
        this.transcript.heard = "";
        if (name !== "end") this.wasReviewing = false;
        this.scheduleState();
        break;
      default:
        break;
    }
  }

  onHostEvent(payload) {
    if (!payload || typeof payload.kind !== "string") return;
    if (["done", "error"].includes(payload.kind))
      this.pushEvent(payload.kind, payload.text || payload.kind);
    this.scheduleState();
  }

  voiceStopped() {
    if (this.voiceOwner) {
      this.voiceOwner = null;
      this.transcript.partial = "";
      this.transcript.heard = "";
      this.pushEvent("voice", "Voice session ended");
      this.emitChange();
      this.scheduleState();
    } else {
      this.scheduleState();
    }
  }

  clearVoiceOwner(reason = "Voice moved to the PC") {
    if (!this.voiceOwner) return;
    this.voiceOwner = null;
    this.pushEvent("voice", reason);
    this.emitChange();
    this.scheduleState();
  }

  hasRemoteVoice() {
    return !!this.voiceOwner;
  }

  voiceOut(chunk) {
    if (!this.voiceOwner) return;
    const session = this.sessions.get(this.voiceOwner);
    if (!session || session.phase !== "established") return;
    try {
      this.sendSealed(session, P.kind.audioOut, Buffer.from(chunk));
    } catch {
      this.dropSession(session.deviceId, {
        closePeer: true,
        code: P.closeCodes.protocol,
      });
      this.emitChange();
    }
  }

  silence() {
    if (!this.voiceOwner) return;
    const session = this.sessions.get(this.voiceOwner);
    if (!session || session.phase !== "established") return;
    try {
      this.sendControl(session, { t: "audio.silence" });
    } catch {}
  }

  stopRemoteSession() {
    const hadScreen = this.screenSubs.size > 0;
    for (const [deviceId] of [...this.screenSubs]) {
      const session = this.sessions.get(deviceId);
      if (session?.phase !== "established") continue;
      try {
        this.sendControl(session, {
          t: "screen.error",
          message: "Screen viewing was stopped on the PC.",
        });
      } catch {}
    }
    this.screenSubs.clear();
    this.wakeScreenWait();
    if (hadScreen) {
      this.pushEvent("screen", "Screen viewing stopped on the PC");
      this.cb.onScreenViewers?.(0);
    }
    try {
      this.cb.stop?.();
    } catch {}
    this.emitChange();
    this.scheduleState();
  }

  // ---------- screen viewing ----------

  noteScreenStopped() {
    if (this.screenSubs.size === 0) {
      this.pushEvent("screen", "Phone stopped viewing the screen");
      this.cb.onScreenViewers?.(0);
    }
  }

  wakeScreenWait() {
    if (!this.screenWait) return;
    const wait = this.screenWait;
    this.screenWait = null;
    clearTimeout(wait.timer);
    wait.resolve();
  }

  ensureScreenLoop() {
    if (this.screenLoop || !this.screenSubs.size || !this.relay.registered) return;
    this.screenLoop = this.runScreenLoop()
      .catch(() => {})
      .finally(() => {
        this.screenLoop = null;
        if (this.screenSubs.size && this.relay.registered && !this.closed)
          this.ensureScreenLoop();
      });
  }

  async runScreenLoop() {
    while (!this.closed && this.relay.registered && this.screenSubs.size) {
      const started = this.now();
      let captured = null;
      let failure = "";
      try {
        captured = await this.cb.captureFrame?.();
        if (!captured || !captured.jpeg || !captured.jpeg.length)
          throw Error("empty");
      } catch {
        failure = "Screen capture isn't available. Check screen recording permission on the PC.";
      }
      if (this.closed || !this.relay.registered || !this.screenSubs.size) break;
      if (failure) {
        for (const [deviceId] of [...this.screenSubs]) {
          const session = this.sessions.get(deviceId);
          if (session?.phase === "established") {
            try {
              this.sendControl(session, { t: "screen.error", message: failure });
            } catch {}
          }
        }
        this.screenSubs.clear();
        this.pushEvent("screen", "Screen viewing stopped: " + failure);
        this.cb.onScreenViewers?.(0);
        this.emitChange();
        break;
      }
      const ws = this.relay.ws;
      if (!ws || ws.readyState !== 1) break;
      if (!(ws.bufferedAmount > 1024 * 1024)) {
        for (const [deviceId, sub] of [...this.screenSubs]) {
          const session = this.sessions.get(deviceId);
          if (!session || session.phase !== "established") {
            this.screenSubs.delete(deviceId);
            continue;
          }
          try {
            const header = Buffer.alloc(8);
            header.writeUInt32BE(++sub.seq >>> 0, 0);
            header.writeUInt16BE(Math.min(65535, captured.width || 0), 2);
            header.writeUInt16BE(Math.min(65535, captured.height || 0), 4);
            this.sendSealed(
              session,
              P.kind.screen,
              Buffer.concat([header, captured.jpeg]),
            );
          } catch {
            this.screenSubs.delete(deviceId);
          }
        }
        if (!this.screenSubs.size) {
          this.noteScreenStopped();
          break;
        }
      }
      const intervals = [...this.screenSubs.values()].map((sub) => sub.intervalMs);
      const interval = intervals.length ? Math.min(...intervals) : 1000;
      const wait = Math.max(0, interval - (this.now() - started));
      if (wait > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.screenWait = null;
            resolve();
          }, wait);
          this.screenWait = { timer, resolve };
        });
      }
    }
  }

  // ---------- shutdown ----------

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.watchdog);
    this.watchdog = null;
    if (this.eventsTimer) clearTimeout(this.eventsTimer);
    this.eventsTimer = null;
    this.wakeScreenWait();
    this.cleanupPairing();
    // Shutdown must not treat live phones as disconnected callers and call
    // back into stop() while the app is quitting.
    this.sessions.clear();
    this.screenSubs.clear();
    this.voiceOwner = null;
    this.pendingVoiceStart = false;
    this.stopRelay(true);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.relay.ws = null;
    if (this.keepAwakeActive) {
      this.keepAwakeActive = false;
      try {
        this.cb.setKeepAwake?.(false);
      } catch {}
    }
  }
}

module.exports = { MobileBridge, normalizeRelayUrl };

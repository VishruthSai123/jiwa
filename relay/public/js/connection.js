// Authenticated, encrypted connection from the phone to one paired PC.
// Handles relay attach, mutual authentication, sealed frames, reconnect and
// liveness without exposing keys or counters outside this module.
import {
  V,
  HANDSHAKE,
  SEALED,
  KIND,
  DIR,
  MAX_FRAME,
  CLOSE,
  HEARTBEAT_MS,
  SILENCE_MS,
} from "./protocol.js";
import {
  b64u,
  unb64u,
  randomBytes,
  utf8,
  concatBytes,
  canonical,
  sha256,
  cleanJwk,
  generateEcdh,
  ecdh,
  hkdf,
  signIdentity,
  verifyIdentity,
  importAesKey,
  sealFrame,
  openFrame,
} from "./crypto.js";

function wsBase(origin) {
  return String(origin).replace(/^http/, "ws");
}

function concatHandshake(message) {
  const body = utf8(JSON.stringify(message));
  const packet = new Uint8Array(1 + body.length);
  packet[0] = HANDSHAKE;
  packet.set(body, 1);
  return packet;
}

export class JiwaClient {
  constructor(host, handlers = {}) {
    this.host = host;
    this.handlers = handlers;
    this.stopped = true;
    this.ws = null;
    this.phase = "idle";
    this.status = { state: "idle", error: "" };
    this.attempt = 0;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.pingTimer = null;
    this.watchTimer = null;
    this.pending = new Map();
    this.nextId = 1;
    this.outbox = Promise.resolve();
    this.inbox = Promise.resolve();
    this.lastSeen = 0;
    this.aesSend = null;
    this.aesRecv = null;
    this.sessionId = null;
    this.sendCounter = 0;
    this.recvCounter = 0;
    this.eph = null;
    this.clientNonce = null;
    this.boundOnline = () => this.reconnectNow();
    this.boundOffline = () => {
      if (this.status.state === "connected") this.setStatus("reconnecting", "Network offline. Waiting to reconnect…");
    };
  }

  setStatus(state, error = "") {
    this.status = { state, error };
    try {
      this.handlers.onStatus?.({ ...this.status, attempt: this.attempt });
    } catch {}
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    addEventListener("online", this.boundOnline);
    addEventListener("offline", this.boundOffline);
    this.connect();
  }

  stop() {
    this.stopped = true;
    removeEventListener("online", this.boundOnline);
    removeEventListener("offline", this.boundOffline);
    this.clearTimers();
    this.rejectPending("Disconnected.");
    const ws = this.ws;
    this.ws = null;
    this.phase = "idle";
    try {
      ws?.close();
    } catch {}
  }

  reconnectNow() {
    if (this.stopped) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING))
      return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.attempt = 0;
    this.connect();
  }

  // Called when the app or network returns. A live socket gets an immediate
  // ping probe (and is replaced if the PC has been silent); a closed socket
  // reconnects right away.
  kick() {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.phase === "ready") {
      if (Date.now() - this.lastSeen > 12000) {
        const ws = this.ws;
        this.ws = null;
        this.clearTimers();
        this.phase = "idle";
        this.aesSend = null;
        this.aesRecv = null;
        this.rejectPending("Connection lost.");
        try {
          ws.close();
        } catch {}
        this.attempt = 0;
        this.setStatus("reconnecting", "Connection lost. Reconnecting…");
        this.scheduleReconnect();
        return;
      }
      this.sendControl({ t: "ping" }).catch(() => {});
      return;
    }
    this.reconnectNow();
  }

  clearTimers() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  rejectPending(message) {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(Error(message));
      this.pending.delete(id);
    }
  }

  connect() {
    if (this.stopped) return;
    if (this.ws) return;
    this.clearTimers();
    this.phase = "attaching";
    this.aesSend = null;
    this.aesRecv = null;
    this.sessionId = null;
    this.sendCounter = 0;
    this.recvCounter = 0;
    this.outbox = Promise.resolve();
    this.inbox = Promise.resolve();
    let ws;
    try {
      ws = new WebSocket(wsBase(this.host.relay) + "/ws/device");
    } catch {
      this.setStatus("offline", "Could not open a connection to the relay.");
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.lastSeen = Date.now();
    this.setStatus(this.attempt ? "reconnecting" : "connecting");
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && this.phase !== "ready") {
        try {
          ws.close();
        } catch {}
      }
    }, 15000);
    ws.onopen = () => {
      if (this.ws !== ws || this.stopped) return;
      this.phase = "attaching";
      this.setStatus("handshaking");
      try {
        ws.send(
          JSON.stringify({
            t: "attach",
            v: V,
            hostId: this.host.hostId,
            deviceId: this.host.deviceId,
            token: this.host.relayToken,
          }),
        );
      } catch {
        try {
          ws.close();
        } catch {}
      }
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws || this.stopped) return;
      this.lastSeen = Date.now();
      this.inbox = this.inbox
        .then(() => this.handleRaw(ws, event.data))
        .catch((error) => this.fail(error));
    };
    ws.onerror = () => {};
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimers();
      this.phase = "idle";
      this.aesSend = null;
      this.aesRecv = null;
      this.rejectPending("Connection to your PC was lost.");
      if (this.stopped) return;
      if (event.code === CLOSE.revoked) {
        this.phase = "fatal";
        this.setStatus("revoked", "Access was removed on your PC. Pair again to reconnect.");
        return;
      }
      if (event.code === CLOSE.badCredential) {
        this.phase = "fatal";
        this.setStatus("rejected", "This phone's pairing is no longer accepted. Pair again from Jiwa on your PC.");
        return;
      }
      if (event.code === CLOSE.protocol) {
        this.phase = "fatal";
        this.setStatus("version", "Could not establish the secure connection. Pair again or update Jiwa on both devices.");
        return;
      }
      this.setStatus(
        this.attempt ? "reconnecting" : "offline",
        event.code === CLOSE.hostOffline
          ? "Your PC is offline. Waiting for Jiwa to come online…"
          : "Connection lost. Reconnecting to your PC…",
      );
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    if (["revoked", "rejected", "version"].includes(this.status.state)) return;
    const steps = [500, 1000, 1500, 2000, 3000, 4000, 5000];
    const base = steps[Math.min(this.attempt, steps.length - 1)];
    this.attempt++;
    const delay = base + Math.floor(Math.random() * 300);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  fail(error) {
    if (this.stopped) return;
    this.clearTimers();
    this.rejectPending("The connection could not be verified.");
    const ws = this.ws;
    this.ws = null;
    this.phase = "fatal";
    this.aesSend = null;
    this.aesRecv = null;
    try {
      ws?.close();
    } catch {}
    this.setStatus(
      "rejected",
      String(error?.message || "The connection could not be verified. Pair again from Jiwa.").slice(0, 180),
    );
  }

  authError(message) {
    const error = Error(message);
    error.code = "AUTH";
    return error;
  }

  async handleRaw(ws, data) {
    if (this.ws !== ws || this.stopped) return;
    if (typeof data === "string") {
      let message = null;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.t === "attached") {
        await this.beginHandshake(ws);
        return;
      }
      if (message?.t === "pong") return;
      return;
    }
    let bytes;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data))
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (typeof data?.arrayBuffer === "function")
      bytes = new Uint8Array(await data.arrayBuffer());
    else return;
    if (!bytes.length) return;
    if (bytes[0] === HANDSHAKE) {
      await this.handleHandshake(bytes.subarray(1));
      return;
    }
    if (bytes[0] === SEALED) {
      if (!this.aesRecv || this.phase === "attaching" || this.phase === "handshaking")
        throw this.authError("The PC sent data before authentication finished.");
      const opened = await openFrame(this.aesRecv, bytes.subarray(1), {
        sessionId: this.sessionId,
        direction: DIR.hostToDevice,
        counter: this.recvCounter,
      }).catch(() => {
        throw this.authError("The secure connection could not be verified. Pair again from Jiwa.");
      });
      this.recvCounter++;
      if (opened.kind === KIND.control) {
        let message;
        try {
          message = JSON.parse(new TextDecoder().decode(opened.plaintext));
        } catch {
          throw this.authError("The PC sent an invalid message.");
        }
        this.handleControl(message);
      } else if (opened.kind === KIND.audioOut) {
        this.handlers.onAudio?.(opened.plaintext);
      } else if (opened.kind === KIND.screen) {
        this.handlers.onScreen?.(opened.plaintext);
      }
    }
  }

  async beginHandshake(ws) {
    if (this.phase !== "attaching") return;
    this.phase = "handshaking";
    const eph = await generateEcdh();
    const clientNonce = b64u(randomBytes(32));
    this.eph = eph;
    this.clientNonce = clientNonce;
    const hello = {
      t: "clientHello",
      v: V,
      deviceId: this.host.deviceId,
      ephPub: eph.publicJwk,
      clientNonce,
    };
    if (this.ws !== ws) return;
    ws.send(concatHandshake(hello));
  }

  async handleHandshake(bytes) {
    if (bytes.length > 16384) throw this.authError("The PC sent an invalid handshake.");
    let message;
    try {
      message = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw this.authError("The PC sent an invalid handshake.");
    }
    if (message?.t !== "serverHello" || message.v !== V || message.deviceId !== this.host.deviceId)
      throw this.authError("The PC sent an invalid handshake.");
    const serverEph = cleanJwk(message.ephPub);
    const serverNonce = b64u(unb64u(message.serverNonce, 32));
    const sigHost = b64u(unb64u(message.sig, 64));
    const helloCore = {
      v: V,
      deviceId: this.host.deviceId,
      clientEphPub: this.eph.publicJwk,
      clientNonce: this.clientNonce,
      serverEphPub: serverEph,
      serverNonce,
    };
    const verified = await verifyIdentity(
      this.host.hostSignPub,
      concatBytes(utf8("jiwa-session-hello/v1\0"), utf8(canonical(helloCore))),
      unb64u(sigHost, 64),
    );
    if (!verified)
      throw this.authError("This PC's identity could not be verified. Pair again from Jiwa.");
    const transcriptHash = await sha256(
      utf8("jiwa-session-transcript/v1\0"),
      utf8(canonical({ ...helloCore, sigHost })),
    );
    const secret = await ecdh(this.eph.privateKey, serverEph);
    const material = await hkdf(
      secret,
      concatBytes(unb64u(this.clientNonce, 32), unb64u(serverNonce, 32)),
      concatBytes(utf8("jiwa-session/v1\0"), transcriptHash),
      80,
    );
    this.aesSend = await importAesKey(material.subarray(0, 32), ["encrypt"]);
    this.aesRecv = await importAesKey(material.subarray(32, 64), ["decrypt"]);
    this.sessionId = material.subarray(64, 80);
    this.eph = null;
    this.sendCounter = 0;
    this.recvCounter = 0;
    const sigDevice = await signIdentity(
      this.host.deviceSignKey,
      concatBytes(utf8("jiwa-session-auth/v1\0"), transcriptHash),
    );
    this.phase = "authenticating";
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN)
      throw this.authError("Connection to your PC was lost.");
    ws.send(concatHandshake({ t: "clientAuth", v: V, sig: b64u(sigDevice) }));
  }

  handleControl(message) {
    if (!message || typeof message !== "object") return;
    switch (message.t) {
      case "authOk": {
        if (this.phase !== "authenticating") return;
        this.phase = "ready";
        this.attempt = 0;
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
        this.lastSeen = Date.now();
        this.setStatus("connected");
        this.pingTimer = setInterval(() => {
          if (this.phase === "ready")
            this.sendControl({ t: "ping" }).catch(() => {});
        }, HEARTBEAT_MS);
        this.watchTimer = setInterval(() => {
          // Background tabs are frozen/throttled by Android. A quiet hidden
          // tab is not a dead connection; probe liveness only while visible.
          if (
            this.phase === "ready" &&
            document.visibilityState === "visible" &&
            Date.now() - this.lastSeen > SILENCE_MS
          ) {
            const ws = this.ws;
            this.ws = null;
            try {
              ws?.close();
            } catch {}
            this.clearTimers();
            this.phase = "idle";
            this.aesSend = null;
            this.aesRecv = null;
            this.rejectPending("Connection to your PC was lost.");
            if (!this.stopped) {
              this.attempt = 0;
              this.setStatus("reconnecting", "Connection timed out. Reconnecting…");
              this.scheduleReconnect();
            }
          }
        }, 5000);
        return;
      }
      case "reply": {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(message.id);
        if (message.ok) entry.resolve(message.data ?? {});
        else entry.reject(Error(String(message.error || "The PC refused that request.").slice(0, 200)));
        return;
      }
      case "state":
        if (this.phase === "ready") this.handlers.onState?.(message.state);
        return;
      case "event":
        if (this.phase === "ready") this.handlers.onEvent?.(message.event);
        return;
      case "audio.silence":
        this.handlers.onSilence?.();
        return;
      case "screen.error":
        this.handlers.onScreenError?.(String(message.message || "Screen viewing stopped.").slice(0, 200));
        return;
      case "ping":
        this.sendControl({ t: "pong" }).catch(() => {});
        return;
      default:
        return;
    }
  }

  sendControl(message) {
    return this.sendSealed(KIND.control, utf8(JSON.stringify(message)));
  }

  sendSealed(kind, bytes) {
    const run = this.outbox.catch(() => {}).then(async () => {
      if (this.phase !== "ready" || !this.ws || this.ws.readyState !== WebSocket.OPEN)
        throw Error("Not connected to your PC.");
      if (!Number.isSafeInteger(this.sendCounter) || this.sendCounter >= Number.MAX_SAFE_INTEGER)
        throw Error("Secure counter exhausted.");
      const frame = await sealFrame(
        this.aesSend,
        this.sessionId,
        DIR.deviceToHost,
        kind,
        this.sendCounter,
        bytes,
      );
      this.sendCounter++;
      if (frame.length > MAX_FRAME) throw Error("That is too large to send.");
      const packet = new Uint8Array(1 + frame.length);
      packet[0] = SEALED;
      packet.set(frame, 1);
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw Error("Not connected to your PC.");
      this.ws.send(packet);
    });
    this.outbox = run;
    return run;
  }

  sendAudio(bytes) {
    if (this.phase !== "ready") return Promise.resolve();
    return this.sendSealed(KIND.audioIn, bytes);
  }

  request(message, { timeoutMs = 15000 } = {}) {
    if (this.phase !== "ready")
      return Promise.reject(Error(this.status.error || "Not connected to your PC."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error("Your PC did not respond. Check the connection and try again."));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendControl({ ...message, id }).catch((error) => {
        if (!this.pending.has(id)) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }
}

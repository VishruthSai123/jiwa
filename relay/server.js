#!/usr/bin/env node
// Jiwa Mobile relay: serves the installable phone app and routes opaque,
// end-to-end encrypted WebSocket frames between one PC and its paired phones.
// It never sees audio, screen frames, commands, keys or pairing secrets.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { WebSocketServer, WebSocket } = require("ws");

const V = 1;
const SCOPES = ["voice", "screen", "commands"];
const MAX_FRAME = 256 * 1024;
const MAX_DEVICES = 10;
const DEFAULT_PUBLIC_DIR = path.join(__dirname, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};
const CLOSE = {
  badCredential: 4401,
  revoked: 4403,
  hostOffline: 4404,
  peerDropped: 4408,
  protocol: 4409,
  limit: 4429,
  draining: 4503,
};
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

const b64u = (value) => Buffer.from(value).toString("base64url");
const sha256 = (value) => crypto.createHash("sha256").update(value).digest();
const hmac = (key, value) => crypto.createHmac("sha256", key).update(value).digest();
const textHash = (label, value) => b64u(sha256(Buffer.concat([Buffer.from(label, "utf8"), Buffer.from(value)])));

function isB64u(value, bytes) {
  if (typeof value !== "string" || !value || value.length > 128) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === bytes && decoded.toString("base64url") === value;
}

function cleanLine(value, max) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function safeJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function createRelayServer({
  publicDir = DEFAULT_PUBLIC_DIR,
  host = "127.0.0.1",
  port = 0,
  now = () => Date.now(),
  lookupPerIp = 5,
  lookupWindowMs = 10 * 60 * 1000,
  heartbeatMs = 15000,
  publicOrigin: configuredOrigin = null,
  log = null,
} = {}) {
  const relaySecret = crypto.randomBytes(32);
  const channels = new Map();
  const lookups = new Map();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME + 64 });
  let boundPort = port;

  const originFor = (req) => {
    if (configuredOrigin) return configuredOrigin;
    const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
    const proto = forwarded === "https" ? "https" : "http";
    return `${proto}://${req.headers.host || `127.0.0.1:${boundPort}`}`;
  };

  const sendJson = (ws, message) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  };

  const closeSocket = (ws, code, reason = "") => {
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    try {
      ws.close(code, reason);
    } catch {
      try {
        ws.terminate();
      } catch {}
    }
  };

  const detachPeer = (channel, peerB64, ws) => {
    const entry = channel.peers.get(peerB64);
    if (!entry || entry.ws !== ws) return;
    channel.peers.delete(peerB64);
    if (channel.online && channel.hostWs)
      sendJson(channel.hostWs, { t: "peer.detach", peer: peerB64 });
  };

  const closePeer = (channel, peerB64, code, reason = "") => {
    const entry = channel.peers.get(peerB64);
    if (!entry) return;
    channel.peers.delete(peerB64);
    closeSocket(entry.ws, code, reason);
    if (channel.online && channel.hostWs)
      sendJson(channel.hostWs, { t: "peer.detach", peer: peerB64 });
  };

  const closeAllPeers = (channel, code, reason = "") => {
    for (const [peerB64, entry] of [...channel.peers]) {
      channel.peers.delete(peerB64);
      closeSocket(entry.ws, code, reason);
    }
  };

  const clearOffers = (channel) => {
    for (const [pairId, offer] of channel.offers) {
      clearTimeout(offer.timer);
      const index = channel.codeIndex.get(offer.codeHash);
      if (index && index.pairId === pairId) channel.codeIndex.delete(offer.codeHash);
    }
    channel.offers.clear();
  };

  const removeOffer = (channel, pairId) => {
    const offer = channel.offers.get(pairId);
    if (!offer) return;
    clearTimeout(offer.timer);
    channel.offers.delete(pairId);
    const index = channel.codeIndex.get(offer.codeHash);
    if (index && index.pairId === pairId) channel.codeIndex.delete(offer.codeHash);
  };

  const hostGone = (channel, ws) => {
    if (channel.hostWs !== ws) return;
    channel.hostWs = null;
    channel.online = false;
    clearOffers(channel);
    closeAllPeers(channel, CLOSE.hostOffline, "Host offline");
  };

  // ---------- host socket ----------

  const onHostConnection = (ws) => {
    let channel = null;
    let registered = false;
    const registerTimer = setTimeout(() => {
      if (!registered) closeSocket(ws, CLOSE.badCredential, "Register timeout");
    }, 10000);
    registerTimer.unref?.();

    ws.on("pong", () => {
      ws.isAlive = true;
      ws.missed = 0;
    });
    ws.on("message", (data, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.isAlive = true;
      ws.missed = 0;
      if (isBinary) {
        if (!registered || !channel || channel.hostWs !== ws) return;
        const wire = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (wire.length < 18 || wire[0] !== 2) return;
        if (wire.length - 17 > MAX_FRAME) {
          closeSocket(ws, CLOSE.limit, "Frame too large");
          return;
        }
        const peerB64 = b64u(wire.subarray(1, 17));
        const peer = channel.peers.get(peerB64);
        if (!peer) return;
        try {
          peer.ws.send(wire.subarray(17), { binary: true });
        } catch {
          detachPeer(channel, peerB64, peer.ws);
        }
        return;
      }
      const message = safeJson(Buffer.from(data).toString("utf8"));
      if (!message || typeof message !== "object" || typeof message.t !== "string") return;
      if (!registered) {
        if (message.t !== "register" || message.v !== V) {
          closeSocket(ws, CLOSE.badCredential, "Register required");
          return;
        }
        if (
          !isB64u(message.hostId, 16) ||
          !isB64u(message.hostToken, 32) ||
          !message.devices ||
          typeof message.devices !== "object" ||
          Array.isArray(message.devices) ||
          Object.keys(message.devices).length > MAX_DEVICES
        ) {
          closeSocket(ws, CLOSE.badCredential, "Invalid register");
          return;
        }
        const tokenDigest = textHash("jiwa-host-token/v1\0", message.hostToken);
        const devices = new Map();
        for (const [deviceId, tokenHash] of Object.entries(message.devices)) {
          if (!isB64u(deviceId, 16) || !isB64u(tokenHash, 32)) {
            closeSocket(ws, CLOSE.badCredential, "Invalid devices");
            return;
          }
          devices.set(deviceId, tokenHash);
        }
        let existing = channels.get(message.hostId);
        if (existing) {
          let same = false;
          try {
            same = crypto.timingSafeEqual(Buffer.from(existing.hostTokenHash), Buffer.from(tokenDigest));
          } catch {}
          if (!same) {
            closeSocket(ws, CLOSE.badCredential, "Bad host credential");
            return;
          }
          if (existing.hostWs && existing.hostWs !== ws) {
            const old = existing.hostWs;
            existing.hostWs = null;
            existing.online = false;
            clearOffers(existing);
            closeAllPeers(existing, CLOSE.peerDropped, "Host reconnected");
            closeSocket(old, CLOSE.peerDropped, "Replaced");
          }
          existing.devices = devices;
          existing.revoked = new Set([...existing.revoked].filter((id) => !devices.has(id)));
          channel = existing;
        } else {
          channel = {
            hostId: message.hostId,
            hostTokenHash: tokenDigest,
            hostWs: null,
            online: false,
            devices,
            revoked: new Set(),
            offers: new Map(),
            codeIndex: new Map(),
            peers: new Map(),
          };
          channels.set(message.hostId, channel);
        }
        clearTimeout(registerTimer);
        registered = true;
        channel.hostWs = ws;
        channel.online = true;
        ws._jiwa = { role: "host", channel };
        sendJson(ws, { t: "registered", v: V });
        return;
      }
      if (channel.hostWs !== ws) return;
      switch (message.t) {
        case "ping":
          sendJson(ws, { t: "pong" });
          break;
        case "channel.pause":
          channel.online = false;
          channel.hostWs = null;
          clearOffers(channel);
          closeAllPeers(channel, CLOSE.hostOffline, "Host offline");
          sendJson(ws, { t: "paused" });
          closeSocket(ws, 1000, "Paused");
          break;
        case "offer.add": {
          const { pairId, code, exp, descriptor } = message;
          if (
            !isB64u(pairId, 16) ||
            typeof code !== "string" ||
            !/^\d{6}$/.test(code) ||
            !Number.isFinite(exp) ||
            exp <= now() ||
            exp > now() + 10 * 60 * 1000 ||
            !descriptor ||
            typeof descriptor !== "object" ||
            descriptor.hostId !== channel.hostId ||
            descriptor.pairId !== pairId
          )
            break;
          const scopes = Array.isArray(descriptor.scopes)
            ? SCOPES.filter((scope) => descriptor.scopes.includes(scope))
            : [];
          if (!scopes.length) break;
          const relay = configuredOrigin || descriptor.relay;
          const clean = {
            v: V,
            relay: typeof relay === "string" ? relay : "",
            hostId: channel.hostId,
            hostName: cleanLine(descriptor.hostName, 48) || "Jiwa PC",
            hostSignPub: descriptor.hostSignPub,
            pairId,
            scopes,
            exp,
          };
          if (!clean.hostSignPub || typeof clean.hostSignPub !== "object") break;
          removeOffer(channel, pairId);
          const codeHash = b64u(hmac(relaySecret, code));
          const oldIndex = channel.codeIndex.get(codeHash);
          if (oldIndex) removeOffer(channel, oldIndex.pairId);
          const offer = { pairId, codeHash, exp, descriptor: clean, timer: null };
          offer.timer = setTimeout(() => removeOffer(channel, pairId), Math.max(0, exp - now()));
          offer.timer.unref?.();
          channel.offers.set(pairId, offer);
          channel.codeIndex.set(codeHash, { pairId });
          sendJson(ws, { t: "offer.added", pairId });
          break;
        }
        case "offer.cancel":
          if (isB64u(message.pairId, 16)) {
            removeOffer(channel, message.pairId);
            sendJson(ws, { t: "offer.cancelled", pairId: message.pairId });
          }
          break;
        case "device.register":
          if (isB64u(message.deviceId, 16) && isB64u(message.tokenHash, 32)) {
            channel.devices.set(message.deviceId, message.tokenHash);
            channel.revoked.delete(message.deviceId);
            sendJson(ws, { t: "device.registered", deviceId: message.deviceId });
          }
          break;
        case "device.revoke":
          if (isB64u(message.deviceId, 16)) {
            channel.devices.delete(message.deviceId);
            channel.revoked.add(message.deviceId);
            closePeer(channel, message.deviceId, CLOSE.revoked, "Access removed");
            sendJson(ws, { t: "device.revoked", deviceId: message.deviceId });
          }
          break;
        case "peer.close":
          if (isB64u(message.peer, 16)) {
            const code =
              Number.isInteger(message.code) && message.code >= 4000 && message.code <= 4999
                ? message.code
                : CLOSE.protocol;
            closePeer(channel, message.peer, code, "Closed by host");
          }
          break;
        default:
          break;
      }
    });
    ws.on("close", () => {
      clearTimeout(registerTimer);
      if (registered && channel) hostGone(channel, ws);
    });
    ws.on("error", () => {});
  };

  // ---------- device socket ----------

  const onDeviceConnection = (ws) => {
    let channel = null;
    let peerB64 = null;
    let attached = false;
    const attachTimer = setTimeout(() => {
      if (!attached) closeSocket(ws, CLOSE.badCredential, "Attach timeout");
    }, 5000);
    attachTimer.unref?.();

    ws.on("pong", () => {
      ws.isAlive = true;
      ws.missed = 0;
    });
    ws.on("message", (data, isBinary) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.isAlive = true;
      ws.missed = 0;
      if (!attached) {
        if (isBinary) return;
        const message = safeJson(Buffer.from(data).toString("utf8"));
        if (
          !message ||
          message.t !== "attach" ||
          message.v !== V ||
          !isB64u(message.hostId, 16)
        ) {
          closeSocket(ws, CLOSE.badCredential, "Attach required");
          return;
        }
        channel = channels.get(message.hostId);
        if (!channel || !channel.online || !channel.hostWs) {
          closeSocket(ws, CLOSE.hostOffline, "Host offline");
          return;
        }
        let role = "device";
        let deviceId = null;
        if (message.pairId != null) {
          if (!isB64u(message.pairId, 16)) {
            closeSocket(ws, CLOSE.badCredential, "Bad attach");
            return;
          }
          const offer = channel.offers.get(message.pairId);
          if (!offer || offer.exp <= now()) {
            closeSocket(ws, CLOSE.badCredential, "Offer expired");
            return;
          }
          role = "pair";
          peerB64 = message.pairId;
        } else {
          if (!isB64u(message.deviceId, 16) || !isB64u(message.token, 32)) {
            closeSocket(ws, CLOSE.badCredential, "Bad attach");
            return;
          }
          deviceId = message.deviceId;
          if (channel.revoked.has(deviceId)) {
            closeSocket(ws, CLOSE.revoked, "Access removed");
            return;
          }
          const expected = channel.devices.get(deviceId);
          if (!expected) {
            closeSocket(ws, CLOSE.badCredential, "Unknown device");
            return;
          }
          const digest = textHash("jiwa-relay-token/v1\0", message.token);
          let same = false;
          try {
            same = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(digest));
          } catch {}
          if (!same) {
            closeSocket(ws, CLOSE.badCredential, "Bad token");
            return;
          }
          peerB64 = deviceId;
        }
        const existing = channel.peers.get(peerB64);
        if (existing && existing.ws !== ws) {
          channel.peers.delete(peerB64);
          closeSocket(existing.ws, CLOSE.peerDropped, "Replaced");
        }
        clearTimeout(attachTimer);
        attached = true;
        channel.peers.set(peerB64, { ws, role, deviceId });
        ws._jiwa = { role: "device", channel, peer: peerB64 };
        sendJson(ws, { t: "attached", v: V });
        sendJson(channel.hostWs, { t: "peer.attach", peer: peerB64, role });
        return;
      }
      if (isBinary) {
        const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (payload.length > MAX_FRAME) {
          closeSocket(ws, CLOSE.limit, "Frame too large");
          return;
        }
        if (!channel || !channel.online || !channel.hostWs) {
          closeSocket(ws, CLOSE.hostOffline, "Host offline");
          return;
        }
        const rawPeer = Buffer.from(peerB64, "base64url");
        const wire = Buffer.allocUnsafe(17 + payload.length);
        wire[0] = 1;
        rawPeer.copy(wire, 1);
        payload.copy(wire, 17);
        try {
          channel.hostWs.send(wire, { binary: true });
        } catch {
          closeSocket(ws, CLOSE.hostOffline, "Host offline");
        }
        return;
      }
      const message = safeJson(Buffer.from(data).toString("utf8"));
      if (message?.t === "ping") sendJson(ws, { t: "pong" });
    });
    ws.on("close", () => {
      clearTimeout(attachTimer);
      if (attached && channel && peerB64) detachPeer(channel, peerB64, ws);
    });
    ws.on("error", () => {});
  };

  // ---------- HTTP ----------

  const securityHeaders = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
    "Cross-Origin-Resource-Policy": "same-origin",
  };

  const sendJsonResponse = (res, status, body) => {
    const json = JSON.stringify(body);
    res.writeHead(status, {
      ...securityHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(json),
    });
    res.end(json);
  };

  const readJsonBody = (req, limit = 2048) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > limit) {
          reject(Error("Too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(Error("Invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const clientIp = (req) =>
    String(req.socket.remoteAddress || "local").replace(/^::ffff:/, "");

  const lookupLimited = (ip) => {
    const t = now();
    const list = (lookups.get(ip) || []).filter((at) => t - at < lookupWindowMs);
    if (list.length >= lookupPerIp) {
      lookups.set(ip, list);
      return true;
    }
    list.push(t);
    lookups.set(ip, list);
    return false;
  };

  const serveStatic = (req, res, pathname) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...securityHeaders, Allow: "GET, HEAD" });
      res.end();
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, securityHeaders);
      res.end();
      return;
    }
    if (decoded.includes("\0") || decoded.includes("\\")) {
      res.writeHead(400, securityHeaders);
      res.end();
      return;
    }
    const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const parts = relative.split("/");
    if (
      parts.some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.startsWith(".") ||
          part === "package.json" ||
          part === "node_modules",
      )
    ) {
      res.writeHead(404, securityHeaders);
      res.end("Not found");
      return;
    }
    const root = path.resolve(publicDir);
    const file = path.resolve(root, relative);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(404, securityHeaders);
      res.end("Not found");
      return;
    }
    fs.stat(file, (error, stat) => {
      if (error || !stat.isFile()) {
        res.writeHead(404, { ...securityHeaders, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      const ext = path.extname(file).toLowerCase();
      const type = MIME[ext] || "application/octet-stream";
      const noCache = [".html", ".webmanifest", ".json"].includes(ext) || relative === "sw.js";
      const headers = {
        ...securityHeaders,
        "Content-Type": type,
        "Content-Length": stat.size,
        "Cache-Control": noCache ? "no-cache" : "public, max-age=0, must-revalidate",
      };
      if (relative === "sw.js") headers["Service-Worker-Allowed"] = "/";
      res.writeHead(200, headers);
      if (req.method === "HEAD") res.end();
      else fs.createReadStream(file).pipe(res);
    });
  };

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;
      if (pathname === "/api/health") {
        sendJsonResponse(res, 200, { ok: true, v: V });
        return;
      }
      if (pathname === "/api/pair/lookup") {
        if (req.method !== "POST") {
          sendJsonResponse(res, 405, { error: "Method not allowed." });
          return;
        }
        const origin = req.headers.origin;
        const site = req.headers["sec-fetch-site"];
        if (
          (site && site !== "same-origin") ||
          (origin && origin !== originFor(req)) ||
          !/^application\/json\b/i.test(String(req.headers["content-type"] || ""))
        ) {
          sendJsonResponse(res, 403, { error: "Request refused." });
          return;
        }
        if (lookupLimited(clientIp(req))) {
          sendJsonResponse(res, 429, { error: "Too many attempts. Wait a few minutes and try again." });
          return;
        }
        const body = await readJsonBody(req);
        const code = typeof body?.code === "string" ? body.code : "";
        if (!/^\d{6}$/.test(code)) {
          sendJsonResponse(res, 404, { error: "Code expired or not found." });
          return;
        }
        const codeHash = b64u(hmac(relaySecret, code));
        let found = null;
        for (const channel of channels.values()) {
          if (!channel.online) continue;
          const index = channel.codeIndex.get(codeHash);
          if (!index) continue;
          const offer = channel.offers.get(index.pairId);
          if (offer && offer.exp > now() && offer.codeHash === codeHash) {
            found = offer;
            break;
          }
        }
        if (!found) {
          sendJsonResponse(res, 404, { error: "Code expired or not found." });
          return;
        }
        sendJsonResponse(res, 200, { v: V, offer: found.descriptor });
        return;
      }
      if (pathname === "/api/health" || pathname.startsWith("/api/")) {
        sendJsonResponse(res, 404, { error: "Not found." });
        return;
      }
      serveStatic(req, res, pathname);
    } catch {
      if (!res.headersSent) sendJsonResponse(res, 400, { error: "Bad request." });
      else res.end();
    }
  };

  const server = http.createServer(handler);
  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const isHost = url.pathname === "/ws/host";
    const isDevice = url.pathname === "/ws/device";
    if (!isHost && !isDevice) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (isHost && origin) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    if (isDevice && origin !== originFor(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.isAlive = true;
      if (isHost) onHostConnection(ws);
      else onDeviceConnection(ws);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      // Tolerate paused/throttled mobile tabs: keep the socket for several
      // missed pongs before treating it as dead.
      if (ws.isAlive === false) {
        ws.missed = (ws.missed || 0) + 1;
        if (ws.missed >= 3) {
          try {
            ws.terminate();
          } catch {}
          continue;
        }
      } else {
        ws.isAlive = false;
        ws.missed = 0;
      }
      try {
        ws.ping();
      } catch {}
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  const close = () =>
    new Promise((resolve) => {
      clearInterval(heartbeat);
      for (const channel of channels.values()) {
        clearOffers(channel);
        closeAllPeers(channel, CLOSE.draining, "Relay shutting down");
        closeSocket(channel.hostWs, CLOSE.draining, "Relay shutting down");
      }
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {}
      }
      wss.close();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      boundPort = address.port;
      const resolvedOrigin =
        configuredOrigin ||
        `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${boundPort}`;
      resolve({
        server,
        wss,
        host,
        port: boundPort,
        url: resolvedOrigin,
        channels,
        close,
      });
    });
  });
}

module.exports = { createRelayServer };

if (require.main === module) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || "127.0.0.1";
  const publicOrigin = process.env.PUBLIC_ORIGIN || null;
  const publicDir = process.env.PUBLIC_DIR || DEFAULT_PUBLIC_DIR;
  createRelayServer({ port, host, publicOrigin, publicDir })
    .then((relay) => {
      console.log(`Jiwa relay listening on ${relay.url}`);
      console.log("Set this origin as the relay URL in Jiwa → Phone.");
    })
    .catch((error) => {
      console.error("Relay failed to start:", error?.message || error);
      process.exit(1);
    });
}

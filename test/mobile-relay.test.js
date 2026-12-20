const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { createRelayServer } = require("../relay/server");
const id = require("../app/mobile/crypto");

const b64u = (value) => Buffer.from(value).toString("base64url");
const tokenHash = (token) =>
  b64u(id.sha256("jiwa-relay-token/v1\0", token));

function waitEvent(ws, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("timeout waiting for " + event)), 4000);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    if (event === "message") {
      ws.once("message", (data, isBinary) => done({ data: Buffer.from(data), isBinary }));
    } else if (event === "close") {
      ws.once("close", (code, reason) => done({ code, reason: reason.toString() }));
    } else if (event === "open") {
      if (ws.readyState === WebSocket.OPEN) done();
      else ws.once("open", () => done());
    } else {
      ws.once(event, (...args) => done(args));
    }
  });
}

async function connect(url, options) {
  const ws = new WebSocket(url, options);
  await waitEvent(ws, "open");
  return ws;
}

async function nextJson(ws) {
  const { data } = await waitEvent(ws, "message");
  return JSON.parse(data.toString());
}

test("relay serves the phone app with strict headers and safe lookup", async () => {
  const relay = await createRelayServer({ port: 0, host: "127.0.0.1", heartbeatMs: 60000 });
  try {
    const health = await fetch(relay.url + "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, v: 1 });

    const page = await fetch(relay.url + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(page.headers.get("access-control-allow-origin"), null);
    assert.match(await page.text(), /Jiwa Mobile/);

    const script = await fetch(relay.url + "/js/crypto.js");
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /javascript/);
    assert.equal((await fetch(relay.url + "/package.json")).status, 404);
    assert.equal((await fetch(relay.url + "/%2e%2e/server.js")).status, 404);

    const noJson = await fetch(relay.url + "/api/pair/lookup", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(noJson.status, 403);
    const badOrigin = await fetch(relay.url + "/api/pair/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ code: "123456" }),
    });
    assert.equal(badOrigin.status, 403);
    const missing = await fetch(relay.url + "/api/pair/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: relay.url },
      body: JSON.stringify({ code: "123456" }),
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("access-control-allow-origin"), null);
  } finally {
    await relay.close();
  }
});

test("relay authenticates host and devices, routes opaque frames, and revokes", async () => {
  const relay = await createRelayServer({ port: 0, host: "127.0.0.1", heartbeatMs: 60000 });
  try {
    const hostId = b64u(crypto.randomBytes(16));
    const hostToken = b64u(crypto.randomBytes(32));
    const deviceId = b64u(crypto.randomBytes(16));
    const token = b64u(crypto.randomBytes(32));
    const host = await connect(relay.url.replace(/^http/, "ws") + "/ws/host");
    host.send(
      JSON.stringify({
        t: "register",
        v: 1,
        hostId,
        hostToken,
        devices: { [deviceId]: tokenHash(token) },
      }),
    );
    assert.equal((await nextJson(host)).t, "registered");

    // Wrong browser Origin is refused before a device socket exists.
    const evil = new WebSocket(relay.url.replace(/^http/, "ws") + "/ws/device", {
      origin: "https://evil.example",
    });
    const evilResult = await new Promise((resolve) => {
      evil.once("open", () => resolve("open"));
      evil.once("error", () => resolve("refused"));
    });
    assert.equal(evilResult, "refused");

    const device = await connect(relay.url.replace(/^http/, "ws") + "/ws/device", {
      origin: relay.url,
    });
    device.send(JSON.stringify({ t: "attach", v: 1, hostId, deviceId, token }));
    assert.equal((await nextJson(device)).t, "attached");
    const attached = await nextJson(host);
    assert.equal(attached.t, "peer.attach");
    assert.equal(attached.peer, deviceId);

    device.send(Buffer.from("from-phone"));
    const incoming = await waitEvent(host, "message");
    assert.equal(incoming.isBinary, true);
    assert.equal(incoming.data[0], 1);
    assert.equal(b64u(incoming.data.subarray(1, 17)), deviceId);
    assert.equal(incoming.data.subarray(17).toString(), "from-phone");

    const wire = Buffer.alloc(17 + 6);
    wire[0] = 2;
    Buffer.from(deviceId, "base64url").copy(wire, 1);
    Buffer.from("hello!").copy(wire, 17);
    host.send(wire);
    const reply = await waitEvent(device, "message");
    assert.equal(reply.isBinary, true);
    assert.equal(reply.data.toString(), "hello!");

    // A wrong token is refused with the bad-credential close code.
    const bad = await connect(relay.url.replace(/^http/, "ws") + "/ws/device", {
      origin: relay.url,
    });
    bad.send(
      JSON.stringify({
        t: "attach",
        v: 1,
        hostId,
        deviceId,
        token: b64u(crypto.randomBytes(32)),
      }),
    );
    assert.equal((await waitEvent(bad, "close")).code, 4401);

    // Revoking a device removes its token and closes its live socket.
    host.send(JSON.stringify({ t: "device.revoke", deviceId }));
    assert.equal((await nextJson(host)).t, "peer.detach");
    assert.equal((await waitEvent(device, "close")).code, 4403);
    const revoked = await connect(relay.url.replace(/^http/, "ws") + "/ws/device", {
      origin: relay.url,
    });
    revoked.send(JSON.stringify({ t: "attach", v: 1, hostId, deviceId, token }));
    assert.equal((await waitEvent(revoked, "close")).code, 4403);

    // Pairing offer lookup returns only the public descriptor.
    const pairId = b64u(crypto.randomBytes(16));
    const exp = Date.now() + 120000;
    const descriptor = {
      v: 1,
      relay: relay.url,
      hostId,
      hostName: "Test PC",
      hostSignPub: { kty: "EC", crv: "P-256", x: "a", y: "b" },
      pairId,
      scopes: ["voice", "screen"],
      exp,
    };
    host.send(
      JSON.stringify({ t: "offer.add", pairId, code: "123456", exp, descriptor }),
    );
    assert.equal((await nextJson(host)).t, "offer.added");
    const lookup = await fetch(relay.url + "/api/pair/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: relay.url },
      body: JSON.stringify({ code: "123456" }),
    });
    assert.equal(lookup.status, 200);
    const found = await lookup.json();
    assert.equal(found.offer.hostId, hostId);
    assert.equal(found.offer.pairSecret, undefined);
    assert.deepEqual(found.offer.scopes, ["voice", "screen"]);
    host.send(JSON.stringify({ t: "offer.cancel", pairId }));
    assert.equal((await nextJson(host)).t, "offer.cancelled");
    const gone = await fetch(relay.url + "/api/pair/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: relay.url },
      body: JSON.stringify({ code: "123456" }),
    });
    assert.equal(gone.status, 404);

    // A host id that was never registered is treated as offline.
    const offline = await connect(relay.url.replace(/^http/, "ws") + "/ws/device", {
      origin: relay.url,
    });
    offline.send(
      JSON.stringify({
        t: "attach",
        v: 1,
        hostId: b64u(crypto.randomBytes(16)),
        deviceId,
        token,
      }),
    );
    assert.equal((await waitEvent(offline, "close")).code, 4404);

    host.close();
    await waitEvent(host, "close").catch(() => {});
  } finally {
    await relay.close();
  }
});

test("pairing lookup is rate limited per client", async () => {
  const relay = await createRelayServer({
    port: 0,
    host: "127.0.0.1",
    heartbeatMs: 60000,
    lookupPerIp: 2,
  });
  try {
    const attempt = () =>
      fetch(relay.url + "/api/pair/lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: relay.url },
        body: JSON.stringify({ code: "000000" }),
      });
    assert.equal((await attempt()).status, 404);
    assert.equal((await attempt()).status, 404);
    assert.equal((await attempt()).status, 429);
  } finally {
    await relay.close();
  }
});

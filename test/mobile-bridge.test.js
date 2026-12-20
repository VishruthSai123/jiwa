const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const WebSocket = require("ws");
const { createRelayServer } = require("../relay/server");
const { MobileBridge } = require("../app/mobile/bridge");
const id = require("../app/mobile/crypto");

const moduleUrl = (relative) => pathToFileURL(join(__dirname, relative)).href;

function waitFor(check, message = "condition", timeout = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = check();
      } catch {}
      if (value) return resolve(value);
      if (Date.now() - started > timeout) return reject(Error("Timed out waiting for " + message));
      setTimeout(tick, 15);
    };
    tick();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const memoryStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (buffer) => Buffer.from(buffer).toString("utf8"),
};

test("phone pairs, authenticates, uses voice, commands, screen and revokes", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "jiwa-mobile-test-"));
  const relay = await createRelayServer({ port: 0, host: "127.0.0.1", heartbeatMs: 60000 });
  const previous = {
    WebSocket: globalThis.WebSocket,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
    location: globalThis.location,
  };
  class PhoneSocket extends WebSocket {
    constructor(address, protocols) {
      super(address, protocols ?? [], { origin: relay.url });
    }
  }
  globalThis.WebSocket = PhoneSocket;
  globalThis.addEventListener ||= () => {};
  globalThis.removeEventListener ||= () => {};
  globalThis.location = { origin: relay.url };
  const pairing = await import(moduleUrl("../relay/public/js/pairing.js"));
  const { JiwaClient } = await import(moduleUrl("../relay/public/js/connection.js"));

  const hostState = {
    status: "idle",
    headline: "Ready",
    active: false,
    busy: false,
    reviewing: false,
    voice: false,
    muted: false,
    directVoice: true,
    voiceEnabled: true,
    screenAvailable: true,
    planProgress: null,
    sessionModel: "Test Live",
  };
  const calls = {
    feed: [],
    commands: [],
    muted: [],
    stop: 0,
    keepAwake: [],
    frames: 0,
  };
  let bridge;
  let client;
  let client2;
  try {
    bridge = new MobileBridge({
      file: path.join(temp, "mobile.json"),
      storage: memoryStorage,
      WebSocket,
      hostName: "Test PC",
      callbacks: {
        getState: () => ({ ...hostState }),
        startVoice: async () => {
          if (hostState.voice) throw Error("Voice is already active.");
          hostState.voice = true;
          hostState.active = true;
          hostState.status = "listening";
          hostState.headline = "Listening…";
          return { rate: 16000, chunkMs: 20 };
        },
        feedAudio: (chunk) => calls.feed.push(Buffer.from(chunk)),
        stop: () => {
          calls.stop++;
          hostState.voice = false;
          hostState.active = false;
          hostState.busy = false;
          hostState.reviewing = false;
          hostState.muted = false;
          hostState.status = "idle";
          hostState.headline = "Ready";
          bridge.voiceStopped();
        },
        setMuted: (on) => {
          calls.muted.push(on);
          hostState.muted = on;
          bridge.onUi("muted", on);
        },
        command: (text) => {
          calls.commands.push(text);
          return true;
        },
        captureFrame: async () => {
          calls.frames++;
          return { jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), width: 640, height: 360 };
        },
        setKeepAwake: (on) => calls.keepAwake.push(on),
        onChange: () => {},
      },
    });
    bridge.start();
    await bridge.setRelayUrl(relay.url);
    assert.equal(bridge.status().available, true);
    await bridge.enable(true);
    await waitFor(() => bridge.status().relay === "online", "relay online");

    // QR pairing with a high-entropy secret and pinned host key.
    const offer = bridge.startPairing(["voice", "screen", "commands"]);
    assert.match(offer.code, /^\d{6}$/);
    assert.deepEqual(offer.scopes, ["voice", "screen", "commands"]);
    const parsed = pairing.offerFromHash(new URL(offer.url).hash);
    assert.equal(parsed.hostId, bridge.record.hostId);
    const record = await pairing.pairWithOffer(parsed);
    assert.equal(record.hostName, "Test PC");
    assert.deepEqual(record.scopes, ["voice", "screen", "commands"]);
    assert.equal(record.hostFingerprint, bridge.status().fingerprint);
    await waitFor(() => bridge.status().devices.length === 1, "device saved");
    assert.equal(bridge.status().devices[0].name, "Phone browser");

    // Reusing the consumed offer is refused.
    await assert.rejects(pairing.pairWithOffer(parsed));

    let latestStatus = null;
    let snapshot = null;
    let audioOut = [];
    let silences = 0;
    const screenFrames = [];
    const events = [];
    client = new JiwaClient(record, {
      onStatus: (status) => (latestStatus = status),
      onState: (state) => (snapshot = state),
      onEvent: (event) => events.push(event),
      onAudio: (bytes) => audioOut.push(Buffer.from(bytes)),
      onSilence: () => silences++,
      onScreen: (payload) => screenFrames.push(Buffer.from(payload)),
      onScreenError: () => {},
    });
    client.start();
    await waitFor(
      () => latestStatus?.state === "connected" && snapshot && events.length > 0,
      "device connected and snapshot",
    );
    assert.equal(snapshot.hostName, "Test PC");
    assert.deepEqual(snapshot.scopes, ["voice", "screen", "commands"]);
    assert.equal(snapshot.state.headline, "Ready");
    assert.equal(snapshot.capabilities.voice, true);
    assert.equal(bridge.status().devices[0].connected, true);
    assert.deepEqual(await client.request({ t: "ping" }), { pong: true });

    // Voice: start, audio uplink split into 20 ms chunks, downlink, silence, mute.
    const started = await client.request({ t: "voice.start" });
    assert.deepEqual(started, { rate: 16000, chunkMs: 20 });
    await waitFor(() => snapshot?.state.voice.owner === "phone", "voice owner phone");
    const packet = new Uint8Array(3200).fill(3); // 100 ms of 16 kHz PCM16
    await client.sendAudio(packet);
    await waitFor(() => calls.feed.length === 5, "five 20 ms uplink chunks");
    assert.deepEqual(calls.feed.map((chunk) => chunk.length), [640, 640, 640, 640, 640]);
    assert.equal(Buffer.concat(calls.feed).equals(Buffer.from(packet)), true);
    bridge.voiceOut(Buffer.alloc(640, 9));
    await waitFor(() => audioOut.length === 1, "downlink audio");
    assert.deepEqual(audioOut[0], Buffer.alloc(640, 9));
    bridge.silence();
    await waitFor(() => silences === 1, "silence control");
    await client.request({ t: "voice.muted", on: true });
    await waitFor(() => snapshot.state.voice.muted === true, "muted state");
    assert.deepEqual(calls.muted, [true]);
    await assert.rejects(
      client.request({ t: "command.send", text: "open notepad" }),
      /listening|Stop voice/i,
    );
    await client.request({ t: "voice.stop" });
    await waitFor(() => snapshot.state.active === false && calls.stop > 0, "voice stopped");
    assert.ok(events.some((event) => event.kind === "voice" && /started voice/.test(event.text)));
    assert.ok(events.some((event) => event.kind === "voice" && /Voice session ended/.test(event.text)));

    // Commands and result events.
    const accepted = await client.request({ t: "command.send", text: "open notepad" });
    assert.equal(accepted.accepted, true);
    assert.deepEqual(calls.commands, ["open notepad"]);
    bridge.onUi("end", { kind: "done", text: "Opened Notepad" });
    await waitFor(() => events.some((event) => event.text === "Opened Notepad"), "result event");
    await waitFor(
      () => snapshot.events?.some((event) => event.text === "Opened Notepad"),
      "snapshot activity",
    );

    // Screen frames are sealed, bounded and stop after unsubscribe.
    const sub = await client.request({ t: "screen.subscribe", on: true, fps: 2 });
    assert.equal(sub.subscribed, true);
    await waitFor(() => screenFrames.length >= 1, "screen frame");
    const frame = screenFrames[0];
    assert.equal(frame.readUInt16BE(2), 640);
    assert.equal(frame.readUInt16BE(4), 360);
    assert.deepEqual(frame.subarray(8), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await client.request({ t: "screen.subscribe", on: false });
    await sleep(120);
    const count = screenFrames.length;
    await sleep(650);
    assert.equal(screenFrames.length, count);

    // Manual 6-digit pairing requires desktop Allow and matching SAS.
    const offer2 = bridge.startPairing(["voice"]);
    const parsed2 = pairing.offerFromHash(new URL(offer2.url).hash);
    await sleep(80);
    let shownSas = null;
    const pairing2 = pairing.pairWithCode(relay.url, offer2.code, {
      onPending: (sas) => (shownSas = sas),
    });
    pairing2.catch(() => {});
    await waitFor(
      () => bridge.status().offer?.pending && shownSas,
      "manual approval pending",
    );
    const pending = bridge.status().offer.pending;
    assert.equal(shownSas, pending.sas);
    assert.equal(pending.name, "Phone browser");
    await bridge.allowPairing(pending.id, true);
    const record2 = await pairing2;
    assert.deepEqual(record2.scopes, ["voice"]);
    await assert.rejects(pairing.pairWithOffer(parsed2));

    let latest2 = null;
    let snapshot2 = null;
    client2 = new JiwaClient(record2, {
      onStatus: (status) => (latest2 = status),
      onState: (state) => (snapshot2 = state),
    });
    client2.start();
    await waitFor(() => latest2?.state === "connected" && snapshot2, "second device connected");
    await assert.rejects(
      client2.request({ t: "command.send", text: "open notepad" }),
      /Command access is off/i,
    );
    await assert.rejects(
      client2.request({ t: "screen.subscribe", on: true }),
      /Screen access is off/i,
    );

    // Revoking a device closes its session immediately and removes it.
    await bridge.revokeDevice(record2.deviceId);
    await waitFor(() => latest2?.state === "revoked", "second device revoked");
    assert.equal(bridge.status().devices.length, 1);
    assert.equal(bridge.status().devices[0].id, record.deviceId);

    // Keep-awake applies only while access is enabled and a phone is paired.
    await bridge.setKeepAwake(true);
    assert.equal(calls.keepAwake.at(-1), true);
    await bridge.enable(false);
    assert.equal(bridge.status().relay, "off");
    assert.equal(calls.keepAwake.at(-1), false);
    await waitFor(() => latestStatus?.state !== "connected", "first device disconnected");
  } finally {
    try {
      client?.stop();
    } catch {}
    try {
      client2?.stop();
    } catch {}
    try {
      bridge?.close();
    } catch {}
    await relay.close().catch(() => {});
    globalThis.WebSocket = previous.WebSocket;
    if (previous.addEventListener === undefined) delete globalThis.addEventListener;
    else globalThis.addEventListener = previous.addEventListener;
    if (previous.removeEventListener === undefined) delete globalThis.removeEventListener;
    else globalThis.removeEventListener = previous.removeEventListener;
    if (previous.location === undefined) delete globalThis.location;
    else globalThis.location = previous.location;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

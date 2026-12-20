// Jiwa Mobile: installable phone companion. Connects to one paired PC through
// the relay with end-to-end encryption; all UI is local, no third-party code.
import {
  V,
  SCOPES,
} from "./js/protocol.js";
import {
  deleteHost,
  getActiveHostId,
  getHosts,
  saveHost,
  setActiveHostId,
} from "./js/store.js";
import {
  offerFromHash,
  pairWithCode,
  pairWithOffer,
} from "./js/pairing.js";
import { fingerprint } from "./js/crypto.js";
import { JiwaClient } from "./js/connection.js";
import { VoiceAudio } from "./js/audio.js";

const appEl = document.getElementById("app");
const VERSION = "1.0.0";

const ICONS = {
  home: "M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3Z",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8",
  screen: "M3 5h18v11H3ZM8 20h8M12 16v4",
  activity: "M3 12h4l2.5-7 5 14 2.5-7h4",
  settings:
    "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM4 12l-1.5-1 .5-2.5 1.8-.3.9-1.6L5 4.8 7 3.3l1.5 1 1.8-.5L10.8 2h2.4l.5 1.8 1.8.5 1.5-1L19 4.8l-.7 1.8.9 1.6 1.8.3.5 2.5-1.7 1 1.7 1-.5 2.5-1.8.3-.9 1.6.7 1.8-2 1.5-1.5-1-1.8.5-.5 1.8h-2.4l-.5-1.8-1.8-.5-1.5 1L5 19.2l.7-1.8-.9-1.6-1.8-.3L2.5 13Z",
  stop: "M7 7h10v10H7Z",
  send: "M12 20V4M5 11l7-7 7 7",
  back: "M15 5l-7 7 7 7",
  phone: "M6 3h4l2 5-2.5 1.5a12 12 0 0 0 5 5L16 12l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 4 5a2 2 0 0 1 2-2Z",
  lock: "M6 11h12v9H6ZM9 11V8a3 3 0 0 1 6 0v3",
  refresh: "M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7",
  expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  close: "M6 6l12 12M18 6 6 18",
  check: "M4 12l5 5L20 6",
};

const SCOPE_INFO = {
  voice: { title: "Voice", text: "Talk to Jiwa from this phone and hear replies." },
  screen: { title: "Screen", text: "View the PC's primary screen while this tab is open." },
  commands: { title: "Commands", text: "Send typed requests to your PC." },
};

function icon(name, size = 20) {
  const path = ICONS[name] || ICONS.home;
  return `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtTime(at) {
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function fmtClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ":" + String(s).padStart(2, "0");
}

const state = {
  view: "loading",
  hosts: [],
  host: null,
  client: null,
  status: { state: "idle", error: "" },
  snapshot: null,
  events: [],
  eventSeen: new Set(),
  activeTab: "home",
  ui: {
    pairError: "",
    pairScreenError: "",
    pairing: null,
    pairProgress: null,
    commandDraft: "",
    codeDraft: "",
    pairToken: 0,
    toast: "",
    toastTimer: null,
    confirmUnpair: false,
    call: { active: false, starting: false, startedAt: 0, level: 0, error: "" },
    screen: { subscribed: false, error: "", frameUrl: null, lastFrameAt: 0, live: false },
  },
};

let audio = new VoiceAudio();
let screenRequestPending = false;
let lastVoiceOwner = null;
let lastSnapshotKey = null;

// ---------- toast ----------

function toast(message, ms = 4000) {
  state.ui.toast = String(message || "").slice(0, 300);
  clearTimeout(state.ui.toastTimer);
  state.ui.toastTimer = setTimeout(() => {
    state.ui.toast = "";
    render();
  }, ms);
  render();
}

// ---------- events ----------

function mergeEvents(list) {
  if (!Array.isArray(list)) return;
  for (const event of list) {
    if (!event || !Number.isInteger(event.seq) || typeof event.text !== "string") continue;
    if (state.eventSeen.has(event.seq)) continue;
    state.eventSeen.add(event.seq);
    state.events.push({
      seq: event.seq,
      at: Number(event.at) || Date.now(),
      kind: String(event.kind || "note").slice(0, 24),
      text: event.text.slice(0, 300),
    });
  }
  state.events.sort((a, b) => a.seq - b.seq);
  if (state.events.length > 100) {
    const removed = state.events.splice(0, state.events.length - 100);
    for (const event of removed) state.eventSeen.delete(event.seq);
  }
}

function scopes() {
  return Array.isArray(state.snapshot?.scopes)
    ? state.snapshot.scopes
    : state.host?.scopes || [];
}

function hasScope(scope) {
  return scopes().includes(scope);
}

function isConnected() {
  return state.status.state === "connected";
}

// ---------- client wiring ----------

function stopLocalAudio() {
  try {
    audio.stop();
  } catch {}
  state.ui.call.active = false;
  state.ui.call.starting = false;
  state.ui.call.level = 0;
  lastVoiceOwner = null;
}

function resetScreenLocal(unsubscribe = false) {
  const was = state.ui.screen.subscribed;
  state.ui.screen.subscribed = false;
  state.ui.screen.live = false;
  if (state.ui.screen.frameUrl) {
    URL.revokeObjectURL(state.ui.screen.frameUrl);
    state.ui.screen.frameUrl = null;
  }
  state.ui.screen.lastFrameAt = 0;
  if (unsubscribe && was)
    state.client?.request({ t: "screen.subscribe", on: false }).catch(() => {});
}

function snapshotKey(snapshot) {
  const s = snapshot?.state || {};
  const t = s.transcript || {};
  const last = state.events[state.events.length - 1];
  return JSON.stringify({
    scopes: snapshot?.scopes,
    caps: snapshot?.capabilities,
    status: s.status,
    headline: s.headline,
    active: s.active,
    busy: s.busy,
    reviewing: s.reviewing,
    voice: s.voice,
    plan: s.plan,
    hasLive: !!(t.partial || t.heard),
    hasReply: !!t.reply,
    events: state.events.length + ":" + (last?.seq ?? 0),
  });
}

// Transcript text changes many times per second while Jiwa talks. Update
// those text nodes in place instead of replacing the whole screen (which
// would interrupt taps, scroll and focus).
function updateTranscriptDom() {
  const t = state.snapshot?.state?.transcript || {};
  const live = t.partial || t.heard || "";
  for (const el of document.querySelectorAll('[data-transcript="live"]'))
    el.textContent = live;
  for (const el of document.querySelectorAll('[data-transcript="reply"]'))
    el.textContent = t.reply || "";
}

function startHost(host) {
  if (state.client) state.client.stop();
  stopLocalAudio();
  resetScreenLocal(false);
  lastSnapshotKey = null;
  state.host = host;
  state.snapshot = null;
  state.events = [];
  state.eventSeen = new Set();
  state.activeTab = "home";
  state.status = { state: "connecting", error: "" };
  state.ui.commandDraft = "";
  state.ui.confirmUnpair = false;
  state.ui.call = { active: false, starting: false, startedAt: 0, level: 0, error: "" };
  state.ui.screen = { subscribed: false, error: "", frameUrl: null, lastFrameAt: 0, live: false };
  state.view = "main";
  const client = new JiwaClient(host, {
    onStatus(status) {
      if (state.client !== client) return;
      const wasConnected = state.status.state === "connected";
      const changed = state.status.state !== status.state || state.status.error !== status.error;
      state.status = status;
      if (changed) lastSnapshotKey = null;
      if (status.state === "connected" && !wasConnected) {
        // A fresh connection (possibly after Jiwa restarted) replaces local
        // activity with the snapshot the PC sends right after authentication.
        state.events = [];
        state.eventSeen = new Set();
        lastSnapshotKey = null;
      }
      if (status.state !== "connected") {
        if (state.ui.call.active || state.ui.call.starting) {
          stopLocalAudio();
        }
        if (state.ui.screen.subscribed) {
          state.ui.screen.subscribed = false;
          state.ui.screen.live = false;
        }
      }
      render();
    },
    onState(snapshot) {
      if (state.client !== client || !snapshot || typeof snapshot !== "object") return;
      state.snapshot = snapshot;
      mergeEvents(snapshot.events);
      const owner = snapshot.state?.voice?.owner || null;
      if (state.ui.call.active && owner !== "phone") {
        stopLocalAudio();
        if (owner === "pc") toast("Voice moved to the PC.");
        else if (owner === "other") toast("Voice is active on another phone.");
        else toast("Voice session ended.");
        return;
      }
      lastVoiceOwner = owner;
      const key = snapshotKey(snapshot);
      if (key !== lastSnapshotKey) {
        lastSnapshotKey = key;
        render();
      } else {
        updateTranscriptDom();
      }
    },
    onEvent(event) {
      if (state.client !== client) return;
      mergeEvents([event]);
      lastSnapshotKey = snapshotKey(state.snapshot);
      render();
    },
    onAudio(bytes) {
      if (state.client !== client) return;
      if (state.ui.call.active || state.snapshot?.state?.voice?.owner === "phone")
        audio.enqueue(bytes);
    },
    onSilence() {
      if (state.client !== client) return;
      audio.flush();
    },
    onScreen(payload) {
      if (state.client !== client) return;
      handleScreenFrame(payload);
    },
    onScreenError(message) {
      if (state.client !== client) return;
      state.ui.screen.subscribed = false;
      state.ui.screen.live = false;
      state.ui.screen.error = message;
      render();
    },
  });
  state.client = client;
  client.start();
  render();
}

function handleScreenFrame(payload) {
  if (!(payload instanceof Uint8Array) || payload.length < 12) return;
  if (state.activeTab !== "screen" || state.view !== "main") return;
  const jpeg = payload.subarray(8);
  if (jpeg.length < 4) return;
  const url = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
  const previous = state.ui.screen.frameUrl;
  state.ui.screen.frameUrl = url;
  state.ui.screen.lastFrameAt = Date.now();
  state.ui.screen.error = "";
  const img = document.getElementById("screenFrame");
  if (img) {
    img.src = url;
    img.hidden = false;
    const holder = document.getElementById("screenPlaceholder");
    if (holder) holder.hidden = true;
    const badge = document.getElementById("screenBadge");
    if (badge) {
      badge.textContent = "LIVE";
      badge.classList.add("live-on");
    }
    const age = document.getElementById("screenAge");
    if (age) age.textContent = "Updated just now";
  } else {
    render();
  }
  if (previous) setTimeout(() => URL.revokeObjectURL(previous), 1500);
}

// ---------- natural screen subscription ----------

function screenWanted() {
  return (
    state.view === "main" &&
    state.activeTab === "screen" &&
    isConnected() &&
    document.visibilityState === "visible" &&
    hasScope("screen") &&
    state.snapshot?.capabilities?.screen !== false &&
    !state.ui.screen.error
  );
}

async function syncScreen() {
  const client = state.client;
  if (!client || state.view !== "main") return;
  const want = screenWanted();
  if (want && !state.ui.screen.subscribed && !screenRequestPending) {
    screenRequestPending = true;
    try {
      await client.request({ t: "screen.subscribe", on: true, fps: 1 });
      if (state.client !== client) return;
      state.ui.screen.subscribed = true;
      state.ui.screen.live = true;
      state.ui.screen.error = "";
      if (!screenWanted()) {
        state.ui.screen.subscribed = false;
        state.ui.screen.live = false;
        client.request({ t: "screen.subscribe", on: false }).catch(() => {});
      }
    } catch (error) {
      if (state.client === client) state.ui.screen.error = error.message;
    } finally {
      screenRequestPending = false;
      render();
    }
    return;
  }
  if (!want && state.ui.screen.subscribed) {
    state.ui.screen.subscribed = false;
    state.ui.screen.live = false;
    client.request({ t: "screen.subscribe", on: false }).catch(() => {});
    render();
  }
}

function leaveScreen() {
  if (state.ui.screen.subscribed || screenWanted()) {
    state.ui.screen.subscribed = false;
    state.ui.screen.live = false;
    state.client?.request({ t: "screen.subscribe", on: false }).catch(() => {});
  }
}

// ---------- voice actions ----------

async function startCall() {
  const client = state.client;
  if (!client || !isConnected()) return toast("Connect to your PC first.");
  if (state.ui.call.starting || state.ui.call.active) return;
  if (!hasScope("voice")) return toast("Voice access is off for this phone.");
  const s = state.snapshot?.state;
  if (!s) return;
  if (state.snapshot.capabilities?.voice === false)
    return toast("Connect a direct voice model on your PC first.");
  if (s.reviewing) return toast("Waiting for approval on the PC. Finish that first.");
  if (s.voice?.active) return toast("Voice is already active on the PC.");
  if (s.busy) return toast("The PC is busy. Try again when Jiwa is free.");
  state.ui.call.starting = true;
  state.ui.call.error = "";
  render();
  let startedOnHost = false;
  try {
    const data = await client.request({ t: "voice.start" }, { timeoutMs: 30000 });
    if (state.client !== client) return;
    startedOnHost = true;
    const rate = Number(data?.rate) > 0 ? Number(data.rate) : 24000;
    audio = new VoiceAudio();
    await audio.start({
      rate,
      onPacket(packet) {
        if (state.client === client) client.sendAudio(packet).catch(() => {});
      },
      onLevel(level) {
        state.ui.call.level = level;
        updateWave();
      },
    });
    if (state.client !== client || !isConnected()) {
      audio.stop();
      return;
    }
    state.ui.call.active = true;
    state.ui.call.starting = false;
    state.ui.call.startedAt = Date.now();
    state.activeTab = "voice";
    render();
  } catch (error) {
    if (state.client !== client) return;
    stopLocalAudio();
    state.ui.call.error = error?.message || "Voice could not start.";
    if (startedOnHost) client.request({ t: "voice.stop" }).catch(() => {});
    toast(state.ui.call.error);
    render();
  }
}

async function endCall() {
  const client = state.client;
  stopLocalAudio();
  render();
  if (client && isConnected())
    client.request({ t: "voice.stop" }).catch(() => {});
}

async function toggleMute() {
  const client = state.client;
  if (!client || !isConnected()) return;
  const muted = !!state.snapshot?.state?.voice?.muted;
  try {
    await client.request({ t: "voice.muted", on: !muted });
  } catch (error) {
    toast(error.message);
  }
}

async function sendStop() {
  const client = state.client;
  if (!client || !isConnected()) return;
  if (!hasScope("commands") && !hasScope("voice")) return toast("Stop access is off for this phone.");
  try {
    await client.request({ t: "command.stop" });
    if (state.ui.call.active) stopLocalAudio();
    render();
  } catch (error) {
    toast(error.message);
  }
}

async function sendCommand(text) {
  const client = state.client;
  if (!client || !isConnected()) return toast("Connect to your PC first.");
  const trimmed = String(text || "").trim();
  if (!trimmed) return;
  if (trimmed.length > 5000) return toast("Use a command up to 5,000 characters.");
  try {
    await client.request({ t: "command.send", text: trimmed });
    if (state.ui.commandDraft.trim() === trimmed) state.ui.commandDraft = "";
    render();
  } catch (error) {
    toast(error.message);
  }
}

// ---------- pairing actions ----------

function resetPairUi() {
  state.ui.pairError = "";
  state.ui.pairScreenError = "";
  state.ui.pairing = null;
  state.ui.pairProgress = null;
  state.ui.codeDraft = "";
}

function showWelcome(error = "") {
  resetPairUi();
  if (error) state.ui.pairError = error;
  state.view = "welcome";
  render();
}

function cancelPairing() {
  // Let the host offer expire or be cancelled on the PC; the phone simply
  // stops presenting it and ignores any reply already in flight.
  state.ui.pairToken++;
  resetPairUi();
  if (state.host && state.client) {
    state.view = "main";
    render();
    return;
  }
  showWelcome();
}

async function completePairing(record) {
  try {
    await saveHost(record);
    await setActiveHostId(record.hostId);
  } catch {
    toast("Your phone could not save this pairing. Check browser storage and try again.");
    showWelcome("Pairing completed, but this browser could not store it. Free some storage and pair again.");
    return;
  }
  resetPairUi();
  startHost(record);
  toast("Connected to " + record.hostName + ".");
}

async function beginQrPairing() {
  const pairing = state.ui.pairing;
  if (!pairing?.offer || pairing.busy) return;
  const offer = pairing.offer;
  const token = ++state.ui.pairToken;
  pairing.busy = true;
  pairing.error = "";
  state.ui.pairProgress = { mode: "qr", status: "connecting", sas: null };
  state.view = "pair-progress";
  render();
  try {
    const record = await pairWithOffer(offer, {
      onStatus(status) {
        if (token !== state.ui.pairToken) return;
        if (state.ui.pairProgress) {
          state.ui.pairProgress.status = status;
          render();
        }
      },
      onPending(sas) {
        if (token !== state.ui.pairToken) return;
        if (state.ui.pairProgress) {
          state.ui.pairProgress.sas = sas;
          state.ui.pairProgress.status = "waiting";
          render();
        }
      },
    });
    if (token !== state.ui.pairToken) return;
    await completePairing(record);
  } catch (error) {
    if (token !== state.ui.pairToken) return;
    pairing.busy = false;
    pairing.error = error?.message || "Pairing could not be completed.";
    state.ui.pairing = pairing;
    state.view = "pair-confirm";
    render();
  }
}

async function beginManualPairing(code) {
  if (state.ui.pairProgress) return;
  const cleanCode = String(code || "").replace(/\D/g, "").slice(0, 6);
  if (!/^\d{6}$/.test(cleanCode)) {
    state.ui.pairError = "Enter the 6-digit code shown on your PC.";
    render();
    return;
  }
  state.ui.pairError = "";
  state.ui.codeDraft = "";
  const token = ++state.ui.pairToken;
  state.ui.pairProgress = { mode: "manual", status: "looking-up", sas: null };
  state.view = "pair-progress";
  render();
  try {
    const record = await pairWithCode(location.origin, cleanCode, {
      onStatus(status) {
        if (token !== state.ui.pairToken) return;
        if (state.ui.pairProgress) {
          state.ui.pairProgress.status = status;
          render();
        }
      },
      onPending(sas) {
        if (token !== state.ui.pairToken) return;
        if (state.ui.pairProgress) {
          state.ui.pairProgress.sas = sas;
          state.ui.pairProgress.status = "waiting";
          render();
        }
      },
    });
    if (token !== state.ui.pairToken) return;
    await completePairing(record);
  } catch (error) {
    if (token !== state.ui.pairToken) return;
    showWelcome(error?.message || "Pairing could not be completed.");
  }
}

async function unpair() {
  const host = state.host;
  if (!host) return;
  if (!state.ui.confirmUnpair) {
    state.ui.confirmUnpair = true;
    render();
    return;
  }
  const client = state.client;
  stopLocalAudio();
  resetScreenLocal(false);
  if (client && isConnected()) {
    try {
      await client.request({ t: "device.unpair" }, { timeoutMs: 2500 });
    } catch {}
  }
  client?.stop();
  state.client = null;
  try {
    await deleteHost(host.hostId);
    if ((await getActiveHostId()) === host.hostId) await setActiveHostId(null);
  } catch {}
  state.host = null;
  state.snapshot = null;
  state.events = [];
  state.eventSeen = new Set();
  state.ui.confirmUnpair = false;
  toast("This PC was removed from your phone.");
  showWelcome();
}

async function connectSavedHost(hostId) {
  let host;
  try {
    const hosts = await getHosts();
    host = hosts.find((item) => item.hostId === hostId);
    state.hosts = hosts;
  } catch {}
  if (!host) return showWelcome("That saved computer could not be opened.");
  await setActiveHostId(host.hostId).catch(() => {});
  startHost(host);
}

// ---------- rendering ----------

function connectionLabel() {
  switch (state.status.state) {
    case "connected":
      return { text: "Connected", cls: "ok" };
    case "connecting":
    case "handshaking":
      return { text: "Connecting…", cls: "wait" };
    case "reconnecting":
    case "offline":
      return { text: "PC offline", cls: "warn" };
    case "revoked":
    case "rejected":
    case "version":
      return { text: "Pair again", cls: "bad" };
    default:
      return { text: "Connecting…", cls: "wait" };
  }
}

function renderScopes(scopesList) {
  return SCOPES.map((scope) => {
    const on = scopesList.includes(scope);
    return `<li class="${on ? "allowed" : "denied"}">${icon(on ? "check" : "close", 14)}<span><b>${SCOPE_INFO[scope].title}</b> ${esc(SCOPE_INFO[scope].text)}</span></li>`;
  }).join("");
}

function renderToast() {
  return state.ui.toast
    ? `<div id="toast" class="toast" role="status">${esc(state.ui.toast)}</div>`
    : "";
}

function renderLoading() {
  return `<div class="screen center-screen"><div class="brand-lockup"><span class="brand-mark">${icon("mic", 26)}</span><span>Jiwa</span></div><p class="muted">Opening Jiwa Mobile…</p></div>`;
}

function renderWelcome() {
  const saved = state.hosts.length
    ? `<section class="card">
        <h3>Saved computers</h3>
        <div class="stack">
          ${state.hosts
            .map(
              (host) =>
                `<button class="row-btn" data-action="connect-host" data-host="${esc(host.hostId)}">
                  <span class="row-ico">${icon("screen", 18)}</span>
                  <span class="row-main"><b>${esc(host.hostName)}</b><small>${esc(String(host.relay || "").replace(/^https?:\/\//, ""))}</small></span>
                  <span class="chev">›</span>
                </button>`,
            )
            .join("")}
        </div>
      </section>`
    : "";
  return `<div class="screen welcome">
    <div class="hero">
      <div class="brand-lockup"><span class="brand-mark big">${icon("mic", 30)}</span><span>Jiwa <em>Mobile</em></span></div>
      <p class="lead">Talk to Jiwa on your PC, watch its screen, and send requests from your phone.</p>
    </div>
    <section class="card">
      <h3>Pair this phone</h3>
      <ol class="steps">
        <li>Open <b>Jiwa → Phone</b> on your PC and turn on <b>Phone access</b>.</li>
        <li>Choose <b>Show pairing code</b>.</li>
        <li>Scan the QR code with your phone camera, or enter the 6-digit code below.</li>
      </ol>
      <form id="manualForm" class="code-form" autocomplete="off">
        <label for="pairCode">6-digit code</label>
        <div class="code-row">
          <input id="pairCode" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="000000" value="${esc(state.ui.codeDraft)}" aria-label="6-digit pairing code" />
          <button class="btn primary" type="submit">Connect</button>
        </div>
      </form>
      ${state.ui.pairError ? `<p class="error" role="alert">${esc(state.ui.pairError)}</p>` : ""}
      <p class="fine">Audio and screen frames stay encrypted between this phone and your PC. Your PC must be on, awake and running Jiwa.</p>
    </section>
    ${saved}
    <p class="foot">Jiwa Mobile ${VERSION} · protocol ${V}</p>
    ${renderToast()}
  </div>`;
}

function renderPairConfirm() {
  const pairing = state.ui.pairing;
  if (!pairing?.offer) return renderWelcome();
  const offer = pairing.offer;
  let relayHost = offer.relay;
  try {
    relayHost = new URL(offer.relay).host;
  } catch {}
  return `<div class="screen pair-screen">
    <div class="topline"><button class="icon-btn" data-action="pair-cancel" aria-label="Back">${icon("back")}</button><span>Pair phone</span></div>
    <section class="card pair-card">
      <div class="pair-ico">${icon("screen", 30)}</div>
      <h2>Pair with ${esc(offer.hostName)}?</h2>
      <p class="muted">Only continue if you just showed this QR code on your own PC.</p>
      <dl class="meta">
        <div><dt>Relay</dt><dd>${esc(relayHost)}</dd></div>
        <div><dt>Computer key</dt><dd class="mono">${esc(pairing.fingerprint || "Checking…")}</dd></div>
      </dl>
      <h3>This phone will be able to</h3>
      <ul class="scope-list">${renderScopes(offer.scopes)}</ul>
      ${pairing.error ? `<p class="error" role="alert">${esc(pairing.error)}</p>` : ""}
      <div class="actions">
        <button class="btn" data-action="pair-cancel">Cancel</button>
        <button class="btn primary" data-action="pair-connect" ${pairing.busy ? "disabled" : ""}>${pairing.busy ? "Connecting…" : "Connect phone"}</button>
      </div>
      <p class="fine">You can remove this phone at any time from Jiwa → Phone on your PC.</p>
    </section>
    ${renderToast()}
  </div>`;
}

function renderPairProgress() {
  const p = state.ui.pairProgress;
  if (!p) return renderWelcome();
  let title = "Pairing…";
  let body = "Keep Jiwa open on your PC.";
  if (p.mode === "manual" && p.status === "looking-up") {
    title = "Checking code…";
    body = "Looking up the pairing code on the relay.";
  } else if (p.status === "waiting" || p.sas) {
    title = "Allow this phone on your PC";
    body = "On your PC, tap Allow for this phone. The 6-digit code on your PC must match:";
  } else if (p.mode === "manual") {
    title = "Pairing…";
    body = "Connecting to the relay.";
  }
  return `<div class="screen center-screen pair-screen">
    <section class="card pair-card">
      <div class="spinner" aria-hidden="true"></div>
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(body)}</p>
      ${p.sas ? `<div class="sas" aria-label="Confirmation code">${esc(p.sas)}</div>` : ""}
      <p class="fine">If you did not start this pairing, cancel and show a new code on your PC.</p>
      <button class="btn" data-action="pair-cancel">Cancel</button>
    </section>
    ${renderToast()}
  </div>`;
}

function statusBanner() {
  const st = state.status;
  if (st.state === "connected" || st.state === "connecting" || st.state === "handshaking") return "";
  if (st.state === "revoked" || st.state === "rejected" || st.state === "version") {
    return `<div class="banner bad" role="alert"><span>${esc(st.error || "Pair again to reconnect.")}</span><button class="btn sm" data-action="unpair-start">Forget PC</button></div>`;
  }
  return `<div class="banner warn" role="status"><span>${esc(st.error || "Connecting to your PC…")}</span><button class="btn sm" data-action="retry-connect">Retry</button></div>`;
}

function renderEventList(events, limit) {
  const list = [...events].sort((a, b) => b.seq - a.seq).slice(0, limit);
  if (!list.length) return `<p class="empty">Nothing yet.</p>`;
  return `<ul class="events">${list
    .map(
      (event) => `<li class="ev ev-${esc(event.kind)}">
        <span class="ev-dot"></span>
        <div class="ev-body"><p>${esc(event.text)}</p><small>${fmtTime(event.at)} · ${esc(event.kind)}</small></div>
      </li>`,
    )
    .join("")}</ul>`;
}

function renderHome() {
  const snap = state.snapshot;
  const s = snap?.state || {};
  const caps = snap?.capabilities || {};
  const connected = isConnected();
  const voiceOwner = s.voice?.owner || null;
  const ownCall = state.ui.call.active;
  const canTalk =
    connected &&
    hasScope("voice") &&
    caps.voice !== false &&
    !s.busy &&
    !s.reviewing &&
    !s.voice?.active &&
    !state.ui.call.starting;
  let talkHint = "";
  if (!connected) talkHint = "Waiting for your PC.";
  else if (!hasScope("voice")) talkHint = "Voice access is off for this phone.";
  else if (caps.voice === false) talkHint = "Connect a direct voice model on your PC first.";
  else if (s.reviewing) talkHint = "Waiting for approval on the PC.";
  else if (s.voice?.active && !ownCall) talkHint = voiceOwner === "pc" ? "Voice is active on your PC." : "Voice is active on another phone.";
  else if (s.busy) talkHint = "Your PC is busy with a request.";
  const transcript = s.transcript || {};
  const replyPreview =
    transcript.partial || transcript.heard
      ? `<div class="bubble live"><small>${ownCall || s.voice?.active ? "Heard" : "Listening"}</small><p data-transcript="live">${esc(transcript.partial || transcript.heard)}</p></div>`
      : transcript.reply
        ? `<div class="bubble reply"><small>Jiwa</small><p data-transcript="reply">${esc(transcript.reply)}</p></div>`
        : "";
  const plan = s.plan;
  const planHtml = plan
    ? `<section class="card plan-card"><div class="plan-head"><b>${plan.stopped ? "Stopped" : plan.running ? "Step " + plan.index + " of " + plan.total : "Done"}</b><span>${esc(plan.title || "")}</span></div><progress max="${Number(plan.total) || 1}" value="${Number(plan.completed ?? Math.max(0, (plan.index || 1) - 1)) || 0}"></progress></section>`
    : "";
  const commandsOn = hasScope("commands");
  const composer = commandsOn
    ? `<form id="commandForm" class="composer">
        <input id="commandInput" maxlength="5000" autocomplete="off" placeholder="Type a request for your PC…" aria-label="Request for your PC" value="${esc(state.ui.commandDraft)}" ${!connected ? "disabled" : ""} />
        <button class="icon-btn primary" type="submit" aria-label="Send request" ${!connected ? "disabled" : ""}>${icon("send", 20)}</button>
      </form>
      <p class="fine">${
        s.reviewing
          ? "Waiting for approval on the PC. Finish that first."
          : s.voice?.active
            ? "Jiwa is listening. Stop voice before typing a request."
            : s.busy
              ? "Your PC is busy. Requests unlock when Jiwa is free."
              : "Typed requests run on your PC like a command typed there."
      }</p>`
    : `<p class="fine">Command access is off for this phone. Re-pair on your PC to allow typed requests.</p>`;
  const active = !!s.active;
  const stopAllowed = connected && active && (commandsOn || hasScope("voice"));
  return `
    ${statusBanner()}
    <section class="hero-card ${active ? "active" : ""}">
      <div class="pulse ${s.voice?.active || s.busy ? "on" : ""}" aria-hidden="true"><span></span><span></span><span></span></div>
      <p class="eyebrow">${s.reviewing ? "Action needed on PC" : s.voice?.active ? (s.voice.muted ? "Muted" : "Voice") : s.busy ? "Working" : "Ready"}</p>
      <h2 class="headline">${esc(s.headline || "Ready")}</h2>
      <div class="hero-actions">
        ${
          ownCall
            ? `<button class="btn primary big" data-tab="voice">${icon("mic", 20)} Return to call</button>`
            : `<button class="btn primary big" data-action="start-call" ${canTalk ? "" : "disabled"}>${icon("mic", 20)} ${state.ui.call.starting ? "Starting…" : "Talk to Jiwa"}</button>`
        }
        ${stopAllowed ? `<button class="btn danger big" data-action="stop">${icon("stop", 18)} Stop</button>` : ""}
      </div>
      ${talkHint && !ownCall ? `<p class="fine center">${esc(talkHint)}</p>` : ""}
      ${state.ui.call.error ? `<p class="error center">${esc(state.ui.call.error)}</p>` : ""}
    </section>
    ${planHtml}
    ${replyPreview}
    ${s.reviewing ? `<div class="banner info" role="status"><span>Waiting for approval on your PC. Approvals stay on the PC for safety.</span></div>` : ""}
    <section class="card">
      <h3>Quick actions</h3>
      <div class="tiles">
        <button class="tile" data-tab="voice">${icon("mic", 22)}<span>Voice</span></button>
        <button class="tile" data-tab="screen">${icon("screen", 22)}<span>View screen</span></button>
        <button class="tile" data-tab="activity">${icon("activity", 22)}<span>Activity</span></button>
      </div>
    </section>
    <section class="card">
      <h3>Request</h3>
      ${composer}
    </section>
    <section class="card">
      <div class="card-head"><h3>Recent</h3><button class="link-btn" data-tab="activity">View all</button></div>
      ${renderEventList(state.events, 3)}
    </section>`;
}

function renderVoice() {
  const snap = state.snapshot;
  const s = snap?.state || {};
  const caps = snap?.capabilities || {};
  const connected = isConnected();
  if (!hasScope("voice")) {
    return `<section class="card empty-card">${icon("lock", 28)}<h2>Voice is off</h2><p>This phone wasn't granted voice access. Remove it in Jiwa → Phone on your PC and pair again with Voice checked.</p></section>`;
  }
  const calling = state.ui.call.active;
  const starting = state.ui.call.starting;
  const elsewhere = s.voice?.active && !calling;
  const transcript = s.transcript || {};
  const waves = Array.from({ length: 18 }, (_, i) => `<i style="--i:${i}"></i>`).join("");
  if (calling || starting) {
    return `
      ${statusBanner()}
      <section class="call-card ${calling ? "live" : "starting"}">
        <p class="eyebrow">${starting ? "Starting voice on your PC…" : s.reviewing ? "Waiting for approval on PC" : s.voice?.muted ? "Microphone muted" : "On call"}</p>
        <div class="wave-bars" id="waveBars" aria-hidden="true">${waves}</div>
        <p class="call-timer" id="callTimer" data-start="${state.ui.call.startedAt || 0}">${fmtClock(state.ui.call.startedAt ? Date.now() - state.ui.call.startedAt : 0)}</p>
        <h2 class="headline">${esc(s.headline || (starting ? "Connecting…" : "Listening…"))}</h2>
        ${s.voice?.model ? `<p class="fine center">${esc(s.voice.model)}</p>` : ""}
        <div class="transcript">
          ${transcript.partial || transcript.heard ? `<div class="bubble live"><small>You</small><p data-transcript="live">${esc(transcript.partial || transcript.heard)}</p></div>` : ""}
          ${transcript.reply ? `<div class="bubble reply"><small>Jiwa</small><p data-transcript="reply">${esc(transcript.reply)}</p></div>` : ""}
          ${!transcript.partial && !transcript.heard && !transcript.reply ? `<p class="empty center">${starting ? "Keep this screen open while the call connects." : "Say what you need. Jiwa can see the PC screen while you talk."}</p>` : ""}
        </div>
        ${s.reviewing ? `<div class="banner info"><span>Waiting for approval on your PC. Answer the prompt there.</span></div>` : ""}
        <div class="call-actions">
          <button class="btn ${s.voice?.muted ? "primary" : ""}" data-action="toggle-mute" ${connected && calling ? "" : "disabled"}>${icon("mic", 18)} ${s.voice?.muted ? "Unmute" : "Mute"}</button>
          <button class="btn danger" data-action="end-call">${icon("stop", 18)} End call</button>
        </div>
        <p class="fine center">Closing the app ends the call. Screen view pauses when you switch away. Approvals stay on your PC.</p>
      </section>
      <section class="card">
        <h3>Recent replies</h3>
        ${renderEventList(state.events.filter((e) => ["reply", "done", "voice", "paused", "error"].includes(e.kind)), 4)}
      </section>`;
  }
  if (elsewhere) {
    return `
      ${statusBanner()}
      <section class="card empty-card">
        <div class="pulse on"><span></span><span></span><span></span></div>
        <h2>Voice is active on ${s.voice?.owner === "other" ? "another phone" : "your PC"}</h2>
        <p>Only one microphone can drive Jiwa at a time. You can follow the live transcript here, or stop the session.</p>
        ${transcript.partial || transcript.heard ? `<div class="bubble live"><small>Heard</small><p data-transcript="live">${esc(transcript.partial || transcript.heard)}</p></div>` : ""}
        ${transcript.reply ? `<div class="bubble reply"><small>Jiwa</small><p data-transcript="reply">${esc(transcript.reply)}</p></div>` : ""}
        ${hasScope("voice") || hasScope("commands") ? `<button class="btn danger" data-action="stop">${icon("stop", 18)} Stop session</button>` : ""}
      </section>`;
  }
  let reason = "";
  if (!connected) reason = "Waiting for your PC.";
  else if (caps.voice === false) reason = "Connect a direct voice model on your PC (Gemini Live or OpenAI Realtime) first.";
  else if (s.reviewing) reason = "Waiting for approval on the PC.";
  else if (s.busy) reason = "Your PC is busy. Try again when Jiwa is free.";
  return `
    ${statusBanner()}
    <section class="card empty-card">
      <div class="call-orb">${icon("mic", 34)}</div>
      <h2>Talk to Jiwa</h2>
      <p>Start a live voice call. Your phone's microphone streams to your PC, Jiwa hears you, can act on the PC and answers out loud here. The PC's screen is used only while the call needs it.</p>
      ${state.ui.call.error ? `<p class="error" role="alert">${esc(state.ui.call.error)}</p>` : ""}
      <button class="btn primary big" data-action="start-call" ${connected && caps.voice !== false && !s.busy && !s.reviewing && !s.voice?.active ? "" : "disabled"}>${icon("mic", 20)} Start voice call</button>
      ${reason ? `<p class="fine center">${esc(reason)}</p>` : ""}
    </section>
    <section class="card">
      <h3>Recent replies</h3>
      ${renderEventList(state.events.filter((e) => ["reply", "done", "voice", "paused", "error"].includes(e.kind)), 5)}
    </section>`;
}

function renderScreen() {
  if (!hasScope("screen")) {
    return `<section class="card empty-card">${icon("lock", 28)}<h2>Screen viewing is off</h2><p>This phone wasn't granted screen access. Remove it in Jiwa → Phone on your PC and pair again with Screen checked.</p></section>`;
  }
  if (state.snapshot?.capabilities?.screen === false) {
    return `<section class="card empty-card">${icon("screen", 28)}<h2>Screen viewing isn't available</h2><p>Jiwa on this PC can't share its screen in its current mode.</p></section>`;
  }
  if (state.ui.screen.error) {
    return `<section class="card empty-card">${icon("screen", 28)}<h2>Screen viewing stopped</h2><p>${esc(state.ui.screen.error)}</p><button class="btn primary" data-action="screen-retry">${icon("refresh", 18)} Try again</button></section>`;
  }
  const connected = isConnected();
  const live = connected && state.ui.screen.subscribed;
  const frame = state.ui.screen.frameUrl
    ? `<img id="screenFrame" class="screen-frame" alt="Live view of your PC screen" src="${esc(state.ui.screen.frameUrl)}" />`
    : `<img id="screenFrame" class="screen-frame" alt="Live view of your PC screen" hidden /><div id="screenPlaceholder" class="screen-placeholder">${icon("screen", 40)}<p>${connected ? "Starting live view…" : "Waiting for your PC…"}</p></div>`;
  return `
    ${statusBanner()}
    <section class="screen-card">
      <div class="screen-top"><span id="screenBadge" class="badge ${live && state.ui.screen.frameUrl ? "live-on" : ""}">${live ? (state.ui.screen.frameUrl ? "LIVE" : "CONNECTING") : "PAUSED"}</span><span id="screenAge" class="fine">${state.ui.screen.lastFrameAt ? "Updated " + fmtClock(Date.now() - state.ui.screen.lastFrameAt) + " ago" : "Up to 1 frame per second"}</span></div>
      <div class="screen-wrap">${frame}</div>
      <div class="screen-actions">
        <button class="btn" data-action="screen-fullscreen" ${state.ui.screen.frameUrl ? "" : "disabled"}>${icon("expand", 18)} Fullscreen</button>
        <button class="btn" data-action="screen-refresh">${icon("refresh", 18)} Refresh</button>
      </div>
    </section>
    <p class="fine center">View only. Streaming starts when you open this tab and stops when you leave it or hide the app. Your PC shows when the phone is viewing.</p>`;
}

function renderActivity() {
  const s = state.snapshot?.state || {};
  return `
    ${statusBanner()}
    ${s.reviewing ? `<div class="banner info" role="status"><span>Waiting for approval on your PC. Approvals stay on the PC for safety.</span></div>` : ""}
    <section class="card">
      <div class="card-head"><h3>Activity</h3><span class="fine">${state.events.length} event${state.events.length === 1 ? "" : "s"}</span></div>
      ${renderEventList(state.events, 100)}
    </section>`;
}

function renderSettings() {
  const host = state.host;
  if (!host) return "";
  let relayHost = host.relay || "";
  try {
    relayHost = new URL(host.relay).host;
  } catch {}
  let paired = "";
  try {
    paired = new Date(host.pairedAt).toLocaleDateString();
  } catch {}
  const linked = scopes();
  const pill = connectionLabel();
  const needsPair = ["revoked", "rejected", "version"].includes(state.status.state);
  return `
    ${statusBanner()}
    <section class="card">
      <div class="host-card-head">
        <div class="row-ico big">${icon("screen", 22)}</div>
        <div><h2>${esc(host.hostName)}</h2><p class="status-line"><span class="pill ${pill.cls}">${pill.text}</span></p></div>
      </div>
      <dl class="meta">
        <div><dt>Computer key</dt><dd class="mono">${esc(host.hostFingerprint || "—")}</dd></div>
        <div><dt>Relay</dt><dd>${esc(relayHost)}</dd></div>
        <div><dt>Paired</dt><dd>${esc(paired)}</dd></div>
      </dl>
      <h3>Allowed on this phone</h3>
      <ul class="scope-list">${renderScopes(linked)}</ul>
      <p class="fine">To change permissions, remove this phone in Jiwa → Phone on your PC and pair again.</p>
    </section>
    ${
      !needsPair
        ? `<section class="card">
            <h3>Connection</h3>
            <p>${isConnected() ? "Connected directly to your PC through the relay. Audio, screen frames and requests are end-to-end encrypted." : esc(state.status.error || "Reconnecting to your PC…")}</p>
            <div class="actions left"><button class="btn" data-action="retry-connect">${icon("refresh", 18)} Reconnect now</button></div>
          </section>`
        : ""
    }
    <section class="card">
      <h3>This device</h3>
      <p>${state.ui.confirmUnpair ? "Tap again to remove this PC from your phone. This cannot be undone here; pair again from Jiwa on your PC." : "Forget this PC removes its keys and pairing from this phone. Revoke the phone on your PC too if you lost it."}</p>
      <div class="actions left">
        <button class="btn ${state.ui.confirmUnpair ? "danger" : ""}" data-action="unpair">${state.ui.confirmUnpair ? "Tap again to forget" : "Forget this PC"}</button>
        ${state.ui.confirmUnpair ? `<button class="btn" data-action="unpair-cancel">Keep</button>` : ""}
      </div>
      ${state.ui.confirmUnpair ? "" : `<div class="actions left"><button class="btn" data-action="pair-another">${icon("phone", 18)} Pair another PC</button></div>`}
    </section>
    <p class="fine center">Jiwa Mobile ${VERSION} · protocol ${V}${isStandalone() ? "" : " · Add to Home Screen for a full-screen app"}</p>`;
}

function isStandalone() {
  return (
    window.matchMedia?.("(display-mode: standalone)")?.matches ||
    window.navigator.standalone === true
  );
}

function renderMiniCall() {
  const s = state.snapshot?.state || {};
  if (!state.ui.call.active) return "";
  return `<div class="mini-call">
    <span class="mini-dot"></span>
    <button class="mini-main" data-tab="voice"><b>On call</b><small>${esc(s.voice?.muted ? "Muted" : s.headline || "Listening…")}</small></button>
    <button class="btn danger sm" data-action="end-call">End</button>
  </div>`;
}

function renderNav(active) {
  const items = [
    ["home", "Home", "home"],
    ["voice", "Voice", "mic"],
    ["screen", "Screen", "screen"],
    ["activity", "Activity", "activity"],
    ["settings", "Settings", "settings"],
  ];
  return `<nav class="tabbar" aria-label="Jiwa Mobile">${items
    .map(
      ([id, label, iconName]) =>
        `<button class="tab ${active === id ? "selected" : ""}" data-tab="${id}" aria-label="${label}" ${active === id ? 'aria-current="page"' : ""}>${icon(iconName, 22)}<span>${label}</span>${id === "voice" && state.ui.call.active ? '<i class="tab-dot"></i>' : ""}</button>`,
    )
    .join("")}</nav>`;
}

function renderMain() {
  const pill = connectionLabel();
  const host = state.host;
  const tab = state.activeTab;
  let body = "";
  if (tab === "voice") body = renderVoice();
  else if (tab === "screen") body = renderScreen();
  else if (tab === "activity") body = renderActivity();
  else if (tab === "settings") body = renderSettings();
  else body = renderHome();
  return `<div class="app-shell">
    <header class="topbar">
      <div class="top-title"><span class="brand-mark sm">${icon("mic", 16)}</span><span class="host-name">${esc(host?.hostName || "Jiwa")}</span></div>
      <button class="pill ${pill.cls}" data-action="retry-connect" title="${esc(state.status.error || pill.text)}"><i></i>${pill.text}</button>
    </header>
    <main class="view" id="view">${body}</main>
    ${tab !== "voice" ? renderMiniCall() : ""}
    ${renderNav(tab)}
    ${renderToast()}
  </div>`;
}

function render() {
  const active = document.activeElement;
  const focusId = active?.id || null;
  let selection = null;
  try {
    if (focusId && typeof active.selectionStart === "number")
      selection = [active.selectionStart, active.selectionEnd];
  } catch {}
  let html;
  if (state.view === "loading") html = renderLoading();
  else if (state.view === "welcome") html = renderWelcome();
  else if (state.view === "pair-confirm") html = renderPairConfirm();
  else if (state.view === "pair-progress") html = renderPairProgress();
  else if (state.view === "main") html = renderMain();
  else html = renderWelcome();
  appEl.innerHTML = html;
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el && !el.disabled && typeof el.focus === "function" && el.offsetParent !== null) {
      el.focus({ preventScroll: true });
      if (selection && typeof el.setSelectionRange === "function") {
        try {
          el.setSelectionRange(selection[0], selection[1]);
        } catch {}
      }
    }
  }
  updateWave();
  updateTimers();
  if (state.view === "main" && state.activeTab === "screen") queueMicrotask(() => syncScreen());
}

function updateTimers() {
  const timer = document.getElementById("callTimer");
  if (timer) {
    const start = Number(timer.dataset.start) || state.ui.call.startedAt;
    timer.textContent = fmtClock(start ? Date.now() - start : 0);
  }
  const age = document.getElementById("screenAge");
  if (age && state.ui.screen.lastFrameAt) {
    const ms = Date.now() - state.ui.screen.lastFrameAt;
    age.textContent = ms < 2000 ? "Updated just now" : "Updated " + fmtClock(ms) + " ago";
  }
  if (state.ui.screen.frameUrl && state.activeTab === "screen" && state.ui.screen.lastFrameAt) {
    const badge = document.getElementById("screenBadge");
    if (badge && state.ui.screen.subscribed) {
      const stale = Date.now() - state.ui.screen.lastFrameAt > 6000;
      badge.textContent = stale ? "WAITING" : "LIVE";
      badge.classList.toggle("live-on", !stale);
    }
  }
}

function updateWave() {
  const bars = document.getElementById("waveBars");
  if (!bars) return;
  const level = Math.min(1, Math.max(0, state.ui.call.level * 5));
  const children = bars.children;
  for (let i = 0; i < children.length; i++) {
    const shape = 0.35 + 0.65 * Math.abs(Math.sin(i * 1.7 + 0.6));
    const height = 12 + Math.round(level * shape * 46);
    children[i].style.height = height + "px";
  }
}

// ---------- global actions ----------

function switchTab(tab) {
  if (state.view !== "main") return;
  if (state.activeTab === "screen" && tab !== "screen") leaveScreen();
  state.activeTab = tab;
  if (tab === "screen" && state.ui.screen.error) {
    // Opening the tab again is an explicit retry.
    state.ui.screen.error = "";
  }
  render();
}

async function retryConnect() {
  if (!state.client) return;
  state.client.reconnectNow();
}

function fullscreenScreen() {
  const img = document.getElementById("screenFrame");
  if (!img) return;
  const target = img.closest(".screen-wrap") || img;
  if (document.fullscreenElement) document.exitFullscreen?.().catch?.(() => {});
  else target.requestFullscreen?.().catch?.(() => toast("Fullscreen isn't available here."));
}

appEl.addEventListener("click", (event) => {
  const tab = event.target.closest?.("[data-tab]");
  if (tab) {
    switchTab(tab.dataset.tab);
    return;
  }
  const button = event.target.closest?.("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  switch (action) {
    case "start-call":
      if (!button.disabled) startCall();
      break;
    case "end-call":
      endCall();
      break;
    case "toggle-mute":
      toggleMute();
      break;
    case "stop":
      sendStop();
      break;
    case "retry-connect":
      retryConnect();
      break;
    case "pair-connect":
      beginQrPairing();
      break;
    case "pair-cancel":
      cancelPairing();
      break;
    case "connect-host":
      connectSavedHost(button.dataset.host);
      break;
    case "screen-retry":
    case "screen-refresh":
      state.ui.screen.error = "";
      render();
      break;
    case "screen-fullscreen":
      fullscreenScreen();
      break;
    case "unpair":
      unpair();
      break;
    case "unpair-start":
      state.ui.confirmUnpair = true;
      state.activeTab = "settings";
      render();
      break;
    case "unpair-cancel":
      state.ui.confirmUnpair = false;
      render();
      break;
    case "pair-another":
      state.hosts = [];
      getHosts().then((hosts) => {
        state.hosts = hosts.filter((host) => host.hostId !== state.host?.hostId);
        showWelcome();
      }).catch(() => showWelcome());
      break;
    default:
      break;
  }
});

appEl.addEventListener("submit", (event) => {
  event.preventDefault();
  if (event.target.id === "commandForm") {
    const input = document.getElementById("commandInput");
    const value = input?.value ?? state.ui.commandDraft;
    sendCommand(value);
    return;
  }
  if (event.target.id === "manualForm") {
    const input = document.getElementById("pairCode");
    beginManualPairing(input?.value ?? state.ui.codeDraft);
  }
});

appEl.addEventListener("input", (event) => {
  const id = event.target.id;
  if (id === "commandInput") state.ui.commandDraft = event.target.value;
  else if (id === "pairCode") {
    const digits = event.target.value.replace(/\D/g, "").slice(0, 6);
    if (event.target.value !== digits) event.target.value = digits;
    state.ui.codeDraft = digits;
  }
});

// ---------- lifecycle ----------

function handlePageHidden() {
  if (state.ui.call.active || state.ui.call.starting) {
    stopLocalAudio();
    if (isConnected()) state.client?.request({ t: "voice.stop" }).catch(() => {});
  }
  leaveScreen();
  render();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    // Keep an active call alive if the person briefly switches apps or the
    // screen dims; only screen viewing pauses while hidden.
    leaveScreen();
  } else {
    state.client?.kick();
    if (state.view === "main") {
      lastSnapshotKey = null;
      render();
    }
  }
});

window.addEventListener("pagehide", () => {
  handlePageHidden();
});

window.addEventListener("online", () => state.client?.kick());

async function acceptHashOffer() {
  if (!location.hash.startsWith("#p=")) return false;
  const rawHash = location.hash;
  history.replaceState(null, "", location.pathname + location.search);
  let offer;
  try {
    offer = offerFromHash(rawHash);
  } catch {
    offer = null;
  }
  if (!offer) {
    state.ui.pairError = "This QR code is not valid. Show a new pairing code on your PC.";
    state.view = "welcome";
    render();
    return true;
  }
  let relayHost = offer.relay;
  try {
    relayHost = new URL(offer.relay).host;
  } catch {}
  if (offer.relay !== location.origin) {
    state.ui.pairError = `Open ${relayHost} in your browser to pair with this computer.`;
    state.view = "welcome";
    render();
    return true;
  }
  let fp = "";
  try {
    fp = await fingerprint(offer.hostSignPub);
  } catch {}
  state.ui.pairing = { offer, fingerprint: fp, busy: false, error: "" };
  state.ui.pairError = "";
  state.view = "pair-confirm";
  render();
  return true;
}

window.addEventListener("hashchange", () => {
  acceptHashOffer();
});

async function boot() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  renderLoading();
  const handled = await acceptHashOffer();
  if (handled) return;
  try {
    state.hosts = await getHosts();
    const activeId = await getActiveHostId();
    const activeHost = state.hosts.find((host) => host.hostId === activeId) || null;
    if (activeHost) {
      startHost(activeHost);
      return;
    }
  } catch {
    state.ui.pairError = "This browser could not read saved pairings.";
  }
  state.view = "welcome";
  render();
}

setInterval(updateTimers, 1000);
boot();

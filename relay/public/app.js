// Jiwa Agent: one calm, chat-style phone companion screen.
// The live Visi character stays between you and your PC while the single
// area shows the remote screen, current work, voice and composer.
import { V } from "./js/protocol.js";
import {
  deleteHost,
  getActiveHostId,
  getHosts,
  saveHost,
  setActiveHostId,
} from "./js/store.js";
import { offerFromHash, pairWithCode, pairWithOffer } from "./js/pairing.js";
import { fingerprint } from "./js/crypto.js";
import { JiwaClient } from "./js/connection.js";
import { VoiceAudio } from "./js/audio.js";
import { createVisi, mount } from "./js/visi.js";

const appEl = document.getElementById("app");
const VERSION = "2.0.0";
const THEME_KEY = "jiwa-mobile-theme";
const SCOPE_INFO = {
  voice: { title: "Voice", text: "Talk to Jiwa from this phone and hear replies." },
  screen: { title: "Screen", text: "See the PC's screen in the live preview." },
  commands: { title: "Commands", text: "Send typed instructions to your PC." },
};

const ICONS = {
  monitor:
    "M3 5h18v11H3ZM8 20h8M12 16v4",
  phone:
    "M6.5 3.5h3l1.5 4-2 1.4a11 11 0 0 0 4.6 4.6l1.4-2 4 1.5v3a2 2 0 0 1-2.2 2A15 15 0 0 1 4.5 5.7a2 2 0 0 1 2-2.2Z",
  gear: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM4.5 12l-1.4-.8.5-2.3 1.6-.3.8-1.4-.6-1.5 1.8-1.4 1.4.9 1.6-.4.5-1.6h2.2l.5 1.6 1.6.4 1.4-.9 1.8 1.4-.6 1.5.8 1.4 1.6.3.5 2.3-1.4.8 1.4.8-.5 2.3-1.6.3-.8 1.4.6 1.5-1.8 1.4-1.4-.9-1.6.4-.5 1.6h-2.2l-.5-1.6-1.6-.4-1.4.9-1.8-1.4.6-1.5-.8-1.4-1.6-.3-.5-2.3Z",
  plus: "M12 5v14M5 12h14",
  arrowUp: "M12 19V5M5 12l7-7 7 7",
  arrowRight: "M5 12h14M13 6l6 6-6 6",
  check: "M5 12.5l4.5 4.5L19 7.5",
  close: "M6 6l12 12M18 6 6 18",
  back: "M15 5l-7 7 7 7",
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3ZM5 11a7 7 0 0 0 14 0M12 18v3M8 21h8",
  micOff:
    "M4 4l16 16M9 9v3a3 3 0 0 0 5.1 2.1M15 11V6a3 3 0 0 0-5.7-1.3M5 11a7 7 0 0 0 11.5 5.4M12 18v3M8 21h8",
  expand: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  refresh: "M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7",
  activity: "M3 12h4l2.5-7 5 14 2.5-7h4",
  eye: "M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z",
  stop: "M7 7h10v10H7Z",
  lock: "M6 11h12v9H6ZM9 11V8a3 3 0 0 1 6 0v3",
  phoneOff:
    "M4 4l16 16M6.5 3.5h3l1.5 4-2 1.4a11 11 0 0 0 4.6 4.6l1.4-2 4 1.5v3a2 2 0 0 1-2.2 2 15 15 0 0 1-3.3-.8M4.5 5.7a2 2 0 0 1 2-2.2",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8Z",
};

function icon(name, size = 20, extra = "") {
  const path = ICONS[name] || ICONS.monitor;
  return `<svg class="ico ${extra}" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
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

// ---------- theme ----------

const mediaDark = window.matchMedia?.("(prefers-color-scheme: dark)");
let themeChoice = "light";
try {
  const saved = localStorage.getItem(THEME_KEY);
  if (["light", "dark", "auto"].includes(saved)) themeChoice = saved;
} catch {}

function resolvedTheme(choice = themeChoice) {
  if (choice === "auto") return mediaDark?.matches ? "dark" : "light";
  return choice === "dark" ? "dark" : "light";
}

function applyTheme(choice = themeChoice, save = false) {
  themeChoice = ["light", "dark", "auto"].includes(choice) ? choice : "light";
  if (save) {
    try {
      localStorage.setItem(THEME_KEY, themeChoice);
    } catch {}
  }
  const resolved = resolvedTheme();
  document.documentElement.dataset.theme = resolved;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", resolved === "dark" ? "#0b0c10" : "#ffffff");
}

function setTheme(choice) {
  applyTheme(choice, true);
  render();
}

mediaDark?.addEventListener?.("change", () => {
  if (themeChoice !== "auto") return;
  applyTheme("auto");
  if (state.view === "settings") render();
});

applyTheme();

// ---------- visi avatar ----------

let visi = null;
try {
  // A round-headed, soft blue character close to the reference agent.
  const blue = {
    calm: ["#a9dcff", "#4f8ef7", "#2a3678"],
    warm: ["#b9e5ff", "#5b93ff", "#6d5bf3"],
    curious: ["#a5e9ff", "#3d84f7", "#5c4be0"],
    unsure: ["#b8c8e8", "#8094c4", "#49577c"],
    delighted: ["#c4f1ff", "#4e8eff", "#7c5cff"],
    startled: ["#d0efff", "#5f90f6", "#5d4cd9"],
    angry: ["#a7c6ff", "#4a73e7", "#2c327c"],
    deflated: ["#aebbd6", "#7284ab", "#404b6a"],
    docile: ["#bcecff", "#62a8ff", "#4d6ef0"],
    disdainful: ["#b7c6ff", "#727ef0", "#404292"],
    neutral: ["#b6ddff", "#699bf2", "#43558f"],
  };
  visi = createVisi({
    head: "big",
    body: "slight",
    restingMood: "calm",
    followPointer: false,
    colours: { feelings: blue },
  });
} catch {}
let mountedVisi = null;
let lastVisiActivity = null;

function visiTry(fn) {
  try {
    fn();
  } catch {}
}

function visiFeel(name, options) {
  if (!visi) return;
  visiTry(() => visi.feel(name, options));
}

function visiAccent(kind, settings) {
  if (!visi) return;
  visiTry(() => visi.accent(kind, settings));
}

function destroyVisi() {
  if (!mountedVisi) return;
  try {
    mountedVisi.mounted.destroy();
  } catch {}
  mountedVisi = null;
}

function syncVisiCanvas() {
  const canvas = document.getElementById("visiCanvas");
  if (mountedVisi && mountedVisi.canvas !== canvas) destroyVisi();
  if (!canvas || !visi) {
    if (canvas) canvas.closest(".visi-wrap")?.classList.add("fallback");
    return;
  }
  if (mountedVisi) return;
  const wrap = canvas.closest(".visi-wrap");
  try {
    const still = !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const mounted = mount(canvas, visi, { framing: "bust", still });
    mountedVisi = { canvas, mounted };
    wrap?.classList.remove("fallback");
  } catch {
    wrap?.classList.add("fallback");
  }
}

// ---------- state ----------

const state = {
  view: "loading",
  hosts: [],
  host: null,
  client: null,
  status: { state: "idle", error: "" },
  snapshot: null,
  events: [],
  eventSeen: new Set(),
  ui: {
    pairError: "",
    pairing: null,
    pairProgress: null,
    pairToken: 0,
    commandDraft: "",
    codeDraft: "",
    toast: "",
    toastTimer: null,
    confirmUnpair: false,
    sheet: null,
    previewHidden: false,
    mainKey: null,
    placeholderKey: null,
    workKey: null,
    voiceKey: null,
    callPreviewKey: null,
    call: {
      active: false,
      starting: false,
      startedAt: 0,
      level: 0,
      playbackLevel: 0,
      lastAudioAt: 0,
      error: "",
      voiceDetected: false,
      ignoreReply: "",
    },
    screen: {
      subscribed: false,
      error: "",
      frameUrl: null,
      lastFrameAt: 0,
      live: false,
    },
  },
};

let audio = new VoiceAudio();
let screenRequestPending = false;
let screenRoot = null;
let overlayRoot = null;

// ---------- helpers ----------

function ensureRoots() {
  if (screenRoot?.isConnected && overlayRoot?.isConnected) return;
  appEl.innerHTML = '<div id="screenRoot"></div><div id="overlayRoot"></div>';
  screenRoot = document.getElementById("screenRoot");
  overlayRoot = document.getElementById("overlayRoot");
}

function renderOverlay() {
  ensureRoots();
  const sheet = state.view === "main" && state.ui.sheet ? renderSheet() : "";
  overlayRoot.innerHTML = sheet + renderToast();
}

function toast(message, ms = 3600) {
  state.ui.toast = String(message || "").slice(0, 300);
  clearTimeout(state.ui.toastTimer);
  state.ui.toastTimer = setTimeout(() => {
    state.ui.toast = "";
    renderOverlay();
  }, ms);
  renderOverlay();
}

function mergeEvents(list) {
  if (!Array.isArray(list)) return false;
  let added = false;
  for (const event of list) {
    if (!event || !Number.isInteger(event.seq) || typeof event.text !== "string") continue;
    if (state.eventSeen.has(event.seq)) continue;
    state.eventSeen.add(event.seq);
    added = true;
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
  return added;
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

function snapshotState() {
  return state.snapshot?.state || {};
}

function transcript() {
  return snapshotState().transcript || {};
}

function currentSpeechText() {
  const s = snapshotState();
  const t = s.transcript || {};
  if (state.ui.call.starting) return "Connecting…";
  if (!state.ui.call.active) return "";
  if (s.voice?.muted) return "Microphone muted";
  if (t.partial || t.heard) return t.partial || t.heard;
  if (t.reply && t.reply !== state.ui.call.ignoreReply) return t.reply;
  if (t.reply && state.ui.call.lastAudioAt) return t.reply;
  return "Listening...";
}

function idleBubbleText() {
  const s = snapshotState();
  const t = s.transcript || {};
  if (t.reply) return t.reply;
  if (t.partial || t.heard) return t.partial || t.heard;
  if (state.ui.call.error) return state.ui.call.error;
  if (!isConnected()) return state.status.error || "Trying to reach your PC…";
  if (s.reviewing) return "I need you at the PC for a quick approval.";
  if (s.busy) return s.headline || "Working on your PC…";
  if (s.voice?.active) return s.voice.owner === "other" ? "Voice is active on another phone." : "Voice is active on your PC.";
  return "I'm here with your PC. Start a call or send instructions.";
}

// ---------- visi activity ----------

function desiredVisiActivity() {
  const connected = isConnected();
  const s = snapshotState();
  if (!connected) {
    return ["offline", "reconnecting", "connecting", "handshaking"].includes(state.status.state)
      ? "thinking"
      : "idle";
  }
  if (state.ui.call.active) {
    if (s.reviewing) return "thinking";
    if (s.busy) return "working";
    if (performance.now() - (state.ui.call.lastAudioAt || 0) < 600) return "speaking";
    if (s.voice?.muted) return "idle";
    return "listening";
  }
  if (state.ui.call.starting) return "thinking";
  if (s.reviewing) return "thinking";
  if (s.busy) return "working";
  if (s.voice?.active) return "listening";
  return "idle";
}

function updateVisiActivity() {
  if (!visi) return;
  const next = desiredVisiActivity();
  if (next === lastVisiActivity) return;
  lastVisiActivity = next;
  visiTry(() => {
    if (next === "listening") visi.listen();
    else if (next === "thinking") visi.think();
    else if (next === "speaking") visi.speak();
    else if (next === "working") visi.work();
    else visi.idle();
    if (next !== "speaking") visi.voice(null);
  });
}

function reactMood(kind) {
  // The resting mood is calm blue, matching the reference character. Keep
  // colours in that family and express events through accents and activity.
  if (kind === "connected" || kind === "voice-start") visiFeel("calm", { hold: 1.5 });
  else if (kind === "done" || kind === "reply") {
    visiFeel("calm", { hold: 1.2 });
    visiAccent("soft-nod");
  } else if (kind === "error" || kind === "paused" || kind === "notice") {
    visiAccent("tilt", { size: 0.8 });
  } else if (kind === "review") visiFeel("calm", { hold: 2 });
  else if (kind === "voice-end") visiFeel("calm", { hold: 1.2 });
  else if (kind === "offline" || kind === "blocked") visiFeel("unsure", { hold: 2.4 });
}

// ---------- transcript + snapshot rendering ----------

function updateTranscriptDom() {
  const t = transcript();
  const live = t.partial || t.heard || "";
  for (const el of document.querySelectorAll('[data-transcript="live"]')) el.textContent = live;
  for (const el of document.querySelectorAll('[data-transcript="reply"]')) el.textContent = t.reply || "";
  for (const el of document.querySelectorAll('[data-transcript="speech"]')) el.textContent = currentSpeechText();
  for (const el of document.querySelectorAll('[data-transcript="bubble"]')) el.textContent = idleBubbleText();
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

// ---------- call / screen state helpers ----------

function stopLocalAudio() {
  try {
    audio.stop();
  } catch {}
  state.ui.call.active = false;
  state.ui.call.starting = false;
  state.ui.call.level = 0;
  state.ui.call.playbackLevel = 0;
  state.ui.call.lastAudioAt = 0;
  state.ui.call.voiceDetected = false;
  state.ui.call.ignoreReply = "";
  state.ui.previewHidden = false;
  lastVisiActivity = null;
  if (visi) visiTry(() => visi.voice(null));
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

function screenWanted() {
  return (
    state.view === "main" &&
    isConnected() &&
    document.visibilityState === "visible" &&
    hasScope("screen") &&
    state.snapshot?.capabilities?.screen !== false &&
    !state.ui.screen.error &&
    !state.ui.previewHidden
  );
}

async function syncScreen() {
  const client = state.client;
  if (!client) return;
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
      if (state.view === "main") refreshMain();
    }
    return;
  }
  if (!want && state.ui.screen.subscribed) {
    state.ui.screen.subscribed = false;
    state.ui.screen.live = false;
    client.request({ t: "screen.subscribe", on: false }).catch(() => {});
    if (state.view === "main") refreshMain();
  }
}

function leaveScreen() {
  if (state.ui.screen.subscribed || screenWanted()) {
    state.ui.screen.subscribed = false;
    state.ui.screen.live = false;
    state.client?.request({ t: "screen.subscribe", on: false }).catch(() => {});
  }
}

function handleScreenFrame(payload) {
  if (!(payload instanceof Uint8Array) || payload.length < 12) return;
  if (state.view !== "main" || state.ui.previewHidden) return;
  const jpeg = payload.subarray(8);
  if (jpeg.length < 4) return;
  const url = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
  const previous = state.ui.screen.frameUrl;
  state.ui.screen.frameUrl = url;
  state.ui.screen.lastFrameAt = Date.now();
  state.ui.screen.error = "";
  updatePreviewDom();
  if (previous) setTimeout(() => URL.revokeObjectURL(previous), 1500);
}

// ---------- client wiring ----------

function startHost(host) {
  if (state.client) state.client.stop();
  stopLocalAudio();
  resetScreenLocal(false);
  destroyVisi();
  lastVisiActivity = null;
  state.host = host;
  state.snapshot = null;
  state.events = [];
  state.eventSeen = new Set();
  state.status = { state: "connecting", error: "" };
  state.ui.commandDraft = "";
  state.ui.confirmUnpair = false;
  state.ui.sheet = null;
  state.ui.previewHidden = false;
  state.ui.mainKey = null;
  state.ui.placeholderKey = null;
  state.ui.workKey = null;
  state.ui.voiceKey = null;
  state.ui.callPreviewKey = null;
  state.ui.call = {
    active: false,
    starting: false,
    startedAt: 0,
    level: 0,
    playbackLevel: 0,
    lastAudioAt: 0,
    error: "",
    voiceDetected: false,
    ignoreReply: "",
  };
  state.ui.screen = { subscribed: false, error: "", frameUrl: null, lastFrameAt: 0, live: false };
  state.view = "main";
  window.scrollTo(0, 0);
  const client = new JiwaClient(host, {
    onStatus(status) {
      if (state.client !== client) return;
      const wasConnected = state.status.state === "connected";
      const changed =
        state.status.state !== status.state || state.status.error !== status.error;
      state.status = status;
      if (status.state === "connected" && !wasConnected) {
        state.events = [];
        state.eventSeen = new Set();
        reactMood("connected");
      } else if (wasConnected && status.state !== "connected") {
        if (["revoked", "rejected", "version"].includes(status.state))
          reactMood("blocked");
        else reactMood("offline");
      }
      if (status.state !== "connected") {
        if (state.ui.call.active || state.ui.call.starting) stopLocalAudio();
        if (state.ui.screen.subscribed) {
          state.ui.screen.subscribed = false;
          state.ui.screen.live = false;
        }
      }
      refreshMain();
      updateVisiActivity();
    },
    onState(snapshot) {
      if (state.client !== client || !snapshot || typeof snapshot !== "object") return;
      state.snapshot = snapshot;
      mergeEvents(snapshot.events);
      const owner = snapshot.state?.voice?.owner || null;
      if (state.ui.call.active && owner !== "phone") {
        stopLocalAudio();
        refreshMain();
        if (owner === "pc") toast("Voice moved to the PC.");
        else if (owner === "other") toast("Voice is active on another phone.");
        else toast("Voice session ended.");
        updateVisiActivity();
        return;
      }
      refreshMain();
      updateVisiActivity();
    },
    onEvent(event) {
      if (state.client !== client) return;
      mergeEvents([event]);
      if (event.kind === "voice" && /started voice/i.test(event.text)) reactMood("voice-start");
      else if (event.kind === "voice") reactMood("voice-end");
      else if (["done", "reply", "error", "paused", "notice", "review"].includes(event.kind))
        reactMood(event.kind);
      refreshMain();
      updateVisiActivity();
    },
    onAudio(bytes) {
      if (state.client !== client) return;
      if (state.ui.call.active || snapshotState().voice?.owner === "phone") {
        state.ui.call.lastAudioAt = performance.now();
        audio.enqueue(bytes);
        updateVisiActivity();
      }
    },
    onSilence() {
      if (state.client !== client) return;
      audio.flush();
      state.ui.call.lastAudioAt = 0;
      updateVisiActivity();
    },
    onScreen(payload) {
      if (state.client !== client) return;
      handleScreenFrame(payload);
    },
    onScreenError(message) {
      if (state.client !== client) return;
      state.ui.screen.subscribed = false;
      state.ui.screen.live = false;
      state.ui.screen.error = String(message || "Screen viewing stopped.");
      refreshMain();
    },
  });
  state.client = client;
  client.start();
  setTheme(themeChoice); // apply + render
  updateVisiActivity();
}

// ---------- voice actions ----------

async function startCall() {
  const client = state.client;
  if (!client || !isConnected()) return toast("Connect to your PC first.");
  if (state.ui.call.starting || state.ui.call.active) return;
  if (!hasScope("voice")) return toast("Voice access is off for this phone.");
  const s = snapshotState();
  if (state.snapshot?.capabilities?.voice === false)
    return toast("Connect a direct voice model on your PC first.");
  if (s.reviewing) return toast("Waiting for approval on the PC. Finish that first.");
  if (s.voice?.active) return toast("Voice is already active on the PC.");
  if (s.busy) return toast("The PC is busy. Try again when Jiwa is free.");
  state.ui.call.starting = true;
  state.ui.call.error = "";
  state.ui.call.ignoreReply = snapshotState().transcript?.reply || "";
  state.ui.previewHidden = true;
  state.ui.sheet = null;
  refreshMain(); // idle -> call layout (single Visi mount for the call)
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
        if (
          state.ui.call.active &&
          !state.ui.call.voiceDetected &&
          level > 0.055 &&
          lastVisiActivity === "listening"
        ) {
          state.ui.call.voiceDetected = true;
          visiAccent("soft-nod", { size: 1.1 });
        } else if (level < 0.02) {
          state.ui.call.voiceDetected = false;
        }
      },
      onPlaybackLevel(level) {
        state.ui.call.playbackLevel = level;
        if (visi && lastVisiActivity === "speaking") visiTry(() => visi.voice(level));
      },
    });
    if (state.client !== client || !isConnected()) {
      audio.stop();
      return;
    }
    state.ui.call.active = true;
    state.ui.call.starting = false;
    state.ui.call.startedAt = Date.now();
    state.ui.call.lastAudioAt = 0;
    lastVisiActivity = null;
    refreshMain(); // call layout stays mounted; only patches controls
    visiFeel("calm", { hold: 1.5 });
    updateVisiActivity();
    if (lastVisiActivity === "listening") visiAccent("soft-nod");
  } catch (error) {
    if (state.client !== client) return;
    stopLocalAudio();
    state.ui.call.error = error?.message || "Voice could not start.";
    if (startedOnHost) client.request({ t: "voice.stop" }).catch(() => {});
    refreshMain(); // call -> idle layout
    toast(state.ui.call.error);
    updateVisiActivity();
  }
}

async function endCall() {
  const client = state.client;
  stopLocalAudio();
  refreshMain(); // call -> idle layout
  renderOverlay();
  updateVisiActivity();
  if (client && isConnected()) client.request({ t: "voice.stop" }).catch(() => {});
}

async function toggleMute() {
  const client = state.client;
  if (!client || !isConnected()) return;
  const muted = !!snapshotState().voice?.muted;
  try {
    await client.request({ t: "voice.muted", on: !muted });
    visiFeel("calm", { hold: 1.2 });
  } catch (error) {
    toast(error.message);
  }
}

async function sendStop() {
  const client = state.client;
  if (!client || !isConnected()) return;
  if (!hasScope("commands") && !hasScope("voice"))
    return toast("Stop access is off for this phone.");
  try {
    await client.request({ t: "command.stop" });
    const wasCall = state.ui.call.active || state.ui.call.starting;
    if (wasCall) stopLocalAudio();
    state.ui.sheet = null;
    refreshMain();
    renderOverlay();
    updateVisiActivity();
  } catch (error) {
    toast(error.message);
  }
}

async function sendCommand(text) {
  const client = state.client;
  if (!client || !isConnected()) return toast("Connect to your PC first.");
  if (!hasScope("commands")) return toast("Command access is off for this phone.");
  if (state.ui.call.active || state.ui.call.starting)
    return toast("End the call to send typed instructions.");
  const trimmed = String(text || "").trim();
  if (!trimmed) return;
  if (trimmed.length > 5000) return toast("Use a command up to 5,000 characters.");
  try {
    await client.request({ t: "command.send", text: trimmed });
    if (state.ui.commandDraft.trim() === trimmed) {
      state.ui.commandDraft = "";
      const input = document.getElementById("commandInput");
      if (input) input.value = "";
    }
  } catch (error) {
    toast(error.message);
  }
}

// ---------- pairing actions ----------

function resetPairUi() {
  state.ui.pairError = "";
  state.ui.pairing = null;
  state.ui.pairProgress = null;
  state.ui.codeDraft = "";
}

function showWelcome(error = "") {
  resetPairUi();
  if (error) state.ui.pairError = error;
  state.view = "welcome";
  window.scrollTo(0, 0);
  render();
}

function cancelPairing() {
  state.ui.pairToken++;
  resetPairUi();
  if (state.host && state.client) {
    state.view = "main";
    state.ui.mainKey = null;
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
  state.ui.sheet = null;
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

// ---------- rendering: shared pieces ----------

function statusLabel() {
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

function brandWord() {
  return `<div class="brand-word">Jiwa <span>Agent</span></div>`;
}

function renderScopes(scopesList) {
  return ["voice", "screen", "commands"]
    .map((scope) => {
      const on = scopesList.includes(scope);
      return `<li class="${on ? "allowed" : "denied"}">${icon(on ? "check" : "close", 15)}<span><b>${SCOPE_INFO[scope].title}</b>${esc(SCOPE_INFO[scope].text)}</span></li>`;
    })
    .join("");
}

function renderToast() {
  return state.ui.toast
    ? `<div id="toast" class="toast" role="status">${esc(state.ui.toast)}</div>`
    : "";
}

function visiMarkup(extraClass = "") {
  return `<div class="visi-wrap ${extraClass}">
    <div class="bot-fallback" aria-hidden="true"><i></i><i></i></div>
    <canvas id="visiCanvas" role="img" aria-label="Jiwa Agent, a living blue character with two glowing eyes"></canvas>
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

// ---------- rendering: preview ----------

function previewPlaceholder() {
  if (state.ui.previewHidden) {
    return `<div class="preview-empty">${icon("eye", 26)}<p>Preview hidden. Tap here or use + to show it.</p></div>`;
  }
  if (!hasScope("screen")) {
    return `<div class="preview-empty">${icon("lock", 26)}<p>Screen access is off for this pairing.</p></div>`;
  }
  if (state.ui.screen.error) {
    return `<div class="preview-empty">${icon("monitor", 28)}<p>${esc(state.ui.screen.error)}</p><button class="mini-btn" type="button" data-action="screen-retry">Try again</button></div>`;
  }
  return `<div class="preview-placeholder">
      <div class="mock-window">
        <div class="mock-bar"><span class="mock-dots"><i></i><i></i><i></i></span><span class="mock-address">Project workspace</span></div>
        <div class="mock-body">
          <div class="mock-side"><b>Workspace</b><span class="sel">Resources</span><span>Activity</span></div>
          <div class="mock-main">
            <strong>Project resources</strong>
            <div class="mock-row"><span>Project brief</span><em>Opened</em></div>
            <div class="mock-row"><span>Reference links</span><em>Reviewing</em></div>
            <div class="mock-row"><span>Research notes</span><em>Queued</em></div>
          </div>
        </div>
      </div>
      ${isConnected() ? "" : `<div class="preview-wait">Waiting for your PC...</div>`}
    </div>`;
}

function previewBadgeInfo() {
  const active = isConnected() && state.ui.screen.subscribed;
  const hasFrame = !!state.ui.screen.frameUrl;
  return {
    hasFrame,
    text: active ? (hasFrame ? "LIVE" : "CONNECT") : isConnected() ? "PAUSED" : "OFFLINE",
    on: active && hasFrame,
  };
}

function previewCard({ callMode = false } = {}) {
  const { hasFrame, text, on } = previewBadgeInfo();
  return `<div id="previewCard" class="preview-card ${hasFrame ? "has-frame" : ""} ${callMode ? "call-preview" : ""}">
    <div class="preview-head">
      <span class="preview-title">Windows Preview</span>
      <span id="screenBadge" class="live-pill ${on ? "live-on" : ""}"><i></i>${text}</span>
    </div>
    <div class="preview-body" data-action="preview-fullscreen" role="button" tabindex="0" aria-label="PC screen preview">
      <img id="screenFrame" class="screen-frame" alt="Live view of your PC screen" ${hasFrame ? `src="${esc(state.ui.screen.frameUrl)}"` : "hidden"} />
      <div id="screenPlaceholder" class="preview-placeholder-wrap" ${hasFrame ? "hidden" : ""}>${previewPlaceholder()}</div>
    </div>
  </div>`;
}

function collapsedPreview() {
  return `<div class="preview-card call-preview collapsed" id="previewCollapsed"><span>Windows Preview</span></div>`;
}

function callPreviewHtml() {
  const hidden = state.ui.previewHidden;
  return `<button class="hide-pill" type="button" data-action="toggle-preview" aria-label="${hidden ? "Show PC preview" : "Hide PC preview"}">${hidden ? "Show" : "Hide"}</button>
    ${hidden ? collapsedPreview() : previewCard({ callMode: true })}`;
}

// Patch preview state without replacing the Visi canvas or the rest of the page.
function updatePreviewDom(force = false) {
  const { hasFrame, text, on } = previewBadgeInfo();
  for (const badge of document.querySelectorAll(".preview-card .live-pill")) {
    badge.classList.toggle("live-on", on);
    if ((badge.textContent || "").trim() !== text) badge.innerHTML = `<i></i>${text}`;
  }
  const img = document.getElementById("screenFrame");
  if (img) {
    if (hasFrame) {
      const wanted = state.ui.screen.frameUrl;
      if (img.getAttribute("src") !== wanted) img.src = wanted;
      img.hidden = false;
    } else {
      img.hidden = true;
      img.removeAttribute("src");
    }
  }
  const holder = document.getElementById("screenPlaceholder");
  if (holder) {
    holder.hidden = hasFrame;
    const sig = JSON.stringify([
      state.ui.previewHidden,
      hasScope("screen"),
      state.ui.screen.error,
      isConnected(),
    ]);
    if (!hasFrame && (force || sig !== state.ui.placeholderKey)) {
      state.ui.placeholderKey = sig;
      holder.innerHTML = previewPlaceholder();
    } else if (hasFrame) {
      holder.replaceChildren();
    }
  }
}

// ---------- rendering: work / sections ----------

function workSlotHtml() {
  const s = snapshotState();
  return s.plan ? renderPlanSection(s.plan) : renderBusySection(s);
}

function workSignature() {
  const s = snapshotState();
  return JSON.stringify([s.plan, s.busy, s.headline]);
}

function planRows(plan) {
  const titles = Array.isArray(plan.stepTitles) && plan.stepTitles.length
    ? plan.stepTitles
    : plan.title
      ? [plan.title]
      : [];
  const states = Array.isArray(plan.states) ? plan.states : [];
  return titles.slice(0, 8).map((title, index) => {
    let status = states[index];
    if (!status) {
      if (index < (plan.completed || 0)) status = "verified";
      else if (plan.running && index === Math.max(0, (plan.index || 1) - 1)) status = "running";
      else status = "waiting";
    }
    return { title, status };
  });
}

function renderPlanSection(plan) {
  const rows = planRows(plan);
  const pill = plan.running
    ? `Step ${plan.index} of ${plan.total}`
    : plan.stopped
      ? `Stopped · ${plan.completed}/${plan.total}`
      : `Done · ${plan.completed ?? plan.total}/${plan.total}`;
  const subtitle = plan.running
    ? "Jiwa Agent is handling this on your PC."
    : plan.stopped
      ? "Stopped before finishing. Ask Jiwa to try again."
      : "Everything in this task is finished.";
  return `<section class="session-section">
    <div class="section-head"><h2>Work in progress</h2><span class="count-pill">${pill}</span></div>
    <div class="work-card">
      <h3>${esc(plan.title || "Working on your PC")}</h3>
      <p>${esc(subtitle)}</p>
      <div class="step-list">
        ${rows
          .map((row) => {
            const st =
              row.status === "verified"
                ? "done"
                : row.status === "running"
                  ? "working"
                  : row.status === "waiting"
                    ? "next"
                    : "blocked";
            const stateText =
              st === "done"
                ? "Done"
                : st === "working"
                  ? "Working"
                  : st === "next"
                    ? "Next"
                    : "Paused";
            const ico =
              st === "done"
                ? icon("check", 14)
                : st === "working"
                  ? `<span class="spinner-ring" aria-hidden="true"></span>`
                  : st === "next"
                    ? icon("arrowRight", 14)
                    : icon("stop", 12);
            return `<div class="step-row ${st}">
              <span class="step-ico">${ico}</span>
              <span class="step-label">${esc(row.title)}</span>
              <span class="step-state">${stateText}</span>
            </div>`;
          })
          .join("")}
      </div>
    </div>
  </section>`;
}

function renderBusySection(s) {
  return `<section class="session-section">
    <div class="section-head"><h2>Work in progress</h2><span class="count-pill">Working</span></div>
    <div class="work-card">
      <h3>${esc(s.headline || "Working on your PC")}</h3>
      <p>Jiwa Agent is checking your screen and carrying out the request on your PC.</p>
      <div class="step-list">
        <div class="step-row working">
          <span class="step-ico"><span class="spinner-ring" aria-hidden="true"></span></span>
          <span class="step-label">${esc(s.headline || "Working on your PC")}</span>
          <span class="step-state">Working</span>
        </div>
      </div>
    </div>
  </section>`;
}

// ---------- rendering: voice row / composer ----------

function voiceAvailability() {
  const s = snapshotState();
  if (!hasScope("voice"))
    return { disabled: true, note: "Voice access is off for this pairing. Re-pair with Voice checked." };
  if (!isConnected()) return { disabled: true, note: "" };
  if (state.snapshot?.capabilities?.voice === false)
    return { disabled: true, note: "Connect a direct voice model on your PC first." };
  if (s.voice?.active) {
    return {
      disabled: true,
      note:
        s.voice.owner === "other"
          ? "Voice is active on another phone."
          : "Voice is active on your PC.",
    };
  }
  if (s.reviewing) return { disabled: true, note: "" };
  if (s.busy) return { disabled: true, note: "" };
  return { disabled: false, note: "" };
}

function voiceRowSignature() {
  const s = snapshotState();
  return JSON.stringify([
    voiceAvailability(),
    state.ui.call.error,
    s.voice,
    s.busy,
    s.reviewing,
    state.snapshot?.capabilities?.voice,
    isConnected(),
  ]);
}

function renderVoiceRow() {
  const avail = voiceAvailability();
  return `<section class="voice-row">
    <div class="voice-copy">
      <h3>Voice call</h3>
      <p>Talk to Jiwa from your phone.</p>
    </div>
    <button class="btn dark pill-btn" data-action="start-call" ${avail.disabled ? "disabled" : ""}>${icon("phone", 16)} Start call</button>
  </section>
  ${avail.note ? `<p class="voice-note">${esc(avail.note)}</p>` : ""}
  ${state.ui.call.error && !avail.note ? `<p class="voice-note error">${esc(state.ui.call.error)}</p>` : ""}`;
}

function renderComposer() {
  const commandsOn = hasScope("commands");
  const draft = state.ui.commandDraft;
  const placeholder = !commandsOn
    ? "Commands are off for this pairing"
    : !isConnected()
      ? "Waiting for your PC..."
      : "Send instructions...";
  return `<footer class="composer-dock">
    <form id="commandForm" class="composer" autocomplete="off">
      <button type="button" class="composer-plus" data-action="open-actions" aria-label="Quick actions">${icon("plus", 20)}</button>
      <input id="commandInput" maxlength="5000" autocomplete="off" enterkeyhint="send" placeholder="${esc(placeholder)}" aria-label="Instruction for your PC" value="${esc(draft)}" ${commandsOn ? "" : "disabled"} />
      <button class="composer-send" type="submit" aria-label="Send instruction" ${commandsOn ? "" : "disabled"}>${icon("arrowUp", 18)}</button>
    </form>
  </footer>`;
}

// ---------- rendering: main views ----------

function idleStatusLine() {
  if (!isConnected()) return state.status.error || "Connecting to your PC...";
  return `${state.host?.hostName || "PC"} · Connected from your phone`;
}

function idleBanners() {
  return statusBanner() + (snapshotState().reviewing ? `<div class="banner info" role="status"><span>Waiting for approval on your PC. Approvals stay on the PC.</span></div>` : "");
}

function idleShowBubble() {
  const t = transcript();
  return !!(t.reply || t.partial || t.heard || state.ui.call.error);
}

function renderIdleArea() {
  const s = snapshotState();
  const showWork = !!s.plan || !!s.busy;
  const showBubble = idleShowBubble();
  return `<section class="session-head">
      <h1>Remote session</h1>
      <p class="session-sub">${icon("monitor", 14)}<span id="sessionSubText">${esc(idleStatusLine())}</span></p>
    </section>
    <div id="bannerSlot">${idleBanners()}</div>
    <section class="preview-section">${previewCard()}</section>
    ${
      showWork
        ? `<div id="workSlot">${workSlotHtml()}</div>`
        : `<section class="agent-stage idle">
            <div class="agent-bubble" id="agentBubble" ${showBubble ? "" : "hidden"}><p data-transcript="bubble">${esc(idleBubbleText())}</p></div>
            ${visiMarkup("idle")}
          </section>`
    }
    <div id="voiceSlot">${renderVoiceRow()}</div>`;
}

function renderCallArea() {
  const s = snapshotState();
  const starting = state.ui.call.starting && !state.ui.call.active;
  const muted = !!s.voice?.muted;
  const speech = currentSpeechText();
  return `<section class="call-stage">
    <div class="call-preview-wrap" id="callPreviewWrap">${callPreviewHtml()}</div>
    <p class="speech-line ${starting || muted ? "soft" : ""}" id="speechLine"><span data-transcript="speech">${esc(speech)}</span></p>
    <div class="agent-stage call">${visiMarkup("call")}</div>
    <div id="callNoteSlot">${s.reviewing ? `<div class="inline-note">Waiting for approval on your PC. Answer there to continue.</div>` : ""}</div>
  </section>`;
}

function renderMain() {
  const pill = statusLabel();
  const inCall = state.ui.call.active || state.ui.call.starting;
  const s = snapshotState();
  const muted = !!s.voice?.muted;
  const starting = state.ui.call.starting && !state.ui.call.active;
  return `<div class="app-shell ${inCall ? "in-call" : ""}">
    <header class="topbar">
      ${brandWord()}
      <div class="top-actions">
        ${
          inCall
            ? `<button class="icon-btn call-top-btn" id="topMute" type="button" data-action="toggle-mute" aria-label="${muted ? "Unmute microphone" : "Mute microphone"}" title="${muted ? "Unmute" : "Mute"}" ${starting ? "disabled" : ""}>${icon(muted ? "mic" : "micOff", 21)}</button>
               <button class="icon-btn call-top-btn end" id="topEnd" type="button" data-action="end-call" aria-label="End call" title="End call">${icon("phoneOff", 21)}</button>`
            : `<button class="status-pill ${pill.cls}" id="statusPill" type="button" data-action="retry-connect" title="${esc(state.status.error || pill.text)}"><i></i>${pill.text}</button>
               <button class="icon-btn ghost" type="button" data-action="open-settings" aria-label="Settings">${icon("gear", 22)}</button>`
        }
      </div>
    </header>
    <main class="view main-view" id="view">${inCall ? renderCallArea() : renderIdleArea()}</main>
    ${renderComposer()}
  </div>`;
}

function mainLayoutKey() {
  if (state.view !== "main") return "";
  const s = snapshotState();
  if (state.ui.call.active || state.ui.call.starting) return "call";
  return s.plan || s.busy ? "idle:work" : "idle:agent";
}

// Update the mounted main view in place. Only typography, badges, hidden
// flags and small slots change; the Visi canvas, composer and page shell stay
// mounted, which removes the flicker and tap loss from full re-renders.
function patchMain() {
  const shell = screenRoot?.querySelector(".app-shell");
  if (!shell) return;
  const inCall = state.ui.call.active || state.ui.call.starting;
  shell.classList.toggle("in-call", inCall);
  const s = snapshotState();
  const pill = statusLabel();
  const pillEl = document.getElementById("statusPill");
  if (pillEl) {
    pillEl.className = `status-pill ${pill.cls}`;
    pillEl.title = state.status.error || pill.text;
    pillEl.innerHTML = `<i></i>${pill.text}`;
  }
  const main = document.getElementById("view");
  if (main) main.dataset.mode = inCall ? "call" : "idle";

  if (inCall) {
    const muted = !!s.voice?.muted;
    const starting = state.ui.call.starting && !state.ui.call.active;
    const topMute = document.getElementById("topMute");
    if (topMute) {
      const ico = muted ? "mic" : "micOff";
      if (topMute.dataset.ico !== ico) {
        topMute.dataset.ico = ico;
        topMute.innerHTML = icon(ico, 21);
      }
      topMute.setAttribute("aria-label", muted ? "Unmute microphone" : "Mute microphone");
      topMute.title = muted ? "Unmute" : "Mute";
      topMute.disabled = starting;
    }
    const previewKey = state.ui.previewHidden ? "hidden" : "shown";
    if (state.ui.callPreviewKey !== previewKey) {
      state.ui.callPreviewKey = previewKey;
      state.ui.placeholderKey = null;
      const wrap = document.getElementById("callPreviewWrap");
      if (wrap) wrap.innerHTML = callPreviewHtml();
    }
    if (!state.ui.previewHidden) updatePreviewDom();
    const speechLine = document.getElementById("speechLine");
    if (speechLine) {
      const soft = starting || muted;
      speechLine.classList.toggle("soft", soft);
      const span = speechLine.querySelector('[data-transcript="speech"]');
      if (span) span.textContent = currentSpeechText();
    }
    const note = document.getElementById("callNoteSlot");
    if (note) {
      const html = s.reviewing
        ? `<div class="inline-note">Waiting for approval on your PC. Answer there to continue.</div>`
        : "";
      if (note.innerHTML !== html) note.innerHTML = html;
    }
    return;
  }

  const sub = document.getElementById("sessionSubText");
  if (sub) sub.textContent = idleStatusLine();
  const bannerSlot = document.getElementById("bannerSlot");
  if (bannerSlot) {
    const html = idleBanners();
    if (bannerSlot.innerHTML !== html) bannerSlot.innerHTML = html;
  }
  const workSlot = document.getElementById("workSlot");
  if (workSlot) {
    const sig = workSignature();
    if (sig !== state.ui.workKey) {
      state.ui.workKey = sig;
      workSlot.innerHTML = workSlotHtml();
    }
  }
  const bubble = document.getElementById("agentBubble");
  if (bubble) {
    const show = idleShowBubble();
    bubble.hidden = !show;
    const p = bubble.querySelector("p");
    if (p) p.textContent = idleBubbleText();
  }
  const voiceSlot = document.getElementById("voiceSlot");
  if (voiceSlot) {
    const sig = voiceRowSignature();
    if (sig !== state.ui.voiceKey) {
      state.ui.voiceKey = sig;
      voiceSlot.innerHTML = renderVoiceRow();
    }
  }
  const input = document.getElementById("commandInput");
  if (input) {
    const commandsOn = hasScope("commands");
    const placeholder = !commandsOn
      ? "Commands are off for this pairing"
      : !isConnected()
        ? "Waiting for your PC…"
        : "Send instructions…";
    if (input.placeholder !== placeholder) input.placeholder = placeholder;
    input.disabled = !commandsOn;
    const send = document.querySelector(".composer-send");
    if (send) send.disabled = !commandsOn;
  }
  updatePreviewDom();
}

function refreshMain() {
  if (state.view !== "main") {
    render();
    return;
  }
  ensureRoots();
  if (!screenRoot.querySelector(".app-shell") || mainLayoutKey() !== state.ui.mainKey) {
    render();
    return;
  }
  patchMain();
  updateTranscriptDom();
  if (state.ui.sheet) renderOverlay();
  queueMicrotask(() => syncScreen());
}

// ---------- rendering: sheets ----------

function renderSheet() {
  const kind = state.ui.sheet;
  if (!kind || state.view !== "main") return "";
  let title = "";
  let body = "";
  if (kind === "activity") {
    title = "Activity";
    body = state.events.length
      ? `<ul class="events">${[...state.events]
          .sort((a, b) => b.seq - a.seq)
          .map(
            (event) => `<li class="ev ev-${esc(event.kind)}">
              <span class="ev-dot"></span>
              <div class="ev-body"><p>${esc(event.text)}</p><small>${fmtTime(event.at)} · ${esc(event.kind)}</small></div>
            </li>`,
          )
          .join("")}</ul>`
      : `<p class="empty center">Nothing yet. Activity from your PC appears here.</p>`;
  } else {
    title = "Quick actions";
    const s = snapshotState();
    const items = [];
    items.push({ action: "open-activity", icon: "activity", label: "Activity", sub: "Recent events and replies" });
    if (hasScope("screen")) {
      items.push({
        action: "toggle-preview",
        icon: "eye",
        label: state.ui.previewHidden ? "Show PC preview" : "Hide PC preview",
        sub: "Stops screen streaming while hidden",
      });
    }
    if (state.ui.call.active) {
      items.push({ action: "toggle-mute", icon: s.voice?.muted ? "mic" : "micOff", label: s.voice?.muted ? "Unmute microphone" : "Mute microphone", sub: "The call stays connected" });
      items.push({ action: "end-call", icon: "phoneOff", label: "End call", sub: "Stop the live voice session" });
    }
    if (isConnected() && s.active && (hasScope("commands") || hasScope("voice"))) {
      items.push({ action: "stop", icon: "stop", label: "Stop everything", sub: "Voice and running tasks on the PC" });
    }
    items.push({ action: "open-settings", icon: "gear", label: "Settings", sub: "Connection, permissions and this device" });
    body = `<div class="sheet-list">${items
      .map(
        (item) => `<button class="sheet-item" type="button" data-action="${item.action}">
          <span class="sheet-ico">${icon(item.icon, 20)}</span>
          <span class="sheet-copy"><b>${item.label}</b><small>${item.sub}</small></span>
          <span class="chev">${icon("arrowRight", 16)}</span>
        </button>`,
      )
      .join("")}</div>`;
  }
  return `<div class="sheet-backdrop" data-action="close-sheet"></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="sheet-handle"></div>
      <div class="sheet-head"><h2>${esc(title)}</h2><button class="icon-btn ghost" type="button" data-action="close-sheet" aria-label="Close">${icon("close", 20)}</button></div>
      <div class="sheet-body">${body}</div>
    </section>`;
}

// ---------- rendering: settings page ----------

function renderSettings() {
  const host = state.host;
  if (!host) return renderMain();
  let relayHost = host.relay || "";
  try {
    relayHost = new URL(host.relay).host;
  } catch {}
  let paired = "";
  try {
    paired = new Date(host.pairedAt).toLocaleDateString();
  } catch {}
  const linked = scopes();
  const pill = statusLabel();
  const needsPair = ["revoked", "rejected", "version"].includes(state.status.state);
  const themes = [
    ["light", "Light"],
    ["dark", "Dark"],
    ["auto", "Auto"],
  ];
  return `<div class="app-shell settings-shell">
    <header class="topbar settings-top">
      <button class="icon-btn ghost back-btn" type="button" data-action="close-settings" aria-label="Back">${icon("back", 22)}</button>
      <span class="settings-top-title">Settings</span>
      <span class="top-spacer"></span>
    </header>
    <main class="view settings-view" id="view">
      ${statusBanner()}
      <section class="settings-card host-card">
        <div class="host-head">
          <span class="host-ico">${icon("monitor", 22)}</span>
          <div class="host-copy"><h2>${esc(host.hostName)}</h2><span class="status-pill inline ${pill.cls}"><i></i>${pill.text}</span></div>
        </div>
        <dl class="meta">
          <div><dt>Computer key</dt><dd class="mono">${esc(host.hostFingerprint || "—")}</dd></div>
          <div><dt>Relay</dt><dd>${esc(relayHost)}</dd></div>
          <div><dt>Paired</dt><dd>${esc(paired)}</dd></div>
        </dl>
        <div class="chip-row">${["voice", "screen", "commands"]
          .map((scope) => `<span class="scope-chip ${linked.includes(scope) ? "on" : ""}">${icon(linked.includes(scope) ? "check" : "close", 12)}${scope}</span>`)
          .join("")}</div>
        <p class="fine">To change permissions, remove this phone in Jiwa → Phone on your PC and pair again.</p>
        ${!needsPair ? `<button class="btn soft full" type="button" data-action="retry-connect">${icon("refresh", 17)} Reconnect now</button>` : ""}
      </section>

      <section class="settings-card">
        <h3>Appearance</h3>
        <div class="theme-seg" role="group" aria-label="Theme">
          ${themes
            .map(
              ([value, label]) => `<button type="button" class="theme-option ${themeChoice === value ? "selected" : ""}" data-action="set-theme" data-theme-choice="${value}">${label}</button>`,
            )
            .join("")}
        </div>
        <p class="fine">Light matches the clean white look; Auto follows your phone's dark mode.</p>
      </section>

      <section class="settings-card">
        <h3>This device</h3>
        <p class="settings-copy">${state.ui.confirmUnpair ? "Tap again to forget this PC on your phone. Pair again from Jiwa on your PC." : "Forget this PC removes its keys and pairing from this phone. Revoke the phone on your PC too if you lost it."}</p>
        <div class="settings-actions">
          ${
            state.ui.confirmUnpair
              ? `<button class="btn danger full" type="button" data-action="unpair">Tap again to forget</button>
                 <button class="btn soft full" type="button" data-action="unpair-cancel">Keep this PC</button>`
              : `<button class="btn soft full" type="button" data-action="pair-another">${icon("plus", 17)} Pair another PC</button>
                 <button class="btn danger-soft full" type="button" data-action="unpair">Forget this PC</button>`
          }
        </div>
      </section>

      <p class="settings-footer">Jiwa Agent ${VERSION} · protocol ${V}${isStandalone() ? "" : " · Add to Home Screen for a full-screen app"}</p>
    </main>
  </div>`;
}

// ---------- rendering: onboarding ----------

function renderLoading() {
  return `<div class="screen center-screen"><div class="brand-line">${brandWord()}</div><p class="muted">Opening Jiwa Agent…</p></div>`;
}

function renderWelcome() {
  const saved = state.hosts.length
    ? `<section class="onboard-card soft">
        <h3>Saved computers</h3>
        <div class="stack">
          ${state.hosts
            .map(
              (host) => `<button class="row-btn" type="button" data-action="connect-host" data-host="${esc(host.hostId)}">
                <span class="row-ico">${icon("monitor", 18)}</span>
                <span class="row-main"><b>${esc(host.hostName)}</b><small>${esc(String(host.relay || "").replace(/^https?:\/\//, ""))}</small></span>
                <span class="chev">${icon("arrowRight", 16)}</span>
              </button>`,
            )
            .join("")}
        </div>
      </section>`
    : "";
  return `<div class="screen welcome">
    <header class="topbar onboard-top">${brandWord()}</header>
    <div class="welcome-hero">
      ${visiMarkup("welcome")}
      <h1>Connect your PC</h1>
      <p class="lead">Talk to Jiwa Agent on your PC, watch its screen, and send instructions from your phone.</p>
    </div>
    <section class="onboard-card">
      <ol class="steps">
        <li>Open <b>Jiwa → Phone</b> on your PC and turn on <b>Phone access</b>.</li>
        <li>Choose <b>Show pairing code</b>.</li>
        <li>Scan the QR code with your phone camera, or enter the 6-digit code below.</li>
      </ol>
      <form id="manualForm" class="code-form" autocomplete="off">
        <label for="pairCode">6-digit code</label>
        <div class="code-row">
          <input id="pairCode" name="code" inputmode="numeric" pattern="[0-9]*" maxlength="6" placeholder="000000" value="${esc(state.ui.codeDraft)}" aria-label="6-digit pairing code" />
          <button class="btn dark" type="submit">Connect</button>
        </div>
      </form>
      ${state.ui.pairError ? `<p class="error" role="alert">${esc(state.ui.pairError)}</p>` : ""}
      <p class="fine center">Audio, screen and instructions stay encrypted between this phone and your PC. Your PC must be on, awake and running Jiwa.</p>
    </section>
    ${saved}
    <p class="foot">Jiwa Agent ${VERSION} · protocol ${V}</p>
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
    <header class="topbar onboard-top">
      <button class="icon-btn ghost" type="button" data-action="pair-cancel" aria-label="Back">${icon("back", 22)}</button>
      <span class="settings-top-title">Pair phone</span>
      <span class="top-spacer"></span>
    </header>
    <section class="onboard-card pair-card">
      <div class="pair-ico">${icon("monitor", 30)}</div>
      <h2>Pair with ${esc(offer.hostName)}?</h2>
      <p class="muted center">Only continue if you just showed this QR code on your own PC.</p>
      <dl class="meta">
        <div><dt>Relay</dt><dd>${esc(relayHost)}</dd></div>
        <div><dt>Computer key</dt><dd class="mono">${esc(pairing.fingerprint || "Checking…")}</dd></div>
      </dl>
      <h3 class="scope-title">This phone will be able to</h3>
      <ul class="scope-list">${renderScopes(offer.scopes)}</ul>
      ${pairing.error ? `<p class="error center" role="alert">${esc(pairing.error)}</p>` : ""}
      <div class="actions">
        <button class="btn soft" type="button" data-action="pair-cancel">Cancel</button>
        <button class="btn dark" type="button" data-action="pair-connect" ${pairing.busy ? "disabled" : ""}>${pairing.busy ? "Connecting…" : "Connect phone"}</button>
      </div>
      <p class="fine center">You can remove this phone at any time from Jiwa → Phone on your PC.</p>
    </section>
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
    <section class="onboard-card pair-card">
      <div class="spinner" aria-hidden="true"></div>
      <h2>${esc(title)}</h2>
      <p class="muted center">${esc(body)}</p>
      ${p.sas ? `<div class="sas" aria-label="Confirmation code">${esc(p.sas)}</div>` : ""}
      <p class="fine center">If you did not start this pairing, cancel and show a new code on your PC.</p>
      <div class="actions"><button class="btn soft" type="button" data-action="pair-cancel">Cancel</button></div>
    </section>
  </div>`;
}

function isStandalone() {
  return (
    window.matchMedia?.("(display-mode: standalone)")?.matches ||
    window.navigator.standalone === true
  );
}

// ---------- render + timers ----------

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
  else if (state.view === "settings") html = renderSettings();
  else if (state.view === "main") html = renderMain();
  else html = renderWelcome();
  ensureRoots();
  screenRoot.innerHTML = html;
  state.ui.mainKey = state.view === "main" ? mainLayoutKey() : null;
  state.ui.placeholderKey = null;
  state.ui.workKey = null;
  state.ui.voiceKey = null;
  state.ui.callPreviewKey =
    state.view === "main" && (state.ui.call.active || state.ui.call.starting)
      ? state.ui.previewHidden
        ? "hidden"
        : "shown"
      : null;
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
  syncVisiCanvas();
  renderOverlay();
  updateTranscriptDom();
  updatePreviewDom(true);
  updateVisiActivity();
  queueMicrotask(() => syncScreen());
}

function updateTimers() {
  // Kept for compatibility; the call screen has no separate timer component.
}

// ---------- global actions ----------

function openSettings() {
  if (state.view !== "main") return;
  state.ui.sheet = null;
  state.view = "settings";
  window.scrollTo(0, 0);
  render();
}

function closeSettings() {
  if (state.view !== "settings") return;
  state.view = "main";
  window.scrollTo(0, 0);
  render();
}

function openSheet(kind) {
  state.ui.sheet = kind;
  renderOverlay();
}

function closeSheet() {
  if (!state.ui.sheet) return;
  state.ui.sheet = null;
  renderOverlay();
}

function togglePreview() {
  state.ui.previewHidden = !state.ui.previewHidden;
  state.ui.sheet = null;
  if (state.view === "main") refreshMain();
  renderOverlay();
  queueMicrotask(() => syncScreen());
}

async function retryConnect() {
  if (!state.client) return;
  state.client.kick();
}

function fullscreenPreview() {
  if (state.ui.previewHidden) {
    togglePreview();
    return;
  }
  if (!state.ui.screen.frameUrl) return toast("The PC preview isn't ready yet.");
  const body = document.querySelector(".preview-body");
  if (!body) return;
  if (document.fullscreenElement) document.exitFullscreen?.().catch?.(() => {});
  else body.requestFullscreen?.().catch?.(() => toast("Fullscreen isn't available here."));
}

appEl.addEventListener("click", (event) => {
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
    case "open-settings":
      openSettings();
      break;
    case "close-settings":
      closeSettings();
      break;
    case "set-theme":
      setTheme(button.dataset.themeChoice);
      break;
    case "open-actions":
      openSheet("actions");
      break;
    case "open-activity":
      openSheet("activity");
      break;
    case "close-sheet":
      closeSheet();
      break;
    case "toggle-preview":
      togglePreview();
      break;
    case "preview-fullscreen":
      fullscreenPreview();
      break;
    case "screen-retry":
      state.ui.screen.error = "";
      if (state.ui.previewHidden) state.ui.previewHidden = false;
      refreshMain();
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
    case "unpair":
      unpair();
      break;
    case "unpair-start":
      state.ui.confirmUnpair = true;
      state.ui.sheet = null;
      state.view = "settings";
      window.scrollTo(0, 0);
      render();
      break;
    case "unpair-cancel":
      state.ui.confirmUnpair = false;
      render();
      break;
    case "pair-another":
      getHosts()
        .then((hosts) => {
          state.hosts = hosts.filter((host) => host.hostId !== state.host?.hostId);
          showWelcome();
        })
        .catch(() => showWelcome());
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
    if (state.ui.call.active || state.ui.call.starting)
      return toast("End the call to send typed instructions.");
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
  if (id === "commandInput") {
    state.ui.commandDraft = event.target.value;
  } else if (id === "pairCode") {
    const digits = event.target.value.replace(/\D/g, "").slice(0, 6);
    if (event.target.value !== digits) event.target.value = digits;
    state.ui.codeDraft = digits;
  }
});

// ---------- lifecycle ----------

function handlePageClose() {
  if (state.ui.call.active || state.ui.call.starting) {
    stopLocalAudio();
    if (isConnected()) state.client?.request({ t: "voice.stop" }).catch(() => {});
  }
  leaveScreen();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    // Calls survive a brief switch to another app or a dimmed screen; screen
    // viewing pauses while hidden and resumes when the app returns.
    leaveScreen();
  } else {
    state.client?.kick();
    if (state.view === "main") refreshMain();
    else if (state.view === "settings") render();
  }
});

window.addEventListener("pagehide", handlePageClose);
window.addEventListener("online", () => state.client?.kick());
window.addEventListener("pageshow", () => state.client?.kick());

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

setInterval(() => {
  updateTimers();
  if (state.view === "main") updateVisiActivity();
}, 200);
boot();

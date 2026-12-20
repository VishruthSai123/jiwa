// Distances use the logical screen coordinates reported by the desktop.
const limits = { sensitive: 5, standard: 10, controller: 16 };
function pointerMode(value, platform = process.platform) {
  if (typeof value === "string" && Object.hasOwn(limits, value)) return value;
  return platform === "win32" ? "standard" : "sensitive";
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// While executing, always measure from the intended position. An accepted
// offset must never let the next step drift farther from its target.
function movedDuringAction(mode, expected, current) {
  return distance(expected, current) > limits[pointerMode(mode)];
}

// Start fresh for each model wait. Only Controller follows gradual drift.
// Compare before following, and cap both the per-sample and total allowance
// so a long event-loop stall or a series of small moves can't hide a takeover.
function watchMovement(mode) {
  const limit = Math.max(6, limits[pointerMode(mode)]);
  let origin, anchor, previous;
  return (point, now = performance.now()) => {
    if (!origin) {
      origin = anchor = point;
      previous = now;
      return false;
    }
    const offset = distance(anchor, point);
    if (offset > limit) return true;
    if (mode === "controller") {
      if (distance(origin, point) > 64) return true;
      // Allow up to 25 logical pixels per second of slow stick drift.
      const allowance = Math.min(150, Math.max(0, now - previous)) / 40;
      previous = now;
      const fraction = offset ? Math.min(1, allowance / offset) : 0;
      anchor = {
        x: anchor.x + (point.x - anchor.x) * fraction,
        y: anchor.y + (point.y - anchor.y) * fraction,
      };
    }
    return false;
  };
}

// A hand that just clicked a button may still drift. Until `settleUntil`,
// follow it instead of reporting a takeover, then measure from where it rests.
function watchSettling(mode, settleUntil, now = () => performance.now()) {
  let moved = watchMovement(mode);
  let origin;
  return (point) => {
    origin ??= point;
    if (!moved(point, now())) return false;
    if (now() >= settleUntil || distance(origin, point) > 24) return true;
    moved = watchMovement(mode);
    moved(point, now());
    return false;
  };
}

// Windows sends a click wherever the cursor is. Use the user's tolerance to
// decide whether to retry a drifting pointer, never to accept a nearby click.
// Scaled displays turn an integer logical point into a physical pixel that
// reads back a fraction of a pixel away, so when the physical cursor position
// is available compare in physical pixels instead of demanding an exact
// logical round-trip.
function alignWindowsPointer(target, current, screen, move, mode, position) {
  const atTarget = (p) => p.x === target.x && p.y === target.y;
  const physical = screen.dipToScreenPoint(target);
  const atPhysical = (p) => p && p.x === physical.x && p.y === physical.y;
  let readPhysical = null;
  if (position) {
    try {
      const p = position();
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y))
        readPhysical = position;
    } catch {}
  }
  if (!readPhysical) {
    if (atTarget(current)) return;
    move(physical);
    const observed = screen.getCursorScreenPoint();
    if (atTarget(observed)) return;
    if (mode && !movedDuringAction(mode, target, observed)) {
      move(physical);
      if (atTarget(screen.getCursorScreenPoint())) return;
    }
    throw Error("Paused · The pointer moved off target");
  }
  // With physical pixels available, check the real cursor: a scaled display
  // can floor the logical readback one pixel below an integer target.
  if (atPhysical(readPhysical())) return;
  move(physical);
  if (atPhysical(readPhysical())) return;
  if (
    mode &&
    !movedDuringAction(mode, target, screen.screenToDipPoint(readPhysical()))
  ) {
    move(physical);
    if (atPhysical(readPhysical())) return;
  }
  throw Error("Paused · The pointer moved off target");
}

// A non-repeating key can stay marked down long after the last input.
// Check Windows idle time again on every positive sample. A fresh event,
// even on the same key, immediately restores the takeover signal.
function filterIdleKeyState(read, idleMs, lastEvent) {
  const stale = new Set();
  let own;
  function held(vk) {
    const state = read(vk);
    if (state >= 0) {
      stale.delete(vk);
      return state;
    }
    if (
      vk <= 18 ||
      vk === 27 ||
      vk === 46 ||
      (vk >= 91 && vk <= 93) ||
      (vk >= 160 && vk <= 165)
    )
      return state;
    const idle = idleMs();
    if (idle >= 2000 && idle < 0x80000000) {
      stale.add(vk);
      return 0;
    }
    // Our own mouse event resets GetLastInputInfo. It cannot turn a
    // previously stale key into a new key press. Any later event can.
    if (own != null && stale.has(vk) && lastEvent?.() === own) return 0;
    stale.delete(vk);
    return state;
  }
  held.pointerInput = (send) => {
    const before = lastEvent?.();
    const result = send();
    const after = lastEvent?.();
    if (after != null && after !== before) own = after;
    return result;
  };
  return held;
}
function* windowsKeys(held) {
  for (let vk = 8; vk < 223; vk++) {
    // Some media devices leave VK_MEDIA_PLAY_PAUSE latched even at rest.
    // It cannot type into the target. Still check every other keyboard key.
    if (vk === 0xb3) continue;
    // VK_GAMEPAD_A through VK_GAMEPAD_RIGHT_THUMBSTICK_LEFT are controller
    // states. A separately mapped keyboard key still counts as typing.
    if (vk >= 0xc3 && vk <= 0xda) continue;
    if (held(vk) < 0) yield vk;
  }
}
function windowsTyping(held) {
  return !windowsKeys(held).next().done;
}

// Windows can briefly report no foreground window during handover. Wait for
// an identified window only. A different visible window ends the wait now.
async function waitForWindow(active, expected, check, delay) {
  let window = active();
  for (let i = 0; !window && expected && i < 20; i++) {
    await delay(15);
    await check();
    window = active();
  }
  return window;
}

// A Windows IME or media driver can leave Hangul/Kana or Play/Pause
// reported down indefinitely. Only discount a state that predates the
// request. The first release or fresh press ends the exception.
function windowsKeyboard(read) {
  const latched = new Set();
  function held(key) {
    const state = read(key);
    if (!latched.has(key)) return state;
    if (state < 0 && !(state & 1)) return 0;
    latched.delete(key);
    return state;
  }
  held.begin = () => {
    latched.clear();
    for (const key of [0x15, 0xb3]) if (read(key) < 0) latched.add(key);
  };
  return held;
}

// While the keyboard moves from one app to another, Windows names no window in
// front, and often the taskbar in between. That usually takes less than 15 ms and
// isn't a person taking over, so look again for a moment. Nothing may be sent
// until a window is back, and the caller decides if it's the right one. `check`
// runs after every pause and throws if someone takes over meanwhile. `passing`
// tells which windows only pass through, unless it's the `expected` one.
async function foreground(
  active,
  check,
  delay = require("node:timers/promises").setTimeout,
  { expected, passing = () => false } = {},
) {
  const deadline = performance.now() + 400;
  for (;;) {
    const window = active();
    if (
      (window && (window === expected || !passing(window))) ||
      performance.now() >= deadline
    )
      return window;
    await delay(5);
    await check();
  }
}

// Notepad can repeat the last VK_PACKET character in a burst. Give the
// receiving window time to process each code point, including surrogate pairs.
// The caller must supply the window selected before any approval wait.
async function typeWindowsText(text, driver, check, delay, target) {
  for (const character of text) {
    await check();
    const { active, passing } = driver;
    const now =
      target &&
      (await foreground(active, check, delay, { expected: target, passing }));
    if (!target || now !== target)
      throw Object.assign(Error("Paused · The target changed. Ask again."), {
        changed: true,
      });
    await driver.type(character);
    await delay(15);
  }
}

// Windows fires on key down. Only keys held at the first sample may
// remain down, and each loses its exception as soon as it's released.
async function waitForRelease(
  held,
  allowed,
  {
    signal,
    interrupted,
    delay = require("node:timers/promises").setTimeout,
    now = () => performance.now(),
  },
) {
  let remaining = new Set(allowed);
  const deadline = now() + 600;
  for (;;) {
    signal.throwIfAborted();
    const down = [...windowsKeys(held)];
    if (
      now() >= deadline ||
      interrupted() ||
      [1, 2, 4, 5, 6].some((button) => held(button) < 0) ||
      down.some((key) => !remaining.has(key))
    )
      throw Error("Paused · You took control");
    if (!down.length) return;
    remaining = new Set(down);
    await delay(12);
  }
}

function waitForApprovalRelease(held, options) {
  // Ctrl+Shift+Enter including the left and right modifier variants.
  return waitForRelease(held, [13, 16, 17, 0xa0, 0xa1, 0xa2, 0xa3], options);
}

// People who type fast press Enter before the last letter is up. `keys` are the
// ones that were down when they sent the command. All of them have to lift.
function waitForEnterRelease(held, { keys = [13], ...options }) {
  return waitForRelease(held, keys, options);
}

// Screenshots and clicks depend on a display's bounds, scale and rotation.
// The work area alone changes whenever the Dock or taskbar does, for example
// when macOS adds a minimized window to the Dock, and that moves nothing on
// screen. Any other or unknown change still counts.
function displayMoved(changedMetrics) {
  return !(
    Array.isArray(changedMetrics) &&
    changedMetrics.length > 0 &&
    changedMetrics.every((metric) => metric === "workArea")
  );
}

module.exports = {
  displayMoved,
  filterIdleKeyState,
  pointerMode,
  movedDuringAction,
  watchMovement,
  watchSettling,
  alignWindowsPointer,
  windowsKeys,
  windowsKeyboard,
  windowsTyping,
  foreground,
  waitForWindow,
  typeWindowsText,
  waitForApprovalRelease,
  waitForEnterRelease,
};

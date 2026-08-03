// background.js — Service Worker
// Tracks window positions and broadcasts spatial data to content scripts

// Per-tab state. The background is the single owner: with all_frames:true a
// page can host many content scripts, and when each kept its own copy they
// drifted apart and the popup reported whichever frame happened to answer first.
const tabState = new Map(); // tabId → { enabled, monoFix, swap, panOverride, volume }

const DEFAULT_STATE = { enabled: false, monoFix: false, swap: false, panOverride: null, volume: 1 };

let screenWidth = 1920;
let screenHeight = 1080;
let trackingInterval = null;

function getState(tabId) {
  return tabState.get(tabId) ?? { ...DEFAULT_STATE };
}

function isDefault(s) {
  return !s.enabled && !s.monoFix && !s.swap && s.panOverride === null && s.volume === 1;
}

function setState(tabId, patch) {
  const next = { ...getState(tabId), ...patch };
  if (isDefault(next)) tabState.delete(tabId);
  else tabState.set(tabId, next);
  persist();
  return next;
}

// An MV3 service worker is terminated after ~30s idle, taking every in-memory
// Map with it — which silently reset each tab's settings mid-session. Mirror
// into session storage so a restarted worker comes back with state intact.
let persistTimer = null;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    chrome.storage.session.set({ tabState: [...tabState] }).catch(() => {});
  }, 200);
}

const restored = chrome.storage.session.get('tabState')
  .then(({ tabState: saved }) => {
    if (!saved) return;
    for (const [tabId, s] of saved) {
      if (!tabState.has(tabId)) tabState.set(tabId, s);
    }
    syncTracking();
  })
  .catch(() => {});

let displays = [];

// Get screen dimensions on startup
async function refreshScreenSize() {
  try {
    displays = await chrome.system.display.getInfo();
    if (displays.length > 0) {
      const primary = displays.find(d => d.isPrimary) || displays[0];
      screenWidth = primary.bounds.width;
      screenHeight = primary.bounds.height;
    }
  } catch (e) {
    // Fallback — will be updated from content script
  }
}

// Which screen is this window actually on? Snap used to be measured against the
// primary display for every window, so a window snapped on a second monitor
// failed the test entirely and its audio stayed centred — heard in both ears.
// workArea rather than bounds, because a snapped window fills the space left
// over by the taskbar, not the whole screen.
function screenForWindow(bounds) {
  const cx = bounds.left + bounds.width / 2;
  const cy = bounds.top + bounds.height / 2;
  for (const d of displays) {
    const a = d.workArea ?? d.bounds;
    if (cx >= a.left && cx < a.left + a.width && cy >= a.top && cy < a.top + a.height) {
      return a;
    }
  }
  const primary = displays.find(d => d.isPrimary) || displays[0];
  return primary?.workArea ?? { left: 0, top: 0, width: screenWidth, height: screenHeight };
}
refreshScreenSize();

// Listen for display changes
chrome.system.display.onDisplayChanged.addListener(refreshScreenSize);

// Detect if a window is snapped to a horizontal half of its screen.
// Returns -1.0 (left snap), +1.0 (right snap), or null (not snapped).
// Positions are measured relative to that screen's own origin, so this works
// on secondary monitors, which do not start at x = 0.
function detectSnap(bounds, screen) {
  const tol = screen.width * 0.06;
  const halfW = screen.width / 2;
  if (Math.abs(bounds.width - halfW) > tol) return null;
  const relLeft = bounds.left - screen.left;
  if (Math.abs(relLeft) <= tol) return -1.0;         // snapped left
  if (Math.abs(relLeft - halfW) <= tol) return 1.0;  // snapped right
  return null;
}

// Compute pan from window bounds.
// Returns -1.0 (snapped left), +1.0 (snapped right), or 0 (not snapped).
function computeSpatial(windowBounds) {
  return { pan: detectSnap(windowBounds, screenForWindow(windowBounds)) ?? 0 };
}

async function updateAllWindows() {
  try {
    const windows = await chrome.windows.getAll({ populate: true });

    for (const win of windows) {
      if (!win.tabs) continue;

      const bounds = {
        left: win.left ?? 0,
        top: win.top ?? 0,
        width: win.width ?? 1280,
        height: win.height ?? 720
      };

      const spatial = computeSpatial(bounds);

      for (const tab of win.tabs) {
        if (!tab.id || tab.id < 0) continue;

        chrome.tabs.sendMessage(tab.id, {
          type: 'SPATIAL_UPDATE',
          pan: spatial.pan,
          enabled: getState(tab.id).enabled
        }).catch(() => {});
      }
    }
  } catch (e) {
    console.error('[AudioEarSplitter] Error updating windows:', e);
  }
}

function startTracking() {
  if (trackingInterval) return;
  updateAllWindows();
  // Snap detection is driven by windows.onBoundsChanged, which fires on every
  // move and resize. This interval is only a safety net for the rare case that
  // event is missed. It used to run at 150ms, which meant chrome.windows.getAll
  // plus a full querySelectorAll in every frame roughly seven times a second —
  // real CPU cost on weak machines, and worse audio underruns as a result.
  trackingInterval = setInterval(updateAllWindows, 2000);
}

function stopTracking() {
  if (trackingInterval) {
    clearInterval(trackingInterval);
    trackingInterval = null;
  }
}

function syncTracking() {
  const anyEnabled = [...tabState.values()].some(s => s.enabled);
  if (anyEnabled) startTracking();
  else stopTracking();
}

// Listen for window move/resize events for immediate response
chrome.windows.onBoundsChanged.addListener(() => {
  if ([...tabState.values()].some(s => s.enabled)) updateAllWindows();
});

// State deliberately survives navigation. It used to be cleared on
// status === 'loading', which SPAs fire on soft navigation — so switching to
// the next video silently turned the extension off and the user had to
// re-enable it, which read as "it only works after a reload". Content scripts
// re-request state via FRAME_READY once they come back up.

// Clean up when tab closes
chrome.tabs.onRemoved.addListener((tabId) => {
  tabState.delete(tabId);
  tabHosts.delete(tabId);
  persist();
  syncTracking();
  // Never leave the offscreen document holding the audio device for a tab
  // that no longer exists.
  if (capturingTabId === tabId) stopCapture();
});

// ─── Capture mode ───────────────────────────────────────────────────────────
// For sites where the normal element hook comes back silent — media served
// cross-origin without CORS headers, which the browser will not let Web Audio
// read. tabCapture taps the tab's mixed output instead, where there is no
// resource to be denied.
//
// Strictly opt-in per host, and never automatic. A site the user has not
// explicitly switched over behaves exactly as it does today, so this cannot
// regress anything that currently works.

let captureHosts = new Set();
let capturingTabId = null;
const tabHosts = new Map(); // tabId → hostname, learned from FRAME_READY

const captureReady = chrome.storage.local.get('captureHosts')
  .then(({ captureHosts: saved }) => { if (Array.isArray(saved)) captureHosts = new Set(saved); })
  .catch(() => {});

function saveCaptureHosts() {
  chrome.storage.local.set({ captureHosts: [...captureHosts] }).catch(() => {});
}

let lastCaptureError = null;
let offscreenPending = null;

async function ensureOffscreen() {
  // Chrome allows exactly one offscreen document, and createDocument throws if
  // one already exists. Two overlapping calls used to produce the "already up"
  // error that made capture mode impossible to retry.
  if (offscreenPending) return offscreenPending;
  offscreenPending = (async () => {
    try {
      if (await chrome.offscreen.hasDocument?.()) return;
      await chrome.offscreen.createDocument({
        url: 'src/offscreen.html',
        reasons: ['USER_MEDIA'],
        justification: 'Holds the audio graph that processes captured tab audio.'
      });
    } finally {
      offscreenPending = null;
    }
  })();
  return offscreenPending;
}

async function startCapture(tabId) {
  lastCaptureError = null;
  try {
    await ensureOffscreen();
    // Rejects without a recent user gesture on the tab, which is why this is
    // only ever called from a popup click and never automatically on load.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    const pan = await panForTab(tabId);
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'CAPTURE_START',
      streamId,
      tabId,
      state: { ...getState(tabId), pan }
    });
    if (!res?.ok) throw new Error(res?.error ?? 'capture failed to start');
    capturingTabId = tabId;
    return true;
  } catch (e) {
    // Tear the document down on failure. Leaving it behind was what made every
    // retry fail with "a document already exists", and left the content script
    // stood down while nothing was actually processing the audio.
    lastCaptureError = String(e?.message ?? e);
    await stopCapture();
    throw e;
  }
}

async function stopCapture() {
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'CAPTURE_STOP' });
  } catch (e) {}
  try {
    if (await chrome.offscreen.hasDocument?.()) await chrome.offscreen.closeDocument();
  } catch (e) {}
  capturingTabId = null;
}

// Keep the capture engine's settings in step with the element engine's.
function pushCaptureState(tabId) {
  if (capturingTabId !== tabId) return;
  panForTab(tabId).then((pan) => {
    chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'CAPTURE_STATE',
      state: { ...getState(tabId), pan }
    }).catch(() => {});
  });
}

// Push authoritative state to every frame in a tab.
function broadcast(tabId) {
  const s = getState(tabId);
  chrome.tabs.sendMessage(tabId, {
    type: 'SET_TAB_STATE',
    monoFix: s.monoFix,
    swap: s.swap,
    panOverride: s.panOverride,
    volume: s.volume
  }).catch(() => {});
  // Whichever engine is running for this tab, keep it in step.
  pushCaptureState(tabId);
}

// Current snap pan for whichever window holds this tab.
async function panForTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    return computeSpatial({
      left: win.left ?? 0, top: win.top ?? 0,
      width: win.width ?? 1280, height: win.height ?? 720
    }).pan;
  } catch (e) {
    return 0;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // A content script coming back up after navigation — hand back this tab's
  // settings so it can restore itself instead of silently starting from off.
  if (msg.type === 'FRAME_READY') {
    const tabId = sender.tab?.id;
    if (!tabId) { sendResponse(null); return true; }
    if (msg.host && sender.frameId === 0) tabHosts.set(tabId, msg.host);
    Promise.all([restored, captureReady])
      .then(() => panForTab(tabId))
      .then((pan) => {
        const useCapture = !!msg.host && captureHosts.has(msg.host);
        // Tell the frame to stand down if this host runs in capture mode, so
        // it never takes the irreversible hook that would zero the tab audio
        // before capture can read it.
        sendResponse({ ...getState(tabId), pan, captureMode: useCapture });
        // Deliberately NOT auto-starting capture here. getMediaStreamId needs a
        // recent user gesture on the tab, and a page load is not one — it
        // failed silently, leaving the frame stood down with nothing processing
        // the audio, which reads as "the buttons do nothing". The popup starts
        // it from a real click instead.
      })
      .catch(() => sendResponse(null));
    return true; // async response
  }

  if (msg.type === 'GET_CAPTURE_INFO') {
    captureReady.then(() => {
      const host = tabHosts.get(msg.tabId) ?? null;
      sendResponse({
        host,
        isCaptureHost: !!host && captureHosts.has(host),
        capturing: capturingTabId === msg.tabId,
        error: lastCaptureError
      });
    }).catch(() => sendResponse(null));
    return true;
  }

  if (msg.type === 'SET_CAPTURE_HOST') {
    captureReady.then(async () => {
      const host = tabHosts.get(msg.tabId);
      if (!host) { sendResponse({ ok: false, error: 'unknown host' }); return; }
      if (msg.enabled) captureHosts.add(host);
      else captureHosts.delete(host);
      saveCaptureHosts();
      if (!msg.enabled && capturingTabId === msg.tabId) await stopCapture();
      sendResponse({ ok: true, host, enabled: msg.enabled });
    }).catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  }

  // Manual start — runs inside a popup click, which supplies the user gesture
  // getMediaStreamId can require.
  if (msg.type === 'START_CAPTURE_NOW') {
    startCapture(msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  }

  if (msg.type === 'CAPTURE_ENDED') {
    capturingTabId = null;
    return;
  }

  if (msg.type === 'GET_STATE') {
    restored
      .then(() => panForTab(msg.tabId))
      .then((pan) => sendResponse({ ...getState(msg.tabId), pan, screenWidth, screenHeight }))
      .catch(() => sendResponse({ ...DEFAULT_STATE, pan: 0, screenWidth, screenHeight }));
    return true;
  }

  if (msg.type === 'SET_ENABLED') {
    setState(msg.tabId, { enabled: msg.enabled });
    if (!msg.enabled) {
      // Reset audio immediately rather than waiting for the next poll
      chrome.tabs.sendMessage(msg.tabId, {
        type: 'SPATIAL_UPDATE', pan: 0, enabled: false
      }).catch(() => {});
    }
    syncTracking();
    updateAllWindows();
    sendResponse({ ok: true });
    return true;
  }

  // ── Per-tab audio controls. Toggle logic lives here, not in the frames. ──

  if (msg.type === 'MONO_FIX_TOGGLE') {
    const s = setState(msg.tabId, { monoFix: !getState(msg.tabId).monoFix });
    broadcast(msg.tabId);
    sendResponse(s);
    return true;
  }

  if (msg.type === 'SET_PAN_OVERRIDE') {
    const cur = getState(msg.tabId).panOverride;
    // Tapping the active button again clears the override
    const s = setState(msg.tabId, { panOverride: cur === msg.pan ? null : msg.pan });
    broadcast(msg.tabId);
    sendResponse(s);
    return true;
  }

  if (msg.type === 'SWAP_TOGGLE') {
    const s = setState(msg.tabId, { swap: !getState(msg.tabId).swap });
    broadcast(msg.tabId);
    sendResponse(s);
    return true;
  }

  if (msg.type === 'SET_VOLUME') {
    const s = setState(msg.tabId, { volume: msg.volume });
    broadcast(msg.tabId);
    sendResponse(s);
    return true;
  }

  if (msg.type === 'SCREEN_SIZE') {
    if (msg.width > 0) screenWidth = msg.width;
    if (msg.height > 0) screenHeight = msg.height;
    return;
  }

  if (msg.type === 'CLEAR_ALL_OVERRIDES') {
    const ids = [...tabState.keys()];
    tabState.clear();
    persist();
    syncTracking();
    for (const tabId of ids) {
      broadcast(tabId);
      chrome.tabs.sendMessage(tabId, {
        type: 'SPATIAL_UPDATE', pan: 0, enabled: false
      }).catch(() => {});
    }
    sendResponse({ ok: true });
    return true;
  }
});

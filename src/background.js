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
    chrome.storage.session.set({
      tabState: [...tabState],
      // Frames announce themselves once, when they load. Without persisting the
      // list, a worker restart means only the top frame is ever asked again —
      // and players that live in a child frame (SoundCloud runs its audio in a
      // hidden same-origin iframe) vanish from status entirely.
      tabFrames: [...tabFrames].map(([id, set]) => [id, [...set]])
    }).catch(() => {});
  }, 200);
}

const restored = chrome.storage.session.get(['tabState', 'tabFrames'])
  .then(({ tabState: saved, tabFrames: savedFrames }) => {
    if (saved) {
      for (const [tabId, s] of saved) {
        if (!tabState.has(tabId)) tabState.set(tabId, s);
      }
      syncTracking();
    }
    if (savedFrames) {
      for (const [tabId, ids] of savedFrames) {
        if (!tabFrames.has(tabId)) tabFrames.set(tabId, new Set(ids));
      }
    }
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

const tabHosts = new Map();  // tabId → hostname of the top frame
const tabFrames = new Map(); // tabId → Set<frameId>, learned from FRAME_READY

// Clean up when tab closes
chrome.tabs.onRemoved.addListener((tabId) => {
  tabState.delete(tabId);
  tabHosts.delete(tabId);
  tabFrames.delete(tabId);
  persist();
  syncTracking();
});

// Ask every frame individually and merge the answers.
//
// Broadcasting to a whole tab delivers only the FIRST reply, and which frame
// wins is a race — the video's frame one moment, an empty ad frame the next,
// which is why the status flickered between "1 source" and "no media". Having
// empty frames stay silent made it worse: their ports close immediately and the
// whole request resolves empty before the frame with the video ever answers,
// so almost everything reported "no media". Addressing frames explicitly
// removes the race instead of trying to win it.
async function collectTabStatus(tabId) {
  const frameIds = [...(tabFrames.get(tabId) ?? new Set([0]))];
  let replies = await Promise.all(frameIds.map((frameId) =>
    chrome.tabs.sendMessage(tabId, { type: 'GET_TAB_STATE' }, { frameId })
      .catch(() => null)
  ));

  let live = replies.filter(Boolean);

  // Last resort: broadcast to the whole tab. The frame list is learned when
  // each frame loads, so a service worker restart leaves it empty and only the
  // top frame gets asked — which misses players that live in a child frame.
  // SoundCloud does exactly this, running its audio in a hidden same-origin
  // iframe, so the page reported no media at all.
  if (!live.length) {
    const any = await chrome.tabs.sendMessage(tabId, { type: 'GET_TAB_STATE' })
      .catch(() => null);
    if (any) live = [any];
  }

  if (!live.length) return null;

  const keys = ['hooked', 'pending', 'hookThrew', 'skippedStream',
                'skippedDrm', 'silentBlocked', 'skippedCrossOrigin', 'observed'];
  const total = Object.fromEntries(keys.map(k => [k, 0]));
  for (const r of live) {
    for (const k of keys) total[k] += r.diag?.[k] ?? 0;
  }

  // Report from whichever frame is actually doing the work.
  const primary = live.find(r => r.diag?.hooked > 0)
    ?? live.find(r => r.diag?.observed > 0)
    ?? live[0];

  return { ...primary, diag: total };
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
    // Remember which frames exist so status can be gathered from all of them.
    if (!tabFrames.has(tabId)) tabFrames.set(tabId, new Set());
    const before = tabFrames.get(tabId).size;
    tabFrames.get(tabId).add(sender.frameId ?? 0);
    if (tabFrames.get(tabId).size !== before) persist();
    restored
      .then(() => panForTab(tabId))
      .then((pan) => sendResponse({ ...getState(tabId), pan }))
      .catch(() => sendResponse(null));
    return true; // async response
  }

  // Aggregated status for the popup, gathered across every frame.
  if (msg.type === 'GET_TAB_STATUS') {
    Promise.all([collectTabStatus(msg.tabId), panForTab(msg.tabId)])
      .then(([status, pan]) => sendResponse({ status, pan }))
      .catch(() => sendResponse({ status: null, pan: 0 }));
    return true;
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

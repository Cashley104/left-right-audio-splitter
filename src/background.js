// background.js — Service Worker
// Tracks window positions and broadcasts spatial data to content scripts

const tabEnabled = new Map(); // tabId → boolean (per-tab power state)
let screenWidth = 1920;
let screenHeight = 1080;
let trackingInterval = null;

// Get screen dimensions on startup
async function refreshScreenSize() {
  try {
    const displays = await chrome.system.display.getInfo();
    if (displays.length > 0) {
      const primary = displays.find(d => d.isPrimary) || displays[0];
      screenWidth = primary.bounds.width;
      screenHeight = primary.bounds.height;
    }
  } catch (e) {
    // Fallback — will be updated from content script
  }
}
refreshScreenSize();

// Listen for display changes
chrome.system.display.onDisplayChanged.addListener(refreshScreenSize);

// Detect if a window is snapped to a horizontal half of the screen.
// Returns -1.0 (left snap), +1.0 (right snap), or null (not snapped).
function detectSnap(bounds, sw) {
  const tol = sw * 0.05; // 5% tolerance (~96px on 1920)
  const halfW = sw / 2;
  if (Math.abs(bounds.width - halfW) > tol) return null;
  if (Math.abs(bounds.left) <= tol) return -1.0;        // snapped left
  if (Math.abs(bounds.left - halfW) <= tol) return 1.0; // snapped right
  return null;
}

// Compute pan from window bounds.
// Returns -1.0 (snapped left), +1.0 (snapped right), or 0 (not snapped).
function computeSpatial(windowBounds) {
  return { pan: detectSnap(windowBounds, screenWidth) ?? 0 };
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
          enabled: tabEnabled.get(tab.id) ?? false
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
  trackingInterval = setInterval(updateAllWindows, 150); // ~7fps position updates
}

function stopTracking() {
  if (trackingInterval) {
    clearInterval(trackingInterval);
    trackingInterval = null;
  }
}

function syncTracking() {
  const anyEnabled = [...tabEnabled.values()].some(Boolean);
  if (anyEnabled) startTracking();
  else stopTracking();
}

// Listen for window move/resize events for immediate response
chrome.windows.onBoundsChanged.addListener(() => {
  if ([...tabEnabled.values()].some(Boolean)) updateAllWindows();
});

// Clear tab state when it navigates (reload = starts off)
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    tabEnabled.delete(tabId);
    syncTracking();
  }
});

// Clean up when tab closes
chrome.tabs.onRemoved.addListener((tabId) => {
  tabEnabled.delete(tabId);
  syncTracking();
});

// Handle messages from popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_STATE') {
    sendResponse({
      enabled: tabEnabled.get(msg.tabId) ?? false,
      screenWidth,
      screenHeight
    });
    return true;
  }

  if (msg.type === 'SET_ENABLED') {
    if (msg.enabled) {
      tabEnabled.set(msg.tabId, true);
    } else {
      tabEnabled.delete(msg.tabId);
      // Immediately notify this tab so audio resets without waiting for interval
      chrome.tabs.sendMessage(msg.tabId, {
        type: 'SPATIAL_UPDATE',
        pan: 0,
        enabled: false
      }).catch(() => {});
    }
    syncTracking();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'SCREEN_SIZE') {
    if (msg.width > 0) screenWidth = msg.width;
    if (msg.height > 0) screenHeight = msg.height;
  }

  if (msg.type === 'CLEAR_ALL_OVERRIDES') {
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        if (!tab.id) continue;
        chrome.tabs.sendMessage(tab.id, { type: 'CLEAR_ALL_OVERRIDES' }).catch(() => {});
      }
    });
    sendResponse({ ok: true });
    return true;
  }
});

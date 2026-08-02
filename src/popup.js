// popup.js
(async () => {
  const powerBtn     = document.getElementById('powerBtn');
  const statusText   = document.getElementById('statusText');
  const fixAudioBtn  = document.getElementById('fixAudioBtn');
  const leftEarBtn   = document.getElementById('leftEarBtn');
  const rightEarBtn  = document.getElementById('rightEarBtn');
  const clearAllBtn  = document.getElementById('clearAllBtn');

  let enabled = false;

  // ── Helpers ────────────────────────────────────────────────────────────────

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] ?? null;
  }

  async function sendToTab(msg) {
    const tab = await getActiveTab();
    if (!tab?.id) return null;
    return chrome.tabs.sendMessage(tab.id, msg).catch(() => null);
  }

  // ── Boot: load per-tab power state + current tab state ────────────────────

  try {
    const tab = await getActiveTab();
    const state = await chrome.runtime.sendMessage({ type: 'GET_STATE', tabId: tab?.id });
    enabled = state.enabled;
    updatePowerUI();
  } catch (e) {}

  try {
    const tabState = await sendToTab({ type: 'GET_TAB_STATE' });
    if (tabState) applyTabState(tabState);
  } catch (e) {}

  // ── Power button ───────────────────────────────────────────────────────────

  powerBtn.addEventListener('click', async () => {
    enabled = !enabled;
    try {
      const tab = await getActiveTab();
      await chrome.runtime.sendMessage({ type: 'SET_ENABLED', enabled, tabId: tab?.id });
    } catch (e) {}
    updatePowerUI();
  });

  function updatePowerUI() {
    powerBtn.classList.toggle('active', enabled);
    statusText.textContent = enabled ? 'ACTIVE' : 'INACTIVE';
    statusText.classList.toggle('on',  enabled);
    statusText.classList.toggle('off', !enabled);
  }

  // ── Fix Audio button ───────────────────────────────────────────────────────
  // Downmixes both stereo channels to mono → routes to both ears.
  // Fixes videos/streams where audio was encoded only on one channel.

  fixAudioBtn.addEventListener('click', async () => {
    const resp = await sendToTab({ type: 'MONO_FIX_TOGGLE' });
    if (resp) fixAudioBtn.classList.toggle('active', resp.monoFix);
  });

  // ── Ear lock buttons ───────────────────────────────────────────────────────
  // Forces the current tab to a fixed pan value, ignoring window position.
  // Clicking the active button again clears the override.

  leftEarBtn.addEventListener('click', async () => {
    const resp = await sendToTab({ type: 'SET_PAN_OVERRIDE', pan: -1 });
    if (resp) applyTabState(resp);
  });

  rightEarBtn.addEventListener('click', async () => {
    const resp = await sendToTab({ type: 'SET_PAN_OVERRIDE', pan: 1 });
    if (resp) applyTabState(resp);
  });

  // ── Clear All button ───────────────────────────────────────────────────────
  // Sends CLEAR_ALL_OVERRIDES to the background, which broadcasts to every tab.

  clearAllBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_ALL_OVERRIDES' });
    fixAudioBtn.classList.remove('active');
    leftEarBtn.classList.remove('active');
    rightEarBtn.classList.remove('active');
  });

  // ── UI sync ────────────────────────────────────────────────────────────────

  function applyTabState({ monoFix, panOverride }) {
    if (monoFix !== undefined) fixAudioBtn.classList.toggle('active', monoFix);
    leftEarBtn.classList.toggle('active',  panOverride === -1);
    rightEarBtn.classList.toggle('active', panOverride ===  1);
  }

})();

// popup.js
(async () => {
  const powerBtn     = document.getElementById('powerBtn');
  const statusText   = document.getElementById('statusText');
  const fixAudioBtn  = document.getElementById('fixAudioBtn');
  const leftEarBtn   = document.getElementById('leftEarBtn');
  const rightEarBtn  = document.getElementById('rightEarBtn');
  const swapBtn      = document.getElementById('swapBtn');
  const clearAllBtn  = document.getElementById('clearAllBtn');
  const volSlider    = document.getElementById('volSlider');
  const volValue     = document.getElementById('volValue');
  const routeStatus  = document.getElementById('routeStatus');
  const recoverBtn   = document.getElementById('recoverBtn');
  const bleedHint    = document.getElementById('bleedHint');

  let enabled = false;
  let activeTabId = null;
  let snapPan = 0; // -1 left, +1 right, 0 = this window is not snapped
  let currentPanOverride = null;

  // ── Helpers ────────────────────────────────────────────────────────────────

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] ?? null;
  }

  // Controls go through the background, which owns per-tab state. Sending them
  // straight to the content script broke on pages with iframes: every frame
  // toggled its own copy and the reply came from whichever answered first.
  async function sendToBg(msg) {
    if (!activeTabId) return null;
    return chrome.runtime.sendMessage({ ...msg, tabId: activeTabId }).catch(() => null);
  }

  // ── Boot: load per-tab state ──────────────────────────────────────────────

  const tab = await getActiveTab();
  activeTabId = tab?.id ?? null;

  try {
    const state = await chrome.runtime.sendMessage({ type: 'GET_STATE', tabId: activeTabId });
    if (state) {
      enabled = state.enabled;
      snapPan = state.pan ?? 0;
      applyTabState(state);
      updatePowerUI();
    }
  } catch (e) {}

  refreshRouteStatus();
  // Keep polling while the popup is open. Detecting blocked audio takes a
  // second or two of listening, so a single check on open almost always ran
  // before the answer existed — which is why warnings seemed not to appear.
  setInterval(refreshRouteStatus, 400);

  // ── Power button ───────────────────────────────────────────────────────────

  powerBtn.addEventListener('click', async () => {
    enabled = !enabled;
    await sendToBg({ type: 'SET_ENABLED', enabled });
    updatePowerUI();
    refreshRouteStatus();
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
    const resp = await sendToBg({ type: 'MONO_FIX_TOGGLE' });
    if (resp) applyTabState(resp);
    refreshRouteStatus();
  });

  // ── Ear lock buttons ───────────────────────────────────────────────────────
  // Forces the current tab to a fixed pan value, ignoring window position.
  // Clicking the active button again clears the override.

  leftEarBtn.addEventListener('click', async () => {
    const resp = await sendToBg({ type: 'SET_PAN_OVERRIDE', pan: -1 });
    if (resp) applyTabState(resp);
    refreshRouteStatus();
  });

  rightEarBtn.addEventListener('click', async () => {
    const resp = await sendToBg({ type: 'SET_PAN_OVERRIDE', pan: 1 });
    if (resp) applyTabState(resp);
    refreshRouteStatus();
  });

  // ── Channel swap ───────────────────────────────────────────────────────────
  // Crosses L and R. Fixes content mastered with the channels reversed, and
  // headphones worn the other way round.

  swapBtn.addEventListener('click', async () => {
    const resp = await sendToBg({ type: 'SWAP_TOGGLE' });
    if (resp) applyTabState(resp);
    refreshRouteStatus();
  });

  // ── Volume ─────────────────────────────────────────────────────────────────
  // Trims the output stage of the graph, so it stacks on top of the page's own
  // volume control and can boost past 100%.

  volSlider.addEventListener('input', () => {
    volValue.textContent = `${volSlider.value}%`;
  });

  volSlider.addEventListener('change', async () => {
    const resp = await sendToBg({ type: 'SET_VOLUME', volume: Number(volSlider.value) / 100 });
    if (resp) applyTabState(resp);
    refreshRouteStatus();
  });

  // ── Clear All button ───────────────────────────────────────────────────────
  // Sends CLEAR_ALL_OVERRIDES to the background, which broadcasts to every tab.

  clearAllBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_ALL_OVERRIDES' });
    enabled = false;
    applyTabState({ monoFix: false, panOverride: null, swap: false, volume: 1 });
    updatePowerUI();
    refreshRouteStatus();
  });

  // ── UI sync ────────────────────────────────────────────────────────────────

  // Only surfaced while audio is genuinely being sent to one side, which is the
  // only moment anyone would notice leakage in the other ear.
  function updateBleedHint() {
    const split = currentPanOverride !== null || (enabled && snapPan !== 0);
    bleedHint.hidden = !split;
  }

  function applyTabState({ monoFix, panOverride, swap, volume }) {
    currentPanOverride = panOverride ?? null;
    if (monoFix !== undefined) fixAudioBtn.classList.toggle('active', monoFix);
    if (swap !== undefined)    swapBtn.classList.toggle('active', swap);
    leftEarBtn.classList.toggle('active',  panOverride === -1);
    rightEarBtn.classList.toggle('active', panOverride ===  1);
    if (volume !== undefined) {
      volSlider.value = Math.round(volume * 100);
      volValue.textContent = `${volSlider.value}%`;
    }
  }

  // Reports what the audio engine is actually doing. The old popup showed
  // ACTIVE purely from the toggle, so on a site where the hook silently failed
  // it claimed to be working while the user heard nothing.
  async function refreshRouteStatus() {
    // One call to the background, which polls every frame and merges the
    // results. Also returns live snap state, since the window can be moved
    // while the popup is open.
    const res = await chrome.runtime
      .sendMessage({ type: 'GET_TAB_STATUS', tabId: activeTabId })
      .catch(() => null);
    const status = res?.status ?? null;
    snapPan = res?.pan ?? 0;
    updateBleedHint();

    if (!status) {
      setRoute('no media on this page', 'idle');
      return;
    }
    if (status.diag?.skippedDrm > 0) {
      setRoute('protected content — cannot be split', 'bad');
      return;
    }
    // Hooked successfully but the browser is feeding us zeroes — cross-origin
    // media the site is not allowed to share. The hook cannot be undone, so a
    // reload is the only way to get the audio back.
    // Caught before hooking — audio is untouched and still playing normally,
    // so there is nothing to recover from and no reload needed.
    if (status.diag?.skippedCrossOrigin > 0 && !(status.diag?.hooked > 0)) {
      setRoute('site blocks splitting — audio left alone', 'warn');
      return;
    }
    // Caught after hooking, which means the audio is already dead. A reload is
    // the only way back.
    if (status.diag?.silentBlocked > 0) {
      setRoute('audio blocked by this site', 'bad');
      recoverBtn.hidden = false;
      return;
    }
    if (status.contextState === 'suspended') {
      setRoute('click the page to start audio', 'warn');
      return;
    }
    if (status.diag?.pending > 0) {
      setRoute(`${status.diag.pending} waiting — click the page`, 'warn');
      return;
    }
    if (status.diag?.hookThrew > 0 && !status.diag?.hooked) {
      setRoute('blocked on this site', 'bad');
      return;
    }
    if (status.diag?.skippedStream > 0 && !status.diag?.hooked) {
      setRoute('live call audio — not supported', 'bad');
      return;
    }
    if (status.diag?.observed > 0 && !status.diag?.hooked && status.contextState === 'running') {
      // Media is present and the context is fine, but nothing took hold. The
      // usual cause is cross-origin media the browser will not let us process.
      setRoute('site blocks audio processing', 'bad');
      return;
    }
    if (status.diag?.hooked > 0) {
      const n = status.diag.hooked;
      const src = `routing ${n} source${n > 1 ? 's' : ''}`;
      // When auto-split is on, say whether this window actually counts as
      // snapped. "Not snapped" is the difference between the feature being
      // broken and the window simply not being where it needs to be.
      if (enabled && status.panOverride === null) {
        setRoute(
          snapPan === -1 ? `${src} — snapped left`
          : snapPan === 1 ? `${src} — snapped right`
          : `${src} — window not snapped`,
          snapPan === 0 ? 'warn' : 'good'
        );
        return;
      }
      setRoute(src, 'good');
      return;
    }
    setRoute(status.diag?.observed > 0 ? 'media found — press play' : 'no media on this page', 'idle');
  }

  // Only touch the DOM when something actually changed. Rewriting the same text
  // on every poll made the status line visibly flicker.
  function setRoute(text, kind) {
    if (routeStatus.textContent === text) return;
    routeStatus.textContent = text;
    routeStatus.className = `route-status ${kind}`;
  }

  // Reload is genuine recovery, not a shrug: createMediaElementSource cannot be
  // undone, so a fresh page is the only way to get untouched audio back.
  recoverBtn.addEventListener('click', async () => {
    if (!activeTabId) return;
    await chrome.runtime.sendMessage({ type: 'CLEAR_ALL_OVERRIDES' }).catch(() => {});
    chrome.tabs.reload(activeTabId);
    window.close();
  });

  // Flicker guard — rewriting identical text on every poll made the status
  // line visibly shimmer.
  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

})();

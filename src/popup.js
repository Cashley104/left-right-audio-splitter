// popup.js

// Where "Report a broken site" goes. Set to the repo's issue tracker.
const FEEDBACK_URL = 'https://github.com/REPLACE_ME/left-right-audio-splitter/issues/new';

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
  const captureBtn   = document.getElementById('captureBtn');
  const captureNote  = document.getElementById('captureNote');
  const feedbackLink = document.getElementById('feedbackLink');

  let enabled = false;
  let activeTabId = null;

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

  // Status is read from the frames, because only they know whether the hook
  // actually took hold.
  async function queryFrames(msg) {
    if (!activeTabId) return null;
    return chrome.tabs.sendMessage(activeTabId, msg).catch(() => null);
  }

  // ── Boot: load per-tab state ──────────────────────────────────────────────

  const tab = await getActiveTab();
  activeTabId = tab?.id ?? null;

  try {
    const state = await chrome.runtime.sendMessage({ type: 'GET_STATE', tabId: activeTabId });
    if (state) {
      enabled = state.enabled;
      applyTabState(state);
      updatePowerUI();
    }
  } catch (e) {}

  refreshRouteStatus();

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

  // ── Feedback ───────────────────────────────────────────────────────────────
  // The only channel for finding out which sites break. Every failure path in
  // the content script used to be a silent catch, so broken sites were
  // invisible. Prefills the hostname and what the engine actually reported.

  feedbackLink.addEventListener('click', async (e) => {
    e.preventDefault();
    const status = await queryFrames({ type: 'GET_TAB_STATE' });
    // Hostname comes from the frame itself rather than tab.url, so this keeps
    // working regardless of what host permissions are granted.
    const host = status?.host ?? '(unknown)';
    const body = [
      'What went wrong:',
      '',
      '',
      '--- diagnostics (please keep) ---',
      `site: ${host}`,
      `version: ${chrome.runtime.getManifest().version}`,
      `audio context: ${status?.contextState ?? 'n/a'}`,
      `routed: ${status?.diag?.hooked ?? 0}`,
      `waiting on gesture: ${status?.diag?.pending ?? 0}`,
      `hook errors: ${status?.diag?.hookThrew ?? 0}`,
      `live streams skipped: ${status?.diag?.skippedStream ?? 0}`,
      `drm skipped: ${status?.diag?.skippedDrm ?? 0}`,
      `silent/blocked: ${status?.diag?.silentBlocked ?? 0}`
    ].join('\n');
    chrome.tabs.create({
      url: `${FEEDBACK_URL}?title=${encodeURIComponent(`[site] ${host}`)}&body=${encodeURIComponent(body)}`
    });
  });

  // ── UI sync ────────────────────────────────────────────────────────────────

  function applyTabState({ monoFix, panOverride, swap, volume }) {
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
    const status = await queryFrames({ type: 'GET_TAB_STATE' });
    refreshCaptureUI(status);

    if (!status) {
      setRoute('no media on this page', 'idle');
      return;
    }
    if (status.captureMode) {
      setRoute('capture mode', 'good');
      return;
    }
    if (status.diag?.skippedDrm > 0) {
      setRoute('protected content — cannot be split', 'bad');
      return;
    }
    // Hooked successfully but the browser is feeding us zeroes — cross-origin
    // media the site is not allowed to share. The hook cannot be undone, so a
    // reload is the only way to get the audio back.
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
      setRoute(`routing ${status.diag.hooked} source${status.diag.hooked > 1 ? 's' : ''}`, 'good');
      return;
    }
    setRoute(status.diag?.observed > 0 ? 'media found — press play' : 'no media on this page', 'idle');
  }

  function setRoute(text, kind) {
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

  // ── Capture mode ───────────────────────────────────────────────────────────
  // Fallback engine for sites the browser will not let us read normally. Opt-in
  // per site and never automatic, so sites that work today are untouched.

  async function refreshCaptureUI(status) {
    const info = await chrome.runtime
      .sendMessage({ type: 'GET_CAPTURE_INFO', tabId: activeTabId })
      .catch(() => null);
    if (!info?.host) { captureBtn.hidden = true; captureNote.hidden = true; return; }

    if (info.isCaptureHost) {
      captureBtn.hidden = false;
      captureNote.hidden = false;
      if (info.capturing) {
        captureBtn.textContent = '⚡  Capture Mode On — Turn Off';
        captureNote.textContent = `Processing ${info.host} by capturing tab audio.`;
      } else {
        captureBtn.textContent = '⚡  Start Capture';
        captureNote.textContent = 'Capture mode is on for this site but not running. Click to start.';
      }
      return;
    }

    // Only offer it where the normal engine actually failed.
    const blocked = status?.diag?.silentBlocked > 0 || status?.diag?.hookThrew > 0;
    captureBtn.hidden = !blocked;
    captureNote.hidden = !blocked;
    if (blocked) {
      captureBtn.textContent = '⚡  Try Capture Mode';
      captureNote.textContent = 'Processes this tab\'s audio output instead. Needs one permission and a page reload.';
    }
  }

  captureBtn.addEventListener('click', async () => {
    if (!activeTabId) return;
    const info = await chrome.runtime
      .sendMessage({ type: 'GET_CAPTURE_INFO', tabId: activeTabId })
      .catch(() => null);
    if (!info?.host) return;

    // Already on: either start the engine, or switch the site back to normal.
    if (info.isCaptureHost) {
      if (info.capturing) {
        await chrome.runtime.sendMessage({
          type: 'SET_CAPTURE_HOST', tabId: activeTabId, enabled: false
        }).catch(() => {});
        chrome.tabs.reload(activeTabId);
        window.close();
      } else {
        const res = await chrome.runtime
          .sendMessage({ type: 'START_CAPTURE_NOW', tabId: activeTabId })
          .catch(() => null);
        if (!res?.ok) captureNote.textContent = `Could not start: ${res?.error ?? 'unknown error'}`;
        else refreshCaptureUI(null);
      }
      return;
    }

    // tabCapture is an optional permission so it stays off the install prompt.
    // Chrome asks for it here, the first time it is actually needed.
    const granted = await chrome.permissions
      .request({ permissions: ['tabCapture'] })
      .catch(() => false);
    if (!granted) {
      captureNote.textContent = 'Permission declined — capture mode needs it to read this tab\'s audio.';
      return;
    }

    await chrome.runtime.sendMessage({
      type: 'SET_CAPTURE_HOST', tabId: activeTabId, enabled: true
    }).catch(() => {});
    // Reload is required: the dead hook on the current page would otherwise
    // still be zeroing the audio that capture is trying to read.
    chrome.tabs.reload(activeTabId);
    window.close();
  });

})();

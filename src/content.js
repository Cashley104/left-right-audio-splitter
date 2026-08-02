// content.js — injected into every page
// Intercepts Web Audio and HTMLMediaElement audio, applies 3D spatial positioning

(function() {
  'use strict';

  // Avoid double-injection
  if (window.__audioEarSplitterInjected) return;
  window.__audioEarSplitterInjected = true;

  // Report screen size to background
  chrome.runtime.sendMessage({
    type: 'SCREEN_SIZE',
    width: window.screen.width,
    height: window.screen.height
  }).catch(() => {});

  // ─── State ───────────────────────────────────────────────────────────────
  let currentPan = 0;
  let enabled = false;
  let hooked = false; // stays false until user explicitly activates a function

  // Master AudioContext for this page
  let sharedCtx = null;

  // Track all active media elements and their audio graph nodes
  const mediaNodes = new WeakMap(); // HTMLMediaElement → { source, panner, gain[, splitter, monoGain, merger] }
  const observedElements = new Set();

  // ─── Override State ───────────────────────────────────────────────────────
  let monoFixActive = false; // downmix both channels → both ears (fixes one-ear audio)
  let panOverride = null;    // manual lock: null = use spatial, -1/1 = forced ear

  // ─── Audio Context ────────────────────────────────────────────────────────
  function getContext() {
    if (!sharedCtx || sharedCtx.state === 'closed') {
      sharedCtx = new AudioContext();
    }
    if (sharedCtx.state === 'suspended') {
      sharedCtx.resume().catch(() => {});
    }
    return sharedCtx;
  }

  // ─── Panner Node Setup ───────────────────────────────────────────────────
  function createPannerForElement(el) {
    if (mediaNodes.has(el)) return;

    try {
      const ctx = getContext();

      // Use stereo panner for L/R (simpler, more compatible)
      const stereoPanner = ctx.createStereoPanner();

      // Use a gain node as the output stage (allows mute on disable)
      const gainNode = ctx.createGain();
      gainNode.gain.value = 1;

      // Create media element source
      const source = ctx.createMediaElementSource(el);

      // Route: source → stereoPanner → gain → destination
      source.connect(stereoPanner);
      stereoPanner.connect(gainNode);
      gainNode.connect(ctx.destination);

      mediaNodes.set(el, { source, panner: stereoPanner, gain: gainNode });

      // Build the right graph for current mode (may insert mono fix nodes)
      rebuildGraph(el);

    } catch (err) {
      // Already connected or cross-origin — skip
    }
  }

  // ─── Rebuild Audio Graph ──────────────────────────────────────────────────
  // Reconnects nodes for current monoFixActive state. Reuses existing source,
  // panner, and gain — only the middle of the chain changes.
  function rebuildGraph(el) {
    const nodes = mediaNodes.get(el);
    if (!nodes) return; // not yet hooked — createPannerForElement will call us later

    const { source, panner, gain } = nodes;
    const ctx = sharedCtx;
    if (!ctx) return;

    // Tear down all current connections
    try { source.disconnect(); } catch (e) {}
    if (nodes.splitter) {
      try { nodes.splitter.disconnect(); } catch (e) {}
      try { nodes.monoGain.disconnect(); } catch (e) {}
      try { nodes.merger.disconnect(); } catch (e) {}
    }
    try { panner.disconnect(); } catch (e) {}
    try { gain.disconnect(); } catch (e) {}

    if (monoFixActive) {
      // Downmix: sum L+R at ×0.5 each → single mono signal → both output channels
      // source → splitter → monoGain(0.5) → merger → panner → gain → destination
      const splitter = ctx.createChannelSplitter(2);
      const monoGain = ctx.createGain();
      monoGain.gain.value = 0.5; // prevents clipping when L and R are both loud
      const merger = ctx.createChannelMerger(2);

      source.connect(splitter);
      splitter.connect(monoGain, 0); // L → mono mix
      splitter.connect(monoGain, 1); // R → mono mix
      monoGain.connect(merger, 0, 0); // mono → L output
      monoGain.connect(merger, 0, 1); // mono → R output
      merger.connect(panner);
      panner.connect(gain);
      gain.connect(ctx.destination);

      mediaNodes.set(el, { source, panner, gain, splitter, monoGain, merger });
    } else {
      // Normal path
      source.connect(panner);
      panner.connect(gain);
      gain.connect(ctx.destination);

      mediaNodes.set(el, { source, panner, gain });
    }

    applySpatial(el);
  }

  // ─── Apply Spatial Values ─────────────────────────────────────────────────
  function applySpatial(el) {
    const nodes = mediaNodes.get(el);
    if (!nodes) return;

    const { panner, gain } = nodes;
    const ctx = sharedCtx;
    if (!ctx) return;

    const now = ctx.currentTime;
    const smoothing = 0.08;

    if (panOverride !== null) {
      // Manual ear lock — ignore spatial engine entirely
      panner.pan.setTargetAtTime(panOverride, now, smoothing);
      gain.gain.setTargetAtTime(1, now, smoothing);
    } else if (enabled) {
      panner.pan.setTargetAtTime(currentPan, now, smoothing);
      gain.gain.setTargetAtTime(1, now, smoothing);
    } else {
      panner.pan.setTargetAtTime(0, now, smoothing);
      gain.gain.setTargetAtTime(1, now, smoothing);
    }
  }

  function applyToAll() {
    for (const el of observedElements) {
      applySpatial(el);
    }
  }

  // Called the first time the user activates any function.
  // Sets the hooked flag and immediately hooks any elements already playing.
  function activateHooked() {
    if (hooked) return;
    hooked = true;
    for (const el of observedElements) {
      if (!el.paused && !el.ended) createPannerForElement(el);
    }
    scanPage();
  }

  // ─── Observe Media Elements ───────────────────────────────────────────────
  function hookElement(el) {
    if (observedElements.has(el)) return;
    if (!(el instanceof HTMLMediaElement)) return;

    observedElements.add(el);

    // Create the audio graph inside the `play` event handler.
    // `play` fires on user gesture BEFORE audio actually flows (that's `playing`),
    // so createMediaElementSource() runs pre-stream — no mid-stream interruption.
    // Creating AudioContext here also satisfies Chrome's autoplay policy since
    // we're inside a user gesture context.
    const tryCreate = () => {
      if (!hooked) return;
      if (sharedCtx?.state === 'suspended') sharedCtx.resume().catch(() => {});
      createPannerForElement(el);
    };

    el.addEventListener('play', tryCreate, { once: false });
    el.addEventListener('playing', tryCreate, { once: false });

    // If already playing (e.g. content script loaded mid-stream), hook immediately
    if (!el.paused && !el.ended) tryCreate();
  }

  // Scan for existing elements
  function scanPage() {
    document.querySelectorAll('video, audio').forEach(hookElement);
  }

  // MutationObserver to catch dynamically added elements
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node instanceof HTMLMediaElement) hookElement(node);
        node.querySelectorAll?.('video, audio').forEach(hookElement);
      }
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  // Initial scan (runs after DOM is ready)
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scanPage);
  } else {
    scanPage();
  }

  // ─── Message Handler ──────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'SPATIAL_UPDATE') {
      enabled = msg.enabled;
      currentPan = msg.pan ?? 0;
      if (msg.enabled) activateHooked();
      scanPage();
      if (panOverride === null) applyToAll(); // skip if manually overridden
      return;
    }

    if (msg.type === 'MONO_FIX_TOGGLE') {
      activateHooked();
      monoFixActive = !monoFixActive;
      for (const el of observedElements) rebuildGraph(el);
      sendResponse({ monoFix: monoFixActive });
      return true;
    }

    if (msg.type === 'SET_PAN_OVERRIDE') {
      activateHooked();
      // Tapping the active button again clears the override
      panOverride = (panOverride === msg.pan) ? null : msg.pan;
      applyToAll();
      sendResponse({ panOverride });
      return true;
    }

    if (msg.type === 'GET_TAB_STATE') {
      sendResponse({ monoFix: monoFixActive, panOverride });
      return true;
    }

    if (msg.type === 'CLEAR_ALL_OVERRIDES') {
      const wasMonoFix = monoFixActive;
      monoFixActive = false;
      panOverride = null;
      if (wasMonoFix) {
        for (const el of observedElements) rebuildGraph(el);
      } else {
        applyToAll();
      }
      return;
    }
  });

  // Note: deep Web Audio API patching (AudioContext interception) is not done here
  // because it requires inline script injection, which violates CSP on most pages.
  // HTMLMediaElement-based audio (video/audio tags) is handled above via
  // createMediaElementSource, which covers the vast majority of streaming use cases.

})();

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

  // Ask the background for this tab's current state. A full page load destroys
  // the content script but not the user's per-tab settings, so without this the
  // extension came back up switched off and the user had to re-enable it after
  // every navigation.
  chrome.runtime.sendMessage({ type: 'FRAME_READY', host: location.hostname })
    .then((state) => { if (state) applyTabState(state); })
    .catch(() => {});

  function applyTabState(s) {
    // Capture mode owns this host. Stand down completely — taking the
    // irreversible element hook here would zero the tab's audio output before
    // the capture engine could read it, which is the very failure this route
    // exists to get around.
    if (s.captureMode) {
      captureMode = true;
      return;
    }
    monoFixActive = !!s.monoFix;
    swapActive    = !!s.swap;
    panOverride   = s.panOverride ?? null;
    userVolume    = s.volume ?? 1;
    enabled       = !!s.enabled;
    currentPan    = s.pan ?? 0;
    if (monoFixActive || swapActive || panOverride !== null || enabled) {
      activateHooked();
      for (const el of observedElements) rebuildGraph(el);
    }
  }

  // ─── State ───────────────────────────────────────────────────────────────
  let currentPan = 0;
  let enabled = false;
  let hooked = false; // stays false until user explicitly activates a function
  let captureMode = false; // this host is handled by the capture engine instead

  // Master AudioContext for this page
  let sharedCtx = null;

  // Track all active media elements and their audio graph nodes
  const mediaNodes = new WeakMap(); // HTMLMediaElement → { source, panner, gain[, upmix, splitter, monoGain, merger] }
  const observedElements = new Set();

  // Elements that want to be hooked but can't be yet, because the AudioContext
  // is still suspended. createMediaElementSource() is irreversible — calling it
  // against a suspended context permanently routes the element into a graph
  // that isn't rendering, i.e. total silence with no way back but a reload.
  // These are drained by flushPending() the moment the context reaches 'running'.
  const pendingElements = new Set();

  // ─── Override State ───────────────────────────────────────────────────────
  let monoFixActive = false; // downmix both channels → both ears (fixes one-ear audio)
  let panOverride = null;    // manual lock: null = use spatial, -1/1 = forced ear
  let swapActive = false;    // swap left and right channels
  let userVolume = 1;        // 0..2 output trim from the popup slider

  // ─── Diagnostics ──────────────────────────────────────────────────────────
  // Every failure path used to be a silent catch, which made it impossible to
  // find out which sites break. These counters are local-only and are read by
  // the popup to show real status.
  const diag = {
    hooked: 0, pending: 0, hookThrew: 0,
    skippedStream: 0, skippedDrm: 0, silentBlocked: 0, skippedCrossOrigin: 0
  };

  // ─── Audio Context ────────────────────────────────────────────────────────
  function getContext() {
    if (!sharedCtx || sharedCtx.state === 'closed') {
      sharedCtx = new AudioContext();
      // Drain the pending queue as soon as the context is allowed to run.
      // Synchronous — no async gap, so no user gesture is lost.
      sharedCtx.addEventListener('statechange', flushPending);
    }
    if (sharedCtx.state === 'suspended') {
      sharedCtx.resume().catch(() => {});
    }
    return sharedCtx;
  }

  // A real page gesture is the only thing that reliably lifts Chrome's autoplay
  // block. The popup is a separate document, so clicking it grants the page no
  // activation at all — that is why hooking used to work only after a reload.
  function nudgeContext() {
    if (sharedCtx && sharedCtx.state === 'suspended') {
      sharedCtx.resume().catch(() => {});
    }
    flushPending();
  }

  for (const evt of ['pointerdown', 'keydown', 'touchstart']) {
    document.addEventListener(evt, nudgeContext, { capture: true, passive: true });
  }

  // Hook everything that was waiting on a runnable context.
  function flushPending() {
    if (!sharedCtx || sharedCtx.state !== 'running') return;
    for (const el of [...pendingElements]) {
      pendingElements.delete(el);
      createPannerForElement(el);
    }
    diag.pending = pendingElements.size;
  }

  // ─── DRM platforms ────────────────────────────────────────────────────────
  // Chrome will not expose Widevine-decrypted audio to Web Audio. On these
  // sites createMediaElementSource() throws nothing, reports nothing, and
  // simply outputs silence forever — and it cannot be undone without a reload.
  // This is a fixed list of platforms where the feature can never work, not a
  // heuristic and not a CORS detector: nothing here inspects playback or
  // disables itself based on what it observes.
  const DRM_HOSTS = [
    'netflix.com', 'open.spotify.com', 'disneyplus.com', 'primevideo.com',
    'hulu.com', 'max.com', 'hbomax.com', 'peacocktv.com', 'tv.apple.com',
    'music.apple.com', 'tidal.com', 'paramountplus.com'
  ];

  const isDrmHost = DRM_HOSTS.some(
    (h) => location.hostname === h || location.hostname.endsWith('.' + h)
  );

  // ─── Cross-origin pre-check ───────────────────────────────────────────────
  // Decides BEFORE the irreversible hook whether Web Audio would only ever see
  // zeroes, so blocked sites keep playing normally instead of being silenced
  // until the user reloads.
  //
  // This is not a guess. When a media element loads a cross-origin URL without
  // a crossOrigin attribute, the browser issues a no-cors request and the
  // response is opaque — Web Audio is never permitted to read it, whatever
  // headers the server sent. Checking the origin is checking the actual rule.
  //
  // It cannot catch everything: a same-origin URL that redirects to a CDN only
  // reveals itself after the request, and those still land in watchForSilence
  // below. But it catches the common case, which is the one that was killing
  // audio outright.
  function willBeTainted(el) {
    const src = el.currentSrc || el.src;
    if (!src) return false;
    // blob: (MSE) and data: are same-origin by construction — YouTube, Twitch
    // and most streaming players live here and are perfectly readable.
    if (/^(blob:|data:|mediastream:)/.test(src)) return false;
    try {
      const url = new URL(src, location.href);
      if (url.origin === location.origin) return false;
      return !el.crossOrigin;
    } catch (e) {
      return false; // unparseable — let the normal path deal with it
    }
  }

  // ─── Panner Node Setup ───────────────────────────────────────────────────
  function createPannerForElement(el) {
    if (mediaNodes.has(el)) return;
    if (captureMode) return; // capture engine owns this host

    // Refuse to burn the irreversible hook where it can only produce silence.
    if (isDrmHost) {
      diag.skippedDrm++;
      return;
    }

    // Same refusal, decided from the media URL before anything is committed.
    if (willBeTainted(el)) {
      diag.skippedCrossOrigin++;
      return;
    }

    // Live MediaStreams (getUserMedia / WebRTC — Meet, Discord, Zoom) must go
    // through createMediaStreamSource. Feeding them to createMediaElementSource
    // silences them in Chrome, irreversibly. Leave them alone.
    //
    // Test the TYPE, not just the presence of srcObject. Streaming players
    // attach a MediaSource / MediaSourceHandle there for MSE playback, and
    // those hook perfectly well — skipping everything with an srcObject took
    // out Twitch and every other MSE player that assigns it that way.
    if (typeof MediaStream !== 'undefined' && el.srcObject instanceof MediaStream) {
      diag.skippedStream++;
      return;
    }

    const ctx = getContext();

    // Never call the irreversible hook against a context that isn't rendering.
    // Queue instead; flushPending() picks it up on statechange or first gesture.
    if (ctx.state !== 'running') {
      pendingElements.add(el);
      diag.pending = pendingElements.size;
      return;
    }

    let source = null;
    try {
      // Neither of these can meaningfully fail — build them before the
      // irreversible call so there is less to go wrong after it.
      const stereoPanner = ctx.createStereoPanner();
      const gainNode = ctx.createGain();
      gainNode.gain.value = 1;

      // ⚠ Irreversible from this line on: the element's audio now belongs to
      // the graph and cannot be handed back without a page reload.
      source = ctx.createMediaElementSource(el);

      // Register BEFORE wiring. If a connect() throws, the element is still in
      // mediaNodes, so rebuildGraph() can recover it instead of it being
      // stranded — silent and unreachable — outside the map forever.
      mediaNodes.set(el, { source, panner: stereoPanner, gain: gainNode });
      diag.hooked++;

      // Build the right graph for current mode (may insert mono/swap nodes)
      rebuildGraph(el);

      watchForSilence(el, source, ctx);

    } catch (err) {
      diag.hookThrew++;
      // If the source exists, its audio is already diverted. Getting it
      // straight to the speakers matters more than any effect we wanted.
      if (source) {
        try {
          source.disconnect();
          source.connect(ctx.destination);
        } catch (e) {}
      }
    }
  }

  // ─── Blocked-audio detection ──────────────────────────────────────────────
  // When a page's media comes from a cross-origin server that sends no CORS
  // headers, Chrome feeds the graph pure zeroes. Nothing throws, nothing is
  // logged, and the hook cannot be undone — so the extension used to sit there
  // reporting "routing 1 source" while the user heard silence.
  //
  // This REPORTS ONLY. It does not disable, blacklist, or rewire anything.
  // Earlier attempts to auto-disable on this signal were reverted because
  // acting on it broke working sites; showing the user what happened carries
  // none of that risk, and silence with no explanation is the worst outcome
  // available.
  function watchForSilence(el, source, ctx) {
    let analyser;
    try {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser); // tap only — analyser output goes nowhere
    } catch (e) {
      return;
    }

    const buf = new Float32Array(analyser.fftSize);
    let zeroRuns = 0;
    let checks = 0;

    const timer = setInterval(() => {
      checks++;

      // Only meaningful while the element is genuinely producing audio.
      const playing = !el.paused && !el.ended && !el.muted && el.volume > 0;
      if (playing) {
        analyser.getFloatTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
          const a = Math.abs(buf[i]);
          if (a > peak) peak = a;
        }

        if (peak > 0) {
          finish();          // real signal — nothing wrong here
          return;
        }
        zeroRuns++;
        if (zeroRuns >= 6) { // ~1.2s of unbroken digital silence while playing
          diag.silentBlocked++;
          finish();
          return;
        }
      }

      if (checks >= 60) finish(); // give up quietly rather than poll forever
    }, 200);

    function finish() {
      clearInterval(timer);
      try { analyser.disconnect(); } catch (e) {}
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
    if (nodes.upmix)    { try { nodes.upmix.disconnect(); } catch (e) {} }
    if (nodes.splitter) {
      try { nodes.splitter.disconnect(); } catch (e) {}
      try { nodes.monoGain?.disconnect(); } catch (e) {}
      try { nodes.merger.disconnect(); } catch (e) {}
    }
    try { panner.disconnect(); } catch (e) {}
    try { gain.disconnect(); } catch (e) {}

    if (monoFixActive || swapActive) {
      // ChannelSplitterNode forces channelInterpretation 'discrete', which
      // ZERO-FILLS the second channel for a mono input rather than duplicating
      // it. Adaptive streams drop to a mono audio track on a weak connection,
      // so without this stage the mix below silently loses 6 dB mid-playback.
      // A 2-channel 'speakers' gain node in front forces a proper mono→stereo
      // duplication first, making the split correct at any channel count.
      const upmix = ctx.createGain();
      upmix.gain.value = 1;
      upmix.channelCount = 2;
      upmix.channelCountMode = 'explicit';
      upmix.channelInterpretation = 'speakers';

      const splitter = ctx.createChannelSplitter(2);
      const merger = ctx.createChannelMerger(2);

      source.connect(upmix);
      upmix.connect(splitter);

      let monoGain = null;
      if (monoFixActive) {
        // Downmix: sum L+R at ×0.5 each → one mono signal → both output channels
        monoGain = ctx.createGain();
        monoGain.gain.value = 0.5; // prevents clipping when L and R are both loud
        splitter.connect(monoGain, 0);  // L → mono mix
        splitter.connect(monoGain, 1);  // R → mono mix
        monoGain.connect(merger, 0, 0); // mono → L output
        monoGain.connect(merger, 0, 1); // mono → R output
      } else {
        // Swap: cross the channels straight through
        splitter.connect(merger, 0, 1); // L → R output
        splitter.connect(merger, 1, 0); // R → L output
      }

      merger.connect(panner);
      panner.connect(gain);
      gain.connect(ctx.destination);

      mediaNodes.set(el, { source, panner, gain, upmix, splitter, monoGain, merger });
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

    let targetPan;
    if (panOverride !== null) {
      targetPan = panOverride; // manual ear lock — ignore spatial engine entirely
    } else if (enabled) {
      targetPan = currentPan;
    } else {
      targetPan = 0;
    }

    const rawGain = userVolume * panCompensation(targetPan);
    // Never let a bad value reach the graph — a NaN here silences the element
    // permanently, which is the single worst failure this extension can produce.
    const targetGain = Number.isFinite(rawGain) ? rawGain : 1;

    // Linear ramps, not setTargetAtTime. setTargetAtTime approaches its target
    // exponentially and never actually reaches it — it settles around -0.993
    // instead of -1, and that residue leaks audibly into the ear that is
    // supposed to be silent. A ramp lands on the exact value.
    rampTo(panner.pan, targetPan, now, smoothing);
    rampTo(gain.gain, targetGain, now, smoothing);
  }

  // StereoPannerNode sums both input channels at UNITY gain when panned hard:
  // at pan -1 the spec gives outputL = inputL + inputR, outputR = 0. On loud
  // stereo content that overshoots 1.0 and hard-clips at the destination —
  // audible distortion in exactly the mode this extension exists for.
  // Back off ~3.5 dB at full pan to leave headroom for the sum.
  // Skipped when mono fix is on: its 0.5 downmix already provides the headroom,
  // and the two together would land at unity anyway.
  function panCompensation(pan) {
    if (monoFixActive) return 1;
    return 1 / (1 + 0.5 * Math.abs(pan));
  }

  // Smoothly reach a value and actually land on it. Cancelling first stops a
  // previous ramp from fighting this one when buttons are pressed in quick
  // succession.
  function rampTo(param, target, now, seconds) {
    try {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(target, now + seconds);
    } catch (e) {
      try { param.value = target; } catch (e2) {}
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
    // `play` fires BEFORE audio actually flows (that's `playing`), so
    // createMediaElementSource() runs pre-stream — no mid-stream interruption.
    //
    // Note: a `play` event is NOT a user gesture. If playback started without
    // one (autoplay, or Chrome's media engagement heuristic) the context stays
    // suspended, and createPannerForElement will queue the element rather than
    // burn the irreversible hook on a context that cannot render. Must stay
    // synchronous — an async gap here loses the gesture when there IS one.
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

  // Scan for existing elements, and drop references to elements the page has
  // thrown away. observedElements is a strong Set — without this, every media
  // element a player discards is retained for the life of the tab. Players
  // rebuild their element on fatal network errors, so a bad connection used to
  // leak steadily. Re-attached elements simply get picked up again by hookElement.
  function scanPage() {
    for (const el of observedElements) {
      if (!el.isConnected) {
        observedElements.delete(el);
        pendingElements.delete(el);
      }
    }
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
      // Always rescan. The CPU problem was the 150ms poll driving this, and
      // that is fixed at the source (now 2s + event-driven). Skipping scans
      // here as well risked missing media the MutationObserver did not catch,
      // which is a far worse trade than a cheap querySelectorAll.
      scanPage();
      if (panOverride === null) applyToAll(); // skip if manually overridden
      return;
    }

    // Authoritative state push from the background, which owns per-tab state.
    // Frames are pure receivers: with all_frames:true a page can hold dozens of
    // content scripts, and letting each one toggle its own copy meant they
    // drifted out of sync and the popup showed whichever frame answered first.
    if (msg.type === 'SET_TAB_STATE') {
      // Only take the irreversible hook once the user actually wants an effect.
      // A plain state sync (e.g. the popup opening) must not silently route
      // every media element on the page through Web Audio for nothing.
      if (msg.monoFix || msg.swap || msg.panOverride !== null || msg.volume !== 1) {
        activateHooked();
      }

      const graphChanged = monoFixActive !== msg.monoFix || swapActive !== msg.swap;
      monoFixActive = !!msg.monoFix;
      swapActive    = !!msg.swap;
      panOverride   = msg.panOverride ?? null;
      // Fall back rather than trusting the message: an undefined volume would
      // reach the gain node as NaN, which throws and kills the audio outright.
      userVolume    = Number.isFinite(msg.volume) ? msg.volume : 1;

      if (graphChanged) {
        for (const el of observedElements) rebuildGraph(el);
      } else {
        applyToAll();
      }
      return;
    }

    if (msg.type === 'GET_TAB_STATE') {
      // Reports what this frame is actually doing, not just what was requested.
      // The popup uses this to tell "on" apart from "on but silently blocked".
      sendResponse({
        monoFix: monoFixActive,
        panOverride,
        swap: swapActive,
        volume: userVolume,
        diag: { ...diag, pending: pendingElements.size, observed: observedElements.size },
        contextState: sharedCtx ? sharedCtx.state : 'none',
        captureMode,
        host: location.hostname
      });
      return true;
    }
  });

  // Note: deep Web Audio API patching (AudioContext interception) is not done here
  // because it requires inline script injection, which violates CSP on most pages.
  // HTMLMediaElement-based audio (video/audio tags) is handled above via
  // createMediaElementSource, which covers the vast majority of streaming use cases.

})();

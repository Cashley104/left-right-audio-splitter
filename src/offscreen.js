// offscreen.js — capture mode's audio engine.
//
// Capture mode exists for sites where the normal element hook comes back
// silent: media served cross-origin without CORS headers, which Chrome refuses
// to let Web Audio read. tabCapture taps the tab's mixed OUTPUT instead of the
// element's samples, so there is no resource to be denied access to — if the
// tab is audible, this can process it.
//
// MV3 service workers cannot run Web Audio, so the context lives here.

let ctx = null;
let stream = null;
let nodes = null;
let currentTabId = null;

// Mirrors the content script's graph so both engines sound identical.
function build(source, state) {
  const panner = ctx.createStereoPanner();
  const gain = ctx.createGain();

  if (state.monoFix || state.swap) {
    // ChannelSplitter forces 'discrete' interpretation, which zero-fills the
    // second channel for mono input instead of duplicating it. Force a proper
    // mono->stereo upmix first so the split is correct at any channel count.
    const upmix = ctx.createGain();
    upmix.channelCount = 2;
    upmix.channelCountMode = 'explicit';
    upmix.channelInterpretation = 'speakers';

    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);

    source.connect(upmix);
    upmix.connect(splitter);

    if (state.monoFix) {
      const monoGain = ctx.createGain();
      monoGain.gain.value = 0.5; // headroom for the L+R sum
      splitter.connect(monoGain, 0);
      splitter.connect(monoGain, 1);
      monoGain.connect(merger, 0, 0);
      monoGain.connect(merger, 0, 1);
    } else {
      splitter.connect(merger, 0, 1); // L -> R
      splitter.connect(merger, 1, 0); // R -> L
    }

    merger.connect(panner);
  } else {
    source.connect(panner);
  }

  // Playback must be re-emitted: tabCapture silences the tab's own output, so
  // without this the page goes quiet whether or not anything else works.
  panner.connect(gain);
  gain.connect(ctx.destination);

  return { panner, gain };
}

function applyState(state) {
  if (!ctx || !nodes) return;
  const now = ctx.currentTime;
  const pan = state.panOverride !== null && state.panOverride !== undefined
    ? state.panOverride
    : (state.enabled ? (state.pan ?? 0) : 0);

  // StereoPanner sums both channels at unity when panned hard, which clips.
  // Same compensation the content script applies.
  const comp = state.monoFix ? 1 : 1 / (1 + 0.5 * Math.abs(pan));
  const vol = Number.isFinite(state.volume) ? state.volume : 1;
  const target = vol * comp;

  // Linear ramps land exactly on the target. setTargetAtTime only approaches
  // it, leaving audible bleed in the ear that should be silent.
  rampTo(nodes.panner.pan, pan, now, 0.08);
  rampTo(nodes.gain.gain, Number.isFinite(target) ? target : 1, now, 0.08);
}

function rampTo(param, target, now, seconds) {
  try {
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(target, now + seconds);
  } catch (e) {
    try { param.value = target; } catch (e2) {}
  }
}

async function start(streamId, state, tabId) {
  await stop();

  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false
  });

  ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(stream);
  nodes = build(source, state);
  currentTabId = tabId;
  applyState(state);

  // If the user closes the tab or stops sharing, tear down rather than leaving
  // a dead context holding the audio device.
  for (const t of stream.getTracks()) {
    t.addEventListener('ended', () => {
      chrome.runtime.sendMessage({ type: 'CAPTURE_ENDED', tabId: currentTabId }).catch(() => {});
      stop();
    });
  }
}

async function stop() {
  if (stream) {
    for (const t of stream.getTracks()) { try { t.stop(); } catch (e) {} }
    stream = null;
  }
  if (ctx) {
    try { await ctx.close(); } catch (e) {}
    ctx = null;
  }
  nodes = null;
  currentTabId = null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;

  if (msg.type === 'CAPTURE_START') {
    start(msg.streamId, msg.state, msg.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  }

  if (msg.type === 'CAPTURE_STOP') {
    stop().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'CAPTURE_STATE') {
    applyState(msg.state);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'CAPTURE_PING') {
    sendResponse({ active: !!ctx, tabId: currentTabId });
    return true;
  }
});

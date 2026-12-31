# Left Right Audio Splitter

A Chrome extension that controls which ear a page's audio plays in. It routes
live `<video>` / `<audio>` output through the Web Audio API so you can lock a
tab to the left or right ear, downmix one-ear audio back to both ears, swap
channels, or trim volume — per tab, in real time.

It also auto-splits: snap a window to the left half of the screen and its audio
moves to your left ear, snap another to the right and it moves to your right.
Two videos, two ears, one pair of headphones.

Everything happens locally in the browser. No audio, browsing history, or
personal data leaves the machine — see [PRIVACY.md](PRIVACY.md).

## Install

[Install it from the Chrome Web Store](https://chromewebstore.google.com/detail/left-right-audio-splitter/magdlljkgnbhgonbojmoonhclhifmalc).

To run it from source instead:

1. Go to `chrome://extensions`
2. Turn on **Developer mode**
3. **Load unpacked** → select this folder

## How it works

```
background.js   Owns per-tab state. Watches window bounds via
                windows.onBoundsChanged, detects left/right snap, and pushes
                state to content scripts. Mirrors state into
                chrome.storage.session so MV3 worker termination doesn't wipe it.

content.js      Injected into every frame. Finds media elements, and once the
                AudioContext is actually running, routes them:

                  source → [upmix → splitter → mono/swap → merger] → panner → gain → destination

popup.js        UI. Sends control messages to the background, reads real
                routing status from the frames.
```

### The one rule that shapes everything

`createMediaElementSource()` is **irreversible**. Once called on a media
element, that element's audio belongs to the Web Audio graph for the life of
the page — there is no unhook, no undo, and no recovery short of a reload. If
the graph isn't rendering, the audio is simply gone.

Almost every serious bug in this extension's history traces back to calling it
too eagerly. Two guards exist because of that:

- It is never called unless the `AudioContext` has reached `running`. Elements
  wait in `pendingElements` until then. Chrome's autoplay policy keeps the
  context suspended until the *page* receives a real user gesture, and clicking
  the extension popup is not one — the popup is a separate document.
- It is never called on DRM platforms or on live `MediaStream` elements, where
  it can only ever produce silence.

If you change that code path, assume you will break audio on some site you
don't have open.

### Keep `tryCreate` synchronous

Adding `async`/`await` anywhere between a user gesture and
`createMediaElementSource()` loses the gesture, the context never resumes, and
the extension stops working entirely. Use fire-and-forget
`ctx.resume().catch(() => {})` and a `statechange` listener instead. Likewise,
do not pass `latencyHint` to the `AudioContext` constructor.

## Known limitations

| Limitation | Why |
|---|---|
| Silent on DRM sites (Netflix, Spotify, Disney+…) | Chrome will not expose Widevine-decrypted audio to Web Audio. The extension detects these hosts and declines to hook rather than killing the audio. |
| Silent on some cross-origin media | If a page's media URL redirects to a CDN without CORS headers, Chrome feeds the graph zeroes. This throws no error and cannot be detected before hooking. Unfixable without proxy infrastructure. |
| Live calls unsupported (Meet, Discord, Zoom) | Those use `MediaStream`, which needs `createMediaStreamSource`. Skipped deliberately. |
| Small A/V offset | Web Audio adds output latency. On a connection that stalls repeatedly the offset can accumulate, because `MediaElementAudioSourceNode` has no resync. |
| Slight resampling | The context runs at the output device's rate, so 44.1 kHz content is resampled. Inherent to routing through Web Audio at all. |
| No mobile | Chrome for Android and iOS do not support extensions. |
| Sites with no media element (SoundCloud, Mixcloud, most browser games) | They synthesise audio directly through the Web Audio API rather than playing a `<video>` or `<audio>` element, so there is nothing for `createMediaElementSource` to attach to. Confirmed on SoundCloud: zero media elements in the top document and in every frame, including its hidden `soundcloud.com/n/pages/standby` player iframe. Reaching these would mean patching `AudioNode.prototype.connect` from a `MAIN`-world content script on every page — a separate project with real blast radius, not an extension of this design. |
| Faint sound still audible in the "silent" ear | Not the extension. Measured across every mode — plain, mono fix, swap, 200% volume, mono source — the silenced channel is exactly `0`, verified in `ear-test.html`. Residual sound comes from the playback chain below the browser: consumer headphones typically leak 40–60 dB between channels, and Windows **Spatial sound** (Sonic / Dolby Atmos) or the **Mono audio** accessibility setting mix both channels into both ears by design. Step 1 of `ear-test.html` reproduces it with the extension switched off. |

## Development

No build step, no dependencies. Edit the files and hit reload on
`chrome://extensions`.

There is no test suite. Changes to the audio path should be checked by hand
against at least: a normal same-origin video, a YouTube video, an embedded
iframe player, an autoplaying video you have not clicked, and a site that
soft-navigates between videos.

To package for the Web Store:

```bash
zip -r spatial-audio-ext.zip manifest.json popup.html src icons -x '*.DS_Store'
```

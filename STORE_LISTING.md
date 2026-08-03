# Chrome Web Store listing copy

Draft copy for the store entry. Kept in the repo so listing changes are
reviewable alongside code changes.

---

## Name (45 char limit)

```
Left Right Audio Splitter
```

25 characters. Leads with the words people actually search for. Worth keeping
even though it is less distinctive than a brand name — nobody searches for a
brand they have not heard of.

## Short description (132 char limit)

```
Split audio between left and right ears, or fix videos that only play in one ear. Per-tab control, works on any site.
```

116 characters. Covers both search intents in one line: people who want to
*send* audio to one ear, and people whose audio is *stuck* in one ear. The
second group is much larger and mostly searches for the problem, not the tool.

## Category

Tools → Accessibility is a better fit than Tools → Productivity if the option
is available. A large share of users are hearing-impaired in one ear, which is
also worth saying plainly in the description.

---

## Detailed description

```
Control which ear your audio plays in — per tab, in real time.

FIX ONE-EAR AUDIO
Some videos are mastered with sound on only one channel. If you have
ever watched something where the audio is stuck in your left ear, one
click puts it back in both.

SPLIT TWO TABS BETWEEN TWO EARS
Snap one window to the left half of your screen and another to the
right, and each one's audio moves to the matching ear. Watch a game in
one ear and a stream in the other, on a single pair of headphones.

LOCK A TAB TO ONE EAR
Or set it manually. Left ear, right ear, per tab, ignoring window
position entirely.

ALSO INCLUDED
• Swap left and right channels — for reversed audio, or headphones
  worn the other way round
• Volume trim per tab, including boost above 100%
• Clear every override across all tabs at once

BUILT FOR SINGLE-SIDED HEARING
If you have hearing loss in one ear, this routes everything to the ear
you actually use, on any site, without touching your system settings.

PRIVACY
All processing happens on your device using your browser's built-in
audio engine. No audio is recorded or uploaded. No browsing history is
read. No analytics, no tracking, no accounts, and no network requests
of any kind.

WHAT IT CANNOT DO
Honest limitations, so you know before installing:
• Protected content on Netflix, Spotify, Disney+ and similar services
  cannot be modified — Chrome blocks all extensions from touching
  DRM-protected audio. The extension detects these sites and leaves
  them alone rather than breaking playback.
• Video calls (Meet, Discord, Zoom) are not supported.
• If you still hear something faintly in the "off" ear, check
  Windows Spatial sound (Sonic / Dolby Atmos) and the Mono audio
  accessibility setting — both deliberately send all sound to
  both ears. Most headphones also leak a little between sides on
  their own. The extension silences the channel completely.
• A small number of sites serve media in a way that browsers will not
  allow extensions to process. On those, turn it off and reload.
```

## Screenshots (1280×800 or 640×400)

Five, in this order:

1. Two windows snapped side by side, popup open, ear indicators lit — the
   headline use case in one image
2. The popup with "Fix Audio – Both Ears" active and status reading
   `routing 1 source`
3. Left/right ear lock buttons in use
4. Volume and swap controls
5. A plain text card: "All processing happens on your device. No data collected."

Screenshot 1 matters most — it is the only one shown in search results.

## Privacy declarations

In the Web Store privacy tab, every data-collection checkbox stays **unchecked**.
This is accurate: the extension makes no network requests.

Single purpose statement:

```
Adjusts the left/right audio balance of media playing in browser tabs.
```

Permission justifications:

- **host_permissions `<all_urls>`** — "The extension must be able to adjust
  audio on whichever site the user is playing media on, which cannot be known
  in advance. It only modifies audio routing and does not read page content."
- **storage** — "Remembers each tab's audio settings while the browser is open."
- **system.display** — "Reads screen dimensions to detect when a window is
  snapped to the left or right half of the screen."

Privacy policy URL: link to `PRIVACY.md` in the public repo.

---

## Note on the install warning

`<all_urls>` makes Chrome show "Read and change all your data on all websites"
at install. That warning is likely the single biggest drag on install
conversion, and it cannot be removed without abandoning the core feature.

The counter is to state the privacy position early and plainly — the short
description and the first screen of the detailed description should both make
clear that nothing is collected. Listing the limitations honestly helps too:
it reduces the one-star reviews from people who install it expecting Netflix
to work.

An `activeTab`-based version would drop the warning entirely but would require
a click on the extension for every tab, every time, and would break automatic
snap detection. Not worth it.

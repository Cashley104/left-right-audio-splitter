# How to test v1.1.0

Goal: make sure the new version is better than the old one, not worse.

Takes about 20 minutes. Do it in order.

---

## One rule

**Reload the page after turning the extension on or off.**

Turning it off in the popup does not undo what it already did to a page. Only
reloading does. If something looks weird, reload the page and try again before
worrying about it.

---

## Install it

1. Go to `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked**
4. Pick the folder `C:\Users\cashl\Downloads\spatial-audio-ext`

If it was already loaded, just click the refresh arrow on its card instead.

---

## Step 1 — Does it still work? (the important part)

For each site: play a video, open the popup, click **◄ Left Ear**.
Sound should move to your left ear only.

- [ ] YouTube
- [ ] **Twitch** ← this one broke once already, check it carefully
- [ ] A news article or blog with a video in it
- [ ] SoundCloud or Bandcamp
- [ ] Any site you personally use this on

**If any of these fail, stop and tell me.** Nothing else matters if these are
broken.

---

## Step 2 — Did the old problems get fixed?

- [ ] **Autoplaying video.** Find a page that starts playing by itself. Don't
      click anywhere on the page. Open the popup and press Left Ear.
      → Audio should keep playing. The popup should say *"click the page to
      start audio"*. Click the page and the split should kick in.

- [ ] **Loud music, one ear.** Play something loud, lock it to one ear, turn it
      up. → Should sound clean, not crunchy or distorted.

- [ ] **Next video.** On YouTube, turn it on, then click through to another
      video. → Should stay on.

- [ ] **Netflix.** Press Left Ear. → Audio should be totally unaffected, and the
      popup should say *"protected content"*. (It can't work there. It just
      shouldn't break anything.)

- [ ] **A site that used to go silent** (like pornzog). Press Left Ear.
      → Should now say *"audio blocked by this site"* and show a reload button.
      Audio is still blocked — but it tells you instead of pretending.

---

## Step 3 — New buttons

- [ ] **Swap Left / Right** — channels should audibly flip
- [ ] **Volume slider** — drag to 200%, should get louder
- [ ] **Clear All Tabs** — everything resets

---

## Step 4 — Capture mode (brand new, do this last)

This is the experiment. It can't affect anything above, because it only turns on
for sites you specifically switch over.

1. Go to a site from Step 2 that said *"audio blocked by this site"*
2. A **⚡ Try Capture Mode** button should appear — click it
3. Chrome asks for a permission — accept
4. The page reloads. Play the video.

Then tell me which of these happened:

- Audio plays **and** the ear buttons move it → **it works**
- Audio plays but ear buttons do nothing → half works, I can fix it
- No audio at all → doesn't work, we drop the idea
- The button never appeared → tell me what the popup said instead

**To undo:** click **⚡ Capture Mode On — Turn Off** in the popup. Or just turn
the whole extension off and reload the page — that always gives you normal audio
back.

---

## If something breaks

Tell me three things:

1. Which site
2. Which step
3. What the small text under ACTIVE/INACTIVE said

**And if you want to know whether I broke it or it was always broken**, run this:

```bash
git worktree add ../splitter-baseline ac0e11e
```

That makes a copy of the original version in a folder next to this one. Load it
the same way, turn the new one **off**, reload the page, and try again.

- Works on the old one but not the new one → I broke it
- Broken on both → it was already broken

That answer is genuinely the most useful thing you can give me.

---

## Starting over

If it's a mess and you want the original back:

```bash
git revert 50c2c2c 57742a3 fc11550 0c6e4ec 0e50a45 7df78e8
```

Nothing is lost — all the changes stay in the history and can be added back one
at a time.

# Test plan — v1.1.0

The question this answers: **is v1.1.0 a good patch or a bad one?**

Work top to bottom. Part A matters most — it asks whether anything that used
to work is now broken, which is the only way a patch is worse than no patch.

---

## The golden rule

**Only ever have one version of the extension enabled at a time, and reload the
page after switching.**

Two copies fight over the same audio and every result becomes meaningless.
Worse, the browser hook cannot be undone once taken — switching the extension
off in its popup does **not** release a page it has already grabbed. Only a
reload does.

If a result ever looks bizarre, the first thing to suspect is a stale page.
Reload and try again before reporting it.

---

## Setup (5 minutes)

Get the original running alongside the new one so you can compare:

```bash
git worktree add ../splitter-baseline ac0e11e
```

Then at `chrome://extensions` with **Developer mode** on, load both:

- **New:** `C:\Users\cashl\Downloads\spatial-audio-ext`
- **Baseline:** `C:\Users\cashl\Downloads\splitter-baseline`

Leave the baseline **disabled** for now. Enable it only when a comparison is
called for, and disable the new one first.

---

## Part A — Regression check (most important)

Does everything that worked before still work? Each site: play a video, click
**◄ Left Ear**, confirm sound moves to the left ear only.

| # | Site | Pass = |
|---|---|---|
| A1 | YouTube | Sound moves ear, popup reads `routing 1 source` |
| A2 | **Twitch** | Same. This broke in an earlier build and was fixed — the important one |
| A3 | A site with an embedded player (news article, blog) | Sound moves ear |
| A4 | Local video file dragged into a tab | Sound moves ear |
| A5 | A plain `<audio>` player (Bandcamp, SoundCloud) | Sound moves ear |
| A6 | Any site that previously worked for you | Still works |

**If any of these fail, stop and report it.** A regression here outweighs every
improvement below.

For anything that fails: disable the new extension, enable the baseline, reload,
and try the same thing. If it works on the baseline, it's a genuine regression.
If it fails on both, it was already broken and isn't new.

---

## Part B — Do the fixes actually work?

| # | Test | Before | Pass = |
|---|---|---|---|
| B1 | **Autoplay silence.** Find a page that starts playing on its own. Do **not** click the page. Open popup → Left Ear | Audio died, reload was the only fix | Audio keeps playing. Status reads `click the page to start audio`. Clicking the page then applies the split |
| B2 | **Clipping.** Loud stereo music, lock to one ear, turn it up | Crunchy / distorted on peaks | Clean, very slightly quieter |
| B3 | **Navigation.** YouTube → enable → click through to the next video | Silently switched itself off | Stays on |
| B4 | **Worker death.** Enable it. `chrome://extensions` → click **service worker** → close the DevTools window → wait 60s → reopen popup | Settings reset to off | Settings intact |
| B5 | **Netflix.** Open Netflix, press Left Ear | Audio died permanently | Audio unaffected. Status: `protected content — cannot be split` |
| B6 | **CPU.** Shift+Esc, video snapped left, don't touch the window | Constant background churn | Near idle |
| B7 | **Blocked sites** (e.g. pornzog). Press Left Ear | Silence, popup claimed `routing 1 source` | Status: `audio blocked by this site`, and a reload button appears |

B7 is honest reporting, not a fix — audio is still blocked there. That's what
Part D is for.

---

## Part C — New features

| # | Test | Pass = |
|---|---|---|
| C1 | **Swap Left / Right** on a stereo video | Channels audibly flip |
| C2 | **Volume slider** to 200% | Noticeably louder; stacks on top of the site's own volume |
| C3 | Volume back to 100% | Returns to normal |
| C4 | **Clear All Tabs** | Everything resets, power goes off |

---

## Part D — Capture mode (new, untested, isolated)

**Test this last.** It is brand new and has never been run. It cannot affect
anything above: it only activates on sites you explicitly switch over.

1. Go to a site that failed B7 (status `audio blocked by this site`)
2. A **⚡ Try Capture Mode** button should appear
3. Click it → Chrome asks for a permission → accept → the page reloads
4. Play the video

| Result | Meaning |
|---|---|
| Audio plays **and** Left/Right moves it between ears | Works. This route defeats the block, and these sites are now supported |
| Audio plays but ear buttons do nothing | Capture works, the graph doesn't. Fixable — report it |
| No audio at all | Capture is blocked here too. Turn it off (below), the route is a dead end |
| Button never appears | Detection didn't fire. Report what the status line said |

**To undo:** open the popup and click **⚡ Capture Mode On — Turn Off**. The
page reloads and the site goes back to normal handling. If anything goes wrong,
disabling the whole extension and reloading the tab always restores plain audio.

---

## Verdict

**Good patch** if all of Part A passes and most of Part B does. Part D failing
costs nothing — it's isolated and off by default.

**Bad patch** if *any* Part A test fails on the new build but passes on the
baseline. In that case:

```bash
git revert 50c2c2c 57742a3 fc11550 0c6e4ec 0e50a45 7df78e8
```

That returns the working folder to the exact baseline with all history intact.
Nothing is lost, and the fixes can be re-applied one at a time with a test in
between.

---

## Please write down

- Every site that fails, and **which part** it failed
- The exact text of the status line under ACTIVE/INACTIVE when something fails
- Whether it also fails on the baseline

That last one is the difference between "this patch broke it" and "this was
always broken", and it's the single most useful thing to know.

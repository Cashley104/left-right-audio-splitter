# Privacy Policy

**Left Right Audio Splitter**
Last updated: 2 August 2026

## Short version

The extension collects nothing, stores nothing about you, and sends nothing
anywhere. All audio processing happens on your own device, inside your browser.

## What is collected

Nothing. Specifically, the extension does not collect, transmit, or store:

- audio or video content, in any form
- browsing history, page URLs, or page content
- personally identifiable information
- authentication information
- location, health, or financial information
- analytics, usage statistics, or crash reports

The extension makes **no network requests at all**. It has no server, no
analytics service, and no third-party dependencies.

## What is stored locally

Two things, both on your device only, and neither ever transmitted:

- **Per-tab settings** (which ear a tab is locked to, whether mono fix or
  channel swap is on, volume) — kept in `chrome.storage.session`, which Chrome
  clears when you quit the browser.
- **Local counters** used to show routing status in the popup — how many audio
  sources are currently routed, and how many were skipped. These are numbers
  only, they never leave the page, and they are gone when the tab closes.

## How audio is processed

Audio is routed through the browser's built-in Web Audio API, entirely within
the page you are already on. The audio never leaves your computer, is never
uploaded, and is never recorded.

## Permissions and why they are needed

| Permission | Why |
|---|---|
| `host_permissions: <all_urls>` | To adjust audio on any site you choose to use it on. The extension only reads and modifies audio routing — it does not read page content, form data, or credentials. |
| `storage` | To remember your per-tab settings while the browser is open. |
| `system.display` | To read screen dimensions so it can tell when a window is snapped to the left or right half. |

## Reporting a problem

The "Report a broken site" link in the popup opens a prefilled GitHub issue.
It includes the hostname of the site and the extension's own status counters.
Nothing is sent automatically — the issue is drafted in a new tab and you
choose whether to submit it, and you can edit or delete anything first.

## Changes

Any change to this policy will be published in this file in the repository,
with an updated date.

## Contact

Open an issue on the project's GitHub repository.

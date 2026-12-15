# AGENTS.md — Tailscale Colorizer

Chrome extension (Manifest V3) that colorizes machines on `console.tailscale.com/admin/machines` by tag.

## File map

| File | Role |
|------|------|
| `manifest.json` | Manifest V3: permissions, content script match, service worker, popup |
| `background.js` | Service worker — validates/sanitizes storage on install/startup/update |
| `content.js` | Injected into Tailscale — discovers tags, colorizes rows/pills, sorts, observes DOM |
| `popup.html` | Popup UI: enable toggle, mode dropdown, tint slider, sort toggle, sort mode, tag rules list |
| `popup.js` | Popup logic: storage read/write, rules list (edit colour, delete/tombstone, sortable toggle), Force rescan messaging |
| `popup.css` | Dark-themed popup styles using CSS custom properties on `:root` |
| `icons/` | icon16.png, icon48.png, icon128.png — 3×3 colored dot grid on dark bg |
| `test/smoke.mjs` | Zero-dep smoke test — `node test/smoke.mjs`; headless Chrome + replica Tailscale table, drives `content.js` |

## Architecture

**Data flow**: Popup writes `tsColorizerSettings` to `chrome.storage.local` → content script `onChanged` listener merges it and repaints in place (`scanAndColorize({ force: true })`). No direct messaging for settings; teardown (`removeAllColorization()`) happens only when the master toggle goes off.

**Rescan requests**: Only the explicit "Force rescan" button messages tabs (`chrome.tabs.sendMessage`, `{ action: 'rescan' }`). There is no storage fallback — settings already reach every tab through `onChanged`.

**Settings compatibility**: every reader merges `{ ...raw, ...coercedKnownFields }` and every writer spreads the raw object it read, so keys added or removed by another extension version survive. No `schemaVersion` key.

**Background.js**: `ensureValidSettings()` runs on `runtime.onInstalled` and `runtime.onStartup`. Spreads `...raw` to preserve unknown keys. Coerces known fields to correct types.

## Key patterns (content.js)

- **`isAlive()` / `teardown()`**: Every `chrome.*` API call gates on `isAlive()` which checks `chrome.runtime.id`. On death, sets `dead = true`, disconnects observer, clears timer, removes all colorization.
- **`busy` flag + `takeRecords()`**: Set during `scanAndColorize()`. Both mutation observers skip all events while `busy` is true, and the `finally` block calls `observer.takeRecords()` / `bodyObserver.takeRecords()` to discard the mutations our own DOM writes queued — MutationObserver callbacks fire after the synchronous scan, so the flag alone cannot suppress them.
- **`SCAN_GAP` throttle**: 1s minimum between observer-triggered scans. A throttled scan is re-scheduled via `scanTimer`, never dropped. Explicit calls pass `{ force: true }` and skip the throttle.
- **`debouncedScan()`**: 300ms debounce on MutationObserver-triggered scans.
- **In-place repaint**: `scanAndColorize()` patches pills/rows and sweeps leftovers (`[data-ts-pill]` / `[data-ts-colorized]` not in the current scan) instead of clearing everything first. `applyRowColorization()` calls `resetRowStyles()` before writing, so mode switches leave no stale stripes.
- **`hiddenTags` tombstone**: deleting a rule in the popup pushes its tag into `hiddenTags`. `ensureRulesForTags()` skips tombstoned tags so discovery cannot resurrect a rule. "Restore hidden tags" empties the list; `rescan()` also empties it when `settings.rules.length === 0` so Force rescan re-discovers after every rule was deleted.
- **`snapshotRowOrder()` / `restoreOriginalOrder()`**: One-time snapshot of `data-ts-original-pos` for sort toggle off → restore. Reorder moves only out-of-place rows.
- **`sortRowsByTag()`**: Frequency mode (grouping by most-shared tag) or alphabetical (first sortable tag). Respects per-rule `sortable` boolean. Reads rows via `tbody.rows` (direct rows only, no nested tables).
- **`ensureRulesForTags()`**: Auto-creates rules with deterministic `paletteColor()` hash (12-color palette). Sets `sortable: true`.

## Colorization layers

1. **Pill level** (always): `colorizePill()` / `uncolorizePill()` — border-color + rgba(12%) background on `[class*="rounded-full"]` containers. Tracked via `data-ts-pill`.
2. **Row level** (mode-dependent): `applyRowColorization()` — box-shadow stripes (border-left/both), averaged background tint (bg-tint/both), or none (pill-only). Rows carry `data-ts-colorized` (comma-separated tag list) in every mode as sort bookkeeping; only row styles are mode-dependent.

Multi-tag rows: pills colored individually. Row gets stacked box-shadow stripes with 1px `#000` separators, or averaged RGB tint.

## Settings schema

```json
{
  "enabled": true,
  "sortEnabled": false,
  "sortMode": "frequency",
  "rules": [{ "tag": "tag:prod", "color": "#ef4444", "sortable": true }],
  "hiddenTags": [],
  "highlightMode": "border-left",
  "bgOpacity": 0.10
}
```

Rules are auto-discovered. `sortable` defaults to `true` and is checked with `!== false` for backward compat. The popup renders it as a `SORTED` / `SKIP` pill (no icon). `hiddenTags` holds deleted/cleared tags; "Restore hidden tags (n)" empties it.

## Injected CSS

`injectStyles()` appends a `<style id="ts-colorizer-styles">` to `<head>`:
- `table.tb tbody tr { border-bottom: 1px solid #000 !important; }`
- `html.ts-bg-highlight table.tb a[href*="/update/"] svg { color: #fff !important; }` (SVG icons on bg-tint)

`ts-bg-highlight` class toggled on `<html>` in `scanAndColorize()` when mode is `bg-tint` or `both`.

## Conventions

- All files `'use strict'`
- Content script in IIFE
- No build step, no dependencies
- Version bumps: `x.y.z` for releases, `x.y.z.N` for non-publish changes
- Zip files: `tailscale-colorizer-x.y.z.zip`, not committed (`.gitignore` covers `*.zip`)
- License: MIT (from OSI)

## Observer details

Two `MutationObserver` instances:
1. On `table.tb` (or `document.body` if no table yet): `childList + subtree`. Triggers `debouncedScan()` on any `addedNodes`.
2. On `document.body` (only when a table exists): detects Tailscale replacing `table.tb`, then re-runs `startObserver()` so the first observer re-binds to the new table, and rescans.

Both skip mutations when `busy` is true. `teardown()` disconnects both.

## Permissions

`storage` (settings), `tabs` (direct messaging to open Tailscale tabs), `host: console.tailscale.com/admin/machines*` (content script injection).

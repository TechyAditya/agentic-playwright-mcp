# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.3.2] - 2026-12-15

### Fixed

- Preserve the real `PermissionStatus` (`EventTarget`) returned by
  `navigator.permissions.query({ name: "notifications" })` in the stealth init script
  instead of replacing it with a plain `{ state, onchange: null }` object. Sites that
  attach `"change"` listeners to `PermissionStatus` (such as WhatsApp Web) previously
  crashed with `TypeError: t.addEventListener is not a function`, and the override also
  returned the non-spec state `"default"` instead of `"prompt"`. Only the headless
  mismatch (`Notification.permission === "denied"` with `status.state === "prompt"`) is
  now reconciled, on the real `PermissionStatus` instance.

## [1.3.1] - 2026-11-28

### Security

- Updated `@modelcontextprotocol/sdk` (`^1.32.2`) and transitive dependencies to clear all
  `npm audit` advisories.
- Removed the `glob` runtime dependency (and its transitive `minimatch` tree) by replacing
  the single Chrome cache wildcard lookup with a small `node:fs` helper.
- Removed `new Function` and `eval` from `evaluateViaPlaywright` by passing browser
  evaluation strings directly to Playwright's `page.evaluate` and `locator.evaluate`.

## [1.3.0] - 2026-11-28

### Added

- `--headless` / `--no-headless` (`HEADLESS` env) on both the server and `apmcp-daemon`,
  launching Chrome with `--headless=new` and auto-selecting headless mode on Linux when no
  display server is available (terminal-only VMs). Uses `--password-store=basic` only when
  no D-Bus session bus is present so desktop headless runs keep keyring-encrypted cookies.
- `apmcp-daemon start` and `restart` accept the Chrome options of the server
  (`--chrome-user-data-dir`, `--chrome-extensions`, `--chrome-executable`,
  `--download-dir`, `--keep-alive`, `--headless`) and their environment variables, and pass
  them to the daemon through `--config`.
- Linux desktop session environment discovery (`systemctl --user show-environment` and
  Wayland/X11 socket probing with live-socket validation) when the MCP host runs from a
  background `systemd --user` service.
- Plain-HTTP CDP fallback (`/json/list`, `/json/close/<id>`) in `browser_tabs` (`list` and
  `close`) and `browser_close` when a hung tab blocks Playwright's `connectOverCDP`, while
  refusing index-based selection on HTTP-sorted tab lists.
- Bounded 5-second direct CDP `Page.captureScreenshot` fallback (including full-page clip)
  when Playwright's 15-second page screenshot times out.

### Changed

- Moved `daemon.lock`, `daemon.log`, and persisted `refs/` from `os.tmpdir()` into
  `~/.agentic-playwright-mcp/` (respecting `APMCP_DATA_DIR`, normalized to an absolute path
  and shared with `tab-groups.json`). Legacy `/tmp` locks from 1.2.2 are still discovered
  on upgrade.

### Fixed

- Find Chrome at `/usr/bin/google-chrome-stable`, `/opt/google/chrome/chrome`, the beta and
  unstable channels, `/usr/lib/chromium/chromium` and `/snap/bin/chromium` on Linux. Arch's
  `google-chrome` package installs only the stable launcher, so detection missed it. Existing
  locations keep their priority.
- Accept `--no-keep-alive` on the server CLI and parse `false`/`0`/`no`/`off` and
  `true`/`1`/`yes`/`on` consistently for `KEEP_ALIVE` and `HEADLESS`.
- Atomic lock acquisition (`wx`), owner-checked lock release, and Linux `/proc/<pid>/cmdline`
  validation so reused PIDs after reboot are never signalled.
- Keep Chrome's child handle referenced so non-`keepAlive` daemons stay alive alongside
  Chrome, monitor adopted Chrome instances to clean up locks when Chrome exits, terminate
  the detached Chrome process group on POSIX shutdown, wait for daemon/CDP teardown in
  `apmcp-daemon stop` and `restart`, and keep daemon log writes from aborting shutdown.
- Bound `page.title()` (2s) and Playwright `list`/`close` calls (30s) so a busy tab triggers
  the HTTP CDP fallback instead of hanging indefinitely.

## [1.2.2] - 2026-09-27

### Fixed

- Selecting a tab no longer calls `bringToFront`. That restored a minimized Chrome
  window and stole the foreground app on every tab switch.
- Open Playwright-created tabs in the background when Chrome already has a page, so a
  new tab does not raise the window either.

## [1.2.1] - 2026-09-27

### Fixed

- Attach Playwright listeners before navigating tabs created through the companion
  extension, so page-load console and network events are retained.
- Wait for an extension-created target to appear in Playwright before using or closing it.
- Refuse ambiguous URL-based target matches instead of selecting another agent's tab.

### Tests

- Verify that a group remains after its first tab closes and disappears after its last tab
  closes.

## [1.2.0] - 2026-09-26

### Added

- Include the companion tab-group extension in the npm package.
- Load the bundled tab-group extension automatically through CDP on npm and `npx` runs.
- Show native Chrome group names and IDs in tab and group listings.

### Changed

- Tell agents to prefer human-readable tab-group names under 20 characters.

### Fixed

- Remove empty MCP groups after their last tab closes. Unused new groups expire after 60
  seconds.
- Use a fixed extension ID across npm installation and `npx` cache paths.

## [1.1.0] - 2026-09-26

### Fixed

- A tab a page opened for itself belonged to no group. Only `browser_tabs` with
  `action: "new"` recorded membership, so a `target="_blank"` link produced an ungrouped
  tab that a group-scoped listing never showed. Two agents sharing one Chrome could each
  read it as their own and drive the other's page. A popup now joins the group its opener
  is in.

## [1.0.1] - 2026-09-26

### Changed

- Reworked the package README around the `npx --yes agentic-playwright-mcp` setup.
- Changed documentation links to absolute GitHub URLs so they work on npmjs.com.

## [1.0.0] - 2026-09-26

Registers 15 more tools, for 29 in total, and keeps the tab isolation Playwright MCP does not have.

### Added

- 15 tools: `browser_close`, `browser_console_messages`, `browser_drag`, `browser_drop`, `browser_file_upload`, `browser_find`, `browser_handle_dialog`, `browser_navigate_back`, `browser_network_request`, `browser_network_requests`, `browser_network_response_body`, `browser_page_errors`, `browser_resize`, `browser_run_code_unsafe`, and `browser_select_option`.
- CSS `element` selectors on click, hover, drag, drop, screenshot, and file upload, for role-less targets that never get a snapshot `ref`.
- Vitest e2e suite (`npm run test:e2e`) that drives the built server against a local fixture and fails if a registered tool has no spec.

### Fixed

- Screenshots on Windows. The save path was split on `/`, so `mkdir` got an empty string.
- `browser_network_response_body` only waited for future traffic. Historical lookups now read the tab's recorded requests first.
- `browser_navigate_back` used in-page `history.back()`, which died when the execution context was destroyed. It now calls Playwright `goBack` and `goForward`, and treats a URL change as success when Chromium restores from bfcache.
- An unanswered dialog blocked the whole shared Chrome. The server now dismisses it after about three seconds.
- `playwright-checkpoint` resolved `@playwright/test` from `process.cwd()`, which broke when an MCP client started the server from the home directory.

## [0.2.1] - 2026-04-03


### Bug Fixes

* use tag_name for checkout to fix npm publish
* use tag_name output for checkout instead of github.ref

## [0.2.0] - 2026-04-03


### Features

* comprehensive stealth script injection
* expose snapshot filtering options and screenshot quality for small-model friendliness
* stealth mode - remove automation fingerprints from Chrome


### Bug Fixes

* guard publish job with tag check instead of releases_created condition
* guard publish job with tag existence check
* persist ref store to disk for cross-process ref resolution


### Miscellaneous

* add release-please automation and commitlint
* integrate npm publish into release-please workflow
* integrate npm publish into release-please workflow

## [0.1.1] - 2026-02-09

### Fixed

- Relaxed ESLint max-warnings for CI compatibility
- Added .npmrc to .gitignore

## [0.1.0] - 2026-02-09

### Added

- Initial release
- Tab group isolation for multi-agent browser sharing
- 10 MCP tools: tab_group, tabs, navigate, snapshot, click, type, hover, press_key, fill_form, wait_for
- CDP connection to existing Chrome instances
- Accessibility tree snapshots with element refs
- Chrome tab group extension for visual organization
- Persistent tab group registry (~/.agentic-playwright-mcp/tab-groups.json)

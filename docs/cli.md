# CLI reference

```text
node dist/cli.js [options]
```

The package installs `agentic-playwright-mcp` for the server and
`agentic-playwright-mcp-daemon` for the Chrome daemon. Short aliases are available as
`apmcp` and `apmcp-daemon`.

## Options

Each option has an environment variable of the same name in upper snake case.

| Option | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `--cdp-endpoint <url>` | `CDP_ENDPOINT` | none | CDP endpoint to attach to. Without it, the server starts its own Chrome daemon on `localhost:9223`. |
| `--agent-id <id>` | `AGENT_ID` | none | Label for logs. Also the project name in checkpoint manifests. |
| `--chrome-user-data-dir <path>` | `CHROME_USER_DATA_DIR` | `~/.agentic-playwright-mcp/chrome-profile` | Chrome profile directory. |
| `--chrome-extensions <ids>` | `CHROME_EXTENSIONS` | none | Comma-separated list of Chrome Web Store extension ids, paths to unpacked extensions, or both. |
| `--chrome-executable <path>` | `CHROME_EXECUTABLE` | auto-detected | Chrome binary. |
| `--download-dir <path>` | `DOWNLOAD_DIR` | `~/.agentic-playwright-mcp/downloads` | Download directory for Chrome. |
| `--keep-alive` | `KEEP_ALIVE` | disabled | Restarts daemon-managed Chrome if Chrome exits. `--no-keep-alive` and `KEEP_ALIVE=false` disable it. |
| `--headless` | `HEADLESS` | auto | Runs daemon-managed Chrome with `--headless=new` (and `--password-store=basic` on Linux when no D-Bus session bus exists). Selected automatically on Linux when no display server exists; `--no-headless` or `HEADLESS=false` forces headed mode. |
| `--checkpoint-output-dir <path>` | `CHECKPOINT_OUTPUT_DIR` | `~/.agentic-playwright-mcp/checkpoints` | Root for checkpoint manifests, artifacts, and reports. |
| `-V, --version` | | | Prints the package version. |
| `-h, --help` | | | Prints help. |

The Chrome options (`--chrome-user-data-dir` through `--headless`) also work with
`apmcp-daemon start` and `apmcp-daemon restart`. See [Chrome daemon](#chrome-daemon).

## Chrome daemon

Without `--cdp-endpoint`, the server starts a Chrome daemon on the first tool call and
attaches to it on `localhost:9223`. The daemon is a detached process, so its Chrome
outlives the MCP server process. If Chrome is already reachable on `localhost:9223`, a
second server reuses it immediately.

When Chrome exits, the daemon restarts it if `--keep-alive` is set, and otherwise shuts
itself down.

Start or restart the daemon yourself with `apmcp-daemon start` or `apmcp-daemon restart`.
Both accept the Chrome options in the table above, with the same environment variables,
and pass them to the daemon:

```bash
apmcp-daemon start --chrome-executable /usr/bin/google-chrome-stable --keep-alive
```

If a daemon is already running, `start` leaves it as it is and does not apply the options.
Run `apmcp-daemon restart` to apply them.

### Linux desktop services and headless VMs

On Linux, if `DISPLAY` and `WAYLAND_DISPLAY` are unset (for example when an MCP host runs
as a `systemd --user` service before the compositor starts), the daemon reads graphical
session variables from `systemctl --user show-environment` and probes local Wayland/X11
sockets before launching Chrome. It ignores an imported display whose socket no longer
exists.

If no display server exists (a terminal-only VM), the daemon automatically launches Chrome
with `--headless=new` and `--window-size=1280,800`. Without a D-Bus session bus it also
passes `--password-store=basic`, so Chrome does not wait for a keyring. With a session bus,
Chrome keeps the desktop keyring: cookies that a headed run encrypted with it cannot be
read under the basic store. To sign in
once on a headless VM without a display server, forward port `9223` over SSH
(`ssh -L 9223:localhost:9223 <vm>`), open `chrome://inspect` in local Chrome, inspect the
remote tab, and sign in through DevTools screencast; cookies persist in the VM profile.

The daemon looks for a Chrome binary in the puppeteer cache, then the Playwright cache,
then the system install locations, unless `--chrome-executable` names one. On Linux the
system locations include `/usr/bin/chromium`, `/usr/bin/google-chrome`,
`/usr/bin/google-chrome-stable`, `/opt/google/chrome/chrome`, `/usr/bin/google-chrome-beta`,
and `/snap/bin/chromium`.

## Files and directories

| Path | Contents |
| --- | --- |
| `~/.agentic-playwright-mcp/chrome-profile` | Chrome profile, including cookies and sessions. |
| `~/.agentic-playwright-mcp/tab-groups.json` | Tab group registry. Survives server restarts. |
| `~/.agentic-playwright-mcp/daemon.lock` | Daemon lock file (process id). Shared across runs regardless of `TMPDIR`. |
| `~/.agentic-playwright-mcp/daemon.log` | Chrome daemon log. |
| `~/.agentic-playwright-mcp/refs` | Short-lived persisted snapshot refs. |
| `~/.agentic-playwright-mcp/screenshots` | Screenshots, when `savePath` is omitted. |
| `~/.agentic-playwright-mcp/checkpoints` | Checkpoint manifests, artifacts, and reports. |
| `~/.agentic-playwright-mcp/downloads` | Chrome downloads. |
| `~/.agentic-playwright-mcp/extensions` | Chrome extensions downloaded from the Web Store. |

`APMCP_DATA_DIR` overrides `~/.agentic-playwright-mcp` for the tab group registry, daemon
lock/log files, and persisted refs. The test suites set it to a temporary directory.

Version 1.2.2 and earlier kept the daemon lock and log in the system temp directory.
Without `APMCP_DATA_DIR`, `apmcp-daemon status`, `stop`, and `restart` also find a daemon
that an older release started from there.

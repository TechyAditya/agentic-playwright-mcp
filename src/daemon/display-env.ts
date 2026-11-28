/**
 * Linux graphical-session discovery and Chrome launch argument builder.
 *
 * - On desktop Linux, background services (for example a systemd user service)
 *   often start before the Wayland/X11 compositor exports DISPLAY or
 *   WAYLAND_DISPLAY. Importing those variables from systemd's user environment
 *   (or probing runtime sockets) lets headed Chrome start without wrapper scripts.
 * - On headless Linux VMs with no display server, Chrome automatically falls
 *   back to `--headless=new` unless `--no-headless` was explicitly requested.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const LINUX_DISPLAY_ENV_KEYS = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "XDG_CURRENT_DESKTOP",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "SWAYSOCK",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

const DISPLAY_KEY_SET = new Set<string>(LINUX_DISPLAY_ENV_KEYS);

export interface LinuxDisplayProbe {
  readSystemdUserEnv: () => string | null;
  listDir: (dir: string) => string[];
  isSocket: (filePath: string) => boolean;
  /** Owner uid of a file, or undefined when it cannot be read. */
  ownerUid?: (filePath: string) => number | undefined;
  uid?: number;
}

export interface DisplayEnvResolution {
  env: NodeJS.ProcessEnv;
  hasDisplay: boolean;
  /** A D-Bus session bus is reachable, so Chrome can use the desktop keyring. */
  hasSessionBus: boolean;
  importedVars: string[];
}

const X11_SOCKET_DIR = "/tmp/.X11-unix";

function defaultLinuxDisplayProbe(): LinuxDisplayProbe {
  return {
    readSystemdUserEnv: () => {
      try {
        return execFileSync("systemctl", ["--user", "show-environment"], {
          encoding: "utf-8",
          timeout: 1500,
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch {
        return null;
      }
    },
    listDir: (dir: string) => {
      try {
        return fs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    isSocket: (filePath: string) => {
      try {
        return fs.statSync(filePath).isSocket();
      } catch {
        return false;
      }
    },
    ownerUid: (filePath: string) => {
      try {
        return fs.statSync(filePath).uid;
      } catch {
        return undefined;
      }
    },
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
  };
}

function runtimeDirFor(env: NodeJS.ProcessEnv, probe: LinuxDisplayProbe): string | undefined {
  return env.XDG_RUNTIME_DIR || (probe.uid !== undefined ? `/run/user/${probe.uid}` : undefined);
}

function waylandSocketPath(display: string, runtimeDir: string | undefined): string | undefined {
  if (path.isAbsolute(display)) {
    return display;
  }
  return runtimeDir ? path.join(runtimeDir, display) : undefined;
}

/** Local X11 socket for a DISPLAY such as `:1` or `:1.0`; undefined for remote displays. */
function x11SocketPath(display: string): string | undefined {
  const match = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display);
  return match ? path.join(X11_SOCKET_DIR, `X${match[1]}`) : undefined;
}

/**
 * First local X server socket, preferring servers this user owns.
 * Another user's server (a login greeter, a second seat) rejects our clients.
 */
function findX11Display(probe: LinuxDisplayProbe): string | undefined {
  const sockets = probe
    .listDir(X11_SOCKET_DIR)
    .filter((name) => /^X\d+$/.test(name))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .filter((name) => probe.isSocket(path.join(X11_SOCKET_DIR, name)));
  const owned = sockets.find(
    (name) =>
      probe.uid !== undefined && probe.ownerUid?.(path.join(X11_SOCKET_DIR, name)) === probe.uid,
  );
  const chosen = owned ?? sockets[0];
  return chosen ? `:${chosen.slice(1)}` : undefined;
}

function hasSessionBus(env: NodeJS.ProcessEnv, probe: LinuxDisplayProbe): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS) {
    return true;
  }
  const runtimeDir = runtimeDirFor(env, probe);
  return runtimeDir !== undefined && probe.isSocket(path.join(runtimeDir, "bus"));
}

/**
 * Resolve graphical session variables for spawning Chrome.
 * Never mutates the caller's env object.
 */
export function resolveLinuxDisplayEnv(options?: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  probe?: LinuxDisplayProbe;
}): DisplayEnvResolution {
  const platform = options?.platform ?? process.platform;
  const baseEnv = options?.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv };

  if (platform !== "linux") {
    return { env, hasDisplay: true, hasSessionBus: true, importedVars: [] };
  }

  const probe = options?.probe ?? defaultLinuxDisplayProbe();

  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    return { env, hasDisplay: true, hasSessionBus: hasSessionBus(env, probe), importedVars: [] };
  }

  const importedVars = new Set<string>();
  const importVar = (key: string, value: string) => {
    env[key] = value;
    importedVars.add(key);
  };
  const dropVar = (key: string) => {
    delete env[key];
    importedVars.delete(key);
  };

  const systemdOutput = probe.readSystemdUserEnv();
  if (systemdOutput) {
    for (const rawLine of systemdOutput.split(/\r?\n/)) {
      const eqIndex = rawLine.indexOf("=");
      if (eqIndex <= 0) {
        continue;
      }
      const key = rawLine.slice(0, eqIndex);
      const value = rawLine.slice(eqIndex + 1);
      if (DISPLAY_KEY_SET.has(key) && !env[key] && value) {
        importVar(key, value);
      }
    }
  }

  // systemd keeps a compositor's variables after it exits; a stale value
  // would launch headed Chrome against a missing server.
  const runtimeDir = runtimeDirFor(env, probe);
  if (env.WAYLAND_DISPLAY) {
    const socket = waylandSocketPath(env.WAYLAND_DISPLAY, runtimeDir);
    if (socket && !probe.isSocket(socket)) {
      dropVar("WAYLAND_DISPLAY");
    }
  }
  if (env.DISPLAY) {
    const socket = x11SocketPath(env.DISPLAY);
    if (socket && !probe.isSocket(socket)) {
      dropVar("DISPLAY");
    }
  }

  // Fallback socket detection when systemd user env has not been populated.
  if (!env.WAYLAND_DISPLAY && runtimeDir) {
    const entry = probe
      .listDir(runtimeDir)
      .filter((name) => /^wayland-\d+$/.test(name))
      .sort()
      .find((name) => probe.isSocket(path.join(runtimeDir, name)));
    if (entry) {
      importVar("WAYLAND_DISPLAY", entry);
    }
  }

  if (!env.DISPLAY) {
    const display = findX11Display(probe);
    if (display) {
      importVar("DISPLAY", display);
    }
  }

  // libwayland resolves a relative WAYLAND_DISPLAY against XDG_RUNTIME_DIR.
  if (env.WAYLAND_DISPLAY && !env.XDG_RUNTIME_DIR && runtimeDir) {
    importVar("XDG_RUNTIME_DIR", runtimeDir);
  }

  return {
    env,
    hasDisplay: Boolean(env.DISPLAY || env.WAYLAND_DISPLAY),
    hasSessionBus: hasSessionBus(env, probe),
    importedVars: [...importedVars],
  };
}

/**
 * Decide whether Chrome should launch in headless mode.
 *
 * - `true`: forced headless (`--headless` / `HEADLESS=true`)
 * - `false`: forced headed (`--no-headless` / `HEADLESS=false`)
 * - `undefined`: auto (headless on Linux when no display server is available)
 */
export function shouldUseHeadless(
  headlessConfig: boolean | undefined,
  platform: NodeJS.Platform,
  hasDisplay: boolean,
): boolean {
  if (headlessConfig !== undefined) {
    return headlessConfig;
  }
  return platform === "linux" && !hasDisplay;
}

export interface ChromeLaunchArgsOptions {
  cdpPort: number;
  userDataDir: string;
  downloadDir: string;
  extensionPaths: string[];
  headless: boolean;
  /** Defaults to true, which leaves Chrome's password store on auto-detect. */
  hasSessionBus?: boolean;
  platform?: NodeJS.Platform;
}

/**
 * Build Chrome CLI arguments for headed or headless daemon startup.
 */
export function buildChromeLaunchArgs(options: ChromeLaunchArgsOptions): string[] {
  const platform = options.platform ?? process.platform;
  const args = [
    `--remote-debugging-port=${options.cdpPort}`,
    `--user-data-dir=${options.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];

  if (options.headless) {
    args.push("--headless=new", "--window-size=1280,800");
    if (platform === "linux" && options.hasSessionBus === false) {
      // Without a session bus there is no keyring to wait for. With one, keep
      // the keyring: cookies a headed run encrypted with it (v11) cannot be
      // decrypted under the basic store, and Chrome drops them.
      args.push("--password-store=basic");
    }
  } else {
    args.push("--no-startup-window");
  }

  args.push(
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    `--download-default-directory=${options.downloadDir}`,
    // Stealth: make browser look like a normal user session
    "--disable-blink-features=AutomationControlled", // removes navigator.webdriver=true
    "--disable-features=AutomationControllerForTesting",
    "--disable-infobars", // removes "Chrome is being controlled" bar
    "--disable-automation", // disables automation extension
  );

  if (options.extensionPaths.length > 0) {
    args.push(`--load-extension=${options.extensionPaths.join(",")}`);
  }

  if (options.headless) {
    // Open an initial virtual page so Playwright's default context and the
    // tab-grouper extension have an active window without --no-startup-window.
    args.push("about:blank");
  }

  return args;
}

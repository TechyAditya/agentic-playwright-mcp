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
  uid?: number;
}

export interface DisplayEnvResolution {
  env: NodeJS.ProcessEnv;
  hasDisplay: boolean;
  importedVars: string[];
}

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
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
  };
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
    return { env, hasDisplay: true, importedVars: [] };
  }

  if (env.DISPLAY || env.WAYLAND_DISPLAY) {
    return { env, hasDisplay: true, importedVars: [] };
  }

  const probe = options?.probe ?? defaultLinuxDisplayProbe();
  const importedVars: string[] = [];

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
        env[key] = value;
        importedVars.push(key);
      }
    }
  }

  // Fallback socket detection when systemd user env has not been populated.
  if (!env.WAYLAND_DISPLAY) {
    const runtimeDir =
      env.XDG_RUNTIME_DIR || (probe.uid !== undefined ? `/run/user/${probe.uid}` : undefined);
    if (runtimeDir) {
      const entries = probe
        .listDir(runtimeDir)
        .filter((name) => /^wayland-\d+$/.test(name))
        .sort();
      for (const entry of entries) {
        if (probe.isSocket(path.join(runtimeDir, entry))) {
          env.WAYLAND_DISPLAY = entry;
          importedVars.push("WAYLAND_DISPLAY");
          if (!env.XDG_RUNTIME_DIR) {
            env.XDG_RUNTIME_DIR = runtimeDir;
            importedVars.push("XDG_RUNTIME_DIR");
          }
          break;
        }
      }
    }
  }

  if (!env.DISPLAY && probe.isSocket("/tmp/.X11-unix/X0")) {
    env.DISPLAY = ":0";
    importedVars.push("DISPLAY");
  }

  return {
    env,
    hasDisplay: Boolean(env.DISPLAY || env.WAYLAND_DISPLAY),
    importedVars,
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
    if (platform === "linux") {
      // Avoid hanging on absent D-Bus keyrings (gnome-keyring/kwallet) on
      // terminal-only VMs and keep profile cookies portable across headless runs.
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

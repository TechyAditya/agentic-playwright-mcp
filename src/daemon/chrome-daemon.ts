#!/usr/bin/env node

/**
 * Chrome Daemon - Singleton process that manages Chrome browser
 * Ensures only one Chrome instance runs and optionally keeps it alive
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { resolveExtensions } from "../utils/extension-installer.js";
import { loadUnpackedExtension } from "../browser/chrome-tab-groups.js";
import { getDaemonLockFile, getDaemonLogFile } from "../utils/data-dir.js";
import { acquireDaemonLock, findRunningDaemon, releaseDaemonLock } from "./lock.js";
import {
  buildChromeLaunchArgs,
  resolveLinuxDisplayEnv,
  shouldUseHeadless,
} from "./display-env.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CDP_PORT = 9223; // Use dedicated port to avoid conflicts with existing Chrome
const DEFAULT_CHROME_PROFILE = path.join(os.homedir(), ".agentic-playwright-mcp", "chrome-profile");

interface ChromeDaemonConfig {
  chromeUserDataDir?: string;
  chromeExtensions?: string[];
  chromeExecutable?: string;
  downloadDir?: string;
  keepAlive?: boolean;
  headless?: boolean;
}

/**
 * Chrome executables to try for a platform, in priority order. Entries containing `*` are
 * glob patterns; the newest match wins.
 */
export function chromeCandidatePaths(platform: NodeJS.Platform, homeDir: string): string[] {
  if (platform === "darwin") {
    return [
      // Chrome for Testing locations (prioritized for --load-extension support)
      path.join(homeDir, ".cache/puppeteer/chrome/mac_arm-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
      path.join(homeDir, ".cache/puppeteer/chrome/mac-*/chrome-mac*/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
      path.join(homeDir, "Library/Caches/ms-playwright/chromium-*/chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
      "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      // Chromium and standard Chrome (fallback, may not support --load-extension)
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Comet.app/Contents/MacOS/Comet",
    ];
  }

  if (platform === "linux") {
    return [
      path.join(homeDir, ".cache/puppeteer/chrome/linux-*/chrome-linux*/chrome"),
      path.join(homeDir, ".cache/ms-playwright/chromium-*/chrome-linux/chrome"),
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      // Google's packages install the binary under /opt/google/chrome; distros often ship
      // only a channel-named launcher in /usr/bin (Arch's google-chrome package has no google-chrome)
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome-beta",
      "/opt/google/chrome-beta/chrome",
      "/usr/bin/google-chrome-unstable",
      "/opt/google/chrome-unstable/chrome",
      "/usr/lib/chromium/chromium",
      "/snap/bin/chromium",
    ];
  }

  if (platform === "win32") {
    return [
      path.join(homeDir, ".cache\\puppeteer\\chrome\\win64-*\\chrome-win64\\chrome.exe"),
      path.join(homeDir, ".cache\\ms-playwright\\chromium-*\\chrome-win\\chrome.exe"),
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ];
  }

  return [];
}

export interface ChromeLookup {
  exists: (candidate: string) => boolean;
  glob: (pattern: string) => string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Expand simple `*` path-segment wildcards (such as Puppeteer/Playwright cache
 * paths) using `node:fs` without pulling in external glob/minimatch packages.
 */
export function expandSimpleGlob(pattern: string): string[] {
  const sep = pattern.includes("\\") && !pattern.includes("/") ? "\\" : "/";
  const parts = pattern.split(sep);

  let roots: string[];
  let startIndex: number;
  if (parts[0] === "") {
    roots = [sep];
    startIndex = 1;
  } else if (/^[a-zA-Z]:$/.test(parts[0])) {
    roots = [`${parts[0]}${sep}`];
    startIndex = 1;
  } else {
    roots = ["."];
    startIndex = 0;
  }

  let current = roots;
  for (let i = startIndex; i < parts.length; i += 1) {
    const segment = parts[i];
    if (!segment) {
      continue;
    }
    const next: string[] = [];
    if (segment.includes("*")) {
      const matcher = new RegExp(`^${segment.split("*").map(escapeRegExp).join(".*")}$`);
      for (const dir of current) {
        let entries: string[];
        try {
          entries = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (matcher.test(entry)) {
            next.push(dir === sep ? `${sep}${entry}` : path.join(dir, entry));
          }
        }
      }
    } else {
      for (const dir of current) {
        next.push(dir === sep ? `${sep}${segment}` : path.join(dir, segment));
      }
    }
    current = next;
    if (current.length === 0) {
      break;
    }
  }

  return current.filter((candidate) => fs.existsSync(candidate));
}

/**
 * Return the first candidate that exists. Glob patterns resolve to their newest match.
 */
export function findChromeExecutable(
  candidates: string[],
  lookup: ChromeLookup = { exists: (p) => fs.existsSync(p), glob: (p) => expandSimpleGlob(p) },
): string | null {
  for (const candidate of candidates) {
    if (candidate.includes("*")) {
      const matches = lookup.glob(candidate);
      if (matches.length > 0) {
        // Sort to get latest version
        matches.sort().reverse();
        if (lookup.exists(matches[0])) {
          return matches[0];
        }
      }
    } else if (lookup.exists(candidate)) {
      return candidate;
    }
  }

  return null;
}

class ChromeDaemon {
  private chromeProcess: ChildProcess | null = null;
  private shuttingDown = false;
  private monitorInterval: NodeJS.Timeout | null = null;
  private config: ChromeDaemonConfig;
  private extensionPaths: string[] = [];
  private extensionsLoaded = false;
  private ownsLock = false;

  constructor(config?: ChromeDaemonConfig) {
    this.config = config || {};
  }

  private shouldKeepAlive(): boolean {
    return this.config.keepAlive === true;
  }

  async start() {
    // Check if another daemon is already running (including a legacy 1.2.2 lock)
    // and atomically acquire our lock file so simultaneous starts cannot both win.
    if (this.isDaemonRunning() || !acquireDaemonLock(getDaemonLockFile(), process.pid)) {
      this.log("Daemon already running, exiting");
      process.exit(0);
    }
    this.ownsLock = true;

    // Handle cleanup on exit
    process.on("SIGINT", () => void this.shutdown());
    process.on("SIGTERM", () => void this.shutdown());
    process.on("SIGHUP", () => void this.shutdown());
    process.on("SIGQUIT", () => void this.shutdown());
    process.on("exit", () => this.cleanup());

    // Handle unexpected errors to ensure cleanup
    process.on("uncaughtException", (err) => {
      this.log(`Uncaught exception: ${err.message}`);
      void this.shutdown();
    });
    process.on("unhandledRejection", (reason) => {
      this.log(`Unhandled rejection: ${reason}`);
      void this.shutdown();
    });

    this.log("Chrome daemon started");

    const userDataDir = this.config.chromeUserDataDir || DEFAULT_CHROME_PROFILE;
    this.extensionPaths = await this.prepareExtensionPaths(userDataDir);

    // Start Chrome and keep it alive
    await this.ensureChromeRunning();

    // Monitor Chrome process: restart in keep-alive mode, or exit cleanly if we
    // adopted an existing Chrome instance (no child handle) and it later closes.
    if (this.shouldKeepAlive()) {
      this.monitorInterval = setInterval(() => void this.ensureChromeRunning(), 5000);
    } else if (!this.chromeProcess) {
      this.log("Adopted existing Chrome; daemon will exit once Chrome closes");
      this.monitorInterval = setInterval(() => {
        void this.isChromeReachable().then((reachable) => {
          if (!reachable && !this.chromeProcess) {
            this.log("Adopted Chrome closed; shutting down daemon");
            void this.shutdown();
          }
        });
      }, 5000);
    } else {
      this.log("Keep-alive disabled; daemon will not restart Chrome after exit");
    }
  }

  private isDaemonRunning(): boolean {
    const running = findRunningDaemon();
    return running !== null && running.pid !== process.pid;
  }

  private async ensureChromeRunning() {
    if (this.shuttingDown) {
      return; // Don't start Chrome during shutdown
    }

    if (this.chromeProcess && !this.chromeProcess.killed) {
      return; // Chrome is running
    }

    // On Windows, Chrome's parent process may exit after spawning children.
    // Check if Chrome is actually reachable before restarting.
    if (await this.isChromeReachable()) {
      await this.loadExtensionsViaCDP();
      return;
    }

    this.log("Starting Chrome...");
    await this.startChrome();
    await this.loadExtensionsViaCDP();
  }

  private async prepareExtensionPaths(userDataDir: string): Promise<string[]> {
    const allExtensions = [...(this.config.chromeExtensions || [])];
    const bundledTabGrouper = path.join(__dirname, "..", "..", "extensions", "tab-grouper");
    if (fs.existsSync(bundledTabGrouper) && !allExtensions.some((entry) => entry.includes("tab-grouper"))) {
      allExtensions.push(bundledTabGrouper);
      this.log("Auto-including bundled tab-grouper extension");
    }
    if (allExtensions.length === 0) {
      return [];
    }

    this.enableDeveloperMode(userDataDir);
    try {
      const extensionPaths = await resolveExtensions(allExtensions);
      if (extensionPaths.length > 0) {
        this.log(`Prepared extensions: ${extensionPaths.join(",")}`);
      }
      return extensionPaths;
    } catch (error) {
      this.log(`WARNING: Failed to resolve extensions: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private async loadExtensionsViaCDP(): Promise<void> {
    if (this.extensionsLoaded || this.extensionPaths.length === 0) {
      return;
    }

    let loaded = 0;
    for (const extensionPath of this.extensionPaths) {
      try {
        const extensionId = await loadUnpackedExtension(
          `http://localhost:${CDP_PORT}`,
          extensionPath,
        );
        this.log(`Loaded extension through CDP: ${extensionPath} (${extensionId})`);
        loaded += 1;
      } catch (error) {
        this.log(
          `WARNING: Failed to load extension through CDP: ${extensionPath}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.extensionsLoaded = loaded === this.extensionPaths.length;
  }

  private async isChromeReachable(): Promise<boolean> {
    try {
      const response = await fetch(`http://localhost:${CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Strip automation markers from the browser user agent via CDP.
   * Runs once after Chrome starts to make it look like a normal browser.
   */
  private async applyStealthUserAgent() {
    try {
      const res = await fetch(`http://localhost:${CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      const info = await res.json() as { webSocketDebuggerUrl?: string; "User-Agent"?: string };
      const wsUrl = info.webSocketDebuggerUrl;
      const ua = info["User-Agent"];
      if (!wsUrl || !ua) return;

      // Clean user agent: remove "Headless", "Chrome for Testing", automation markers
      const cleanUa = ua
        .replace(/HeadlessChrome/g, "Chrome")
        .replace(/ Chrome for Testing/g, " Chrome")
        .replace(/ Headless/g, "");

      if (cleanUa === ua) {
        this.log("User agent already clean");
        return;
      }

      // Connect via WebSocket and send CDP command
      const { WebSocket } = await import("ws");
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => {
          ws.send(JSON.stringify({
            id: 1,
            method: "Network.setUserAgentOverride",
            params: { userAgent: cleanUa },
          }));
          // Give it a moment then close
          setTimeout(() => { ws.close(); resolve(); }, 200);
        });
        ws.on("error", reject);
        setTimeout(reject, 3000);
      });
      this.log(`Stealth UA applied: ${cleanUa.substring(0, 80)}...`);
    } catch (err) {
      this.log(`WARNING: Failed to apply stealth UA: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Enable file downloads via CDP Browser.setDownloadBehavior.
   * Chrome's --download-default-directory flag alone isn't sufficient
   * for CDP-controlled browsers — the download behavior must be
   * explicitly set via the protocol.
   */
  private async enableDownloads() {
    const downloadPath = this.config.downloadDir || path.join(os.homedir(), ".agentic-playwright-mcp", "downloads");

    // Ensure the download directory exists
    if (!fs.existsSync(downloadPath)) {
      fs.mkdirSync(downloadPath, { recursive: true });
      this.log(`Created download directory: ${downloadPath}`);
    }

    try {
      const res = await fetch(`http://localhost:${CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      const info = await res.json() as { webSocketDebuggerUrl?: string };
      const wsUrl = info.webSocketDebuggerUrl;
      if (!wsUrl) {
        this.log("WARNING: No webSocketDebuggerUrl — cannot enable downloads");
        return;
      }

      const { WebSocket } = await import("ws");
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.on("open", () => {
          ws.send(JSON.stringify({
            id: 1,
            method: "Browser.setDownloadBehavior",
            params: {
              behavior: "allow",
              downloadPath,
              eventsEnabled: true,
            },
          }));
          setTimeout(() => { ws.close(); resolve(); }, 200);
        });
        ws.on("error", reject);
        setTimeout(reject, 3000);
      });
      this.log(`Downloads enabled → ${downloadPath}`);
    } catch (err) {
      this.log(`WARNING: Failed to enable downloads: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async startChrome() {
    const chromePath = this.config.chromeExecutable || this.findChromePath();
    if (!chromePath) {
      this.log("ERROR: Chrome not found");
      return;
    }

    // Use configured profile or default persistent profile
    const userDataDir = this.config.chromeUserDataDir || DEFAULT_CHROME_PROFILE;

    // Ensure user data directory exists
    if (!fs.existsSync(userDataDir)) {
      fs.mkdirSync(userDataDir, { recursive: true });
      this.log(`Created Chrome profile directory: ${userDataDir}`);
    }

    const display = resolveLinuxDisplayEnv();
    if (display.importedVars.length > 0) {
      this.log(`Imported Linux session env: ${display.importedVars.join(", ")}`);
    }

    const headless = shouldUseHeadless(this.config.headless, process.platform, display.hasDisplay);
    if (headless && this.config.headless === undefined) {
      this.log("No display server detected; launching Chrome in headless mode (--headless=new)");
    } else if (headless) {
      this.log("Launching Chrome in headless mode (--headless=new)");
    }

    const downloadDir =
      this.config.downloadDir || path.join(os.homedir(), ".agentic-playwright-mcp", "downloads");
    const args = buildChromeLaunchArgs({
      cdpPort: CDP_PORT,
      userDataDir,
      downloadDir,
      extensionPaths: this.extensionPaths,
      headless,
      hasSessionBus: display.hasSessionBus,
      platform: process.platform,
    });

    this.chromeProcess = spawn(chromePath, args, {
      detached: true,
      stdio: "ignore",
      env: display.env,
    });

    this.chromeProcess.on("exit", (code) => {
      this.log(`Chrome exited with code ${code}`);
      this.chromeProcess = null;
      this.extensionsLoaded = false;
      if (!this.shuttingDown) {
        if (this.shouldKeepAlive()) {
          this.log("Chrome exited unexpectedly, will restart...");
        } else {
          this.log("Chrome exited; keep-alive disabled, shutting down daemon");
          this.shutdown();
        }
      }
    });

    // Keep the child referenced: without keep-alive nothing else holds the
    // event loop, and the daemon would exit, drop its lock, and orphan Chrome.
    this.log(`Chrome started (PID: ${this.chromeProcess.pid})`);

    // Wait for Chrome to be ready
    for (let i = 0; i < 30; i++) {
      if (this.shuttingDown) {
        this.log("Shutdown requested, aborting Chrome startup wait");
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 500));
      if (await this.isChromeReachable()) {
        this.log("Chrome is ready");
        await this.applyStealthUserAgent();
        await this.enableDownloads();
        return;
      }
    }

    this.log("WARNING: Chrome started but not responding on CDP port");
  }

  private enableDeveloperMode(userDataDir: string) {
    const prefsPath = path.join(userDataDir, "Default", "Preferences");
    const defaultDir = path.join(userDataDir, "Default");

    try {
      // Ensure Default directory exists
      if (!fs.existsSync(defaultDir)) {
        fs.mkdirSync(defaultDir, { recursive: true });
      }

      // Read existing preferences or create new
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Chrome prefs JSON has deeply nested dynamic structure
      let prefs: Record<string, any> = {};
      if (fs.existsSync(prefsPath)) {
        const prefsContent = fs.readFileSync(prefsPath, "utf-8");
        prefs = JSON.parse(prefsContent);
      }

      // Set developer mode for extensions
      if (!prefs.extensions) {
        prefs.extensions = {};
      }
      if (!prefs.extensions.ui) {
        prefs.extensions.ui = {};
      }
      prefs.extensions.ui.developer_mode = true;

      // Write preferences
      fs.writeFileSync(prefsPath, JSON.stringify(prefs, null, 2));
      this.log("Enabled developer mode for extensions");
    } catch (error) {
      this.log(`Warning: Could not enable developer mode: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private findChromePath(): string | null {
    const found = findChromeExecutable(chromeCandidatePaths(process.platform, os.homedir()));
    if (found) {
      this.log(`Found Chrome at: ${found}`);
    }
    return found;
  }

  private async shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    this.log("Shutting down daemon...");

    // Clear the monitoring interval to allow graceful exit
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }

    const child = this.chromeProcess;
    if (child && !child.killed) {
      this.log("Stopping Chrome...");
      if (process.platform !== "win32" && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill();
        }
      } else {
        child.kill();
      }

      // Wait briefly for Chrome to exit so a restart does not race the old process.
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && this.chromeProcess !== null) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    this.cleanup();
    process.exit(0);
  }

  private cleanup() {
    if (!this.ownsLock) {
      return;
    }
    releaseDaemonLock(getDaemonLockFile(), process.pid);
    this.ownsLock = false;
  }

  private log(message: string) {
    const timestamp = new Date().toISOString();
    const logLine = `[${timestamp}] ${message}\n`;

    // Log to console
    console.error(logLine.trim());

    // Log to file. Best-effort: shutdown logs before it stops Chrome, so a
    // failed write must not skip the kill.
    try {
      const logFile = getDaemonLogFile();
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, logLine);
    } catch {
      // Console output above still has the message.
    }
  }
}

// Parse CLI args with commander (only runs if this file is executed directly)
const __selfUrl = import.meta.url;
const __argvUrl = new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;
if (__selfUrl === __argvUrl) {
  const { program } = await import("commander");

  program
    .name("chrome-daemon")
    .description("Chrome daemon process for agentic-playwright-mcp")
    .version("0.1.0")
    .option("--config <json>", "Configuration JSON string")
    .parse();

  const options = program.opts();
  let daemonConfig: ChromeDaemonConfig | undefined;

  if (options.config) {
    try {
      daemonConfig = JSON.parse(options.config);
    } catch (e) {
      console.error('Failed to parse daemon config:', e);
    }
  }

  // Start daemon
  const daemon = new ChromeDaemon(daemonConfig);
  daemon.start();
}

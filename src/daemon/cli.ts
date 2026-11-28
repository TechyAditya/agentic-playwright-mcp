#!/usr/bin/env node

/**
 * Daemon CLI - Manually control Chrome daemon
 */

import { program } from "commander";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addChromeOptions,
  chromeConfigFromOptions,
  type ChromeConfig,
  type ChromeOptionValues,
} from "../chrome-options.js";
import { getDaemonLogFile, getDataDir } from "../utils/data-dir.js";
import { findRunningDaemon } from "./lock.js";

const CDP_PORT = 9223;

const { version } = createRequire(import.meta.url)("../../package.json") as {
  version: string;
};

function getDaemonPid(): number | null {
  return findRunningDaemon()?.pid ?? null;
}

function startDaemon(config: ChromeConfig = {}) {
  const running = getDaemonPid();
  if (running !== null) {
    console.log("Daemon already running (PID:", running + ")");
    console.log("Chrome options apply when the daemon starts. Run 'apmcp-daemon restart' to apply them.");
    return;
  }

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const daemonScript = path.join(__dirname, "chrome-daemon.js");

  const env = process.env.APMCP_DATA_DIR?.trim()
    ? { ...process.env, APMCP_DATA_DIR: getDataDir() }
    : process.env;
  const daemon = spawn("node", [daemonScript, `--config=${JSON.stringify(config)}`], {
    detached: true,
    stdio: "ignore",
    env,
  });

  daemon.unref();
  console.log("Chrome daemon started (PID:", daemon.pid + ")");
  console.log("Log file:", getDaemonLogFile());
}

async function isChromeReachable(): Promise<boolean> {
  try {
    const response = await fetch(`http://localhost:${CDP_PORT}/json/version`, {
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function stopDaemon(): boolean {
  const pid = getDaemonPid();
  if (!pid) {
    console.log("Daemon not running");
    return false;
  }

  try {
    process.kill(pid, "SIGTERM");
    console.log("Daemon stopped (PID:", pid + ")");
    return true;
  } catch (error) {
    console.error("Failed to stop daemon:", error);
    return false;
  }
}

async function waitForDaemonAndChromeStop(timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (findRunningDaemon() === null && !(await isChromeReachable())) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function statusDaemon() {
  const running = findRunningDaemon();
  if (!running) {
    console.log("Status: Not running");
    return;
  }

  console.log("Status: Running");
  console.log("PID:", running.pid);
  console.log("Lock file:", running.lockFile);
  console.log("Log file:", getDaemonLogFile());
}

function showLogs() {
  const logFile = getDaemonLogFile();
  if (!fs.existsSync(logFile)) {
    console.log("No logs found");
    return;
  }

  const logs = fs.readFileSync(logFile, "utf-8");
  console.log(logs);
}

program
  .name("apmcp-daemon")
  .description("Chrome daemon control for agentic-playwright-mcp")
  .version(version);

addChromeOptions(
  program
    .command("start")
    .description("Start the Chrome daemon")
).action((options: ChromeOptionValues) => startDaemon(chromeConfigFromOptions(options)));

program
  .command("stop")
  .description("Stop the Chrome daemon")
  .action(async () => {
    if (stopDaemon()) {
      await waitForDaemonAndChromeStop();
    }
  });

addChromeOptions(
  program
    .command("restart")
    .description("Restart the Chrome daemon")
).action(async (options: ChromeOptionValues) => {
  if (stopDaemon()) {
    await waitForDaemonAndChromeStop();
  }
  startDaemon(chromeConfigFromOptions(options));
});

program
  .command("status")
  .description("Show daemon status")
  .action(statusDaemon);

program
  .command("logs")
  .description("Show daemon logs")
  .action(showLogs);

program.parse();

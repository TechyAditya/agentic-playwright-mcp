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
import { getDaemonLockFile, getDaemonLogFile } from "../utils/data-dir.js";

const { version } = createRequire(import.meta.url)("../../package.json") as {
  version: string;
};

function isDaemonRunning(): boolean {
  const lockFile = getDaemonLockFile();
  if (!fs.existsSync(lockFile)) {
    return false;
  }

  try {
    const pid = parseInt(fs.readFileSync(lockFile, "utf-8").trim());
    process.kill(pid, 0);
    return true;
  } catch {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // Already removed.
    }
    return false;
  }
}

function getDaemonPid(): number | null {
  const lockFile = getDaemonLockFile();
  if (!fs.existsSync(lockFile)) {
    return null;
  }
  return parseInt(fs.readFileSync(lockFile, "utf-8").trim());
}

function startDaemon(config: ChromeConfig = {}) {
  if (isDaemonRunning()) {
    console.log("Daemon already running (PID:", getDaemonPid() + ")");
    console.log("Chrome options apply when the daemon starts. Run 'apmcp-daemon restart' to apply them.");
    return;
  }

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const daemonScript = path.join(__dirname, "chrome-daemon.js");

  const daemon = spawn("node", [daemonScript, `--config=${JSON.stringify(config)}`], {
    detached: true,
    stdio: "ignore",
  });

  daemon.unref();
  console.log("Chrome daemon started (PID:", daemon.pid + ")");
  console.log("Log file:", getDaemonLogFile());
}

function stopDaemon() {
  const pid = getDaemonPid();
  if (!pid) {
    console.log("Daemon not running");
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
    console.log("Daemon stopped (PID:", pid + ")");
  } catch (error) {
    console.error("Failed to stop daemon:", error);
  }
}

function statusDaemon() {
  const pid = getDaemonPid();
  if (!pid) {
    console.log("Status: Not running");
    return;
  }

  console.log("Status: Running");
  console.log("PID:", pid);
  console.log("Lock file:", getDaemonLockFile());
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
  .action(stopDaemon);

addChromeOptions(
  program
    .command("restart")
    .description("Restart the Chrome daemon")
).action((options: ChromeOptionValues) => {
  stopDaemon();
  setTimeout(() => startDaemon(chromeConfigFromOptions(options)), 1000);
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

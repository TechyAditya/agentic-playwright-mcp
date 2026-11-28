/**
 * Daemon manager - Ensures Chrome daemon is running before MCP server starts
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDaemonLockFile } from "../utils/data-dir.js";

const CDP_PORT = 9223; // Use dedicated port to avoid conflicts with existing Chrome

export interface DaemonConfig {
  chromeUserDataDir?: string;
  chromeExtensions?: string[];
  chromeExecutable?: string;
  downloadDir?: string;
  keepAlive?: boolean;
  headless?: boolean;
}

export class DaemonManager {
  /**
   * Ensure daemon is running, start if needed
   */
  static async ensureDaemonRunning(config?: DaemonConfig): Promise<void> {
    // Reuse Chrome if CDP is already reachable (for example across different
    // APMCP_DATA_DIR values or an already-running daemon).
    if (await this.isChromeReachable()) {
      console.error("✓ Chrome already reachable on CDP port");
      return;
    }

    if (this.isDaemonRunning()) {
      console.error("✓ Chrome daemon already running; waiting for CDP...");
    } else {
      console.error("Starting Chrome daemon...");
      await this.startDaemon(config);
    }

    // Wait for Chrome to be ready
    for (let i = 0; i < 60; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (await this.isChromeReachable()) {
        console.error("✓ Chrome daemon ready");
        return;
      }
    }

    throw new Error("Chrome daemon failed to start within 30 seconds");
  }

  private static isDaemonRunning(): boolean {
    const lockFile = getDaemonLockFile();
    if (!fs.existsSync(lockFile)) {
      return false;
    }

    try {
      const pid = parseInt(fs.readFileSync(lockFile, "utf-8").trim());
      // Check if process is still running
      process.kill(pid, 0);
      return true;
    } catch {
      // Process not running, remove stale lock file
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // Already removed by another process.
      }
      return false;
    }
  }

  private static async startDaemon(config?: DaemonConfig): Promise<void> {
    // Find the daemon script path
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const daemonScript = path.join(__dirname, "chrome-daemon.js");

    if (!fs.existsSync(daemonScript)) {
      throw new Error(
        `Daemon script not found: ${daemonScript}\n` +
        "Make sure to run 'npm run build' first"
      );
    }

    // Prepare daemon args with config
    const args = [daemonScript];
    if (config) {
      args.push(`--config=${JSON.stringify(config)}`);
    }

    // Start daemon as detached process
    const daemon = spawn("node", args, {
      detached: true,
      stdio: "ignore",
    });

    daemon.unref();
    console.error(`Chrome daemon started (PID: ${daemon.pid})`);
  }

  private static async isChromeReachable(): Promise<boolean> {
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
   * Get CDP endpoint URL
   */
  static getCdpEndpoint(): string {
    return `http://localhost:${CDP_PORT}`;
  }
}

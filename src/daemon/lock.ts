/**
 * Daemon lock file lookup shared by the daemon, its CLI, and the MCP server.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDaemonLockFile } from "../utils/data-dir.js";

/** Lock path used by 1.2.2 and earlier, before the lock moved to the data directory. */
export function getLegacyDaemonLockFile(): string {
  return path.join(os.tmpdir(), "agentic-playwright-mcp-daemon.lock");
}

/**
 * Whether `pid` is a live chrome-daemon process owned by this user.
 *
 * The lock now lives in a directory that survives reboots, so a stale pid can
 * belong to an unrelated process. On Linux the command line confirms the
 * process is a daemon; elsewhere a live pid is accepted as before.
 */
export function isDaemonProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") {
    return true;
  }
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").includes("chrome-daemon");
  } catch {
    return false;
  }
}

/** Pid recorded in `lockFile` when it names a live daemon. Removes a stale lock. */
export function readDaemonPid(
  lockFile: string,
  checkProcess: (pid: number) => boolean = isDaemonProcess,
): number | null {
  let raw: string;
  try {
    raw = fs.readFileSync(lockFile, "utf-8");
  } catch {
    return null;
  }
  const pid = parseInt(raw.trim(), 10);
  if (checkProcess(pid)) {
    return pid;
  }
  try {
    fs.unlinkSync(lockFile);
  } catch {
    // Already removed by another process.
  }
  return null;
}

/**
 * Atomically acquire `lockFile` for `pid` using exclusive creation (`wx`).
 * Returns false if another live daemon already holds the lock.
 */
export function acquireDaemonLock(
  lockFile: string,
  pid: number = process.pid,
  checkProcess: (candidatePid: number) => boolean = isDaemonProcess,
): boolean {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockFile, String(pid), { flag: "wx" });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw error;
      }
      const owner = readDaemonPid(lockFile, checkProcess);
      if (owner !== null && owner !== pid) {
        return false;
      }
      if (owner === pid) {
        return true;
      }
      // Stale lock was removed by readDaemonPid; retry once.
    }
  }
  return false;
}

/** Remove `lockFile` only if it is still owned by `pid`. */
export function releaseDaemonLock(lockFile: string, pid: number = process.pid): void {
  try {
    const raw = fs.readFileSync(lockFile, "utf-8").trim();
    if (parseInt(raw, 10) !== pid) {
      return;
    }
    fs.unlinkSync(lockFile);
  } catch {
    // Already removed or unreadable.
  }
}

/**
 * Find a running daemon by its lock file.
 *
 * Without `APMCP_DATA_DIR`, also checks the lock that 1.2.2 and earlier wrote
 * to the system temp directory, so that `status`, `stop`, and `restart` still
 * reach a daemon started by an older release.
 */
export function findRunningDaemon(
  env: NodeJS.ProcessEnv = process.env,
): { pid: number; lockFile: string } | null {
  const lockFiles = [getDaemonLockFile(env)];
  if (!env.APMCP_DATA_DIR?.trim()) {
    lockFiles.push(getLegacyDaemonLockFile());
  }
  for (const lockFile of lockFiles) {
    const pid = readDaemonPid(lockFile);
    if (pid !== null) {
      return { pid, lockFile };
    }
  }
  return null;
}

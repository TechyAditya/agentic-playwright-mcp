import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRunningDaemon, isDaemonProcess, readDaemonPid } from "../src/daemon/lock.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "apmcp-lock-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("daemon lock", () => {
  it("rejects invalid pids", () => {
    expect(isDaemonProcess(NaN)).toBe(false);
    expect(isDaemonProcess(0)).toBe(false);
    expect(isDaemonProcess(-1)).toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "treats a live pid that is not a chrome-daemon as stale and removes the lock",
    () => {
      const lockFile = join(dir, "daemon.lock");
      writeFileSync(lockFile, String(process.pid));

      expect(readDaemonPid(lockFile)).toBeNull();
      expect(existsSync(lockFile)).toBe(false);
    },
  );

  it("returns null without a lock file", () => {
    expect(readDaemonPid(join(dir, "missing.lock"))).toBeNull();
  });

  it("checks only the data-dir lock when APMCP_DATA_DIR is set", () => {
    expect(findRunningDaemon({ APMCP_DATA_DIR: dir })).toBeNull();
  });
});

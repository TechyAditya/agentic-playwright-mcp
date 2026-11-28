import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireDaemonLock,
  findRunningDaemon,
  isDaemonProcess,
  readDaemonPid,
  releaseDaemonLock,
} from "../src/daemon/lock.js";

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

  it("acquires the lock atomically and refuses to overwrite a live daemon's lock", () => {
    const lockFile = join(dir, "daemon.lock");
    const livePids = new Set([4242]);

    expect(acquireDaemonLock(lockFile, 4242, (p) => livePids.has(p))).toBe(true);
    expect(readFileSync(lockFile, "utf-8")).toBe("4242");

    // Second daemon starting concurrently must lose without touching the lock.
    expect(acquireDaemonLock(lockFile, 9999, (p) => livePids.has(p))).toBe(false);
    expect(readFileSync(lockFile, "utf-8")).toBe("4242");

    // Releasing with a non-owner pid leaves the live daemon's lock intact.
    releaseDaemonLock(lockFile, 9999);
    expect(existsSync(lockFile)).toBe(true);

    // Once the live daemon dies, a new daemon cleans the stale lock and acquires it.
    livePids.delete(4242);
    expect(acquireDaemonLock(lockFile, 9999, (p) => livePids.has(p))).toBe(true);
    expect(readFileSync(lockFile, "utf-8")).toBe("9999");

    releaseDaemonLock(lockFile, 9999);
    expect(existsSync(lockFile)).toBe(false);
  });
});

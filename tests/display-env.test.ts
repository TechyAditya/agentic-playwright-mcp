import { describe, expect, it } from "vitest";
import {
  buildChromeLaunchArgs,
  resolveLinuxDisplayEnv,
  shouldUseHeadless,
  type LinuxDisplayProbe,
} from "../src/daemon/display-env.js";
import {
  getDaemonLockFile,
  getDaemonLogFile,
  getDataDir,
  getRefsStoreDir,
} from "../src/utils/data-dir.js";

function makeProbe(overrides: Partial<LinuxDisplayProbe> = {}): LinuxDisplayProbe {
  return {
    readSystemdUserEnv: () => null,
    listDir: () => [],
    isSocket: () => false,
    uid: 1000,
    ...overrides,
  };
}

describe("resolveLinuxDisplayEnv", () => {
  it("passes non-Linux environments through without probing", () => {
    let probed = false;
    const res = resolveLinuxDisplayEnv({
      platform: "darwin",
      env: { PATH: "/usr/bin" },
      probe: makeProbe({
        readSystemdUserEnv: () => {
          probed = true;
          return "DISPLAY=:0\n";
        },
      }),
    });

    expect(probed).toBe(false);
    expect(res.hasDisplay).toBe(true);
    expect(res.importedVars).toEqual([]);
  });

  it("keeps existing DISPLAY or WAYLAND_DISPLAY without probing systemd", () => {
    let probed = false;
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      probe: makeProbe({
        readSystemdUserEnv: () => {
          probed = true;
          return "DISPLAY=:0\n";
        },
      }),
    });

    expect(probed).toBe(false);
    expect(res.hasDisplay).toBe(true);
    expect(res.env.WAYLAND_DISPLAY).toBe("wayland-1");
  });

  it("imports graphical vars from systemd user environment when launched from a service", () => {
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
      probe: makeProbe({
        readSystemdUserEnv: () =>
          [
            "PATH=/should/not/overwrite",
            "WAYLAND_DISPLAY=wayland-1",
            "DISPLAY=:0",
            "XDG_CURRENT_DESKTOP=Hyprland",
            "HYPRLAND_INSTANCE_SIGNATURE=abc123",
            "UNRELATED_SECRET=nope",
          ].join("\n"),
        isSocket: (p) => p === "/run/user/1000/wayland-1" || p === "/tmp/.X11-unix/X0",
      }),
    });

    expect(res.hasDisplay).toBe(true);
    expect(res.env.WAYLAND_DISPLAY).toBe("wayland-1");
    expect(res.env.DISPLAY).toBe(":0");
    expect(res.env.HYPRLAND_INSTANCE_SIGNATURE).toBe("abc123");
    expect(res.env.PATH).toBe("/usr/bin");
    expect(res.env.UNRELATED_SECRET).toBeUndefined();
    expect(res.importedVars).toContain("WAYLAND_DISPLAY");
  });

  it("falls back to Wayland/X11 sockets when systemd user env lacks them", () => {
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      probe: makeProbe({
        listDir: (dir) =>
          dir === "/run/user/1000"
            ? ["bus", "wayland-0", "wayland-1"]
            : dir === "/tmp/.X11-unix"
              ? ["X0"]
              : [],
        isSocket: (p) => p === "/run/user/1000/wayland-1" || p === "/tmp/.X11-unix/X0",
      }),
    });

    expect(res.hasDisplay).toBe(true);
    expect(res.env.WAYLAND_DISPLAY).toBe("wayland-1");
    expect(res.env.DISPLAY).toBe(":0");
  });

  it("drops systemd display vars whose sockets are gone and falls back to headless", () => {
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      probe: makeProbe({
        readSystemdUserEnv: () => "WAYLAND_DISPLAY=wayland-1\nDISPLAY=:1\n",
      }),
    });

    expect(res.hasDisplay).toBe(false);
    expect(res.env.WAYLAND_DISPLAY).toBeUndefined();
    expect(res.env.DISPLAY).toBeUndefined();
    expect(res.importedVars).toEqual([]);
  });

  it("prefers an X server this user owns over another user's :0", () => {
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: {},
      probe: makeProbe({
        listDir: (dir) => (dir === "/tmp/.X11-unix" ? ["X0", "X10", "X2"] : []),
        isSocket: (p) => p.startsWith("/tmp/.X11-unix/X"),
        ownerUid: (p) => (p === "/tmp/.X11-unix/X2" ? 1000 : 120),
      }),
    });

    expect(res.env.DISPLAY).toBe(":2");
  });

  it("sets XDG_RUNTIME_DIR when importing a relative WAYLAND_DISPLAY without one", () => {
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: {},
      probe: makeProbe({
        readSystemdUserEnv: () => "WAYLAND_DISPLAY=wayland-1\n",
        isSocket: (p) => p === "/run/user/1000/wayland-1",
      }),
    });

    expect(res.env.WAYLAND_DISPLAY).toBe("wayland-1");
    expect(res.env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(res.importedVars).toContain("XDG_RUNTIME_DIR");
  });

  it("detects the D-Bus session bus from the env or the runtime socket", () => {
    const fromEnv = resolveLinuxDisplayEnv({
      platform: "linux",
      env: { DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
      probe: makeProbe(),
    });
    const fromSocket = resolveLinuxDisplayEnv({
      platform: "linux",
      env: {},
      probe: makeProbe({ isSocket: (p) => p === "/run/user/1000/bus" }),
    });
    const none = resolveLinuxDisplayEnv({ platform: "linux", env: {}, probe: makeProbe() });

    expect(fromEnv.hasSessionBus).toBe(true);
    expect(fromSocket.hasSessionBus).toBe(true);
    expect(none.hasSessionBus).toBe(false);
  });

  it("reports hasDisplay=false on a terminal-only Linux VM with no display server", () => {
    const res = resolveLinuxDisplayEnv({
      platform: "linux",
      env: { PATH: "/usr/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
      probe: makeProbe({
        readSystemdUserEnv: () => "PATH=/usr/bin\nLANG=en_US.UTF-8\n",
      }),
    });

    expect(res.hasDisplay).toBe(false);
    expect(res.importedVars).toEqual([]);
  });
});

describe("shouldUseHeadless", () => {
  it("auto-selects headless on Linux when no display is available", () => {
    expect(shouldUseHeadless(undefined, "linux", false)).toBe(true);
    expect(shouldUseHeadless(undefined, "linux", true)).toBe(false);
    expect(shouldUseHeadless(undefined, "darwin", false)).toBe(false);
  });

  it("honors explicit true or false overrides regardless of display detection", () => {
    expect(shouldUseHeadless(true, "linux", true)).toBe(true);
    expect(shouldUseHeadless(true, "darwin", true)).toBe(true);
    expect(shouldUseHeadless(false, "linux", false)).toBe(false);
  });
});

describe("buildChromeLaunchArgs", () => {
  it("uses --headless=new, window size, basic password store without a session bus, and about:blank when headless", () => {
    const args = buildChromeLaunchArgs({
      cdpPort: 9223,
      userDataDir: "/tmp/profile",
      downloadDir: "/tmp/downloads",
      extensionPaths: ["/ext/tab-grouper"],
      headless: true,
      hasSessionBus: false,
      platform: "linux",
    });

    expect(args).toContain("--headless=new");
    expect(args).toContain("--window-size=1280,800");
    expect(args).toContain("--password-store=basic");
    expect(args).not.toContain("--no-startup-window");
    expect(args[args.length - 1]).toBe("about:blank");
    expect(args).toContain("--load-extension=/ext/tab-grouper");
  });

  it("keeps the desktop keyring when headless with a session bus", () => {
    const args = buildChromeLaunchArgs({
      cdpPort: 9223,
      userDataDir: "/tmp/profile",
      downloadDir: "/tmp/downloads",
      extensionPaths: [],
      headless: true,
      hasSessionBus: true,
      platform: "linux",
    });

    expect(args).toContain("--headless=new");
    expect(args).not.toContain("--password-store=basic");
  });

  it("uses --no-startup-window and omits headless flags when headed", () => {
    const args = buildChromeLaunchArgs({
      cdpPort: 9223,
      userDataDir: "/tmp/profile",
      downloadDir: "/tmp/downloads",
      extensionPaths: [],
      headless: false,
      platform: "linux",
    });

    expect(args).toContain("--no-startup-window");
    expect(args).not.toContain("--headless=new");
    expect(args).not.toContain("--password-store=basic");
    expect(args[args.length - 1]).not.toBe("about:blank");
  });
});

describe("data-dir paths", () => {
  it("stores daemon lock, log, and refs inside ~/.agentic-playwright-mcp by default", () => {
    expect(getDataDir({}, "/home/tester")).toBe("/home/tester/.agentic-playwright-mcp");
    expect(getDaemonLockFile({}, "/home/tester")).toBe("/home/tester/.agentic-playwright-mcp/daemon.lock");
    expect(getDaemonLogFile({}, "/home/tester")).toBe("/home/tester/.agentic-playwright-mcp/daemon.log");
    expect(getRefsStoreDir({}, "/home/tester")).toBe("/home/tester/.agentic-playwright-mcp/refs");
  });

  it("respects APMCP_DATA_DIR override regardless of TMPDIR and resolves relative paths", () => {
    const env = { APMCP_DATA_DIR: "/var/tmp/custom-apmcp", TMPDIR: "/tmp/ephemeral-run-1" };
    expect(getDaemonLockFile(env, "/home/tester")).toBe("/var/tmp/custom-apmcp/daemon.lock");
    expect(getDaemonLogFile(env, "/home/tester")).toBe("/var/tmp/custom-apmcp/daemon.log");
    expect(getRefsStoreDir(env, "/home/tester")).toBe("/var/tmp/custom-apmcp/refs");

    const rel = getDataDir({ APMCP_DATA_DIR: "./relative-apmcp-dir" }, "/home/tester");
    expect(rel.startsWith("/")).toBe(true);
    expect(rel.endsWith("/relative-apmcp-dir")).toBe(true);
  });
});

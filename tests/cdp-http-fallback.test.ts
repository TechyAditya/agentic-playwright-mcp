import { beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { normalizeCdpHttpBase } from "../src/browser/cdp-http.js";

const dataDir = process.env.APMCP_DATA_DIR!;
const registryPath = join(dataDir, "tab-groups.json");
const lockPath = `${registryPath}.lock`;

beforeEach(() => {
  rmSync(registryPath, { force: true });
  rmSync(lockPath, { force: true });
  vi.resetModules();
  vi.clearAllMocks();
});

describe("normalizeCdpHttpBase", () => {
  it("normalizes http, ws, and devtools URLs to the CDP HTTP base", () => {
    expect(normalizeCdpHttpBase("http://localhost:9223/")).toBe("http://localhost:9223");
    expect(normalizeCdpHttpBase("ws://localhost:9223/devtools/browser/abc")).toBe(
      "http://localhost:9223",
    );
    expect(normalizeCdpHttpBase("wss://host:9223/cdp")).toBe("https://host:9223");
  });
});

describe("HTTP CDP fallback when Playwright connectOverCDP is blocked", () => {
  it("lists and closes a hung tab through HTTP CDP without killing Chrome", async () => {
    const httpTargets = [
      { targetId: "STUCK123", title: "Frozen page", url: "https://stuck.example", type: "page" as const },
      { targetId: "HEALTHY9", title: "Good tab", url: "https://good.example", type: "page" as const },
    ];
    const closeHttp = vi.fn(async (_cdpUrl: string, targetId: string) => {
      const idx = httpTargets.findIndex((t) => t.targetId === targetId);
      if (idx >= 0) {
        httpTargets.splice(idx, 1);
      }
    });

    vi.doMock("../src/browser/pw-session.js", () => ({
      listPagesViaPlaywright: vi.fn(async () => {
        throw new Error("browserType.connectOverCDP: Timeout 9000ms exceeded");
      }),
      createPageViaPlaywright: vi.fn(),
      closePageByTargetIdViaPlaywright: vi.fn(async () => {
        throw new Error("browserType.connectOverCDP: Timeout 9000ms exceeded");
      }),
      focusPageByTargetIdViaPlaywright: vi.fn(),
      getPageForTargetId: vi.fn(),
      ensurePageState: vi.fn(),
    }));

    vi.doMock("../src/browser/cdp-http.js", () => ({
      listPageTargetsViaHttpCdp: vi.fn(async () => [...httpTargets]),
      closeTargetViaHttpCdp: closeHttp,
    }));

    vi.doMock("../src/browser/chrome-tab-groups.js", () => ({
      isTabGrouperAvailable: vi.fn(async () => false),
      createTabViaExtension: vi.fn(),
      closeTabViaExtension: vi.fn(),
      groupTabsVisually: vi.fn(),
      ungroupTabsVisually: vi.fn(),
      listVisualTabGroups: vi.fn(async () => []),
      listVisualTabs: vi.fn(async () => []),
    }));

    const { registerBrowserTabsTool } = await import("../src/mcp/tools/tabs.js");
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<string>>();
    registerBrowserTabsTool(
      (name, _desc, _schema, handler) => {
        handlers.set(name, handler);
      },
      { cdpEndpoint: "http://localhost:9223" },
    );

    const tabsHandler = handlers.get("browser_tabs")!;

    const listed = await tabsHandler({ action: "list" });
    expect(listed).toContain("STUCK123");
    expect(listed).toContain("https://stuck.example");
    expect(listed).toContain("by targetId, not index");

    await expect(tabsHandler({ action: "close", index: 0 })).rejects.toThrow(/Pass targetId/);
    expect(closeHttp).not.toHaveBeenCalled();

    const closed = await tabsHandler({ action: "close", targetId: "STUCK123" });
    expect(closed).toContain("STUCK123");
    expect(closeHttp).toHaveBeenCalledWith("http://localhost:9223", "STUCK123");
    expect(httpTargets.map((t) => t.targetId)).toEqual(["HEALTHY9"]);
  });

  it("closes a hung tab via browser_close HTTP CDP fallback when targetId is given", async () => {
    const closeHttp = vi.fn(async () => {});

    vi.doMock("../src/browser/pw-tools-snapshot.js", () => ({
      closePageViaPlaywright: vi.fn(async () => {
        throw new Error("browserType.connectOverCDP: Timeout 9000ms exceeded");
      }),
      findInSnapshotViaPlaywright: vi.fn(),
      navigateHistoryViaPlaywright: vi.fn(),
      resizeViewportViaPlaywright: vi.fn(),
    }));

    vi.doMock("../src/browser/cdp-http.js", () => ({
      closeTargetViaHttpCdp: closeHttp,
    }));

    const { registerBrowserPageTools } = await import("../src/mcp/tools/page-tools.js");
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    registerBrowserPageTools(
      (name, _desc, _schema, handler) => {
        handlers.set(name, handler);
      },
      { cdpEndpoint: "http://localhost:9223" },
    );

    const closeHandler = handlers.get("browser_close")!;
    const result = await closeHandler({ targetId: "STUCK123" });

    expect(result).toBe("**Closed** tab");
    expect(closeHttp).toHaveBeenCalledWith("http://localhost:9223", "STUCK123");
  });
});

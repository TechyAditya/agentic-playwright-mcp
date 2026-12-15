import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { STEALTH_SCRIPT } from "../src/browser/stealth.js";

interface FakePermissionStatus extends EventTarget {
  name: string;
  readonly state: PermissionState;
  onchange: ((this: PermissionStatus, ev: Event) => unknown) | null;
}

function createStealthContext(options: {
  notificationPermission: NotificationPermission;
  nativeQueryState: PermissionState;
}) {
  class FakePermissionStatusImpl extends EventTarget {
    name: string;
    #state: PermissionState;
    onchange: ((this: PermissionStatus, ev: Event) => unknown) | null = null;

    constructor(name: string, state: PermissionState) {
      super();
      this.name = name;
      this.#state = state;
    }

    get state(): PermissionState {
      return this.#state;
    }
  }

  const createdStatuses: FakePermissionStatusImpl[] = [];

  class FakePermissions {
    query(parameters: { name?: string } | null | undefined): Promise<FakePermissionStatus> {
      if (!parameters || typeof parameters.name !== "string") {
        return Promise.reject(new TypeError("Failed to execute 'query' on 'Permissions'"));
      }
      const status = new FakePermissionStatusImpl(parameters.name, options.nativeQueryState);
      createdStatuses.push(status);
      return Promise.resolve(status);
    }
  }

  const permissions = new FakePermissions();
  const navigatorObj = {
    webdriver: true,
    plugins: { length: 0 },
    languages: [],
    permissions,
  };
  const ElementCtor = { prototype: {} };

  const sandbox: Record<string, unknown> = {
    navigator: navigatorObj,
    Permissions: FakePermissions,
    PermissionStatus: FakePermissionStatusImpl,
    Notification: { permission: options.notificationPermission },
    Element: ElementCtor,
    Event,
    EventTarget,
    Promise,
  };
  sandbox.window = sandbox;

  const context = vm.createContext(sandbox);
  vm.runInContext(STEALTH_SCRIPT, context);

  return {
    sandbox,
    permissions,
    createdStatuses,
    FakePermissionStatusImpl,
  };
}

describe("STEALTH_SCRIPT permissions.query patch", () => {
  it("preserves the real PermissionStatus EventTarget when Notification.permission is default", async () => {
    const { permissions, FakePermissionStatusImpl } = createStealthContext({
      notificationPermission: "default",
      nativeQueryState: "prompt",
    });

    const status = await permissions.query({ name: "notifications" });

    expect(status).toBeInstanceOf(FakePermissionStatusImpl);
    expect(status).toBeInstanceOf(EventTarget);
    expect(status.state).toBe("prompt");
    expect(typeof status.addEventListener).toBe("function");

    let fired = 0;
    const onChange = () => {
      fired += 1;
    };
    status.addEventListener("change", onChange);
    status.dispatchEvent(new Event("change"));
    status.removeEventListener("change", onChange);
    status.dispatchEvent(new Event("change"));
    expect(fired).toBe(1);
  });

  it("reconciles the headless denied/prompt mismatch without dropping EventTarget", async () => {
    const { permissions, FakePermissionStatusImpl } = createStealthContext({
      notificationPermission: "denied",
      nativeQueryState: "prompt",
    });

    const status = await permissions.query({ name: "notifications" });

    expect(status).toBeInstanceOf(FakePermissionStatusImpl);
    expect(status).toBeInstanceOf(EventTarget);
    expect(status.state).toBe("denied");

    let fired = false;
    status.addEventListener("change", () => {
      fired = true;
    });
    status.dispatchEvent(new Event("change"));
    expect(fired).toBe(true);
  });

  it("passes non-notification queries and invalid parameters through to native query", async () => {
    const { permissions, FakePermissionStatusImpl } = createStealthContext({
      notificationPermission: "denied",
      nativeQueryState: "prompt",
    });

    const geo = await permissions.query({ name: "geolocation" });
    expect(geo).toBeInstanceOf(FakePermissionStatusImpl);
    expect(geo.state).toBe("prompt");

    await expect(permissions.query(undefined)).rejects.toThrow(TypeError);
  });

  it("keeps Permissions.prototype.query.toString looking native", () => {
    const { sandbox } = createStealthContext({
      notificationPermission: "default",
      nativeQueryState: "prompt",
    });

    const queryFn = (sandbox.Permissions as { prototype: { query: () => unknown } }).prototype.query;
    expect(queryFn.toString()).toBe("function query() { [native code] }");
  });
});

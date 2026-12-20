import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { deletePushSubscription, getPushPublicKey, savePushSubscription } from "@/client/lib/api";
import { syncPushSubscription, unregisterPushSubscription } from "@/client/lib/push-notifications";

vi.mock("@/client/lib/api", () => ({
  getPushPublicKey: vi.fn(),
  savePushSubscription: vi.fn(),
  deletePushSubscription: vi.fn(),
}));

const mockedGetPushPublicKey = vi.mocked(getPushPublicKey);
const mockedSavePushSubscription = vi.mocked(savePushSubscription);
const mockedDeletePushSubscription = vi.mocked(deletePushSubscription);
const originalNotification = globalThis.Notification;
const originalServiceWorker = navigator.serviceWorker;
const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
const originalPushManager = globalThis.PushManager;
const originalServiceWorkerRegistration = globalThis.ServiceWorkerRegistration;

function installPushCapableBrowser(permission: NotificationPermission = "default"): {
  subscribe: ReturnType<typeof vi.fn>;
  getSubscription: ReturnType<typeof vi.fn>;
  requestPermission: ReturnType<typeof vi.fn>;
  getRegistration: ReturnType<typeof vi.fn>;
  requestLock: ReturnType<typeof vi.fn>;
  registration: {
    scope: string;
    active: { state: string };
    pushManager: { getSubscription: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };
  };
} {
  const subscribe = vi.fn().mockResolvedValue({
    endpoint: "https://push.example/subscription",
    toJSON: () => ({
      endpoint: "https://push.example/subscription",
      expirationTime: null,
      keys: {
        p256dh: "p256dh-key",
        auth: "auth-key",
      },
    }),
  });
  const getSubscription = vi.fn().mockResolvedValue(null);
  class MockNotification {
    static permission: NotificationPermission = permission;
    static requestPermission = vi.fn().mockImplementation(async () => {
      MockNotification.permission = "granted";
      return "granted";
    });
  }

  const requestPermission = MockNotification.requestPermission;

  class MockPushManager {}
  class MockServiceWorkerRegistration {}
  Object.defineProperty(MockServiceWorkerRegistration.prototype, "showNotification", {
    configurable: true,
    value: vi.fn(),
  });

  globalThis.Notification = MockNotification as unknown as typeof Notification;
  globalThis.PushManager = MockPushManager as unknown as typeof PushManager;
  globalThis.ServiceWorkerRegistration =
    MockServiceWorkerRegistration as unknown as typeof ServiceWorkerRegistration;
  const base = window.__BATTY_BASE_URL__ ?? "/";
  const registration = {
    scope: new URL(base === "/" ? "/" : `${base}/`, window.location.origin).href,
    active: { state: "activated" },
    pushManager: { getSubscription, subscribe },
  };
  const getRegistration = vi.fn().mockResolvedValue(registration);
  const locks = new Map<string, Promise<unknown>>();
  const requestLock = vi.fn((name: string, operation: () => Promise<unknown>) => {
    const next = (locks.get(name) ?? Promise.resolve()).then(operation);
    locks.set(
      name,
      next.catch(() => {}),
    );
    return next;
  });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: requestLock },
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration },
  });

  return {
    subscribe,
    getSubscription,
    requestPermission,
    getRegistration,
    requestLock,
    registration,
  };
}

beforeEach(() => {
  delete window.__BATTY_BASE_URL__;
  vi.clearAllMocks();
  mockedGetPushPublicKey.mockResolvedValue({ publicKey: "AQID" });
  mockedSavePushSubscription.mockResolvedValue({ ok: true });
  mockedDeletePushSubscription.mockResolvedValue({ ok: true });
});

afterEach(() => {
  if (originalNotification) {
    globalThis.Notification = originalNotification;
  } else {
    Reflect.deleteProperty(globalThis, "Notification");
  }
  if (originalPushManager) {
    globalThis.PushManager = originalPushManager;
  } else {
    Reflect.deleteProperty(globalThis, "PushManager");
  }
  if (originalServiceWorkerRegistration) {
    globalThis.ServiceWorkerRegistration = originalServiceWorkerRegistration;
  } else {
    Reflect.deleteProperty(globalThis, "ServiceWorkerRegistration");
  }
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: originalServiceWorker,
  });
  if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
  else Reflect.deleteProperty(navigator, "locks");
  delete window.__BATTY_BASE_URL__;
  vi.restoreAllMocks();
});

describe("unregisterPushSubscription", () => {
  it("removes the device from the server before unsubscribing locally", async () => {
    const browser = installPushCapableBrowser("granted");
    const unsubscribe = vi.fn(async () => {
      expect(mockedDeletePushSubscription).toHaveBeenCalledWith("https://push.example/device");
      return true;
    });
    browser.getSubscription.mockResolvedValue({
      endpoint: "https://push.example/device",
      unsubscribe,
    });
    await unregisterPushSubscription();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("waits for an in-flight registration before removing the device", async () => {
    const browser = installPushCapableBrowser("granted");
    const unsubscribe = vi.fn().mockResolvedValue(true);
    browser.getSubscription.mockResolvedValue({
      endpoint: "https://push.example/device",
      options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer },
      toJSON: () => ({ endpoint: "https://push.example/device" }),
      unsubscribe,
    });
    let complete!: (value: { ok: true }) => void;
    mockedSavePushSubscription.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    const sync = syncPushSubscription(false);
    await vi.waitFor(() => expect(mockedSavePushSubscription).toHaveBeenCalled());
    const removal = unregisterPushSubscription();
    expect(unsubscribe).not.toHaveBeenCalled();
    complete({ ok: true });
    await Promise.all([sync, removal]);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("syncPushSubscription", () => {
  it("uses this installation's registration rather than an ancestor's ready worker", async () => {
    window.__BATTY_BASE_URL__ = "/nested/app";
    const browser = installPushCapableBrowser("granted");
    await expect(syncPushSubscription(false)).resolves.toBe(true);
    expect(browser.getRegistration).toHaveBeenCalledWith(
      new URL("/nested/app/", window.location.origin).href,
    );
  });

  it("never subscribes or unsubscribes the root registration for a nested installation", async () => {
    window.__BATTY_BASE_URL__ = "/batty";
    const browser = installPushCapableBrowser("granted");
    browser.registration.scope = new URL("/", window.location.origin).href;
    await expect(syncPushSubscription(false)).resolves.toBe(false);
    await unregisterPushSubscription();
    expect(browser.getSubscription).not.toHaveBeenCalled();
    expect(browser.subscribe).not.toHaveBeenCalled();
    expect(mockedDeletePushSubscription).not.toHaveBeenCalled();
  });

  it("waits for its own worker to activate rather than using a different ready registration", async () => {
    window.__BATTY_BASE_URL__ = "/batty-safe";
    const browser = installPushCapableBrowser("granted");
    const worker = new EventTarget() as EventTarget & { state: string };
    worker.state = "installing";
    browser.getRegistration.mockResolvedValue({
      ...browser.registration,
      active: null,
      installing: worker,
    });
    const sync = syncPushSubscription(false);
    await vi.waitFor(() => expect(browser.getRegistration).toHaveBeenCalled());
    expect(browser.subscribe).not.toHaveBeenCalled();
    worker.state = "activated";
    worker.dispatchEvent(new Event("statechange"));
    await expect(sync).resolves.toBe(true);
  });

  it("requests permission and saves a new subscription", async () => {
    const browser = installPushCapableBrowser();

    await expect(syncPushSubscription(true)).resolves.toBe(true);
    expect(browser.requestPermission).toHaveBeenCalledTimes(1);
    expect(browser.subscribe).toHaveBeenCalledTimes(1);
    expect(mockedSavePushSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: "https://push.example/subscription" }),
      false,
    );
  });

  it("reuses a browser subscription with the current VAPID key", async () => {
    const browser = installPushCapableBrowser("granted");
    const unsubscribe = vi.fn();
    const endpoint = "https://push.example/device";
    browser.getSubscription.mockResolvedValue({
      endpoint,
      options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer },
      toJSON: () => ({ endpoint }),
      unsubscribe,
    });

    await expect(syncPushSubscription(false)).resolves.toBe(true);
    expect(mockedSavePushSubscription).toHaveBeenCalledWith({ endpoint }, true);
    expect(browser.subscribe).not.toHaveBeenCalled();
    expect(mockedDeletePushSubscription).not.toHaveBeenCalled();
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("retires the old endpoint and saves a subscription made with the current key", async () => {
    const browser = installPushCapableBrowser("granted");
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const endpoint = "https://push.example/old";
    browser.getSubscription.mockResolvedValue({
      endpoint,
      options: { applicationServerKey: Uint8Array.of(1, 2, 4).buffer },
      unsubscribe,
    });

    await expect(syncPushSubscription(false)).resolves.toBe(true);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(mockedDeletePushSubscription).toHaveBeenCalledWith(endpoint);
    expect(browser.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: Uint8Array.of(1, 2, 3).buffer,
    });
    expect(mockedSavePushSubscription).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ endpoint: "https://push.example/subscription" }),
      false,
    );
  });

  it("replaces a retired subscription even if its key still matches, without prompting", async () => {
    const browser = installPushCapableBrowser("granted");
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const endpoint = "https://push.example/retired";
    browser.getSubscription.mockResolvedValue({
      endpoint,
      options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer },
      toJSON: () => ({ endpoint }),
      unsubscribe,
    });
    mockedSavePushSubscription.mockResolvedValueOnce({ ok: false });

    await expect(syncPushSubscription(false)).resolves.toBe(true);
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(browser.subscribe).toHaveBeenCalledOnce();
    expect(browser.requestPermission).not.toHaveBeenCalled();
    expect(mockedSavePushSubscription.mock.calls).toEqual([
      [{ endpoint }, true],
      [expect.objectContaining({ endpoint: "https://push.example/subscription" }), false],
    ]);
  });

  it("does not mistake another tab's in-flight registration for a retired subscription", async () => {
    const browser = installPushCapableBrowser("granted");
    const unsubscribe = vi.fn().mockResolvedValue(true);
    const endpoint = "https://push.example/device";
    const subscription = {
      endpoint,
      options: { applicationServerKey: Uint8Array.of(1, 2, 3).buffer },
      toJSON: () => ({ endpoint }),
      unsubscribe,
    };
    browser.subscribe.mockImplementation(async () => {
      browser.getSubscription.mockResolvedValue(subscription);
      return subscription;
    });
    let saved = false;
    const commit = Promise.withResolvers<void>();
    mockedSavePushSubscription.mockImplementation(async (_, existingOnly) => {
      if (existingOnly) return { ok: saved };
      await commit.promise;
      saved = true;
      return { ok: true };
    });

    vi.resetModules();
    const secondTab = await import("@/client/lib/push-notifications");
    const first = syncPushSubscription(false);
    await vi.waitFor(() =>
      expect(mockedSavePushSubscription).toHaveBeenCalledWith({ endpoint }, false),
    );
    const second = secondTab.syncPushSubscription(false);
    expect(browser.requestLock).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(mockedSavePushSubscription).toHaveBeenCalledOnce();
    commit.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(mockedSavePushSubscription).toHaveBeenLastCalledWith({ endpoint }, true);
    expect(browser.subscribe).toHaveBeenCalledOnce();
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("removes the server subscription when permission is not granted", async () => {
    const browser = installPushCapableBrowser("denied");
    browser.getSubscription.mockResolvedValue({ endpoint: "https://push.example/subscription" });

    await expect(syncPushSubscription(false)).resolves.toBe(false);
    expect(mockedDeletePushSubscription).toHaveBeenCalledWith("https://push.example/subscription");
  });
});

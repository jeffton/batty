import fs from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { Agent } from "node:https";
import path from "node:path";
import * as webpush from "web-push";
import { iconPath } from "@/shared/appearance";
import { appBasePath } from "./app-shell";
import { PushForeground } from "./push-foreground";
import { Wellbeing, type DeferredPush, type PushMode } from "./wellbeing";
import {
  buildAgentCompletionNotificationContent,
  latestAssistantMessage,
  suppressAgentCompletionNotification,
  type NotificationSession,
} from "@/shared/agent-notification";
import type { AppConfig } from "./config";

interface StoredPushSubscription {
  revision?: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  expirationTime: number | null;
  createdAt: number;
  updatedAt: number;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

interface PersistedSubscriptions {
  subscriptions: StoredPushSubscription[];
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  tag: string;
  icon: string;
  badge: string;
  data: {
    url: string;
    sessionId: string;
    workspaceId?: string;
  };
}

function isBase64Url(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value);
}

function isPushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    // Restrict delivery to browser push providers rather than arbitrary HTTPS hosts.
    // Apple documents any subdomain: https://webkit.org/blog/12945/meet-web-push/
    return (
      url.protocol === "https:" &&
      url.port === "" &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      (url.hostname === "fcm.googleapis.com" ||
        url.hostname === "updates.push.services.mozilla.com" ||
        /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+push\.apple\.com$/.test(url.hostname))
    );
  } catch {
    return false;
  }
}

function isSubscription(candidate: unknown): candidate is StoredPushSubscription {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }

  const subscription = candidate as StoredPushSubscription;
  return (
    typeof subscription.endpoint === "string" &&
    isPushEndpoint(subscription.endpoint) &&
    typeof subscription.keys?.p256dh === "string" &&
    typeof subscription.keys?.auth === "string" &&
    isBase64Url(subscription.keys.p256dh) &&
    isBase64Url(subscription.keys.auth) &&
    (typeof subscription.expirationTime === "number" || subscription.expirationTime === null) &&
    typeof subscription.createdAt === "number" &&
    typeof subscription.updatedAt === "number"
  );
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const content = await fs.readFile(filePath, "utf8");
    return JSON.parse(content) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function toStoredPushSubscription(
  subscription: PushSubscriptionJSON,
  now = Date.now(),
): StoredPushSubscription {
  if (
    typeof subscription.endpoint !== "string" ||
    !isPushEndpoint(subscription.endpoint) ||
    typeof subscription.keys?.p256dh !== "string" ||
    typeof subscription.keys?.auth !== "string" ||
    !isBase64Url(subscription.keys.p256dh) ||
    !isBase64Url(subscription.keys.auth)
  ) {
    throw new Error("Invalid push subscription");
  }

  return {
    revision: randomUUID(),
    endpoint: subscription.endpoint,
    keys: {
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
    },
    expirationTime:
      typeof subscription.expirationTime === "number" ? subscription.expirationTime : null,
    createdAt: now,
    updatedAt: now,
  };
}

function toWebPushSubscription(subscription: StoredPushSubscription): webpush.PushSubscription {
  return {
    // Use the same URL normalization as endpoint validation.
    endpoint: new URL(subscription.endpoint).href,
    expirationTime: subscription.expirationTime,
    keys: subscription.keys,
  };
}

function isInvalidSubscriptionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Unsupported characters set");
}

function isFcmKeyMismatch(endpoint: string, error: unknown): boolean {
  return (
    new URL(endpoint).hostname === "fcm.googleapis.com" &&
    !!error &&
    typeof error === "object" &&
    "statusCode" in error &&
    error.statusCode === 403 &&
    "body" in error &&
    typeof error.body === "string" &&
    error.body.trim() ===
      "the VAPID credentials in the authorization header do not correspond to the credentials used to create the subscriptions."
  );
}

export class WebPushService {
  readonly foreground = new PushForeground();
  readonly wellbeing: Wellbeing;

  private readonly vapidKeysPath: string;
  private readonly subscriptionsPath: string;
  private readonly subject: string;
  private readonly shutdown = new AbortController();
  private vapidKeys?: VapidKeys;
  private subscriptionsQueue: Promise<unknown> = Promise.resolve();
  private captureQueue: Promise<void> = Promise.resolve();
  private sending = new Set<string>();

  private serializeSubscriptions<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.subscriptionsQueue.then(operation);
    // A failed operation must reject its caller without blocking later operations.
    this.subscriptionsQueue = result.catch(() => {});
    return result;
  }

  private serializeCapture<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.captureQueue.then(operation);
    this.captureQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  flushCaptures(): Promise<void> {
    return this.captureQueue;
  }

  constructor(private readonly config: AppConfig) {
    this.vapidKeysPath = path.join(config.webPushDir, "vapid-keys.json");
    this.subscriptionsPath = path.join(config.webPushDir, "subscriptions.json");
    this.subject = config.webPushSubject;
    this.wellbeing = new Wellbeing(config, (item) => this.release(item));
  }

  async initialize(): Promise<void> {
    this.vapidKeys = await this.loadVapidKeys();
    webpush.setVapidDetails(this.subject, this.vapidKeys.publicKey, this.vapidKeys.privateKey);
    this.wellbeing.publish();
  }

  async close() {
    const stopped = this.wellbeing.close();
    this.shutdown.abort();
    await stopped;
    await this.flushCaptures();
  }

  getPublicKey(): string {
    if (!this.vapidKeys) {
      throw new Error("Web push service not initialized");
    }

    return this.vapidKeys.publicKey;
  }

  async upsertSubscription(subscription: PushSubscriptionJSON): Promise<void> {
    const next = toStoredPushSubscription(subscription);
    await this.serializeSubscriptions(async () => {
      const existing = await this.readSubscriptions();
      const previous = existing.find((candidate) => candidate.endpoint === next.endpoint);
      const merged: StoredPushSubscription = previous
        ? {
            ...next,
            createdAt: previous.createdAt,
            updatedAt: Math.max(Date.now(), previous.updatedAt + 1),
          }
        : next;

      const subscriptions = [
        ...existing.filter((candidate) => candidate.endpoint !== merged.endpoint),
        merged,
      ];
      await this.writeSubscriptions(subscriptions);
    });
  }

  async removeSubscription(endpoint: string): Promise<void> {
    await this.serializeSubscriptions(async () => {
      const subscriptions = await this.readSubscriptions();
      const filtered = subscriptions.filter((candidate) => candidate.endpoint !== endpoint);
      if (filtered.length !== subscriptions.length) {
        await this.writeSubscriptions(filtered);
      }
    });
  }

  async notifyAgentCompleted<T extends NotificationSession>(
    session: T,
    admission: PushMode = this.wellbeing.pushMode(),
  ): Promise<void> {
    const { delivery } = await this.serializeCapture(
      async (): Promise<{ delivery?: Promise<void> }> => {
        if (admission === "discard" || suppressAgentCompletionNotification(session)) return {};
        const subscriptions = await this.serializeSubscriptions(() => this.readSubscriptions());
        if (!subscriptions.length || this.wellbeing.pushMode() === "discard") return {};

        const { appearance, baseUrl } = this.config;
        const icon = appBasePath(baseUrl) + iconPath(appearance, "192");
        const payload: PushNotificationPayload = {
          ...buildAgentCompletionNotificationContent(session, appearance.assistantName),
          icon,
          badge: icon,
          data: {
            url: appBasePath(baseUrl),
            sessionId: session.sessionId,
            workspaceId: session.workspaceId,
          },
        };
        const messageId = latestAssistantMessage(session)?.id;
        const defer = (targets = subscriptions) =>
          this.wellbeing.enqueue({
            payload: { ...payload, tag: messageId ? `${payload.tag}:${messageId}` : payload.tag },
            endpoints: targets.map(({ endpoint }) => endpoint),
          });
        if (admission === "defer" || this.wellbeing.pushMode() === "defer") {
          defer();
          return {};
        }
        const visible = await this.foreground.isVisible();
        const mode = this.wellbeing.pushMode();
        if (mode === "discard") return {};
        if (
          mode === "defer" ||
          (!visible &&
            (this.shutdown.signal.aborted || this.sending.size || this.wellbeing.hasQueuedPushes))
        ) {
          defer();
          return {};
        }
        if (visible) return {};
        const delivery = this.dispatch(subscriptions, payload, defer);
        delivery.catch(() => {});
        return { delivery };
      },
    );
    await delivery;
  }

  private async release({ payload, endpoints }: DeferredPush) {
    const current = await this.serializeSubscriptions(() => this.readSubscriptions());
    const subscriptions = current.filter(({ endpoint }) => endpoints.includes(endpoint));
    for (const endpoint of endpoints) {
      if (!subscriptions.some((subscription) => subscription.endpoint === endpoint))
        this.wellbeing.acknowledge(payload.tag, endpoint);
    }
    await this.dispatch(
      subscriptions.filter(({ endpoint }) => !this.sending.has(endpoint)),
      payload,
    );
  }

  private async dispatch(
    subscriptions: StoredPushSubscription[],
    payload: PushNotificationPayload,
    defer?: (targets: StoredPushSubscription[]) => void,
  ) {
    const staleSubscriptions = new Map<string, StoredPushSubscription>();
    const ttl = 60;
    const topic = !defer
      ? createHash("sha256").update(payload.tag).digest("base64url").slice(0, 32)
      : undefined;
    const send = async (subscription: StoredPushSubscription) => {
      try {
        await this.sendWithTimeout(
          subscription,
          payload,
          { TTL: ttl, urgency: "high", ...(topic && { topic }) },
          ttl * 1000,
        );
      } catch (error) {
        if (defer && this.shutdown.signal.aborted) return;
        const statusCode =
          typeof error === "object" && error && "statusCode" in error
            ? Number(error.statusCode)
            : undefined;
        const keyMismatch = isFcmKeyMismatch(subscription.endpoint, error);
        if (
          statusCode === 404 ||
          statusCode === 410 ||
          isInvalidSubscriptionError(error) ||
          keyMismatch
        ) {
          if (keyMismatch) console.warn("Retiring FCM push subscription: VAPID key mismatch");
          staleSubscriptions.set(subscription.endpoint, subscription);
        } else throw error;
      }
      if (!defer) this.wellbeing.acknowledge(payload.tag, subscription.endpoint);
    };
    const requests: Promise<void>[] = [];
    const started: string[] = [];
    try {
      for (const [index, subscription] of subscriptions.entries()) {
        const mode = this.wellbeing.dispatchMode();
        if (mode !== "send") {
          if (mode === "defer") defer?.(subscriptions.slice(index));
          break;
        }
        if (defer) {
          this.sending.add(subscription.endpoint);
          started.push(subscription.endpoint);
        }
        requests.push(send(subscription));
      }
      const results = await Promise.allSettled(requests);
      await this.removeStaleSubscriptions(staleSubscriptions);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    } finally {
      if (started.length) {
        for (const endpoint of started) this.sending.delete(endpoint);
        this.wellbeing.wake();
      }
    }
  }

  private async sendWithTimeout(
    subscription: StoredPushSubscription,
    payload: PushNotificationPayload,
    options: Omit<webpush.RequestOptions, "timeout" | "agent">,
    timeoutMs: number,
  ) {
    this.shutdown.signal.throwIfAborted();
    const agent = new Agent({ keepAlive: false });
    let timer: NodeJS.Timeout;
    let onAbort: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.shutdown.signal.reason);
      this.shutdown.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(
        () => reject(new DOMException("Push timed out", "TimeoutError")),
        timeoutMs,
      ).unref();
    });
    try {
      const request = webpush.sendNotification(
        toWebPushSubscription(subscription),
        JSON.stringify(payload),
        { ...options, timeout: timeoutMs, agent },
      );
      await Promise.race([request, cancelled]);
    } finally {
      agent.destroy();
      clearTimeout(timer!);
      this.shutdown.signal.removeEventListener("abort", onAbort!);
    }
  }

  private async removeStaleSubscriptions(staleSubscriptions: Map<string, StoredPushSubscription>) {
    if (staleSubscriptions.size === 0) return;
    await this.serializeSubscriptions(async () => {
      const current = await this.readSubscriptions();
      const filtered = current.filter((subscription) => {
        const stale = staleSubscriptions.get(subscription.endpoint);
        return !stale || JSON.stringify(stale) !== JSON.stringify(subscription);
      });
      if (filtered.length !== current.length) await this.writeSubscriptions(filtered);
    });
  }

  private async loadVapidKeys(): Promise<VapidKeys> {
    const existing = await readJsonFile<VapidKeys | undefined>(this.vapidKeysPath, undefined);
    if (existing?.publicKey && existing?.privateKey) {
      return existing;
    }

    const generated = webpush.generateVAPIDKeys();
    await writeJsonFile(this.vapidKeysPath, generated);
    return generated;
  }

  private async readSubscriptions(): Promise<StoredPushSubscription[]> {
    const persisted = await readJsonFile<PersistedSubscriptions>(this.subscriptionsPath, {
      subscriptions: [],
    });
    return Array.isArray(persisted.subscriptions)
      ? persisted.subscriptions.filter(isSubscription)
      : [];
  }

  private async writeSubscriptions(subscriptions: StoredPushSubscription[]): Promise<void> {
    await writeJsonFile(this.subscriptionsPath, { subscriptions });
  }
}

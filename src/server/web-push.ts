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

export class WebPushService {
  readonly foreground = new PushForeground();
  readonly wellbeing: Wellbeing;

  private readonly vapidKeysPath: string;
  private readonly subscriptionsPath: string;
  private readonly subject: string;
  private readonly deferredAgent = new Agent({ keepAlive: false });
  private readonly shutdown = new AbortController();
  private vapidKeys?: VapidKeys;
  private subscriptionsQueue: Promise<unknown> = Promise.resolve();

  private serializeSubscriptions<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.subscriptionsQueue.then(operation);
    // A failed operation must reject its caller without blocking later operations.
    this.subscriptionsQueue = result.catch(() => {});
    return result;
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

  close(): Promise<void> {
    const stopped = this.wellbeing.close();
    this.shutdown.abort();
    this.deferredAgent.destroy();
    return stopped;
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
    if (admission === "discard" || suppressAgentCompletionNotification(session)) return;
    const subscriptions = await this.serializeSubscriptions(() => this.readSubscriptions());
    if (!subscriptions.length) return;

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
    const defer = () =>
      this.wellbeing.enqueue({
        payload: { ...payload, tag: payload.tag + ":" + latestAssistantMessage(session)!.id },
        endpoints: subscriptions.map(({ endpoint }) => endpoint),
      });
    if (admission === "defer" || this.wellbeing.pushMode() === "defer") return defer();
    const visible = await this.foreground.isVisible();
    if (this.wellbeing.pushMode() === "defer") return defer();
    if (!visible) await this.dispatch(subscriptions, payload, false);
  }

  private async release({ payload, endpoints }: DeferredPush) {
    const current = await this.serializeSubscriptions(() => this.readSubscriptions());
    const subscriptions = current.filter(({ endpoint }) => endpoints.includes(endpoint));
    for (const endpoint of endpoints) {
      if (!subscriptions.some((subscription) => subscription.endpoint === endpoint))
        this.wellbeing.acknowledge(payload.tag, endpoint);
    }
    await this.dispatch(subscriptions, payload, true);
  }

  private async dispatch(
    subscriptions: StoredPushSubscription[],
    payload: PushNotificationPayload,
    deferred: boolean,
  ) {
    const staleSubscriptions = new Map<string, StoredPushSubscription>();
    const ttl = 60;
    const topic = deferred
      ? createHash("sha256").update(payload.tag).digest("base64url").slice(0, 32)
      : undefined;
    const options: webpush.RequestOptions = deferred
      ? { TTL: ttl, urgency: "high", timeout: ttl * 1000, agent: this.deferredAgent, topic }
      : { TTL: ttl, urgency: "high" };
    const results = await Promise.allSettled(
      subscriptions.map(async (subscription) => {
        if (!this.wellbeing.canDispatch()) return;
        try {
          const request = webpush.sendNotification(
            toWebPushSubscription(subscription),
            JSON.stringify(payload),
            options,
          );
          if (deferred) await this.waitForDeferred(request, ttl * 1000);
          else await request;
        } catch (error) {
          const statusCode =
            typeof error === "object" && error && "statusCode" in error
              ? Number(error.statusCode)
              : undefined;
          if (statusCode === 404 || statusCode === 410 || isInvalidSubscriptionError(error)) {
            staleSubscriptions.set(subscription.endpoint, subscription);
          } else throw error;
        }
        if (deferred) this.wellbeing.acknowledge(payload.tag, subscription.endpoint);
      }),
    );

    if (staleSubscriptions.size > 0) {
      await this.serializeSubscriptions(async () => {
        const current = await this.readSubscriptions();
        const filtered = current.filter((subscription) => {
          const stale = staleSubscriptions.get(subscription.endpoint);
          return !stale || JSON.stringify(stale) !== JSON.stringify(subscription);
        });
        if (filtered.length !== current.length) await this.writeSubscriptions(filtered);
      });
    }
    const failure = results.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  private async waitForDeferred(request: Promise<unknown>, timeout: number) {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(timeout)]);
    signal.throwIfAborted();
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([request, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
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

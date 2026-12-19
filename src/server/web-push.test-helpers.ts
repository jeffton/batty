import crypto from "node:crypto";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import type { AppConfig } from "@/server/config";
import type { SessionState } from "@/shared/types";

const webPushMocks = vi.hoisted(() => ({
  sendNotification: vi.fn(),
  setVapidDetails: vi.fn(),
  generateVAPIDKeys: vi.fn(() => ({
    publicKey: "test-public-key",
    privateKey: "test-private-key",
  })),
}));

vi.mock("web-push", () => webPushMocks);

export { webPushMocks };

export function createConfig(webPushDir: string): AppConfig {
  return {
    host: "127.0.0.1",
    port: 3147,
    workspacesRoots: ["/tmp/workspaces"],
    selfPath: "/tmp/batty",
    battyDir: webPushDir,
    uploadsDir: "/tmp/uploads",
    sentFilesDir: "/tmp/sent-files",
    sitesDir: "/tmp/sites",
    publicDir: "/tmp/public",
    webPushDir,
    webPushSubject: "mailto:test@example.com",
    appearance: { assistantName: "Roy", color: "neutral", costume: "none" },
    memoryModel: "openai-codex/gpt-6-luna",
    memoryLanguage: "English",
    browserMaxTabs: 16,
    baseUrl: "/",
    cookieName: "batty-auth",
    authSecret: crypto.randomUUID(),
  };
}

export function createSession(): SessionState {
  return {
    id: "session-1",
    sessionId: "session-1",
    workspaceId: "workspace-1",
    cwd: "/tmp/workspace-1",
    thinkingLevel: "high",
    availableThinkingLevels: ["high"],
    isStreaming: false,
    pendingMessageCount: 0,
    updatedAt: Date.now(),
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    totalMessageCount: 0,
    hasMoreMessages: false,
    messages: [],
    activeTools: [],
  };
}

export function reply(id: string, text = id) {
  const session = createSession();
  session.messages = [
    {
      id,
      role: "assistant",
      turnPhase: "final",
      stopReason: "stop",
      timestamp: Date.now(),
      blocks: [{ type: "text", text }],
    },
  ];
  return session;
}

export function useWebPushFixture() {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "batty-web-push-"));
    webPushMocks.sendNotification.mockReset();
    webPushMocks.setVapidDetails.mockReset();
    webPushMocks.generateVAPIDKeys.mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const persistedEndpoints = async () => {
    const stored = JSON.parse(
      await fs.readFile(path.join(tempDir, "subscriptions.json"), "utf8"),
    ) as { subscriptions: Array<{ endpoint: string }> };
    return stored.subscriptions.map((item) => item.endpoint).sort();
  };

  return {
    get tempDir() {
      return tempDir;
    },
    persistedEndpoints,
  };
}

export const subscription = (endpoint: string): PushSubscriptionJSON => ({
  endpoint,
  expirationTime: null,
  keys: { p256dh: "p256dh_key", auth: "auth-key" },
});

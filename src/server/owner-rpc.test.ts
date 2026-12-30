// @vitest-environment node
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createOwnerRpcHandler, type OwnerRpcServices } from "./owner-rpc";
import { Runtime } from "./runtime";
import { loadConfig } from "./config";
import { readStoredOptions, writeStoredOptions } from "./options";
import { TranscriptImages } from "./transcript-images";
import { PushForeground } from "./push-foreground";
import { RpcError } from "../shared/rpc";

test("native owner operations read workspace files, stream search and reject workspace escapes without HTTP", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "batty-owner-native-"));
  try {
    await mkdir(path.join(directory, ".batty"));
    await mkdir(path.join(directory, "work"));
    await writeFile(path.join(directory, "work", "hello.ts"), "export const hello = 42;\n");
    await writeFile(
      path.join(directory, ".batty", "options.json"),
      JSON.stringify({ workspacesRoots: [directory], webPushSubject: "mailto:test@example.com" }),
    );
    const config = await loadConfig(directory);
    const handler = createOwnerRpcHandler({ config, tools: {} } as Runtime, {} as OwnerRpcServices);
    const rpc = { signal: new AbortController().signal };
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Native operation attempted HTTP");
    });
    try {
      const { value } = await handler("workspace.list", {}, rpc);
      const workspace = (value as { workspaces: { id: string; label: string }[] }).workspaces.find(
        (workspace) => workspace.label === "work",
      )!;
      expect(workspace).toBeTruthy();
      const file = await handler(
        "workspace.file",
        { workspaceId: workspace.id, path: "hello.ts" },
        rpc,
      );
      expect(file.value).toMatchObject({ kind: "text", contents: "export const hello = 42;\n" });
      await expect(
        handler("workspace.file", { workspaceId: workspace.id, path: "../secret" }, rpc),
      ).rejects.toMatchObject({ code: "BAD_INPUT" });
      const search = await handler(
        "workspace.search",
        { workspaceId: workspace.id, name: "hello" },
        rpc,
      );
      const reader = search.events!.getReader();
      expect((await reader.read()).value).toEqual({ kind: "match", path: "hello.ts" });
      expect((await reader.read()).value).toEqual({ kind: "done" });
      expect((await reader.read()).done).toBe(true);
      await expect(handler("node.command", {}, rpc)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("native prompt bytes become durable attachments and session events clean up on cancellation", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "batty-owner-session-"));
  let runtime: Runtime | undefined;
  vi.stubEnv("PI_OFFLINE", "1");
  try {
    await mkdir(path.join(directory, ".batty"));
    await mkdir(path.join(directory, "work"));
    await writeFile(
      path.join(directory, ".batty", "options.json"),
      JSON.stringify({
        workspacesRoots: [directory],
        webPushSubject: "mailto:test@example.com",
        baseUrl: "/batty",
      }),
    );
    const config = {
      ...(await loadConfig(directory)),
      selfPath: path.join(directory, "work"),
      defaultProvider: "faux",
      defaultModel: "native-test",
      defaultThinkingLevel: "off" as const,
      memoryModel: "faux/native-test",
    };
    const faux = fauxProvider({ models: [{ id: "native-test" }] });
    faux.setResponses([fauxAssistantMessage([fauxText("received")])]);
    runtime = await Runtime.open(config, {
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
    const handler = createOwnerRpcHandler(runtime, {
      transcriptImages: new TranscriptImages(path.join(directory, "images"), config.baseUrl),
      webPush: { foreground: new PushForeground() },
    } as OwnerRpcServices);
    const rpc = { signal: new AbortController().signal };
    const input = {
      kind: "prompt",
      text: "Read the attachment",
      clientMessageId: "native-input-1",
      files: [{ name: "notes.txt", type: "text/plain", size: 4 }],
    };
    const bytes = () =>
      new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(new TextEncoder().encode("data"));
          stream.close();
        },
      });
    const submission = await handler("main.submit", input, { ...rpc, body: bytes() });
    expect(submission.value).toMatchObject({ sessionId: String(runtime.main.id) });
    const duplicate = await handler("main.submit", input, { ...rpc, body: bytes() });
    expect(duplicate.value).toMatchObject({
      submissionId: (submission.value as { submissionId: string }).submissionId,
    });
    await expect(
      handler(
        "main.submit",
        {
          ...input,
          clientMessageId: "incomplete",
          files: [{ name: "bad.txt", type: "text/plain", size: 5 }],
        },
        { ...rpc, body: bytes() },
      ),
    ).rejects.toMatchObject({ code: "BAD_INPUT" });
    const events = await handler("session.watch", { sessionId: "main" }, rpc);
    const reader = events.events!.getReader();
    try {
      let event: unknown;
      do {
        event = (await reader.read()).value;
      } while ((event as { type: string }).type !== "reset");
      expect(event).toMatchObject({ type: "reset", state: { id: String(runtime.main.id) } });
    } finally {
      await reader.cancel();
    }
    await vi.waitFor(async () =>
      expect((await runtime!.state("main", undefined, false)).isStreaming).toBe(false),
    );
    await expect(
      handler("workspace.files", { workspaceId: "missing" }, rpc),
    ).rejects.toBeInstanceOf(RpcError);
  } finally {
    await runtime?.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a main model error stays visible and ignores legacy fallback settings", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "batty-legacy-model-settings-"));
  vi.stubEnv("PI_OFFLINE", "1");
  let runtime: Runtime | undefined;
  try {
    const legacy = {
      workspacesRoots: [directory],
      webPushSubject: "mailto:test@example.com",
      defaultProvider: "faux",
      defaultModel: "primary",
      mainFallbackModel: "faux/alternate",
      mainFallbackThinkingLevel: "high",
      memoryFallbackModel: "faux/alternate",
      memoryFallbackReasoning: "low",
    };
    await writeStoredOptions(directory, legacy);
    const config = await loadConfig(directory);
    const stored = await readStoredOptions(directory);
    expect(stored).not.toHaveProperty("mainFallbackModel");
    expect(stored).not.toHaveProperty("mainFallbackThinkingLevel");
    expect(stored).toMatchObject({
      memoryFallbackModel: "faux/alternate",
      memoryFallbackReasoning: "low",
    });

    const faux = fauxProvider({
      models: [{ id: "primary" }, { id: "alternate", reasoning: true }],
    });
    const first = vi.fn(() =>
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 Bad Request" }),
    );
    const second = vi.fn(() => fauxAssistantMessage([fauxText("answer on primary")]));
    faux.setResponses([first, second]);
    runtime = await Runtime.open(config, {
      resume: false,
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
    const failed = await runtime.main.submit({ type: "input", content: "first" }, context);
    expect(await failed.wait(context)).toMatchObject({ status: "unanswered" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    const entries = (await runtime.main.entries({}, 50, undefined, context)).items;
    expect(entries.find((entry) => entry.kind === "pi.assistant")?.model?.[0]).toMatchObject({
      model: "primary",
      errorMessage: "400 Bad Request",
    });

    const next = await runtime.main.submit({ type: "input", content: "second" }, context);
    expect(await next.wait(context)).toMatchObject({ status: "done" });
    const nextEntries = (await runtime.main.entries({}, 50, undefined, context)).items;
    expect(nextEntries.find((entry) => entry.kind === "pi.assistant")?.model?.[0]).toMatchObject({
      model: "primary",
      stopReason: "stop",
    });
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

test("Memory fallback persists validated effort and can be cleared", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "batty-fallback-settings-"));
  vi.stubEnv("PI_OFFLINE", "1");
  let runtime: Runtime | undefined;
  try {
    await writeStoredOptions(directory, {
      workspacesRoots: [directory],
      webPushSubject: "mailto:test@example.com",
      defaultProvider: "faux",
      defaultModel: "chat",
      memoryModel: "faux/summary",
      memoryReasoning: "low",
    });
    const config = await loadConfig(directory);
    const faux = fauxProvider({
      models: [
        { id: "chat", reasoning: true },
        { id: "summary", reasoning: true },
        { id: "a", reasoning: true },
        { id: "tools/b", reasoning: false },
      ],
    });
    runtime = await Runtime.open(config, {
      resume: false,
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
    const openedRuntime = runtime;
    const owner = createOwnerRpcHandler(openedRuntime, {
      settingsStatus: () => ({
        memoryFallbackModel: config.memoryFallbackModel,
        memoryFallbackReasoning: openedRuntime.configuredMemoryFallbackEffort(),
      }),
    } as OwnerRpcServices);
    const rpc = { signal: new AbortController().signal };
    const set = (modelId: string | null, thinkingLevel?: string) =>
      owner("settings.memory-fallback-model", { modelId, thinkingLevel }, rpc).then(
        ({ value }) => value,
      );

    const validateAgy = vi
      .spyOn(openedRuntime, "validateAntigravityModel")
      .mockResolvedValue(undefined);
    await expect(set("unknown/a")).rejects.toMatchObject({ code: "BAD_INPUT" });
    expect(await set("antigravity/neon", "high")).toEqual({
      memoryFallbackModel: "antigravity/neon",
      memoryFallbackReasoning: "high",
    });
    expect(await loadConfig(directory)).toMatchObject({
      memoryFallbackModel: "antigravity/neon",
      memoryFallbackReasoning: "agy:high",
    });
    validateAgy.mockRejectedValueOnce(
      new Error("Antigravity does not offer model antigravity/missing"),
    );
    await expect(set("antigravity/missing")).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(set("faux/tools/b", "high")).rejects.toMatchObject({ code: "BAD_INPUT" });

    expect(await set("faux/a")).toEqual({
      memoryFallbackModel: "faux/a",
      memoryFallbackReasoning: "high",
    });
    expect(await set("faux/tools/b")).toEqual({
      memoryFallbackModel: "faux/tools/b",
      memoryFallbackReasoning: "off",
    });
    expect(await set(null)).toEqual({
      memoryFallbackModel: undefined,
      memoryFallbackReasoning: undefined,
    });
    expect(await readStoredOptions(directory)).not.toHaveProperty("memoryFallbackModel");
    expect(await readStoredOptions(directory)).not.toHaveProperty("memoryFallbackReasoning");

    const monitorOwner = createOwnerRpcHandler(openedRuntime, {
      settingsStatus: () => ({
        monitoringEnabled: config.monitoringEnabled,
        monitoringFallbackModel: config.monitoringFallbackModel,
        monitoringFallbackReasoning: openedRuntime.configuredMonitoringFallbackEffort(),
      }),
    } as OwnerRpcServices);
    expect(
      (await monitorOwner("settings.monitoring-enabled", { enabled: true }, rpc)).value,
    ).toMatchObject({ monitoringEnabled: true });
    expect(
      (
        await monitorOwner(
          "settings.monitoring-fallback-model",
          { modelId: "faux/a", thinkingLevel: "medium" },
          rpc,
        )
      ).value,
    ).toEqual({
      monitoringEnabled: true,
      monitoringFallbackModel: "faux/a",
      monitoringFallbackReasoning: "medium",
    });
    expect(await loadConfig(directory)).toMatchObject({
      monitoringEnabled: true,
      monitoringFallbackModel: "faux/a",
      monitoringFallbackReasoning: "medium",
    });
    expect(
      (await monitorOwner("settings.monitoring-fallback-model", { modelId: null }, rpc)).value,
    ).toEqual({
      monitoringEnabled: true,
      monitoringFallbackModel: undefined,
      monitoringFallbackReasoning: undefined,
    });
    expect(await readStoredOptions(directory)).not.toHaveProperty("monitoringFallbackModel");

    expect(await loadConfig(directory)).toMatchObject({
      defaultModel: "chat",
      memoryModel: "faux/summary",
      memoryReasoning: "low",
    });
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

test("browser native errors preserve selection pages and sanitize credential failures", async () => {
  const pages = [{ id: "tab-2" }];
  const browser = {
    cloudState: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Select a tab"), { statusCode: 409, pages })),
    fillCloudCredentials: vi.fn().mockRejectedValue(new Error("secret-value")),
  };
  const handler = createOwnerRpcHandler(
    { config: {}, tools: { browserService: browser } } as unknown as Runtime,
    {} as OwnerRpcServices,
  );
  const rpc = { signal: new AbortController().signal };
  await expect(handler("browser.state", { browserId: "browser-1" }, rpc)).rejects.toMatchObject({
    code: "SELECTION_CHANGED",
    details: { pages },
  });
  await expect(
    handler(
      "browser.credentials.fill",
      {
        browserId: "browser-1",
        credentials: {
          target: {
            loginId: "a",
            pageId: "b",
            revision: "c",
            url: "https://example.com",
            origin: "https://example.com",
            token: "d",
          },
          username: "test",
          password: "secret-value",
        },
      },
      rpc,
    ),
  ).rejects.toMatchObject({
    code: "INTERNAL",
    message: "Credential fill failed. Reopen the login panel and try again.",
  });
});

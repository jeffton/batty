import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { loadConfig } from "./config";
import { loadAppOptions, writeStoredOptions } from "./options";
import { createOwnerRpcHandler, type OwnerRpcServices } from "./owner-rpc";
import { Runtime, context } from "./runtime";

test("memory model and effort are validated together and drive summaries before and after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "batty2-memory-model-"));
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("BATTY_MEMORY_REASONING", "max");
  let runtime: Runtime | undefined;
  try {
    const work = join(directory, "work");
    await mkdir(work);
    expect(await loadAppOptions(directory)).toMatchObject({
      memoryModel: "openai-codex/gpt-6-luna",
      memoryLanguage: "English",
    });
    await writeStoredOptions(directory, {
      workspacesRoots: [directory],
      webPushSubject: "mailto:test@example.com",
      memoryModel: "faux/memory-b",
      memoryLanguage: "Danish",
      defaultProvider: "faux",
      defaultModel: "chat",
      defaultThinkingLevel: "high",
    });
    const calls: { model: string; reasoning: string | undefined; prompt: string }[] = [];
    const faux = fauxProvider({
      models: [
        { id: "chat", reasoning: true },
        { id: "memory-a", reasoning: true },
        { id: "memory-b", reasoning: true },
        { id: "local", reasoning: false },
      ],
    });
    faux.getModel("memory-b")!.thinkingLevelMap = { xhigh: "xhigh" };
    faux.setResponses(
      Array.from({ length: 100 }, () => (request, options, _state, model) => {
        calls.push({
          model: model.id,
          reasoning: options?.reasoning,
          prompt: String(request.messages[0]!.content),
        });
        return fauxAssistantMessage("Short memory summary");
      }),
    );
    async function open() {
      const config = { ...(await loadConfig(directory)), selfPath: work };
      return Runtime.open(config, {
        resume: false,
        beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
      });
    }
    let input = 0;
    async function summarize(
      active: Runtime,
      model: string,
      reasoning: string | undefined,
      language = "Danish",
    ) {
      calls.length = 0;
      const content = `Input ${++input}. ` + "Long source material. ".repeat(1000);
      await active.main.commit(
        (tx) =>
          tx.appendEntry(active.main.id, {
            kind: "pi.user",
            model: [{ role: "user", content, timestamp: input }],
          }),
        context,
      );
      await active.memory.prepare();
      expect(calls.length).toBeGreaterThan(0);
      expect(calls).toEqual(
        calls.map(() => ({
          model,
          reasoning,
          prompt: expect.stringContaining(`summaries in ${language}`),
        })),
      );
    }
    runtime = await open();
    const active = runtime;
    const owner = createOwnerRpcHandler(active, {
      settingsStatus: () => ({
        memoryModel: active.config.memoryModel,
        memoryReasoning: active.configuredMemoryEffort(),
      }),
    } as OwnerRpcServices);
    const rpc = { signal: new AbortController().signal };
    const select = (modelId: string, thinkingLevel?: string) =>
      owner("settings.memory-model", { modelId, thinkingLevel }, rpc).then(({ value }) => value);

    expect(active.configuredMemoryEffort()).toBe("xhigh");
    await summarize(runtime, "memory-b", "xhigh");
    for (const legacy of ["none", ""]) {
      vi.stubEnv("BATTY_MEMORY_REASONING", legacy);
      active.config.memoryReasoning = (await loadConfig(directory)).memoryReasoning;
      expect(active.config.memoryReasoning).toBe(legacy);
      expect(active.configuredMemoryEffort()).toBe("off");
      await summarize(runtime, "memory-b", undefined);
    }
    vi.stubEnv("BATTY_MEMORY_REASONING", "max");
    await expect(select("faux/memory-b", "max")).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(select("faux/memory-a", "xhigh")).rejects.toMatchObject({ code: "BAD_INPUT" });
    await expect(select("faux/missing")).rejects.toMatchObject({ code: "BAD_INPUT" });
    vi.spyOn(active, "validateAntigravityModel").mockRejectedValueOnce(
      new Error("Antigravity does not offer model antigravity/missing"),
    );
    await expect(select("antigravity/missing")).rejects.toMatchObject({ code: "BAD_INPUT" });
    expect(await select("faux/memory-a", "high")).toEqual({
      memoryModel: "faux/memory-a",
      memoryReasoning: "high",
    });
    await summarize(runtime, "memory-a", "high");
    expect(await select("faux/memory-b")).toEqual({
      memoryModel: "faux/memory-b",
      memoryReasoning: "high",
    });
    expect(await select("faux/memory-b", "xhigh")).toEqual({
      memoryModel: "faux/memory-b",
      memoryReasoning: "xhigh",
    });
    await summarize(runtime, "memory-b", "xhigh");
    expect(await select("faux/memory-a")).toEqual({
      memoryModel: "faux/memory-a",
      memoryReasoning: "high",
    });
    await expect(select("faux/local", "high")).rejects.toMatchObject({ code: "BAD_INPUT" });
    expect(await select("faux/local")).toEqual({
      memoryModel: "faux/local",
      memoryReasoning: "off",
    });
    await summarize(runtime, "local", undefined);
    await owner("settings.memory-language", { language: "Swedish" }, rpc);
    await select("faux/memory-b", "xhigh");
    await summarize(runtime, "memory-b", "xhigh", "Swedish");
    await runtime.close();
    runtime = undefined;
    runtime = await open();
    expect(runtime.config).toMatchObject({
      memoryModel: "faux/memory-b",
      memoryReasoning: "xhigh",
      memoryLanguage: "Swedish",
      defaultModel: "chat",
      defaultThinkingLevel: "high",
    });
    await summarize(runtime, "memory-b", "xhigh", "Swedish");
  } finally {
    await runtime?.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 15000);

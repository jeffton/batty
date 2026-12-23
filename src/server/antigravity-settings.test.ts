// @vitest-environment node
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { withAbortSignal } from "@earendil-works/chord/context";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { loadConfig } from "./config";
import { writeStoredOptions } from "./options";
import { createOwnerRpcHandler, type OwnerRpcServices } from "./owner-rpc";
import { OrchestrationDoc } from "./orchestration";
import { ArchivedWorker } from "./orchestration-history";
import { Runtime, context } from "./runtime";
import { presentedThinkingLevel } from "./antigravity-effort";
import { storageRoot } from "./test-storage";

vi.mock(import("./network-recovery"), async (original) => ({
  ...(await original()),
  networkAvailable: async () => true,
}));

test.skipIf(process.platform === "win32")(
  "Antigravity can be disabled persistently without invoking the CLI from any Batty role",
  async ({ signal }) => {
    await using storage = await mkdtempDisposable(join(storageRoot, "batty-agy-settings-"));
    await using executable = await mkdtempDisposable(join(tmpdir(), "batty-agy-bin-"));
    const directory = storage.path;
    const bin = executable.path;
    const workspace = join(directory, "work");
    const log = join(directory, "agy-calls");
    const model = "antigravity/test-model";
    let runtime: Runtime | undefined;
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    try {
      await mkdir(workspace);
      await writeFile(log, "");
      await writeFile(
        join(bin, "agy"),
        `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");
let selected = "test-model", effort = "eco", exact;
const levels = ["eco", "medium", "budget"];
const configOptions = () => [{
  id: "model", category: "model", type: "select", currentValue: selected,
  options: [{ value: "test-model", name: "Test AGY" }, { value: "fixed", name: "Fixed" }],
}, ...(selected === "test-model" ? [{
  id: "thought_level", category: "thought_level", type: "select", currentValue: effort,
  options: levels.map((value) => ({ value, name: value })),
}] : [])];
const alias = () => ({ eco: "legacy-brilliant", medium: "legacy-medium", budget: "legacy-frugal" })[effort];
const session = () => ({
  sessionId: "test-session",
  configOptions: configOptions(),
  models: {
    currentModelId: selected === "test-model" ? alias() : selected,
    availableModels: ["legacy-brilliant", "legacy-medium", "legacy-frugal", "fixed"].map((modelId) => ({ modelId })),
  },
});
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      return reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
    case "session/new":
    case "session/resume":
      return reply(session());
    case "session/set_config_option":
      if (params.configId === "model") selected = params.value;
      else if (selected === "test-model" && levels.includes(params.value)) effort = params.value;
      else throw new Error("Unsupported effort " + params.value + " for " + selected);
      return reply({ configOptions: configOptions() });
    case "session/set_model":
      exact = params.modelId;
      return reply({});
    case "session/prompt":
      send({ method: "session/update", params: {
        sessionId: "test-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: exact ?? (selected === "fixed" ? selected : selected + ":" + effort) } }
      } });
      return reply({ stopReason: "end_turn" });
    case "session/close":
      return reply({});
    default:
      throw new Error(method);
  }
});
`,
        { mode: 0o700 },
      );
      await writeStoredOptions(directory, {
        workspacesRoots: [directory],
        assistantWorkspaceId: "work",
        webPushSubject: "mailto:test@example.com",
        defaultProvider: "antigravity",
        defaultModel: "test-model",
        memoryModel: "faux/native",
      });
      const config = { ...(await loadConfig(directory)), selfPath: workspace };
      const faux = fauxProvider({ models: [{ id: "native" }] });
      faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("Native Pi")));
      runtime = await Runtime.open(config, {
        beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
      });
      const active = runtime;
      const { main, orchestration } = active;
      const owner = createOwnerRpcHandler(active, {
        settingsStatus: () => ({ antigravityEnabled: config.antigravityEnabled !== false }),
      } as OwnerRpcServices);
      const rpc = { signal: AbortSignal.timeout(15_000) };
      const call = (operation: string, input = {}) =>
        owner(operation, input, rpc).then((r) => r.value);
      const workerTerminal = async (id: string) => {
        const registration =
          (await active.harness.snapshot(OrchestrationDoc, context))!.workers[id] ??
          (await active.harness.snapshot(ArchivedWorker, id, context))!;
        return active.harness.waitForTask(registration.active!, withAbortSignal(signal, context));
      };

      await main.configure(
        { model: { provider: "antigravity", modelId: "legacy-brilliant" } },
        context,
      );
      const discovery = await active.remotes.localDiscovery();
      expect(discovery.defaultModel).toBe("antigravity/legacy-brilliant");
      expect(discovery.defaultThinkingLevel).toBeUndefined();
      expect(await readFile(log, "utf8")).toBe("");
      expect(await call("models.list")).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ id: model })]),
      });
      expect(await active.remotes.localDiscovery()).toEqual(discovery);
      await main.configure({ model: { provider: "antigravity", modelId: "test-model" } }, context);
      expect(await call("settings.antigravity", { enabled: false })).toEqual({
        antigravityEnabled: false,
      });
      expect((await loadConfig(directory)).antigravityEnabled).toBe(false);
      for (const refresh of [true, false]) {
        expect((await active.listModels(refresh)).models.map(({ id }) => id)).not.toContain(model);
      }
      expect((await active.providerUsage.antigravity.get()).snapshot).toEqual({
        status: "disabled",
      });
      await expect(
        call("main.submit", { kind: "prompt", text: "blocked", files: [] }),
      ).rejects.toThrow("Antigravity is disabled");
      await expect(
        call("settings.default-model", { modelId: model, thinkingLevel: "off" }),
      ).rejects.toThrow("Antigravity is disabled");
      await expect(
        call("settings.memory-model", { modelId: model, thinkingLevel: "eco" }),
      ).rejects.toThrow("Antigravity is disabled");
      await expect(call("settings.memory-fallback-model", { modelId: model })).rejects.toThrow(
        "Antigravity is disabled",
      );

      // Previously admitted inputs, workers and scheduled jobs use the same provider gate.
      expect(
        await (
          await main.submit({ type: "input", content: "already admitted" }, context)
        ).wait(context),
      ).toMatchObject({
        status: "unanswered",
        detail: expect.stringContaining("Antigravity is disabled"),
      });
      await main.configure({ model: { provider: "faux", modelId: "native" } }, context);
      const worker = await orchestration.nodeCommand("fixture", "worker", {
        action: "run",
        prompt: "worker",
        model,
      });
      const workerReply = (worker!.output as { text: string }[]).map(({ text }) => text).join("\n");
      expect(workerReply).toMatch(/Session ID: \d+/);
      const workerId = workerReply.match(/Session ID: (\d+)/)![1]!;
      await workerTerminal(workerId);
      expect((await active.state(workerId, undefined, false)).runFailure).toContain(
        "Antigravity is disabled",
      );

      const job = await orchestration.addJob({
        title: "Antigravity cron",
        prompt: "cron",
        model,
        schedule: { kind: "at", in: "1h" },
      });
      await main.commit(async (tx) => {
        (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
      }, context);
      await orchestration.tick();
      await vi.waitFor(async () =>
        expect((await orchestration.listRunLogs(job.id))[0]).toMatchObject({
          status: "failed",
          output: expect.stringContaining("Antigravity is disabled"),
        }),
      );
      expect(await readFile(log, "utf8")).toBe("acp\n");

      await call("settings.antigravity", { enabled: true });
      expect((await loadConfig(directory)).antigravityEnabled).toBe(true);
      expect(await call("models.list")).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ id: model })]),
      });
      await expect(
        call("settings.default-model", { modelId: model, thinkingLevel: "xhigh" }),
      ).rejects.toThrow("does not offer effort xhigh");
      await expect(
        call("settings.default-model", { modelId: model, thinkingLevel: "off" }),
      ).rejects.toThrow("does not offer effort off");
      await call("settings.default-model", { modelId: model, thinkingLevel: "eco" });
      expect(active.configuredEffort()).toBe("eco");
      expect(
        presentedThinkingLevel(
          config.defaultProvider,
          (await loadConfig(directory)).defaultThinkingLevel,
        ),
      ).toBe("eco");
      await expect(
        call("settings.memory-model", { modelId: model, thinkingLevel: "xhigh" }),
      ).rejects.toThrow("does not offer effort xhigh");
      await expect(
        call("settings.memory-model", { modelId: model, thinkingLevel: "off" }),
      ).rejects.toThrow("does not offer effort off");
      await call("settings.memory-model", { modelId: model, thinkingLevel: "eco" });
      expect(active.configuredMemoryEffort()).toBe("eco");
      expect(await loadConfig(directory)).toMatchObject({
        memoryModel: model,
        memoryReasoning: "agy:eco",
      });
      await expect(
        call("settings.main-fallback-model", { modelId: model, thinkingLevel: "xhigh" }),
      ).rejects.toThrow("does not offer effort xhigh");
      await call("settings.main-fallback-model", { modelId: model, thinkingLevel: "budget" });
      expect(active.configuredMainFallbackEffort()).toBe("budget");
      expect(await loadConfig(directory)).toMatchObject({
        mainFallbackModel: model,
        mainFallbackThinkingLevel: "agy:budget",
      });
      await call("settings.main-fallback-model", { modelId: null });
      expect(active.configuredMainFallbackEffort()).toBeUndefined();
      await expect(
        call("settings.memory-fallback-model", { modelId: model, thinkingLevel: "xhigh" }),
      ).rejects.toThrow("does not offer effort xhigh");
      await call("settings.memory-fallback-model", { modelId: model, thinkingLevel: "eco" });
      expect(active.configuredMemoryFallbackEffort()).toBe("eco");
      expect(await loadConfig(directory)).toMatchObject({
        memoryFallbackModel: model,
        memoryFallbackReasoning: "agy:eco",
      });
      await call("settings.memory-model", { modelId: "antigravity/fixed" });
      expect(active.configuredMemoryEffort()).toBe("");
      expect((await loadConfig(directory)).memoryReasoning).toBeUndefined();
      await call("settings.memory-model", { modelId: "faux/native" });
      await call("settings.memory-fallback-model", { modelId: null });
      expect(active.configuredMemoryFallbackEffort()).toBeUndefined();
      expect(await readFile(log, "utf8")).toBe("acp\nacp\n");

      const configured = await orchestration.addJob({
        title: "Native AGY cron effort",
        prompt: "cron",
        model,
        thinkingLevel: "budget",
        schedule: { kind: "at", in: "1h" },
      });
      expect(await orchestration.updateJob(configured.id, { thinkingLevel: "eco" })).toMatchObject({
        model,
        thinkingLevel: "eco",
      });
      await expect(
        orchestration.updateJob(configured.id, { model: "antigravity/fixed" }),
      ).rejects.toThrow("does not offer effort eco");
      const cleared = await orchestration.updateJob(configured.id, {
        model: "antigravity/fixed",
        thinkingLevel: "",
      });
      expect(cleared.thinkingLevel).toBeUndefined();

      const due = Date.now() - 1;
      const backup = {
        id: "restored-native",
        workspaceId: configured.workspaceId,
        title: "Restored AGY cron",
        prompt: "cron",
        enabled: true,
        model,
        thinkingLevel: "budget",
        schedule: { kind: "at" as const, at: new Date(due).toISOString() },
        nextAt: due,
        delivery: "direct" as const,
        createdAt: due - 1000,
        updatedAt: due - 1000,
      };
      await expect(orchestration.importJob({ ...backup, thinkingLevel: "xhigh" })).rejects.toThrow(
        "does not offer effort xhigh",
      );
      const restored = await orchestration.importJob(backup);
      const run = await vi.waitFor(
        async () => {
          const [run] = await orchestration.listRunLogs(restored.id);
          expect(run).toMatchObject({ status: "completed" });
          return run!;
        },
        { timeout: 5000 },
      );
      expect(run.job).toMatchObject({ model, thinkingLevel: "budget" });
      expect((await active.state(run.sessionId)).messages.at(-1)).toMatchObject({
        role: "assistant",
        model: "test-model",
        blocks: [{ type: "text", text: "test-model:budget" }],
      });

      const runWorker = async (
        requestId: string,
        selection: { model: string; effort?: string } | { sessionId: string },
        response: string,
      ) => {
        const resumed = "sessionId" in selection;
        const previousAnswer = resumed
          ? (await active.state(selection.sessionId)).messages.findLast(
              ({ role }) => role === "assistant",
            )?.id
          : undefined;
        const started = await orchestration.nodeCommand("fixture", requestId, {
          action: resumed ? "resume" : "run",
          prompt: requestId,
          ...selection,
        });
        expect(started.isError, JSON.stringify(started.output)).not.toBe(true);
        const id = /Session ID: (\d+)/.exec(JSON.stringify(started.output))![1]!;
        const task = await workerTerminal(id);
        expect(task.state.outcome, requestId).toMatchObject({ status: "completed" });
        expect((await orchestration.listRunning()).some((worker) => worker.sessionId === id)).toBe(
          false,
        );
        const state = await active.state(id);
        expect(state.runFailure).toBeNull();
        const answer = state.messages.findLast(({ role }) => role === "assistant");
        expect(answer).toMatchObject({ blocks: [{ type: "text", text: response }] });
        expect(answer!.id).not.toBe(previousAnswer);
        return id;
      };
      await runWorker("worker-default-effort", { model }, "test-model:medium");
      const budgetWorker = await runWorker(
        "worker-explicit-effort",
        { model, effort: "budget" },
        "test-model:budget",
      );
      await runWorker("worker-same-effort", { sessionId: budgetWorker }, "test-model:budget");
      await runWorker("worker-without-effort", { model: "antigravity/fixed" }, "fixed");
      expect(active.configuredEffort()).toBe("eco");

      await Promise.all([
        call("settings.antigravity", { enabled: false }),
        call("settings.default-model", { modelId: "faux/native", thinkingLevel: "off" }),
      ]);
      expect(await loadConfig(directory)).toMatchObject({
        antigravityEnabled: false,
        defaultProvider: "faux",
        defaultModel: "native",
      });
    } finally {
      await runtime?.close();
      vi.unstubAllEnvs();
    }
  },
  20_000,
);

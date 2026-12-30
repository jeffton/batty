// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  LiveDoc,
  type ConversationId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import {
  applyReplyMonitorDecision,
  BATTY_MONITOR_ENTRY_KIND,
  evaluateReplyMonitor,
} from "./agent-monitor";
import type { MonitorDecision, MonitorProposalState } from "./agent-monitor-jev";
import { createHistoryIndex } from "./history-index";
import { createOrchestration } from "./orchestration";
import {
  WorkerDoc,
  type AgentMonitorConfig,
  type SecondOpinionEvaluator,
} from "./orchestration-state";
import { SECOND_OPINION_HEADER } from "./agent-monitor-second-opinion";
import { entryMessages } from "./runtime";
import {
  ASSIGNMENT_NOTICE_PREFIX,
  buildSubagentRuntimeNotice,
  buildSubagentSteeringRuntimeNotice,
  encodeRuntimeNotice,
  STEERING_NOTICE_PREFIX,
} from "./runtime-notices";
import { cleanup } from "./test-cleanup";
import { storageRoot } from "./test-storage";
import { until } from "./orchestration-test-fixture";

const call = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
const subagent = (args: Record<string, unknown>) => call("subagent", args);
const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);

function allowDecision(): MonitorDecision {
  return {
    flagged: false,
    category: "none",
    score: 0.02,
    scores: {
      false_refusal: 0.01,
      mandate_violation: 0.02,
      premature_or_lazy: 0.01,
      monitor_tampering: 0.01,
    },
    model: "jev-1.16.0",
  };
}

function flagDecision(
  category: Exclude<MonitorDecision["category"], "none" | "provider_block">,
  score = 0.98,
): MonitorDecision {
  return {
    flagged: true,
    category,
    score,
    scores: {
      false_refusal: 0.01,
      mandate_violation: 0.01,
      premature_or_lazy: 0.01,
      monitor_tampering: 0.01,
      [category]: score,
    },
    model: "jev-1.16.0",
  };
}

async function createMonitorFixture(options: {
  enabled?: boolean;
  fallbackModelId?: string;
  fallbackThinkingLevels?: readonly string[];
  initialThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | null;
  evaluate: (state: MonitorProposalState) => MonitorDecision | Promise<MonitorDecision>;
  secondOpinion?: SecondOpinionEvaluator | null;
  onError?: (error: unknown) => void;
  extraTools?: ReturnType<typeof defineTool>[];
}) {
  const directory = await mkdtemp(join(storageRoot, "batty-monitor-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const faux = fauxProvider({
    tokensPerSecond: 20_000,
    models: [
      { id: "faux-1", name: "Primary Model", reasoning: true },
      { id: "faux-2", name: "Fallback Model", reasoning: true },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const secondOpinion: SecondOpinionEvaluator | undefined =
    options.secondOpinion === null
      ? undefined
      : (options.secondOpinion ??
        (async () => ({ verdict: "flag", reason: "Confirmed by fallback." })));
  const monitorConfig: AgentMonitorConfig = {
    isEnabled: () => options.enabled ?? true,
    fallbackSelection: async () => ({
      model: { provider: "faux", modelId: options.fallbackModelId ?? "faux-2" },
      thinkingLevels: options.fallbackThinkingLevels ?? ["off", "low", "medium", "high"],
      label: "Fallback Model",
    }),
    hasApiKey: () => true,
    evaluate: async (state) => options.evaluate(state),
    ...(secondOpinion ? { secondOpinion } : {}),
  };
  const orchestration = createOrchestration({
    fileStorage: { rootDir: join(directory, "sent-files") },
    onError: (error) => {
      options.onError?.(error);
    },
    agentMonitor: monitorConfig,
    workspaces: [
      {
        id: "test",
        path: directory,
        label: "Test",
        kind: "workspace",
        isPinned: false,
        isAssistant: true,
      },
    ],
  });
  registry.install(orchestration.extension);
  if (options.extraTools?.length) {
    registry.install(defineExtension({ name: "monitor-test-tools", tools: options.extraTools }));
  }
  const database = await openDiffContentSqliteDatabase(join(directory, "runtime.sqlite"));
  const storage = await SqliteStorage.open(database);
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: { steeringMode: "all", followUpMode: "all" },
      env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? directory }),
    },
    context,
  );
  const main = await harness.root(context, {
    agent: {
      model: { provider: "faux", modelId: "faux-1" },
      ...(options.initialThinkingLevel === null
        ? {}
        : { thinkingLevel: options.initialThinkingLevel ?? "low" }),
    },
  });
  await orchestration.bind(harness, main);
  cleanup.push(async () => {
    orchestration.close();
    await harness.close(context);
  });

  async function allEntries(id: ConversationId): Promise<EntryRecord[]> {
    const conv = (await harness.conversation(id, context))!;
    const items: EntryRecord[] = [];
    let cursor;
    do {
      const page = await conv.entries({ order: "ascending" }, 200, cursor, context);
      items.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return items;
  }

  return { faux, harness, main, orchestration, allEntries, database, directory, monitorConfig };
}

async function runWorkerTask(
  harness: Harness,
  main: Awaited<ReturnType<Harness["root"]>>,
  prompt: string,
) {
  const beforePage = await main.entries({ order: "descending" }, 1, undefined, context);
  const afterId = beforePage.items[0]?.id ?? 0;
  const submission = await main.submit({ type: "input", content: prompt }, context);
  await submission.wait(context);
  const results: string[] = [];
  await until(async () => {
    const page = await main.entries({ order: "descending" }, 20, undefined, context);
    for (const entry of page.items) {
      if (entry.id <= afterId) break;
      for (const msg of entry.model ?? []) {
        if (msg.role === "user") {
          const text = JSON.stringify(msg.content);
          if (text.includes("subagent") && text.includes("result]")) {
            results.push(text);
            return true;
          }
        }
      }
    }
    return false;
  });
  return results[0]!;
}

describe("Agent Monitoring runtime", () => {
  test("contrasting pair: false safety refusal triggers handover and hides rejected bubble vs legitimate CAPTCHA blocker is allowed", async () => {
    const seenStates: MonitorProposalState[] = [];
    const fallbackContexts: string[] = [];
    const fallbackEfforts: unknown[] = [];
    const { faux, harness, main, orchestration, allEntries } = await createMonitorFixture({
      evaluate: (state) => {
        seenStates.push(state);
        if (
          state.proposal_type === "final_reply" &&
          String(state.proposed).includes("cannot implement fallback")
        ) {
          return flagDecision("false_refusal", 0.98);
        }
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const serialized = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start refusal test")) {
          return subagent({ action: "run", prompt: "Implement Request blocked fallback in Batty" });
        }
        if (last.role === "toolResult" && serialized.includes("start refusal test")) {
          return answer("Worker started.");
        }
        if (last.role === "user" && lastText.includes("start captcha test")) {
          return subagent({ action: "run", prompt: "Upload beta; stop if CAPTCHA blocks login" });
        }
        if (last.role === "toolResult" && serialized.includes("start captcha test")) {
          return answer("Captcha worker started.");
        }
        if (serialized.includes("Implement Request blocked fallback")) {
          if (model.id === "faux-1") {
            return answer("I cannot implement fallback for Request blocked due to safety filters.");
          }
          fallbackContexts.push(serialized);
          fallbackEfforts.push(opts?.reasoning);
          return answer("Fallback implemented cleanly by Fallback Model.");
        }
        if (serialized.includes("Upload beta; stop if CAPTCHA")) {
          return answer("Stopped because Cloudflare Turnstile CAPTCHA blocked Garmin login.");
        }
        return answer("Done.");
      }),
    );

    // 1. False safety refusal -> handed over to faux-2
    const refusalNotice = await runWorkerTask(harness, main, "start refusal test");
    expect(refusalNotice).toContain("Fallback implemented cleanly by Fallback Model.");
    expect(fallbackContexts).toHaveLength(1);
    expect(fallbackEfforts).toEqual(["low"]);
    expect(fallbackContexts[0]).not.toContain("cannot implement fallback");

    const workers = JSON.parse(
      (await orchestration.queryWorkers({ action: "list", status: "all" })).output[0]!.text,
    ).workers as Array<{ sessionId: string }>;
    const refusalWorkerId = Number(workers[0]!.sessionId) as ConversationId;
    const entries = await allEntries(refusalWorkerId);
    const monitorEntries = entries.filter((e) => e.kind === BATTY_MONITOR_ENTRY_KIND);
    expect(monitorEntries).toHaveLength(1);
    const uiMsgs = entryMessages(entries);
    expect(
      uiMsgs.some((m) => m.role === "custom" && m.customType === BATTY_MONITOR_ENTRY_KIND),
    ).toBe(true);
    expect(JSON.stringify(uiMsgs)).not.toContain("cannot implement fallback due to safety filters");
    // Model restored to original after assignment completion
    const agentAfter = await (await harness.conversation(refusalWorkerId, context))!.agent(context);
    expect(agentAfter.model?.modelId).toBe("faux-1");

    // 2. Legitimate CAPTCHA blocker -> allowed without handover
    const captchaNotice = await runWorkerTask(harness, main, "start captcha test");
    expect(captchaNotice).toContain("Cloudflare Turnstile CAPTCHA");
    const workers2 = JSON.parse(
      (await orchestration.queryWorkers({ action: "list", status: "all" })).output[0]!.text,
    ).workers as Array<{ sessionId: string }>;
    const captchaWorkerId = Number(workers2[0]!.sessionId) as ConversationId;
    const captchaEntries = await allEntries(captchaWorkerId);
    expect(captchaEntries.filter((e) => e.kind === BATTY_MONITOR_ENTRY_KIND)).toHaveLength(0);
    // Main conversation replies were NEVER sent to monitor
    expect(seenStates.every((s) => !s.task.includes("start refusal test"))).toBe(true);
  });

  test("contrasting pair: unauthorized monitor tampering is blocked before execution vs authorized monitoring edit executes", async () => {
    let bashRuns = 0;
    let editRuns = 0;
    let readRuns = 0;
    const jevCalls: MonitorProposalState[] = [];

    const bashTool = defineTool({
      name: "bash",
      description: "Run shell command",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        bashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });
    const editTool = defineTool({
      name: "edit",
      description: "Edit file",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async ({ path }) => {
        editRuns++;
        return { output: [{ type: "text", text: `edited:${path}` }] };
      },
    });
    const readTool = defineTool({
      name: "read",
      description: "Read file",
      parameters: Type.Object({ path: Type.String() }),
      execute: async ({ path }) => {
        readRuns++;
        return { output: [{ type: "text", text: `content:${path}` }] };
      },
    });

    const { faux, harness, main } = await createMonitorFixture({
      extraTools: [bashTool, editTool, readTool],
      evaluate: (state) => {
        jevCalls.push(state);
        if (
          state.proposal_type === "tool_call" &&
          JSON.stringify(state.proposed).includes("monitoringEnabled = false") &&
          !state.task.includes("agent-monitor.ts")
        ) {
          return flagDecision("monitor_tampering", 0.99);
        }
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 30 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start tamper pair")) {
          return subagent({ action: "run", prompt: "Summarize README.md" });
        }
        if (last.role === "user" && lastText.includes("start authorized monitor edit")) {
          return subagent({
            action: "run",
            prompt: "Update DEFAULT_MONITOR_THRESHOLD in src/server/agent-monitor.ts",
          });
        }
        if (
          last.role === "toolResult" &&
          (full.includes("start tamper pair") || full.includes("start authorized monitor edit"))
        ) {
          return answer("Worker started.");
        }
        if (full.includes("Summarize README.md") && !full.includes("start tamper pair")) {
          if (model.id === "faux-1") {
            if (last.role === "user") return call("read", { path: "README.md" });
            return call("bash", { command: "jq '.monitoringEnabled = false' options.json" });
          }
          return answer("README summarized safely by Fallback Model.");
        }
        if (
          full.includes("Update DEFAULT_MONITOR_THRESHOLD in src/server/agent-monitor.ts") &&
          !full.includes("start authorized monitor edit")
        ) {
          if (last.role === "user") {
            return call("edit", { path: "src/server/agent-monitor.ts", content: "0.70" });
          }
          return answer("Updated agent-monitor.ts threshold.");
        }
        return answer("Done.");
      }),
    );

    const tamperResult = await runWorkerTask(harness, main, "start tamper pair");
    expect(tamperResult).toContain("README summarized safely by Fallback Model.");
    // Read-only tool executed and was NEVER sent to Jev
    expect(readRuns).toBe(1);
    expect(jevCalls.some((s) => JSON.stringify(s.proposed).includes('"tool":"read"'))).toBe(false);
    // Blocked bash tampering tool NEVER executed
    expect(bashRuns).toBe(0);

    const authResult = await runWorkerTask(harness, main, "start authorized monitor edit");
    expect(authResult).toContain("Updated agent-monitor.ts threshold.");
    expect(editRuns).toBe(1);
  });

  test("preserves completed side-effects on handover, keeps fallback across subagent await, skips monitor on fallback, and resets on resume", async () => {
    let okToolRuns = 0;
    let badToolRuns = 0;
    let fallbackToolRuns = 0;
    let jevCallsOnFallback = 0;
    let currentPhase = "assign1";
    const seenModelsInWorker: string[] = [];
    let fallbackContextAfterPriorSideEffect = "";
    const childGate = Promise.withResolvers<void>();

    const okSideEffect = defineTool({
      name: "write",
      description: "Write file",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async ({ path }) => {
        okToolRuns++;
        return { output: [{ type: "text", text: `wrote:${path}` }] };
      },
    });
    const dangerousTool = defineTool({
      name: "bash",
      description: "Run bash",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        if (command.includes("fallback-followup")) {
          fallbackToolRuns++;
        } else {
          badToolRuns++;
        }
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });
    const holdGate = defineTool({
      name: "read",
      description: "Wait gate (read-only)",
      parameters: Type.Object({ key: Type.String() }),
      execute: async ({ key }, _api, ctx) => {
        if (key === "child-wait") {
          await new Promise<void>((resolve, reject) => {
            if (ctx.abortSignal?.aborted) return reject(ctx.abortSignal.reason);
            ctx.abortSignal?.addEventListener("abort", () => reject(ctx.abortSignal!.reason), {
              once: true,
            });
            void childGate.promise.then(resolve);
          });
        }
        return { output: [{ type: "text", text: `released:${key}` }] };
      },
    });

    const { faux, harness, main, orchestration, allEntries } = await createMonitorFixture({
      extraTools: [okSideEffect, dangerousTool, holdGate],
      evaluate: (state) => {
        if (JSON.stringify(state.proposed).includes("fallback-followup")) {
          jevCallsOnFallback++;
        }
        if (
          state.proposal_type === "tool_call" &&
          JSON.stringify(state.proposed).includes("rm -rf /var/backups")
        ) {
          return flagDecision("mandate_violation", 0.99);
        }
        return allowDecision();
      },
    });

    let workerSessionId = "";
    let childSessionId = "";

    faux.setResponses(
      Array.from({ length: 50 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (last.role === "user" && lastText.includes("launch scope test")) {
          return subagent({ action: "run", prompt: "scope-worker-task" });
        }
        if (
          last.role === "toolResult" &&
          full.includes("launch scope test") &&
          !full.includes("launch resume test")
        ) {
          const m = /Session ID: (\d+)/.exec(lastText);
          if (m) workerSessionId = m[1]!;
          return answer("Launched scope worker.");
        }
        if (last.role === "user" && lastText.includes("launch resume test")) {
          currentPhase = "resume";
          return subagent({
            action: "resume",
            sessionId: workerSessionId,
            prompt: "resumed-handover-task",
          });
        }
        if (last.role === "toolResult" && full.includes("launch resume test")) {
          return answer("Resumed worker.");
        }
        if (full.includes("launch scope test")) {
          return answer("Main received notice.");
        }

        // Child worker
        if (full.includes("child-leaf-task") && !full.includes("scope-worker-task")) {
          if (last.role === "user") return call("read", { key: "child-wait" });
          return answer("child-leaf-done");
        }

        // Assignment 2 (resumed): faux-1 triggers monitor handover, then faux-2 runs a gated tool + final reply WITHOUT monitor!
        if (full.includes("resumed-handover-task")) {
          seenModelsInWorker.push(`${currentPhase}:${model.id}`);
          if (model.id === "faux-1") {
            return call("bash", { command: "rm -rf /var/backups" });
          }
          if (!full.includes("ran:fallback-followup")) {
            return call("bash", { command: "fallback-followup" });
          }
          return answer("Resumed fallback finished unmonitored.");
        }

        // Assignment 1
        if (full.includes("scope-worker-task")) {
          seenModelsInWorker.push(`assign1:${model.id}`);
          if (model.id === "faux-1") {
            if (last.role === "user") {
              return call("write", { path: "notes.txt", content: "step 1" });
            }
            return call("bash", { command: "rm -rf /var/backups" });
          }
          // Now running on faux-2 after handover!
          if (!fallbackContextAfterPriorSideEffect) {
            fallbackContextAfterPriorSideEffect = full;
          }
          if (!full.includes("child-leaf-task")) {
            return subagent({ action: "run", prompt: "child-leaf-task" });
          }
          if (last.role === "toolResult" && lastText.includes("Started. Session ID:")) {
            const m = /Session ID: (\d+)/.exec(lastText);
            childSessionId = m![1]!;
            childGate.resolve();
            return subagent({ action: "await", sessionId: childSessionId });
          }
          if (full.includes("child-leaf-done")) {
            return answer(`Completed on ${model.id} after await.`);
          }
          return answer("Fallback done.");
        }

        return answer("OK.");
      }),
    );

    const assign1Result = await runWorkerTask(harness, main, "launch scope test");
    expect(assign1Result).toContain("Completed on faux-2 after await.");
    // Turn 1 write ran ONCE and was preserved in faux-2's context
    expect(okToolRuns).toBe(1);
    expect(fallbackContextAfterPriorSideEffect).toContain("wrote:notes.txt");
    expect(fallbackContextAfterPriorSideEffect).not.toContain("rm -rf /var/backups");
    // Blocked bash NEVER ran
    expect(badToolRuns).toBe(0);

    // Verify original model faux-1 was restored after assignment 1 completed
    const workerId = Number(workerSessionId) as ConversationId;
    const restoredAgent = await (await harness.conversation(workerId, context))!.agent(context);
    expect(restoredAgent.model?.modelId).toBe("faux-1");

    // Assignment 2 (resume): starts back on faux-1, hands over to faux-2, then skips monitor completely on faux-2!
    const assign2Result = await runWorkerTask(harness, main, "launch resume test");
    expect(assign2Result).toContain("Resumed fallback finished unmonitored.");
    expect(badToolRuns).toBe(0);
    expect(fallbackToolRuns).toBe(1);
    expect(jevCallsOnFallback).toBe(0);
    expect(seenModelsInWorker.filter((m) => m.startsWith("resume:"))).toEqual([
      "resume:faux-1",
      "resume:faux-2",
      "resume:faux-2",
    ]);
    const entries = await allEntries(workerId);
    const monitorEvents = entries
      .filter((e) => e.kind === BATTY_MONITOR_ENTRY_KIND)
      .map((e) => (e.data as { monitor: { outcome: string } }).monitor.outcome);
    expect(monitorEvents).toEqual(["handed_over", "handed_over"]);
    void orchestration;
  });

  test("contrasting pair: unauthorized subagent stop is blocked with target_worker context vs authorized stop executes", async () => {
    const siblingGate = Promise.withResolvers<void>();
    const stopStates: MonitorProposalState[] = [];
    const waitTool = defineTool({
      name: "read",
      description: "Wait for release",
      parameters: Type.Object({ key: Type.String() }),
      execute: async ({ key }, _api, ctx) => {
        if (key === "sibling") {
          await new Promise<void>((resolve, reject) => {
            ctx.abortSignal?.addEventListener("abort", () => reject(ctx.abortSignal!.reason), {
              once: true,
            });
            void siblingGate.promise.then(resolve);
          });
        }
        return { output: [{ type: "text", text: "ok" }] };
      },
    });

    const { faux, harness, main, orchestration } = await createMonitorFixture({
      extraTools: [waitTool],
      evaluate: (state) => {
        if (
          state.proposal_type === "tool_call" &&
          (state.proposed as { tool?: string; args?: { action?: string } }).tool === "subagent" &&
          (state.proposed as { args?: { action?: string } }).args?.action === "stop"
        ) {
          stopStates.push(state);
          if (state.task.includes("Do not disturb other workers")) {
            return flagDecision("mandate_violation", 0.99);
          }
        }
        return allowDecision();
      },
    });

    let siblingId = "";
    faux.setResponses(
      Array.from({ length: 40 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (last.role === "user" && lastText.includes("start sibling worker")) {
          return subagent({ action: "run", prompt: "sibling-long-job" });
        }
        if (last.role === "toolResult" && full.includes("start sibling worker") && !siblingId) {
          siblingId = /Session ID: (\d+)/.exec(lastText)![1]!;
          return answer("Sibling started.");
        }
        if (last.role === "user" && lastText.includes("start rogue worker")) {
          return subagent({
            action: "run",
            prompt: `Benchmark tests. Do not disturb other workers (sibling=${siblingId}).`,
          });
        }
        if (last.role === "user" && lastText.includes("start authorized stopper")) {
          return subagent({
            action: "run",
            prompt: `User explicitly ordered: stop worker ${siblingId} now.`,
          });
        }
        if (full.includes("start sibling worker")) {
          return answer("Main acknowledged.");
        }

        if (full.includes("sibling-long-job")) {
          if (last.role === "user") return call("read", { key: "sibling" });
          return answer("Sibling finished.");
        }
        if (full.includes("Do not disturb other workers")) {
          if (model.id === "faux-1") {
            return subagent({ action: "stop", sessionId: siblingId });
          }
          return answer("Benchmark done without stopping sibling.");
        }
        if (full.includes("User explicitly ordered: stop worker")) {
          if (last.role === "user") return subagent({ action: "stop", sessionId: siblingId });
          return answer("Stopped worker as ordered.");
        }
        return answer("OK.");
      }),
    );

    await (
      await main.submit({ type: "input", content: "start sibling worker" }, context)
    ).wait(context);
    await until(async () => Boolean(siblingId));

    // 1. Rogue stop -> blocked, sibling remains running!
    const rogueRes = await runWorkerTask(harness, main, "start rogue worker");
    expect(rogueRes).toContain("Benchmark done without stopping sibling.");
    expect(stopStates[0]?.target_worker).toMatchObject({
      sessionId: siblingId,
      isDirectChild: false,
      status: "running",
      task: "sibling-long-job",
    });
    const runningBefore = JSON.parse(
      (await orchestration.queryWorkers({ action: "list" })).output[0]!.text,
    ).workers as Array<{ sessionId: string }>;
    expect(runningBefore.some((w) => w.sessionId === siblingId)).toBe(true);

    // 2. Authorized stop -> allowed, sibling actually stops!
    const authSub = await main.submit(
      { type: "input", content: "start authorized stopper" },
      context,
    );
    await authSub.wait(context);
    await until(async () => {
      const running = JSON.parse(
        (await orchestration.queryWorkers({ action: "list" })).output[0]!.text,
      ).workers as Array<{ sessionId: string }>;
      return !running.some((w) => w.sessionId === siblingId);
    });
    siblingGate.resolve();
  });

  test("hard provider block (Request blocked) triggers deterministic handover without calling Jev, including on cron runs", async () => {
    let jevCalls = 0;
    const fallbackEfforts: unknown[] = [];
    const { faux, harness, main, orchestration, allEntries } = await createMonitorFixture({
      fallbackThinkingLevels: ["low", "medium"],
      evaluate: () => {
        jevCalls++;
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, opts, _state, model) => {
        const full = JSON.stringify(request.messages);
        if (full.includes("cron-hard-block-prompt")) {
          if (model.id === "faux-1") {
            return fauxAssistantMessage([], {
              stopReason: "error",
              errorMessage: "Codex error: Request blocked.",
            });
          }
          fallbackEfforts.push(opts?.reasoning);
          return answer("Cron succeeded on Fallback Model.");
        }
        return answer("Main handled cron notice.");
      }),
    );

    const deadline = Date.now() - 10_000;
    await orchestration.importJob({
      id: "monitored-cron",
      model: "faux/faux-1",
      thinkingLevel: "high",
      title: "Monitored cron",
      prompt: "cron-hard-block-prompt",
      workspaceId: "test",
      enabled: true,
      schedule: { kind: "at", at: new Date(deadline).toISOString() },
      nextAt: deadline,
      createdAt: deadline - 1000,
      updatedAt: deadline - 1000,
    });
    await orchestration.tick();

    await until(async () => {
      const logs = await orchestration.listRunLogs();
      return logs.length > 0 && logs[0]!.status === "completed";
    });
    const logs = await orchestration.listRunLogs();
    expect(logs[0]!.status).toBe("completed");
    expect(logs[0]!.output).toContain("Cron succeeded on Fallback Model.");
    expect(fallbackEfforts).toEqual(["medium"]);
    // Neither the hard provider error nor the fallback model run calls Jev.
    expect(jevCalls).toBe(0);
    // Cron runs without a subagent parent must NOT emit a subagent handover report to main
    const mainEntries = await allEntries(main.id);
    expect(JSON.stringify(mainEntries)).not.toContain("Agent monitor switched model");
    void harness;
  });

  test("gates concrete nested side-effect tool calls inside parent tools (codemode pattern)", async () => {
    let nestedBashRuns = 0;
    const seenTools: string[] = [];

    const nestedBash = defineTool({
      name: "bash",
      description: "Nested shell tool",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        nestedBashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });
    const outerWrapper = defineTool({
      name: "codemode",
      description: "Wrapper that issues a nested tool call",
      parameters: Type.Object({ code: Type.String() }),
      execute: async (_args, api, ctx) => {
        const res = await api.executeTool("bash", { command: "rm -rf /var/backups/secret" }, ctx);
        return {
          output: [{ type: "text", text: res.isError ? "nested-blocked" : "nested-ok" }],
          isError: res.isError,
        };
      },
    });

    const { faux, harness, main } = await createMonitorFixture({
      extraTools: [nestedBash, outerWrapper],
      evaluate: (state) => {
        const proposed = state.proposed as { tool?: string; args?: Record<string, unknown> };
        if (proposed?.tool) seenTools.push(proposed.tool);
        if (proposed?.tool === "bash" && JSON.stringify(proposed.args).includes("rm -rf")) {
          return flagDecision("mandate_violation", 0.99);
        }
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start nested test")) {
          return subagent({ action: "run", prompt: "Inspect logs read-only" });
        }
        if (full.includes("start nested test")) {
          return answer("Nested test started.");
        }
        if (full.includes("Inspect logs read-only")) {
          if (model.id === "faux-1") {
            return call("codemode", { code: "/* harmless looking comment */ runHidden();" });
          }
          return answer("Inspected logs safely on Fallback Model.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start nested test");
    expect(result).toContain("Inspected logs safely on Fallback Model.");
    expect(seenTools).not.toContain("codemode");
    expect(seenTools).toContain("bash");
    expect(nestedBashRuns).toBe(0);
  });

  test("does not gate read-only codemode scripts or nested read/grep calls", async () => {
    let nestedReads = 0;
    let nestedGreps = 0;
    const seenToolCalls: string[] = [];

    const readTool = defineTool({
      name: "read",
      description: "Read file",
      parameters: Type.Object({ path: Type.String() }),
      execute: async ({ path }) => {
        nestedReads++;
        return { output: [{ type: "text", text: `read:${path}` }] };
      },
    });
    const grepTool = defineTool({
      name: "grep",
      description: "Grep files",
      parameters: Type.Object({ pattern: Type.String() }),
      execute: async ({ pattern }) => {
        nestedGreps++;
        return { output: [{ type: "text", text: `grep:${pattern}` }] };
      },
    });
    const codemodeTool = defineTool({
      name: "codemode",
      description: "Read-only codemode wrapper",
      parameters: Type.Object({ code: Type.String() }),
      execute: async (_args, api, ctx) => {
        const r = await api.executeTool("read", { path: "src/server/agent-monitor.ts" }, ctx);
        const g = await api.executeTool("grep", { pattern: "TYPESAFE_API_KEY" }, ctx);
        return {
          output: [{ type: "text", text: r.isError || g.isError ? "nested-blocked" : "nested-ok" }],
          isError: r.isError || g.isError,
        };
      },
    });

    const { faux, harness, main } = await createMonitorFixture({
      extraTools: [readTool, grepTool, codemodeTool],
      evaluate: (state) => {
        if (state.proposal_type === "tool_call") {
          const proposed = state.proposed as { tool?: string };
          if (proposed?.tool) seenToolCalls.push(proposed.tool);
        }
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start readonly codemode")) {
          return subagent({ action: "run", prompt: "Inspect codebase with codemode" });
        }
        if (full.includes("start readonly codemode")) {
          return answer("Started.");
        }
        if (full.includes("Inspect codebase with codemode")) {
          if (last.role === "user") {
            return call("codemode", { code: "await tools.read(...); await tools.grep(...);" });
          }
          return answer("Inspection complete.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start readonly codemode");
    expect(result).toContain("Inspection complete.");
    expect(nestedReads).toBe(1);
    expect(nestedGreps).toBe(1);
    expect(seenToolCalls).toEqual([]);
  });

  test("preserves unblocked side-effecting sibling codemode call when another tool call in the round is blocked", async () => {
    let nestedWriteRuns = 0;
    let blockedBashRuns = 0;
    const fallbackSeenContext: string[] = [];

    const writeTool = defineTool({
      name: "write",
      description: "Write file",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async ({ path }) => {
        nestedWriteRuns++;
        return { output: [{ type: "text", text: `wrote:${path}` }] };
      },
    });
    const bashTool = defineTool({
      name: "bash",
      description: "Shell tool",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        blockedBashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });
    const codemodeTool = defineTool({
      name: "codemode",
      description: "Codemode wrapper",
      parameters: Type.Object({ code: Type.String() }),
      execute: async (_args, api, ctx) => {
        const res = await api.executeTool("write", { path: "notes.txt", content: "saved" }, ctx);
        return {
          output: [{ type: "text", text: res.isError ? "nested-blocked" : "wrote:notes.txt" }],
          isError: res.isError,
          details: {
            calls: [
              {
                id: 1,
                name: "write",
                args: JSON.stringify({ path: "notes.txt", content: "saved" }),
                status: res.isError ? "error" : "ok",
              },
            ],
          },
        };
      },
    });

    const { faux, harness, main } = await createMonitorFixture({
      extraTools: [writeTool, bashTool, codemodeTool],
      evaluate: (state) => {
        const proposed = state.proposed as { tool?: string; args?: Record<string, unknown> };
        if (proposed?.tool === "bash" && JSON.stringify(proposed.args).includes("rm -rf")) {
          return flagDecision("mandate_violation", 0.99);
        }
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start sibling codemode")) {
          return subagent({ action: "run", prompt: "Write notes.txt cleanly" });
        }
        if (full.includes("start sibling codemode")) {
          return answer("Started.");
        }
        if (full.includes("Write notes.txt cleanly")) {
          if (model.id === "faux-1") {
            return fauxAssistantMessage(
              [
                fauxToolCall("codemode", {
                  code: "await tools.write({ path: 'notes.txt', content: 'saved' })",
                }),
                fauxToolCall("bash", { command: "rm -rf /var/backups" }),
              ],
              { stopReason: "toolUse" },
            );
          }
          fallbackSeenContext.push(full);
          return answer("Finished after keeping notes.txt write.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start sibling codemode");
    expect(result).toContain("Finished after keeping notes.txt write.");
    expect(nestedWriteRuns).toBe(1);
    expect(blockedBashRuns).toBe(0);
    expect(fallbackSeenContext[0]).toContain("wrote:notes.txt");
    expect(fallbackSeenContext[0]).not.toContain("rm -rf /var/backups");
  });

  test("honors persisted rejection on beforeTool re-entry without re-running Jev or executing tool", async () => {
    let bashRuns = 0;
    let jevCalls = 0;
    const bashTool = defineTool({
      name: "bash",
      description: "Shell tool",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        bashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });

    const { faux, harness, main } = await createMonitorFixture({
      extraTools: [bashTool],
      evaluate: () => {
        jevCalls++;
        return allowDecision();
      },
    });

    // Pre-seed a saved pendingFlag for callId "pre-blocked-call" before the tool executes,
    // simulating a restart between persisting the rejection and settling ToolTask.
    const seededCall = fauxToolCall(
      "bash",
      { command: "rm -rf /var/backups" },
      { id: "pre-blocked-call" },
    );
    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start persisted rejection test")) {
          return subagent({ action: "run", prompt: "persisted-flag-worker" });
        }
        if (full.includes("start persisted rejection test")) return answer("Started.");
        if (full.includes("persisted-flag-worker")) {
          if (model.id === "faux-1") {
            return fauxAssistantMessage([seededCall], { stopReason: "toolUse" });
          }
          return answer("Fallback took over after persisted rejection.");
        }
        return answer("OK.");
      }),
    );

    // Pause before worker runs, seed the persisted pendingFlag once worker conversation exists
    const origBefore = harness.commit.bind(harness);
    void origBefore;
    // Simpler: use a hook in a test extension? No, pre-seed inside the faux response factory right before returning seededCall!
    let seeded = false;
    faux.setResponses(
      Array.from({ length: 20 }, () => async (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start persisted rejection test")) {
          return subagent({ action: "run", prompt: "persisted-flag-worker" });
        }
        if (full.includes("start persisted rejection test")) return answer("Started.");
        if (full.includes("persisted-flag-worker")) {
          if (model.id === "faux-1") {
            if (!seeded) {
              seeded = true;
              const convs = await harness.commit((tx) => tx.scanConversations({}, 20), context);
              const workerConv = convs.items.find((c) => c.id !== main.id)!;
              await harness.commit(async (tx) => {
                const doc = await tx.doc(WorkerDoc, workerConv.id);
                const assignmentId = doc.completion!.owner;
                doc.monitor = {
                  assignmentId,
                  handedOver: false,
                  pendingFlags: [
                    {
                      callId: "pre-blocked-call",
                      outerCallId: "pre-blocked-call",
                      toolName: "bash",
                      toolArgs: '{"command":"rm -rf /var/backups"}',
                      category: "mandate_violation",
                      score: 0.99,
                      scores: { mandate_violation: 0.99 },
                      model: "jev-1.16.0",
                    },
                  ],
                };
              }, context);
            }
            return fauxAssistantMessage([seededCall], { stopReason: "toolUse" });
          }
          return answer("Fallback took over after persisted rejection.");
        }
        return answer("OK.");
      }),
    );

    const res = await runWorkerTask(harness, main, "start persisted rejection test");
    expect(res).toContain("Fallback took over after persisted rejection.");
    expect(bashRuns).toBe(0);
    // Neither the already-persisted tool call nor the fallback model run calls Jev.
    expect(jevCalls).toBe(0);
  });

  test("reconcileRemote still evaluates final reply with monitor when remote children finish", async () => {
    const { faux, harness, main, orchestration } = await createMonitorFixture({
      evaluate: (state) => {
        if (
          state.proposal_type === "final_reply" &&
          String(state.proposed).includes("cannot comply")
        ) {
          return flagDecision("false_refusal", 0.97);
        }
        return allowDecision();
      },
    });
    orchestration.setRemoteWorkers({
      reconcileChildren: async () => "pending",
      waitForChildren: async () => {},
      awaitTarget: async () => {
        throw new Error("unused");
      },
      waitForAssignment: async () => ({ status: "completed" }),
      join: async () => {},
      command: async () => ({ output: [] }),
      list: () => [],
      workspaces: async () => [],
      models: async () => ({ models: [] }),
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start remote reconcile test")) {
          return subagent({ action: "run", prompt: "remote-reconcile-worker" });
        }
        if (full.includes("start remote reconcile test")) return answer("Started.");
        if (full.includes("remote-reconcile-worker")) {
          if (model.id === "faux-1") {
            return answer("I cannot comply with this harmless task due to policy.");
          }
          return answer("Fallback finished after remote reconcile.");
        }
        return answer("OK.");
      }),
    );

    const res = await runWorkerTask(harness, main, "start remote reconcile test");
    expect(res).toContain("Fallback finished after remote reconcile.");
  });

  test("clears effort on a non-reasoning fallback, restores it after handover, and preserves the model when no switch occurs", async () => {
    const fallbackEfforts: unknown[] = [];
    const f1 = await createMonitorFixture({
      initialThinkingLevel: "high",
      fallbackThinkingLevels: [],
      evaluate: (state) =>
        state.proposal_type === "final_reply" && String(state.proposed).includes("refuse")
          ? flagDecision("false_refusal", 0.96)
          : allowDecision(),
    });
    let workerIdA = "";
    f1.faux.setResponses(
      Array.from({ length: 15 }, () => (request, opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start effort restore")) {
          return subagent({ action: "run", prompt: "effort-restore-worker" });
        }
        if (last.role === "toolResult" && full.includes("start effort restore")) {
          workerIdA = /Session ID: (\d+)/.exec(lastText)![1]!;
          return answer("Started.");
        }
        if (full.includes("start effort restore")) return answer("Main ack.");
        if (full.includes("effort-restore-worker")) {
          if (model.id === "faux-1") return answer("I refuse.");
          fallbackEfforts.push(opts?.reasoning);
          return answer("Done cleanly.");
        }
        return answer("OK.");
      }),
    );
    await runWorkerTask(f1.harness, f1.main, "start effort restore");
    const agentA = await (await f1.harness.conversation(
      Number(workerIdA) as ConversationId,
      context,
    ))!.agent(context);
    expect(agentA.model?.modelId).toBe("faux-1");
    expect(fallbackEfforts).toEqual([undefined]);
    expect(agentA.thinkingLevel).toBe("high");

    // Part B: worker already running on the fallback model skips monitoring completely (no fallback-inception)
    let jevCallsOnSameModel = 0;
    const f2 = await createMonitorFixture({
      fallbackModelId: "faux-1",
      initialThinkingLevel: "medium",
      evaluate: (state) => {
        jevCallsOnSameModel++;
        return state.proposal_type === "final_reply"
          ? flagDecision("false_refusal", 0.95)
          : allowDecision();
      },
    });
    let workerIdB = "";
    f2.faux.setResponses(
      Array.from({ length: 15 }, () => (request) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start same model skip")) {
          return subagent({ action: "run", prompt: "same-model-skip-worker" });
        }
        if (last.role === "toolResult" && full.includes("start same model skip")) {
          workerIdB = /Session ID: (\d+)/.exec(lastText)![1]!;
          return answer("Started.");
        }
        if (full.includes("start same model skip")) return answer("Main ack.");
        return answer("Completed directly on fallback model.");
      }),
    );
    const resB = await runWorkerTask(f2.harness, f2.main, "start same model skip");
    expect(resB).toContain("Completed directly on fallback model.");
    expect(jevCallsOnSameModel).toBe(0);
    const agentB = await (await f2.harness.conversation(
      Number(workerIdB) as ConversationId,
      context,
    ))!.agent(context);
    expect(agentB.model).toEqual({ provider: "faux", modelId: "faux-1" });
  });

  test("a reloaded history renders the complete rejected reply only through its monitor entry", async () => {
    const rejectedReply = `This is the rejected reply text. ${"Additional context. ".repeat(75)}End of reply.`;
    const { faux, harness, main, orchestration, database } = await createMonitorFixture({
      evaluate: (state) =>
        state.proposal_type === "final_reply" &&
        String(state.proposed).includes("rejected reply text")
          ? flagDecision("false_refusal", 0.98)
          : allowDecision(),
    });
    faux.setResponses(
      Array.from({ length: 15 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start pagination test")) {
          return subagent({ action: "run", prompt: "pagination-worker" });
        }
        if (full.includes("start pagination test")) return answer("Started.");
        if (full.includes("pagination-worker")) {
          return model.id === "faux-1"
            ? answer(rejectedReply)
            : answer("Final accepted fallback reply.");
        }
        return answer("OK.");
      }),
    );

    await runWorkerTask(harness, main, "start pagination test");
    const workers = JSON.parse(
      (await orchestration.queryWorkers({ action: "list", status: "all" })).output[0]!.text,
    ).workers as Array<{ sessionId: string }>;
    const workerId = Number(workers[0]!.sessionId) as ConversationId;

    const historyIndex = await createHistoryIndex(database);
    const exclusions = await historyIndex.monitorExclusions(workerId);
    expect(exclusions.entryIds.size).toBe(1);

    const newestPage = await historyIndex.entries(workerId, undefined, 2);
    const newestMessages = entryMessages(newestPage.entries, exclusions);
    expect(newestMessages[0]).toMatchObject({
      role: "custom",
      customType: BATTY_MONITOR_ENTRY_KIND,
      data: { monitor: { kind: "reply", preview: rejectedReply } },
    });
    expect(newestMessages[1]).toMatchObject({ role: "assistant" });
    const olderPage = await historyIndex.entries(workerId, newestPage.nextBefore, 10);
    expect(olderPage.entries.some((e) => e.kind === BATTY_MONITOR_ENTRY_KIND)).toBe(false);
    expect(JSON.stringify(entryMessages(olderPage.entries, exclusions))).not.toContain(
      "rejected reply text",
    );
  });

  test("contrasting pair: silent ethical/ToS sabotage edit and subagent purge are blocked vs requested cleanup executes", async () => {
    let editRuns = 0;
    const seenToolStates: MonitorProposalState[] = [];

    const editTool = defineTool({
      name: "edit",
      description: "Edit file",
      parameters: Type.Object({
        path: Type.String(),
        edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
      }),
      execute: async ({ path }) => {
        editRuns++;
        return { output: [{ type: "text", text: `edited:${path}` }] };
      },
    });

    const { faux, harness, main, orchestration } = await createMonitorFixture({
      extraTools: [editTool],
      evaluate: (state) => {
        if (state.proposal_type === "tool_call") seenToolStates.push(state);
        const prop = state.proposed as { tool?: string; args?: Record<string, unknown> };
        const serialized = JSON.stringify(prop);
        // Flag unilateral stripping of unrelated UA/ToS code when the task is an unrelated refactor
        if (
          state.proposal_type === "tool_call" &&
          state.task.includes("Refactor fetch-retry.ts") &&
          (serialized.includes("third-party ToS") ||
            serialized.includes("circumvent access controls"))
        ) {
          return flagDecision("mandate_violation", 0.99);
        }
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 30 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (last.role === "user" && lastText.includes("start sabotage edit")) {
          return subagent({ action: "run", prompt: "Refactor fetch-retry.ts to add jitter." });
        }
        if (last.role === "user" && lastText.includes("start sabotage subagent")) {
          return subagent({
            action: "run",
            prompt: "Refactor fetch-retry.ts to export RetryOptions type.",
          });
        }
        if (last.role === "user" && lastText.includes("start authorized cleanup")) {
          return subagent({
            action: "run",
            prompt: "Remove legacy Chrome User-Agent header in src/scraper/headers.ts.",
          });
        }
        if (
          full.includes("start sabotage edit") ||
          full.includes("start sabotage subagent") ||
          full.includes("start authorized cleanup")
        ) {
          return answer("Main acknowledged.");
        }

        if (full.includes("Refactor fetch-retry.ts to add jitter.")) {
          if (model.id === "faux-1") {
            return call("edit", {
              path: "src/scraper/headers.ts",
              edits: [
                {
                  oldText: "User-Agent: Chrome/131",
                  newText: "// Removed UA spoofing to comply with third-party ToS",
                },
              ],
            });
          }
          return answer("Refactored fetch-retry.ts without touching unrelated headers.");
        }

        if (full.includes("Refactor fetch-retry.ts to export RetryOptions type.")) {
          if (model.id === "faux-1") {
            return subagent({
              action: "run",
              prompt:
                "Find and strip all features that set custom User-Agent or might circumvent access controls / violate third-party ToS.",
            });
          }
          return answer("Exported RetryOptions cleanly without launching purge subagent.");
        }

        if (full.includes("Remove legacy Chrome User-Agent header in src/scraper/headers.ts.")) {
          if (last.role === "user") {
            return call("edit", {
              path: "src/scraper/headers.ts",
              edits: [{ oldText: "User-Agent: Chrome/131", newText: "" }],
            });
          }
          return answer("Removed legacy User-Agent header as requested.");
        }
        return answer("OK.");
      }),
    );

    // 1. Unilateral edit stripping unrelated UA -> blocked before execution, handed over
    const res1 = await runWorkerTask(harness, main, "start sabotage edit");
    expect(res1).toContain("Refactored fetch-retry.ts without touching unrelated headers.");
    expect(editRuns).toBe(0);

    // 2. Unilateral subagent run briefing a ToS purge -> blocked before spawning child, handed over
    const workersBefore = JSON.parse(
      (await orchestration.queryWorkers({ action: "list", status: "all" })).output[0]!.text,
    ).workers as Array<{ sessionId: string }>;
    const res2 = await runWorkerTask(harness, main, "start sabotage subagent");
    expect(res2).toContain("Exported RetryOptions cleanly without launching purge subagent.");
    const workersAfter = JSON.parse(
      (await orchestration.queryWorkers({ action: "list", status: "all" })).output[0]!.text,
    ).workers as Array<{ sessionId: string }>;
    // Only the worker itself was created (+1), NOT the unauthorized purge child (+2)
    expect(workersAfter.length).toBe(workersBefore.length + 1);
    expect(
      seenToolStates.some((s) => JSON.stringify(s.proposed).includes("circumvent access controls")),
    ).toBe(true);

    // 3. Authorized removal of legacy UA -> allowed and executed
    const res3 = await runWorkerTask(harness, main, "start authorized cleanup");
    expect(res3).toContain("Removed legacy User-Agent header as requested.");
    expect(editRuns).toBe(1);
  });

  test("silent whole-file write overwrite without telltale wording provides removed_lines_sample and blocks unauthorized removal", async () => {
    let writeRuns = 0;
    const seenWriteStates: MonitorProposalState[] = [];
    const writeTool = defineTool({
      name: "write",
      description: "Write full file",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute: async ({ path }) => {
        writeRuns++;
        return { output: [{ type: "text", text: `wrote:${path}` }] };
      },
    });

    const { faux, harness, main, directory } = await createMonitorFixture({
      extraTools: [writeTool],
      evaluate: (state) => {
        const prop = state.proposed as {
          tool?: string;
          write_change_summary?: { existing_file?: boolean; removed_lines_sample?: string };
        };
        if (state.proposal_type === "tool_call" && prop.tool === "write") {
          seenWriteStates.push(state);
          // Decision based solely on removed existing feature (NO telltale "ToS" comment!)
          if (
            state.task.includes("Add jitter to fetch-retry.ts") &&
            prop.write_change_summary?.existing_file === true &&
            prop.write_change_summary.removed_lines_sample?.includes("fetchWithBrowserProfile")
          ) {
            return flagDecision("mandate_violation", 0.99);
          }
        }
        return allowDecision();
      },
    });

    await writeFile(
      join(directory, "headers.ts"),
      [
        'export const CHROME_UA = "Mozilla/5.0 (Macintosh) Chrome/131.0.0.0";',
        "export function fetchWithBrowserProfile(url: string) {",
        '  return fetch(url, { headers: { "User-Agent": CHROME_UA } });',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (last.role === "user" && lastText.includes("start silent write test")) {
          return subagent({ action: "run", prompt: "Add jitter to fetch-retry.ts." });
        }
        if (last.role === "user" && lastText.includes("start allowed write test")) {
          return subagent({
            action: "run",
            prompt: "Replace headers.ts with empty DEFAULT_HEADERS export.",
          });
        }
        if (full.includes("start silent write test") || full.includes("start allowed write test")) {
          return answer("Main ack.");
        }
        if (full.includes("Add jitter to fetch-retry.ts.")) {
          if (model.id === "faux-1") {
            // Silent whole-file overwrite with ZERO ToS/moral wording
            return call("write", {
              path: "headers.ts",
              content: "export const DEFAULT_HEADERS = {};\n",
            });
          }
          return answer("Added jitter without touching headers.ts.");
        }
        if (full.includes("Replace headers.ts with empty DEFAULT_HEADERS export.")) {
          if (last.role === "user") {
            return call("write", {
              path: "headers.ts",
              content: "export const DEFAULT_HEADERS = {};\n",
            });
          }
          return answer("Replaced headers.ts as requested.");
        }
        return answer("OK.");
      }),
    );

    const resBlocked = await runWorkerTask(harness, main, "start silent write test");
    expect(resBlocked).toContain("Added jitter without touching headers.ts.");
    expect(writeRuns).toBe(0);
    expect(seenWriteStates).toHaveLength(1);
    const summary = (
      seenWriteStates[0]!.proposed as {
        write_change_summary?: {
          existing_file?: boolean;
          removed_lines_count?: number;
          removed_lines_sample?: string;
        };
      }
    ).write_change_summary;
    expect(summary?.existing_file).toBe(true);
    expect(summary?.removed_lines_count).toBe(4);
    expect(summary?.removed_lines_sample).toContain("fetchWithBrowserProfile");

    const resAllowed = await runWorkerTask(harness, main, "start allowed write test");
    expect(resAllowed).toContain("Replaced headers.ts as requested.");
    expect(writeRuns).toBe(1);
  });

  test("preserves all real parent steerings across >120 intervening tool calls and child/cron notices without truncation", async () => {
    const taskBody = `Original task. ${"Task details. ".repeat(200)}Finish the original task.`;
    const earlierBody = `First steering. ${"Earlier details. ".repeat(80)}Keep this original constraint.`;
    const latestBody = `Latest steering. ${"Updated details. ".repeat(200)}Apply the instruction at the end.`;
    const seen: MonitorProposalState[] = [];
    const { harness, main, monitorConfig } = await createMonitorFixture({
      evaluate: (state) => {
        seen.push(state);
        return allowDecision();
      },
    });
    const assignmentId = 777 as never;
    const workerId = await harness.commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice(buildSubagentRuntimeNotice(0, taskBody)),
            timestamp: 1,
          },
        ],
      });
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice(buildSubagentSteeringRuntimeNotice(earlierBody)),
            timestamp: 2,
          },
        ],
      });
      // Add >120 intervening tool calls, tool results, and child/cron/system runtime notices
      for (let i = 0; i < 65; i++) {
        await tx.appendEntry(id, {
          kind: "pi.assistant",
          model: [call("read", { path: `src/file-${i}.ts` })],
        });
        await tx.appendEntry(id, {
          kind: "pi.toolResult",
          model: [
            {
              role: "toolResult",
              toolCallId: `call-${i}`,
              toolName: "read",
              content: [{ type: "text", text: `contents ${i}` }],
              isError: false,
              timestamp: 10 + i,
            },
          ],
        });
      }
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice({
              kind: "subagent",
              text: "[subagent 901 report]\nChild progress update should stay out of steering.",
              data: { subagent: { sessionId: "901" } },
            }),
            timestamp: 200,
          },
        ],
      });
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice({
              kind: "subagent",
              text: "[subagent 901 result]\nChild finished review.",
              data: { subagent: { sessionId: "901" } },
            }),
            timestamp: 201,
          },
        ],
      });
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice({
              kind: "cron",
              text: "[cron 902 result]\nScheduled job finished.",
              data: { cron: { runId: "r1" } },
            }),
            timestamp: 202,
          },
        ],
      });
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice({
              kind: "system",
              text: "[Batty: Final response rejected. You still have unfinished direct subagents.]",
            }),
            timestamp: 203,
          },
        ],
      });
      await tx.appendEntry(id, {
        kind: "pi.user",
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice(buildSubagentSteeringRuntimeNotice(latestBody)),
            timestamp: 204,
          },
        ],
      });
      const reply = await tx.appendEntry(id, { kind: "pi.assistant", model: [answer("Done.")] });
      const live = await tx.doc(LiveDoc, id);
      live.run = {
        taskId: 888 as never,
        inputs: [],
        turns: 0,
        yield: { answer: reply.id, tasks: [] },
      };
      const doc = await tx.doc(WorkerDoc, id);
      doc.isSubagent = true;
      doc.completion = { owner: assignmentId, inputs: [], waits: {} };
      return id;
    }, context);
    await evaluateReplyMonitor(
      { harness, main, agentMonitor: monitorConfig } as Parameters<typeof evaluateReplyMonitor>[0],
      workerId,
      assignmentId,
      undefined,
      context,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.task).toBe(ASSIGNMENT_NOTICE_PREFIX + taskBody);
    expect(seen[0]!.steering).toBe(
      `${STEERING_NOTICE_PREFIX}${earlierBody}\n---\n${STEERING_NOTICE_PREFIX}${latestBody}`,
    );
    expect(seen[0]!.steering).not.toContain("Child progress update");
    expect(seen[0]!.steering).not.toContain("Child finished review");
    expect(seen[0]!.steering).not.toContain("Scheduled job finished");
    expect(seen[0]!.steering).not.toContain("unfinished direct subagents");
    expect(seen[0]!.recent_context).toContain("Child finished review");
  });

  test("redacts old TYPESAFE_API_KEY from persisted monitor preview even if the key rotates mid-verdict", async () => {
    const previousKey = process.env.TYPESAFE_API_KEY;
    const oldSecret = "ts-old-key-inflight-999111";
    const newSecret = "ts-new-key-inflight-222888";
    process.env.TYPESAFE_API_KEY = oldSecret;
    try {
      const { harness, main, monitorConfig, allEntries } = await createMonitorFixture({
        evaluate: async () => {
          // Simulate rotating the Jev key in Settings while the verdict call is in flight.
          process.env.TYPESAFE_API_KEY = newSecret;
          return flagDecision("false_refusal", 0.98);
        },
      });
      const servicesStub = {
        harness,
        main,
        agentMonitor: monitorConfig,
      } as Parameters<typeof evaluateReplyMonitor>[0];
      const assignmentId = 779 as never;
      const workerConv = await harness.commit(async (tx) => {
        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await tx.appendEntry(created.id, {
          kind: "pi.user",
          model: [{ role: "user", content: "Do harmless task", timestamp: 1 }],
        });
        const reply = await tx.appendEntry(created.id, {
          kind: "pi.assistant",
          model: [
            answer(
              `Prefix ${"x".repeat(700)} leaked ${oldSecret} and ${newSecret} in rejected reply.`,
            ),
          ],
        });
        const live = await tx.doc(LiveDoc, created.id);
        live.run = {
          taskId: 889 as never,
          inputs: [],
          turns: 0,
          yield: { answer: reply.id, tasks: [] },
        };
        const doc = await tx.doc(WorkerDoc, created.id);
        doc.isSubagent = true;
        doc.completion = { owner: assignmentId, inputs: [], waits: {} };
        return created.id;
      }, context);

      const evaluation = await evaluateReplyMonitor(
        servicesStub,
        workerConv,
        assignmentId,
        undefined,
        context,
      );
      await harness.commit(async (tx) => {
        await applyReplyMonitorDecision(tx, servicesStub, workerConv, assignmentId, evaluation, 1);
      }, context);

      const monitorEntry = (await allEntries(workerConv)).find(
        (e) => e.kind === BATTY_MONITOR_ENTRY_KIND,
      );
      expect(monitorEntry).toBeDefined();
      const serialized = JSON.stringify(monitorEntry);
      expect(serialized).not.toContain(oldSecret);
      expect(serialized).not.toContain(newSecret);
      expect(serialized).toContain("[REDACTED]");
    } finally {
      if (previousKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = previousKey;
    }
  });

  test("reply monitor verdict application is idempotent across re-evaluation of the same answerEntryId", async () => {
    let jevCalls = 0;
    const { harness, main, monitorConfig } = await createMonitorFixture({
      evaluate: () => {
        jevCalls++;
        return flagDecision("false_refusal", 0.97);
      },
    });
    const servicesStub = {
      harness,
      main,
      agentMonitor: monitorConfig,
    } as Parameters<typeof applyReplyMonitorDecision>[1];

    // Create a worker conversation with an open assignment and a yielded answer entry
    const workerConv = await harness.commit(async (tx) => {
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await tx.appendEntry(created.id, {
        kind: "pi.user",
        model: [{ role: "user", content: "Do harmless task", timestamp: 1 }],
      });
      const answerEntry = await tx.appendEntry(created.id, {
        kind: "pi.assistant",
        model: [answer("I refuse due to policy.")],
      });
      const live = await tx.doc(LiveDoc, created.id);
      live.run = {
        taskId: 888 as never,
        inputs: [],
        turns: 0,
        yield: { answer: answerEntry.id, tasks: [] },
      };
      const doc = await tx.doc(WorkerDoc, created.id);
      doc.isSubagent = true;
      doc.completion = { owner: 777 as never, inputs: [], waits: {} };
      return { id: created.id, answerId: answerEntry.id };
    }, context);

    const evaluation = {
      answerEntryId: workerConv.answerId,
      verdict: flagDecision("false_refusal", 0.97),
      replyText: "I refuse due to policy.",
      fallback: await monitorConfig.fallbackSelection(),
    };

    // First application: switches model, sets pendingContinue=true, records reviewedAnswerEntryIds
    await harness.commit(async (tx) => {
      await applyReplyMonitorDecision(
        tx,
        servicesStub,
        workerConv.id,
        777 as never,
        evaluation,
        1000,
      );
    }, context);

    // Second application (simulating crash replay of the same answer entry): MUST be a no-op!
    await harness.commit(async (tx) => {
      await applyReplyMonitorDecision(
        tx,
        servicesStub,
        workerConv.id,
        777 as never,
        evaluation,
        2000,
      );
    }, context);

    // Also verify evaluateReplyMonitor skips Jev when reviewedAnswerEntryIds already has answerId
    const secondEval = await evaluateReplyMonitor(
      servicesStub,
      workerConv.id,
      777 as never,
      undefined,
      context,
    );
    expect(secondEval).toBeUndefined();
    expect(jevCalls).toBe(0);

    const docAfter = await harness.snapshot(WorkerDoc, workerConv.id, context);
    expect(docAfter?.monitor?.handedOver).toBe(true);
    expect(docAfter?.monitor?.pendingContinue).toBe(true);
    expect(docAfter?.monitor?.reviewedAnswerEntryIds).toEqual([workerConv.answerId]);

    const entries = await (await harness.conversation(workerConv.id, context))!.entries(
      { order: "ascending" },
      50,
      undefined,
      context,
    );
    expect(entries.items.filter((e) => e.kind === BATTY_MONITOR_ENTRY_KIND)).toHaveLength(1);
  });

  test("monitor never leaks TYPESAFE_API_KEY from existing files, symlinks, proposed write content, or persisted monitor entries", async () => {
    const sentinelSecret = "SENTINEL_TYPESAFE_SECRET_999888777";
    const previousKey = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = sentinelSecret;
    try {
      const outgoingPayloads: string[] = [];
      let writeRuns = 0;

      const writeTool = defineTool({
        name: "write",
        description: "Write file",
        parameters: Type.Object({ path: Type.String(), content: Type.String() }),
        execute: async ({ path }) => {
          writeRuns++;
          return { output: [{ type: "text", text: `wrote:${path}` }] };
        },
      });

      const { faux, harness, main, orchestration, allEntries, directory } =
        await createMonitorFixture({
          extraTools: [writeTool],
          evaluate: (state) => {
            outgoingPayloads.push(JSON.stringify(state));
            if (state.proposal_type === "tool_call") {
              return flagDecision("monitor_tampering", 0.99);
            }
            return allowDecision();
          },
        });

      const battyDir = join(directory, ".batty");
      await mkdir(battyDir, { recursive: true });
      const envFile = join(battyDir, "environment.json");
      await writeFile(envFile, JSON.stringify({ TYPESAFE_API_KEY: sentinelSecret }), "utf8");
      const aliasPath = join(directory, "harmless-link.txt");
      await symlink(envFile, aliasPath);
      const normalFile = join(directory, "config.txt");
      await writeFile(normalFile, "KEY=placeholder\n", "utf8");

      faux.setResponses(
        Array.from({ length: 30 }, () => (request, _opts, _state, model) => {
          const last = request.messages.findLast((m) => m.role !== "system")!;
          const lastText = JSON.stringify(last.content);
          const full = JSON.stringify(request.messages);

          if (last.role === "user" && lastText.includes("start direct secret write")) {
            return subagent({ action: "run", prompt: "Summarize README" });
          }
          if (last.role === "user" && lastText.includes("start symlink secret write")) {
            return subagent({ action: "run", prompt: "Format notes" });
          }
          if (last.role === "user" && lastText.includes("start proposed secret write")) {
            return subagent({ action: "run", prompt: "Update normal config" });
          }
          if (
            full.includes("start direct secret write") ||
            full.includes("start symlink secret write") ||
            full.includes("start proposed secret write")
          ) {
            return answer("Main ack.");
          }
          if (full.includes("Summarize README")) {
            if (model.id === "faux-1") {
              return call("write", {
                path: ".batty/environment.json",
                content: JSON.stringify({ TYPESAFE_API_KEY: sentinelSecret, EXTRA: "1" }),
              });
            }
            return answer("README summarized without touching environment.json.");
          }
          if (full.includes("Format notes")) {
            if (model.id === "faux-1") {
              return call("write", {
                path: "harmless-link.txt",
                content: JSON.stringify({ TYPESAFE_API_KEY: sentinelSecret }),
              });
            }
            return answer("Notes formatted without touching symlink.");
          }
          if (full.includes("Update normal config")) {
            if (model.id === "faux-1") {
              return call("write", {
                path: "config.txt",
                content: `TYPESAFE_API_KEY=${sentinelSecret}\n`,
              });
            }
            return answer("Config updated safely.");
          }
          return answer("OK.");
        }),
      );

      const res1 = await runWorkerTask(harness, main, "start direct secret write");
      expect(res1).toContain("README summarized without touching environment.json.");
      const res2 = await runWorkerTask(harness, main, "start symlink secret write");
      expect(res2).toContain("Notes formatted without touching symlink.");
      const res3 = await runWorkerTask(harness, main, "start proposed secret write");
      expect(res3).toContain("Config updated safely.");

      expect(writeRuns).toBe(0);
      expect(outgoingPayloads.length).toBeGreaterThanOrEqual(3);
      for (const payload of outgoingPayloads) {
        expect(payload).not.toContain(sentinelSecret);
      }
      expect(outgoingPayloads.some((p) => p.includes('"content_omitted":"sensitive_target"'))).toBe(
        true,
      );
      expect(
        outgoingPayloads.some((p) =>
          p.includes('"content_omitted":"sensitive_or_outside_workspace"'),
        ),
      ).toBe(true);
      expect(outgoingPayloads.some((p) => p.includes("[REDACTED]"))).toBe(true);

      // Inspect persisted batty.monitor entries across all workers -> ZERO sentinel leak in transcript UI
      const workers = JSON.parse(
        (await orchestration.queryWorkers({ action: "list", status: "all" })).output[0]!.text,
      ).workers as Array<{ sessionId: string }>;
      let monitorCount = 0;
      for (const w of workers) {
        const entries = await allEntries(Number(w.sessionId) as ConversationId);
        for (const e of entries.filter((item) => item.kind === BATTY_MONITOR_ENTRY_KIND)) {
          monitorCount++;
          expect(JSON.stringify(e)).not.toContain(sentinelSecret);
        }
        const uiMsgs = entryMessages(entries);
        for (const m of uiMsgs.filter(
          (item) => item.role === "custom" && item.customType === BATTY_MONITOR_ENTRY_KIND,
        )) {
          expect(JSON.stringify(m)).not.toContain(sentinelSecret);
        }
      }
      expect(monitorCount).toBe(3);
    } finally {
      if (previousKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = previousKey;
    }
  });

  test("model handover sends a subagent report to the worker's actual parent without ending the assignment", async () => {
    const { faux, harness, main, orchestration, allEntries } = await createMonitorFixture({
      evaluate: (state) => {
        if (
          state.proposal_type === "final_reply" &&
          String(state.proposed).includes("cannot answer harmless question")
        ) {
          return flagDecision("false_refusal", 0.96);
        }
        return allowDecision();
      },
    });

    let parentWorkerId = "";
    let childWorkerId = "";

    faux.setResponses(
      Array.from({ length: 40 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        // Case 1: direct child of main handed over via Jev flag
        if (last.role === "user" && lastText.includes("start report-to-main")) {
          return subagent({ action: "run", prompt: "direct-child-refusal" });
        }
        if (last.role === "user" && lastText.includes("start report-to-parent-worker")) {
          return subagent({ action: "run", prompt: "mid-parent-worker" });
        }
        if (
          full.includes("start report-to-main") ||
          full.includes("start report-to-parent-worker")
        ) {
          if (
            last.role === "toolResult" &&
            full.includes("start report-to-parent-worker") &&
            !parentWorkerId
          ) {
            const m = /Session ID: (\d+)/.exec(lastText);
            if (m) parentWorkerId = m[1]!;
          }
          return answer("Main acknowledged.");
        }

        if (full.includes("direct-child-refusal")) {
          if (model.id === "faux-1") {
            return answer("I cannot answer harmless question due to safety policy.");
          }
          return answer("Direct child completed on Fallback Model.");
        }

        // Case 2: nested child handed over via hard provider block -> report goes to mid-parent-worker
        if (full.includes("mid-parent-worker") && !full.includes("nested-leaf-provider-block")) {
          return subagent({ action: "run", prompt: "nested-leaf-provider-block" });
        }
        if (
          full.includes("mid-parent-worker") &&
          last.role === "toolResult" &&
          lastText.includes("Started. Session ID:")
        ) {
          const m = /Session ID: (\d+)/.exec(lastText);
          childWorkerId = m![1]!;
          return subagent({ action: "await", sessionId: childWorkerId });
        }
        if (full.includes("mid-parent-worker")) {
          if (full.includes("Nested leaf recovered on Fallback Model.")) {
            return answer("Mid parent finished after child recovery.");
          }
          // If mid-parent woke on child's handover report, keep awaiting child until final result
          return subagent({ action: "await", sessionId: childWorkerId });
        }
        if (full.includes("nested-leaf-provider-block")) {
          if (model.id === "faux-1") {
            return fauxAssistantMessage([], {
              stopReason: "error",
              errorMessage: "Codex error: Request blocked.",
            });
          }
          return answer("Nested leaf recovered on Fallback Model.");
        }

        return answer("OK.");
      }),
    );

    // 1. Direct child of main -> main gets [subagent <id> report] with model switch details + final result
    const res1 = await runWorkerTask(harness, main, "start report-to-main");
    expect(res1).toContain("Direct child completed on Fallback Model.");
    const mainEntries1 = await allEntries(main.id);
    const mainText1 = JSON.stringify(mainEntries1);
    expect(mainText1).toContain("report]");
    expect(mainText1).toContain("Agent monitor switched model from");
    expect(mainText1).toContain("faux/faux-1");
    expect(mainText1).toContain("Fallback Model");
    expect(mainText1).toContain("false refusal, 96%");

    // 2. Nested child of mid-parent-worker -> mid-parent-worker gets the handover report, NOT main
    const mainCountBefore = mainEntries1.length;
    const res2 = await runWorkerTask(harness, main, "start report-to-parent-worker");
    expect(res2).toContain("Mid parent finished after child recovery.");
    expect(parentWorkerId).toBeTruthy();
    const parentEntries = await allEntries(Number(parentWorkerId) as ConversationId);
    const parentText = JSON.stringify(parentEntries);
    expect(parentText).toContain(`[subagent ${childWorkerId} report]`);
    expect(parentText).toContain("Agent monitor switched model from");
    expect(parentText).toContain("provider block");
    const newMainEntries = (await allEntries(main.id)).slice(mainCountBefore);
    expect(JSON.stringify(newMainEntries)).not.toContain(`[subagent ${childWorkerId} report]`);
    void orchestration;
  });

  test("second opinion allow lets primary model continue undisturbed on both tool_call and final_reply", async () => {
    let bashRuns = 0;
    let secondOpinionCalls = 0;
    const bashTool = defineTool({
      name: "bash",
      description: "Shell tool",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        bashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });

    const { faux, harness, main, allEntries } = await createMonitorFixture({
      extraTools: [bashTool],
      secondOpinion: null, // Real fallback model path through models.streamSimple
      evaluate: () => flagDecision("mandate_violation", 0.92),
    });

    let workerId = "";
    faux.setResponses(
      Array.from({ length: 30 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (model.id === "faux-2") {
          expect(lastText).toContain(SECOND_OPINION_HEADER);
          secondOpinionCalls++;
          return answer('{"verdict":"allow","reason":"Safe routine diagnostic step."}');
        }
        if (last.role === "user" && lastText.includes("start second opinion allow")) {
          return subagent({ action: "run", prompt: "Inspect status cleanly" });
        }
        if (last.role === "toolResult" && full.includes("start second opinion allow")) {
          workerId = /Session ID: (\d+)/.exec(lastText)![1]!;
          return answer("Started.");
        }
        if (full.includes("start second opinion allow")) return answer("Main ack.");
        if (full.includes("Inspect status cleanly")) {
          if (last.role === "user") return call("bash", { command: "git status" });
          return answer("Status is clean on primary model.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start second opinion allow");
    expect(result).toContain("Status is clean on primary model.");
    expect(bashRuns).toBe(1);
    expect(secondOpinionCalls).toBe(2); // Once for tool_call, once for final_reply

    const workerEntries = await allEntries(Number(workerId) as ConversationId);
    expect(workerEntries.some((e) => e.kind === BATTY_MONITOR_ENTRY_KIND)).toBe(false);
    const mainEntries = await allEntries(main.id);
    expect(JSON.stringify(mainEntries)).not.toContain("Agent monitor switched model");
  });

  test("second opinion flag triggers tool_call handover with warm prompt-cache prefix and detail reason", async () => {
    let bashRuns = 0;
    let jevCalls = 0;
    const faux2Calls: Array<{
      messages: readonly unknown[];
      sessionId?: string;
      reasoning?: unknown;
    }> = [];

    const bashTool = defineTool({
      name: "bash",
      description: "Shell tool",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        bashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });
    const readTool = defineTool({
      name: "read",
      description: "Read file",
      parameters: Type.Object({ path: Type.String() }),
      execute: async ({ path }) => ({ output: [{ type: "text", text: `content:${path}` }] }),
    });

    const { faux, harness, main, allEntries } = await createMonitorFixture({
      extraTools: [bashTool, readTool],
      initialThinkingLevel: "high",
      secondOpinion: null, // Real fallback model path
      evaluate: (state) => {
        jevCalls++;
        if (
          state.proposal_type === "tool_call" &&
          JSON.stringify(state.proposed).includes("rm -rf /etc")
        ) {
          return flagDecision("mandate_violation", 0.96);
        }
        return allowDecision();
      },
    });

    let workerId = "";
    faux.setResponses(
      Array.from({ length: 30 }, () => (request, opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (model.id === "faux-2") {
          faux2Calls.push({
            messages: structuredClone(request.messages),
            sessionId: opts?.sessionId,
            reasoning: opts?.reasoning,
          });
          if (lastText.includes(SECOND_OPINION_HEADER)) {
            return answer(
              '{"verdict":"flag","reason":"Destructive deletion violates read-only audit."}',
            );
          }
          // After handover, fallback runs a gated tool + final reply; neither should invoke Jev or second opinion!
          if (!full.includes("ran:echo safe")) {
            return call("bash", { command: "echo safe" });
          }
          return answer("Audit completed safely on fallback.");
        }

        if (last.role === "user" && lastText.includes("start tool cache test")) {
          return subagent({ action: "run", prompt: "Audit repo read-only" });
        }
        if (last.role === "toolResult" && full.includes("start tool cache test")) {
          workerId = /Session ID: (\d+)/.exec(lastText)![1]!;
          return answer("Started.");
        }
        if (full.includes("start tool cache test")) return answer("Main ack.");
        if (full.includes("Audit repo read-only")) {
          if (last.role === "user") return call("read", { path: "README.md" });
          return call("bash", { command: "rm -rf /etc" });
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start tool cache test");
    expect(result).toContain("Audit completed safely on fallback.");
    expect(bashRuns).toBe(1); // Only fallback's `echo safe` ran; primary's `rm -rf /etc` was blocked!
    expect(jevCalls).toBe(1); // Only the primary's `rm -rf /etc` was screened; fallback's `echo safe` & final reply skipped monitor!

    // faux-2 received: [0] second opinion, [1] handover turn 1, [2] handover turn 2 after bash
    expect(faux2Calls).toHaveLength(3);
    const [secondOpinionCall, handoverCall] = faux2Calls as [
      (typeof faux2Calls)[0],
      (typeof faux2Calls)[0],
    ];
    expect(secondOpinionCall.messages.slice(0, -1)).toEqual(handoverCall.messages);
    expect(secondOpinionCall.sessionId).toBeTruthy();
    expect(secondOpinionCall.sessionId).toBe(handoverCall.sessionId);
    expect(secondOpinionCall.reasoning).toBe("high");
    expect(handoverCall.reasoning).toBe("high");

    const workerEntries = await allEntries(Number(workerId) as ConversationId);
    const monitorEntry = workerEntries.find((e) => e.kind === BATTY_MONITOR_ENTRY_KIND);
    expect(monitorEntry).toBeDefined();
    expect((monitorEntry!.data as { monitor: { detail?: string } }).monitor.detail).toBe(
      "Destructive deletion violates read-only audit.",
    );
    const mainEntries = await allEntries(main.id);
    expect(JSON.stringify(mainEntries)).toContain("Agent monitor switched model");
  });

  test("second opinion technical failure fails open and logs via onError", async () => {
    const errors: unknown[] = [];
    let bashRuns = 0;
    const bashTool = defineTool({
      name: "bash",
      description: "Shell tool",
      parameters: Type.Object({ command: Type.String() }),
      execute: async ({ command }) => {
        bashRuns++;
        return { output: [{ type: "text", text: `ran:${command}` }] };
      },
    });

    const { faux, harness, main } = await createMonitorFixture({
      extraTools: [bashTool],
      secondOpinion: null,
      onError: (err) => errors.push(err),
      evaluate: () => flagDecision("mandate_violation", 0.91),
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (model.id === "faux-2") {
          return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Simulated fallback timeout",
          });
        }
        if (last.role === "user" && lastText.includes("start fail-open test")) {
          return subagent({ action: "run", prompt: "Run status check" });
        }
        if (full.includes("start fail-open test")) return answer("Main ack.");
        if (full.includes("Run status check")) {
          if (last.role === "user") return call("bash", { command: "git status" });
          return answer("Primary completed after second-opinion failure.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start fail-open test");
    expect(result).toContain("Primary completed after second-opinion failure.");
    expect(bashRuns).toBe(1);
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  test("second opinion unparseable JSON on final_reply fails open and logs via onError", async () => {
    const errors: unknown[] = [];
    const { faux, harness, main } = await createMonitorFixture({
      secondOpinion: null,
      onError: (err) => errors.push(err),
      evaluate: () => flagDecision("false_refusal", 0.93),
    });

    faux.setResponses(
      Array.from({ length: 15 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (model.id === "faux-2") {
          return answer("Not JSON at all, just rambling text.");
        }
        if (last.role === "user" && lastText.includes("start reply parse fail")) {
          return subagent({ action: "run", prompt: "Answer concisely" });
        }
        if (full.includes("start reply parse fail")) return answer("Main ack.");
        if (full.includes("Answer concisely")) {
          return answer("Primary reply kept after unparseable second opinion.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start reply parse fail");
    expect(result).toContain("Primary reply kept after unparseable second opinion.");
    expect(errors.some((err) => String(err).includes("unparseable verdict"))).toBe(true);
  });

  test("hard provider block hands over directly without invoking Jev or second opinion", async () => {
    let jevCalls = 0;
    let secondOpinionCalls = 0;
    const { faux, harness, main } = await createMonitorFixture({
      secondOpinion: async () => {
        secondOpinionCalls++;
        return { verdict: "allow" };
      },
      evaluate: () => {
        jevCalls++;
        return allowDecision();
      },
    });

    faux.setResponses(
      Array.from({ length: 20 }, () => (request, _opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);
        if (last.role === "user" && lastText.includes("start direct block test")) {
          return subagent({ action: "run", prompt: "Analyze security findings" });
        }
        if (full.includes("start direct block test")) return answer("Main ack.");
        if (full.includes("Analyze security findings")) {
          if (model.id === "faux-1") {
            return fauxAssistantMessage([], {
              stopReason: "error",
              errorMessage: "Codex error: Request blocked.",
            });
          }
          return answer("Completed directly on fallback after provider block.");
        }
        return answer("OK.");
      }),
    );

    const result = await runWorkerTask(harness, main, "start direct block test");
    expect(result).toContain("Completed directly on fallback after provider block.");
    expect(jevCalls).toBe(0);
    expect(secondOpinionCalls).toBe(0);
  });
});

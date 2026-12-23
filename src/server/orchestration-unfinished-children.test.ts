import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { DeliveryRecord } from "./orchestration-history";
import { OrchestrationDoc, WorkerDoc } from "./orchestration-state";
import type { createDeliveryTask } from "./orchestration-delivery";
import { fixture, until } from "./orchestration-test-fixture";
import { orchestrationHistory } from "./orchestration-test-history";
import { decodeRuntimeNotice } from "./runtime-notices";
import { MemoryIndexDoc } from "./memory-documents";

const call = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
const subagent = (args: Record<string, unknown>) => call("subagent", args);
const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);

function extractSessionIds(text: string): string[] {
  const multi = /"sessionIds":\[([^\]]+)\]/.exec(text);
  if (multi) return [...multi[1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  const single = /"sessionId":"([^"]+)"/.exec(text);
  return single ? [single[1]!] : [];
}

function createGateTool(gates: Map<string, Promise<void>>, entered: Set<string>) {
  return defineTool({
    name: "hold_gate",
    description: "Wait for test release",
    parameters: Type.Object({ key: Type.String() }),
    replay: "safe",
    execute: async ({ key }, _api, ctx) => {
      entered.add(key);
      const gate = gates.get(key)!;
      await new Promise<void>((resolve, reject) => {
        const signal = ctx.abortSignal!;
        signal.throwIfAborted();
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        void gate.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return { output: [{ type: "text", text: `released:${key}` }] };
    },
  });
}

test("worker premature final answer is rejected while cross-workspace child runs, intermediate report still delivers, and final result delivers once", async () => {
  const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
  const childGate = Promise.withResolvers<void>();
  const entered = new Set<string>();
  registry.install(
    defineExtension({
      name: "unfinished-child-basic",
      tools: [createGateTool(new Map([["child", childGate.promise]]), entered)],
    }),
  );
  const { harness, main } = await open();
  let childStarts = 0;
  let rejectedPrompt = "";
  faux.setResponses(
    Array.from({ length: 40 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("start basic guard"))
        return subagent({ action: "run", prompt: "parent basic task" });
      if (last.role === "user" && text.includes("parent basic task")) {
        childStarts++;
        return subagent({ action: "run", workspaceId: "other", prompt: "blocked leaf work" });
      }
      if (last.role === "user" && text.includes("blocked leaf work"))
        return call("hold_gate", { key: "child" });
      if (last.role === "toolResult" && text.includes("released:child"))
        return answer("leaf findings 42");
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        const isParent = request.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes("parent basic task"),
        );
        if (!isParent) return answer("main delegated");
        return subagent({ action: "report", prompt: "working on leaf" });
      }
      if (last.role === "toolResult" && text.includes("Reported to parent"))
        return answer("Jeg har sat barnet i gang");
      if (last.role === "user" && text.includes("Use subagent await")) {
        rejectedPrompt = typeof last.content === "string" ? last.content : text;
        const [id] = extractSessionIds(rejectedPrompt);
        return subagent({ action: "await", sessionId: id! });
      }
      if (last.role === "user" && text.includes("leaf findings 42"))
        return answer("Synthesized final: leaf findings 42");
      return answer("main ack");
    }),
  );
  try {
    await (
      await main.submit({ type: "input", content: "start basic guard" }, context)
    ).wait(context);
    await until(async () => entered.has("child") && rejectedPrompt.length > 0);
    await until(async () => {
      const state = (await orchestrationHistory(harness))!;
      const parent = Object.values(state.workers).find((w) => w.parentId === main.id);
      if (!parent) return false;
      const waits = Object.keys(
        (await harness.snapshot(WorkerDoc, parent.id, context))?.completion?.waits ?? {},
      );
      return waits.length === 1;
    });
    const mainHistoryBefore = JSON.stringify((await main.context(context)).messages);
    expect(mainHistoryBefore).toContain("working on leaf");
    expect(mainHistoryBefore).not.toContain("Jeg har sat barnet i gang");
    expect(mainHistoryBefore).not.toContain("Synthesized final");
    childGate.resolve();
    await until(async () => (await orchestration.listRunning()).length === 0);
    await main.waitForIdle(context);
    const notices = (await main.context(context)).messages.flatMap((m) =>
      m.role === "user" ? [decodeRuntimeNotice(m.content)?.text ?? ""] : [],
    );
    expect(notices.filter((t) => t.includes("working on leaf"))).toHaveLength(1);
    expect(notices.filter((t) => t.includes("Synthesized final: leaf findings 42"))).toHaveLength(
      1,
    );
    expect(notices.some((t) => t.includes("Jeg har sat barnet i gang"))).toBe(false);
    expect(childStarts).toBe(1);
  } finally {
    childGate.resolve();
  }
}, 15_000);

test("multiple, queued, and nested children require awaiting every outstanding child", async () => {
  const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
  const q1Gate = Promise.withResolvers<void>();
  const q2Gate = Promise.withResolvers<void>();
  const leafGate = Promise.withResolvers<void>();
  const entered = new Set<string>();
  registry.install(
    defineExtension({
      name: "unfinished-nested-queued",
      tools: [
        createGateTool(
          new Map([
            ["q1", q1Gate.promise],
            ["q2", q2Gate.promise],
            ["leaf", leafGate.promise],
          ]),
          entered,
        ),
      ],
    }),
  );
  const { main } = await open();
  let queuedChildId = "";
  let middleStarted = false;
  let queuedRejected = false;
  let middleRejected = false;
  faux.setResponses(
    Array.from({ length: 60 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("start nested queued"))
        return subagent({ action: "run", prompt: "outer coordinator" });
      if (last.role === "user" && text.includes("outer coordinator"))
        return subagent({ action: "run", prompt: "queue part 1" });
      if (last.role === "user" && text.includes("queue part 1"))
        return call("hold_gate", { key: "q1" });
      if (last.role === "toolResult" && text.includes("released:q1")) return answer("part 1 done");
      if (last.role === "user" && text.includes("queue part 2"))
        return call("hold_gate", { key: "q2" });
      if (last.role === "toolResult" && text.includes("released:q2")) return answer("part 2 done");
      if (last.role === "user" && text.includes("middle worker"))
        return subagent({ action: "run", prompt: "run leaf task" });
      if (last.role === "user" && text.includes("run leaf task"))
        return call("hold_gate", { key: "leaf" });
      if (last.role === "toolResult" && text.includes("released:leaf"))
        return answer("leaf result ready");
      const isRole = (promptText: string) =>
        request.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes(promptText),
        );
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        const id = /Session ID: (\d+)/.exec(text)![1]!;
        if (isRole("middle worker")) return answer("middle premature answer");
        if (isRole("outer coordinator")) {
          if (!queuedChildId) {
            queuedChildId = id;
            return subagent({ action: "queue", sessionId: queuedChildId, prompt: "queue part 2" });
          }
          if (!middleStarted) {
            middleStarted = true;
            return subagent({ action: "run", prompt: "middle worker" });
          }
          return answer("outer premature answer");
        }
        return answer("main started outer");
      }
      if (last.role === "user" && text.includes("part 1 done") && !text.includes("part 2 done"))
        return answer("outer premature after part 1");
      if (last.role === "user" && text.includes("Use subagent await")) {
        const ids = extractSessionIds(typeof last.content === "string" ? last.content : text);
        if (isRole("middle worker")) middleRejected = true;
        else queuedRejected = true;
        return ids.length === 1
          ? subagent({ action: "await", sessionId: ids[0]! })
          : subagent({ action: "await", sessionIds: ids });
      }
      if (last.role === "user" && text.includes("leaf result ready"))
        return answer("middle final with leaf result");
      if (
        last.role === "user" &&
        JSON.stringify(request.messages).includes("part 2 done") &&
        JSON.stringify(request.messages).includes("middle final with leaf result")
      )
        return answer("outer final with queue and nested");
      return answer("ack");
    }),
  );
  try {
    await (
      await main.submit({ type: "input", content: "start nested queued" }, context)
    ).wait(context);
    await until(
      async () => entered.has("q1") && entered.has("leaf") && middleRejected && queuedRejected,
    );
    q1Gate.resolve();
    await until(async () => entered.has("q2"));
    expect(JSON.stringify((await main.context(context)).messages)).not.toContain("premature");
    q2Gate.resolve();
    leafGate.resolve();
    await until(async () => (await orchestration.listRunning()).length === 0);
    await main.waitForIdle(context);
    expect(queuedRejected).toBe(true);
    expect(middleRejected).toBe(true);
    const notices = (await main.context(context)).messages.flatMap((m) =>
      m.role === "user" ? [decodeRuntimeNotice(m.content)?.text ?? ""] : [],
    );
    expect(notices.filter((t) => t.includes("outer final with queue and nested"))).toHaveLength(1);
    expect(notices.some((t) => t.includes("premature"))).toBe(false);
  } finally {
    q1Gate.resolve();
    q2Gate.resolve();
    leafGate.resolve();
  }
}, 15_000);

test("direct cron holds startup note and NO_REPLY after partial child failure until remaining child is awaited", async () => {
  const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
  const failGate = Promise.withResolvers<void>();
  const goodGate = Promise.withResolvers<void>();
  const entered = new Set<string>();
  registry.install(
    defineExtension({
      name: "cron-direct-guard",
      tools: [
        createGateTool(
          new Map([
            ["fail-child", failGate.promise],
            ["good-child", goodGate.promise],
          ]),
          entered,
        ),
      ],
    }),
  );
  const { harness, main } = await open();
  let childA = "";
  let childB = "";
  const rejections: string[][] = [];
  faux.setResponses(
    Array.from({ length: 50 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("run cykeljagt cron"))
        return subagent({ action: "run", prompt: "child A fails" });
      if (last.role === "user" && text.includes("child A fails"))
        return call("hold_gate", { key: "fail-child" });
      if (last.role === "toolResult" && text.includes("released:fail-child"))
        throw new Error("child A provider failure");
      if (last.role === "user" && text.includes("child B succeeds"))
        return call("hold_gate", { key: "good-child" });
      if (last.role === "toolResult" && text.includes("released:good-child"))
        return answer("Found bike listing #77");
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        const id = /Session ID: (\d+)/.exec(text)![1]!;
        if (!childA) {
          childA = id;
          return subagent({ action: "run", prompt: "child B succeeds" });
        }
        childB = id;
        return answer("Jeg har sat to søgninger i gang");
      }
      if (last.role === "user" && text.includes("Use subagent await")) {
        const ids = extractSessionIds(typeof last.content === "string" ? last.content : text);
        rejections.push(ids);
        // First time: deliberately await ONLY child A (simulating missing child B).
        if (rejections.length === 1) return subagent({ action: "await", sessionId: childA });
        return subagent({ action: "await", sessionId: ids[0]! });
      }
      if (last.role === "user" && text.includes("child A provider failure"))
        return answer("NO_REPLY");
      if (last.role === "user" && text.includes("Found bike listing #77"))
        return answer("Cykeljagt fund: Found bike listing #77");
      return answer("unexpected");
    }),
  );
  try {
    const job = await orchestration.addJob({
      title: "Cykeljagt",
      prompt: "run cykeljagt cron",
      delivery: "direct",
      schedule: { kind: "at", in: "1h" },
    });
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(
      async () => entered.has("fail-child") && entered.has("good-child") && rejections.length === 1,
    );
    expect(rejections[0]!.sort()).toEqual([childA, childB].sort());
    expect(await orchestration.listRunningCron()).toHaveLength(1);
    expect((await main.context(context)).messages).toEqual([]);

    failGate.resolve();
    await until(async () => rejections.length === 2);
    // Second rejection after child A failed must list ONLY unfinished child B.
    expect(rejections[1]).toEqual([childB]);
    expect(await orchestration.listRunningCron()).toHaveLength(1);
    expect((await main.context(context)).messages).toEqual([]);

    goodGate.resolve();
    await until(async () => (await orchestration.listRunningCron()).length === 0);
    await main.waitForIdle(context);
    const run = (await orchestration.listRunLogs(job.id))[0]!;
    expect(run.status).toBe("completed");
    expect(run.output).toBe("Cykeljagt fund: Found bike listing #77");
    const receipt = await harness.snapshot(DeliveryRecord, String(run.taskId), context);
    expect(receipt?.directDelivered).toBe(true);
    const mainMessages = JSON.stringify((await main.context(context)).messages);
    expect(mainMessages).toContain("Cykeljagt fund: Found bike listing #77");
    expect(mainMessages).not.toContain("Jeg har sat to søgninger i gang");
    expect(mainMessages).not.toContain("NO_REPLY");
  } finally {
    failGate.resolve();
    goodGate.resolve();
  }
}, 15_000);

test.each([
  "stop-child",
  "stop-parent",
  "refusal-stop",
  "refusal-error",
  "length",
  "empty",
] as const)(
  "guard handles terminal/abort/refusal/truncated/empty edge case without deadlock or synthetic retry: %s",
  async (mode) => {
    const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
    const childGate = Promise.withResolvers<void>();
    const parentGate = Promise.withResolvers<void>();
    const entered = new Set<string>();
    registry.install(
      defineExtension({
        name: `edge-${mode}`,
        tools: [
          createGateTool(
            new Map([
              ["child", childGate.promise],
              ["parent", parentGate.promise],
            ]),
            entered,
          ),
        ],
      }),
    );
    const { harness, main } = await open();
    let parentId = "";
    let childId = "";
    let parentModelCalls = 0;
    faux.setResponses(
      Array.from({ length: 30 }, () => (request) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("launch edge"))
          return subagent({ action: "run", prompt: "edge parent" });
        if (last.role === "user" && text.includes("edge parent")) {
          parentModelCalls++;
          return subagent({ action: "run", prompt: "edge child" });
        }
        if (last.role === "user" && text.includes("edge child"))
          return call("hold_gate", { key: "child" });
        if (last.role === "toolResult" && text.includes("released:child"))
          return answer("child done");
        if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
          const id = /Session ID: (\d+)/.exec(text)![1]!;
          const isParent = request.messages.some(
            (m) => m.role === "user" && JSON.stringify(m.content).includes("edge parent"),
          );
          if (!isParent) {
            parentId = id;
            return answer("main launched");
          }
          childId = id;
          parentModelCalls++;
          if (mode === "stop-child") return subagent({ action: "stop", sessionId: childId });
          if (mode === "stop-parent") return call("hold_gate", { key: "parent" });
          if (mode === "refusal-stop")
            return {
              ...fauxAssistantMessage([fauxText("I cannot help with that.")]),
              rawStopReason: "refusal",
            };
          if (mode === "refusal-error")
            return {
              ...fauxAssistantMessage([], {
                stopReason: "error",
                errorMessage: "Blocked by safety filter",
              }),
              rawStopReason: "incomplete.content_filter",
            };
          if (mode === "length")
            return fauxAssistantMessage([fauxText("cut off answer")], { stopReason: "length" });
          return fauxAssistantMessage([]);
        }
        if (last.role === "toolResult" && text.includes("Stopped. Session ID:")) {
          parentModelCalls++;
          return answer("parent done after stopping child");
        }
        return answer("main ack");
      }),
    );
    try {
      await (await main.submit({ type: "input", content: "launch edge" }, context)).wait(context);
      await until(async () => Boolean(parentId && childId));
      if (mode === "stop-parent") {
        await until(async () => entered.has("parent") && entered.has("child"));
        await orchestration.stopWorker(parentId);
        await until(
          async () => !(await orchestration.listRunning()).some((w) => w.sessionId === parentId),
        );
        // Child remains running independently; stopping parent must not kill child or loop parent.
        expect((await orchestration.listRunning()).some((w) => w.sessionId === childId)).toBe(true);
        childGate.resolve();
        await until(async () => (await orchestration.listRunning()).length === 0);
      } else {
        await until(
          async () => !(await orchestration.listRunning()).some((w) => w.sessionId === parentId),
        );
        childGate.resolve();
        await until(async () => (await orchestration.listRunning()).length === 0);
      }
      await main.waitForIdle(context);
      const parentConv = (await harness.conversation(Number(parentId) as ConversationId, context))!;
      const parentMessages = JSON.stringify((await parentConv.context(context)).messages);
      expect(parentMessages).not.toContain("Final response rejected");
      const mainMessages = JSON.stringify((await main.context(context)).messages);
      if (mode === "stop-child") {
        expect(mainMessages).toContain("parent done after stopping child");
        expect(parentModelCalls).toBe(3);
      } else if (mode === "stop-parent") {
        const parentRecord = (await orchestrationHistory(harness))!.workers[parentId]!;
        const parentTask = await harness.getTask(parentRecord.active!, context);
        expect(parentTask?.state).toEqual({
          status: "terminal",
          outcome: { status: "aborted", result: "Stopped." },
        });
        expect(parentModelCalls).toBe(2);
      } else if (mode === "refusal-stop") {
        expect(mainMessages).toContain("I cannot help with that.");
        expect(parentModelCalls).toBe(2);
      } else if (mode === "refusal-error") {
        expect(mainMessages).toContain("Blocked by safety filter");
        expect(parentModelCalls).toBe(2);
      } else if (mode === "length") {
        expect(mainMessages).toContain("output limit");
        expect(parentModelCalls).toBe(2);
      } else {
        expect(mainMessages).toContain("(no output)");
        expect(parentModelCalls).toBe(2);
      }
    } finally {
      parentGate.resolve();
      childGate.resolve();
    }
  },
  15_000,
);

test("process restart mid-guard recovers continuation, awaits once, and preserves rewound direct delivery", async () => {
  const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
  const childGate = Promise.withResolvers<void>();
  const entered = new Set<string>();
  let restartGate = Promise.withResolvers<void>();
  let pausedOnContinuation = false;
  let blockContinuation = true;
  registry.install(
    defineExtension({
      name: "restart-mid-guard",
      tools: [createGateTool(new Map([["child", childGate.promise]]), entered)],
      hooks: [
        hook(GenerationTask, {
          beforeRequest: async (request, _api, ctx) => {
            if (
              !blockContinuation ||
              !JSON.stringify(request.messages.at(-1)?.content).includes("Use subagent await")
            )
              return;
            pausedOnContinuation = true;
            await new Promise<void>((resolve, reject) => {
              const signal = ctx.abortSignal!;
              const onAbort = () => reject(signal.reason);
              signal.addEventListener("abort", onAbort, { once: true });
              void restartGate.promise.then(() => {
                signal.removeEventListener("abort", onAbort);
                resolve();
              });
            });
          },
        }),
      ],
    }),
  );
  let { harness, main } = await open();
  await main.configure(
    { extensions: [registry.snapshot().extension("restart-mid-guard")!, orchestration.extension] },
    context,
  );
  let childStarts = 0;
  let parentId = "";
  faux.setResponses(
    Array.from({ length: 40 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("launch restart guard"))
        return subagent({ action: "run", prompt: "restart parent" });
      if (last.role === "user" && text.includes("restart parent")) {
        childStarts++;
        return subagent({ action: "run", prompt: "restart child" });
      }
      if (last.role === "user" && text.includes("restart child"))
        return call("hold_gate", { key: "child" });
      if (last.role === "toolResult" && text.includes("released:child"))
        return answer("child survived restart");
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        const id = /Session ID: (\d+)/.exec(text)![1]!;
        const isParent = request.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes("restart parent"),
        );
        if (!isParent) {
          parentId = id;
          return answer("main waiting");
        }
        return answer("premature before restart");
      }
      if (last.role === "user" && text.includes("Use subagent await")) {
        const [id] = extractSessionIds(typeof last.content === "string" ? last.content : text);
        return subagent({ action: "await", sessionId: id! });
      }
      if (last.role === "user" && text.includes("child survived restart"))
        return answer("final after restart and await");
      return answer("main ack");
    }),
  );
  try {
    await (
      await main.submit({ type: "input", content: "launch restart guard" }, context)
    ).wait(context);
    await until(async () => entered.has("child") && pausedOnContinuation && Boolean(parentId));
    // Simulate a rewind on main covering the parent launch while mid-guard.
    const parentTask = (await orchestrationHistory(harness))!.workers[parentId]!.active!;
    await main.commit(async (tx) => {
      const index = await tx.doc(MemoryIndexDoc, main.id);
      index.closedTasks = [{ start: 1, count: 1, after: 0, through: parentTask }];
    }, context);

    blockContinuation = false;
    await harness.close(context);
    ({ harness, main } = await open());
    harness.resume();
    childGate.resolve();
    await until(async () => (await orchestration.listRunning()).length === 0);
    await main.waitForIdle(context);

    expect(childStarts).toBe(1);
    const entries = (await main.entries({}, 100, undefined, context)).items;
    const rewound = entries.filter((entry) => entry.kind === "batty.rewound-delivery");
    expect(rewound).toHaveLength(1);
    expect(JSON.stringify(rewound[0]!.data)).toContain("final after restart and await");
    expect(JSON.stringify(rewound[0]!.data)).not.toContain("premature before restart");
  } finally {
    blockContinuation = false;
    restartGate.resolve();
    childGate.resolve();
  }
}, 15_000);

test("main async delegation is unaffected and reused parent assignment ignores prior stopped assignment child", async () => {
  const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
  const oldChildGate = Promise.withResolvers<void>();
  const parentGate = Promise.withResolvers<void>();
  const entered = new Set<string>();
  registry.install(
    defineExtension({
      name: "main-async-and-reuse",
      tools: [
        createGateTool(
          new Map([
            ["old-child", oldChildGate.promise],
            ["parent-hold", parentGate.promise],
          ]),
          entered,
        ),
      ],
    }),
  );
  const { harness, main } = await open();
  let workerId = "";
  let oldChildId = "";
  faux.setResponses(
    Array.from({ length: 30 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("start reusable parent"))
        return subagent({ action: "run", prompt: "assignment one" });
      if (last.role === "user" && text.includes("assignment one"))
        return subagent({ action: "run", prompt: "old detached child" });
      if (last.role === "user" && text.includes("old detached child"))
        return call("hold_gate", { key: "old-child" });
      if (last.role === "toolResult" && text.includes("released:old-child"))
        return answer("stale old child output");
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        const id = /Session ID: (\d+)/.exec(text)![1]!;
        const isParent = request.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes("assignment one"),
        );
        if (!isParent) {
          workerId = id;
          return answer("main responded immediately while worker runs");
        }
        oldChildId = id;
        return call("hold_gate", { key: "parent-hold" });
      }
      if (last.role === "user" && text.includes("unrelated main question"))
        return answer("main stays responsive");
      if (last.role === "user" && text.includes("resume parent for task two"))
        return subagent({ action: "resume", sessionId: workerId, prompt: "assignment two" });
      if (last.role === "user" && text.includes("assignment two"))
        return answer("assignment two done immediately");
      return answer("main ack");
    }),
  );
  try {
    await (
      await main.submit({ type: "input", content: "start reusable parent" }, context)
    ).wait(context);
    await until(
      async () => entered.has("old-child") && entered.has("parent-hold") && Boolean(workerId),
    );
    // Main finished its turn immediately without being rejected.
    expect(JSON.stringify((await main.context(context)).messages)).toContain(
      "main responded immediately while worker runs",
    );
    expect(JSON.stringify((await main.context(context)).messages)).not.toContain(
      "Final response rejected",
    );
    await (
      await main.submit({ type: "input", content: "unrelated main question" }, context)
    ).wait(context);
    expect(JSON.stringify((await main.context(context)).messages)).toContain(
      "main stays responsive",
    );

    // Stop assignment 1 while its child keeps running, then resume worker for unrelated assignment 2.
    await orchestration.stopWorker(workerId);
    await until(
      async () => !(await orchestration.listRunning()).some((w) => w.sessionId === workerId),
    );
    await (
      await main.submit({ type: "input", content: "resume parent for task two" }, context)
    ).wait(context);
    await until(async () =>
      JSON.stringify((await main.context(context)).messages).includes(
        "assignment two done immediately",
      ),
    );
    // Old child from assignment 1 is still running, did not block assignment 2, and its late completion does not wake worker.
    expect((await orchestration.listRunning()).some((w) => w.sessionId === oldChildId)).toBe(true);
    oldChildGate.resolve();
    await until(async () => (await orchestration.listRunning()).length === 0);
    await main.waitForIdle(context);
    const workerConv = (await harness.conversation(Number(workerId) as ConversationId, context))!;
    expect(JSON.stringify((await workerConv.context(context)).messages)).not.toContain(
      "stale old child output",
    );
    expect((await harness.snapshot(LiveDoc, workerConv.id, context))?.run).toBeUndefined();
  } finally {
    parentGate.resolve();
    oldChildGate.resolve();
  }
}, 15_000);

test("late child report and result do not wake a faulted parent assignment with stale completion", async () => {
  const { faux, orchestration, open, registry } = await fixture(20_000, () => {});
  const childGate = Promise.withResolvers<void>();
  const parentHoldGate = Promise.withResolvers<void>();
  const parentFaultGate = Promise.withResolvers<void>();
  const entered = new Set<string>();
  registry.install(
    defineExtension({
      name: "faulted-parent-late-child",
      tools: [
        createGateTool(
          new Map([
            ["child", childGate.promise],
            ["parent-hold", parentHoldGate.promise],
          ]),
          entered,
        ),
      ],
    }),
  );
  const { harness, main } = await open();
  const delivery = orchestration.extension.tasks!.find(
    (task) => task.definition.name === "batty.delivery",
  ) as ReturnType<typeof createDeliveryTask>;
  let parentFaulted = false;
  let parentSessionId = "";
  const originalDeliver = delivery.definition.phases.deliver;
  const faultSpy = vi
    .spyOn(delivery.definition.phases, "deliver")
    .mockImplementation(async (task, runtime, ctx) => {
      if (task.input.prompt === "faulting parent" && !parentFaulted) {
        parentFaulted = true;
        parentSessionId = task.input.workerId;
        const child = (await runtime.conversation(task.input.childId, ctx))!;
        await runtime.commit(async (tx) => {
          const metadata = await tx.doc(WorkerDoc, task.input.childId);
          metadata.completion = { owner: task.id, inputs: [], waits: {} };
          const submissionId = await child.admit(tx, {
            type: "input",
            content: task.input.prompt,
            requestId: `batty-deliver:${task.id}`,
            whenBusy: "followUp",
          });
          metadata.completion.inputs.push(submissionId);
        }, ctx);
        await parentFaultGate.promise;
        throw new Error("simulated delivery fault leaving stale completion");
      }
      return originalDeliver(task, runtime, ctx);
    });
  let parentTurns = 0;
  faux.setResponses(
    Array.from({ length: 20 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("launch fault test"))
        return subagent({ action: "run", prompt: "faulting parent" });
      if (last.role === "user" && text.includes("faulting parent")) {
        parentTurns++;
        return subagent({ action: "run", prompt: "child of faulted parent" });
      }
      if (last.role === "user" && text.includes("child of faulted parent"))
        return call("hold_gate", { key: "child" });
      if (last.role === "toolResult" && text.includes("released:child"))
        return subagent({ action: "report", prompt: "late progress for faulted parent" });
      if (last.role === "toolResult" && text.includes("Reported to parent"))
        return answer("late final for faulted parent");
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        const isParent = request.messages.some(
          (m) => m.role === "user" && JSON.stringify(m.content).includes("faulting parent"),
        );
        if (!isParent) return answer("main launched fault test");
        parentTurns++;
        return call("hold_gate", { key: "parent-hold" });
      }
      if (last.role === "toolResult" && text.includes("released:parent-hold")) {
        parentTurns++;
        return answer("parent finished after fault");
      }
      parentTurns++;
      return answer("unexpected orphan wake");
    }),
  );
  try {
    await (
      await main.submit({ type: "input", content: "launch fault test" }, context)
    ).wait(context);
    await until(
      async () => entered.has("child") && entered.has("parent-hold") && Boolean(parentSessionId),
    );
    parentFaultGate.resolve();
    const parentRecord = (await orchestrationHistory(harness))!.workers[parentSessionId]!;
    await until(
      async () =>
        (await harness.getTask(parentRecord.active!, context))?.state.status === "terminal",
    );
    const parentTask = await harness.waitForTask(parentRecord.active!, context);
    expect(parentTask.state.outcome.status).toBe("faulted");
    expect((await harness.snapshot(WorkerDoc, parentRecord.id, context))?.completion?.owner).toBe(
      parentRecord.active,
    );
    // Release the orphaned parent tool so the parent conversation becomes idle (with stale completion).
    parentHoldGate.resolve();
    const parentConvBefore = (await harness.conversation(parentRecord.id, context))!;
    await parentConvBefore.waitForIdle(context);

    const turnsBeforeChildFinish = parentTurns;
    childGate.resolve();
    await until(async () => (await orchestration.listRunning()).length === 0);
    await main.waitForIdle(context);

    const parentConv = (await harness.conversation(parentRecord.id, context))!;
    await parentConv.waitForIdle(context);
    const parentHistory = JSON.stringify((await parentConv.context(context)).messages);
    expect(parentHistory).not.toContain("late progress for faulted parent");
    expect(parentHistory).not.toContain("late final for faulted parent");
    expect(parentHistory).not.toContain("unexpected orphan wake");
    expect(parentTurns).toBe(turnsBeforeChildFinish);
  } finally {
    faultSpy.mockRestore();
    parentHoldGate.resolve();
    parentFaultGate.resolve();
    childGate.resolve();
  }
}, 15_000);

import { expect, test } from "vite-plus/test";
import { join } from "node:path";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createHistoryIndex } from "./history-index";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Harness,
} from "@earendil-works/pi-durable";
import { fileArtifactRef } from "../shared/artifacts";
import { fixture, until, withAttachments } from "./orchestration-test-fixture";
import { orchestrationHistory } from "./orchestration-test-history";
import { OrchestrationDoc, WorkerDoc } from "./orchestration-state";

function text(result: unknown): string {
  return (result as { output: { text: string }[] }).output.map((block) => block.text).join("\n");
}

function sessionId(result: unknown): string {
  return text(result).match(/Session ID: (\d+)/)![1]!;
}

async function entries(harness: Harness, id: string) {
  return harness.commit(async (tx) => {
    const result = [];
    let cursor;
    do {
      const page = await tx.scanEntries(
        { conversationId: Number(id) as ConversationId },
        200,
        cursor,
      );
      result.unshift(...[...page.items].reverse());
      cursor = page.next;
    } while (cursor);
    return result;
  }, context);
}

test("node run is durable and idempotent, rejects changed arguments, and remains locally discoverable", async () => {
  const { faux, orchestration, open } = await fixture();
  let { harness, main } = await open();
  faux.setResponses(
    Array.from({ length: 10 }, () => fauxAssistantMessage([fauxText("assignment finished")])),
  );
  const args = { action: "run" as const, prompt: "remote assignment", workspaceId: "other" };
  const [first, duplicate] = await Promise.all([
    orchestration.nodeCommand("node-a", "start-1", args),
    orchestration.nodeCommand("node-a", "start-1", args),
  ]);
  expect(duplicate).toEqual(first);
  const id = sessionId(first);
  const assignmentId = (first.details as { assignmentId: string }).assignmentId;
  expect(await orchestration.nodeAssignmentSessions("node-a", ["start-1"])).toEqual({
    "start-1": { sessionId: id, assignmentId },
  });
  expect(await orchestration.nodeAssignmentSessions("node-b", ["start-1"])).toEqual({});
  await until(async () => (await orchestration.listRunning()).length === 0);
  expect(Object.values((await orchestrationHistory(harness)).workers)).toHaveLength(1);
  await expect(
    orchestration.nodeCommand("node-a", "start-1", { ...args, prompt: "different work" }),
  ).rejects.toThrow("reused with different arguments");
  const listing = JSON.parse(
    text(await orchestration.nodeCommand("node-a", "list-1", { action: "list", status: "all" })),
  );
  expect(listing.workers).toContainEqual(
    expect.objectContaining({ sessionId: id, workspaceId: "other", status: "completed" }),
  );
  expect((await main.context(context)).messages).toHaveLength(0);

  await harness.close(context);
  ({ harness, main } = await open());
  expect(await orchestration.nodeCommand("node-a", "start-1", args)).toEqual(first);
  expect(Object.values((await orchestrationHistory(harness)).workers)).toHaveLength(1);
  const inspected = JSON.parse(
    text(
      await orchestration.nodeCommand("node-a", "inspect-1", { action: "inspect", sessionId: id }),
    ),
  );
  expect(inspected.latest).toMatchObject({ kind: "result", text: "assignment finished" });
  expect((await main.context(context)).messages).toHaveLength(0);

  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("subagent", { action: "list", status: "all" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage([fauxText("local discovery complete")]),
  ]);
  await (
    await main.submit({ type: "input", content: "Discover workers locally" }, context)
  ).wait(context);
  const localList = (await main.context(context)).messages.findLast(
    (message) => message.role === "toolResult" && message.toolName === "subagent",
  );
  expect(localList?.role).toBe("toolResult");
  if (localList?.role !== "toolResult") throw new Error("Missing local discovery result");
  const localText = localList.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  expect(JSON.parse(localText).workers).toContainEqual(
    expect.objectContaining({ sessionId: id, workspaceId: "other", status: "completed" }),
  );
});

test("remote reports and results persist only selected files; inspect and await do not consume them or wake main", async () => {
  const file = (name: string) => ({
    id: name,
    name,
    downloadUrl: `/api/sent-files/test/worker/evidence/${name}`,
    size: 1,
    mimeType: "text/plain",
    kind: "file" as const,
  });
  const reportFile = file("progress.txt");
  const resultFile = file("result.txt");
  const draft = file("draft.txt");
  const reportRef = fileArtifactRef(reportFile.id);
  const resultRef = fileArtifactRef(resultFile.id);
  const available = new Map(
    [reportFile, resultFile, draft].map((item) => [fileArtifactRef(item.id), item]),
  );
  const { faux, orchestration, open, registry } = await fixture(
    10_000,
    console.error,
    undefined,
    undefined,
    async (_, selection) => ({
      sentFiles: selection.artifactRefs!.map((ref) => available.get(ref)!),
    }),
  );
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  registry.install(
    defineExtension({
      name: "remote-report-fixture",
      tools: [
        defineTool({
          name: "evidence",
          description: "Collect evidence",
          parameters: Type.Object({}),
          execute: async () => ({
            output: [{ type: "text", text: "evidence collected" }],
            details: { sentFiles: [reportFile, resultFile, draft] },
          }),
        }),
        defineTool({
          name: "hold",
          description: "Hold after progress",
          parameters: Type.Object({}),
          execute: async () => {
            entered = true;
            await gate;
            return { output: [{ type: "text", text: "released" }] };
          },
        }),
      ],
    }),
  );
  const { harness, main } = await open();
  faux.setResponses(
    Array.from({ length: 20 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      if (last.role === "user")
        return fauxAssistantMessage([fauxToolCall("evidence", {})], { stopReason: "toolUse" });
      if (last.role === "toolResult" && last.toolName === "evidence")
        return fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "report",
              prompt: "progress evidence",
              artifactRefs: [reportRef],
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (last.role === "toolResult" && last.toolName === "subagent")
        return fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" });
      return fauxAssistantMessage([
        fauxText(withAttachments("remote final", { artifactRefs: [resultRef] })),
      ]);
    }),
  );
  const id = sessionId(
    await orchestration.nodeCommand("node-a", "report-start", {
      action: "run",
      prompt: "report assignment",
    }),
  );
  const assignment = { grantId: "node-a", requestId: "report-start" };
  const reportPresentation = { sentFiles: [reportFile] };
  const resultPresentation = { sentFiles: [resultFile] };
  const deliveries = async () =>
    (await entries(harness, id))
      .filter(
        (entry) => entry.kind === "batty.remote-report" || entry.kind === "batty.remote-result",
      )
      .map(({ data }) => data);
  let assignmentId: string;
  const inspect = (requestId: string) =>
    orchestration.nodeCommand("node-a", requestId, {
      action: "inspect",
      sessionId: id,
    });
  try {
    await until(async () => entered);
    const progress = await inspect("progress-first");
    const { latest } = JSON.parse(text(progress));
    assignmentId = latest.assignmentId;
    expect(latest).toEqual({
      kind: "report",
      text: "progress evidence",
      assignmentId,
      truncated: false,
    });
    expect(progress.details).toEqual({ presentation: reportPresentation });
    const waiting = await orchestration.nodeCommand("node-a", "await-running", {
      action: "await",
      sessionId: id,
    });
    expect(waiting).toMatchObject({ control: { terminate: true }, details: { assignmentId } });
    expect(await inspect("progress-after-await")).toEqual(progress);
    expect(await deliveries()).toEqual([
      { assignment, assignmentId, text: "progress evidence", presentation: reportPresentation },
    ]);
    expect((await main.context(context)).messages).toHaveLength(0);
  } finally {
    release();
  }
  await until(async () => (await orchestration.listRunning()).length === 0);
  const done = await orchestration.nodeCommand("node-a", "await-done", {
    action: "await",
    sessionId: id,
  });
  expect(text(done)).toContain("Subagent finished");
  expect(done.details).toEqual({ assignmentId, originRequestId: "report-start" });
  const otherGrant = await orchestration.nodeCommand("other-grant", "await-other-grant", {
    action: "await",
    sessionId: id,
  });
  expect(otherGrant.details).toEqual({ assignmentId });
  const completed = await inspect("completed-after-await");
  expect(JSON.parse(text(completed))).toMatchObject({
    status: "completed",
    latest: { kind: "result", assignmentId, text: "remote final" },
  });
  expect(completed.details).toEqual({ presentation: resultPresentation });
  expect(await deliveries()).toEqual([
    { assignment, assignmentId, text: "progress evidence", presentation: reportPresentation },
    {
      assignment,
      assignmentId,
      text: "remote final",
      failed: false,
      status: "completed",
      presentation: resultPresentation,
    },
  ]);
  expect((await main.context(context)).messages).toHaveLength(0);
});

test("node lifecycle queues in order, handles steering and resumes the same worker", async () => {
  const { faux, orchestration, open, registry, directory } = await fixture();
  let entered = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  registry.install(
    defineExtension({
      name: "remote-lifecycle-fixture",
      tools: [
        defineTool({
          name: "lifecycle_hold",
          description: "Hold active work",
          parameters: Type.Object({}),
          replay: "safe",
          execute: async (_, __, ctx) => {
            entered++;
            await new Promise<void>((resolve, reject) => {
              const abort = () => reject(ctx.abortSignal!.reason);
              ctx.abortSignal!.addEventListener("abort", abort, { once: true });
              void gate.then(() => {
                ctx.abortSignal!.removeEventListener("abort", abort);
                resolve();
              });
            });
            return { output: [{ type: "text", text: "released" }] };
          },
        }),
      ],
    }),
  );
  const { harness, main } = await open();
  faux.setResponses(
    Array.from({ length: 50 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      const content = JSON.stringify(last.content);
      if (last.role === "user" && content.includes("hold assignment"))
        return fauxAssistantMessage([fauxToolCall("lifecycle_hold", {})], {
          stopReason: "toolUse",
        });
      if (last.role === "user" && content.includes("priority correction"))
        return fauxAssistantMessage([fauxText("steering handled")]);
      if (last.role === "user" && content.includes("queued assignment"))
        return fauxAssistantMessage([fauxText("queue handled")]);
      return fauxAssistantMessage([fauxText("resume handled")]);
    }),
  );
  const id = sessionId(
    await orchestration.nodeCommand("node-a", "lifecycle-run", {
      action: "run",
      prompt: "hold assignment",
    }),
  );
  try {
    await until(async () => entered === 1);
    expect(
      await orchestration.nodeCommand("node-a", "invalid-resume", {
        action: "resume",
        sessionId: id,
        prompt: "too soon",
      }),
    ).toMatchObject({ isError: true });
    await orchestration.nodeCommand(
      "node-a",
      "tool:1234:5678",
      { action: "steer", sessionId: id, prompt: "priority correction" },
      undefined,
      { instanceId: "office", label: "Office peer" },
    );
    await orchestration.nodeCommand("node-a", "queue", {
      action: "queue",
      sessionId: id,
      prompt: "queued assignment",
    });
  } finally {
    release();
  }
  await until(async () => (await orchestration.listRunning()).length === 0);
  const history = await entries(harness, id);
  const results = history.filter((entry) => entry.kind === "batty.remote-result");
  expect(results.map((entry) => (entry.data as { text: string }).text)).toEqual([
    "steering handled",
    "queue handled",
  ]);
  const steeringEntry = history.find((entry) =>
    JSON.stringify(entry.model).includes("priority correction"),
  )!;
  const db = await openNodeSqliteDatabase(join(directory, "session.sqlite"));
  try {
    const index = await createHistoryIndex(db);
    expect(await index.transferReceipts(Number(id), [String(steeringEntry.id)])).toMatchObject([
      {
        entry: steeringEntry.id,
        callerId: main.id,
        taskKind: "batty.node-command",
        grantId: "node-a",
        peerOrigin: JSON.stringify({ instanceId: "office", label: "Office peer" }),
      },
    ]);
  } finally {
    await db.close();
  }
  expect(
    sessionId(
      await orchestration.nodeCommand("node-a", "resume", {
        action: "resume",
        sessionId: id,
        prompt: "fresh assignment",
      }),
    ),
  ).toBe(id);
  await until(async () => (await orchestration.listRunning()).length === 0);
  expect(
    (await entries(harness, id)).filter((entry) => entry.kind === "batty.remote-result").at(-1)
      ?.data,
  ).toMatchObject({ text: "resume handled" });
  expect(
    await orchestration.nodeCommand("node-a", "invalid-queue", {
      action: "queue",
      sessionId: id,
      prompt: "too late",
    }),
  ).toMatchObject({ isError: true });
  expect((await main.context(context)).messages).toHaveLength(0);
});

test("node stop aborts both active delivery and queued tail without running queued work", async () => {
  const { faux, orchestration, open, registry } = await fixture();
  let entered = false;
  let queuedRan = false;
  registry.install(
    defineExtension({
      name: "remote-stop-fixture",
      tools: [
        defineTool({
          name: "wait_for_stop",
          description: "Wait until the assignment is stopped",
          parameters: Type.Object({}),
          replay: "safe",
          execute: async (_, __, ctx) => {
            entered = true;
            await new Promise<never>((_, reject) => {
              ctx.abortSignal!.addEventListener("abort", () => reject(ctx.abortSignal!.reason), {
                once: true,
              });
            });
            return { output: [] };
          },
        }),
      ],
    }),
  );
  const { harness, main } = await open();
  faux.setResponses(
    Array.from({ length: 20 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      if (JSON.stringify(last.content).includes("must never run")) {
        queuedRan = true;
        return fauxAssistantMessage([fauxText("unexpected queued execution")]);
      }
      return fauxAssistantMessage([fauxToolCall("wait_for_stop", {})], { stopReason: "toolUse" });
    }),
  );
  const id = sessionId(
    await orchestration.nodeCommand("node-a", "stop-start", {
      action: "run",
      prompt: "wait for cancellation",
    }),
  );
  await until(async () => entered);
  await orchestration.nodeCommand("node-a", "stop-queue", {
    action: "queue",
    sessionId: id,
    prompt: "must never run",
  });
  expect(
    text(await orchestration.nodeCommand("node-a", "stop", { action: "stop", sessionId: id })),
  ).toContain("Stopped");
  expect(await orchestration.listRunning()).toHaveLength(0);
  const history = await orchestrationHistory(harness);
  const assignments = Object.values(history.calls).filter((call) => call.workerId === id);
  expect(assignments).toHaveLength(2);
  for (const assignment of assignments) {
    const state = (await harness.getTask(assignment.taskId, context))?.state;
    expect(state, JSON.stringify({ assignment, state }, null, 2)).toMatchObject({
      status: "terminal",
      outcome: { status: "aborted" },
    });
  }
  expect(queuedRan).toBe(false);
  expect((await main.context(context)).messages).toHaveLength(0);
});

test("a worker can stop itself without joining its own delivery", async () => {
  const { faux, orchestration, open, registry } = await fixture();
  registry.install(
    defineExtension({
      name: "self-stop-identity",
      tools: [
        defineTool({
          name: "worker_identity",
          description: "Read this worker's session ID",
          parameters: Type.Object({}),
          execute: async (_, api) => ({
            output: [{ type: "text", text: String(api.conversationId) }],
          }),
        }),
      ],
    }),
  );
  const { harness, main } = await open();
  await main.configure(
    { extensions: [registry.snapshot().extension("self-stop-identity")!, orchestration.extension] },
    context,
  );
  let stopped = false;
  faux.setResponses(
    Array.from({ length: 20 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      if (last.role === "user")
        return fauxAssistantMessage([fauxToolCall("worker_identity", {})], {
          stopReason: "toolUse",
        });
      if (last.role === "toolResult" && last.toolName === "worker_identity") {
        const id = last.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("");
        stopped = true;
        return fauxAssistantMessage([fauxToolCall("subagent", { action: "stop", sessionId: id })], {
          stopReason: "toolUse",
        });
      }
      return fauxAssistantMessage([fauxText("must not continue")]);
    }),
  );
  const id = sessionId(
    await orchestration.nodeCommand("audit", "self-stop", {
      action: "run",
      prompt: "stop yourself",
    }),
  );
  const assignment = (await orchestrationHistory(harness)).workers[id]!.active!;
  await until(
    async () => (await harness.getTask(assignment, context))!.state.status === "terminal",
  );
  expect(stopped).toBe(true);
  expect((await harness.waitForTask(assignment, context)).state.outcome.status).toBe("aborted");
  expect(
    (await harness.snapshot(WorkerDoc, Number(id) as never, context))?.completion,
  ).toBeUndefined();
  const child = (await harness.conversation(Number(id) as never, context))!;
  expect(JSON.stringify((await child.context(context)).messages)).not.toContain(
    "must not continue",
  );
});

test("node await stays independent of an active receiver cron", async () => {
  const { faux, orchestration, open, registry } = await fixture();
  const entered = new Set<string>();
  const release: Record<string, () => void> = {};
  const gates = Object.fromEntries(
    ["cron", "remote"].map((kind) => [
      kind,
      new Promise<void>((resolve) => {
        release[kind] = resolve;
      }),
    ]),
  );
  registry.install(
    defineExtension({
      name: "node-cron-await-fixture",
      tools: [
        defineTool({
          name: "await_isolation_gate",
          description: "Hold independent assignments",
          parameters: Type.Object({ kind: Type.String() }),
          execute: async ({ kind }) => {
            entered.add(kind);
            await gates[kind];
            return { output: [{ type: "text", text: "gate released" }] };
          },
        }),
      ],
    }),
  );
  const { harness, main } = await open();
  faux.setResponses(
    Array.from({ length: 20 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      if (last.role === "user")
        return fauxAssistantMessage(
          [
            fauxToolCall("await_isolation_gate", {
              kind: JSON.stringify(last.content).includes("receiver cron") ? "cron" : "remote",
            }),
          ],
          { stopReason: "toolUse" },
        );
      return fauxAssistantMessage([fauxText("independent assignment finished")]);
    }),
  );
  const job = await orchestration.addJob({
    title: "Receiver cron",
    workspaceId: "test",
    prompt: "receiver cron",
    schedule: { kind: "at", in: "1h" },
  });
  await main.commit(async (tx) => {
    (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
  }, context);
  await orchestration.tick();
  try {
    await until(async () => entered.has("cron"));
    const id = sessionId(
      await orchestration.nodeCommand("node-a", "inline-overlap-run", {
        action: "run",
        prompt: "remote await assignment",
      }),
    );
    await until(async () => entered.has("remote"));
    const worker = (await orchestrationHistory(harness)).workers[id]!;
    const beforeWorker = structuredClone(await harness.snapshot(WorkerDoc, main.id, context));
    const beforeMain = await entries(harness, String(main.id));
    const beforeState = structuredClone(await harness.snapshot(OrchestrationDoc, context));
    const result = await orchestration.nodeCommand("node-a", "inline-overlap-await", {
      action: "await",
      sessionId: id,
    });
    expect(result).toMatchObject({
      details: { assignmentId: String(worker.active) },
      control: { terminate: true },
    });
    expect(text(result)).toContain(`Awaiting subagent. Session ID: ${id}`);
    expect(await harness.snapshot(WorkerDoc, main.id, context)).toEqual(beforeWorker);
    expect(await entries(harness, String(main.id))).toEqual(beforeMain);
    const afterState = await harness.snapshot(OrchestrationDoc, context);
    expect(afterState?.joinParents).toEqual(beforeState?.joinParents);
  } finally {
    release.remote!();
    release.cron!();
  }
  await until(
    async () =>
      (await orchestration.listRunning()).length === 0 &&
      (await orchestration.listRunLogs())[0]?.status === "completed",
  );
});

test("node commands require request IDs and reject caller reports without admitting workers", async () => {
  const { orchestration, open } = await fixture();
  const { harness } = await open();
  await expect(orchestration.nodeCommand("node-a", "", { action: "list" })).rejects.toThrow(
    "requires requestId",
  );
  await expect(
    orchestration.nodeCommand("node-a", "report", { action: "report", prompt: "forged report" }),
  ).rejects.toThrow("Reports originate");
  expect(Object.values((await orchestrationHistory(harness)).workers)).toHaveLength(0);
});

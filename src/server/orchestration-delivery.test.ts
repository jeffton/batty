import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";

import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, InboxDoc } from "@earendil-works/pi-durable";

import { Type } from "typebox";

import { OrchestrationDoc } from "./orchestration.js";
import { orchestrationHistory } from "./orchestration-test-history.js";
import type { createDeliveryTask } from "./orchestration-delivery";

import { decodeRuntimeNotice } from "./runtime-notices.js";
import { projectEntry } from "./memory-projection.js";
import { registerPushCompletions } from "./push-completions.js";
import { entryMessages, type Runtime } from "./runtime.js";
import type { WebPushService } from "./web-push.js";

import { suppressAgentCompletionNotification } from "../shared/agent-notification.js";

import { cleanup, fixture, until, withAttachments } from "./orchestration-test-fixture.js";
import { siteArtifactRef } from "@/shared/artifacts";
import { DeliveryRecord } from "./orchestration-history.js";

// A cron's final report is a normal main turn.
test("main can await a worker started from a completed cron report", async () => {
  const { faux, orchestration, open, registry } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  registry.install(
    defineExtension({
      name: "cron-report-await",
      tools: [
        defineTool({
          name: "hold_report_worker",
          description: "Keep the worker running until main has awaited it",
          parameters: Type.Object({}),
          replay: "safe",
          execute: async () => {
            await gate;
            return { output: [{ type: "text", text: "worker released" }] };
          },
        }),
      ],
    }),
  );
  const { main } = await open();
  await main.configure({ cwd: "/tmp" }, context);
  const call = (args: Record<string, string>) =>
    fauxAssistantMessage([fauxToolCall("subagent", args)], { stopReason: "toolUse" });
  faux.setResponses(
    Array.from({ length: 20 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("scheduled report source"))
        return fauxAssistantMessage([fauxText("cron finished")]);
      if (last.role === "user" && text.includes("cron finished"))
        return call({ action: "run", prompt: "blocked report helper" });
      if (last.role === "user" && text.includes("blocked report helper"))
        return fauxAssistantMessage([fauxToolCall("hold_report_worker", {})], {
          stopReason: "toolUse",
        });
      if (last.role === "toolResult" && text.includes("Started. Session ID:"))
        return call({ action: "await", sessionId: text.match(/Session ID: (\d+)/)![1]! });
      return fauxAssistantMessage([fauxText("report work completed")]);
    }),
  );
  const job = await orchestration.addJob({
    title: "Scheduled test task",
    workspaceId: "test",
    prompt: "scheduled report source",
    schedule: { kind: "at", in: "1h" },
  });
  try {
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () =>
      (await main.context(context)).messages.some(
        (message) =>
          message.role === "toolResult" &&
          message.toolName === "subagent" &&
          !JSON.stringify(message.content).includes("Started. Session ID:"),
      ),
    );
    const messages = (await main.context(context)).messages;
    const awaited = messages.findLast(
      (message) => message.role === "toolResult" && message.toolName === "subagent",
    )!;
    expect(awaited).toMatchObject({ isError: false });
    expect(JSON.stringify(awaited.content)).toContain("Awaiting subagent. Session ID:");
    expect((await orchestration.listRunLogs(job.id))[0]!.status).toBe("completed");
    expect((await main.agent(context)).cwd).toBe("/tmp");
  } finally {
    release();
  }
  await until(async () => (await orchestration.listRunning()).length === 0);
  await main.waitForIdle(context);
}, 15000);

test.each([
  "NO_REPLY",
  " \nNO_REPLY\t",
  "normal result",
  "NO_REPLY with details",
  " \n\t",
  "(no output)",
  "error",
] as const)(
  "cron with $output preserves history and only delivers non-silent results",
  async (output) => {
    const { faux, orchestration, open } = await fixture();
    const { harness, main } = await open();
    await main.configure({ cwd: "/tmp" }, context);
    const delivered: unknown[] = [];
    const reportError = vi.fn();
    const stop = registerPushCompletions(
      { harness, main } as unknown as Runtime,
      {
        wellbeing: { pushMode: () => "send" } as WebPushService["wellbeing"],
        flushCaptures: async () => {},
        notifyAgentCompleted: async (state) => {
          if (!suppressAgentCompletionNotification(state)) delivered.push(state);
        },
      } as WebPushService,
      reportError,
    );
    cleanup.push(async () => stop());
    faux.setResponses([
      () => {
        if (output === "error") throw new Error("cron provider failure NO_REPLY");
        return fauxAssistantMessage([fauxText(output)]);
      },
      fauxAssistantMessage([fauxText("report received")]),
    ]);
    const job = await orchestration.addJob({
      title: "Scheduled test task",
      workspaceId: "test",
      prompt: "scheduled task",
      schedule: { kind: "at", in: "1h" },
    });
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    const before = (await main.context(context)).entries.length;
    await orchestration.tick();
    await until(async () => (await orchestration.listRunningCron()).length === 0);
    await main.waitForIdle(context);
    const run = (await orchestration.listRunLogs(job.id))[0]!;
    expect(run.status).toBe(output === "error" ? "failed" : "completed");
    expect(run.finishedAt).toBeDefined();
    expect((await orchestration.listJobs()).some((item) => item.id === job.id)).toBe(
      output === "error",
    );
    expect(run.job?.prompt).toBe("scheduled task");
    const outcome = (await harness.getTask(run.taskId, context))!.state.outcome!;
    expect(outcome.status).toBe(output === "error" ? "failed" : "completed");
    expect(outcome.result).toBe(run.output);
    if (output === "error") {
      expect(run.output).toContain(`Task ${run.sessionId} failed: model_error`);
      expect(run.output).toContain("cron provider failure NO_REPLY");
      expect(outcome).toMatchObject({ error: { message: run.output } });
    } else expect(run.output).toBe(output);
    const silent = !output.trim() || output.trim() === "NO_REPLY";
    const entries = (await main.context(context)).entries.slice(before);
    const reports = entries.filter((entry) =>
      entry.model?.some((message) => {
        if (message.role !== "user") return false;
        const notice = decodeRuntimeNotice(message.content);
        return notice?.text.includes(" result]");
      }),
    );
    expect(reports).toHaveLength(silent ? 0 : 1);
    if (silent) expect(entries).toHaveLength(0);
    const child = (await harness.conversation(Number(run.sessionId) as never, context))!;
    if (output !== "error")
      expect((await child.context(context)).messages).toContainEqual(
        expect.objectContaining({ role: "assistant", content: [fauxText(output)] }),
      );
    expect((await main.agent(context)).cwd).toBe("/tmp");
    // Drain the serialized push observer before asserting the silent cases.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (silent) expect(delivered).toHaveLength(0);
    else if (output !== "error") expect(delivered).toHaveLength(1);
    expect(reportError).not.toHaveBeenCalled();
  },
);

test("failed direct cron retains its failure across reopen, not draft attachments", async () => {
  const site = {
    kind: "site" as const,
    id: "failed-run-site",
    name: "Partial result",
    url: "/failed-run-site",
    public: false as const,
  };
  const siteRef = siteArtifactRef(site.id);
  const resolve = vi.fn(async () => ({ sites: [site] }));
  const { faux, orchestration, open, registry } = await fixture(
    10_000,
    console.error,
    undefined,
    undefined,
    resolve,
  );
  registry.install(
    defineExtension({
      name: "failed-cron-follow-up",
      tools: [
        defineTool({
          name: "continue_draft",
          description: "Continue the draft",
          parameters: Type.Object({}),
          execute: async () => ({ output: [fauxText("continued")] }),
        }),
      ],
    }),
  );
  let { harness, main } = await open();
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxText(withAttachments("draft before continuation", { artifactRefs: [siteRef] })),
        fauxToolCall("continue_draft", {}),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage(
      [fauxText(withAttachments("failed continuation", { artifactRefs: ["site:never-resolved"] }))],
      { stopReason: "error", errorMessage: "provider rejected continuation" },
    ),
    fauxAssistantMessage([fauxText("failure received")]),
  ]);
  const job = await orchestration.addJob({
    title: "Partial failure",
    prompt: "produce a partial artifact",
    delivery: "direct",
    schedule: { kind: "at", in: "1h" },
  });
  await main.commit(async (tx) => {
    (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
  }, context);
  await orchestration.tick();
  await until(async () => (await orchestration.listRunningCron()).length === 0);
  await main.waitForIdle(context);
  const run = (await orchestration.listRunLogs(job.id))[0]!;
  expect(run.status).toBe("failed");
  const receipt = await harness.snapshot(DeliveryRecord, String(run.taskId), context);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(Number(run.sessionId), {
    artifactRefs: [siteRef],
  });
  expect(receipt?.presentation).toBeUndefined();
  expect(receipt?.directDelivered).toBeUndefined();
  const failure = (await main.context(context)).messages
    .flatMap((message) => (message.role === "user" ? [decodeRuntimeNotice(message.content)] : []))
    .find((notice) => notice?.kind === "cron")!;
  expect(failure.text).toContain("provider rejected continuation");
  expect(failure.data?.runtimePresentation).toBeUndefined();
  expect(failure.data?.directDelivery).toBeUndefined();
  await harness.close(context);
  ({ harness, main } = await open());
  expect((await harness.getTask(run.taskId, context))?.state.outcome).toMatchObject({
    status: "failed",
    result: run.output,
    error: { message: run.output },
  });
  expect(
    (await harness.snapshot(DeliveryRecord, String(run.taskId), context))?.presentation,
  ).toBeUndefined();
  expect(entryMessages((await main.context(context)).entries)).toMatchObject([
    { role: "custom" },
    { role: "assistant", blocks: [fauxText("failure received")] },
  ]);
});

test("silent cron creates no report or steering while main is busy", async () => {
  const { faux, orchestration, open, registry } = await fixture();
  let entered = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  registry.install(
    defineExtension({
      name: "busy-main",
      tools: [
        defineTool({
          name: "hold",
          description: "hold main busy",
          parameters: Type.Object({}),
          replay: "safe",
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
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText(" \nNO_REPLY\t")]),
    fauxAssistantMessage([fauxText("main completed")]),
  ]);
  const submission = await main.submit({ type: "input", content: "hold main" }, context);
  await until(async () => entered);
  const before = (await main.context(context)).entries.length;
  const job = await orchestration.addJob({
    title: "Scheduled test task",
    prompt: "silent scheduled task",
    schedule: { kind: "at", in: "1h" },
  });
  try {
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () => (await orchestration.listRunLogs(job.id))[0]?.status === "completed");
    const run = (await orchestration.listRunLogs(job.id))[0]!;
    expect((await main.context(context)).entries).toHaveLength(before);
    expect(
      await harness.commit(
        (tx) => tx.submissionByRequest(main.id, `batty-report:${run.taskId}`),
        context,
      ),
    ).toBeUndefined();
  } finally {
    release();
  }
  await submission.wait(context);
  await main.waitForIdle(context);
  expect(
    JSON.stringify(
      (await main.context(context)).messages.filter((message) => message.role !== "system"),
    ),
  ).not.toContain("NO_REPLY");
});

test.each(
  ([false, true] as const).flatMap((busy) =>
    (["assistant", "direct"] as const).map((delivery) => [busy, delivery] as const),
  ),
)("cron final (main busy=%s, delivery=%s)", async (busy, delivery) => {
  const { faux, orchestration, open, registry } = await fixture();
  let entered = false;
  let release!: () => void;
  let cronEntered = false;
  let releaseCron!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cronGate = new Promise<void>((resolve) => {
    releaseCron = resolve;
  });
  registry.install(
    defineExtension({
      name: "cron-queue-test",
      tools: [
        defineTool({
          name: "hold",
          description: "hold main",
          parameters: Type.Object({}),
          replay: "safe",
          execute: async () => {
            entered = true;
            await gate;
            return { output: [{ type: "text", text: "released" }] };
          },
        }),
        defineTool({
          name: "hold_cron",
          description: "Hold cron delivery until the job is renamed",
          parameters: Type.Object({}),
          replay: "safe",
          execute: async () => {
            cronEntered = true;
            await cronGate;
            return { output: [{ type: "text", text: "cron released" }] };
          },
        }),
      ],
    }),
  );
  let { harness, main } = await open();
  let mainRequests = 0;
  faux.setResponses(
    Array.from({ length: 10 }, () => (request) => {
      if (
        request.messages.some(
          (message) => message.role === "user" && message.content === "hold main",
        )
      ) {
        mainRequests++;
        if (mainRequests === 2) {
          expect(
            request.messages.findLast((message) => message.role === "toolResult"),
          ).toMatchObject({ content: [fauxText("released")] });
          expect(JSON.stringify(request.messages)).not.toContain("missing_result");
        }
      }
      const last = request.messages.findLast((message) => message.role !== "system")!;
      if (last.role === "user" && JSON.stringify(last.content).includes("hold main"))
        return fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" });
      if (last.role === "user" && JSON.stringify(last.content).includes("scheduled work"))
        return fauxAssistantMessage([fauxToolCall("hold_cron", {})], { stopReason: "toolUse" });
      if (last.role === "toolResult" && last.toolName === "hold_cron")
        return fauxAssistantMessage([fauxText("cron final")]);
      return fauxAssistantMessage([
        fauxText(last.role === "toolResult" ? "main finished first" : "cron acknowledged"),
      ]);
    }),
  );
  const submission = busy
    ? await main.submit({ type: "input", content: "hold main" }, context)
    : undefined;
  if (busy) await until(async () => entered);
  const job = await orchestration.addJob({
    title: "Scheduled test task",
    workspaceId: "other",
    prompt: "scheduled work",
    delivery,
    schedule: { kind: "at", in: "1h" },
  });
  try {
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () => cronEntered);
    await orchestration.updateJob(job.id, { title: "Renamed during the run" });
    if (busy) await orchestration.removeJob(job.id);
    releaseCron();
    await until(async () => (await orchestration.listRunLogs(job.id))[0]?.status === "completed");
    if (busy) {
      await main.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, main.id);
        expect(inbox.items).toHaveLength(delivery === "direct" ? 0 : 1);
        if (delivery === "direct") return;
        expect(inbox.items[0]!.mode).toBe("followUp");
        const item = inbox.items[0]!;
        if (item.mode === "write") throw new Error("Expected a queued input");
        expect(decodeRuntimeNotice(item.content)?.kind).toBe("cron");
      }, context);
      if (delivery !== "direct")
        expect(JSON.stringify((await main.context(context)).messages)).not.toContain("cron final");
    }
  } finally {
    releaseCron();
    release();
  }
  await submission?.wait(context);
  await main.waitForIdle(context);
  const messages = (await main.context(context)).messages;
  const reports = messages.filter(
    (message) =>
      message.role === "user" &&
      decodeRuntimeNotice(message.content)?.kind === "cron" &&
      !decodeRuntimeNotice(message.content)?.data?.directDelivery,
  );
  expect(reports).toHaveLength(delivery === "direct" ? 0 : 1);
  const resultNotice = messages
    .filter((message) => message.role === "user")
    .map((message) => decodeRuntimeNotice(message.content))
    .find((notice) => notice?.kind === "cron")!;
  expect(resultNotice.text).toContain(
    delivery === "direct"
      ? "delivery=direct — already delivered to the user; do not redeliver"
      : "delivery=assistant — internal result, not delivered to the user",
  );
  const run = (await orchestration.listRunLogs(job.id))[0]!;
  const source = {
    title: job.title,
    jobId: job.id,
    runId: run.id,
    sessionId: run.sessionId,
  };
  expect(resultNotice.text).toContain(`Cron job: "${job.title}"`);
  expect(resultNotice.text).toContain(`run ID: ${run.id}, session ID: ${run.sessionId}`);
  expect(resultNotice.text).not.toContain("Renamed during the run");
  expect(resultNotice.data?.cron).toEqual({
    ...source,
    delivery,
    deliveredToUser: delivery === "direct",
  });
  expect(resultNotice.text).not.toContain(job.prompt);
  // The same delivery contract reaches the next model request after reconnect and
  // the OptChat leaf projection; it is not just UI-only metadata.
  const expectedText = resultNotice.text;
  await harness.close(context);
  ({ harness, main } = await open());
  faux.setResponses([
    (request) => {
      expect(JSON.stringify(request.messages)).toContain(JSON.stringify(expectedText).slice(1, -1));
      return fauxAssistantMessage([fauxText("next turn")]);
    },
  ]);
  await (await main.submit({ type: "input", content: "next user turn" }, context)).wait(context);
  const leaves = (await main.context(context)).entries.flatMap(projectEntry);
  expect(leaves.some((leaf) => leaf.kind === "note" && leaf.text.includes(expectedText))).toBe(
    true,
  );
  const replies = messages.filter((message) => message.role === "assistant");
  const transcript = entryMessages((await main.context(context)).entries);
  if (delivery === "direct") {
    expect(mainRequests).toBe(busy ? 2 : 0);
    expect(transcript).toContainEqual(
      expect.objectContaining({
        blocks: [fauxText("cron final")],
        role: "assistant",
        directDelivery: expect.objectContaining({ kind: "cron", ...source }),
      }),
    );
    return;
  }
  expect(transcript).toContainEqual(
    expect.objectContaining({
      role: "custom",
      data: expect.objectContaining({
        runtimeNotice: { text: `Cron: ${job.title}`, markdown: "cron final" },
      }),
    }),
  );
  expect(replies.at(-1)).toMatchObject({ content: [fauxText("cron acknowledged")] });
  if (busy) expect(replies.at(-2)).toMatchObject({ content: [fauxText("main finished first")] });
});

test("direct cron replays after committing the visible result without delivering it again", async () => {
  const site = {
    kind: "site" as const,
    id: "brief-site",
    name: "Brief",
    url: "/brief",
    public: false as const,
  };
  const siteRef = siteArtifactRef(site.id);
  const { faux, orchestration, open } = await fixture(
    10_000,
    console.error,
    undefined,
    undefined,
    async () => ({ sites: [site] }),
  );
  let { harness, main } = await open();
  const answer = vi.fn(() =>
    fauxAssistantMessage([
      fauxText(withAttachments("full briefing\nunchanged", { artifactRefs: [siteRef] })),
    ]),
  );
  faux.setResponses([
    (request) => {
      const prompt = JSON.stringify(request.messages);
      expect(prompt).toContain("You run in a separate execution scope");
      expect(prompt).not.toContain("You run inline in the permanent main conversation");
      return answer();
    },
  ]);
  const delivery = orchestration.extension.tasks!.find(
    (task) => task.definition.name === "batty.delivery",
  ) as ReturnType<typeof createDeliveryTask>;
  let interrupted = false;
  const report = delivery.definition.phases.report;
  const interrupt = vi
    .spyOn(delivery.definition.phases, "report")
    .mockImplementationOnce((task, runtime, ctx) =>
      report(
        task,
        {
          ...runtime,
          commit: async (...args) => {
            await runtime.commit(...args);
            return await new Promise<never>((_, reject) => {
              ctx.abortSignal!.addEventListener("abort", () => reject(ctx.abortSignal!.reason), {
                once: true,
              });
              interrupted = true;
            });
          },
        },
        ctx,
      ),
    );
  try {
    const job = await orchestration.addJob({
      title: "Scheduled test task",
      prompt: "brief",
      delivery: "direct",
      schedule: { kind: "at", in: "1h" },
    });
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () => interrupted);
    const running = (await orchestration.listRunningCron())[0]!;
    expect(await harness.snapshot(DeliveryRecord, String(running.taskId), context)).toMatchObject({
      directDelivered: true,
    });
    const visible = entryMessages((await main.context(context)).entries);
    expect(visible).toMatchObject([
      { role: "assistant", blocks: [fauxText("full briefing\nunchanged")], sites: [site] },
    ]);
    await harness.close(context);
    ({ harness, main } = await open());
    harness.resume();
    await until(async () => (await orchestration.listRunLogs(job.id))[0]?.status === "completed");
    await main.waitForIdle(context);
    expect(entryMessages((await main.context(context)).entries)).toEqual(visible);
    expect(answer).toHaveBeenCalledOnce();
    expect((await orchestration.listRunLogs(job.id))[0]!.sessionId).not.toBe(String(main.id));
  } finally {
    interrupt.mockRestore();
  }
}, 15_000);

test.each(["assistant", "direct"] as const)(
  "awaiting an active cron reports status without joining its result (delivery=%s)",
  async (delivery) => {
    const { faux, orchestration, open, registry } = await fixture();
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.install(
      defineExtension({
        name: "active-cron-await",
        tools: [
          defineTool({
            name: "hold_active_cron",
            description: "Hold the cron task while main inspects its session",
            parameters: Type.Object({}),
            replay: "safe",
            execute: async () => {
              entered = true;
              await gate;
              return { output: [fauxText("cron gate released")] };
            },
          }),
        ],
      }),
    );
    const { harness, main } = await open();
    let cronSessionId = "";
    const call = (args: { action: string; sessionId: string }) =>
      fauxAssistantMessage([fauxToolCall("subagent", args)], { stopReason: "toolUse" });
    faux.setResponses(
      Array.from({ length: 12 }, () => (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("blocked active cron task"))
          return fauxAssistantMessage([fauxToolCall("hold_active_cron", {})], {
            stopReason: "toolUse",
          });
        if (last.role === "toolResult" && last.toolName === "hold_active_cron")
          return fauxAssistantMessage([fauxText("cron finished normally")]);
        if (last.role === "user" && text.includes("inspect active cron"))
          return call({ action: "await", sessionId: cronSessionId });
        if (last.role === "user" && text.includes("Cron job:"))
          return fauxAssistantMessage([fauxText("cron report acknowledged")]);
        return fauxAssistantMessage([fauxText("unexpected continuation")]);
      }),
    );
    const job = await orchestration.addJob({
      title: "Active cron status test",
      workspaceId: "test",
      prompt: "blocked active cron task",
      delivery,
      schedule: { kind: "at", in: "1h" },
    });
    try {
      await main.commit(async (tx) => {
        (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
      }, context);
      await orchestration.tick();
      await until(async () => entered);
      cronSessionId = (await orchestration.listRunningCron())[0]!.sessionId;
      const worker = (await orchestrationHistory(harness)).workers[cronSessionId]!;
      const assignmentId = String(worker.active);

      const beforeQuery = (await main.context(context)).messages.length;
      await (
        await main.submit({ type: "input", content: "inspect active cron" }, context)
      ).wait(context);
      await main.waitForIdle(context);
      const mainMessages = (await main.context(context)).messages;
      const queryMessages = mainMessages.slice(beforeQuery);
      expect(queryMessages.filter((message) => message.role === "assistant")).toHaveLength(1);
      const status = mainMessages.findLast(
        (message) => message.role === "toolResult" && message.toolName === "subagent",
      )!;
      expect(status).toMatchObject({
        isError: false,
        content: [fauxText(`Awaiting subagent. Session ID: ${cronSessionId}`)],
      });
      expect(
        mainMessages
          .filter((message) => message.role === "user")
          .map((message) => decodeRuntimeNotice(message.content))
          .filter((notice) => notice?.kind === "subagent"),
      ).toHaveLength(0);
      expect(
        await harness.snapshot(DeliveryRecord, `batty-report:${assignmentId}`, context),
      ).toBeUndefined();

      release();
      await until(async () => (await orchestration.listRunLogs(job.id))[0]?.status === "completed");
      await main.waitForIdle(context);
      const finished = await main.context(context);
      const subagentCards = finished.messages
        .filter((message) => message.role === "user")
        .map((message) => decodeRuntimeNotice(message.content))
        .filter((notice) => notice?.kind === "subagent");
      expect(subagentCards).toHaveLength(0);
      expect(
        (await harness.snapshot(DeliveryRecord, `batty-report:${assignmentId}`, context))?.join,
      ).toBeUndefined();
      const cronNotice = finished.messages
        .filter((message) => message.role === "user")
        .map((message) => decodeRuntimeNotice(message.content))
        .find((notice) => notice?.kind === "cron")!;
      expect(cronNotice.data?.cron).toMatchObject({ delivery });
      if (delivery === "direct") {
        expect(entryMessages(finished.entries)).toContainEqual(
          expect.objectContaining({
            role: "assistant",
            blocks: [fauxText("cron finished normally")],
            directDelivery: expect.objectContaining({ kind: "cron" }),
          }),
        );
      } else {
        expect(entryMessages(finished.entries).at(-1)).toMatchObject({
          role: "assistant",
          blocks: [fauxText("cron report acknowledged")],
        });
      }
    } finally {
      release();
    }
  },
  15000,
);

test.each(["NO_REPLY", "blank-after-await", "error", "refusal"])(
  "direct cron handles %s",
  async (output) => {
    const { faux, orchestration, open } = await fixture();
    const { main } = await open();
    faux.setResponses(
      Array.from({ length: 4 }, (_, invocation) => (request) => {
        if (output === "blank-after-await") {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const text = JSON.stringify(last.content);
          if (text.includes("Check a scheduled result"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  prompt: "Check whether to send anything",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "toolResult") {
            const sessionId = /Session ID: (\d+)/.exec(text)![1]!;
            return fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "await", sessionId })],
              {
                stopReason: "toolUse",
              },
            );
          }
          if (text.includes("Check whether to send anything"))
            return fauxAssistantMessage([fauxText("NO_REPLY")]);
          expect(text).toContain("NO_REPLY");
          return fauxAssistantMessage([fauxText("")]);
        }
        if (invocation) return fauxAssistantMessage([fauxText("failure handled")]);
        if (output === "error") throw new Error("provider failed");
        if (output === "refusal")
          return {
            ...fauxAssistantMessage([], {
              stopReason: "error",
              errorMessage: "Response blocked by content filter",
            }),
            rawStopReason: "incomplete.content_filter",
          };
        return fauxAssistantMessage([fauxText(output)]);
      }),
    );
    const job = await orchestration.addJob({
      title: "Scheduled test task",
      prompt: "Check a scheduled result",
      delivery: "direct",
      schedule: { kind: "at", in: "1h" },
    });
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () => (await orchestration.listRunningCron()).length === 0);
    await main.waitForIdle(context);
    const messages = (await main.context(context)).messages.filter(
      (message) => message.role !== "system",
    );
    if (output === "NO_REPLY" || output === "blank-after-await") {
      expect(messages).toEqual([]);
      expect((await orchestration.listRunLogs(job.id))[0]).toMatchObject({
        status: "completed",
        output: output === "NO_REPLY" ? "NO_REPLY" : "",
      });
    } else {
      expect(messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [fauxText("failure handled")],
      });
      expect((await orchestration.listRunLogs(job.id))[0]!.status).toBe("failed");
      const failure = messages
        .flatMap((message) =>
          message.role === "user" ? [decodeRuntimeNotice(message.content)] : [],
        )
        .find((notice) => notice?.kind === "cron")!;
      expect(failure.text).toContain(
        "delivery=direct — scheduled run failed; no direct result was delivered",
      );
      expect(failure.text).toContain(`Cron job: "${job.title}"`);
      if (output === "refusal")
        expect(failure.text).toContain("Response blocked by content filter");
      expect(failure.data?.cron).toMatchObject({
        title: job.title,
        jobId: job.id,
        delivery: "direct",
        deliveredToUser: false,
      });
      expect(failure.data?.directDelivery).toBeUndefined();
    }
  },
);

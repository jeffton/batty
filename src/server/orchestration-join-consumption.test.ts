import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { fileArtifactRef, siteArtifactRef } from "@/shared/artifacts";
import { Type } from "typebox";
import { fixture, until, withAttachments } from "./orchestration-test-fixture";
import { OrchestrationDoc, WorkerDoc } from "./orchestration-state";
import { decodeRuntimeNotice } from "./runtime-notices";
import type { createWorkers } from "./orchestration-workers";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    wait: (ctx: Context) =>
      new Promise<void>((resolve, reject) => {
        const signal = ctx.abortSignal!;
        signal.throwIfAborted();
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void promise.then(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        });
      }),
  };
}

test.each(["queued-first", "await-first", "await-first-reopen", "notice-first"])(
  "a completed child presents its files and sites exactly once (%s)",
  async (mode) => {
    const file = {
      id: "joined-file",
      name: "Report.pdf",
      storedPath: "/tmp/joined/Report.pdf",
      size: 1,
      mimeType: "application/pdf",
      kind: "file" as const,
      downloadUrl: "/api/sent-files/joined-file",
    };
    const site = {
      kind: "site" as const,
      id: "joined-site",
      name: "Joined result",
      url: "/joined-site",
      public: false as const,
    };
    const sentFiles = [
      file,
      ...["notes.txt", "chart.svg"].map((name) => ({
        ...file,
        name,
        id: name,
        storedPath: `/tmp/joined/${name}`,
        downloadUrl: `/api/sent-files/${name}`,
      })),
    ];
    const browser = {
      kind: "browser" as const,
      id: "browser-live",
      browserId: "live",
      name: "Live browser",
      url: "/api/cloud-browser/live/state",
      public: false as const,
    };
    const artifactRefs = [
      ...sentFiles.map(({ id }) => fileArtifactRef(id)),
      siteArtifactRef(site.id),
    ];
    const presentation = { sentFiles, sites: [site, browser] };
    const { faux, orchestration, open, registry } = await fixture(
      10_000,
      console.error,
      undefined,
      undefined,
      async (_, selection) => {
        expect(selection).toEqual({ artifactRefs, browserId: browser.browserId });
        return presentation;
      },
    );
    const childGate = gate();
    const repeatGate = gate();
    const stageGate = gate();
    const wakeGate = gate();
    let repeating = false;
    let readyToStage = false;
    let childId = "";
    const subagent = orchestration.extension.tools!.find((tool) => tool.name === "subagent")!;
    const execute = subagent.execute as (
      command: { action: string; sessionId?: string },
      api: Parameters<typeof subagent.execute>[1],
      ctx: Context,
    ) => ReturnType<typeof subagent.execute>;
    const pausedAwait = vi
      .spyOn(subagent, "execute")
      .mockImplementation(
        async (
          command: Parameters<typeof execute>[0],
          api: Parameters<typeof execute>[1],
          ctx: Context,
        ) => {
          if (
            command.action === "await" &&
            command.sessionId === childId &&
            mode !== "notice-first" &&
            !repeating
          ) {
            repeating = true;
            await repeatGate.wait(ctx);
          }
          return execute(command, api, ctx);
        },
      );
    const waiter = orchestration.extension.tasks!.find(
      (task) => task.definition.name === "batty.await-group",
    ) as ReturnType<typeof createWorkers>["AwaitGroup"];
    const wait = waiter.definition.phases.wait!;
    const pausedWait = vi
      .spyOn(waiter.definition.phases, "wait")
      .mockImplementation(async (...args) => {
        const [task, runtime, ctx] = args;
        const target = task.input.targets[0]!;
        if ("node" in target) throw new Error("Expected a local child");
        await runtime.waitForTask(target.assignmentId, ctx);
        readyToStage = true;
        if (mode.startsWith("await-first")) await stageGate.wait(ctx);
        return wait(...args);
      });
    const wake = waiter.definition.phases.wake!;
    const pausedWake = vi
      .spyOn(waiter.definition.phases, "wake")
      .mockImplementation(async (...args) => {
        if (mode === "await-first-reopen") await wakeGate.wait(args[2]);
        return wake(...args);
      });
    registry.install(
      defineExtension({
        name: "repeat-join-fixture",
        tools: [
          defineTool({
            name: "hold_child",
            description: "Hold the child until the parent awaits it",
            parameters: Type.Object({}),
            replay: "safe",
            execute: async (_, __, ctx) => {
              await childGate.wait(ctx);
              return { output: [{ type: "text", text: "child ready" }] };
            },
          }),
        ],
      }),
    );
    const call = (name: string, args = {}) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    faux.setResponses(
      Array.from({ length: 30 }, () => (request) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("launch repeated join"))
          return call("subagent", { action: "run", prompt: "outer repeated join" });
        if (last.role === "user" && text.includes("outer repeated join"))
          return call("subagent", { action: "run", prompt: "held repeated child" });
        if (last.role === "user" && text.includes("held repeated child")) return call("hold_child");
        if (last.role === "toolResult" && last.toolName === "hold_child")
          return fauxAssistantMessage([
            fauxText(
              withAttachments("unique child findings", {
                artifactRefs,
                browserId: browser.browserId,
              }),
            ),
          ]);
        if (last.role === "toolResult" && text.includes("Started. Session ID:"))
          return call("subagent", {
            action: "await",
            sessionId: text.match(/Session ID: (\d+)/)![1],
          });
        if (
          last.role === "user" &&
          (text.includes("repeat completed join") || text.includes("unique child findings"))
        )
          return call("subagent", { action: "await", sessionId: childId });
        return fauxAssistantMessage([fauxText("parent final")]);
      }),
    );
    let { harness, main } = await open();
    try {
      await (
        await main.submit({ type: "input", content: "launch repeated join" }, context)
      ).wait(context);
      await until(async () => {
        const state = (await harness.snapshot(OrchestrationDoc, context))!;
        const child = Object.values(state.workers).find((w) => w.parentId !== main.id);
        if (!child?.active) return false;
        const completion = (await harness.snapshot(WorkerDoc, child.parentId, context))?.completion;
        if (!Object.keys(completion?.waits ?? {}).some((key) => key.startsWith("group:")))
          return false;
        childId = String(child.id);
        return true;
      });
      const child = (await harness.snapshot(OrchestrationDoc, context))!.workers[childId]!;
      const parent = (await harness.conversation(child.parentId, context))!;
      await parent.waitForIdle(context);
      const completion = (await harness.snapshot(WorkerDoc, parent.id, context))!.completion!;
      const [waiterId] = Object.values(completion.waits);
      expect(completion.waits).toEqual({ [`group:${waiterId}`]: waiterId });
      const receipt = () =>
        harness.commit(
          (tx) => tx.submissionByRequest(parent.id, `batty-report:${child.active}`),
          context,
        );
      const wakeReceipt = () =>
        harness.commit(
          (tx) => tx.submissionByRequest(parent.id, `batty-await-wake:${waiterId}`),
          context,
        );
      const repeat =
        mode === "notice-first"
          ? undefined
          : await parent.submit({ type: "input", content: "repeat completed join" }, context);
      if (repeat) await until(async () => repeating);
      childGate.release();
      await until(async () => readyToStage);
      if (mode === "queued-first") await until(async () => (await receipt())?.status === "queued");
      repeatGate.release();
      if (mode.startsWith("await-first")) {
        await repeat!.wait(context);
        await parent.waitForIdle(context);
        expect(await receipt()).toBeUndefined();
      }
      stageGate.release();
      if (mode === "await-first-reopen") {
        await until(async () => (await receipt())?.status === "queued");
        expect(await wakeReceipt()).toBeUndefined();
        const staged = (await receipt())!.id;
        await harness.close(context);
        ({ harness, main } = await open());
        expect(await receipt()).toMatchObject({ id: staged, status: "queued" });
        wakeGate.release();
        harness.resume();
      }
      await until(async () => (await orchestration.listRunning()).length === 0);
      await main.waitForIdle(context);
      expect(await receipt()).toMatchObject({ type: "input", status: "done" });
      if (mode === "await-first-reopen")
        expect(await wakeReceipt()).toMatchObject({ type: "continue", status: "done" });
      const messages = (await (await harness.conversation(parent.id, context))!.context(context))
        .messages;
      const replies = messages.flatMap((m) =>
        m.role === "toolResult" &&
        m.toolName === "subagent" &&
        JSON.stringify(m.content).includes(`Session ID: ${childId}`) &&
        !JSON.stringify(m.content).includes("Started.")
          ? [m]
          : [],
      );
      const awaiting = [fauxText(`Awaiting subagent. Session ID: ${childId}`)];
      const completed = [fauxText(`Subagent completed. Session ID: ${childId}`)];
      expect(replies.map((reply) => reply.content)).toEqual([
        awaiting,
        ...(repeat ? [mode === "queued-first" ? completed : awaiting] : []),
        completed,
      ]);
      for (const reply of replies) expect(reply.details ?? {}).not.toHaveProperty("presentation");
      const notices = messages.flatMap((m) => {
        const notice = m.role === "user" ? decodeRuntimeNotice(m.content) : undefined;
        return notice?.text.startsWith(`[subagent ${childId} result]`) ? [notice] : [];
      });
      expect(notices).toHaveLength(1);
      expect(notices[0]!.text).toContain("unique child findings");
      expect(notices[0]!.data?.runtimePresentation).toEqual(presentation);
      for (const unique of [
        "unique child findings",
        ...sentFiles.map(({ id }) => id),
        site.id,
        browser.id,
      ])
        expect(messages.filter((message) => JSON.stringify(message).includes(unique))).toHaveLength(
          1,
        );
      const reply = messages.findLast((m) => m.role === "assistant");
      expect(reply).toMatchObject({ content: [fauxText("parent final")] });
      expect(reply).not.toHaveProperty("battyPresentation");
      const finalNotice = (await main.context(context)).messages
        .flatMap((m) => (m.role === "user" ? [decodeRuntimeNotice(m.content)] : []))
        .find((notice) => notice?.text.includes("parent final"));
      expect(finalNotice).toBeDefined();
      expect(finalNotice?.data?.runtimePresentation).toBeUndefined();
    } finally {
      childGate.release();
      repeatGate.release();
      stageGate.release();
      wakeGate.release();
      pausedWake.mockRestore();
      pausedWait.mockRestore();
      pausedAwait.mockRestore();
    }
  },
  15000,
);

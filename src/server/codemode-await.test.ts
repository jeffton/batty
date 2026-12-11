import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, LiveDoc } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { expect, test } from "vite-plus/test";
import { createOrchestration, OrchestrationDoc, WorkerDoc } from "./orchestration";
import { until } from "./orchestration-test-fixture";
import { orchestrationHistory } from "./orchestration-test-history";
import { decodeRuntimeNotice } from "./runtime-notices";
import { createToolsTestFixture } from "./tools-test-fixture";

const { fixture, cleanups } = createToolsTestFixture();

const rootPrompt = "launch nested Code Mode await";
const parentPrompt = "parent Code Mode assignment";
const childPrompt = "child Code Mode assignment";
const childAnswer = "child findings after release";
const parentAnswer = "parent report after child findings";

const answer = (value: string) => fauxAssistantMessage([fauxText(value)]);
const call = (name: string, args: Record<string, string>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const subagent = (args: Record<string, string>) =>
  call("codemode", { code: `return await tools.subagent(${JSON.stringify(args)});` });

test.each(["live", "reopen"])(
  "Code Mode yields a worker assignment until its child delivers a pending join (%s)",
  async (mode) => {
    const { directory, faux, registry, reopen, ...initial } = await fixture(true);
    let { harness, main } = initial;
    const orchestration = createOrchestration({
      workspaces: [
        {
          id: "test",
          path: directory,
          label: "Test",
          kind: "workspace",
          isPinned: false,
          isAssistant: false,
        },
      ],
    });
    registry.install(orchestration.extension);
    cleanups.push(async () => orchestration.close());

    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let gateStarts = 0;
    registry.install(
      defineExtension({
        name: "codemode-await-test",
        tools: [
          defineTool({
            name: "child_gate",
            description: "Wait for the test to release the child",
            parameters: Type.Object({}),
            replay: "safe",
            execute: async (_, __, ctx) => {
              gateStarts++;
              await new Promise<void>((resolve, reject) => {
                const signal = ctx.abortSignal!;
                signal.throwIfAborted();
                const abort = () => reject(signal.reason);
                signal.addEventListener("abort", abort, { once: true });
                void gate.then(() => {
                  signal.removeEventListener("abort", abort);
                  resolve();
                });
              });
              return { output: [{ type: "text", text: "released" }] };
            },
          }),
        ],
      }),
    );
    await orchestration.bind(harness, main);

    const parentRequests: string[] = [];
    let parentId = "";
    let childId = "";
    faux.setResponses(
      Array.from({ length: 20 }, () => (request) => {
        const assignment = request.messages.find(
          (message) =>
            message.role === "user" &&
            typeof message.content === "string" &&
            message.content.endsWith(`Assigned task:\n\n${parentPrompt}`),
        );
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (assignment) {
          if (last === assignment) {
            parentRequests.push("launch");
            return subagent({ action: "run", prompt: childPrompt });
          }
          if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
            parentRequests.push("await");
            childId = text.match(/Started\. Session ID: (\d+)/)![1]!;
            return subagent({ action: "await", sessionId: childId });
          }
          if (
            last.role === "user" &&
            text.includes(`[subagent ${childId} result]`) &&
            text.includes(childAnswer)
          ) {
            parentRequests.push("result");
            return answer(parentAnswer);
          }
          parentRequests.push(`unexpected: ${last.role} ${text}`);
          return answer("unexpected parent inference");
        }
        if (last.role === "user" && last.content === rootPrompt)
          return subagent({ action: "run", prompt: parentPrompt });
        if (
          last.role === "user" &&
          typeof last.content === "string" &&
          last.content.endsWith(`Assigned task:\n\n${childPrompt}`)
        )
          return call("child_gate", {});
        if (last.role === "toolResult" && last.toolName === "child_gate") {
          return call("codemode", {
            code: `return (await Promise.allSettled(
              ${JSON.stringify([childId, parentId])}.map(sessionId =>
                tools.subagent({ action: "await", sessionId }),
              ),
            )).map(result => result.status === "rejected" ? result.reason.message : result.value);`,
          });
        }
        if (
          last.role === "toolResult" &&
          last.toolName === "codemode" &&
          request.messages.some(
            (message) => message.role === "toolResult" && message.toolName === "child_gate",
          )
        )
          return answer(childAnswer);
        return answer("acknowledged");
      }),
    );

    try {
      await (await main.submit({ type: "input", content: rootPrompt }, context)).wait(context);
      const pending = async () => {
        const { workers } = (await harness.snapshot(OrchestrationDoc, context))!;
        const parent = Object.values(workers).find((worker) => worker.prompt === parentPrompt);
        const child = workers[childId];
        if (!parent || !child || !gateStarts) return undefined;
        const completion = (await harness.snapshot(WorkerDoc, parent.id, context))?.completion;
        if (!completion || (await harness.snapshot(LiveDoc, parent.id, context))?.run)
          return undefined;
        const waiter = Object.values(completion.waits)[0];
        if (waiter === undefined) return undefined;
        const task = await harness.getTask(waiter, context);
        if (!task || task.state.status === "terminal") return undefined;
        return { parent, child, completion, waiter, task };
      };
      await until(async () => Boolean(await pending()));
      const { parent, child, completion, waiter, task } = (await pending())!;
      expect(parent.parentId).toBe(main.id);
      expect(child.parentId).toBe(parent.id);
      expect(completion.owner).toBe(parent.active);
      expect(completion.waits).toEqual({ [`group:${waiter}`]: waiter });
      expect(task).toMatchObject({
        owner: parent.active,
        input: {
          parentId: parent.id,
          owner: parent.active,
          targets: [{ sessionId: String(child.id), assignmentId: child.active, owned: true }],
        },
      });
      expect(parentRequests).toEqual(["launch", "await"]);

      if (mode === "reopen") {
        orchestration.close();
        ({ harness, main } = await reopen());
        await orchestration.bind(harness, main);
        await until(async () => gateStarts === 2);
        expect((await pending())?.waiter).toBe(waiter);
        expect(parentRequests).toEqual(["launch", "await"]);
      }
      parentId = String(parent.id);
      release();
      await until(async () => (await orchestration.listRunning()).length === 0);
      await main.waitForIdle(context);
      expect(parentRequests).toEqual(["launch", "await", "result"]);

      const history = await orchestrationHistory(harness);
      expect(
        Object.values(history.workers)
          .map((worker) => worker.id)
          .sort(),
      ).toEqual([parent.id, child.id].sort());
      for (const worker of [parent, child]) {
        expect((await harness.getTask(worker.active!, context))?.state).toMatchObject({
          status: "terminal",
          outcome: { status: "completed" },
        });
      }
      const childConversation = (await harness.conversation(child.id, context))!;
      const childResults = (await childConversation.context(context)).messages.filter(
        (message) => message.role === "toolResult" && message.toolName === "codemode",
      );
      expect(childResults).toHaveLength(1);
      const rejectedAwaits = JSON.stringify(childResults[0]!.content);
      expect(rejectedAwaits).toContain(`Await requires a child of this session: ${childId}`);
      expect(rejectedAwaits).toContain(`Await requires a child of this session: ${parentId}`);

      const conversation = (await harness.conversation(parent.id, context))!;
      const view = await conversation.watch(context);
      try {
        const results = view.value.entries
          .filter((entry) => entry.kind === "pi.tool-result")
          .flatMap((entry) => entry.model ?? [])
          .filter((message) => message.role === "toolResult" && message.toolName === "codemode");
        expect(results).toMatchObject([
          {
            content: [
              { type: "text", text: expect.stringContaining(`Started. Session ID: ${childId}`) },
            ],
            details: {
              calls: [
                {
                  name: "subagent",
                  status: "ok",
                  subagent: { sessionId: childId, prompt: childPrompt, workspaceId: "test" },
                },
              ],
            },
          },
          {
            content: [
              {
                type: "text",
                text: expect.stringContaining(`Awaiting subagent. Session ID: ${childId}`),
              },
            ],
            details: { calls: [{ name: "subagent", status: "ok" }] },
          },
        ]);
      } finally {
        view.stop();
      }

      const notices = async (target: typeof main) =>
        (await target.context(context)).messages.flatMap((message) => {
          if (message.role !== "user") return [];
          const notice = decodeRuntimeNotice(message.content);
          return notice?.data?.subagent ? [notice] : [];
        });
      expect(await notices(conversation)).toMatchObject([
        {
          text: `[subagent ${childId} result]\n${childAnswer}`,
          data: {
            subagent: {
              sessionId: childId,
              assignmentId: String(child.active),
              status: "completed",
            },
          },
        },
      ]);
      expect(await notices(main)).toMatchObject([
        {
          text: `[subagent ${parent.id} result]\n${parentAnswer}`,
          data: {
            subagent: {
              sessionId: String(parent.id),
              assignmentId: String(parent.active),
              status: "completed",
            },
          },
        },
      ]);
    } finally {
      release();
    }
  },
  15_000,
);

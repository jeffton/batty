import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, type Conversation } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { Type } from "typebox";
import { fixture, until } from "./orchestration-test-fixture";
import { WorkerDoc } from "./orchestration-state";
import { orchestrationHistory } from "./orchestration-test-history";
import { decodeRuntimeNotice } from "./runtime-notices";
import { AwaitGroupResults } from "./orchestration-await-group";

const call = (name: string, args: Record<string, JsonValue>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const subagent = (args: Record<string, JsonValue>) => call("subagent", args);
const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);
const put = async (conv: Conversation, content: string) =>
  (await conv.submit({ type: "input", content }, context)).wait(context);
const groupResults = async (conv: Conversation) =>
  (await conv.context(context)).messages.flatMap((message) => {
    const text = message.role === "user" && decodeRuntimeNotice(message.content)?.text;
    return text && text.startsWith("[subagent await group result]") ? [text] : [];
  });

for (const parent of ["main", "worker"] as const) {
  test(`${parent} keeps one durable barrier across steer, restart and stopped member`, async () => {
    const { open, registry, faux, orchestration } = await fixture(20000, () => {});
    const firstGate = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    const entered = new Set<number>();
    const remoteId = "remote:peer:42";
    const remoteGate = Promise.withResolvers<void>();
    let remoteReads = 0;
    let peerAvailable = true;
    if (parent === "main")
      orchestration.setRemoteWorkers({
        list: () => [],
        workspaces: async () => [],
        command: async () => {
          throw new Error("unrelated command");
        },
        join: async () => {
          throw new Error("unexpected single join");
        },
        awaitTarget: async (sessionId) => ({
          sessionId,
          node: "peer",
          assignmentId: "420",
          owned: true,
        }),
        waitForAssignment: async () => {
          remoteReads++;
          if (!peerAvailable) throw new Error("peer offline after restart");
          await remoteGate.promise;
          return { status: "completed", text: "remote result retained offline" };
        },
      });
    registry.install(
      defineExtension({
        name: "await-group-test-gates",
        tools: [
          defineTool({
            name: "hold_member",
            description: "Await test-controlled release",
            parameters: Type.Object({ member: Type.Number() }),
            replay: "safe",
            execute: async ({ member }, _api, ctx) => {
              entered.add(member);
              const gate = (member === 1 ? firstGate : secondGate).promise;
              await new Promise<void>((resolve, reject) => {
                const signal = ctx.abortSignal!;
                signal.throwIfAborted();
                const aborted = () => reject(signal.reason);
                signal.addEventListener("abort", aborted, { once: true });
                void gate.then(() => {
                  signal.removeEventListener("abort", aborted);
                  resolve();
                });
              });
              return { output: [{ type: "text", text: `released ${member}` }] };
            },
          }),
        ],
      }),
    );
    let { harness, main } = await open();
    let firstId = "";
    let secondId = "";
    let outerId = "";
    let groupAttempts = 0;
    faux.setResponses(
      Array.from({ length: 75 }, () => (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user") {
          if (text.includes("start group test"))
            return subagent({
              action: "run",
              prompt: parent === "main" ? "group member one" : "do nested group",
            });
          if (text.includes("do nested group"))
            return subagent({ action: "run", prompt: "group member one" });
          if (text.includes("group member one")) return call("hold_member", { member: 1 });
          if (text.includes("group member two")) return call("hold_member", { member: 2 });
          if (text.includes("replace first member assignment"))
            return answer("newer unrelated assignment");
          if (text.includes("steer the barrier"))
            return subagent({
              action: "steer",
              sessionId: outerId,
              prompt: "steering seen by owner",
            });
          if (text.includes("stop group member"))
            return subagent({ action: "stop", sessionId: secondId });
          if (text.includes("reuse after terminal"))
            return subagent({ action: "await", sessionIds: [secondId, firstId] });
          if (text.includes("steering seen by owner") || text.includes("unrelated user message"))
            return answer("responsive while waiting");
          if (text.includes("[subagent await group result]")) return answer("both members settled");
        }
        if (last.role === "toolResult" && last.toolName === "hold_member")
          return answer("first member original result");
        if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
          const id = /Session ID: (\d+)/.exec(text)![1]!;
          const transcript = JSON.stringify(request.messages);
          if (parent === "worker" && !transcript.includes("group member one")) {
            outerId = id;
            return answer("outer started");
          }
          if (!transcript.includes("group member two")) {
            firstId = id;
            return subagent({ action: "run", prompt: "group member two" });
          }
          secondId = id;
          groupAttempts++;
          return subagent({
            action: "await",
            sessionIds: [secondId, firstId, firstId, ...(parent === "main" ? [remoteId] : [])],
          });
        }
        return answer("noted");
      }),
    );
    try {
      await put(main, "start group test");
      const recipient = () =>
        parent === "main"
          ? Promise.resolve(main)
          : harness
              .conversation(Number(outerId) as Conversation["id"], context)
              .then((conv) => conv!);
      await until(async () => {
        if (entered.size !== 2 || !secondId) return false;
        return JSON.stringify((await (await recipient()).context(context)).messages).includes(
          "Awaiting all subagents",
        );
      });
      if (parent === "worker") {
        const completion = (await harness.snapshot(WorkerDoc, (await recipient()).id, context))!
          .completion!;
        expect(Object.keys(completion.waits)).toHaveLength(1);
      }
      firstGate.resolve();
      const worker = (await orchestrationHistory(harness))!.workers[firstId]!;
      await harness.waitForTask(worker.active!, context);
      await (await recipient()).waitForIdle(context);
      expect(await groupResults(await recipient())).toEqual([]);
      expect(JSON.stringify((await (await recipient()).context(context)).messages)).not.toContain(
        "first member original result",
      );

      if (parent === "main") {
        const page = await harness.commit(
          (tx) => tx.scanTasks({ kind: "batty.await-group" }, 2),
          context,
        );
        expect(page.items).toHaveLength(1);
        remoteGate.resolve();
        await until(
          async () =>
            (await harness.snapshot(AwaitGroupResults, page.items[0]!.id, context))?.remote[
              remoteId
            ]?.status === "completed",
        );
        peerAvailable = false;
      } else {
        expect(
          await orchestration.nodeCommand("replacement-fixture", "replace-first", {
            action: "resume",
            sessionId: firstId,
            prompt: "replace first member assignment",
          }),
        ).not.toMatchObject({ isError: true });
        await until(
          async () =>
            (await orchestrationHistory(harness)).workers[firstId]!.active !== worker.active,
        );
      }
      await harness.close(context);
      ({ harness, main } = await open());
      harness.resume();
      await put(main, parent === "main" ? "unrelated user message" : "steer the barrier");
      await until(async () =>
        JSON.stringify((await (await recipient()).context(context)).messages).includes(
          "responsive while waiting",
        ),
      );
      expect(await groupResults(await recipient())).toEqual([]);
      await put(main, "stop group member");
      await until(async () => (await groupResults(await recipient())).length === 1);
      await (await recipient()).waitForIdle(context);
      expect(await groupResults(await recipient())).toEqual([
        `[subagent await group result]\nSubagent aborted. Session ID: ${secondId}\n\nStopped.\n\nSubagent completed. Session ID: ${firstId}\n\nfirst member original result${parent === "main" ? `\n\nSubagent completed. Session ID: ${remoteId}\n\nremote result retained offline` : ""}`,
      ]);
      expect(groupAttempts).toBe(1);
      if (parent === "main") {
        expect(remoteReads).toBe(1);
        await put(main, "reuse after terminal");
        const tool = (await main.context(context)).messages.findLast(
          (message) => message.role === "toolResult",
        )!;
        expect(tool).toMatchObject({
          isError: false,
          content: [{ text: expect.stringContaining("first member original result") }],
        });
        expect(await groupResults(main)).toHaveLength(1);
      }
      await until(async () => (await orchestration.listRunning()).length === 0);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      remoteGate.resolve();
    }
  }, 15000);
}

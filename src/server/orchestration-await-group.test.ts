import { expect, test, vi } from "vite-plus/test";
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
import type { createWorkers } from "./orchestration-workers";
import { localResultKey } from "./orchestration-result";

const call = (name: string, args: Record<string, JsonValue>) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const subagent = (args: Record<string, JsonValue>) => call("subagent", args);
const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);
const put = async (conv: Conversation, content: string) =>
  (await conv.submit({ type: "input", content }, context)).wait(context);
const resultTexts = async (conv: Conversation) =>
  (await conv.context(context)).messages.flatMap((message) => {
    const text = message.role === "user" && decodeRuntimeNotice(message.content)?.text;
    return text && /^\[subagent \S+ result\]/.test(text) ? [text] : [];
  });

for (const parent of ["main", "worker"] as const) {
  test(`${parent} reuses a durable barrier across reports, concurrent calls, and restart`, async () => {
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
        models: async () => ({ models: [] }),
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
    let batch: string[] = [];
    const pendingIds = () => [secondId, firstId, ...(parent === "main" ? [remoteId] : [])];
    const join = (sessionIds: string[]) =>
      fauxToolCall("subagent", { action: "await", sessionIds });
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
            return subagent({ action: "await", sessionIds: [firstId, secondId] });
          if (text.includes("group member progress"))
            return fauxAssistantMessage([join(pendingIds()), join(pendingIds().reverse())], {
              stopReason: "toolUse",
            });
          if (text.includes("rejoin after restart"))
            return subagent({ action: "await", sessionIds: pendingIds() });
          if (text.includes("observe groups independently"))
            return fauxAssistantMessage([join(pendingIds()), join([secondId])], {
              stopReason: "toolUse",
            });
          if (text.includes("resume group member"))
            return subagent({
              action: "resume",
              sessionId: firstId,
              prompt: "replace first member assignment",
            });
          if (text.includes("steering seen by owner") || text.includes("unrelated user message"))
            return answer("responsive while waiting");
          if (
            text.includes(
              parent === "main" ? "remote result retained offline" : "first member original result",
            )
          ) {
            batch = request.messages
              .slice(-pendingIds().length)
              .map((message) => String(message.content));
            return answer("both members settled");
          }
        }
        if (last.role === "toolResult" && last.toolName === "hold_member")
          return subagent({ action: "report", prompt: "group member progress" });
        if (last.role === "toolResult" && text.includes("Reported to parent"))
          return answer("first member original result");
        if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
          const id = /Session ID: (\d+)/.exec(text)![1]!;
          if (parent === "worker" && !outerId) {
            outerId = id;
            return answer("outer started");
          }
          if (!firstId) {
            firstId = id;
            return subagent({ action: "run", prompt: "group member two" });
          }
          if (!secondId) {
            secondId = id;
            return subagent({ action: "await", sessionIds: [...pendingIds(), firstId] });
          }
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
      const allGroupTasks = () =>
        harness.commit((tx) => tx.scanTasks({ kind: "batty.await-group" }, 6), context);
      const awaited = async () => {
        const messages = (await (await recipient()).context(context)).messages;
        return messages.filter(
          (message) =>
            message.role === "toolResult" &&
            JSON.stringify(message.content).includes("Awaiting all subagents"),
        ).length;
      };
      firstGate.resolve();
      const worker = (await orchestrationHistory(harness))!.workers[firstId]!;
      await harness.waitForTask(worker.active!, context);
      await until(async () => (await awaited()) === 3);
      await (await recipient()).waitForIdle(context);
      const page = await allGroupTasks();
      expect(page.items).toHaveLength(1);
      if (parent === "worker") {
        const completion = (await harness.snapshot(WorkerDoc, (await recipient()).id, context))!
          .completion!;
        expect(Object.values(completion.waits)).toEqual([page.items[0]!.id]);
      }
      expect(await resultTexts(await recipient())).toEqual([]);
      expect(JSON.stringify((await (await recipient()).context(context)).messages)).not.toContain(
        "first member original result",
      );

      if (parent === "main") {
        remoteGate.resolve();
        await until(
          async () =>
            (await harness.snapshot(AwaitGroupResults, page.items[0]!.id, context))?.remote[
              remoteId
            ]?.status === "completed",
        );
        peerAvailable = false;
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
      await put(await recipient(), "rejoin after restart");
      expect(await awaited()).toBe(4);
      expect((await allGroupTasks()).items.map((task) => task.id)).toEqual([page.items[0]!.id]);
      expect(await resultTexts(await recipient())).toEqual([]);
      if (parent === "worker") {
        await put(main, "observe groups independently");
        expect((await allGroupTasks()).items).toHaveLength(3);
        await put(main, "resume group member");
        await until(async () =>
          (await (await recipient()).context(context)).messages.some(
            (message) =>
              message.role === "user" &&
              decodeRuntimeNotice(message.content)?.text ===
                `[subagent ${firstId} result]\nnewer unrelated assignment`,
          ),
        );
      }
      await put(main, "stop group member");
      const stopped = `[subagent ${secondId} result]\nStopped.`;
      const firstResult = `[subagent ${firstId} result]\nfirst member original result`;
      const remoteResult = `[subagent ${remoteId} result]\nremote result retained offline`;
      const newer = `[subagent ${firstId} result]\nnewer unrelated assignment`;
      const expected = [stopped, firstResult, ...(parent === "main" ? [remoteResult] : [])];
      await until(
        async () =>
          batch.length === expected.length &&
          (await resultTexts(await recipient())).includes(firstResult),
      );
      await (await recipient()).waitForIdle(context);
      expect(batch).toEqual(expected);
      expect(await resultTexts(await recipient())).toEqual(
        parent === "main" ? expected : [newer, ...expected],
      );
      if (parent === "worker") {
        await until(async () => (await resultTexts(main)).includes(firstResult));
        await main.waitForIdle(context);
        const observed = (await resultTexts(main)).filter(
          (text) =>
            text.startsWith(`[subagent ${firstId} result]`) ||
            text.startsWith(`[subagent ${secondId} result]`),
        );
        expect(observed).toEqual([stopped, firstResult]);
      } else {
        expect(remoteReads).toBe(1);
        await put(main, "reuse after terminal");
        const tool = (await main.context(context)).messages.findLast(
          (message) => message.role === "toolResult",
        )!;
        expect(tool).toMatchObject({
          isError: false,
          content: [
            {
              text: `Subagent completed. Session ID: ${firstId}\nSubagent aborted. Session ID: ${secondId}`,
            },
          ],
        });
        expect(await resultTexts(main)).toEqual(expected);
      }
      await until(async () => (await orchestration.listRunning()).length === 0);
    } finally {
      firstGate.resolve();
      secondGate.resolve();
      remoteGate.resolve();
    }
  }, 15000);
}

test.each(["local", "remote"])(
  "a repeated %s await races the queued completion only once",
  async (location) => {
    const { open, registry, faux, orchestration } = await fixture();
    const childGate = Promise.withResolvers<void>();
    const repeatGate = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const tool = orchestration.extension.tools!.find(
      (candidate) => candidate.name === "subagent",
    ) as ReturnType<typeof createWorkers>["subagent"];
    const execute = tool.execute;
    const remote = location === "remote";
    const remoteId = "remote:peer:43";
    let awaits = 0;
    const holdRepeat = async () => {
      if (++awaits !== 2) return;
      held.resolve();
      await repeatGate.promise;
    };
    if (remote)
      orchestration.setRemoteWorkers({
        list: () => [],
        workspaces: async () => [],
        models: async () => ({ models: [] }),
        command: async () => {
          throw new Error("unrelated command");
        },
        join: async () => {
          throw new Error("unexpected single join");
        },
        awaitTarget: async (sessionId) => {
          await holdRepeat();
          return { sessionId, node: "peer", assignmentId: "430", owned: true };
        },
        waitForAssignment: async () => {
          await childGate.promise;
          return { status: "completed", text: "remote member finished" };
        },
      });
    const paused = remote
      ? undefined
      : vi
          .spyOn(tool, "execute")
          .mockImplementation(async (...args: Parameters<typeof execute>) => {
            if (args[0].action === "await") await holdRepeat();
            return execute(...args);
          });
    registry.install(
      defineExtension({
        name: "await-group-queued-result",
        tools: [
          defineTool({
            name: "hold_child",
            description: "Hold the member until the repeated await is running",
            parameters: Type.Object({}),
            replay: "safe",
            execute: async () => {
              await childGate.promise;
              return { output: [{ type: "text", text: "released" }] };
            },
          }),
        ],
      }),
    );
    let childId: string;
    faux.setResponses(
      Array.from({ length: 20 }, () => (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("start race"))
          return subagent({ action: "run", prompt: "held race member" });
        if (last.role === "user" && text.includes("held race member"))
          return call("hold_child", {});
        if (last.role === "toolResult" && last.toolName === "hold_child")
          return answer("member finished");
        if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
          childId = /Session ID: (\d+)/.exec(text)![1]!;
          return subagent({
            action: "await",
            sessionIds: remote ? [childId, remoteId] : [childId],
          });
        }
        if (last.role === "user" && text.includes("reread result"))
          return subagent({
            action: "await",
            sessionIds: remote ? [childId, remoteId] : [childId],
          });
        return answer("done");
      }),
    );
    const { harness, main } = await open();
    try {
      await put(main, "start race");
      const {
        items: [waiter],
      } = await harness.commit((tx) => tx.scanTasks({ kind: "batty.await-group" }, 1), context);
      const reread = put(main, "reread result");
      await held.promise;
      childGate.resolve();
      const pending = async () => {
        const task = await harness.getTask(waiter!.id, context);
        return (
          task?.state.status !== "terminal" &&
          (task?.state.checkpoint as { phase?: string })?.phase === "wake"
        );
      };
      await until(pending);
      repeatGate.resolve();
      await reread;
      await harness.waitForTask(waiter!.id, context);
      await main.waitForIdle(context);
      expect(await resultTexts(main)).toEqual([
        `[subagent ${childId!} result]\nmember finished`,
        ...(remote ? [`[subagent ${remoteId} result]\nremote member finished`] : []),
      ]);
      const page = await harness.commit(
        (tx) => tx.scanTasks({ kind: "batty.await-group" }, 2),
        context,
      );
      expect(page.items).toHaveLength(1);
    } finally {
      childGate.resolve();
      repeatGate.resolve();
      paused?.mockRestore();
    }
  },
);

test("overlapping waits reuse a queued push and deliver every assignment once in barrier order", async () => {
  const { open, registry, faux, orchestration } = await fixture();
  const members = ["A", "B", "C"] as const;
  const gates = members.map(() => Promise.withResolvers<void>());
  const register = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const ids: string[] = [];
  const batches: string[][] = [];
  const tool = orchestration.extension.tools!.find(
    (candidate) => candidate.name === "subagent",
  ) as ReturnType<typeof createWorkers>["subagent"];
  const execute = tool.execute;
  let toRegister = 0;
  const paused = vi.spyOn(tool, "execute").mockImplementation(async (args, api, ctx) => {
    if (args.action === "await" && args.sessionIds && ++toRegister <= 2) {
      if (toRegister === 2) entered.resolve();
      await register.promise;
    }
    return execute(args, api, ctx);
  });
  registry.install(
    defineExtension({
      name: "overlapping-await-gates",
      tools: [
        defineTool({
          name: "finish_member",
          description: "Wait for fixture release",
          parameters: Type.Object({ index: Type.Number() }),
          replay: "safe",
          execute: async ({ index }) => {
            await gates[index]!.promise;
            return { output: [{ type: "text", text: `Member ${members[index]} finished` }] };
          },
        }),
      ],
    }),
  );
  const mainResult = (index: number) =>
    `[subagent ${ids[index]} result]\nMember ${members[index]} finished`;
  faux.setResponses(
    Array.from({ length: 60 }, () => (request) => {
      const last = request.messages.findLast((message) => message.role !== "system")!;
      const text = JSON.stringify(last.content);
      if (last.role === "user" && text.includes("launch overlap"))
        return subagent({ action: "run", prompt: "run member 0" });
      if (last.role === "user" && text.includes("run member"))
        return call("finish_member", { index: Number(/run member (\d+)/.exec(text)![1]) });
      if (last.role === "toolResult" && last.toolName === "finish_member")
        return answer(last.content[0]!.type === "text" ? last.content[0]!.text : "");
      if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
        ids.push(/Session ID: (\d+)/.exec(text)![1]!);
        if (ids.length < 3) return subagent({ action: "run", prompt: `run member ${ids.length}` });
        return fauxAssistantMessage(
          [
            fauxToolCall("subagent", { action: "await", sessionIds: [ids[0]!, ids[1]!] }),
            fauxToolCall("subagent", { action: "await", sessionIds: [ids[0]!, ids[2]!] }),
          ],
          { stopReason: "toolUse" },
        );
      }
      if (last.role === "user" && text.includes("read overlap statuses"))
        return fauxAssistantMessage(
          [
            fauxToolCall("subagent", { action: "await", sessionIds: [ids[0]!, ids[1]!] }),
            fauxToolCall("subagent", { action: "await", sessionId: ids[0]! }),
          ],
          { stopReason: "toolUse" },
        );
      if (last.role === "user" && text.includes("Member ")) {
        const count = text.includes("Member B finished") ? 2 : 1;
        batches.push(request.messages.slice(-count).map((message) => String(message.content)));
      }
      return answer("noted");
    }),
  );
  const { harness, main } = await open();
  const launch = put(main, "launch overlap");
  try {
    await entered.promise;
    const a = (await orchestrationHistory(harness)).workers[ids[0]!]!.active!;
    const queuedA = () =>
      harness.commit((tx) => tx.submissionByRequest(main.id, localResultKey(a)), context);
    gates[0]!.resolve();
    await until(async () => (await queuedA())?.status === "queued");
    const aReceipt = (await queuedA())!.id;
    register.resolve();
    await launch;
    expect(await resultTexts(main)).toEqual([]);
    gates[1]!.resolve();
    await until(async () => batches.length === 1);
    expect(batches).toEqual([[mainResult(0), mainResult(1)]]);
    gates[2]!.resolve();
    await until(async () => batches.length === 2);
    await main.waitForIdle(context);
    expect(batches).toEqual([[mainResult(0), mainResult(1)], [mainResult(2)]]);
    expect(await resultTexts(main)).toEqual(members.map((_, index) => mainResult(index)));
    expect((await queuedA())!.id).toBe(aReceipt);

    await put(main, "read overlap statuses");
    const statuses = (await main.context(context)).messages
      .filter((message) => message.role === "toolResult")
      .slice(-2)
      .flatMap((message) => message.content);
    expect(statuses).toEqual(
      expect.arrayContaining([
        fauxText(`Subagent completed. Session ID: ${ids[0]}`),
        fauxText(
          `Subagent completed. Session ID: ${ids[0]}\nSubagent completed. Session ID: ${ids[1]}`,
        ),
      ]),
    );
    expect(await resultTexts(main)).toHaveLength(3);
  } finally {
    register.resolve();
    for (const gate of gates) gate.resolve();
    await launch;
    paused.mockRestore();
  }
}, 15000);

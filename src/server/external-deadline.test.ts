import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { expect, test } from "vite-plus/test";
import { keeperDirectory, writeReceipt } from "./antigravity-job";
import {
  KEEPER_DEADLINE,
  KEEPER_EVENTS,
  KEEPER_RECEIPT,
  keeperToolReplyName,
  type KeeperEvent,
  type KeeperReceipt,
} from "./antigravity-keeper-protocol";
import { createExternalEngine } from "./external-engine";
import { fixture, stopWhenAborted, submit } from "./external-turn-fixture";

const first = { seq: 2, type: "tool", id: "1", name: "effect", args: { name: "A" } } as const;
const second = { seq: 10, type: "tool", id: "2", name: "effect", args: { name: "B" } } as const;
const queued = { seq: 12, type: "tool", id: "3", name: "effect", args: { name: "C" } } as const;
const textEvent = (seq: number, delta: string) =>
  ({ seq, type: "text", kind: "message", delta }) as const;
const committedEvents: KeeperEvent[] = [
  textEvent(1, "Starting A"),
  first,
  ...Array.from({ length: 7 }, (_, index) => textEvent(3 + index, "Starting B ")),
  second,
  textEvent(11, "Unfinished answer"),
];

test.each([
  { timedOut: first, continues: true, description: "B reached AGY before A's deadline" },
  { timedOut: queued, continues: false, description: "C expired without reaching Pi" },
])("recovers parallel tool replies when $description", async ({ timedOut, continues }) => {
  const effects: string[] = [];
  const sealed = Promise.withResolvers<void>();
  let engine: ReturnType<typeof createExternalEngine>;
  let root: string;
  let recovered = false;
  const effect = defineTool({
    name: "effect",
    description: "Record one effect",
    parameters: Type.Object({ name: Type.String() }),
    execute: async ({ name }) => {
      effects.push(name);
      return { output: [{ type: "text", text: `Receipt ${name}` }] };
    },
  });
  const f = await fixture(
    async (turn) => {
      if (turn.recovering) {
        expect(turn.cursor).toBe(11);
        expect(turn.pendingEventSeq).toBeUndefined();
        recovered = true;
        const result = await engine.run(turn);
        expect(result).toEqual(
          continues
            ? { continueAfterTools: 10 }
            : { interrupted: "Antigravity timed out before its tool reached Batty" },
        );
        return result;
      }
      if (recovered) {
        const receipts = turn.messages.filter(({ role }) => role === "toolResult");
        expect(receipts.map(({ content }) => content[0])).toEqual([
          { type: "text", text: "Receipt A" },
          { type: "text", text: "Receipt B" },
        ]);
        await turn.applyEvent(textEvent(1, "Finished after both receipts"));
        return;
      }

      const directory = keeperDirectory(root, turn.runId);
      await mkdir(directory, { recursive: true });
      await writeReceipt(join(directory, "owner.json"), {
        pid: process.pid,
        contextKey: "synthetic",
        taskId: turn.taskId,
      });
      for (const event of committedEvents) {
        if (event.type === "tool") {
          const { result } = await turn.applyEvent({ ...event, callId: event.id });
          await writeReceipt(join(directory, keeperToolReplyName(event.id)), { result });
        } else if (event.type === "text") {
          await turn.applyEvent(event);
        }
      }
      await writeFile(
        join(directory, KEEPER_EVENTS),
        [...committedEvents, queued].map((event) => `${JSON.stringify(event)}\n`).join(""),
      );
      await writeFile(join(directory, KEEPER_DEADLINE), "");
      await writeReceipt(join(directory, KEEPER_RECEIPT), {
        status: "mcp-deadline",
        toolIds: [timedOut.id],
      } satisfies KeeperReceipt);
      sealed.resolve();
      await stopWhenAborted(turn.signal);
    },
    [defineExtension({ name: "parallel-deadline", tools: [effect] })],
    false,
    undefined,
    { replayable: true },
  );
  root = join(f.directory, "keepers");
  engine = createExternalEngine(
    root,
    () => {},
    () => true,
  );

  const firstProcess = await f.open();
  const turn = await submit(firstProcess.main, "Run the admitted effects");
  await sealed.promise;
  await firstProcess.close();
  const { main, harness } = await f.open();
  harness.resume();
  expect(await (await harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: continues ? "done" : "unanswered",
  });
  expect(recovered).toBe(true);
  expect(effects).toEqual(["A", "B"]);
  if (continues) {
    expect((await main.context(context)).messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "Finished after both receipts" }],
    });
  }
});

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AgentDoc,
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Seq,
  type Storage,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { expect, test, vi } from "vite-plus/test";
import { previewToolOutput, readToolOutput } from "./tool-output-format";
import { createReadToolOutput } from "./tool-output-pages";
import { migrateWorkerToolAllowlists } from "./orchestration-worker-config";

test("pages the original tool receipt without splitting UTF-8 across byte boundaries", async () => {
  const blocks = [
    { type: "text" as const, text: "æøå\n" + "x".repeat(9207) + "🦾\nheden" },
    { type: "text" as const, text: "🌊 Øresund\n".repeat(1600) + "slut" },
  ];
  const original = blocks.map(({ text }) => text).join("\n");
  const conversationId = 12 as ConversationId;
  const entry: EntryRecord = {
    id: 17 as EntryId,
    kind: "pi.tool-result",
    conversationId,
    model: [
      {
        role: "toolResult",
        content: blocks,
        toolCallId: "test",
        toolName: "read",
        isError: false,
        timestamp: 0,
      },
    ],
  };
  const load = vi.fn(async () => ({ entry, commitSeq: 1 as Seq }));
  const { execute } = createReadToolOutput({ entry: load } satisfies Pick<Storage, "entry">);
  const api = { conversationId } as ToolExecutionApi;
  let output = "";
  let block = previewToolOutput(blocks, 17)[0];
  let pageCount = 1;
  while (block?.type === "text") {
    expect(Buffer.byteLength(block.text)).toBeLessThan(9800);
    const next = /\n\n\[Batty output continues at byte (\d+) of \d+\.[\s\S]+\]$/.exec(block.text);
    output += next ? block.text.slice(0, next.index) : block.text;
    if (!next) break;
    const offset = Number(next[1]);
    expect(Buffer.byteLength(output)).toBe(offset);
    const result = await execute({ entry: 17, offset }, api, context);
    if (result.kind) throw new Error("Paging parked");
    block = result.output?.[0];
    pageCount++;
  }
  expect(pageCount).toBeGreaterThan(2);
  expect(output).toBe(original);
  expect(load).toHaveBeenLastCalledWith(conversationId, 17, context);
  await expect(
    execute({ entry: 17, offset: 0 }, { ...api, conversationId: 13 as ConversationId }, context),
  ).rejects.toThrow("No tool result from this conversation");
});

test("an existing worker allowlist exposes output continuations on its next turn", async () => {
  const storage = new MemoryStorage();
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "paging-fixture",
      tools: [createReadToolOutput(storage)],
    }),
  );
  const harness = await Harness.open(storage, { registry, models: createModels() }, context);
  try {
    const worker = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: { tools: [] },
      },
      context,
    );
    expect((await worker.agent(context)).tools.map(({ name }) => name)).not.toContain(
      readToolOutput,
    );
    await migrateWorkerToolAllowlists(harness, context);
    const saved = await harness.snapshot(AgentDoc, worker.id, context);
    expect(saved?.tools).toEqual(["memory_search", "memory_zoom", readToolOutput]);
    expect((await worker.agent(context)).tools.map(({ name }) => name)).toContain(readToolOutput);
  } finally {
    await harness.close(context);
  }
});

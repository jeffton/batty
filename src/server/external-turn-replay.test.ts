import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTool,
  LiveDoc,
  type ExternalTurnRequest,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import {
  keeperDirectory,
  processIdentity,
  readKeeperEvents,
  readReceipt,
  writeReceipt,
} from "./antigravity-job";
import {
  KEEPER_CANCEL_TOOLS,
  KEEPER_EVENTS,
  KEEPER_RECEIPT,
  keeperToolReplyName,
  type KeeperEvent,
} from "./antigravity-keeper-protocol";
import { persistentBashOperations } from "./durable-bash";
import { createExternalEngine } from "./external-engine";
import { externalPrompt } from "./external-prompt";
import { fixture, image, stopWhenAborted, submit } from "./external-turn-fixture";

test("replay restores the same generation, deduplicates a tool reply and preserves text and usage", async () => {
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<void>();
  const reconnect = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<{ runId: string; stop: boolean }>();
  const cursors: number[] = [];
  let runs = 0;
  let receivedReceipt: Awaited<ReturnType<ExternalTurnRequest["callTool"]>> | undefined;
  const extension = defineExtension({
    name: "external-ordered-replay",
    tools: [
      defineTool({
        name: "once",
        description: "Return a committed receipt",
        parameters: Type.Object({}),
        execute: async () => {
          runs++;
          return { output: [{ type: "text", text: "receipt" }] };
        },
      }),
    ],
  });
  const tool = { seq: 2, type: "tool", callId: "keeper-echo", name: "once", args: {} } as const;
  const thought = { seq: 3, type: "text", kind: "thought", delta: "Thinking " } as const;
  const f = await fixture(
    async (request) => {
      cursors.push(request.cursor);
      if (!request.recovering) {
        await request.applyEvent({ seq: 1, type: "text", delta: "Before" });
        receivedReceipt = await request.applyEvent(tool);
        first.resolve(request.runId);
        await stopWhenAborted(request.signal);
        return;
      }
      expect(request.runId).toBe(await first.promise);
      if (request.cursor === 2) {
        expect(await request.applyEvent(tool)).toEqual(receivedReceipt);
        await request.applyEvent(thought);
        await request.applyEvent({
          seq: 4,
          type: "usage",
          usage: {
            input: 5,
            output: 7,
            totalTokens: 12,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        });
        second.resolve();
        await stopWhenAborted(request.signal);
        return;
      }
      await reconnect.promise;
      await request.applyEvent(thought);
      await request.applyEvent({ seq: 5, type: "text", kind: "thought", delta: "again" });
      await request.applyEvent({ seq: 6, type: "text", delta: "Answer" });
      return { sessionId: "same-external-session" };
    },
    [extension],
    false,
    undefined,
    { replayable: true, cleanup: (runId, { stop }) => cleaned.resolve({ runId, stop }) },
  );
  let state = await f.open();
  const turn = await submit(state.main, "Use durable event receipts");
  const runId = await first.promise;
  await state.close();
  state = await f.open();
  state.harness.resume();
  await second.promise;
  await state.close();
  state = await f.open();
  try {
    expect(
      (await state.harness.snapshot(LiveDoc, state.main.id, context))?.generation?.message?.content,
    ).toEqual([{ type: "thinking", thinking: "Thinking " }]);
  } finally {
    reconnect.resolve();
  }
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "done",
  });
  expect(await cleaned.promise).toEqual({ runId, stop: false });
  expect(cursors).toEqual([0, 2, 4]);
  expect(runs).toBe(1);
  const messages = (await state.main.context(context)).messages;
  const answers = messages.filter((message) => message.role === "assistant");
  expect(answers).toHaveLength(2);
  expect(answers[0]!.content[0]).toEqual({ type: "text", text: "Before" });
  expect(answers[1]).toMatchObject({
    externalSessionId: "same-external-session",
    content: [
      { type: "thinking", thinking: "Thinking again" },
      { type: "text", text: "Answer" },
    ],
    usage: { input: 5, output: 7, totalTokens: 12 },
  });
  expect(messages.filter((message) => message.role === "toolResult")).toHaveLength(1);
});

test("restart at a committed image waits for native cancellation and reopens with only that image", async () => {
  const committed = Promise.withResolvers<string>();
  const screenshot = { ...image, data: "aQ==" };
  const extension = defineExtension({
    name: "external-image-continuation",
    tools: [
      defineTool({
        name: "capture",
        description: "Capture an image once per requested angle",
        parameters: Type.Object({}),
        execute: async () => ({
          output: [++captures === 1 ? image : screenshot],
        }),
      }),
    ],
  });
  const capture = { seq: 1, type: "tool", name: "capture", callId: "image", args: {} } as const;
  const sessionId = "one-session-for-all-angles";
  let captures = 0;
  let rounds = 0;
  let keeperRoot: string;
  let engine: ReturnType<typeof createExternalEngine>;
  async function stageKeeper(request: ExternalTurnRequest, contextKey: string) {
    const directory = keeperDirectory(keeperRoot, request.runId);
    await mkdir(directory, { recursive: true });
    await writeReceipt(join(directory, "owner.json"), {
      ...processIdentity(process.pid),
      contextKey,
      taskId: request.taskId,
    });
    await writeFile(
      join(directory, KEEPER_EVENTS),
      [
        { ...capture, id: "image" },
        { seq: 2, type: "text", delta: "Late text", kind: "message" },
        { ...capture, seq: 3, id: "sibling" },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join(""),
    );
    await writeReceipt(join(directory, KEEPER_RECEIPT), { status: "boundary", sessionId });
    return directory;
  }
  async function followKeeper(request: ExternalTurnRequest, contextKey: string) {
    const result = await engine.run({ ...request, recovering: true });
    expect(result).toEqual({ imageBoundarySession: { sessionId, contextKey } });
    const directory = keeperDirectory(keeperRoot, request.runId);
    expect(await readReceipt(join(directory, keeperToolReplyName("image")))).toEqual({
      terminate: true,
    });
    expect(await readReceipt(join(directory, keeperToolReplyName("sibling")))).toBeUndefined();
    return result;
  }
  const f = await fixture(
    async (request) => {
      const { messages, previousAnswer, model, cwd, externalContinuation } = request;
      const prompt = await externalPrompt(
        messages,
        previousAnswer,
        model.modelId,
        cwd!,
        undefined,
        externalContinuation,
      );
      if (request.recovering) {
        expect(request.runId).toBe(await committed.promise);
        expect(request.boundaryEventSeq).toBe(1);
        return followKeeper(request, prompt.contextKey);
      }
      if (++rounds === 1) {
        expect(prompt.sessionId).toBeUndefined();
        expect((await request.applyEvent(capture)).terminate).toBe(true);
        const directory = await stageKeeper(request, prompt.contextKey);
        await writeFile(join(directory, KEEPER_CANCEL_TOOLS), "");
        await writeReceipt(join(directory, keeperToolReplyName("image")), { terminate: true });
        committed.resolve(request.runId);
        await stopWhenAborted(request.signal);
        return;
      }
      expect(prompt.sessionId).toBe(sessionId);
      expect(prompt.prompt[0]).toMatchObject({ text: /committed result/ });
      expect(JSON.stringify(prompt.prompt)).not.toMatch(/First and second angles|Late text/);
      expect(prompt.prompt.filter(({ type }) => type === "image")).toEqual([
        rounds === 2 ? image : screenshot,
      ]);
      if (rounds === 3) {
        await request.applyEvent({ seq: 1, type: "text", delta: "Both angles reviewed" });
        return { sessionId };
      }
      expect(request.boundaryEventSeq).toBeUndefined();
      await stageKeeper(request, prompt.contextKey);
      return followKeeper(request, prompt.contextKey);
    },
    [extension],
    false,
    true,
    { replayable: true, resumeAfterImage: true },
  );
  keeperRoot = join(f.directory, "keepers");
  engine = createExternalEngine(
    keeperRoot,
    () => {},
    () => true,
  );
  let state = await f.open();
  const turn = await submit(state.main, "First and second angles");
  await committed.promise;
  await state.close();
  state = await f.open();
  state.harness.resume();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "done",
  });
  expect(rounds).toBe(3);
  expect(captures).toBe(2);
  expect((await state.main.context(context)).messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: "Both angles reviewed" }],
  });
});

test("a transport that lost its MCP wait can continue from the committed tool result", async () => {
  let effects = 0;
  let rounds = 0;
  const extension = defineExtension({
    name: "lost-mcp-wait",
    tools: [
      defineTool({
        name: "effect",
        description: "Return a committed result",
        parameters: Type.Object({}),
        execute: async () => {
          effects++;
          return { output: [{ type: "text", text: "original receipt" }] };
        },
      }),
    ],
  });
  const f = await fixture(
    async (request) => {
      if (++rounds === 1) {
        const { terminate } = await request.applyEvent({
          seq: 1,
          type: "tool",
          name: "effect",
          callId: "original-call",
          args: {},
        });
        expect(terminate).toBe(false);
        await request.applyEvent({ seq: 2, type: "text", delta: "Discarded partial" });
        return { continueAfterTools: 1 };
      }
      expect(request.messages.at(-1)).toMatchObject({
        role: "toolResult",
        content: [{ type: "text", text: "original receipt" }],
      });
      await request.applyEvent({ seq: 1, type: "text", delta: "Complete answer" });
    },
    [extension],
    false,
    undefined,
    { replayable: true },
  );
  const { main, harness } = await f.open();
  const turn = await submit(main, "Run the effect once");
  expect(await (await harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "done",
  });
  const messages = (await main.context(context)).messages;
  expect(messages.at(-1)).toMatchObject({
    role: "assistant",
    content: [{ type: "text", text: "Complete answer" }],
  });
  expect(messages.filter(({ role }) => role === "toolResult")).toHaveLength(1);
  expect(rounds).toBe(2);
  expect(effects).toBe(1);
});

test("a transport cannot request a tool continuation without a receipt", async () => {
  const f = await fixture(async () => ({ continueAfterTools: 1 }), [], false, undefined, {
    replayable: true,
  });
  const { main, harness } = await f.open();
  const turn = await submit(main, "Do not invent a tool result");
  expect(await (await harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "model_error",
  });
});

test("text spans advance the durable cursor atomically and replay only unseen UTF-8 output", async () => {
  const chunks = 500;
  const partial = Promise.withResolvers<void>();
  let spool!: string;
  let writes = 0;
  const f = await fixture(
    async (request) => {
      const db = new DatabaseSync(join(f.directory, "session.sqlite"));
      try {
        const seq = () =>
          db.prepare("SELECT next_seq AS n FROM durable_metadata").get()?.n as number;
        const before = seq();
        const read = readKeeperEvents(f.directory);
        for await (const event of read(request.cursor)) {
          if (event.type !== "text") throw new Error("expected text");
          await request.applyEvent(event);
        }
        if (!request.recovering) {
          writes = seq() - before;
          partial.resolve();
          await stopWhenAborted(request.signal);
        }
      } finally {
        db.close();
      }
    },
    [],
    false,
    undefined,
    { replayable: true },
  );
  spool = join(f.directory, KEEPER_EVENTS);
  const text = (seq: number, kind: "message" | "thought", delta: string) =>
    JSON.stringify({ seq, type: "text", kind, delta } satisfies KeeperEvent) + "\n";
  await writeFile(
    spool,
    Array.from({ length: chunks }, (_, i) => text(i + 1, "thought", "å")).join(""),
  );
  let state = await f.open();
  const turn = await submit(state.main, "Stream text");
  await partial.promise;
  await state.close();
  expect(writes).toBe(1);
  await appendFile(
    spool,
    text(chunks + 1, "thought", " igen") + text(chunks + 2, "message", "Svar"),
  );
  state = await f.open();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "done",
  });
  expect((await state.main.context(context)).messages.at(-1)).toMatchObject({
    content: [
      { type: "thinking", thinking: "å".repeat(chunks) + " igen" },
      { type: "text", text: "Svar" },
    ],
  });
});

test("replay records an interrupted unsafe tool once but ends the turn without offering a retry", async () => {
  const entered = Promise.withResolvers<void>();
  let effects = 0;
  const extension = defineExtension({
    name: "external-unknown-effect",
    tools: [
      defineTool({
        name: "external_effect",
        description: "Accept a write without giving a receipt",
        parameters: Type.Object({}),
        execute: async (_args, _api, ctx) => {
          effects++;
          entered.resolve();
          await stopWhenAborted(ctx.abortSignal!);
          return { output: [] };
        },
      }),
    ],
  });
  const tool = {
    seq: 1,
    type: "tool",
    callId: "write-1",
    name: "external_effect",
    args: {},
  } as const;
  let deliveredToolReply = false;
  const f = await fixture(
    async (request) => {
      expect(request.cursor).toBe(0);
      await request.applyEvent(tool);
      deliveredToolReply = true;
    },
    [extension],
    false,
    undefined,
    { replayable: true },
  );
  let state = await f.open();
  const turn = await submit(state.main, "Write once");
  await entered.promise;
  await state.close();
  state = await f.open();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "interrupted",
  });
  expect(deliveredToolReply).toBe(false);
  const receipts = (await state.main.context(context)).messages.filter(
    (message) => message.role === "toolResult",
  );
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({ isError: true });
  expect(JSON.stringify(receipts[0])).toContain("may have partially run");
  expect(effects).toBe(1);
});

test("a completed replay-safe wrapper propagates an interrupted nested receipt without retrying", async () => {
  const started = Promise.withResolvers<void>();
  let effects = 0;
  let deliveredToolReply = false;
  const extension = defineExtension({
    name: "external-nested-interruption",
    tools: [
      defineTool({
        name: "unsafe_leaf",
        description: "External write",
        parameters: Type.Object({}),
        callers: ["tools"],
        execute: async (_args, _api, ctx) => {
          effects++;
          started.resolve();
          await stopWhenAborted(ctx.abortSignal!);
          return { output: [] };
        },
      }),
      defineTool({
        name: "safe_wrapper",
        description: "Propagate typed child diagnostics on normal completion",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_args, api, ctx) => {
          const result = await api.executeTool("unsafe_leaf", {}, ctx, { key: "write-1" });
          return {
            output: [{ type: "text", text: "Wrapper completed" }],
            diagnostics: result.diagnostics,
          };
        },
      }),
    ],
  });
  const f = await fixture(
    async (request) => {
      await request.applyEvent({
        seq: 1,
        type: "tool",
        callId: "wrapper",
        name: "safe_wrapper",
        args: {},
      });
      deliveredToolReply = true;
    },
    [extension],
    false,
    undefined,
    { replayable: true },
  );
  let state = await f.open();
  const turn = await submit(state.main, "Run a nested external write");
  await started.promise;
  await state.close();
  state = await f.open();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "interrupted",
  });
  expect(effects).toBe(1);
  expect(deliveredToolReply).toBe(false);
  const receipts = (await state.main.context(context)).entries.filter(
    ({ kind }) => kind === "pi.tool-result",
  );
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({
    model: [{ role: "toolResult", isError: false, toolName: "safe_wrapper" }],
    data: { diagnostics: [expect.objectContaining({ code: "interrupted" })] },
  });
});

test.each(["image", "terminate"] as const)(
  "replay settles a committed %s boundary without reconnecting the completed generation",
  async (kind) => {
    const entered = Promise.withResolvers<string>();
    const cleaned = Promise.withResolvers<{ runId: string; stop: boolean }>();
    const requests: string[] = [];
    let effects = 0;
    const extension = defineExtension({
      name: "external-replay-boundary",
      tools: [
        defineTool({
          name: "pause_here",
          description: "Stop this generation at the tool boundary",
          parameters: Type.Object({}),
          execute: async () => {
            effects++;
            return kind === "image"
              ? { output: [image] }
              : { output: [], control: { terminate: true } };
          },
        }),
      ],
    });
    const f = await fixture(
      async (request) => {
        requests.push(request.runId);
        if (requests.length > 1) {
          expect(kind).toBe("image");
          expect(request.recovering).toBe(false);
          expect(request.messages.at(-1)).toMatchObject({ role: "toolResult", content: [image] });
          await request.applyEvent({ seq: 1, type: "text", delta: "Saw the image" });
          return;
        }
        const receipt = await request.applyEvent({
          seq: 1,
          type: "tool",
          callId: "boundary",
          name: "pause_here",
          args: {},
        });
        expect(receipt.terminate).toBe(true);
        entered.resolve(request.runId);
        await stopWhenAborted(request.signal);
      },
      [extension],
      false,
      true,
      { replayable: true, cleanup: (runId, { stop }) => cleaned.resolve({ runId, stop }) },
    );
    let state = await f.open();
    const turn = await submit(state.main, "Stop at boundary");
    const runId = await entered.promise;
    await state.close();
    state = await f.open();
    expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
      status: "done",
    });
    expect(await cleaned.promise).toEqual({ runId, stop: false });
    expect(effects).toBe(1);
    expect(requests).toHaveLength(kind === "image" ? 2 : 1);
    if (kind === "image") expect(requests[1]).not.toBe(runId);
  },
);

test.each([true, false])(
  "explicit stop cleans the same guardian if attached after reopening: %s",
  async (attach) => {
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const cleanup = Promise.withResolvers<{ runId: string; stop: boolean }>();
    const explicit: string[] = [];
    const f = await fixture(
      async (request) => {
        request.stopSignal.addEventListener("abort", () => explicit.push(request.runId));
        (request.recovering ? second : first).resolve(request.runId);
        await stopWhenAborted(request.signal);
      },
      [],
      false,
      undefined,
      { replayable: true, cleanup: (runId, { stop }) => cleanup.resolve({ runId, stop }) },
    );
    let state = await f.open();
    const turn = await submit(state.main, "Stop me after restart");
    const runId = await first.promise;
    await state.close();
    expect(explicit).toEqual([]);
    state = await f.open();
    if (attach) {
      state.harness.resume();
      expect(await second.promise).toBe(runId);
    }
    await state.main.abort(context);
    expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
    expect(explicit).toEqual(attach ? [runId] : []);
    expect(await cleanup.promise).toEqual({ runId, stop: true });
  },
);

test("a missing replay guardian makes the original turn interrupted rather than resent", async () => {
  const entered = Promise.withResolvers<void>();
  const f = await fixture(
    async (request) => {
      if (request.recovering) return { interrupted: "Original guardian is unavailable" };
      await request.applyEvent({ seq: 1, type: "text", delta: "Saved before crash" });
      entered.resolve();
      await stopWhenAborted(request.signal);
    },
    [],
    false,
    undefined,
    { replayable: true },
  );
  let state = await f.open();
  const turn = await submit(state.main, "Original prompt");
  await entered.promise;
  await state.close();
  state = await f.open();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "interrupted",
    detail: "Original guardian is unavailable",
  });
  expect((await state.main.context(context)).entries.at(-1)?.model?.[0]).toMatchObject({
    role: "assistant",
    stopReason: "aborted",
    content: [{ type: "text", text: "Saved before crash" }],
  });
});

test.skipIf(process.platform === "win32")(
  "reopening resumes the same safe Bash receipt after an observed POST",
  async () => {
    const post = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const seen: Array<{ task: number; call: string }> = [];
    let posts = 0;
    let cwd!: string;
    let reply: Awaited<ReturnType<ExternalTurnRequest["callTool"]>> | undefined;
    const server = createServer(async (req, res) => {
      if (req.method === "POST") {
        posts++;
        post.resolve();
      }
      await finish.promise;
      res.end("Durable shell result");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const extension = defineExtension({
      name: "external-replay-shell",
      tools: [
        defineTool({
          name: "durable_post",
          description: "Make one POST in a supervised shell",
          parameters: Type.Object({}),
          replay: "safe",
          execute: async (_args, api, ctx) => {
            seen.push({ task: api.taskId, call: api.callId });
            if (seen.length === 2) resumed.resolve();
            const shell = persistentBashOperations(join(cwd, "jobs"), String(api.taskId));
            const result = await shell.exec(`curl -fsS -X POST http://127.0.0.1:${port}/`, cwd, {
              onData: (chunk) => api.output(chunk),
              signal: ctx.abortSignal,
            });
            return { isError: result.exitCode !== 0 };
          },
        }),
      ],
    });
    const f = await fixture(
      async (request) => {
        expect(request.pendingEventSeq).toBe(request.recovering ? 1 : undefined);
        reply = await request.applyEvent({
          seq: 1,
          type: "tool",
          callId: "keeper-post",
          name: "durable_post",
          args: {},
        });
        await request.applyEvent({ seq: 2, type: "text", delta: "Used the existing result" });
      },
      [extension],
      false,
      undefined,
      { replayable: true },
    );
    cwd = f.directory;
    try {
      let state = await f.open();
      const turn = await submit(state.main, "Write once and wait for receipt");
      await post.promise;
      await state.close();
      state = await f.open();
      state.harness.resume();
      await resumed.promise;
      finish.resolve();
      expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject(
        {
          status: "done",
        },
      );
      expect(reply?.result).toMatchObject({
        isError: false,
        content: [{ type: "text", text: "Durable shell result" }],
      });
      expect(seen).toEqual([seen[0], seen[0]]);
      expect(posts).toBe(1);
    } finally {
      finish.resolve();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

test("replay checkpoint prevents rollback resend and releases keeper at the existing restart limit", async () => {
  const first = Promise.withResolvers<string>();
  const cleaned = Promise.withResolvers<{ runId: string; stop: boolean }>();
  let attached = 0;
  const f = await fixture(
    async (request) => {
      attached++;
      first.resolve(request.runId);
      await stopWhenAborted(request.signal);
    },
    [],
    false,
    undefined,
    {
      replayable: true,
      restartLimit: 1,
      cleanup: (runId, { stop }) => cleaned.resolve({ runId, stop }),
    },
  );
  let state = await f.open();
  const turn = await submit(state.main, "A run interrupted repeatedly");
  const runId = await first.promise;
  await state.close();

  const db = new DatabaseSync(join(f.directory, "session.sqlite"));
  try {
    const task = Number(runId.split("-")[0]);
    expect(
      db
        .prepare(`SELECT json_extract(record, '$.state.checkpoint.externalStarted') AS started,
      json_extract(record, '$.state.checkpoint.externalReplay.cursor') AS cursor FROM tasks WHERE id = ?`)
        .get(task),
    ).toMatchObject({ started: 1, cursor: 0 });
    // Restore the running row that an abrupt process exit would have left instead of Harness.close()'s pending row.
    expect(
      db
        .prepare(`UPDATE tasks SET status = 'running',
      record = json_set(record, '$.state.status', 'running') WHERE id = ?`)
        .run(task).changes,
    ).toBe(1);
  } finally {
    db.close();
  }
  state = await f.open();
  expect(await (await state.harness.submission(turn.id, context))!.wait(context)).toMatchObject({
    status: "unanswered",
    reason: "restart_limit",
  });
  expect(await cleaned.promise).toEqual({ runId, stop: false });
  expect(attached).toBe(1);
});

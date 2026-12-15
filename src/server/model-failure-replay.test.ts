import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vite-plus/test";
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, type EntryId } from "@earendil-works/pi-durable";
import { loadConfig } from "./config";
import { fixture, cleanup } from "./memory-test-fixture";
import { SessionMemory } from "./memory-documents";
import { contextParts } from "./memory-snapshot";
import { Runtime, context } from "./runtime";
import { TranscriptImages } from "./transcript-images";
import { createSessionOperations } from "./session-api";
import {
  eventually,
  importedRef,
  openInstance,
  storageRoot,
  withSelectedFiles,
} from "./remote-workers.integration-fixtures";

test("a failed delegation stays in history; only explicit Rewind closes the unanswered exchange", async () => {
  const directory = await mkdtemp(join(tmpdir(), "batty-failed-session-"));
  vi.stubEnv("PI_OFFLINE", "1");
  await mkdir(join(directory, ".batty"));
  await mkdir(join(directory, "work"));
  await writeFile(
    join(directory, ".batty/options.json"),
    JSON.stringify({ workspacesRoots: [directory], webPushSubject: "mailto:test@example.com" }),
  );
  const config = {
    ...(await loadConfig(directory)),
    selfPath: join(directory, "work"),
    defaultProvider: "faux",
    defaultModel: "sample",
    defaultThinkingLevel: "off" as const,
    memoryModel: "faux/sample",
  };
  const errorMessage = "Codex error: This content was flagged for possible cybersecurity risk.";
  const failure = (text: string) =>
    fauxAssistantMessage(text ? [fauxText(text)] : [], { stopReason: "error", errorMessage });
  const requests: string[] = [];
  const delayed = Promise.withResolvers<void>();
  const faux = fauxProvider({
    models: [{ id: "sample" }, { id: "other" }],
    tokensPerSecond: 100000,
  });
  faux.setResponses(
    Array.from({ length: 16 }, () => (request) => {
      const last = request.messages.findLast((m) => m.role !== "system")!;
      const text = JSON.stringify(last.content);
      const history = JSON.stringify(request.messages.filter((m) => m.role !== "system"));
      requests.push(history);
      if (text.includes("keep this reference"))
        return fauxAssistantMessage([fauxText("blue reference")]);
      if (text.includes("check a sample file"))
        return fauxAssistantMessage(
          [fauxToolCall("subagent", { action: "run", prompt: "check the orange sample" })],
          { stopReason: "toolUse" },
        );
      if (text.includes("launch a delayed worker"))
        return fauxAssistantMessage(
          [
            fauxToolCall("codemode", {
              code: 'return await tools.subagent({action:"run",prompt:"wait until released"});',
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text.includes("wait until released"))
        return delayed.promise.then(() => failure("delayed"));
      if (text.includes("Started. Session ID:") && history.includes("launch a delayed worker"))
        return failure("");
      if (text.includes("Started. Session ID:"))
        return fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "await",
              sessionId: text.match(/Session ID: (\d+)/)![1]!,
            }),
          ],
          { stopReason: "toolUse" },
        );
      if (text.includes("check the orange sample")) return failure("worker draft");
      if (text.includes("failed: model_error")) return failure("Task failed; no result");
      if (history.includes("check the orange sample")) return failure("");
      return fauxAssistantMessage([fauxText("fine")]);
    }),
  );
  const open = () =>
    Runtime.open(config, {
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
  let runtime = await open();
  const input = async (content: string) => {
    const result = await (
      await runtime.main.submit({ type: "input", content }, context)
    ).wait(context);
    await runtime.main.waitForIdle(context);
    return result;
  };
  try {
    await input("keep this reference");
    await input("check a sample file");
    await vi.waitFor(async () => expect((await runtime.state()).failedTaskId).toBeTruthy());
    const first = await runtime.state();
    expect(first.runFailure).toContain(errorMessage);
    await runtime.main.commit(
      (tx) =>
        tx.appendEntry(runtime.main.id, {
          kind: "batty.cron-result",
          model: [{ role: "user", content: "passive schedule update", timestamp: Date.now() }],
        }),
      context,
    );
    await input("Hah suk");
    await input("Are we still connected?");
    expect(requests.at(-1)).toContain("check a sample file");
    expect(requests.at(-1)).toContain("model request failed");
    expect(requests.at(-1)).toContain("failed: model_error");
    expect(requests.at(-1)).not.toContain("worker draft");
    expect(requests.at(-1)).not.toContain("Task failed; no result");
    const failed = await runtime.state();
    expect(
      failed.messages.filter((m) => m.role === "assistant" && m.errorMessage === errorMessage),
    ).toHaveLength(3);
    await runtime.close();
    runtime = await open();
    const operations = createSessionOperations(runtime, {
      transcriptImages: new TranscriptImages(join(directory, "previews")),
    });
    const close = (taskId: number) =>
      operations.get("main.closeFailedTask")!({ taskId }, { signal: new AbortController().signal });
    const before = requests.length;
    await expect(close(first.failedTaskId!)).rejects.toThrow("no longer the current");
    await close(failed.failedTaskId!);
    expect((await runtime.state()).runFailure).toBeNull();
    expect(requests).toHaveLength(before);
    await runtime.main.configure({ model: { provider: "faux", modelId: "other" } }, context);
    expect((await input("How are oranges grown?")).status).toBe("done");
    await runtime.close();
    runtime = await open();
    await runtime.main.configure({ model: { provider: "faux", modelId: "sample" } }, context);
    expect((await input("What about apples?")).status).toBe("done");
    expect(requests).toHaveLength(before + 2);
    for (const history of requests.slice(before)) {
      expect(history).toContain("keep this reference");
      expect(history).toContain("blue reference");
      expect(history).toContain("passive schedule update");
      expect(history).toContain("chose Rewind");
      expect(history).not.toContain("check the orange sample");
      expect(history).not.toContain("check a sample file");
      expect(history).not.toContain("Hah suk");
      expect(history).not.toContain("Awaiting subagent");
    }
    expect(requests.at(-1)).toContain("How are oranges grown?");
    const final = await runtime.state();
    expect(final.messages.slice(0, failed.messages.length)).toEqual(failed.messages);
    expect(
      final.messages
        .slice(-4)
        .filter((m) => m.role === "assistant")
        .map((m) => m.model),
    ).toEqual(["other", "sample"]);
    expect(JSON.stringify(final.messages)).toContain("Rewind complete");
    expect(await runtime.memory.zoom(2, 1)).toContain("check a sample file");
    await input("launch a delayed worker");
    const running = (await runtime.state()).failedTaskId!;
    await runtime.memory.closeFailedTask(running, context);
    expect((await runtime.orchestration.listRunning()).length).toBe(1);
    const previous = requests.length;
    delayed.resolve();
    await vi.waitFor(async () => expect(await runtime.orchestration.listRunning()).toHaveLength(0));
    const after = await runtime.state();
    expect(after.failedTaskId).toBeNull();
    expect(after.messages.at(-1)).toMatchObject({
      role: "assistant",
      directDelivery: { kind: "system" },
      blocks: [{ text: expect.stringContaining(errorMessage) }],
    });
    expect(requests).toHaveLength(previous);
    await input("next safe question");
    expect(requests.at(-1)).not.toContain("wait until released");
    expect(requests.at(-1)).not.toContain(errorMessage);
  } finally {
    delayed.resolve();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 15000);

test.each(["failure", "selection"] as const)(
  "Rewind (%s) splits a mixed await group by launch, including a held result and late files",
  mixedAwait,
  15000,
);

async function mixedAwait(mode: "failure" | "selection") {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-mixed-rewind-"));
  const instance = await openInstance(directory, "local");
  const { runtime, faux } = instance;
  const prior = Promise.withResolvers<void>();
  const fast = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<void>();
  const turn = async (content: string) => {
    await (await runtime.main.submit({ type: "input", content }, context)).wait(context);
    await runtime.main.waitForIdle(context);
  };
  const mainRequests: string[] = [];
  const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);
  const launch = (prompt: string) => fauxToolCall("subagent", { action: "run", prompt });
  const tools = (...calls: ReturnType<typeof launch>[]) =>
    fauxAssistantMessage(calls, { stopReason: "toolUse" });
  try {
    faux.setResponses(
      Array.from({ length: 24 }, () => async (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (text.includes("prior assignment")) {
          await prior.promise;
          return answer("independent findings");
        }
        if (text.includes("fast assignment")) {
          await fast.promise;
          return answer("held findings");
        }
        if (text.includes("slow assignment")) {
          await slow.promise;
          return tools(fauxToolCall("import_files", { paths: ["origin.txt"] }));
        }
        if (last.role === "toolResult" && last.toolName === "import_files")
          return tools(fauxToolCall("subagent", { action: "report", prompt: "late progress" }));
        if (last.role === "toolResult" && text.includes("Reported to parent"))
          return fauxAssistantMessage([
            withSelectedFiles("late findings", importedRef(request, "origin.txt")),
          ]);
        mainRequests.push(JSON.stringify(request.messages));
        if (text.includes("start earlier work")) return tools(launch("prior assignment"));
        if (text.includes("start two more"))
          return tools(launch("fast assignment"), launch("slow assignment"));
        if (text.includes("Started. Session ID:")) {
          const ids = request.messages
            .filter((m) => m.role === "toolResult")
            .flatMap((m) =>
              [...JSON.stringify(m.content).matchAll(/Session ID: ([0-9]+)/g)].map(
                (match) => match[1]!,
              ),
            );
          return ids.length === 1
            ? answer("earlier work acknowledged")
            : tools(fauxToolCall("subagent", { action: "await", sessionIds: ids }));
        }
        if (text.includes("fail while awaiting"))
          return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "simulated failure",
          });
        return answer("acknowledged");
      }),
    );
    await turn("start earlier work");
    await turn("start two more");
    expect(await runtime.orchestration.listRunning()).toHaveLength(3);
    fast.resolve();
    await eventually(
      async () => (await runtime.orchestration.listRunning()).length === 2,
      "first result held",
    );
    await turn(mode === "failure" ? "fail while awaiting" : "another request while awaiting");
    const state = await runtime.state();
    const reply = state.messages.find((m) => m.role === "assistant" && m.stopReason === "stop")!;
    const rewind = () =>
      mode === "failure"
        ? runtime.memory.closeFailedTask(state.failedTaskId!, context)
        : runtime.memory.rewind(
            { after: Number(reply.id), through: Number(state.historyCursor) },
            context,
          );
    const outcomes = await Promise.allSettled([rewind(), rewind()]);
    expect(outcomes.map((item) => item.status)).toEqual(["fulfilled", "rejected"]);
    expect(await runtime.orchestration.listRunning()).toHaveLength(2);
    mainRequests.length = 0;
    slow.resolve();
    await eventually(
      async () => (await runtime.orchestration.listRunning()).length === 1,
      "late worker delivered",
    );
    expect(mainRequests).toHaveLength(0);
    await turn("continue the conversation");
    expect(mainRequests).toHaveLength(1);
    prior.resolve();
    await eventually(
      async () => mainRequests.some((content) => content.includes("independent findings")),
      "independent delivery wakes main",
    );
    await runtime.main.waitForIdle(context);
    const messages = (await runtime.state()).messages;
    const direct = messages.filter((m) => m.role === "assistant").filter((m) => m.directDelivery);
    expect(direct).toHaveLength(4);
    expect(direct.map((m) => m.blocks)).toMatchObject(
      ["Rewind complete", "late progress", "late findings", "held findings"].map((text) => [
        { text: expect.stringContaining(text) },
      ]),
    );
    expect(direct[2]!.sentFiles).toMatchObject([{ name: "origin.txt" }]);
    expect(mainRequests).toHaveLength(2);
    for (const history of mainRequests) {
      expect(history).toContain("earlier work acknowledged");
      expect(history).not.toMatch(
        /held findings|late progress|late findings|origin\.txt|start two more|fail while awaiting|another request while awaiting/,
      );
    }
  } finally {
    prior.resolve();
    fast.resolve();
    slow.resolve();
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}

test.each(["failure", "selection"] as const)(
  "Rewind (%s) in an archive preserves adjoining context through a second rollover",
  archiveRollover,
);

async function archiveRollover(mode: "failure" | "selection") {
  const f = await fixture();
  const sources: string[] = [];
  const state = await f.open({
    sessionTailBytes: 800,
    viewBytes: 50,
    nodeBytes: 180,
    compress: async (source) => {
      sources.push(source);
      return (
        ["blue", "orange", "green"].filter((word) => source.includes(word)).join(" ") || "other"
      );
    },
  });
  const { main, memory, harness } = state;
  cleanup.push(async () => {
    await memory.close();
    await harness.close(context);
  });
  const input = async (content: string) =>
    (await main.submit({ type: "input", content }, context)).wait(context);
  const archive = () => harness.snapshot(SessionMemory, main.id, context);
  const requests: string[] = [];
  const answer = (request: { messages: unknown[] }) => {
    requests.push(JSON.stringify(request.messages));
    return fauxAssistantMessage("done");
  };
  const error = () =>
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "sample failure" });
  f.faux.setResponses([
    fauxAssistantMessage("blue reply"),
    mode === "failure" ? error : fauxAssistantMessage("orange reply"),
    mode === "failure" ? error : fauxAssistantMessage("other reply"),
    answer,
    answer,
    answer,
    answer,
    answer,
  ]);
  const workerBefore = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    },
    context,
  );
  await input("blue reference");
  await input("orange ".repeat(200));
  await input("next");
  await vi.waitFor(async () => expect((await archive())?.view).toContain("orange"));
  await memory.prepare();
  await (
    await workerBefore.submit({ type: "input", content: "earlier task" }, context)
  ).wait(context);
  expect(requests.pop()).toContain("orange");
  if (mode === "failure") {
    const failure = (await harness.snapshot(LiveDoc, main.id, context))!.runFailure!;
    await memory.closeFailedTask(failure.taskId, context);
  } else {
    const history = (await main.entries({}, 100, undefined, context)).items;
    const after = history.findLast((entry) => entry.kind === "pi.assistant")!.id;
    expect((await archive())!.boundary).toBeGreaterThan(after);
    await memory.rewind({ after, through: history[0]!.id }, context);
  }
  sources.length = 0;
  await input("independent question");
  if (mode === "selection") {
    expect(
      JSON.parse(requests.at(-1)!).filter(
        (message: { role: string }) => message.role === "assistant",
      ),
    ).toMatchObject([{ content: [{ text: "blue reply" }] }]);
  }
  const baseline = (await archive())!;
  expect(baseline.view).not.toContain("orange");
  await input("green ".repeat(200));
  await vi.waitFor(async () =>
    expect((await archive())?.boundary).toBeGreaterThan(baseline.boundary),
  );
  await input("acknowledge");
  await vi.waitFor(async () => expect((await archive())?.view).toContain("green"));
  await input("check");
  await memory.prepare();
  const worker = await harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    },
    context,
  );
  f.faux.setResponses([answer, answer]);
  await (
    await workerBefore.submit({ type: "input", content: "later task" }, context)
  ).wait(context);
  expect(requests.at(-1)).not.toContain("green");
  await (
    await worker.submit({ type: "input", content: "independent task" }, context)
  ).wait(context);
  expect(requests.at(-1)).toContain("main-memory-background");
  expect(requests.at(-1)).toContain("green");
  expect(requests).toHaveLength(6);
  for (const request of requests) {
    expect(request).toContain("blue");
    expect(request).not.toContain("orange");
  }
  expect(sources.join("\n")).not.toContain("orange");
  expect(await memory.zoom(2, 1)).toContain("orange");
}

test("an aborted attempt is a boundary only when the generation didn't continue", async () => {
  const f = await fixture();
  const { main, memory, harness } = await f.open();
  cleanup.push(async () => {
    await memory.close();
    await harness.close(context);
  });
  f.faux.setResponses([
    fauxAssistantMessage("kept"),
    fauxAssistantMessage([], { stopReason: "error", errorMessage: "failed retry" }),
  ]);
  for (const content of ["prior input", "retrying generation"]) {
    await (await main.submit({ type: "input", content }, context)).wait(context);
  }
  const taskId = (await harness.snapshot(LiveDoc, main.id, context))!.runFailure!.taskId;
  const page = await main.entries({}, 100, undefined, context);
  const terminal = page.items.find(
    (entry) => entry.byTaskId === taskId && entry.kind === "pi.assistant",
  )!;
  const attempted = {
    ...terminal,
    model: [fauxAssistantMessage("interrupted", { stopReason: "aborted" })],
    id: (terminal.id - 1) as EntryId,
  };
  vi.spyOn(main, "entries").mockResolvedValueOnce({
    ...page,
    items: page.items.flatMap((entry) => (entry === terminal ? [entry, attempted] : [entry])),
  });
  await memory.closeFailedTask(taskId, context);
  f.faux.setResponses([
    (request) => {
      const messages = JSON.stringify(request.messages);
      expect(messages).not.toContain("retrying generation");
      expect(messages).toContain("prior input");
      return fauxAssistantMessage("done");
    },
  ]);
  expect(
    (await (await main.submit({ type: "input", content: "later" }, context)).wait(context)).status,
  ).toBe("done");
});

test("a snapshot crossing closed intervals covers every other prepared leaf exactly once", () => {
  const part = { start: 0, count: 16 };
  const ids = Array.from({ length: part.count }, (_, i) => i);
  for (const start of ids) {
    for (let end = start + 1; end <= part.count; end++) {
      const tasks = [{ start, count: end - start }];
      if (end + 1 < part.count) tasks.push({ start: end + 1, count: 1 });
      for (const limit of [start, end, part.count]) {
        const parts = contextParts(part, tasks, limit);
        const actual = parts.flatMap(({ start, count }) => ids.slice(start, start + count));
        expect(actual).toEqual(
          ids.filter((id) => id < limit && (id < start || id >= end) && id !== end + 1),
        );
      }
    }
  }
});

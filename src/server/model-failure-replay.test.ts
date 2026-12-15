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
import { LiveDoc } from "@earendil-works/pi-durable";
import { loadConfig } from "./config";
import { fixture, cleanup } from "./memory-test-fixture";
import { SessionMemory } from "./memory-documents";
import { Runtime, context } from "./runtime";
import { TranscriptImages } from "./transcript-images";
import { createSessionOperations } from "./session-api";

test("a failed delegation stays in history; only an explicit new topic closes the unanswered exchange", async () => {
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
  const faux = fauxProvider({ models: [{ id: "sample" }], tokensPerSecond: 100000 });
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
    expect((await input("How are oranges grown?")).status).toBe("done");
    await runtime.close();
    runtime = await open();
    expect((await input("What about apples?")).status).toBe("done");
    expect(requests).toHaveLength(before + 2);
    for (const history of requests.slice(before)) {
      expect(history).toContain("keep this reference");
      expect(history).toContain("blue reference");
      expect(history).toContain("closed a failed task");
      expect(history).not.toContain("check the orange sample");
      expect(history).not.toContain("check a sample file");
      expect(history).not.toContain("Hah suk");
      expect(history).not.toContain("Awaiting subagent");
    }
    expect(requests.at(-1)).toContain("How are oranges grown?");
    const final = await runtime.state();
    expect(final.messages.slice(0, failed.messages.length)).toEqual(failed.messages);
    expect(JSON.stringify(final.messages)).toContain("New topic");
    expect(await runtime.memory.zoom(2, 1)).toContain("check a sample file");
  } finally {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});

test("closing an already archived task preserves adjoining context through a second rollover", async () => {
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
    error,
    error,
    answer,
    answer,
    answer,
    answer,
  ]);
  await input("blue reference");
  await input("orange ".repeat(200));
  await input("next");
  await vi.waitFor(async () => expect((await archive())?.view).toContain("orange"));
  const failure = (await harness.snapshot(LiveDoc, main.id, context))!.runFailure!;
  await memory.closeFailedTask(failure.taskId, context);
  sources.length = 0;
  await input("new topic");
  const baseline = (await archive())!;
  expect(baseline.view).not.toContain("orange");
  await input("green ".repeat(200));
  await vi.waitFor(async () =>
    expect((await archive())?.boundary).toBeGreaterThan(baseline.boundary),
  );
  await input("acknowledge");
  await vi.waitFor(async () => expect((await archive())?.view).toContain("green"));
  await input("check");
  expect(requests).toHaveLength(4);
  for (const request of requests) {
    expect(request).toContain("blue");
    expect(request).not.toContain("orange");
  }
  expect(sources.join("\n")).not.toContain("orange");
  expect(await memory.zoom(2, 1)).toContain("orange");
});

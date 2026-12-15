import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { SessionState } from "@/shared/types";
import { LiveDoc } from "@earendil-works/pi-durable";
import { MemoryIndexDoc } from "./memory-documents";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { context } from "./runtime";
import {
  openInstance,
  storageRoot,
  importedRef,
  withSelectedFiles,
} from "./remote-workers.integration-fixtures";
import { createSessionOperations } from "./session-api";
import { observeSession } from "./session-observer";
import { TranscriptImages } from "./transcript-images";
import { publishSystemNotification } from "./system-notification";
import { encodeRuntimeNotice } from "./runtime-notices";

test("a confirmed user-selected rewind changes future model context, never the main transcript", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-rewind-"));
  let instance = await openInstance(directory, "selected");
  const stream = new AbortController();
  const calls: string[] = [];
  const answer = (reply: string) => (request: { messages: unknown[] }) => {
    calls.push(JSON.stringify(request.messages));
    return fauxAssistantMessage(reply);
  };
  const submit = async (content: string) => {
    const { main } = instance.runtime;
    await (await main.submit({ type: "input", content }, context)).wait(context);
    await main.waitForIdle(context);
    return instance.runtime.state();
  };
  const rewind = (after: number, through: string) =>
    createSessionOperations(instance.runtime, {
      transcriptImages: new TranscriptImages(join(directory, "previews")),
    }).get("main.rewind")!(
      { after, through: Number(through) },
      { signal: new AbortController().signal },
    );
  try {
    instance.faux.setResponses([
      answer("keep lavender"),
      answer("a normal response"),
      answer("I can’t help with this request."),
      answer("remaining draft"),
    ]);
    const first = await submit("first reference");
    const prior = await submit("second reference");
    const earlier = Number(first.messages.at(-1)!.id);
    const refusal = await submit("review the vermilion invitation");
    expect(refusal.runFailure).toBeNull();
    expect(refusal.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
    const selected = Number(prior.messages.at(-1)!.id);
    await publishSystemNotification(instance.runtime.main, "reminder", "independent reminder");
    const later = await submit("follow the discarded thread");
    expect(calls.at(-1)).toContain("vermilion");
    expect(calls.at(-1)).toContain("I can’t help");
    await expect(rewind(selected, refusal.historyCursor!)).rejects.toThrow("conversation changed");
    for (const message of later.messages.slice(-3)) {
      await expect(rewind(Number(message.id), later.historyCursor!)).rejects.toThrow(
        "Choose a completed reply",
      );
    }
    expect((await instance.runtime.state()).rewoundRanges).toBeUndefined();
    const open = Promise.withResolvers<void>();
    const update = Promise.withResolvers<SessionState>();
    observeSession(
      instance.runtime,
      instance.runtime.main.id,
      new TranscriptImages(join(directory, "previews")),
      later.historyCursor,
      async (event) => {
        if (event.type !== "reset") return;
        open.resolve();
        if (event.state.messages.length) update.resolve(event.state);
      },
      stream.signal,
      (error) => {
        open.reject(error);
        update.reject(error);
      },
    );
    await open.promise;
    await rewind(selected, later.historyCursor!);
    const live = await update.promise;
    stream.abort();
    const closed = await instance.runtime.state();
    expect(calls).toHaveLength(4);
    expect(closed.messages.slice(0, -1)).toEqual(later.messages);
    expect(closed.messages.at(-1)).toMatchObject({
      directDelivery: { kind: "system" },
      rewindNotice: true,
    });
    expect(live.messages).toEqual(closed.messages.slice(-1));
    expect(live.rewoundRanges).toEqual(closed.rewoundRanges);
    expect(closed.rewoundRanges).toHaveLength(2);
    expect(
      closed.messages.find(
        (message) =>
          message.role === "assistant" &&
          message.directDelivery &&
          message.blocks.some(
            (block) => block.type === "text" && block.text === "independent reminder",
          ),
      ),
    ).toMatchObject({ directDelivery: { kind: "system" } });
    expect(closed.messages.filter((m) => m.role === "assistant" && m.rewindNotice)).toHaveLength(1);
    await expect(rewind(selected, closed.historyCursor!)).rejects.toThrow(
      "Choose a completed reply",
    );
    const original = await instance.runtime.memory.search({ query: "vermilion" });
    expect(await instance.runtime.memory.zoom(original[0]!.id, 1)).toContain(
      "vermilion invitation",
    );
    await instance.close();
    instance = await openInstance(directory, "selected");
    const { runtime } = instance;
    expect((await runtime.state()).rewoundRanges).toEqual(closed.rewoundRanges);
    const other = fauxProvider({ models: [{ id: "alternative" }] });
    runtime.models.registerNativeProvider(other.provider);
    other.setResponses([answer("ordinary reply"), answer("continuing")]);
    await runtime.main.configure({ model: { provider: "faux", modelId: "alternative" } }, context);
    const next = await submit("different topic");
    expect(calls).toHaveLength(5);
    expect(calls.at(-1)).toContain("Unique instance selected workspace guidance");
    expect(calls.at(-1)).toContain("a normal response");
    expect(calls.at(-1)).toContain("independent reminder");
    expect(calls.at(-1)).not.toMatch(
      /vermilion|I can’t help|discarded thread|remaining draft|model request failed/,
    );
    await expect(rewind(Number(refusal.messages.at(-1)!.id), next.historyCursor!)).rejects.toThrow(
      "Choose a completed reply",
    );
    await rewind(earlier, next.historyCursor!);
    await submit("fresh subject");
    expect(calls.at(-1)).toContain("keep lavender");
    expect(calls.at(-1)).toContain("independent reminder");
    expect(calls.at(-1)).not.toMatch(
      /second reference|normal response|vermilion|different topic|ordinary reply/,
    );
    expect(await runtime.memory.zoom(original[0]!.id, 1)).toContain("vermilion invitation");
  } finally {
    stream.abort();
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 15000);

test("Rewind cannot target runtime inputs, interrupt a busy main or capture unseen queued work", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-rewind-"));
  const instance = await openInstance(directory, "busy");
  const { runtime, faux } = instance;
  const { main, memory } = runtime;
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let afterRewind = "";
  try {
    faux.setResponses([
      fauxAssistantMessage("noted"),
      async () => {
        started.resolve();
        await resume.promise;
        return fauxAssistantMessage("working");
      },
      fauxAssistantMessage("queued answer"),
      (request) => {
        afterRewind = JSON.stringify(request.messages);
        return fauxAssistantMessage("ready");
      },
    ]);
    const content = encodeRuntimeNotice({ kind: "cron", text: "worker update" });
    await (await main.submit({ type: "input", content }, context)).wait(context);
    const notification = await runtime.state();
    await expect(
      memory.rewind(
        {
          after: Number(notification.messages[0]!.id),
          through: Number(notification.historyCursor),
        },
        context,
      ),
    ).rejects.toThrow("Choose a completed reply");
    const active = await main.submit({ type: "input", content: "in progress" }, context);
    await started.promise;
    const queued = await main.submit(
      { type: "input", content: "first follow-up", whenBusy: "followUp" },
      context,
    );
    const second = await main.submit(
      { type: "input", content: "second follow-up", whenBusy: "followUp" },
      context,
    );
    const state = await runtime.state();
    expect(state.pendingMessageCount).toBe(2);
    const target = {
      after: Number(notification.messages.at(-1)!.id),
      through: Number(state.historyCursor),
    };
    await expect(memory.rewind(target, context)).rejects.toThrow("Wait for the main conversation");
    resume.resolve();
    await Promise.all([active.wait(context), queued.wait(context), second.wait(context)]);
    await main.waitForIdle(context);
    await expect(memory.rewind(target, context)).rejects.toThrow("conversation changed");
    const finished = await runtime.state();
    expect(finished.rewoundRanges).toBeUndefined();
    const kept = finished.messages.find(
      (message) =>
        message.role === "assistant" &&
        message.blocks.some((block) => block.type === "text" && block.text === "working"),
    )!;
    await memory.rewind(
      { after: Number(kept.id), through: Number(finished.historyCursor) },
      context,
    );
    await (await main.submit({ type: "input", content: "continue here" }, context)).wait(context);
    expect(afterRewind).toContain("in progress");
    expect(afterRewind).toContain("working");
    expect(afterRewind).not.toMatch(/first follow-up|second follow-up|queued answer/);
  } finally {
    resume.resolve();
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 15000);

test("existing error-shortcut ranges remain excluded after reopening without the shortcut", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-legacy-rewind-"));
  let instance = await openInstance(directory, "legacy");
  const submit = async (content: UserMessage["content"]) => {
    const { main } = instance.runtime;
    await (await main.submit({ type: "input", content }, context)).wait(context);
    await main.waitForIdle(context);
    return instance.runtime.state();
  };
  const image = {
    type: "image" as const,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlXcAAAAASUVORK5CYII=",
  };
  try {
    instance.faux.setResponses([
      fauxAssistantMessage("retained answer"),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "old provider error" }),
    ]);
    const { main, memory, harness } = instance.runtime;
    const kept = await submit("retained input");
    await memory.sync();
    const start = memory.status().totalLeaves;
    const failed = await submit([{ type: "text", text: "vermilion legacy diagram" }, image]);
    await memory.sync();
    const taskId = (await harness.snapshot(LiveDoc, main.id, context))!.runFailure!.taskId;
    const range = {
      after: Number(kept.messages.at(-1)!.id),
      through: Number(failed.messages.at(-1)!.id),
      start,
      count: memory.status().totalLeaves - start,
    };
    // Persist the original shortcut's marker and index, without the removed endpoint.
    await main.commit(async (tx) => {
      (await tx.doc(MemoryIndexDoc, main.id)).closedTasks = [range];
      await tx.appendEntry(main.id, {
        kind: "batty.closed-task",
        data: { taskId, ranges: [range] },
        model: [
          {
            role: "user",
            content: encodeRuntimeNotice({
              kind: "system",
              text: "The failed exchange remains in history, outside active context.",
              data: {
                directDelivery: {
                  text: "New topic. The failed exchange is saved in history, outside the active context.",
                },
              },
            }),
            timestamp: Date.now(),
          },
        ],
      });
      delete (await tx.doc(LiveDoc, main.id)).runFailure;
    }, context);
    await instance.close();
    instance = await openInstance(directory, "legacy");
    const { memory: active } = instance.runtime;
    const restored = await instance.runtime.state();
    expect(restored.rewoundRanges).toEqual([{ after: range.after, through: range.through }]);
    expect(restored.messages.slice(0, -1)).toEqual(failed.messages);
    const receipt = restored.messages.at(-1);
    expect(receipt).toMatchObject({
      role: "assistant",
      rewindNotice: true,
      blocks: [{ text: expect.stringContaining("New topic.") }],
    });
    const [found] = await active.search({ query: "vermilion" });
    expect(await active.zoom(found!.id, 1)).toContain("vermilion legacy diagram");
    expect(await active.prepare()).not.toContain("vermilion");
    let prompt = "";
    instance.faux.setResponses([
      (request) => {
        prompt = JSON.stringify(request.messages);
        return fauxAssistantMessage("independent answer");
      },
    ]);
    const newer = await submit("Independent question");
    const page = await instance.runtime.messages("main", newer.messages.at(-2)!.id, 1);
    expect(page).toMatchObject({ messages: [receipt], hasMoreMessages: true });
    expect(prompt).toContain("retained answer");
    expect(prompt).not.toMatch(/vermilion|old provider error/);
    expect(prompt).not.toContain(image.data);
  } finally {
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 15000);

test("Rewind retains a completed attachment reply with its tool round and leaves subsequent errors visible", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-rewind-"));
  const instance = await openInstance(directory, "attachments");
  const { runtime, faux } = instance;
  const { main, memory } = runtime;
  let nextRequest = "";
  const ask = async (content: string) => {
    await (await main.submit({ type: "input", content }, context)).wait(context);
    await main.waitForIdle(context);
    return runtime.state();
  };
  try {
    faux.setResponses([
      fauxAssistantMessage(
        [fauxText("preparing"), fauxToolCall("import_files", { paths: ["origin.txt"] })],
        { stopReason: "toolUse" },
      ),
      (request) =>
        fauxAssistantMessage([withSelectedFiles("", importedRef(request, "origin.txt"))]),
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "sample interruption" }),
      (request) => {
        nextRequest = JSON.stringify(request.messages);
        return fauxAssistantMessage("continue");
      },
    ]);
    const issued = await ask("make a file");
    const anchor = issued.messages.at(-1)!;
    expect(anchor).toMatchObject({
      role: "assistant",
      stopReason: "stop",
      sentFiles: [{ name: "origin.txt" }],
    });
    const failed = await ask("later attempt");
    expect(failed.runFailure).toContain("sample interruption");
    expect(failed.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "error",
      errorMessage: "sample interruption",
    });
    expect(nextRequest).toBe("");
    const through = Number(failed.historyCursor);
    for (const entry of failed.messages.filter(
      (m) => m.role === "assistant" && m.stopReason !== "stop",
    )) {
      await expect(memory.rewind({ after: Number(entry.id), through }, context)).rejects.toThrow(
        "Choose a completed reply",
      );
    }
    await memory.rewind({ after: Number(anchor.id), through }, context);
    const rewound = await runtime.state();
    expect(rewound.messages.slice(0, -1)).toEqual(failed.messages);
    expect(rewound.runFailure).toBeNull();
    expect(nextRequest).toBe("");
    await ask("next subject");
    expect(nextRequest).toContain("preparing");
    expect(nextRequest).toContain("origin.txt");
    expect(nextRequest).toContain("deliveredAttachments");
    expect(nextRequest).not.toMatch(
      /later attempt|sample interruption|preceding model request failed/,
    );
  } finally {
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 15000);

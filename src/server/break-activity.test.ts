import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { observeBreakActivity } from "./break-activity";
import { advanceBreakActivity, BREAK_AFTER_MS, BREAK_GAP_MS } from "./break-window";
import { retainInput } from "./input-receipts";
import { OrchestrationDoc } from "./orchestration-state";
import { fixture, until } from "./orchestration-test-fixture";
import { workerResultNotice } from "./orchestration-result";
import type { Runtime } from "./runtime";
import { encodeRuntimeNotice } from "./runtime-notices";

test("the tenth minute is inclusive and the 25-minute threshold is exact", () => {
  const start = 1_000;
  const ten = start + 10 * 60_000;
  const nineteenFiftyNine = ten + 9 * 60_000 + 59_000;
  const twentyFourFiftyNine = nineteenFiftyNine + 5 * 60_000;
  let run = advanceBreakActivity(undefined, start);
  for (const at of [ten, nineteenFiftyNine, twentyFourFiftyNine])
    run = advanceBreakActivity(run, at);
  expect(run.start).toBe(start);
  expect(run.last - run.start).toBe(BREAK_AFTER_MS - 1_000);
  run = advanceBreakActivity(run, twentyFourFiftyNine + 1_000);
  expect(run.last - run.start).toBe(BREAK_AFTER_MS);
  const resumed = run.last + 10 * 60_000 + 1;
  expect(resumed - run.last).toBe(BREAK_GAP_MS + 1);
  expect(advanceBreakActivity(run, resumed)).toEqual({ start: resumed, last: resumed });
});

test("observes queued owner sends once and timestamps an answer when stored, not started", async () => {
  const { faux, open } = await fixture();
  const { harness, main } = await open();
  const gate = Promise.withResolvers<void>();
  const started = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(started);
  faux.setResponses([
    async () => {
      await gate.promise;
      return fauxAssistantMessage("Completed visible reply", { timestamp: started });
    },
    fauxAssistantMessage(" NO_REPLY\n"),
  ]);
  const appendReply = (text: string) =>
    main.commit(
      (tx) =>
        tx.appendEntry(main.id, {
          kind: "pi.assistant",
          model: [fauxAssistantMessage(text, { timestamp: started })],
        }),
      context,
    );
  await appendReply("Stored before observer registration");
  const observed: number[] = [];
  const detach = observeBreakActivity({ harness, main } as Runtime, (at) => observed.push(at));
  try {
    expect(observed).toEqual([]);
    const first = await main.submit({ type: "input", content: "begin", requestId: "a" }, context);
    await retainInput(main, first.id, "begin", "a");
    const queuedAt = started + 9 * 60_000 + 59_000;
    clock.mockReturnValue(queuedAt);
    const queued = await main.submit(
      { type: "input", content: "follow-up", requestId: "b", whenBusy: "followUp" },
      context,
    );
    expect((await queued.status(context)).status).toBe("queued");
    await retainInput(main, queued.id, "follow-up", "b");
    await retainInput(main, queued.id, "follow-up", "b");
    expect(observed).toEqual([started, queuedAt]);

    const completed = queuedAt + 10 * 60_000;
    clock.mockReturnValue(completed);
    gate.resolve();
    expect((await first.wait(context)).status).toBe("done");
    expect((await queued.wait(context)).status).toBe("done");
    expect(observed).toEqual([started, queuedAt, completed]);

    clock.mockReturnValue(completed - 1);
    await appendReply("Stored after a backward wall-clock adjustment");
    expect(observed).toEqual([started, queuedAt, completed, completed]);
    detach();
    await appendReply("Stored after observer detached");
    expect(observed).toHaveLength(4);
  } finally {
    gate.resolve();
    detach();
    clock.mockRestore();
  }
});

test("counts visible commentary and public reports, not the surrounding runtime traffic", async () => {
  const { open } = await fixture();
  const { harness, main } = await open();
  const observed = vi.fn();
  const detach = observeBreakActivity({ harness, main } as Runtime, observed);
  const appendNotice = (kind: string, content: string) =>
    main.commit(
      (tx) => tx.appendEntry(main.id, { kind, model: [{ role: "user", timestamp: 0, content }] }),
      context,
    );
  const appendAssistant = (message: ReturnType<typeof fauxAssistantMessage>) =>
    main.commit(
      (tx) => tx.appendEntry(main.id, { kind: "pi.assistant", model: [message] }),
      context,
    );
  const report = (text: string) =>
    encodeRuntimeNotice({
      kind: "subagent",
      text: `[subagent 42 report]\n${text}`,
      data: { subagent: { sessionId: "42" } },
    });
  const call = fauxToolCall("test", {});
  try {
    await appendAssistant(fauxAssistantMessage([fauxThinking("private thinking")]));
    await appendAssistant(fauxAssistantMessage([call], { stopReason: "toolUse" }));
    await appendAssistant(fauxAssistantMessage("incomplete", { stopReason: "aborted" }));
    await appendAssistant(fauxAssistantMessage("error text", { stopReason: "error" }));
    await appendNotice("pi.user", "synthetic input without an owner receipt");
    await appendNotice(
      "pi.user",
      workerResultNotice("42", 9, { status: "completed", text: "Internal result" }),
    );
    await appendNotice("pi.user", report(" NO_REPLY\n"));
    await appendNotice(
      "pi.user",
      encodeRuntimeNotice({ kind: "cron", text: "Internal scheduled result" }),
    );
    await appendNotice(
      "batty.closed-task",
      encodeRuntimeNotice({
        kind: "system",
        text: "Rewind notice",
        data: { directDelivery: { text: "Rewind complete" } },
      }),
    );
    expect(observed).not.toHaveBeenCalled();

    await appendAssistant(
      fauxAssistantMessage([{ type: "text", text: "Working on it" }, call], {
        stopReason: "toolUse",
      }),
    );
    expect(observed).toHaveBeenCalledTimes(1);
    await appendNotice("pi.user", report("Concrete progress"));
    expect(observed).toHaveBeenCalledTimes(2);
    await main.commit(
      (tx) =>
        tx.appendEntry(main.id, {
          kind: "batty.rewound-delivery",
          data: { timestamp: 0, text: "**Subagent 42 result**\n\nDirectly delivered follow-up" },
        }),
      context,
    );
    expect(observed).toHaveBeenCalledTimes(3);
  } finally {
    detach();
  }
});

test("a real direct cron result counts once without counting its worker-side answer", async () => {
  const { faux, open, orchestration } = await fixture();
  faux.setResponses([fauxAssistantMessage("Visible scheduled report")]);
  const { harness, main } = await open();
  const observed = vi.fn();
  const detach = observeBreakActivity({ harness, main } as Runtime, observed);
  try {
    const job = await orchestration.addJob({
      title: "Test direct output",
      prompt: "Generate a brief report",
      delivery: "direct",
      schedule: { kind: "at", in: "1h" },
    });
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () => (await orchestration.listRunLogs(job.id))[0]?.status === "completed");
    expect(observed).toHaveBeenCalledTimes(1);
    const page = await main.entries({}, 20, undefined, context);
    expect(page.items.filter((entry) => entry.kind === "batty.cron-result")).toHaveLength(1);
    expect((await orchestration.listRunLogs(job.id))[0]!.sessionId).not.toBe(String(main.id));
  } finally {
    detach();
  }
});

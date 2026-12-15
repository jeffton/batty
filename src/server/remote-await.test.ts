// @vitest-environment node
import { EventEmitter } from "node:events";
import type { ConversationId } from "@earendil-works/pi-durable";
import { expect, test, vi } from "vite-plus/test";
import { RemoteWorkers } from "./remote-workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { OrchestrationDoc } from "./orchestration-state";
import { fixture as orchestrationFixture, until } from "./orchestration-test-fixture";
import type { WorkerCommandContext } from "./orchestration-workers";

type Status = { status: string; text?: string };
const input = {
  node: "mac",
  session: "12",
  assignmentId: "34",
  parentId: 1 as ConversationId,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Exercise join's scheduling independently of network transport and durable storage.
function fixture() {
  const changes = new EventEmitter();
  const assignment = vi.fn<(...args: unknown[]) => Promise<Status>>();
  const submit = vi.fn().mockResolvedValue(undefined);
  const receiver = {
    changes,
    assignment,
    waitForAssignment: RemoteWorkers.prototype.waitForAssignment,
    runtime: {
      harness: {
        conversation: vi.fn().mockResolvedValue({
          commit: async (change: (tx: unknown) => Promise<void>) =>
            change({ doc: async () => ({}) }),
          admit: (_tx: unknown, submission: unknown) => submit(submission),
        }),
      },
    },
  } as unknown as RemoteWorkers;
  const controller = new AbortController();
  return {
    changes,
    assignment,
    submit,
    controller,
    run: () => RemoteWorkers.prototype.join.call(receiver, input, controller.signal),
  };
}

async function settle() {
  // Flush asynchronous status checks and delivery without introducing a timer wakeup.
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

test("remote await stays idle without polling and wakes only for its peer catalog", async () => {
  vi.useFakeTimers();
  const state = fixture();
  state.assignment
    .mockResolvedValueOnce({ status: "running" })
    .mockResolvedValueOnce({ status: "completed", text: "assignment finished" });
  const pending = state.run();
  try {
    await settle();
    expect(state.assignment).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    state.changes.emit("change");
    state.changes.emit("catalog", "other-peer");
    await settle();
    expect(state.assignment).toHaveBeenCalledTimes(1);
    expect(state.submit).not.toHaveBeenCalled();
    // An assignment may finish while its worker is still active; no worker status is needed.
    state.changes.emit("catalog", "mac");
    await pending;
    expect(state.assignment).toHaveBeenCalledTimes(2);
    expect(state.submit).toHaveBeenCalledTimes(1);
    expect(state.submit.mock.calls[0]![0]).toMatchObject({
      requestId: "remote-result:mac:34:1",
    });
    expect(state.changes.listenerCount("catalog")).toBe(0);
  } finally {
    state.controller.abort();
    await pending.catch(() => {});
    vi.useRealTimers();
  }
});

test("catalog completion during initial status fetch is retained and bursts coalesce", async () => {
  const state = fixture();
  const initial = deferred<Status>();
  state.assignment
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce({ status: "completed", text: "race recovered" });
  const pending = state.run();
  expect(state.assignment).toHaveBeenCalledTimes(1);
  for (let event = 0; event < 5; event++) state.changes.emit("catalog", "mac");
  initial.resolve({ status: "running" });
  await pending;
  expect(state.assignment).toHaveBeenCalledTimes(2);
  expect(state.submit).toHaveBeenCalledTimes(1);
  expect(state.changes.listenerCount("catalog")).toBe(0);
});

test("transport failure waits for reconnect snapshot and recovers a completion missed offline", async () => {
  const state = fixture();
  const offline = deferred<Status>();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  state.assignment
    .mockRejectedValueOnce(new Error("control stream disconnected"))
    .mockReturnValueOnce(offline.promise)
    .mockResolvedValueOnce({ status: "completed", text: "finished offline" });
  const pending = state.run();
  try {
    await settle();
    expect(state.assignment).toHaveBeenCalledTimes(1);
    // Reconnect may wake a status request whose response then reflects the old state.
    state.changes.emit("catalog", "mac");
    await settle();
    expect(state.assignment).toHaveBeenCalledTimes(2);
    state.changes.emit("catalog", "mac");
    offline.resolve({ status: "running" });
    await pending;
    expect(state.assignment).toHaveBeenCalledTimes(3);
    expect(state.submit).toHaveBeenCalledTimes(1);
    expect(state.changes.listenerCount("catalog")).toBe(0);
  } finally {
    state.controller.abort();
    await pending.catch(() => {});
    log.mockRestore();
  }
});

test("a failed final status fetch requests catalog resync without another remote commit", async () => {
  const state = fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  state.assignment
    .mockResolvedValueOnce({ status: "running" })
    .mockRejectedValueOnce(new Error("single status HTTP 503"))
    .mockResolvedValueOnce({ status: "completed", text: "terminal assignment" });
  const resync = vi.fn((node: string) => {
    // A reconnected catalog sends a snapshot even when no worker commits follow.
    queueMicrotask(() => state.changes.emit("catalog", node));
  });
  state.changes.on("catalog-refresh", resync);
  const pending = state.run();
  try {
    await settle();
    state.changes.emit("catalog", "mac");
    await pending;
    expect(resync).toHaveBeenCalledExactlyOnceWith("mac");
    expect(state.assignment).toHaveBeenCalledTimes(3);
    expect(state.submit).toHaveBeenCalledTimes(1);
    expect(state.changes.listenerCount("catalog")).toBe(0);
  } finally {
    state.controller.abort();
    await pending.catch(() => {});
    state.changes.off("catalog-refresh", resync);
    log.mockRestore();
  }
});

test("abort releases idle wait and removes catalog and abort listeners", async () => {
  const state = fixture();
  const add = vi.spyOn(state.controller.signal, "addEventListener");
  const remove = vi.spyOn(state.controller.signal, "removeEventListener");
  state.assignment.mockResolvedValue({ status: "running" });
  const pending = state.run();
  const outcome = expect(pending).rejects.toThrow("cancelled await");
  await settle();
  state.controller.abort(new Error("cancelled await"));
  await outcome;
  expect(state.changes.listenerCount("catalog")).toBe(0);
  expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
  state.changes.emit("catalog", "mac");
  await settle();
  expect(state.assignment).toHaveBeenCalledTimes(1);
  expect(state.submit).not.toHaveBeenCalled();
});

test("abort during status fetch cannot deliver its subsequent completion", async () => {
  const state = fixture();
  const status = deferred<Status>();
  state.assignment.mockReturnValue(status.promise);
  const pending = state.run();
  const outcome = expect(pending).rejects.toThrow("cancelled during fetch");
  state.controller.abort(new Error("cancelled during fetch"));
  status.resolve({ status: "completed", text: "late result" });
  await outcome;
  expect(state.submit).not.toHaveBeenCalled();
  expect(state.changes.listenerCount("catalog")).toBe(0);
});

test.each(
  (["worker", "cron root"] as const).flatMap((caller) =>
    (["running", "completed"] as const).map((status) => ({ caller, status })),
  ),
)(
  "$caller may await only its own remote child when $status, before dispatch",
  async ({ caller, status }) => {
    const { faux, open, orchestration } = await orchestrationFixture();
    const { harness, main } = await open();
    const nodeRequest = vi.fn().mockResolvedValue({
      output: [
        {
          type: "text",
          text: `${status === "running" ? "Awaiting subagent" : "Subagent finished"}. Session ID: 12`,
        },
      ],
      details: { assignmentId: "34", originRequestId: "owned" },
    });
    const assignment = vi.fn().mockResolvedValue({ status: "completed", text: "child finished" });
    const assignments = new Map<
      string,
      { node: string; session: string; parentId: number; requestId: string }
    >();
    orchestration.setRemoteWorkers({
      changes: new EventEmitter(),
      assignments,
      connection: () => ({ id: "mac" }),
      nodeRequest,
      assignment,
      awaitTarget: RemoteWorkers.prototype.awaitTarget,
      waitForAssignment: RemoteWorkers.prototype.waitForAssignment,
    } as unknown as RemoteWorkers);
    const call = (args: Record<string, string>) =>
      fauxAssistantMessage([fauxToolCall("subagent", args)], { stopReason: "toolUse" });
    const prompt = "check remote child ownership";
    const lookup = () => call({ action: "await", sessionId: "remote:mac:12" });
    let parentId!: ConversationId;
    faux.setResponses(
      Array.from({ length: 12 }, () => async (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("launch worker"))
          return call({ action: "run", prompt });
        if (last.role === "user" && text.includes(prompt)) {
          parentId = (await orchestration.listRunning())[0]!.conversationId;
          for (const assignment of [
            { node: "mac", session: "12", parentId: main.id, requestId: "unrelated" },
            { node: "other-peer", session: "12", parentId, requestId: "other-peer" },
            { node: "mac", session: "13", parentId, requestId: "other-session" },
          ])
            assignments.set(JSON.stringify([assignment.node, assignment.requestId]), assignment);
          return lookup();
        }
        if (last.role === "toolResult" && text.includes("Await requires a remote child")) {
          assignments.set(JSON.stringify(["mac", "owned"]), {
            node: "mac",
            session: "12",
            parentId,
            requestId: "owned",
          });
          return lookup();
        }
        return fauxAssistantMessage([fauxText("done")]);
      }),
    );
    if (caller === "worker") {
      await (await main.submit({ type: "input", content: "launch worker" }, context)).wait(context);
    } else {
      const job = await orchestration.addJob({
        title: "Test",
        prompt,
        schedule: { kind: "at", in: "1h" },
      });
      await main.commit(async (tx) => {
        (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
      }, context);
      await orchestration.tick();
    }
    await until(async () => (await orchestration.listRunning()).length === 0);
    const parent = (await harness.conversation(parentId, context))!;
    const history = (await parent.context(context)).messages;
    expect(JSON.stringify(history)).toContain("Await requires a remote child");
    expect(nodeRequest).toHaveBeenCalledExactlyOnceWith(
      { id: "mac" },
      "node.command",
      {
        requestId: expect.stringMatching(/^tool:\d+:\d+:remote:mac:12$/),
        command: { action: "await", sessionId: "12" },
      },
      expect.anything(),
    );
    expect(assignment).toHaveBeenCalledOnce();
    expect(assignment.mock.calls[0]!.slice(0, 2)).toEqual(["mac", "34"]);
    expect(
      history.filter(
        (message) =>
          message.role === "user" && JSON.stringify(message.content).includes("child finished"),
      ),
    ).toHaveLength(1);
  },
);

test("group registration only dispatches remote lookups for an owned child with a stable per-member request", async () => {
  const response = (originRequestId: string) => ({
    output: [{ text: "Awaiting subagent. Session ID: 12" }],
    details: { assignmentId: "34", originRequestId },
  });
  const mutation = vi
    .fn()
    .mockResolvedValueOnce(response("new-parent"))
    .mockResolvedValueOnce(response("original"));
  const receiver = {
    assignments: new Map(
      [
        { node: "mac", session: "12", parentId: 2, requestId: "original" },
        { node: "mac", session: "12", parentId: 3, requestId: "new-parent" },
      ].map((assignment) => [JSON.stringify([assignment.node, assignment.requestId]), assignment]),
    ),
    connection: vi.fn().mockReturnValue({ id: "mac" }),
    nodeRequest: mutation,
  } as unknown as RemoteWorkers;
  const lookup = (id: string, caller: number) =>
    RemoteWorkers.prototype.awaitTarget.call(
      receiver,
      id,
      false,
      { taskId: 7, conversationId: caller } as WorkerCommandContext,
      context,
    );
  await expect(lookup("remote:mac:12", 4)).rejects.toThrow("Await requires a remote child");
  await expect(lookup("remote:other:12", 2)).rejects.toThrow("Await requires a remote child");
  expect(mutation).not.toHaveBeenCalled();
  await expect(lookup("remote:mac:12", 2)).rejects.toThrow("Await requires a remote child");
  await expect(lookup("remote:mac:12", 2)).resolves.toEqual({
    node: "mac",
    assignmentId: "34",
    originRequestId: "original",
    sessionId: "remote:mac:12",
    owned: true,
  });
  expect(mutation).toHaveBeenCalledWith(
    { id: "mac" },
    "node.command",
    { requestId: "tool:2:7:remote:mac:12", command: { action: "await", sessionId: "12" } },
    { signal: undefined },
  );
});

test("already aborted wait does not fetch or retain listeners", async () => {
  const state = fixture();
  state.controller.abort(new Error("already cancelled"));
  await expect(state.run()).rejects.toThrow("already cancelled");
  expect(state.assignment).not.toHaveBeenCalled();
  expect(state.changes.listenerCount("catalog")).toBe(0);
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { context } from "./runtime";
import { remoteDeliveryFileName } from "./remote-workers";
import {
  test,
  storageRoot,
  eventually,
  openInstance,
  connect,
  transcript,
} from "./remote-workers.integration-fixtures";

export function registerRemoteWorkerRecoveryTests() {
  test("a terminal first catalog recovers a command whose reply never reached the origin", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-lost-command-"));
    let origin = await openInstance(directory, "a");
    const peer = await openInstance(directory, "b");
    try {
      await connect(origin, peer);
      const grantId = origin.runtime.remotes.connection(peer.id).grantId!;
      const requestId = "origin-crashed-before-reply";
      const assignmentsPath = join(
        origin.config.battyDir,
        ".batty",
        "remote-mirrors",
        "assignments.json",
      );
      const parentId = origin.runtime.main.id;
      await origin.close();
      const index = JSON.parse(await readFile(assignmentsPath, "utf8")) as {
        assignments: unknown[];
      };
      await writeFile(
        assignmentsPath,
        JSON.stringify({
          ...index,
          assignments: [{ node: peer.id, grantId, requestId, parentId, prompt: "Lost reply test" }],
        }),
      );

      peer.faux.setResponses([fauxAssistantMessage([fauxText("Result despite lost reply")])]);
      await peer.runtime.orchestration.nodeCommand(grantId, requestId, {
        action: "run",
        workspaceId: "work",
        prompt: "Lost reply test",
      });
      await eventually(
        async () => (await peer.runtime.orchestration.listRunning()).length === 0,
        "peer completes before the origin reconnects",
      );
      expect(peer.sessionStreams).toHaveLength(0);

      // The command can fault after the worker admission transaction has committed.
      const nativeTask = peer.runtime.harness.getTask.bind(peer.runtime.harness);
      vi.spyOn(peer.runtime.harness, "getTask").mockImplementation(async (id, context) => {
        const task = await nativeTask(id, context);
        if (task?.kind !== "batty.node-command" || task.state.status !== "terminal") return task;
        return {
          ...task,
          memos: undefined,
          state: {
            ...task.state,
            outcome: {
              status: "faulted",
              error: { message: "workspace removed before command replay" },
            },
          },
        };
      });

      origin = await openInstance(directory, "a");
      origin.faux.setResponses([
        fauxAssistantMessage([fauxText("Origin acknowledges recovered result")]),
      ]);
      await eventually(
        async () => (await transcript(origin.runtime)).includes("Result despite lost reply"),
        "parent receives the result without a session in the local index",
      );
      expect(origin.runtime.remotes.list()).toMatchObject([{ status: "completed" }]);
      expect(peer.nativeCalls).toContain("node.assignment.sessions");
      expect(peer.nativeCalls).not.toContain("node.command");
      expect(peer.sessionStreams.filter((stream) => stream.delivery)).toHaveLength(1);
    } finally {
      await Promise.all([origin.close(), peer.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("rewinding with a sleeping peer delivers late notices only to the transcript, even on replay", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-rewind-"));
    let origin = await openInstance(directory, "a");
    const peer = await openInstance(directory, "b");
    const release = Promise.withResolvers<void>();
    const report = "Remote report after rewind";
    const result = "Remote final after rewind";
    const failedInput = "Delegate from the failed exchange";
    const retainedInput = "This earlier context survives rewind";
    const requests: string[] = [];
    const receive = (request: { messages: readonly unknown[] }) => {
      requests.push(JSON.stringify(request.messages));
      return fauxAssistantMessage([fauxText("Origin can answer again")]);
    };
    const arrivals = async () =>
      (await origin.runtime.messages("main")).messages
        .filter((message) => message.role === "assistant")
        .filter(
          (message) =>
            message.directDelivery?.kind === "system" &&
            message.blocks.some(
              (block) =>
                block.type === "text" &&
                (block.text.includes(report) || block.text.includes(result)),
            ),
        );
    const submit = async (content: string) =>
      (await origin.runtime.main.submit({ type: "input", content }, context)).wait(context);
    try {
      await connect(origin, peer);
      origin.faux.setResponses([
        fauxAssistantMessage([fauxText("Earlier answer")]),
        fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "run",
              nodeId: peer.id,
              workspaceId: "work",
              prompt: "Continue even if the origin rewinds",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([], { stopReason: "error", errorMessage: "Simulated origin failure" }),
        ...Array.from({ length: 10 }, () => receive),
      ]);
      peer.faux.setResponses([
        async () => {
          await release.promise;
          return fauxAssistantMessage(
            [fauxToolCall("subagent", { action: "report", prompt: report })],
            { stopReason: "toolUse" },
          );
        },
        fauxAssistantMessage([fauxText(result)]),
      ]);

      expect((await submit(retainedInput)).status).toBe("done");
      await submit(failedInput);
      const failed = await origin.runtime.state();
      expect(failed.runFailure).toContain("Simulated origin failure");
      const reply = failed.messages.find(
        (message) => message.role === "assistant" && message.stopReason === "stop",
      )!;
      await eventually(
        async () => peer.sessionStreams.some((stream) => stream.delivery && !stream.closed),
        "peer delivery stream before sleep",
      );
      const session = origin.runtime.remotes.list()[0]!.sessionId.split(":").at(-1)!;
      const checkpointPath = join(
        origin.config.battyDir,
        ".batty",
        "remote-deliveries",
        remoteDeliveryFileName(peer.id, session),
      );
      const checkpoint = async () =>
        JSON.parse(await readFile(checkpointPath, "utf8")) as { after: string };
      peer.setNodeOnline(false);
      await eventually(
        async () => origin.runtime.remotes.reverse.status(peer.id).state !== "connected",
        "sleeping peer disconnected",
      );
      await origin.runtime.memory.rewind(
        { after: Number(reply.id), through: Number(failed.historyCursor) },
        context,
      );
      expect((await origin.runtime.state()).runFailure).toBeNull();
      expect(await arrivals()).toEqual([]);
      expect(await transcript(origin.runtime)).toContain(failedInput);

      release.resolve();
      await eventually(
        async () => (await peer.runtime.orchestration.listRunning()).length === 0,
        "worker finishes without the origin",
      );
      expect(await arrivals()).toEqual([]);
      peer.setNodeOnline(true);
      await eventually(async () => (await arrivals()).length === 2, "direct report and final");
      const delivered = await arrivals();
      expect(delivered.map((message) => message.blocks)).toEqual([
        [expect.objectContaining({ type: "text", text: expect.stringContaining(report) })],
        [expect.objectContaining({ type: "text", text: expect.stringContaining(result) })],
      ]);
      const entries = (await origin.runtime.main.entries({}, 100, undefined, context)).items;
      const directEntries = entries.filter((entry) => entry.kind === "batty.rewound-delivery");
      expect(directEntries).toHaveLength(2);
      expect(directEntries.every((entry) => !entry.model?.length)).toBe(true);
      expect((await origin.runtime.state()).pendingMessageCount).toBe(0);
      expect(requests).toEqual([]);

      await eventually(async () => {
        const terminal = origin.runtime.remotes.list()[0]?.terminalCursor;
        return terminal !== undefined && Number((await checkpoint()).after) >= Number(terminal);
      }, "terminal delivery cursor committed");
      await origin.close();
      const saved = await checkpoint();
      expect(Number(saved.after)).toBeGreaterThan(0);
      await writeFile(checkpointPath, JSON.stringify({ ...saved, after: "0" }));
      const seenStreams = peer.sessionStreams.length;
      origin = await openInstance(directory, "a");
      origin.faux.setResponses(Array.from({ length: 10 }, () => receive));
      await eventually(
        async () =>
          peer.sessionStreams
            .slice(seenStreams)
            .some((stream) => stream.delivery && stream.after === "0") &&
          Number((await checkpoint()).after) >= Number(saved.after),
        "durable replay of worker deliveries after reopening",
      );
      expect(await arrivals()).toEqual(delivered);
      expect(requests).toEqual([]);
      expect((await submit("Ask an unrelated question after rewind")).status).toBe("done");
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain(retainedInput);
      expect(requests[0]).not.toContain(failedInput);
      expect(requests[0]).not.toContain(report);
      expect(requests[0]).not.toContain(result);
      expect(await arrivals()).toEqual(delivered);
    } finally {
      release.resolve();
      await Promise.all([origin.close(), peer.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("a restarted origin replays remote deliveries in order without duplicate parent notices", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-delivery-restart-"));
    let origin = await openInstance(directory, "a");
    const peer = await openInstance(directory, "b");
    try {
      await connect(origin, peer);
      origin.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "run",
              nodeId: peer.id,
              workspaceId: "work",
              prompt: "Deliver around restart",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 10 }, () =>
          fauxAssistantMessage([fauxText("Origin acknowledges")]),
        ),
      ]);
      peer.faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall("subagent", { action: "report", prompt: "Before restart report" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command:
                "for i in $(seq 1 400); do test -f release && exit 0; sleep 0.05; done; exit 1",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("subagent", { action: "report", prompt: "While offline report" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("While offline final")]),
      ]);
      await (
        await origin.runtime.main.submit(
          { type: "input", content: "Start restart fixture" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => (await transcript(origin.runtime)).includes("Before restart report"),
        "report first delivered",
      );
      const session = origin.runtime.remotes.list()[0]!.sessionId;
      const nativeId = session.split(":")[2]!;
      const checkpointPath = join(
        origin.config.battyDir,
        ".batty",
        "remote-deliveries",
        remoteDeliveryFileName(peer.id, nativeId),
      );
      await origin.close();

      // Force the durable state at a crash between parent submit and the checkpoint write.
      const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as { after: string };
      expect(Number(checkpoint.after)).toBeGreaterThan(0);
      await writeFile(checkpointPath, JSON.stringify({ ...checkpoint, after: "0" }));
      await writeFile(join(peer.work, "release"), "release");
      await eventually(
        async () => (await peer.runtime.orchestration.listRunning()).length === 0,
        "peer finishes with origin down",
      );

      origin = await openInstance(directory, "a");
      origin.faux.setResponses(
        Array.from({ length: 10 }, () =>
          fauxAssistantMessage([fauxText("Restarted origin acknowledges")]),
        ),
      );
      await eventually(
        async () => (await transcript(origin.runtime)).includes("While offline final"),
        "terminal notice after origin restarts",
      );
      const parent = (await origin.runtime.messages("main")).messages
        .filter((message) => message.role === "custom")
        .map((message) => message.text)
        .join("\n");
      expect(
        parent.match(/Before restart report|While offline report|While offline final/g),
      ).toEqual(["Before restart report", "While offline report", "While offline final"]);
      expect(JSON.stringify(await origin.runtime.remotes.messages(session))).toContain(
        "While offline final",
      );
    } finally {
      await writeFile(join(peer.work, "release"), "release");
      await Promise.all([origin.close(), peer.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
}

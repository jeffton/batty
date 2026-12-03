import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { context } from "./runtime";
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
        `${peer.id}-${nativeId}.json`,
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

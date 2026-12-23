import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { context } from "./runtime";
import { RpcError } from "../shared/rpc";
import {
  test,
  storageRoot,
  eventually,
  openInstance,
  connect,
  transcript,
} from "./remote-workers.integration-fixtures";

export function registerRemoteChildGuardTests() {
  test("lost remote launch reply stays held while peer is offline and pending, then rejects premature parent answer", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-lost-reply-guard-"));
    const local = await openInstance(directory, "a");
    const remote = await openInstance(directory, "b");
    const release = Promise.withResolvers<void>();
    try {
      await connect(local, remote);
      remote.faux.setResponses([
        async () => {
          await release.promise;
          return fauxAssistantMessage([fauxText("Lost reply remote child result")]);
        },
      ]);
      const originalRequest = local.runtime.remotes.requestNode;
      let droppedOnce = false;
      let peerProbeOffline = false;
      let pendingOnce = false;
      let offlineProbes = 0;
      let pendingProbes = 0;
      let catalogRefreshes = 0;
      local.runtime.remotes.changes.on("catalog-refresh", (node: string) => {
        if (node === remote.id) catalogRefreshes++;
      });
      vi.spyOn(local.runtime.remotes, "requestNode").mockImplementation(
        async (connection, operation, input, options) => {
          if (operation === "node.assignment.sessions" && peerProbeOffline) {
            offlineProbes++;
            throw new RpcError("OFFLINE", "Simulated transient receipt timeout on idle peer");
          }
          const dropThis =
            !droppedOnce &&
            operation === "node.command" &&
            (input as { command?: { action?: string } }).command?.action === "run";
          if (dropThis) {
            droppedOnce = true;
            peerProbeOffline = true;
            pendingOnce = true;
          }
          const reply = await originalRequest(connection, operation, input, options);
          if (operation === "node.assignment.sessions" && pendingOnce) {
            pendingOnce = false;
            pendingProbes++;
            const pendingMap = Object.fromEntries(
              Object.keys(reply.value as Record<string, unknown>).map((k) => [k, "pending"]),
            );
            return { ...reply, value: pendingMap as never };
          }
          if (dropThis) throw new RpcError("OFFLINE", "Simulated lost launch reply");
          return reply;
        },
      );
      let bridgeId = "";
      let recoveredRemoteId = "";
      local.faux.setResponses(
        Array.from({ length: 24 }, () => (request) => {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const content = JSON.stringify(last);
          if (last.role === "user" && content.includes("Start lost reply guard"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  workspaceId: "work",
                  prompt: "local bridge lost reply",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "user" && content.includes("local bridge lost reply"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  nodeId: remote.id,
                  workspaceId: "work",
                  prompt: "remote work with lost reply",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "toolResult" && content.includes("Simulated lost launch reply"))
            return fauxAssistantMessage([fauxText("Giving up after lost reply")]);
          if (last.role === "user" && content.includes("Use subagent await")) {
            recoveredRemoteId = /(remote:[\w-]+:\d+)/.exec(content)![1]!;
            return fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "await", sessionId: recoveredRemoteId })],
              { stopReason: "toolUse" },
            );
          }
          if (last.role === "user" && content.includes("Lost reply remote child result"))
            return fauxAssistantMessage([fauxText("Bridge recovered remote child result")]);
          if (last.role === "toolResult" && content.includes("Started. Session ID:")) {
            bridgeId = /Started\. Session ID: (\d+)/.exec(content)![1]!;
            return fauxAssistantMessage([fauxText("Main launched bridge")]);
          }
          return fauxAssistantMessage([fauxText("Main ack")]);
        }),
      );
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Start lost reply guard" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => Boolean(bridgeId) && offlineProbes >= 2 && catalogRefreshes >= 1,
        "yield hook enters durable reconcile wait and requests catalog-refresh on transient RPC error",
      );
      // While receipt lookup fails, the premature answer must NOT be published to main.
      expect(await transcript(local.runtime)).not.toContain("Giving up after lost reply");
      expect(
        (await local.runtime.orchestration.listRunning()).some((w) => w.sessionId === bridgeId),
      ).toBe(true);
      // Allow receipt lookup to succeed WITHOUT manually emitting a catalog event:
      // catalog-refresh must wake reconciliation on an otherwise healthy idle peer.
      peerProbeOffline = false;
      await eventually(
        async () => Boolean(recoveredRemoteId) && pendingProbes === 1,
        "guard recovers via catalog-refresh without manual catalog emission, waits through pending admission, and prompts await",
      );
      expect(droppedOnce).toBe(true);
      expect(remote.nativeCalls).toContain("node.assignment.sessions");
      expect(await transcript(local.runtime)).not.toContain("Giving up after lost reply");
      release.resolve();
      await eventually(
        async () =>
          (await transcript(local.runtime)).includes("Bridge recovered remote child result"),
        "local bridge delivers recovered remote result",
      );
      await eventually(
        async () => (await local.runtime.orchestration.listRunning()).length === 0,
        "local bridge finishes",
      );
      expect(await transcript(local.runtime)).not.toContain("Giving up after lost reply");
    } finally {
      release.resolve();
      await Promise.all([local.close(), remote.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("reversed concurrent remote queue replies keep the newest assignment pinned for the guard", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-queue-order-"));
    const local = await openInstance(directory, "a");
    const remote = await openInstance(directory, "b");
    const runGate = Promise.withResolvers<void>();
    const q1Gate = Promise.withResolvers<void>();
    const q2Gate = Promise.withResolvers<void>();
    const q1Admitted = Promise.withResolvers<void>();
    const q2ReplyReturned = Promise.withResolvers<void>();
    try {
      await connect(local, remote);
      remote.faux.setResponses([
        async () => {
          await runGate.promise;
          return fauxAssistantMessage([fauxText("remote part 0 done")]);
        },
        async () => {
          await q1Gate.promise;
          return fauxAssistantMessage([fauxText("remote part 1 done")]);
        },
        async () => {
          await q2Gate.promise;
          return fauxAssistantMessage([fauxText("remote part 2 done")]);
        },
      ]);
      const originalRequest = local.runtime.remotes.requestNode;
      let q1AssignmentId = "";
      let q2AssignmentId = "";
      vi.spyOn(local.runtime.remotes, "requestNode").mockImplementation(
        async (connection, operation, input, options) => {
          if (operation === "node.command") {
            const cmd = (input as { command?: { action?: string; prompt?: string } }).command;
            if (cmd?.action === "queue" && cmd.prompt === "remote queue 2") {
              await q1Admitted.promise;
              const reply = await originalRequest(connection, operation, input as never, options);
              q2AssignmentId =
                (reply.value as { details?: { assignmentId?: string } }).details?.assignmentId ??
                "";
              queueMicrotask(() => q2ReplyReturned.resolve());
              return reply;
            }
            if (cmd?.action === "queue" && cmd.prompt === "remote queue 1") {
              const reply = await originalRequest(connection, operation, input as never, options);
              q1AssignmentId =
                (reply.value as { details?: { assignmentId?: string } }).details?.assignmentId ??
                "";
              q1Admitted.resolve();
              await q2ReplyReturned.promise;
              await new Promise((resolve) => setTimeout(resolve, 25));
              return reply;
            }
          }
          return originalRequest(connection, operation, input, options);
        },
      );
      let bridgeId = "";
      let remoteId = "";
      local.faux.setResponses(
        Array.from({ length: 30 }, () => (request) => {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const content = JSON.stringify(last);
          if (last.role === "user" && content.includes("Start queue order guard"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  workspaceId: "work",
                  prompt: "local queue order bridge",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "user" && content.includes("local queue order bridge"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  nodeId: remote.id,
                  workspaceId: "work",
                  prompt: "remote queue 0",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "toolResult" && content.includes("Started. Session ID:")) {
            const rid = /Started\. Session ID: (remote:[\w-]+:\d+)/.exec(content)?.[1];
            if (rid && !remoteId) {
              remoteId = rid;
              return fauxAssistantMessage(
                [
                  fauxToolCall("subagent", {
                    action: "queue",
                    sessionId: remoteId,
                    prompt: "remote queue 1",
                  }),
                  fauxToolCall("subagent", {
                    action: "queue",
                    sessionId: remoteId,
                    prompt: "remote queue 2",
                  }),
                ],
                { stopReason: "toolUse" },
              );
            }
            if (rid) return fauxAssistantMessage([fauxText("Premature after concurrent queues")]);
            bridgeId = /Started\. Session ID: (\d+)/.exec(content)![1]!;
            return fauxAssistantMessage([fauxText("Main started queue bridge")]);
          }
          if (last.role === "user" && content.includes("Use subagent await")) {
            return fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "await", sessionId: remoteId })],
              { stopReason: "toolUse" },
            );
          }
          if (
            last.role === "user" &&
            content.includes("remote part 1 done") &&
            !JSON.stringify(request.messages).includes("remote part 2 done")
          )
            return fauxAssistantMessage([fauxText("Premature after q1 before q2")]);
          if (last.role === "user" && content.includes("remote part 2 done"))
            return fauxAssistantMessage([fauxText("Final after remote q2")]);
          return fauxAssistantMessage([fauxText("Main ack")]);
        }),
      );
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Start queue order guard" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => Boolean(bridgeId && remoteId && q1AssignmentId && q2AssignmentId),
        "both concurrent remote queues admitted",
      );
      expect(Number(q2AssignmentId)).toBeGreaterThan(Number(q1AssignmentId));
      await eventually(async () => {
        const meta = await local.runtime.orchestration.metadata(
          (await local.runtime.conversation(bridgeId)).id,
        );
        const child = meta?.completion?.children?.[remoteId];
        return typeof child === "object" && child.assignmentId === q2AssignmentId;
      }, "newest remote queue assignment stays pinned despite reversed reply order");

      runGate.resolve();
      q1Gate.resolve();
      await eventually(async () => {
        const conv = await local.runtime.conversation(bridgeId);
        return JSON.stringify((await conv.context(context)).messages).includes(
          "remote part 1 done",
        );
      }, "q1 result reaches parent while q2 still runs");
      expect(await transcript(local.runtime)).not.toContain("Premature");
      expect(await transcript(local.runtime)).not.toContain("Final after remote q2");
      expect(
        (await local.runtime.orchestration.listRunning()).some((w) => w.sessionId === bridgeId),
      ).toBe(true);

      q2Gate.resolve();
      await eventually(
        async () => (await transcript(local.runtime)).includes("Final after remote q2"),
        "bridge completes only after q2",
      );
      await eventually(
        async () => (await local.runtime.orchestration.listRunning()).length === 0,
        "queue bridge finishes",
      );
      expect(await transcript(local.runtime)).not.toContain("Premature");
    } finally {
      q1Admitted.resolve();
      q2ReplyReturned.resolve();
      runGate.resolve();
      q1Gate.resolve();
      q2Gate.resolve();
      await Promise.all([local.close(), remote.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("delayed remote stop reply does not erase a newer concurrent queued assignment", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-stop-queue-race-"));
    const local = await openInstance(directory, "a");
    const remote = await openInstance(directory, "b");
    const runGate = Promise.withResolvers<void>();
    const queueGate = Promise.withResolvers<void>();
    const stopCompletedOnPeer = Promise.withResolvers<void>();
    const queueReplyReturned = Promise.withResolvers<void>();
    try {
      await connect(local, remote);
      remote.faux.setResponses([
        async () => {
          await runGate.promise;
          return fauxAssistantMessage([fauxText("initial remote run")]);
        },
        async () => {
          await queueGate.promise;
          return fauxAssistantMessage([fauxText("surviving queued result")]);
        },
      ]);
      const originalRequest = local.runtime.remotes.requestNode;
      let queuedAssignmentId = "";
      vi.spyOn(local.runtime.remotes, "requestNode").mockImplementation(
        async (connection, operation, input, options) => {
          if (operation === "node.command") {
            const cmd = (input as { command?: { action?: string; prompt?: string } }).command;
            if (cmd?.action === "stop") {
              const reply = await originalRequest(connection, operation, input as never, options);
              stopCompletedOnPeer.resolve();
              // Hold the stop reply until after the newer resume/queue has been admitted and replied.
              await queueReplyReturned.promise;
              await new Promise((resolve) => setTimeout(resolve, 25));
              return reply;
            }
            if (cmd?.action === "resume" && cmd.prompt === "surviving remote work") {
              await stopCompletedOnPeer.promise;
              const reply = await originalRequest(connection, operation, input as never, options);
              queuedAssignmentId =
                (reply.value as { details?: { assignmentId?: string } }).details?.assignmentId ??
                "";
              queueMicrotask(() => queueReplyReturned.resolve());
              return reply;
            }
          }
          return originalRequest(connection, operation, input, options);
        },
      );
      let bridgeId = "";
      let remoteId = "";
      let guardedAfterStopRace = false;
      local.faux.setResponses(
        Array.from({ length: 30 }, () => (request) => {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const content = JSON.stringify(last);
          if (last.role === "user" && content.includes("Start stop queue race"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  workspaceId: "work",
                  prompt: "local stop-race bridge",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "user" && content.includes("local stop-race bridge"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  nodeId: remote.id,
                  workspaceId: "work",
                  prompt: "initial remote work",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "toolResult" && content.includes("Started. Session ID:")) {
            const rid = /Started\. Session ID: (remote:[\w-]+:\d+)/.exec(content)?.[1];
            if (rid && !remoteId) {
              remoteId = rid;
              return fauxAssistantMessage(
                [
                  fauxToolCall("subagent", { action: "stop", sessionId: remoteId }),
                  fauxToolCall("subagent", {
                    action: "resume",
                    sessionId: remoteId,
                    prompt: "surviving remote work",
                  }),
                ],
                { stopReason: "toolUse" },
              );
            }
            if (rid) return fauxAssistantMessage([fauxText("Premature after stop+resume race")]);
            bridgeId = /Started\. Session ID: (\d+)/.exec(content)![1]!;
            return fauxAssistantMessage([fauxText("Main launched stop-race bridge")]);
          }
          if (last.role === "toolResult" && content.includes("Stopped. Session ID:"))
            return fauxAssistantMessage([fauxText("Premature after delayed stop reply")]);
          if (last.role === "user" && content.includes("Use subagent await")) {
            guardedAfterStopRace = true;
            return fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "await", sessionId: remoteId })],
              { stopReason: "toolUse" },
            );
          }
          if (last.role === "user" && content.includes("surviving queued result"))
            return fauxAssistantMessage([fauxText("Final with surviving queued result")]);
          return fauxAssistantMessage([fauxText("Main ack")]);
        }),
      );
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Start stop queue race" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => Boolean(bridgeId && remoteId && queuedAssignmentId && guardedAfterStopRace),
        "delayed stop reply preserves newer assignment and triggers await guard",
      );
      const meta = await local.runtime.orchestration.metadata(
        (await local.runtime.conversation(bridgeId)).id,
      );
      const tracked = meta?.completion?.children?.[remoteId];
      expect(typeof tracked === "object" && tracked.assignmentId).toBe(queuedAssignmentId);
      expect(await transcript(local.runtime)).not.toContain("Premature");

      queueGate.resolve();
      await eventually(
        async () =>
          (await transcript(local.runtime)).includes("Final with surviving queued result"),
        "bridge finishes only after surviving remote work completes",
      );
      await eventually(
        async () => (await local.runtime.orchestration.listRunning()).length === 0,
        "stop-race bridge finishes",
      );
      expect(await transcript(local.runtime)).not.toContain("Premature");
    } finally {
      stopCompletedOnPeer.resolve();
      queueReplyReturned.resolve();
      runGate.resolve();
      queueGate.resolve();
      await Promise.all([local.close(), remote.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("offline remote launch fails before persistence and revoked peer releases reconcile yield", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-offline-and-revoked-"));
    const local = await openInstance(directory, "a");
    const remote = await openInstance(directory, "b");
    try {
      await connect(local, remote);
      // Part 1: disconnect before launch — must fail before creating a pending assignment.
      const originalChannel = local.runtime.remotes.reverse.channel.bind(
        local.runtime.remotes.reverse,
      );
      let forceChannelOffline = true;
      const channelSpy = vi
        .spyOn(local.runtime.remotes.reverse, "channel")
        .mockImplementation((connection) => {
          if (forceChannelOffline) throw new RpcError("OFFLINE", "Peer offline before launch");
          return originalChannel(connection);
        });
      local.faux.setResponses(
        Array.from({ length: 12 }, () => (request) => {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const content = JSON.stringify(last);
          if (last.role === "user" && content.includes("Run offline launch check"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  workspaceId: "work",
                  prompt: "offline launch worker",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "user" && content.includes("offline launch worker"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  nodeId: remote.id,
                  workspaceId: "work",
                  prompt: "never sent remote work",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "toolResult" && content.includes("Peer offline before launch"))
            return fauxAssistantMessage([fauxText("Handled offline launch immediately")]);
          if (last.role === "toolResult" && content.includes("Started. Session ID:"))
            return fauxAssistantMessage([fauxText("Main launched offline check")]);
          return fauxAssistantMessage([fauxText("Main ack")]);
        }),
      );
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Run offline launch check" },
          context,
        )
      ).wait(context);
      await eventually(
        async () =>
          (await transcript(local.runtime)).includes("Handled offline launch immediately"),
        "offline launch finishes without parking in reconcile yield",
      );
      await eventually(
        async () => (await local.runtime.orchestration.listRunning()).length === 0,
        "offline worker finishes",
      );
      expect(remote.nativeCalls).not.toContain("node.command");
      channelSpy.mockRestore();

      // Part 2: connected launch loses reply, reconcile enters offline wait, then peer revokes access.
      forceChannelOffline = false;
      const originalRequest = local.runtime.remotes.requestNode;
      let probeState: "normal" | "offline" | "forbidden" = "normal";
      let offlineProbes = 0;
      let forbiddenProbes = 0;
      let droppedLaunch = false;
      const requestSpy = vi
        .spyOn(local.runtime.remotes, "requestNode")
        .mockImplementation(async (connection, operation, input, options) => {
          if (operation === "node.assignment.sessions") {
            if (probeState === "offline") {
              offlineProbes++;
              throw new RpcError("OFFLINE", "Peer temporarily offline");
            }
            if (probeState === "forbidden") {
              forbiddenProbes++;
              throw new RpcError("FORBIDDEN", "Peer access revoked");
            }
          }
          const dropThis =
            !droppedLaunch &&
            operation === "node.command" &&
            (input as { command?: { action?: string } }).command?.action === "run";
          if (dropThis) {
            droppedLaunch = true;
            probeState = "offline";
          }
          const reply = await originalRequest(connection, operation, input, options);
          if (dropThis) throw new RpcError("OFFLINE", "Lost reply after peer dispatch");
          return reply;
        });
      remote.faux.setResponses([fauxAssistantMessage([fauxText("remote work done")])]);
      local.faux.setResponses(
        Array.from({ length: 12 }, () => (request) => {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const content = JSON.stringify(last);
          if (last.role === "user" && content.includes("Run revoked reconcile check"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  workspaceId: "work",
                  prompt: "revoked reconcile worker",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "user" && content.includes("revoked reconcile worker"))
            return fauxAssistantMessage(
              [
                fauxToolCall("subagent", {
                  action: "run",
                  nodeId: remote.id,
                  workspaceId: "work",
                  prompt: "remote work before revoke",
                }),
              ],
              { stopReason: "toolUse" },
            );
          if (last.role === "toolResult" && content.includes("Lost reply after peer dispatch"))
            return fauxAssistantMessage([fauxText("Released after peer revocation")]);
          if (last.role === "toolResult" && content.includes("Started. Session ID:"))
            return fauxAssistantMessage([fauxText("Main launched revoked check")]);
          return fauxAssistantMessage([fauxText("Main ack")]);
        }),
      );
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Run revoked reconcile check" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => offlineProbes >= 1,
        "reconcile yield task waits while peer is offline",
      );
      expect(await transcript(local.runtime)).not.toContain("Released after peer revocation");

      probeState = "forbidden";
      local.runtime.remotes.changes.emit("catalog", remote.id);
      await eventually(
        async () =>
          forbiddenProbes >= 1 &&
          (await transcript(local.runtime)).includes("Released after peer revocation"),
        "revoked peer releases reconcile yield without hanging",
      );
      await eventually(
        async () => (await local.runtime.orchestration.listRunning()).length === 0,
        "revoked worker finishes",
      );
      requestSpy.mockRestore();
    } finally {
      await Promise.all([local.close(), remote.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
}

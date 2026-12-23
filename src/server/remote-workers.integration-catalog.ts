import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, test as serialTest, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { context } from "./runtime";
import { OrchestrationDoc, WorkerDoc } from "./orchestration-state";
import { ArchivedWorker } from "./orchestration-history";
import { createSessionOperations } from "./session-api";
import { remoteDeliveryFileName } from "./remote-workers";
import type { TranscriptImages } from "./transcript-images";
import type { OwnerSessionEvent } from "../shared/owner-api";
import {
  test,
  storageRoot,
  eventually,
  openInstance,
  connect,
  transcript,
} from "./remote-workers.integration-fixtures";

export function registerRemoteWorkerCatalogTests() {
  test("catalog needs a live conversation and a registration, not a loaded parent", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-membership-"));
    const peer = await openInstance(directory, "peer");
    try {
      const { main, orchestration } = peer.runtime;
      const { child, unrelated, missing } = await main.commit(async (tx) => {
        const unrelated = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const missing = (child.id + 100_000) as typeof child.id;
        const archived = {
          id: child.id,
          parentId: missing,
          workspaceId: "work",
          prompt: "archived",
          reported: [],
        };
        await tx.doc(ArchivedWorker, String(child.id), archived);
        (await tx.doc(OrchestrationDoc)).workers[String(missing)] = { ...archived, id: missing };
        Object.assign(await tx.doc(WorkerDoc, unrelated.id), {
          isSubagent: true,
          parentId: main.id,
        });
        return { child: child.id, unrelated: unrelated.id, missing };
      }, context);
      const result = await orchestration.queryWorkers(
        { action: "list", status: "all" },
        {
          ids: [child, unrelated, missing, main.id].map(String),
          latestEntryId: (id) => peer.runtime.latestEntryId(id),
        },
      );
      expect(
        JSON.parse(result.output[0]!.text).workers.map(
          (worker: { sessionId: string }) => worker.sessionId,
        ),
      ).toEqual([String(child)]);
      const origin = await openInstance(directory, "origin");
      try {
        await connect(origin, peer);
        const remotes = origin.runtime.remotes;
        await expect(
          remotes.requestNode(remotes.connection(peer.id), "node.session.get", {
            sessionId: String(unrelated),
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await origin.close();
      }
      for (const id of [unrelated, missing, main.id]) {
        await expect(
          orchestration.queryWorkers({ action: "inspect", sessionId: String(id) }),
        ).rejects.toThrow("not found");
      }
    } finally {
      await peer.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("catalog skips historical worker streams and retires active streams until the worker resumes", async ({
    expect,
  }) => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-stream-lifecycle-"));
    let a: Awaited<ReturnType<typeof openInstance>> | undefined;
    let b: Awaited<ReturnType<typeof openInstance>> | undefined;
    try {
      a = await openInstance(directory, "a");
      b = await openInstance(directory, "b");
      const local = a;
      const remote = b;
      const latestEntryId = remote.runtime.latestEntryId.bind(remote.runtime);
      const cursor = vi.spyOn(remote.runtime, "latestEntryId");
      remote.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "run",
              workspaceId: "work",
              prompt: "Historical local worker",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 10 }, () =>
          fauxAssistantMessage([fauxText("Historical worker completed")]),
        ),
      ]);
      await (
        await remote.runtime.main.submit(
          { type: "input", content: "Create a native historical worker" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => (await remote.runtime.orchestration.listRunning()).length === 0,
        "native historical worker finishing",
      );
      const discovered = await remote.runtime.orchestration.nodeCommand(
        "fixture",
        "historical-list",
        { action: "list", status: "all" },
      );
      const historical = JSON.parse((discovered.output as Array<{ text: string }>)[0]!.text)
        .workers as Array<{ sessionId: string; status: string }>;
      expect(historical).toHaveLength(1);
      expect(historical[0]!.status).toBe("completed");
      const historicalId = historical[0]!.sessionId;

      const historicalWorker = await remote.runtime.conversation(historicalId);
      const expectedCursor = await latestEntryId(historicalWorker.id);
      const reads = vi.spyOn(remote.runtime.storage, "scanEntries");
      await connect(local, remote);
      await eventually(
        async () =>
          local.runtime.remotes
            .list()
            .some(
              (worker) =>
                worker.sessionId === `remote:${remote.id}:${historicalId}` &&
                worker.status === "completed" &&
                worker.terminalCursor === String(expectedCursor),
            ),
        "completed historical worker and exact cursor",
      );
      expect(remote.sessionStreams).toHaveLength(0);
      expect(cursor).toHaveBeenCalledWith(Number(historicalId));
      expect(
        reads.mock.calls.some(([query]) => String(query.conversationId) === historicalId),
      ).toBe(false);
      reads.mockRestore();
      cursor.mockRestore();

      const origin = local.runtime.remotes;
      const connection = origin.connection(remote.id);
      const catalogs = vi.fn();
      origin.changes.on("catalog", catalogs);
      try {
        for (const action of ["list", "inspect", "await"] as const) {
          const result = await origin.requestNode(connection, "node.command", {
            requestId: `read-${action}`,
            command: { action, sessionId: historicalId },
          });
          expect(result.value.isError).not.toBe(true);
        }
        const target = await origin.awaitTarget(
          `remote:${remote.id}:${historicalId}`,
          true,
          { conversationId: local.runtime.main.id, taskId: 1 } as Parameters<
            typeof origin.awaitTarget
          >[2],
          context,
        );
        expect(target.settled).toMatchObject({
          status: "completed",
          text: "Historical worker completed",
        });
        const bareId = target.assignmentId.split(".")[0]!;
        await expect(
          origin.requestNode(connection, "node.assignment", { assignmentId: bareId }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await origin.requestNode(connection, "node.identity", {});
        expect(catalogs).not.toHaveBeenCalled();
      } finally {
        origin.changes.off("catalog", catalogs);
      }
      const streamsFor = (id: string) =>
        remote.sessionStreams.filter((stream) => stream.url === `node.session.watch:${id}`);
      const owner = createSessionOperations(local.runtime, {
        transcriptImages: {
          state: async (value) => value,
          messages: async (value) => value,
        } as TranscriptImages,
      });
      const viewed = { sessionId: `remote:${remote.id}:${historicalId}` };
      const viewAbort = new AbortController();
      const request = { signal: viewAbort.signal };
      const reply = await owner.get("session.watch")!(viewed, request);
      const reader = reply.events!.getReader();
      try {
        const reset = (await reader.read()).value as OwnerSessionEvent;
        expect(reset).toMatchObject({
          type: "reset",
          state: { sessionId: viewed.sessionId, remote: { connectionState: "online" } },
        });
        expect(JSON.stringify(reset)).toContain("Historical worker completed");
        expect(
          JSON.stringify(
            (await owner.get("session.messages")!({ ...viewed, limit: 1 }, request)).value,
          ),
        ).toContain("Historical worker completed");
        await expect(
          owner.get("session.get")!(
            {
              sessionId: `remote:${remote.id}:${remote.runtime.main.id}`,
            },
            request,
          ),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        viewAbort.abort();
        await reader.cancel();
      }
      await eventually(
        async () => streamsFor(historicalId)[0]?.closed === true,
        "browser's peer stream closed",
      );
      expect(streamsFor(historicalId)).toHaveLength(1);
      expect(streamsFor(historicalId)[0]!.delivery).toBeUndefined();
      remote.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command:
                "printf ready > entered; for i in $(seq 1 400); do test -f release && exit 0; sleep 0.05; done; exit 1",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Active stream first terminal result")]),
      ]);
      local.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "run",
              nodeId: remote.id,
              workspaceId: "work",
              prompt: "Active streaming worker",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 10 }, () =>
          fauxAssistantMessage([fauxText("Observed remote lifecycle")]),
        ),
      ]);
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Start active remote worker" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => remote.sessionStreams.some((stream) => !stream.closed),
        "active worker event stream opening",
      );
      const active = local.runtime.remotes
        .list()
        .find((worker) => worker.sessionId !== `remote:${remote.id}:${historicalId}`)!;
      expect(active).toBeDefined();
      const sessionId = active.sessionId.split(":")[2]!;
      expect(streamsFor(sessionId)).toHaveLength(1);
      expect(streamsFor(sessionId)[0]!.closed).toBe(false);
      await writeFile(join(remote.work, "release"), "release");
      // The peer serves native history independently of the delivery subscription.
      await expect
        .poll(async () => JSON.stringify(await local.runtime.remotes.messages(active.sessionId)), {
          timeout: 15_000,
        })
        .toContain("Active stream first terminal result");
      await eventually(
        async () => streamsFor(sessionId)[0]!.closed,
        "terminal session stream retiring",
      );
      expect((await local.runtime.state(active.sessionId)).isStreaming).toBe(false);
      expect(
        local.runtime.remotes.list().find((worker) => worker.sessionId === active.sessionId)
          ?.status,
      ).toBe("completed");

      remote.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command:
                "printf ready > entered-resume; for i in $(seq 1 400); do test -f release-resume && exit 0; sleep 0.05; done; exit 1",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Resumed stream second terminal result")]),
      ]);
      local.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "resume",
              sessionId: active.sessionId,
              prompt: "Resume remote streaming worker",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 10 }, () =>
          fauxAssistantMessage([fauxText("Observed resumed remote lifecycle")]),
        ),
      ]);
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Resume the completed remote worker" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => streamsFor(sessionId).length === 2,
        "resumed worker event stream reopening",
      );
      const resumedStream = streamsFor(sessionId)[1]!;
      expect(resumedStream.closed).toBe(false);
      expect(Number(resumedStream.after)).toBeGreaterThan(0);
      await eventually(
        async () => (await local.runtime.state(active.sessionId)).isStreaming,
        "resumed worker active projection",
      );
      await writeFile(join(remote.work, "release-resume"), "release");
      await eventually(
        async () =>
          JSON.stringify(await local.runtime.remotes.messages(active.sessionId)).includes(
            "Resumed stream second terminal result",
          ),
        "resumed terminal history mirrored",
      );
      await eventually(async () => resumedStream.closed, "resumed terminal stream retiring");
      expect(streamsFor(sessionId)).toHaveLength(2);
      expect(streamsFor(historicalId)).toHaveLength(1);
      expect(JSON.stringify(await local.runtime.remotes.messages(active.sessionId))).toContain(
        "Active stream first terminal result",
      );
    } finally {
      if (b) {
        await writeFile(join(b.work, "release"), "release");
        await writeFile(join(b.work, "release-resume"), "release");
      }
      await Promise.all([a?.close(), b?.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("terminal metadata cannot retire a delivery stream before its committed result cursor", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-remote-terminal-cursor-"));
    let a: Awaited<ReturnType<typeof openInstance>> | undefined;
    let b: Awaited<ReturnType<typeof openInstance>> | undefined;
    let restoreState: (() => void) | undefined;
    const heldReads = Promise.withResolvers<void>();
    try {
      a = await openInstance(directory, "a");
      b = await openInstance(directory, "b");
      const local = a;
      const remote = b;
      await connect(local, remote);
      remote.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("bash", {
              command:
                "printf ready > entered; for i in $(seq 1 400); do test -f release && exit 0; sleep 0.05; done; exit 1",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage([fauxText("Cursor race final result")]),
      ]);
      local.faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall("subagent", {
              action: "run",
              nodeId: remote.id,
              workspaceId: "work",
              prompt: "Exercise terminal cursor race",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        ...Array.from({ length: 10 }, () =>
          fauxAssistantMessage([fauxText("Observed cursor race worker")]),
        ),
      ]);
      let targetSession: string | undefined;
      let injected = false;
      let staleCursor: string | undefined;
      let resultCursor: number | undefined;
      let catchupReadEntered = false;
      const nativeState = remote.runtime.state.bind(remote.runtime);
      const stateSpy = vi.spyOn(remote.runtime, "state").mockImplementation(async (...args) => {
        const state = await nativeState(...args);
        if (args[0] !== targetSession || !args[2]) return state;
        const final = state.messages.find(
          (message) => message.role === "custom" && message.customType === "batty.remote-result",
        );
        if (!final || state.isStreaming || state.canStopSubagent) return state;
        if (!injected) {
          injected = true;
          resultCursor = Number(final.id.split(":")[0]);
          const earlier = state.messages.filter(
            (message) => Number(message.id.split(":")[0]) < resultCursor!,
          );
          staleCursor = String(
            Math.max(
              Number(args[3] ?? 0),
              ...earlier.map((message) => Number(message.id.split(":")[0])),
            ),
          );
          // Simulate live metadata being read after completion, but the history boundary before it.
          return {
            ...state,
            messages: earlier,
            historyCursor: staleCursor,
            hasMoreRecentMessages: false,
            isStreaming: false,
            canStopSubagent: false,
          };
        }
        // Keep the catch-up observable, rather than letting a concurrent flush hide the split snapshot.
        catchupReadEntered = true;
        await heldReads.promise;
        return state;
      });
      restoreState = () => stateSpy.mockRestore();
      await (
        await local.runtime.main.submit(
          { type: "input", content: "Start terminal cursor race" },
          context,
        )
      ).wait(context);
      await eventually(
        async () => local.runtime.remotes.list().length === 1 && remote.sessionStreams.length === 1,
        "race worker stream opening",
      );
      const mirroredId = local.runtime.remotes.list()[0]!.sessionId;
      targetSession = mirroredId.split(":")[2]!;
      await writeFile(join(remote.work, "release"), "release");
      const checkpointPath = join(
        local.config.battyDir,
        ".batty",
        "remote-deliveries",
        remoteDeliveryFileName(remote.id, targetSession),
      );
      await eventually(async () => {
        if (!injected || Number(local.runtime.remotes.list()[0]!.terminalCursor) < resultCursor!)
          return false;
        const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as { after: string };
        return checkpoint.after === staleCursor;
      }, "delivery checkpoint stays below the authoritative catalog cursor");
      expect(Number(staleCursor)).toBeLessThan(resultCursor!);
      expect(await transcript(local.runtime)).not.toContain("Cursor race final result");
      const worker = await remote.runtime.conversation(targetSession);
      await worker.commit(
        (tx) => tx.appendEntry(worker.id, { kind: "test.terminal-cursor-refresh" }),
        context,
      );
      await eventually(
        async () => catchupReadEntered,
        "same stream requesting the missing journal tail",
      );
      expect(remote.sessionStreams).toHaveLength(1);
      expect(remote.sessionStreams[0]!.closed).toBe(false);
      heldReads.resolve();
      await eventually(
        async () => (await transcript(local.runtime)).includes("Cursor race final result"),
        "committed final result delivered after cursor catch-up",
      );
      await eventually(
        async () => remote.sessionStreams[0]!.closed,
        "stream retiring only after final cursor catch-up",
      );
      const { messages } = await local.runtime.messages("main");
      expect(
        messages.filter(
          (message) =>
            message.role === "custom" && message.text.includes("Cursor race final result"),
        ),
      ).toMatchObject([{ transferKind: "result" }]);
      expect(JSON.stringify(await local.runtime.remotes.messages(mirroredId))).toContain(
        "batty.remote-result",
      );
      expect(remote.sessionStreams).toHaveLength(1);
    } finally {
      heldReads.resolve();
      restoreState?.();
      if (b) await writeFile(join(b.work, "release"), "release");
      await Promise.all([a?.close(), b?.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  // This case spies on global fetch; keep it outside the concurrent group.
  serialTest(
    "native binary commands verify admission, never use HTTP, deduplicate retries and recheck live grants",
    async () => {
      const directory = await mkdtemp(join(storageRoot, "batty-native-input-replay-"));
      const remote = await openInstance(directory, "receiver");
      const sender = await openInstance(directory, "sender");
      let restoreHttp = () => {};
      try {
        await connect(sender, remote);
        const grant = sender.runtime.remotes.connection(remote.id);
        const channel = sender.runtime.remotes.reverse.channel(grant);
        const originalFetch = globalThis.fetch;
        const http = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input : input.url,
          );
          if (url.pathname.startsWith("/api/node/"))
            throw new Error("Native peer traffic attempted HTTP");
          return originalFetch(input, init);
        });
        restoreHttp = () => http.mockRestore();
        let calls = 0;
        remote.faux.setResponses(
          Array.from({ length: 10 }, () => () => {
            calls++;
            return fauxAssistantMessage([fauxText("input processed")]);
          }),
        );
        const bytes = Buffer.from("durable input bytes");
        const metadata = [
          {
            name: "evidence.txt",
            size: bytes.length,
            mimeType: "text/plain",
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ];
        const command = {
          action: "run" as const,
          prompt: "process transferred input",
          workspaceId: "work",
        };
        const body = (value = bytes) =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(value);
              controller.close();
            },
          });
        const send = (requestId: string, files = metadata, value = bytes) =>
          sender.runtime.remotes.requestNode(
            grant,
            "node.command",
            { requestId, command, files },
            { body: body(value) },
          );
        await expect(
          send("attempt", [{ ...metadata[0]!, sha256: "0".repeat(64) }]),
        ).rejects.toMatchObject({ code: "BAD_INPUT" });
        await expect(send("missing", metadata, bytes.subarray(1))).rejects.toMatchObject({
          code: "BAD_INPUT",
        });
        await expect(
          send("extra", metadata, Buffer.concat([bytes, Buffer.from("extra")])),
        ).rejects.toMatchObject({ code: "BAD_INPUT" });
        expect(await remote.runtime.orchestration.listRunning()).toHaveLength(0);
        expect(calls).toBe(0);
        const receipt = (await send("attempt")).value;
        await eventually(
          async () => (await remote.runtime.orchestration.listRunning()).length === 0,
          "single native imported assignment",
        );
        expect((await send("attempt")).value).toEqual(receipt);
        expect(calls).toBe(1);
        await expect(
          sender.runtime.remotes.requestNode(
            grant,
            "node.command",
            {
              requestId: "attempt",
              command: { ...command, prompt: "different assignment" },
              files: metadata,
            },
            { body: body() },
          ),
        ).rejects.toThrow("reused with different arguments");
        await expect(
          channel.call("node.command", {
            requestId: "path-injection",
            command: { ...command, files: [{ path: join(remote.work, "origin.txt") }] },
          }),
        ).rejects.toMatchObject({ code: "BAD_INPUT" });
        await expect(channel.call("owner.settings", {})).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await remote.runtime.remotes.access.revoke(grant.grantId!);
        // Keep the authenticated socket alive: revocation is checked on every call,
        // not merely during its opening handshake.
        await expect(
          channel.call("node.command", { requestId: "revoked", command }),
        ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
        expect(calls).toBe(1);
      } finally {
        restoreHttp();
        await sender.close();
        await remote.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

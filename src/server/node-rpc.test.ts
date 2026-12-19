import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { expect, test, vi } from "vite-plus/test";
import type { SessionState } from "../shared/types";
import { RpcError } from "../shared/rpc";
import { createNodeRpcHandler, unpairPeer } from "./node-rpc";
import { RemoteWorkers } from "./remote-workers";
import type { RemoteConnectionCredentials } from "./remote-access";
import type { Runtime } from "./runtime";
import { storeSentFiles } from "./send-files";
import { RemoteTranscriptFiles } from "./remote-transcript-files";
import { stateDirPath } from "./options";

type Publication = Parameters<Parameters<Runtime["harness"]["observeCommits"]>[0]["advance"]>[0];

test("catalog bookkeeping does not rescan history; lifecycle and report wakeups remain intact", async () => {
  const connection = {
    id: "peer",
    instanceId: "peer-instance",
    localGrantId: "grant",
  } as RemoteConnectionCredentials;
  let publish!: (publication: Publication) => void;
  const detach = vi.fn();
  const worker = { id: 2, workspaceId: "work", active: "task-1", startedAtMs: 1 };
  const snapshot = vi.fn(async () => ({ mainId: 1, workers: { "2": worker } }));
  const summaries = Array.from({ length: 5001 }, (_, index) => ({
    sessionId: String(index + 2),
    workspaceId: "work",
    status: index === 0 ? "running" : "completed",
  }));
  let yielded = false;
  const queryPage = async ({ cursor }: { cursor?: string }, { ids }: { ids?: string[] }) => {
    if (ids) {
      expect(ids).toEqual(["2"]);
      return { output: [{ text: JSON.stringify({ workers: [summaries[0]] }) }] };
    }
    const offset = Number(cursor ?? 0);
    if (!offset) setImmediate(() => (yielded = true));
    else expect(yielded).toBe(true);
    return {
      output: [
        {
          text: JSON.stringify({
            workers: summaries.slice(offset, offset + 100),
            ...(offset + 100 < summaries.length ? { nextCursor: String(offset + 100) } : {}),
          }),
        },
      ],
    };
  };
  const queryWorkers = vi.fn(queryPage);
  const remotes = {
    access: {
      pairedConnection: () => connection,
      listGrants: () => [{ id: "grant" }],
    },
    runtime: {
      orchestration: { queryWorkers },
      harness: {
        snapshot,
        observeCommits(observer: { advance: typeof publish }) {
          publish = observer.advance;
          return { detach };
        },
      },
    },
  } as unknown as RemoteWorkers;
  const controller = new AbortController();
  const result = await createNodeRpcHandler(remotes, connection)(
    "node.catalog.watch",
    {},
    { signal: controller.signal },
  );
  const reader = result.events!.getReader();
  const changed = (changes: unknown[]) => publish({ changes } as unknown as Publication);
  const orchestration = () =>
    changed([{ type: "document", record: { kind: "batty.orchestration" } }]);
  try {
    expect((await reader.read()).value).toEqual({ workers: summaries });
    expect(queryWorkers).toHaveBeenCalledTimes(51);
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Separate commits, not just same-tick coalescing. Previously each one
    // caused another 51-page scan and identical 5,001-worker snapshot.
    for (let index = 0; index < 3; index++) {
      orchestration();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(queryWorkers).toHaveBeenCalledTimes(51);

    worker.active = "task-2";
    orchestration();
    expect((await reader.read()).value).toEqual({ workers: [summaries[0]] });
    expect(queryWorkers).toHaveBeenCalledTimes(52);

    // Explicit reports can have an unchanged summary but wake a pending join.
    changed([{ type: "document", conversationId: 2, record: { kind: "batty.worker" } }]);
    expect((await reader.read()).value).toEqual({ workers: [summaries[0]] });
    expect(queryWorkers).toHaveBeenCalledTimes(53);

    summaries[0]!.status = "completed";
    changed([
      {
        type: "task",
        value: { kind: "batty.delivery", input: { workerId: "2" }, state: { status: "terminal" } },
      },
    ]);
    expect((await reader.read()).value).toEqual({ workers: [summaries[0]] });
    expect(queryWorkers).toHaveBeenCalledTimes(54);

    const command = (action: string, grantId = "grant") =>
      changed([
        {
          type: "task",
          value: {
            kind: "batty.node-command",
            input: { grantId, args: { action } },
            state: { status: "terminal" },
          },
        },
      ]);
    const beforeCommands = snapshot.mock.calls.length;
    for (const action of ["list", "inspect", "await", "steer", "stop"]) command(action);
    command("run", "another-peer");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(snapshot).toHaveBeenCalledTimes(beforeCommands);
    for (const action of ["run", "resume", "queue"]) {
      command(action);
      expect((await reader.read()).value).toEqual({ workers: summaries });
    }

    const blocked = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    queryWorkers.mockImplementationOnce(async (input, catalog) => {
      entered.resolve();
      await blocked.promise;
      return queryPage(input, catalog);
    });
    worker.active = "task-3";
    orchestration();
    await entered.promise;
    // A report arrives while the first page is still being read. Its forced
    // wakeup must survive the in-flight registry refresh, even without a diff.
    changed([{ type: "document", conversationId: 2, record: { kind: "batty.worker" } }]);
    blocked.resolve();
    await reader.read();
    await reader.read();
    expect(queryWorkers).toHaveBeenCalledTimes(56);

    queryWorkers.mockResolvedValueOnce({ output: [{ text: JSON.stringify({ workers: [] }) }] });
    changed([{ type: "document", conversationId: 2, record: { kind: "batty.worker" } }]);
    expect((await reader.read()).value).toEqual({ workers: summaries.slice(1) });
  } finally {
    controller.abort();
    await reader.cancel();
  }
  expect(detach).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "session watch handles grant removal during projection (transport aborted: %s)",
  async (abortTransport) => {
    let live = true;
    const projection = Promise.withResolvers<SessionState>();
    const entered = Promise.withResolvers<void>();
    const detached = vi.fn();
    const connection = {
      id: "peer",
      instanceId: "peer-instance",
      localGrantId: "grant",
    } as RemoteConnectionCredentials;
    const signal = new AbortController();
    const remotes = {
      access: {
        pairedConnection: () => (live ? connection : undefined),
        listGrants: () => (live ? [{ id: "grant" }] : []),
      },
      runtime: {
        conversation: async () => ({ id: 2 }),
        orchestration: { registeredWorker: async () => ({ id: 2 }) },
        main: { id: 1 },
        memory: { status: () => ({}) },
        remotes: { tasks: () => [], changes: new EventEmitter() },
        harness: {
          observeCommits: () => ({ detach: detached }),
          observeConversation: async () => ({ value: { entries: [] }, detach: detached }),
        },
        state: async () => {
          entered.resolve();
          return projection.promise;
        },
        streamId: "stream",
      },
    } as unknown as RemoteWorkers;
    const result = await createNodeRpcHandler(remotes, connection)(
      "node.session.watch",
      { sessionId: "2" },
      { signal: signal.signal },
    );
    const reader = result.events!.getReader();
    // Attach the rejection handler before revocation can fail the stream.
    const read = reader.read().then(
      (value) => value,
      (error: unknown) => error,
    );
    await entered.promise;
    live = false;
    if (abortTransport) signal.abort();
    projection.resolve({
      id: "2",
      sessionId: "2",
      workspaceId: "work",
      cwd: "/work",
      revision: 1,
      thinkingLevel: "off",
      availableThinkingLevels: ["off"],
      isStreaming: false,
      pendingMessageCount: 0,
      updatedAt: 0,
      contextTokens: null,
      contextWindow: null,
      contextPercent: null,
      totalMessageCount: 0,
      hasMoreMessages: false,
      messages: [],
      activeTools: [],
      historyCursor: "0",
    });
    if (abortTransport) expect(await read).toEqual({ done: true, value: undefined });
    else expect(await read).toMatchObject({ code: "UNAUTHORIZED" });
    // A second authorization failure from the error-event write used to escape
    // the detached projection promise as an unhandled rejection.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(detached).toHaveBeenCalledTimes(2);
    reader.releaseLock();
  },
);

test("node.file scopes access to files exported to the requesting grantId", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "batty-node-file-scope-"));
  try {
    const sentFilesDir = path.join(rootDir, "sent-files");
    const uploadsDir = path.join(rootDir, "uploads");
    const sourceFile = path.join(rootDir, "secret.txt");
    await fs.writeFile(sourceFile, "peer-exported-secret", "utf8");
    const [stored] = await storeSentFiles({
      rootDir: sentFilesDir,
      baseUrl: "/",
      workspaceId: "work",
      sessionId: "2",
      toolCallId: "tool-1",
      cwd: rootDir,
      paths: [sourceFile],
    });
    const segments = new URL(stored!.downloadUrl, "http://batty.invalid").pathname
      .split("/")
      .slice(-4)
      .map(decodeURIComponent);
    const fileInput = {
      workspaceId: segments[0]!,
      sessionId: segments[1]!,
      toolCallId: segments[2]!,
      fileId: segments[3]!,
    };

    const peerA = {
      id: "peer-a",
      instanceId: "peer-a",
      localGrantId: "grant-a",
    } as RemoteConnectionCredentials;
    const peerB = {
      id: "peer-b",
      instanceId: "peer-b",
      localGrantId: "grant-b",
    } as RemoteConnectionCredentials;
    const connections = new Map<string, RemoteConnectionCredentials>([
      ["grant-a", peerA],
      ["grant-b", peerB],
    ]);
    const remotes = {
      access: {
        pairedConnection: (grantId: string) => connections.get(grantId),
        listGrants: () => [...connections.keys()].map((id) => ({ id })),
        removeConnection: async (id: string) => {
          for (const [grantId, conn] of connections) {
            if (conn.id === id) connections.delete(grantId);
          }
        },
      },
      disconnect: vi.fn(),
      reverse: { reconfigure: vi.fn() },
      runtime: {
        config: { baseUrl: "/", sentFilesDir, uploadsDir },
        conversation: async () => ({ id: 2 }),
        messages: async () => ({
          messages: [
            {
              id: "6",
              role: "custom",
              customType: "batty.remote-result",
              text: "done",
              data: {
                text: "done",
                assignment: { grantId: "grant-a", requestId: "req-1" },
                assignmentId: "10",
                presentation: { sentFiles: [stored] },
              },
            },
          ],
        }),
        orchestration: {
          registeredWorker: async () => true,
          nodeCommand: async (grant: string, _request: string, command: { action: string }) =>
            command.action === "inspect"
              ? {
                  output: [{ text: JSON.stringify({ latest: { assignmentId: "10" } }) }],
                  details: { presentation: { sentFiles: [stored] } },
                }
              : {
                  output: [{ text: "Awaiting subagent" }],
                  details: {
                    assignmentId: "10",
                    ...(grant === "grant-a" ? { originRequestId: "req-1" } : {}),
                  },
                },
        },
        harness: {
          getTask: async () => ({
            kind: "batty.delivery",
            input: { remoteAssignment: { grantId: "grant-a", requestId: "req-1" } },
            state: { status: "terminal", outcome: { status: "completed", result: "done" } },
          }),
          snapshot: async () => ({ presentation: { sentFiles: [stored] } }),
        },
      },
    } as unknown as RemoteWorkers;

    const callContext = { signal: new AbortController().signal };

    // Before export, even peer A is rejected with FORBIDDEN.
    await expect(
      createNodeRpcHandler(remotes, peerA)("node.file", fileInput, callContext),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Exporting via node.assignment authorizes peer A.
    const assignment = await createNodeRpcHandler(remotes, peerA)(
      "node.assignment",
      { assignmentId: "10" },
      callContext,
    );
    expect(assignment.value).toMatchObject({ status: "completed" });

    const reply = await createNodeRpcHandler(remotes, peerA)("node.file", fileInput, callContext);
    expect(await new Response(reply.body).text()).toBe("peer-exported-secret");

    const handlerB = createNodeRpcHandler(remotes, peerB);
    await expect(
      handlerB("node.assignment", { assignmentId: "10" }, callContext),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const awaitStatus = await handlerB(
      "node.command",
      { requestId: "await-1", command: { action: "await", sessionId: "2" } },
      callContext,
    );
    expect(awaitStatus.value).toMatchObject({ output: [{ text: "Awaiting subagent" }] });
    expect(awaitStatus.value).not.toHaveProperty("details");
    expect(awaitStatus.value).not.toHaveProperty("control");
    await expect(
      handlerB(
        "node.command",
        {
          requestId: "inspect-1",
          command: { action: "inspect", sessionId: "2" },
        },
        callContext,
      ),
    ).resolves.toMatchObject({
      value: {
        output: [{ text: JSON.stringify({ latest: { assignmentId: "10" } }) }],
        presentation: undefined,
      },
    });
    const browsed = await handlerB("node.session.messages", { sessionId: "2" }, callContext);
    expect(browsed.value).toMatchObject({ messages: [{ data: { text: "done" } }] });
    expect(
      (browsed.value as { messages: { data: unknown }[] }).messages[0]!.data,
    ).not.toHaveProperty("presentation");

    // Peer B still cannot fetch a file only exported to peer A.
    await expect(
      createNodeRpcHandler(remotes, peerB)("node.file", fileInput, callContext),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Unpairing clears export grants for peer A.
    await unpairPeer(remotes, "grant-a");
    connections.set("grant-a", peerA);
    await expect(
      createNodeRpcHandler(remotes, peerA)("node.file", fileInput, callContext),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("RemoteTranscriptFiles enforces receiver-side streaming byte cap and cleans up temp files", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "batty-remote-files-cap-"));
  try {
    const mirrorDir = path.join(rootDir, "mirrors");
    const sentFilesDir = path.join(rootDir, "sent-files");
    await fs.mkdir(mirrorDir, { recursive: true });
    let requestCount = 0;
    const remotes = {
      runtime: { config: { sentFilesDir, baseUrl: "/" } },
      connection: () => ({ id: "peer", label: "Peer", transport: "reverse" }),
      requestNode: async () => {
        requestCount += 1;
        return {
          // Lie about size in metadata, then stream more than the 1024-byte cap.
          value: {
            id: "f1",
            name: "huge.bin",
            size: 16,
            mimeType: "application/octet-stream",
            kind: "file",
            downloadUrl: "/api/sent-files/work/2/tool-1/f1?download=1",
          },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(600));
              controller.enqueue(new Uint8Array(600));
              controller.close();
            },
          }),
        };
      },
    } as unknown as RemoteWorkers;

    const files = new RemoteTranscriptFiles(remotes, mirrorDir, 1024);
    const presentation = {
      sentFiles: [
        {
          id: "f1",
          name: "huge.bin",
          size: 16,
          mimeType: "application/octet-stream",
          kind: "file" as const,
          downloadUrl: "/api/sent-files/work/2/tool-1/f1?download=1",
        },
      ],
    };

    const first = await files.importPresentation("peer", presentation);
    expect(first?.sentFiles).toBeUndefined();
    expect(first?.importErrors?.[0]).toContain("exceeds size limit");
    expect(await fs.readdir(mirrorDir)).toEqual([]);

    // Permanent failure is cached so it does not retry forever.
    const second = await files.importPresentation("peer", presentation);
    expect(second?.importErrors?.[0]).toContain("exceeds size limit");
    expect(requestCount).toBe(1);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("remote presentations cap aggregate bytes and retry files after stale export authorization", async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "batty-remote-presentation-budget-"));
  try {
    let calls = 0;
    let denied = true;
    const remotes = {
      runtime: { config: { sentFilesDir: path.join(rootDir, "sent-files"), baseUrl: "/" } },
      connection: () => ({ id: "peer", grantId: "grant", transport: "reverse" }),
      requestNode: async (_connection: unknown, _operation: string, input: { fileId: string }) => {
        calls++;
        if (input.fileId === "f1" && denied) throw new RpcError("FORBIDDEN", "not exported");
        return {
          value: { name: `${input.fileId}.txt`, size: 600 },
          body: new Response(new Uint8Array(600)).body,
        };
      },
    } as unknown as RemoteWorkers;
    const files = new RemoteTranscriptFiles(remotes, rootDir, 1024);
    const file = (id: string, query = "") => ({
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      kind: "file" as const,
      size: 600,
      downloadUrl: `/api/sent-files/work/2/tool-1/${id}${query}`,
    });
    const first = await files.importPresentation("peer", { sentFiles: [file("f1")] });
    expect(first?.importErrors?.[0]).toContain("FORBIDDEN");
    denied = false;
    const combined = await files.importPresentation("peer", {
      sentFiles: [file("f1"), file("f2")],
    });
    expect(combined?.sentFiles).toHaveLength(1);
    expect(combined?.importErrors?.[0]).toContain("presentation exceeds size limit");
    expect(calls).toBe(3);
    const repeated = await files.importPresentation("peer", {
      sentFiles: [file("f1", "?download=1")],
    });
    expect(repeated?.sentFiles).toEqual(combined?.sentFiles);
    expect(calls).toBe(3);
    expect(
      (await files.importPresentation("peer", { sentFiles: [file("f2")] }))?.sentFiles,
    ).toHaveLength(1);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test("RemoteWorkers validates peer sessionIds, hashes delivery filenames, and preserves legacy delivery files", async () => {
  const battyDir = await fs.mkdtemp(path.join(os.tmpdir(), "batty-remote-deliveries-"));
  try {
    const deliveriesDir = path.join(stateDirPath(battyDir), "remote-deliveries");
    await fs.mkdir(deliveriesDir, { recursive: true });
    // Seed a legacy delivery file and a second worker with both legacy + hashed files.
    await fs.writeFile(
      path.join(deliveriesDir, "mac-12.json"),
      JSON.stringify({
        node: "mac",
        session: "12",
        summary: { sessionId: "12", workspaceId: "work", status: "completed" },
        after: "5",
      }),
    );
    const hashedName = `${crypto
      .createHash("sha256")
      .update(JSON.stringify(["mac", "13"]))
      .digest("hex")}.json`;
    await fs.writeFile(
      path.join(deliveriesDir, "mac-13.json"),
      JSON.stringify({
        node: "mac",
        session: "13",
        summary: { sessionId: "13", workspaceId: "work", status: "running" },
        after: "1",
      }),
    );
    await fs.writeFile(
      path.join(deliveriesDir, hashedName),
      JSON.stringify({
        node: "mac",
        session: "13",
        summary: { sessionId: "13", workspaceId: "work", status: "completed" },
        after: "9",
      }),
    );

    const remotes = await RemoteWorkers.open({
      config: { battyDir },
    } as unknown as Runtime);
    try {
      await remotes.access.addConnection({
        id: "mac",
        label: "Mac",
        url: "https://example.com/",
        token: "token",
        instanceId: "mac",
      });
      const listed = remotes.list();
      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sessionId: "remote:mac:12", status: "completed" }),
          expect.objectContaining({ sessionId: "remote:mac:13", status: "completed" }),
        ]),
      );

      // Persist a delivery and verify it uses the deterministic SHA-256 filename, never raw sessionId.
      const internal = remotes as unknown as {
        persistDelivery: (worker: unknown, after?: string) => Promise<void>;
        write: (name: string, value: unknown, directory?: string) => Promise<void>;
      };
      await internal.persistDelivery(
        {
          node: "mac",
          session: "99",
          summary: { sessionId: "99", workspaceId: "work", status: "completed" },
        },
        "42",
      );
      const expectedHashed = `${crypto
        .createHash("sha256")
        .update(JSON.stringify(["mac", "99"]))
        .digest("hex")}.json`;
      expect(await fs.readdir(deliveriesDir)).toContain(expectedHashed);

      // Path containment inside write() rejects traversal attempts.
      await expect(internal.write("../escape.json", { bad: true }, deliveriesDir)).rejects.toThrow(
        "Invalid storage file name",
      );
      await expect(internal.write("sub/escape.json", { bad: true }, deliveriesDir)).rejects.toThrow(
        "Invalid storage file name",
      );
    } finally {
      await remotes.close();
    }
  } finally {
    await fs.rm(battyDir, { recursive: true, force: true });
  }
});

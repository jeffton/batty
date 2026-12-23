import fs from "node:fs/promises";
import { snapshotWorkerFiles, workerFileMetadata } from "./worker-files";
import { RpcError, type RpcContext, type RpcReply } from "../shared/rpc";
import { createNodeRpcHandler, workerBody } from "./node-rpc";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { RunningSubagent } from "../shared/types";
import { RemoteAccess, type RemoteConnectionCredentials } from "./remote-access";
import { ReverseConnections } from "./reverse-connections";
import type {
  NodeInputs,
  NodeOutputs,
  NodeEvent,
  NodeOperation,
  NodeWorkerSummary,
  NodeCatalogWorker,
  NodePresentation,
  NodeMessage,
} from "../shared/node-api";
import type { Runtime } from "./runtime";
import { presentedThinkingLevel } from "./antigravity-effort";
import { listWorkspaces } from "./workspaces";
import type { WorkerCommand, WorkerCommandContext } from "./orchestration-workers";
import { stateDirPath } from "./options";
import { encodeRuntimeNotice } from "./runtime-notices";
import { ArtifactResolver } from "./artifact-resolver";
import { describePresentation } from "./message-presentation";
import { RemotePeerTranscript } from "./remote-peer-transcript";
import {
  isOriginDelivery,
  isValidPeerSessionId,
  parseRemoteSession,
  remoteSessionId,
} from "./remote-transcript-projection";
import type { RemoteAwaitTarget } from "./orchestration-await-group";
import { submitProgress } from "./rewound-delivery";
import {
  RemoteChildTracking,
  assignmentKey,
  type RemoteAssignment as Assignment,
} from "./remote-child-tracking";
import { workerResultNotice } from "./orchestration-result";
import { WorkerDoc } from "./orchestration-state";
import {
  remoteAssignmentFailure,
  remoteResultKey,
  submitRemoteResult,
  waitForRemoteAssignment,
} from "./remote-await";
import { RemoteTranscriptFiles } from "./remote-transcript-files";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";

export { parseRemoteSession, remoteSessionId } from "./remote-transcript-projection";
export type RemoteWorkerSummary = NodeWorkerSummary;

export function remoteDeliveryFileName(node: string, session: string): string {
  return `${createHash("sha256")
    .update(JSON.stringify([node, session]))
    .digest("hex")}.json`;
}

function qualifiedWorker(node: string, { originRequestId: _origin, ...worker }: NodeCatalogWorker) {
  return {
    ...worker,
    sessionId: remoteSessionId(node, worker.sessionId),
    ...(worker.parentId ? { parentId: remoteSessionId(node, worker.parentId) } : {}),
    nodeId: node,
  };
}
type LocalIndex = { assignments: Assignment[]; origins: Record<string, string> };
type WorkerStatus = {
  node: string;
  session: string;
  summary: NodeCatalogWorker;
  after?: string;
  model?: string;
  thinkingLevel?: string;
};

type NodeDiscovery = NodeOutputs["node.discovery"] & { nodeId: string; label: string };
type NodeDiscoveryError = { nodeId: string; label: string; error: string };
type LocalDiscovery = NodeOutputs["node.discovery"] & { label: string };

export type NodeCallOptions = { signal?: AbortSignal; body?: ReadableStream<Uint8Array> };

/** A bounded call handshake; returned streams retain caller cancellation, not a timer. */
export async function withNodeDeadline<T, Event>(
  options: NodeCallOptions,
  call: (signal: AbortSignal) => Promise<RpcReply<T, Event>>,
): Promise<RpcReply<T, Event>> {
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new RpcError("OFFLINE", "Remote call timed out")),
    options.body ? 300_000 : 30_000,
  );
  try {
    return await call(
      options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

export class RemoteWorkers {
  readonly changes = new EventEmitter();
  readonly access: RemoteAccess;
  readonly reverse: ReverseConnections;

  /** Native calls retain domain errors, JSON items and byte streams without HTTP envelopes. */
  readonly requestNode = async <K extends NodeOperation>(
    connection: RemoteConnectionCredentials,
    operation: K,
    input: NodeInputs[K],
    options: NodeCallOptions = {},
  ): Promise<RpcReply<NodeOutputs[K], NodeEvent<K>>> => {
    return withNodeDeadline(options, (signal) =>
      this.reverse
        .channel(connection)
        .call<NodeOutputs[K], NodeEvent<K>>(operation, input, { ...options, signal }),
    );
  };

  handleNode(
    connection: RemoteConnectionCredentials,
    operation: string,
    input: unknown,
    call: RpcContext,
  ) {
    return createNodeRpcHandler(this, connection)(operation, input, call);
  }

  private async nodeRequest<K extends NodeOperation>(
    connection: RemoteConnectionCredentials,
    operation: K,
    input: NodeInputs[K],
    options: NodeCallOptions = {},
  ) {
    return (await this.requestNode(connection, operation, input, options)).value;
  }
  private readonly workers = new Map<string, WorkerStatus>();
  private readonly assignments = new Map<string, Assignment>();
  private readonly inFlightLaunches = new Set<string>();
  private origins: Record<string, string> = {};
  private writes: Promise<void> = Promise.resolve();
  private readonly running = new Map<string, AbortController>();
  private readonly files: RemoteTranscriptFiles;
  private readonly transcript: RemotePeerTranscript;
  private readonly children: RemoteChildTracking;
  private readonly loops = new Set<Promise<void>>();
  private stopped = false;
  private constructor(
    readonly runtime: Runtime,
    access: RemoteAccess,
    private readonly directory: string,
  ) {
    this.access = access;
    this.reverse = new ReverseConnections(this);
    this.children = new RemoteChildTracking({
      harness: runtime.harness,
      changes: this.changes,
      assignments: this.assignments,
      inFlightLaunches: this.inFlightLaunches,
      connection: (node) => this.connection(node),
      connectionGrant: (node) => this.access.getConnection(node)?.grantId,
      receipts: (connection, input, options) =>
        this.nodeRequest(connection, "node.assignment.sessions", input, options),
      persist: (write) => this.persist(write),
      saveAssignments: () => this.saveAssignments(),
      follow: (node, session) => {
        const id = remoteSessionId(node, session);
        const worker = this.workers.get(id) ?? {
          node,
          session,
          summary: { sessionId: session, workspaceId: "", status: "running" },
        };
        this.workers.set(id, worker);
        this.follow(worker);
      },
    });
    this.files = new RemoteTranscriptFiles(this, directory);
    this.transcript = new RemotePeerTranscript(
      this,
      this.files,
      (id) => this.workers.get(id)?.summary.status,
    );
  }

  static async open(runtime: Runtime) {
    const directory = path.join(stateDirPath(runtime.config.battyDir), "remote-mirrors");
    await fs.mkdir(directory, { recursive: true });
    const remotes = new RemoteWorkers(
      runtime,
      await RemoteAccess.open(runtime.config.battyDir),
      directory,
    );
    try {
      const index = JSON.parse(
        await fs.readFile(path.join(directory, "assignments.json"), "utf8"),
      ) as LocalIndex;
      for (const assignment of index.assignments)
        remotes.assignments.set(assignmentKey(assignment.node, assignment.requestId), assignment);
      remotes.origins = index.origins;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const deliveryDirectory = remotes.deliveryDirectory();
    await fs.mkdir(deliveryDirectory, { recursive: true });
    for (const name of await fs.readdir(deliveryDirectory)) {
      if (!name.endsWith(".json")) continue;
      const worker = JSON.parse(
        await fs.readFile(path.join(deliveryDirectory, name), "utf8"),
      ) as WorkerStatus;
      const id = remoteSessionId(worker.node, worker.session);
      if (!remotes.workers.has(id) || name === remotes.deliveryFileName(worker)) {
        remotes.workers.set(id, worker);
      }
    }
    return remotes;
  }
  start() {
    // Catalog subscriptions start only after the socket verifies peer identity.
    this.reverse.reconfigure();
  }
  connect(node: string) {
    if (this.running.has(node) || this.stopped) return;
    const controller = new AbortController();
    this.running.set(node, controller);
    this.launch(
      this.reconnect(
        node,
        "node.catalog.watch",
        () => ({}),
        controller.signal,
        async (event) => {
          const workers = event.workers;
          if (!workers) return;
          this.changes.emit("catalog", node);
          await this.children.recoverSessions(node, controller.signal);
          for (const summary of workers) {
            if (!isValidPeerSessionId(summary?.sessionId)) continue;
            const id = remoteSessionId(node, summary.sessionId);
            const worker = this.workers.get(id) ?? { node, session: summary.sessionId, summary };
            const changed = JSON.stringify(worker.summary) !== JSON.stringify(summary);
            worker.summary = summary;
            this.workers.set(id, worker);
            if (this.hasAssignment(worker)) {
              if (changed) await this.persistDelivery(worker);
              if (this.terminalDelivered(worker))
                this.running.get(`${node}:${worker.session}`)?.abort();
              else this.follow(worker);
            }
          }
          this.changes.emit("tasks");
        },
      ).finally(() => {
        if (this.running.get(node) === controller) this.running.delete(node);
      }),
    );
  }
  disconnect(node: string) {
    // Wake pending joins after the owner removes a configured peer.
    queueMicrotask(() => {
      this.changes.emit("catalog", node);
      this.changes.emit("tasks");
    });
    for (const [key, controller] of this.running)
      if (key === node || key.startsWith(`${node}:`)) {
        controller.abort();
        this.running.delete(key);
      }
  }
  reconcileChildren(...args: Parameters<RemoteChildTracking["reconcileChildren"]>) {
    return this.children.reconcileChildren(...args);
  }
  waitForChildren(...args: Parameters<RemoteChildTracking["waitForChildren"]>) {
    return this.children.waitForChildren(...args);
  }

  private hasAssignment(worker: WorkerStatus) {
    return this.assignments
      .values()
      .some((item) => item.node === worker.node && item.session === worker.session);
  }
  private terminalDelivered(worker: WorkerStatus) {
    return (
      worker.summary.status !== "running" &&
      worker.summary.terminalCursor !== undefined &&
      Number(worker.after ?? -1) >= Number(worker.summary.terminalCursor)
    );
  }

  private follow(worker: WorkerStatus) {
    const key = `${worker.node}:${worker.session}`;
    if ((this.running.has(key) && !this.running.get(key)!.signal.aborted) || this.stopped) return;
    const controller = new AbortController();
    this.running.set(key, controller);
    this.launch(
      this.reconnect(
        worker.node,
        "node.session.watch",
        () => ({ sessionId: worker.session, after: worker.after ?? "0", delivery: true }),
        controller.signal,
        async (event) => {
          if (event.type === "error") throw new Error(event.message);
          if (event.type !== "reset") return;
          const previousModel = worker.model;
          const previousEffort = worker.thinkingLevel;
          worker.model = event.state.model;
          worker.thinkingLevel = event.state.thinkingLevel;
          for (const message of event.state.messages) {
            controller.signal.throwIfAborted();
            await this.deliver(worker, message);
          }
          controller.signal.throwIfAborted();
          // Advance only after parent submit; stable request IDs deduplicate on replay.
          const after = String(
            Math.max(Number(worker.after ?? 0), Number(event.state.historyCursor)),
          );
          if (after !== worker.after) {
            if (this.hasAssignment(worker)) await this.persistDelivery(worker, after);
            else worker.after = after;
          }
          if (previousModel !== worker.model || previousEffort !== worker.thinkingLevel)
            this.changes.emit("tasks");
          if (this.terminalDelivered(worker)) controller.abort();
        },
      ).finally(() => {
        if (this.running.get(key) === controller) this.running.delete(key);
      }),
    );
  }
  private launch(loop: Promise<void>) {
    this.loops.add(loop);
    void loop
      .catch((error) => console.error("Remote stream stopped", error))
      .finally(() => this.loops.delete(loop));
  }
  private async reconnect<K extends "node.catalog.watch" | "node.session.watch">(
    node: string,
    operation: K,
    input: () => NodeInputs[K],
    signal: AbortSignal,
    receive: (value: NodeEvent<K>) => Promise<void>,
  ) {
    let attempts = 0;
    while (!signal.aborted && !this.stopped) {
      const attempt = new AbortController();
      const refresh = (changedNode: string) => {
        if (changedNode === node) attempt.abort(new Error("Catalog resync requested"));
      };
      if (operation === "node.catalog.watch") this.changes.on("catalog-refresh", refresh);
      try {
        const connection = this.connection(node);
        const response = await this.requestNode(connection, operation, input(), {
          signal: AbortSignal.any([signal, attempt.signal]),
        });
        if (!response.events)
          throw new RpcError("INTERNAL", "Remote subscription has no event stream");
        const reader = response.events.getReader();
        try {
          for (;;) {
            const item = await reader.read();
            if (item.done) break;
            attempts = 0;
            await receive(item.value);
          }
        } finally {
          await reader.cancel();
        }
        if (!signal.aborted) throw new Error(`Remote ${node} event stream disconnected`);
      } catch (error) {
        if (signal.aborted) break;
        console.error(`Remote ${node} stream`, error);
        this.changes.emit("tasks");
        if (error instanceof RpcError && ["UNAUTHORIZED", "FORBIDDEN"].includes(error.code)) {
          this.changes.emit("catalog", node);
          break;
        }
      } finally {
        if (operation === "node.catalog.watch") this.changes.off("catalog-refresh", refresh);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(
          done,
          Math.min(30_000, 500 * 2 ** Math.min(attempts++, 6)) * (0.8 + Math.random() * 0.4),
        );
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  async bindOrigin(node: string, instanceId: string) {
    await this.persist(async () => {
      const previous = Object.hasOwn(this.origins, node) ? this.origins[node] : undefined;
      if (previous && previous !== instanceId)
        throw new Error("A remote ID with saved history cannot be reused for another installation");
      this.origins = { ...this.origins, [node]: instanceId };
      await this.saveAssignments();
    });
  }
  connection(node: string) {
    const connection = this.access.getConnection(node);
    if (!connection) throw new RpcError("NOT_FOUND", `Unknown remote instance: ${node}`);
    return connection;
  }
  async stop(id: string) {
    const parsed = parseRemoteSession(id);
    if (!parsed) throw new Error("Invalid remote session ID");
    const result = await this.nodeRequest(this.connection(parsed.node), "node.command", {
      requestId: `stop:${randomUUID()}`,
      command: { action: "stop", sessionId: parsed.session },
    });
    if (result.isError) throw new Error(JSON.stringify(result.output));
  }
  workspaces(node: string): Promise<NodeDiscovery[]>;
  workspaces(
    node?: string,
    includePeers?: boolean,
  ): Promise<Array<LocalDiscovery | NodeDiscovery | NodeDiscoveryError>>;
  async workspaces(
    node?: string,
    includePeers = true,
  ): Promise<Array<LocalDiscovery | NodeDiscovery | NodeDiscoveryError>> {
    const discover = async (connection: RemoteConnectionCredentials) => {
      const { workspaces, defaultModel, defaultThinkingLevel } = await this.nodeRequest(
        connection,
        "node.discovery",
        {},
      );
      return {
        nodeId: connection.id,
        label: connection.label,
        workspaces,
        defaultModel,
        defaultThinkingLevel,
      };
    };
    if (node) return [await discover(this.connection(node))];
    const localDiscovery = async () => ({ label: "Local", ...(await this.localDiscovery()) });
    if (!includePeers) return [await localDiscovery()];
    const connections = this.access.listConnections().map((item) => this.connection(item.id));
    const [local, results] = await Promise.all([
      localDiscovery(),
      Promise.allSettled(connections.map(discover)),
    ]);
    return [
      local,
      ...results.map((result, index) =>
        result.status === "fulfilled"
          ? result.value
          : {
              nodeId: connections[index]!.id,
              label: connections[index]!.label,
              error: String(result.reason),
            },
      ),
    ];
  }
  async localDiscovery() {
    const [agent, workspaces] = await Promise.all([
      this.runtime.main.agent(context),
      listWorkspaces(this.runtime.config),
    ]);
    return {
      workspaces,
      defaultModel: agent.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined,
      defaultThinkingLevel: presentedThinkingLevel(agent.model?.provider, agent.thinkingLevel),
    };
  }
  models(node?: string, modelPrefix?: string) {
    return node
      ? this.nodeRequest(this.connection(node), "node.models.list", { modelPrefix })
      : this.localModels(modelPrefix);
  }
  async localModels(modelPrefix = "") {
    const { models, antigravityDiscoveryError } = await this.runtime.listModels();
    return {
      models: models
        .filter(({ id }) => id.startsWith(modelPrefix))
        .map(({ id, thinkingLevels }) => ({ id, thinkingLevels })),
      antigravityDiscoveryError,
    };
  }
  private peerStatus(node: string) {
    const status = this.reverse.status(node);
    return status.state === "connected"
      ? { connectionState: "online" as const }
      : { connectionState: "offline" as const, ...(status.error ? { error: status.error } : {}) };
  }
  list() {
    return [...this.workers.values()]
      .filter((worker) => this.access.getConnection(worker.node))
      .map((worker) => ({
        ...qualifiedWorker(worker.node, worker.summary),
        ...this.peerStatus(worker.node),
      }));
  }
  tasks(parentId: number): RunningSubagent[] {
    return [...this.workers.values()].flatMap((worker) => {
      const { status, originRequestId } = worker.summary;
      if (status !== "running" || !originRequestId) return [];
      const grantId = this.access.getConnection(worker.node)?.grantId;
      if (!grantId) return [];
      const assignment = this.assignments.get(assignmentKey(worker.node, originRequestId));
      if (
        assignment?.session !== worker.session ||
        assignment.grantId !== grantId ||
        assignment.parentId !== parentId
      )
        return [];
      const id = remoteSessionId(worker.node, worker.session);
      return [
        {
          sessionId: id,
          conversationId: 0,
          workspaceId: `${worker.node}/${worker.summary.workspaceId}`,
          prompt: assignment.prompt ?? "Remote subagent",
          sessionPath: id,
          parentSessionId: String(parentId),
          model: worker.model ?? worker.node,
          thinkingLevel: worker.thinkingLevel ?? "off",
          startedAtMs: worker.summary.startedAtMs ?? null,
          remote: {
            nodeId: worker.node,
            status: worker.summary.status,
            ...this.peerStatus(worker.node),
          },
        },
      ];
    });
  }

  state(...args: Parameters<RemotePeerTranscript["state"]>) {
    return this.transcript.state(...args);
  }
  messages(...args: Parameters<RemotePeerTranscript["messages"]>) {
    return this.transcript.messages(...args);
  }
  watch(...args: Parameters<RemotePeerTranscript["watch"]>) {
    return this.transcript.watch(...args);
  }

  async command(
    args: WorkerCommand & { nodeId?: string },
    api: WorkerCommandContext,
    _ctx: Context,
  ) {
    const parsed = args.sessionId ? parseRemoteSession(args.sessionId) : undefined;
    const node = args.nodeId ?? parsed?.node;
    if (!node || (parsed && args.nodeId && parsed.node !== args.nodeId))
      throw new Error("Remote command requires a matching nodeId/sessionId");
    if (args.action === "inspect" && args.sessionId) {
      const worker = this.workers.get(remoteSessionId(node, parsed?.session ?? args.sessionId));
      if (worker && this.peerStatus(node).connectionState === "offline") {
        this.connection(node);
        return {
          output: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ...qualifiedWorker(node, worker.summary),
                ...this.peerStatus(node),
              }),
            },
          ],
        };
      }
    }
    const requestId = `tool:${api.conversationId}:${api.taskId}`;
    const files = args.files
      ? await snapshotWorkerFiles(
          { rootDir: this.runtime.config.sentFilesDir, baseUrl: this.runtime.config.baseUrl },
          args.files,
          api,
          _ctx,
          (ref) => new ArtifactResolver(this.runtime.config).resolveFileSource(ref),
        )
      : [];
    const {
      nodeId: _nodeId,
      files: _files,
      artifactRefs: _refs,
      browserId: _browser,
      ...command
    } = args;
    if (parsed) command.sessionId = parsed.session;
    const { action, ...workerInput } = command;
    if (action === "report" || action === "workspaces" || action === "models" || action === "await")
      throw new RpcError("BAD_INPUT", "Invalid node worker action or requestId");
    const isLaunch = ["run", "queue", "resume"].includes(action);
    const key = assignmentKey(node, requestId);
    if (isLaunch) {
      const connection = this.connection(node);
      const existed = this.assignments.has(key);
      if (!existed) this.reverse.channel(connection);
      const parent =
        api.conversationId === this.runtime.main.id
          ? undefined
          : (await api.snapshot(WorkerDoc, api.conversationId, _ctx))?.completion;
      await this.persist(async () => {
        if (!this.assignments.has(key))
          this.assignments.set(key, {
            node,
            requestId,
            parentId: api.conversationId,
            ...(parent ? { parentAssignment: parent.owner } : {}),
            prompt: args.prompt,
            grantId: connection.grantId,
          });
        await this.saveAssignments();
      });
      if (!existed) {
        try {
          this.reverse.channel(this.connection(node));
        } catch (error) {
          await this.persist(async () => {
            const entry = this.assignments.get(key);
            if (entry && entry.session === undefined) {
              this.assignments.delete(key);
              await this.saveAssignments();
            }
          });
          throw error;
        }
      }
      this.inFlightLaunches.add(key);
    }
    let result: NodeOutputs["node.command"];
    try {
      result = await this.nodeRequest(
        this.connection(node),
        "node.command",
        {
          requestId,
          command: { ...workerInput, action },
          ...(["run", "resume", "queue", "steer"].includes(action)
            ? {
                actor: {
                  kind:
                    api.conversationId === this.runtime.main.id
                      ? ("main" as const)
                      : ("agent" as const),
                  sessionId: String(api.conversationId),
                },
              }
            : {}),
          ...(files.length ? { files: workerFileMetadata(files) } : {}),
        },
        files.length ? { body: workerBody(files), signal: AbortSignal.timeout(300_000) } : {},
      );
    } finally {
      if (isLaunch) this.inFlightLaunches.delete(key);
    }
    const text = Array.isArray(result.output)
      ? result.output
          .map((part) => (typeof part === "object" && part && "text" in part ? part.text : ""))
          .join("\n")
      : String(result.output ?? "");
    if (result.isError) {
      if (isLaunch) {
        await this.persist(async () => {
          const entry = this.assignments.get(key);
          if (entry && entry.session === undefined) {
            this.assignments.delete(key);
            await this.saveAssignments();
          }
        });
      }
      throw new Error(text);
    }
    const session = /Session ID: (\d+)/.exec(text)?.[1];
    if (session) {
      const assignment = this.assignments.get(assignmentKey(node, requestId));
      const id = remoteSessionId(node, session);
      if (action === "stop" && api.conversationId !== this.runtime.main.id) {
        const stopped =
          result.details?.originRequestId === requestId &&
          Array.isArray(result.details.stoppedAssignmentIds)
            ? result.details.stoppedAssignmentIds.filter((value) => isValidPeerSessionId(value))
            : [];
        if (stopped.length) {
          const stoppedSet = new Set(stopped);
          await api.commit(async (tx) => {
            const completion = (await tx.doc(WorkerDoc, api.conversationId)).completion;
            if (!completion) return;
            completion.stoppedChildren ??= [];
            for (const assignmentId of stoppedSet) {
              const marker = `${node}:${assignmentId}`;
              if (!completion.stoppedChildren.includes(marker))
                completion.stoppedChildren.push(marker);
            }
            const existing = completion.children?.[id];
            if (typeof existing === "object" && stoppedSet.has(existing.assignmentId)) {
              delete completion.children![id];
            }
          }, _ctx);
        }
      }
      if (assignment) {
        const assignmentId =
          result.details?.originRequestId === requestId &&
          isValidPeerSessionId(result.details.assignmentId)
            ? result.details.assignmentId
            : undefined;
        if (assignment.parentAssignment !== undefined && assignmentId !== undefined) {
          await this.children.recordChild(
            api.conversationId,
            assignment.parentAssignment,
            {
              node,
              sessionId: id,
              assignmentId,
              originRequestId: requestId,
              owned: true,
            },
            _ctx,
          );
        }
        assignment.session = session;
        if (assignmentId !== undefined) assignment.assignmentId = assignmentId;
        await this.persist(() => this.saveAssignments());
        const worker = this.workers.get(id) ?? {
          node,
          session,
          summary: { sessionId: session, workspaceId: args.workspaceId ?? "", status: "running" },
        };
        this.workers.set(id, worker);
        this.follow(worker);
      }
      await api.details({ subagent: { sessionId: id }, conversationId: id }, context);
    }
    let output = text.replace(
      /Session ID: (\d+)/g,
      (_, id: string) => `Session ID: ${remoteSessionId(node, id)}`,
    );
    if (args.action === "list" || args.action === "inspect") {
      const decoded = JSON.parse(text) as {
        sessionId?: string;
        parentId?: string;
        nodeId?: string;
        workers?: RemoteWorkerSummary[];
        latest?: { text: string };
      };
      if (decoded.sessionId) {
        decoded.sessionId = remoteSessionId(node, decoded.sessionId);
        decoded.nodeId = node;
      }
      if (decoded.parentId) decoded.parentId = remoteSessionId(node, decoded.parentId);
      if (decoded.workers)
        decoded.workers = decoded.workers.map((worker) => qualifiedWorker(node, worker));
      if (args.action === "inspect") {
        const presentation = decoded.latest
          ? await this.files.importPresentation(node, result.presentation)
          : undefined;
        if (decoded.latest)
          decoded.latest.text = describePresentation(decoded.latest.text, presentation);
        return {
          output: [{ type: "text" as const, text: JSON.stringify(decoded) }],
          ...(presentation ? { details: { presentation } as unknown as JsonValue } : {}),
        };
      }
      output = JSON.stringify(decoded);
    }
    return { output: [{ type: "text" as const, text: output }] };
  }
  async awaitTarget(sessionId: string, isMain: boolean, api: WorkerCommandContext, ctx: Context) {
    const parsed = parseRemoteSession(sessionId);
    if (!parsed) throw new Error(`Invalid remote session ID: ${sessionId}`);
    const { node, session } = parsed;
    if (
      !isMain &&
      !this.assignments
        .values()
        .some(
          (item) =>
            item.node === node && item.session === session && item.parentId === api.conversationId,
        )
    )
      throw new Error(`Await requires a remote child of this session: ${sessionId}`);
    const result = await this.nodeRequest(
      this.connection(node),
      "node.command",
      {
        requestId: `tool:${api.conversationId}:${api.taskId}:${sessionId}`,
        command: { action: "await", sessionId: session },
      },
      { signal: ctx.abortSignal },
    );
    const text = (result.output as Array<{ text: string }>).map((part) => part.text).join("\n");
    if (result.isError) throw new Error(text);
    if (!result.details?.assignmentId)
      throw new RpcError("FORBIDDEN", "Worker assignment belongs to another origin");
    const origin = result.details.originRequestId;
    const assignment = origin ? this.assignments.get(assignmentKey(node, origin)) : undefined;
    const owned =
      assignment !== undefined &&
      assignment.parentId === api.conversationId &&
      assignment.session === session &&
      assignment.grantId === this.connection(node).grantId;
    if (!isMain && !owned)
      throw new Error(`Await requires a remote child of this session: ${sessionId}`);
    const target: RemoteAwaitTarget = {
      node,
      assignmentId: result.details.assignmentId,
      sessionId,
      owned: isMain || owned,
      ...(owned ? { originRequestId: origin } : {}),
    };
    if (!text.startsWith("Awaiting")) {
      try {
        const assignment = await this.assignment(node, target.assignmentId, ctx.abortSignal);
        if (assignment.status !== "running") target.settled = assignment;
      } catch (error) {
        ctx.abortSignal?.throwIfAborted();
        // A transport failure leaves the pinned result for the durable background wait.
        const failure = remoteAssignmentFailure(error);
        if (failure) target.settled = failure;
      }
    }
    return target;
  }
  private async assignment(node: string, assignmentId: string, signal?: AbortSignal) {
    const { presentation: original, ...result } = await this.nodeRequest(
      this.connection(node),
      "node.assignment",
      { assignmentId },
      { signal },
    );
    const presentation = await this.files.importPresentation(node, original);
    return { ...result, ...(presentation ? { presentation } : {}) };
  }
  waitForAssignment(
    { node, assignmentId }: Pick<RemoteAwaitTarget, "node" | "assignmentId">,
    signal?: AbortSignal,
  ) {
    return waitForRemoteAssignment(
      this.changes,
      node,
      () => this.assignment(node, assignmentId, signal),
      signal,
    );
  }
  async join(
    input: { node: string; session: string; assignmentId: string; parentId: ConversationId },
    signal: AbortSignal,
    waiter?: TaskId,
  ) {
    const result = await this.waitForAssignment(input, signal);
    const parent = (await this.runtime.harness.conversation(input.parentId, context))!;
    signal.throwIfAborted();
    const sessionId = remoteSessionId(input.node, input.session);
    await submitRemoteResult(
      parent,
      remoteResultKey(input.node, input.assignmentId, input.parentId),
      workerResultNotice(sessionId, input.assignmentId, result),
      result.originRequestId ?? waiter,
    );
  }
  private async deliver(worker: WorkerStatus, message: NodeMessage) {
    if (
      message.role !== "custom" ||
      !isOriginDelivery(message, this.connection(worker.node).grantId!)
    )
      return;
    const {
      assignment: origin,
      assignmentId,
      text,
      status,
      failed,
      presentation,
    } = message.data as {
      assignment: { requestId: string; grantId: string };
      assignmentId: string;
      text: string;
      status?: string;
      failed?: boolean;
      presentation?: NodePresentation;
    };
    const assignment = this.assignments.get(assignmentKey(worker.node, origin.requestId));
    if (
      !assignment ||
      assignment.grantId !== origin.grantId ||
      assignment.session !== worker.session
    )
      return;
    const imported = await this.files.importPresentation(worker.node, presentation);
    const parent = await this.runtime.harness.conversation(
      assignment.parentId as ConversationId,
      context,
    );
    if (!parent) throw new Error("Remote assignment parent is missing");
    const sessionId = remoteSessionId(worker.node, worker.session);
    if (message.customType === "batty.remote-report") {
      const content = encodeRuntimeNotice({
        kind: "subagent",
        text: `[subagent ${sessionId} report]\n${describePresentation(text, imported)}`,
        data: {
          subagent: { sessionId },
          ...(imported ? { runtimePresentation: imported } : {}),
        },
      });
      await parent.commit(
        (tx) =>
          submitProgress(
            tx,
            parent,
            origin.requestId,
            `remote:${worker.node}:${worker.session}:${message.id}`,
            content,
            text,
            assignment.parentAssignment,
          ),
        context,
      );
    } else {
      await submitRemoteResult(
        parent,
        remoteResultKey(worker.node, assignmentId, parent.id),
        workerResultNotice(sessionId, assignmentId, {
          status: status ?? (failed ? "failed" : "completed"),
          text,
          presentation: imported,
        }),
        origin.requestId,
        assignment.parentAssignment,
      );
    }
  }
  private deliveryDirectory() {
    return path.join(path.dirname(this.directory), "remote-deliveries");
  }
  private deliveryFileName(worker: Pick<WorkerStatus, "node" | "session">) {
    return remoteDeliveryFileName(worker.node, worker.session);
  }
  private persistDelivery(worker: WorkerStatus, after?: string) {
    return this.persist(async () => {
      await this.write(
        this.deliveryFileName(worker),
        { ...worker, after: after ?? worker.after },
        this.deliveryDirectory(),
      );
      if (after !== undefined) worker.after = after;
    });
  }
  private persist(change: () => Promise<void>) {
    const pending = this.writes.then(change);
    this.writes = pending.catch(() => {});
    return pending;
  }
  private saveAssignments() {
    const index: LocalIndex = {
      assignments: [...this.assignments.values()],
      origins: this.origins,
    };
    return this.write("assignments.json", index);
  }
  private async write(name: string, value: unknown, directory = this.directory) {
    const base = path.resolve(directory);
    const target = path.resolve(base, name);
    if (
      path.dirname(target) !== base ||
      path.basename(target) !== name ||
      name === "." ||
      name === ".."
    )
      throw new Error(`Invalid storage file name: ${name}`);
    const temporary = `${target}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(temporary, target);
  }
  async close() {
    this.stopped = true;
    for (const controller of this.running.values()) controller.abort();
    this.running.clear();
    await this.reverse.close();
    await Promise.allSettled(this.loops);
    await this.writes;
  }
}

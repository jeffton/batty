import { createReadStream } from "node:fs";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { setImmediate as yieldToIO } from "node:timers/promises";
import type { TaskId } from "@earendil-works/pi-durable";
import { RpcError, rpcRegistry, type RpcHandler, type RpcReply } from "../shared/rpc";
import {
  NODE_PROTOCOL_VERSION,
  type NodeInputs,
  type NodeOutputs,
  type NodeEvents,
  type NodeCatalogWorker,
  type NodeFile,
  type NodePresentation,
} from "../shared/node-api";
import {
  exportedFileKey,
  exportNodeMessage,
  exportNodePresentation,
  exportNodeSessionEvent,
  exportNodeState,
  type ExportedFileKey,
} from "./remote-presentation";
export type { NodeCommandInput } from "../shared/node-api";
import type { RemoteConnectionCredentials } from "./remote-access";
import type { RemoteWorkers } from "./remote-workers";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { DeliveryRecord } from "./orchestration-history";
import { OrchestrationDoc, WorkerDoc, type DeliveryInput } from "./orchestration-state";
import { observeSession } from "./session-observer";
import { listSessionSubagents } from "./session-subagents";
import { rpcEvents, splitByteStream } from "../shared/rpc";
import type { TranscriptImages } from "./transcript-images";
import { resolveSentFile } from "./send-files";
import { rpcError } from "./rpc-errors";
import { isOriginDelivery, isValidPeerSessionId } from "./remote-transcript-projection";
import {
  receiveWorkerFileStreams,
  validateWorkerFileMetadata,
  type WorkerFileMetadata,
} from "./worker-files";

const exportedFilesByPeer = new WeakMap<object, Map<string, Set<string>>>();

function serializeExportedFileKey(file: ExportedFileKey): string {
  return JSON.stringify([file.workspaceId, file.sessionId, file.toolCallId, file.fileId]);
}

function recordExportedFile(remotes: object, grantId: string, file: Pick<NodeFile, "downloadUrl">) {
  const key = exportedFileKey(file);
  if (!key) return;
  let grants = exportedFilesByPeer.get(remotes);
  if (!grants) {
    grants = new Map();
    exportedFilesByPeer.set(remotes, grants);
  }
  let allowed = grants.get(grantId);
  if (!allowed) {
    allowed = new Set();
    grants.set(grantId, allowed);
  }
  allowed.add(serializeExportedFileKey(key));
}

function isExportedFileAuthorized(
  remotes: object,
  grantId: string,
  file: ExportedFileKey,
): boolean {
  return (
    exportedFilesByPeer.get(remotes)?.get(grantId)?.has(serializeExportedFileKey(file)) ?? false
  );
}

function clearExportedFiles(remotes: object, grantId: string) {
  exportedFilesByPeer.get(remotes)?.delete(grantId);
}

/** A connection is bound during the authenticated upgrade, never by call payloads. */
export function authorizeNode(remotes: RemoteWorkers, connection: RemoteConnectionCredentials) {
  const current =
    connection.localGrantId && remotes.access.pairedConnection(connection.localGrantId);
  if (
    !current ||
    current.id !== connection.id ||
    current.instanceId !== connection.instanceId ||
    !remotes.access.listGrants().some((grant) => grant.id === connection.localGrantId)
  )
    throw new RpcError("UNAUTHORIZED", "Peer access removed");
  return connection.localGrantId!;
}

export async function unpairPeer(remotes: RemoteWorkers, grantId: string) {
  const connection = remotes.access.pairedConnection(grantId);
  if (!connection) throw new RpcError("UNAUTHORIZED", "Peer access removed");
  clearExportedFiles(remotes, grantId);
  await remotes.access.removeConnection(connection.id);
  remotes.disconnect(connection.id);
  setImmediate(() => remotes.reverse.reconfigure());
}

/** Hashes and image handling stay in worker file admission. */
async function* fileParts(
  metadata: WorkerFileMetadata[],
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
) {
  let index = 0;
  for await (const stream of splitByteStream(
    body,
    metadata.map((file) => file.size),
    signal,
  ))
    yield { fieldname: `file-${index++}`, stream };
}

async function catalog(
  remotes: RemoteWorkers,
  signal: AbortSignal,
  grantId: string,
  ids?: string[],
) {
  const workers: NodeCatalogWorker[] = [];
  let cursor: string | undefined;
  let offset = 0;
  if (ids?.length === 0) return workers;
  do {
    signal.throwIfAborted();
    const limit = 100;
    const result = await remotes.runtime.orchestration.queryWorkers(
      { action: "list", status: "all", limit, cursor },
      {
        ids: ids?.slice(offset, offset + limit),
        grantId,
        latestEntryId: (id) => remotes.runtime.latestEntryId(id),
      },
    );
    const page = JSON.parse(result.output[0]!.text) as {
      workers: NodeCatalogWorker[];
      nextCursor?: string;
    };
    workers.push(...page.workers);
    cursor = page.nextCursor;
    offset += limit;
    if (cursor || (ids && offset < ids.length)) await yieldToIO();
  } while (cursor || (ids && offset < ids.length));
  return workers;
}

/** Native peer domain operations. No owner routes, HTTP dispatcher or caller-supplied credentials. */
export function createNodeRpcHandler(
  remotes: RemoteWorkers,
  connection: RemoteConnectionCredentials,
): RpcHandler {
  const runtime = remotes.runtime;
  const grantId = connection.localGrantId!;
  const recordExport = (file: NodeFile) => {
    authorizeNode(remotes, connection);
    recordExportedFile(remotes, grantId, file);
  };
  // A native worker has no initiating peer. Only an explicit await of the
  // registered worker issues a durable, grant-bound handle for its delivery.
  const nativeHandle = (id: string) => {
    const mac = createHmac("sha256", runtime.config.authSecret)
      .update(JSON.stringify(["native-worker-await", grantId, id]))
      .digest("base64url");
    return `${id}.${mac}`;
  };
  const lookupDelivery = async (id: string) => {
    const task = await runtime.harness.getTask(Number(id) as TaskId<string>, context);
    if (task?.kind !== "batty.delivery") return undefined;
    const origin = (task.input as Pick<DeliveryInput, "remoteAssignment">).remoteAssignment;
    return { task, origin };
  };
  const registry = rpcRegistry<NodeInputs, NodeOutputs, NodeEvents>();
  registry.add("node.identity", async () => ({
    ...remotes.access.identity(),
    grantId,
    protocolVersion: NODE_PROTOCOL_VERSION,
  }));
  registry.add("node.discovery", async () => {
    authorizeNode(remotes, connection);
    return remotes.localDiscovery();
  });
  registry.add("node.models.list", async ({ modelPrefix }) => {
    authorizeNode(remotes, connection);
    return remotes.localModels(modelPrefix);
  });
  registry.add("node.unpair", async () => {
    // Once an authenticated removal is received it cannot be cancelled by
    // the caller immediately revoking its own side of the connection.
    await unpairPeer(remotes, grantId);
    return { ok: true };
  });
  registry.streaming(
    "node.command",
    async (input, call) => {
      const body = input;
      const command = body?.command;
      if (
        !command ||
        typeof body.requestId !== "string" ||
        !body.requestId.trim() ||
        !["run", "resume", "queue", "steer", "stop", "list", "inspect", "await"].includes(
          command.action,
        ) ||
        ("nodeId" in command && command.nodeId) ||
        ("sessionIds" in command && command.sessionIds !== undefined) ||
        ("files" in command && command.files !== undefined) ||
        command.sessionId?.startsWith("remote:") ||
        (input.actor !== undefined &&
          (!["agent", "main"].includes(input.actor?.kind) ||
            typeof input.actor.sessionId !== "string" ||
            !/^\d+$/.test(input.actor.sessionId)))
      )
        throw new RpcError("BAD_INPUT", "Invalid node worker action or requestId");
      let files;
      if (body.files !== undefined) {
        validateWorkerFileMetadata(body.files);
        if (!["run", "queue", "resume", "steer"].includes(command.action) || !call.body)
          throw new RpcError(
            "BAD_INPUT",
            "Worker files require a supported action and binary body",
          );
        files = await receiveWorkerFileStreams(
          { rootDir: runtime.config.sentFilesDir, baseUrl: runtime.config.baseUrl },
          `node:${grantId}:${body.requestId}`,
          body.files,
          fileParts(body.files, call.body, call.signal),
        );
      } else if (call.body) throw new RpcError("BAD_INPUT", "Unexpected worker file body");
      call.signal.throwIfAborted();
      authorizeNode(remotes, connection);
      const result = await runtime.orchestration.nodeCommand(
        grantId,
        body.requestId,
        command,
        files,
        ["run", "resume", "queue", "steer"].includes(command.action)
          ? {
              instanceId: connection.instanceId ?? connection.id,
              label: connection.label,
              ...(input.actor ? { actor: input.actor } : {}),
            }
          : undefined,
      );
      const { details, ...reply } = result;
      authorizeNode(remotes, connection);
      if (command.action === "inspect" && !result.isError) {
        const selected = (details as { presentation?: NodePresentation } | undefined)?.presentation;
        const output = reply.output as [{ text: string }];
        const latest = selected
          ? (JSON.parse(output[0].text) as { latest?: { assignmentId: string } }).latest
          : undefined;
        const delivery = latest && (await lookupDelivery(latest.assignmentId));
        const presentation =
          delivery && (!delivery.origin || delivery.origin.grantId === grantId)
            ? await exportNodePresentation(runtime.config, selected, recordExport)
            : undefined;
        authorizeNode(remotes, connection);
        return { value: { ...reply, presentation } };
      }
      const awaitDetails = details as NodeOutputs["node.command"]["details"];
      if (
        command.action === "await" &&
        awaitDetails?.assignmentId &&
        !awaitDetails.originRequestId
      ) {
        const delivery = await lookupDelivery(awaitDetails.assignmentId);
        authorizeNode(remotes, connection);
        if (!delivery || delivery.origin)
          return { value: { output: reply.output, isError: reply.isError } };
        return {
          value: { ...reply, details: { assignmentId: nativeHandle(awaitDetails.assignmentId) } },
        };
      }
      return {
        value: {
          ...reply,
          ...((awaitDetails?.assignmentId &&
            (command.action === "await" || awaitDetails.originRequestId === body.requestId)) ||
          (command.action === "stop" &&
            awaitDetails?.originRequestId === body.requestId &&
            Array.isArray(awaitDetails.stoppedAssignmentIds))
            ? { details: awaitDetails }
            : {}),
        },
      };
    },
    { body: true },
  );
  registry.add("node.assignment.sessions", async ({ requestIds }) => {
    if (!Array.isArray(requestIds) || requestIds.some((id) => typeof id !== "string"))
      throw new RpcError("BAD_INPUT", "Invalid assignment request IDs");
    const result = await runtime.orchestration.nodeAssignmentSessions(grantId, requestIds);
    authorizeNode(remotes, connection);
    return result;
  });
  registry.add("node.assignment", async (input) => {
    const assignmentId =
      typeof input.assignmentId === "string" &&
      /^(\d+)(?:\.[\w-]{43})?$/.exec(input.assignmentId)?.[1];
    if (!assignmentId) throw new RpcError("BAD_INPUT", "Invalid assignment ID");
    const delivery = await lookupDelivery(assignmentId);
    if (
      !delivery ||
      (delivery.origin
        ? delivery.origin.grantId !== grantId || input.assignmentId !== assignmentId
        : !input.assignmentId.includes(".") || input.assignmentId !== nativeHandle(assignmentId))
    )
      throw new RpcError("NOT_FOUND", "Unknown worker assignment");
    authorizeNode(remotes, connection);
    const { task, origin } = delivery;
    const presentation = await exportNodePresentation(
      runtime.config,
      (await runtime.harness.snapshot(DeliveryRecord, assignmentId, context))?.presentation,
      recordExport,
    );
    authorizeNode(remotes, connection);
    return {
      ...(origin ? { originRequestId: origin.requestId } : {}),
      status: task.state.status === "terminal" ? task.state.outcome.status : "running",
      ...(task.state.status === "terminal"
        ? {
            text:
              task.state.outcome.status === "faulted"
                ? task.state.outcome.error.message
                : task.state.outcome.status === "failed"
                  ? (task.state.outcome.result ?? task.state.outcome.error.message)
                  : task.state.outcome.result,
          }
        : {}),
      presentation,
    };
  });
  registry.streaming("node.file", async (input, call) => {
    const file = input;
    if (
      !file ||
      [file.workspaceId, file.sessionId, file.toolCallId, file.fileId].some(
        (part) =>
          typeof part !== "string" ||
          !part ||
          part === "." ||
          part === ".." ||
          /[/\\\0]/.test(part),
      )
    )
      throw new RpcError("BAD_INPUT", "Invalid file identity");
    authorizeNode(remotes, connection);
    if (!isExportedFileAuthorized(remotes, grantId, file))
      throw new RpcError("FORBIDDEN", "File has not been exported to this peer");
    const resolved = await resolveSentFile({
      rootDir: runtime.config.sentFilesDir,
      workspaceId: file.workspaceId,
      sessionId: file.sessionId,
      toolCallId: file.toolCallId,
      fileId: file.fileId,
    });
    authorizeNode(remotes, connection);
    call.signal.throwIfAborted();
    return {
      value: resolved.descriptor,
      body: Readable.toWeb(createReadStream(resolved.storedPath)) as ReadableStream<Uint8Array>,
    };
  });
  registry.streaming("node.catalog.watch", async (input, call) => {
    return {
      value: null,
      events: rpcEvents(call.signal, (emit, signal, fail) => {
        let dirty = true;
        let forced = true;
        let changed = new Set<string>();
        let registry: Map<string, string> | undefined;
        const summaries = new Map<string, NodeCatalogWorker>();
        let flushing = false;
        const flush = async () => {
          if (flushing || signal.aborted) return;
          flushing = true;
          try {
            while (dirty && !signal.aborted) {
              dirty = false;
              const force = forced;
              forced = false;
              const ids = changed;
              changed = new Set();
              const state = (await runtime.harness.snapshot(OrchestrationDoc, context))!;
              const next = new Map(
                Object.values(state.workers).map(
                  ({ id, workspaceId, active, startedAtMs }) =>
                    [String(id), JSON.stringify([workspaceId, active, startedAtMs])] as const,
                ),
              );
              if (registry) {
                for (const [id, value] of next) if (registry.get(id) !== value) ids.add(id);
                for (const id of registry.keys()) if (!next.has(id)) ids.add(id);
                if (!ids.size && !force) continue;
              }
              const workers = await catalog(
                remotes,
                signal,
                grantId,
                registry ? [...ids] : undefined,
              );
              for (const worker of workers) {
                summaries.set(worker.sessionId, worker);
                ids.delete(worker.sessionId);
              }
              for (const id of ids) summaries.delete(id);
              registry = next;
              if (signal.aborted) return;
              authorizeNode(remotes, connection);
              // The peer upserts summaries. A lost assignment reply can require
              // recovery even when the worker itself did not change.
              await emit({ workers: force || ids.size ? [...summaries.values()] : workers });
            }
          } catch (error) {
            if (!signal.aborted) fail(error);
          } finally {
            flushing = false;
          }
        };
        const observation = runtime.harness.observeCommits({
          advance(publication) {
            for (const change of publication.changes) {
              if (change.type === "document" && change.record.kind === WorkerDoc.definition.kind) {
                changed.add(String(change.conversationId));
                dirty = true;
              } else if (change.type === "task" && change.value.state.status === "terminal") {
                if (change.value.kind === "batty.delivery") {
                  changed.add((change.value.input as { workerId: string }).workerId);
                  dirty = true;
                } else if (change.value.kind === "batty.node-command") {
                  const input = change.value.input as { grantId: string; args: { action: string } };
                  if (
                    input.grantId === grantId &&
                    ["run", "queue", "resume"].includes(input.args.action)
                  ) {
                    forced = true;
                    dirty = true;
                  }
                }
              } else if (
                change.type === "document" &&
                change.record.kind === OrchestrationDoc.definition.kind
              )
                dirty = true;
            }
            if (dirty) queueMicrotask(() => void flush());
          },
          end() {},
        });
        void flush();
        return () => observation.detach();
      }),
    };
  });
  const nativeWorker = async (sessionId: string) => {
    if (!isValidPeerSessionId(sessionId)) throw new RpcError("BAD_INPUT", "Invalid worker ID");
    const conversation = await runtime.conversation(sessionId);
    if (!(await runtime.orchestration.registeredWorker(conversation.id)))
      throw new RpcError("NOT_FOUND", "Unknown worker");
    authorizeNode(remotes, connection);
    return conversation.id;
  };
  registry.add("node.session.subagents", async ({ sessionId }) => {
    const id = await nativeWorker(sessionId);
    const tasks = await listSessionSubagents(runtime, id);
    authorizeNode(remotes, connection);
    return tasks.filter((task) => !task.remote);
  });
  registry.add("node.session.get", async ({ sessionId, after }) => {
    await nativeWorker(sessionId);
    if (after !== undefined && !/^\d+$/.test(after))
      throw new RpcError("BAD_INPUT", "Invalid worker cursor");
    const state = await exportNodeState(
      runtime.config,
      await runtime.state(sessionId, undefined, true, after),
      recordExport,
      grantId,
    );
    authorizeNode(remotes, connection);
    return state;
  });
  registry.add("node.session.messages", async ({ sessionId, before, limit }) => {
    await nativeWorker(sessionId);
    if (before !== undefined && !/^\d+(?::\d+)?$/.test(before))
      throw new RpcError("BAD_INPUT", "Invalid worker cursor");
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 120))
      throw new RpcError("BAD_INPUT", "Invalid worker page limit");
    const page = await runtime.messages(sessionId, before, limit);
    const messages = await Promise.all(
      page.messages.map((message) =>
        exportNodeMessage(runtime.config, message, recordExport, grantId),
      ),
    );
    authorizeNode(remotes, connection);
    return { ...page, messages };
  });
  registry.streaming("node.session.watch", async (input, call) => {
    const { sessionId, after, delivery, includeTasks } = input;
    if (after !== undefined && !/^\d+$/.test(after))
      throw new RpcError("BAD_INPUT", "Invalid worker cursor");
    const conversationId = await nativeWorker(sessionId);
    return {
      value: null,
      events: rpcEvents(call.signal, (emit, signal, fail) => {
        return observeSession(
          runtime,
          conversationId,
          { state: async (state) => state } as TranscriptImages,
          after,
          async (event) => {
            if (signal.aborted) return;
            if (event.type === "orchestration-changed" && !includeTasks) return;
            if (delivery && event.type !== "reset" && event.type !== "error") return;
            if (delivery && event.type === "reset") {
              event.state.messages = event.state.messages.filter((message) =>
                isOriginDelivery(message, grantId),
              );
              event.state.activeAssistant = undefined;
              event.state.activeTools = [];
              event.state.queuedPrompts = [];
            }
            const projected = await exportNodeSessionEvent(
              runtime.config,
              event,
              recordExport,
              grantId,
            );
            if (!projected || signal.aborted) return;
            authorizeNode(remotes, connection);
            await emit(projected);
          },
          signal,
          (error) => {
            if (!signal.aborted) fail(error);
          },
        );
      }),
    };
  });
  return async (operation, input, call): Promise<RpcReply> => {
    authorizeNode(remotes, connection);
    try {
      const handler = registry.operations.get(operation);
      if (!handler) throw new RpcError("FORBIDDEN", `Unknown peer operation: ${operation}`);
      return await handler(input, call);
    } catch (error) {
      throw rpcError(error);
    }
  };
}

/** Concatenation is streaming; metadata stays a separate JSON operation input. */
export function workerBody(files: Array<{ file: { storedPath: string } }>) {
  return Readable.toWeb(
    Readable.from(
      (async function* () {
        for (const file of files) yield* createReadStream(file.file.storedPath);
      })(),
    ),
  ) as ReadableStream<Uint8Array>;
}

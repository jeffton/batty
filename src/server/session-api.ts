import type { UserMessage } from "@earendil-works/pi-ai";
import { LiveDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { RpcError, rpcRegistry, type RpcContext } from "../shared/rpc";
import type {
  OwnerInputs,
  OwnerOutputs,
  OwnerEvents,
  OwnerSessionEvent,
} from "../shared/owner-api";
import type { OwnerRpcServices } from "./owner-rpc";
import { Runtime, context } from "./runtime";
import { retainInput } from "./input-receipts";
import { readAttachmentText } from "@/shared/message-attachments";
import { ANTIGRAVITY, ANTIGRAVITY_DISABLED } from "./external-models";
import { listSessionSubagents } from "./session-subagents";
import {
  attachmentFailureText,
  resolveMessageAttachments,
  type PresentedUserText,
} from "./message-presentation";
import { decodeRuntimeNotice } from "./runtime-notices";
import { preparePromptFiles, type UploadedFile } from "./uploads";
import { parseRemoteSession } from "./remote-workers";
import { observeSession } from "./session-observer";
import { observeAppStatus } from "./app-status-stream";
import { rpcEvents, splitByteStream } from "../shared/rpc";

function badInput(message: string): never {
  throw new RpcError("BAD_INPUT", message);
}

/** File metadata is sent once, followed by exactly the concatenated file bytes. */
async function promptFiles(
  metadata: OwnerInputs["main.submit"]["files"],
  rpc: RpcContext,
): Promise<UploadedFile[]> {
  if (!Array.isArray(metadata)) badInput("Invalid file metadata");
  for (const file of metadata) {
    if (
      typeof file.name !== "string" ||
      typeof file.type !== "string" ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > 100 * 1024 * 1024
    )
      badInput("Invalid uploaded file");
  }
  if (!metadata.length && !rpc.body) return [];
  if (!rpc.body) badInput("Missing uploaded bytes");
  const result: UploadedFile[] = [];
  let index = 0;
  for await (const bytes of splitByteStream(
    rpc.body,
    metadata.map((file) => file.size),
    rpc.signal,
  )) {
    const file = metadata[index++]!;
    const data = Buffer.alloc(file.size);
    let offset = 0;
    for await (const chunk of bytes) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    result.push({ filename: file.name, mimetype: file.type, data });
  }
  return result;
}

/** Session operations composed into the owner's native RPC allowlist. */
export function createSessionOperations(
  runtime: Runtime,
  services: Pick<OwnerRpcServices, "transcriptImages"> & Partial<OwnerRpcServices>,
) {
  const { config } = runtime;
  const { transcriptImages: images, webPush } = services;
  const { operations, add, streaming } = rpcRegistry<OwnerInputs, OwnerOutputs, OwnerEvents>();
  add("session.get", async (input, rpc) => {
    const state = parseRemoteSession(input.sessionId)
      ? await runtime.remotes.state(input.sessionId, input.after, rpc.signal)
      : await runtime.state(input.sessionId, undefined, true, input.after);
    return images.state(state);
  });
  add("session.messages", async (input, rpc) => {
    const page = parseRemoteSession(input.sessionId)
      ? await runtime.remotes.messages(input.sessionId, input.before, input.limit, rpc.signal)
      : await runtime.messages(input.sessionId, input.before, input.limit);
    return { ...page, messages: await images.messages(page.messages) };
  });
  add("session.resources", async ({ sessionId }) => {
    const agent = await (await runtime.conversation(sessionId)).agent(context);
    return {
      skills: (await runtime.resources.sessionSkills(agent.cwd ?? config.selfPath)).map(
        ({ name, description, filePath }) => ({ name, description, filePath }),
      ),
      tools: agent.tools.map(({ name, description }) => ({ name, description })),
    };
  });
  add("session.subagents", async ({ sessionId }, rpc) => {
    const remote = parseRemoteSession(sessionId);
    if (remote) {
      const { value } = await runtime.remotes.requestNode(
        runtime.remotes.connection(remote.node),
        "node.session.subagents",
        { sessionId: remote.session },
        { signal: rpc.signal },
      );
      return value.map((worker) => ({
        ...worker,
        sessionId: `remote:${remote.node}:${worker.sessionId}`,
        sessionPath: `remote:${remote.node}:${worker.sessionId}`,
        parentSessionId: sessionId,
        workspaceId: `${remote.node}/${worker.workspaceId}`,
        remote: { nodeId: remote.node, connectionState: "online" as const, status: "running" },
      }));
    }
    const conversation = await runtime.conversation(sessionId);
    return listSessionSubagents(runtime, conversation.id);
  });
  add("session.stop", async ({ sessionId }) => {
    if (parseRemoteSession(sessionId)) await runtime.remotes.stop(sessionId);
    else await runtime.orchestration.stopWorker(sessionId);
    return { ok: true as const };
  });
  streaming("session.watch", async ({ sessionId, after }, rpc) => {
    if (parseRemoteSession(sessionId)) {
      return {
        value: {},
        events: await runtime.remotes.watch(sessionId, after, rpc.signal, (state) =>
          images.state(state),
        ),
      };
    }
    const conversation = await runtime.conversation(sessionId);
    const main = conversation.id === runtime.main.id;
    return {
      value: {},
      events: rpcEvents<OwnerSessionEvent>(rpc.signal, (emit, signal) => {
        const stopSession = observeSession(
          runtime,
          conversation.id,
          images,
          after,
          emit,
          signal,
          console.error,
        );
        const stopStatus =
          main && services.buildId
            ? observeAppStatus(runtime, services.buildId, emit, signal, console.error)
            : undefined;
        const stopWellbeing =
          main && services.buildId && webPush
            ? webPush.wellbeing.subscribe((status) => {
                void emit({ type: "wellbeing", status });
              })
            : undefined;
        const stopForeground =
          main && webPush
            ? webPush.foreground.connect((...[type, data]) => {
                if (type === "push-client") void emit({ type, ...data });
                else void emit({ type, ...data });
              })
            : undefined;
        return () => {
          stopSession();
          stopStatus?.();
          stopWellbeing?.();
          stopForeground?.();
        };
      }),
    };
  });
  add(
    "main.submit",
    async (input, rpc) => {
      if (
        !["prompt", "steer"].includes(input.kind) ||
        typeof input.text !== "string" ||
        (input.clientMessageId !== undefined &&
          (typeof input.clientMessageId !== "string" ||
            !input.clientMessageId ||
            !input.clientMessageId.isWellFormed() ||
            input.clientMessageId.includes("\0") ||
            /^(?:batty-|remote:|remote-result:)/.test(input.clientMessageId)))
      )
        badInput("Invalid prompt");
      if (input.correlationId && /^[a-f0-9-]{36}$/.test(input.correlationId))
        services.logSubmission?.(input.correlationId);
      if (config.defaultProvider === ANTIGRAVITY && config.antigravityEnabled === false)
        badInput(`${ANTIGRAVITY_DISABLED}. Select a different main model or re-enable it.`);
      const parsed = readAttachmentText(input.text);
      if (decodeRuntimeNotice(input.text) || decodeRuntimeNotice(parsed.text))
        badInput("Reserved runtime notice");
      const selected = await resolveMessageAttachments(parsed, (selection) =>
        runtime.resolveAttachments(runtime.main.id, selection),
      );
      if (selected.failures.length) badInput(attachmentFailureText(selected.failures));
      const files = await promptFiles(input.files, rpc);
      rpc.signal.throwIfAborted();
      const hasSelected = Object.keys(selected.presentation).length > 0;
      if (!parsed.text.trim() && !files.length && !hasSelected) badInput("Missing message");
      const attachments = await preparePromptFiles(
        config.uploadsDir,
        String(runtime.main.id),
        files,
        config.baseUrl,
      );
      const wasBusy = Boolean(
        (await runtime.harness.snapshot(LiveDoc, runtime.main.id, context))?.run,
      );
      const text: PresentedUserText = {
        type: "text",
        text: [parsed.text, attachments.text].filter(Boolean).join("\n\n"),
        ...(hasSelected ? { battyPresentation: selected.presentation } : {}),
      };
      const content: UserMessage["content"] = [text, ...attachments.images];
      await runtime.useDefaultModel();
      rpc.signal.throwIfAborted();
      const submission = await runtime.main.submit(
        {
          type: "input",
          content,
          requestId: input.clientMessageId,
          whenBusy: input.kind === "steer" ? "steer" : "followUp",
        },
        context,
      );
      await retainInput(runtime.main, submission.id, content, input.clientMessageId);
      return {
        disposition: wasBusy ? ("queued" as const) : ("started" as const),
        submissionId: String(submission.id),
        sessionId: String(runtime.main.id),
      };
    },
    { body: true },
  );
  add("main.rewind", async ({ after, through }) => {
    await runtime.memory.rewind({ after, through }, context);
    return { ok: true as const };
  });
  add("main.exclude-ranges", async ({ ranges }) => {
    const result = await runtime.memory.excludeRanges(ranges, context);
    return { ok: true as const, ...result };
  });
  add("main.stop", async () => {
    await runtime.tools.stopMain(runtime.main, context);
    return { ok: true as const };
  });
  add("main.queue.remove", async ({ index }) => {
    await runtime.harness.abortSubmission(Number(index) as SubmissionId, context, runtime.main.id);
    return runtime.state();
  });
  return operations;
}

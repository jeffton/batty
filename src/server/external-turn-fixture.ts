import { mkdtemp, rm } from "node:fs/promises";
import { storageRoot } from "./test-storage";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  Harness,
  type Conversation,
  type ExternalTurnRunner,
  type Extension,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createOrchestration } from "./orchestration";
import { cleanup } from "./test-cleanup";

export const model = { provider: "antigravity", modelId: "test-model" };
export const image = { type: "image", data: "aA==", mimeType: "image/png" } as const;

export async function fixture(
  run: ExternalTurnRunner["run"],
  extensions: readonly Extension[] = [],
  withOrchestration = false,
  restartOnImage?: true,
  replay?: Pick<ExternalTurnRunner, "replayable" | "resumeAfterImage" | "cleanup"> & {
    restartLimit?: number;
  },
) {
  const directory = await mkdtemp(join(storageRoot, "batty-external-turn-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const registry = createRegistry();
  for (const extension of extensions) registry.install(extension);
  const errors: unknown[] = [];
  const orchestration = withOrchestration
    ? createOrchestration({
        onError: (error) => {
          errors.push(error);
        },
        workspaces: [
          {
            id: "external",
            path: directory,
            label: "External",
            kind: "workspace",
            isPinned: false,
            isAssistant: true,
          },
        ],
      })
    : undefined;
  if (orchestration) registry.install(orchestration.extension);
  const faux = fauxProvider({ models: [{ id: "native" }] });
  faux.setResponses([fauxAssistantMessage("Native Pi answer")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const open = async () => {
    const harness = await Harness.open(
      await openNodeSqliteStorage(join(directory, "session.sqlite")),
      {
        registry,
        models,
        externalTurn: {
          matches: (selected) => selected.provider === model.provider,
          run,
          restartOnImage,
          replayable: replay?.replayable,
          resumeAfterImage: replay?.resumeAfterImage,
          cleanup: replay?.cleanup,
        },
        settings: {
          retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
          progress: { partialIntervalMs: 1 },
          ...(replay?.restartLimit === undefined ? {} : { restartLimit: replay.restartLimit }),
        },
      },
      context,
    );
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      orchestration?.close();
      await harness.close(context);
    };
    cleanup.push(close);
    const main = await harness.root(context, {
      agent: { model, cwd: directory, instructions: "External instructions" },
    });
    await orchestration?.bind(harness, main);
    return { harness, main, close };
  };
  return { open, directory, errors };
}

export async function submit(conversation: Conversation, content: string) {
  return conversation.submit({ type: "input", content }, context);
}

export function stopWhenAborted(signal: AbortSignal) {
  return delay(60_000, undefined, { signal, ref: false });
}

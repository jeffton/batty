import {
  clampThinkingLevel,
  type Api,
  type Model,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  defineExtension,
  GenerationTask,
  hook,
  type ConversationId,
} from "@earendil-works/pi-durable";
import {
  ANTIGRAVITY,
  antigravityThinkingLevel,
  presentedThinkingLevel,
} from "./antigravity-effort";
import { getMemoryModel } from "./memory-model";

export type MainFallbackTarget = {
  model: { provider: string; modelId: string };
  thinkingLevel: ModelThinkingLevel;
};

export function createMainModelFallback(
  mainId: () => ConversationId,
  selected: () => string | undefined,
  resolve: (
    models: Models,
    id: string,
    thinkingLevel: ModelThinkingLevel,
  ) => MainFallbackTarget | undefined | Promise<MainFallbackTarget | undefined> = (
    models,
    id,
    thinkingLevel,
  ) => {
    const alternate = getMemoryModel(models, id);
    return alternate
      ? {
          model: { provider: alternate.provider, modelId: alternate.id },
          thinkingLevel: clampThinkingLevel(alternate, thinkingLevel),
        }
      : undefined;
  },
) {
  return defineExtension({
    name: "batty.main-model-fallback",
    hooks: [
      hook(GenerationTask, {
        onModelFailure: async ({ message, model, thinkingLevel }, api) => {
          if (api.conversationId !== mainId() || message.stopReason !== "error") return;
          const preference = selected();
          if (!preference || preference === `${model.provider}/${model.modelId}`) return;
          const effort = (presentedThinkingLevel(model.provider, thinkingLevel) ??
            "off") as ModelThinkingLevel;
          const target = await resolve(api.models, preference, effort);
          if (!target) {
            console.error(`Main fallback model unavailable: ${preference}`);
            return;
          }
          return target;
        },
      }),
    ],
  });
}

export async function resolveConfiguredMainFallback(
  id: string,
  effort: ModelThinkingLevel,
  resolvePhysical: (id: string) => Model<Api> | undefined,
  antigravity?: {
    enabled: () => boolean;
    find: (id: string) => Promise<{ thinkingLevels: string[] } | undefined>;
  },
): Promise<MainFallbackTarget | undefined> {
  if (id.startsWith(`${ANTIGRAVITY}/`)) {
    if (!antigravity?.enabled()) return;
    const option = await antigravity.find(id);
    if (!option) return;
    const matched = effort !== "off" && option.thinkingLevels.includes(effort) ? effort : undefined;
    return {
      model: { provider: ANTIGRAVITY, modelId: id.slice(ANTIGRAVITY.length + 1) },
      thinkingLevel: antigravityThinkingLevel(matched),
    };
  }
  const alternate = resolvePhysical(id);
  if (!alternate) return;
  return {
    model: { provider: alternate.provider, modelId: alternate.id },
    thinkingLevel: clampThinkingLevel(alternate, effort),
  };
}

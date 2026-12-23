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
import {
  DEFAULT_MAIN_THINKING_LEVEL,
  DEFAULT_THINKING_LEVELS,
  type DefaultThinkingLevel,
} from "./options";

export type MainFallbackPreference = {
  model: string;
  thinkingLevel?: string;
};

export type MainFallbackTarget = {
  model: { provider: string; modelId: string };
  thinkingLevel: ModelThinkingLevel;
};

export function resolveNativeMainFallbackEffort(
  explicit: string | undefined,
  primaryEffort: string | undefined,
): ModelThinkingLevel {
  if (explicit !== undefined) return explicit as ModelThinkingLevel;
  return (
    primaryEffort && DEFAULT_THINKING_LEVELS.includes(primaryEffort as DefaultThinkingLevel)
      ? primaryEffort
      : DEFAULT_MAIN_THINKING_LEVEL
  ) as ModelThinkingLevel;
}

export function createMainModelFallback(
  mainId: () => ConversationId,
  selected: () => MainFallbackPreference | undefined,
  resolve: (
    models: Models,
    preference: MainFallbackPreference,
    primaryEffort: string | undefined,
  ) => MainFallbackTarget | undefined | Promise<MainFallbackTarget | undefined> = (
    models,
    preference,
    primaryEffort,
  ) => {
    const alternate = getMemoryModel(models, preference.model);
    return alternate
      ? {
          model: { provider: alternate.provider, modelId: alternate.id },
          thinkingLevel: clampThinkingLevel(
            alternate,
            resolveNativeMainFallbackEffort(preference.thinkingLevel, primaryEffort),
          ),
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
          if (!preference || preference.model === `${model.provider}/${model.modelId}`) return;
          const primaryEffort = presentedThinkingLevel(model.provider, thinkingLevel);
          const target = await resolve(api.models, preference, primaryEffort);
          if (!target) {
            console.error(`Main fallback model unavailable: ${preference.model}`);
            return;
          }
          return target;
        },
      }),
    ],
  });
}

export async function resolveConfiguredMainFallback(
  preference: MainFallbackPreference,
  primaryEffort: string | undefined,
  resolvePhysical: (id: string) => Model<Api> | undefined,
  antigravity?: {
    enabled: () => boolean;
    find: (id: string) => Promise<{ thinkingLevels: string[] } | undefined>;
  },
): Promise<MainFallbackTarget | undefined> {
  const { model: id, thinkingLevel } = preference;
  if (id.startsWith(`${ANTIGRAVITY}/`)) {
    if (!antigravity?.enabled()) return;
    const option = await antigravity.find(id);
    if (!option) return;
    const matched =
      thinkingLevel !== undefined
        ? option.thinkingLevels.includes(thinkingLevel)
          ? thinkingLevel
          : undefined
        : primaryEffort !== undefined &&
            primaryEffort !== "off" &&
            option.thinkingLevels.includes(primaryEffort)
          ? primaryEffort
          : undefined;
    return {
      model: { provider: ANTIGRAVITY, modelId: id.slice(ANTIGRAVITY.length + 1) },
      thinkingLevel: antigravityThinkingLevel(matched),
    };
  }
  const alternate = resolvePhysical(id);
  if (!alternate) return;
  return {
    model: { provider: alternate.provider, modelId: alternate.id },
    thinkingLevel: clampThinkingLevel(
      alternate,
      resolveNativeMainFallbackEffort(thinkingLevel, primaryEffort),
    ),
  };
}

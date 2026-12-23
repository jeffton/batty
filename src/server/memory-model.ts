import {
  clampThinkingLevel,
  type Api,
  type Model,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";

export type MemoryModelRef = string | { provider: string; modelId: string };

export function getMemoryModel(models: Pick<Models, "getModel">, ref: MemoryModelRef) {
  if (typeof ref !== "string") return models.getModel(ref.provider, ref.modelId);
  const slash = ref.indexOf("/");
  if (slash < 1) return;
  return models.getModel(ref.slice(0, slash), ref.slice(slash + 1));
}

export function clampMemoryThinkingLevel(model: Model<Api>, preference: string) {
  return clampThinkingLevel(model, preference as ModelThinkingLevel);
}

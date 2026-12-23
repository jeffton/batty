import {
  clampThinkingLevel,
  type Api,
  type Model,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { ANTIGRAVITY } from "./antigravity-effort";

export type MemoryModelRef = string | { provider: string; modelId: string };

export function formatMemoryModelRef(ref: MemoryModelRef) {
  return typeof ref === "string" ? ref : `${ref.provider}/${ref.modelId}`;
}

export function parseAntigravityMemoryRef(ref: MemoryModelRef): string | undefined {
  if (typeof ref !== "string")
    return ref.provider === ANTIGRAVITY && ref.modelId ? ref.modelId : undefined;
  if (!ref.startsWith(`${ANTIGRAVITY}/`)) return undefined;
  const modelId = ref.slice(ANTIGRAVITY.length + 1);
  return modelId.trim() ? modelId : undefined;
}

export function getMemoryModel(models: Pick<Models, "getModel">, ref: MemoryModelRef) {
  if (typeof ref !== "string") return models.getModel(ref.provider, ref.modelId);
  const slash = ref.indexOf("/");
  if (slash < 1) return;
  return models.getModel(ref.slice(0, slash), ref.slice(slash + 1));
}

export function clampMemoryThinkingLevel(model: Model<Api>, preference: string) {
  return clampThinkingLevel(model, preference as ModelThinkingLevel);
}

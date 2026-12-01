import { access, constants } from "node:fs/promises";
import path from "node:path";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { ModelOption } from "@/shared/types";

const neonLevels = ["low", "medium", "high", "xhigh"] as const;
export const ANTIGRAVITY = "antigravity";
export const NEON_ADMISSION_WINDOW = 512 * 1024;

export function neonModel(ref?: ModelRef) {
  if (ref?.provider !== ANTIGRAVITY) return;
  const level = neonLevels.find((level) => ref.modelId === `gemini-4-neon-${level}`);
  if (!level) throw new Error(`Unsupported Antigravity model: ${ref.modelId}`);
  return {
    id: ref.modelId,
    provider: ANTIGRAVITY,
    level,
    name: `Gemini 4 Neon (${level === "xhigh" ? "Extra High" : level[0]!.toUpperCase() + level.slice(1)})`,
  };
}

export async function listExternalModels(): Promise<ModelOption[]> {
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  try {
    await Promise.any(
      (process.env.PATH ?? "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((dir) => access(path.join(dir, name), constants.X_OK)),
    );
  } catch {
    return [];
  }
  return neonLevels.map((level) => {
    const model = neonModel({ provider: ANTIGRAVITY, modelId: `gemini-4-neon-${level}` })!;
    return {
      id: `${ANTIGRAVITY}/${model.id}`,
      label: `${model.name} · Antigravity CLI`,
      provider: ANTIGRAVITY,
      reasoning: true,
      thinkingLevels: [level],
      supportsImages: true,
      agentOnly: true,
    };
  });
}

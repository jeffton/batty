import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export const ANTIGRAVITY = "antigravity";

const prefix = "agy:";

export function isAntigravityModel(id: string | undefined) {
  return id?.startsWith(`${ANTIGRAVITY}/`) === true;
}

export function packAntigravityEffort(effort: string | undefined) {
  return effort === undefined ? undefined : `${prefix}${effort}`;
}

export function antigravityEffort(level: string | undefined) {
  return level?.startsWith(prefix) ? level.slice(prefix.length) : undefined;
}

export function presentedThinkingLevel(provider: string | undefined, level: string | undefined) {
  return provider === ANTIGRAVITY ? antigravityEffort(level) : level;
}

export function antigravityThinkingLevel(effort: string | undefined): ModelThinkingLevel {
  return (packAntigravityEffort(effort) ?? "off") as ModelThinkingLevel;
}

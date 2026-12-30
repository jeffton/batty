import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { ANTIGRAVITY, antigravityEffort, antigravityThinkingLevel } from "./antigravity-effort";
import type { AgentMonitorFallback } from "./orchestration-state";
import { DEFAULT_THINKING_LEVELS } from "./options";

const effortOrder: readonly string[] = DEFAULT_THINKING_LEVELS;

export function inheritedMonitorEffort(
  agent: { model?: { provider: string } | null; thinkingLevel?: ModelThinkingLevel },
  fallback: AgentMonitorFallback,
): ModelThinkingLevel | null {
  const effort =
    agent.model?.provider === ANTIGRAVITY
      ? antigravityEffort(agent.thinkingLevel)
      : (agent.thinkingLevel ?? "off");
  if (effort === undefined) return null;
  const selected = closestEffort(effort, fallback.thinkingLevels);
  if (selected === undefined) return null;
  return fallback.model.provider === ANTIGRAVITY
    ? antigravityThinkingLevel(selected)
    : (selected as ModelThinkingLevel);
}

function closestEffort(effort: string, supported: readonly string[]): string | undefined {
  if (supported.includes(effort)) return effort;
  // Opaque provider-specific levels can only be matched by name.
  const rank = effortOrder.indexOf(effort);
  if (rank < 0) return undefined;
  let closest: string | undefined;
  let distance = Infinity;
  for (const [index, candidate] of effortOrder.entries()) {
    const delta = Math.abs(index - rank);
    if (delta < distance && supported.includes(candidate)) {
      closest = candidate;
      distance = delta;
    }
  }
  return closest;
}

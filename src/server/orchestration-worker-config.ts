import {
  AgentDoc,
  defineDoc,
  type AgentChange,
  type Cursor,
  type Harness,
} from "@earendil-works/pi-durable";
import { ANTIGRAVITY, antigravityThinkingLevel } from "./antigravity-effort";
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { readToolOutput } from "./tool-output-pages";

const WorkerToolMigration = defineDoc<{ complete: boolean }>({
  kind: "batty.migration.worker-tools-v1",
  version: 1,
  scope: "session",
  checkpointWhen: () => true,
  initial: () => ({ complete: false }),
});

export async function migrateWorkerToolAllowlists(harness: Harness, context: Context) {
  if ((await harness.snapshot(WorkerToolMigration, context))?.complete) return;

  const publicTools = ["memory_search", "memory_zoom", readToolOutput];
  let cursor: Cursor | undefined;
  do {
    cursor = await harness.commit(async (tx) => {
      const page = await tx.scanConversations({}, 100, cursor);
      for (const conversation of page.items) {
        const agent = await tx.doc(AgentDoc, conversation.id);
        if (!Array.isArray(agent.tools)) continue;
        for (const name of publicTools) {
          if (!agent.tools.includes(name)) agent.tools.push(name);
        }
      }
      if (page.next === undefined) (await tx.doc(WorkerToolMigration)).complete = true;
      return page.next;
    }, context);
  } while (cursor !== undefined);
}

export function modelChange(
  model?: string,
  effort?: string,
  inheritedProvider?: string,
): AgentChange {
  const change: AgentChange = {};
  if (model) {
    const slash = model.indexOf("/");
    if (slash < 1 || !model.slice(slash + 1).trim())
      throw new Error("Model must be provider/modelId");
    (change as { model: { provider: string; modelId: string } }).model = {
      provider: model.slice(0, slash),
      modelId: model.slice(slash + 1),
    };
  }
  if ((change.model?.provider ?? inheritedProvider) === ANTIGRAVITY) {
    if (model || effort !== undefined)
      return { ...change, thinkingLevel: antigravityThinkingLevel(effort) };
  } else if (model && inheritedProvider === ANTIGRAVITY && effort === undefined) {
    return { ...change, thinkingLevel: "off" };
  }
  if (effort !== undefined) {
    if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effort))
      throw new Error(`Invalid thinking level: ${effort}`);
    (change as { thinkingLevel: ModelThinkingLevel }).thinkingLevel = effort as ModelThinkingLevel;
  }
  return change;
}

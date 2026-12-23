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
import { readToolOutput } from "./tool-output-format";
import { WorkerDoc } from "./orchestration-state";
import { battyPiToolNamesForPlatform } from "../shared/pi-tools";

const generatedExtensions = [
  "batty-tools",
  "batty-orchestration",
  "batty-optchat",
  "batty-resources",
];
const generatedWorkerTools = [
  ...battyPiToolNamesForPlatform(process.platform),
  "web_search",
  "browser",
  "sites",
  "import_files",
  "codemode",
  readToolOutput,
  "subagent",
  "cron",
  "memory_zoom",
  "memory_search",
  "batty_codemode_safe",
  "batty_codemode_unsafe",
];

const WorkerToolMigration = defineDoc<{ complete: boolean; native?: boolean }>({
  kind: "batty.migration.worker-tools-v1",
  version: 1,
  scope: "session",
  checkpointWhen: () => true,
  initial: () => ({ complete: false }),
});

export async function migrateWorkerToolAllowlists(harness: Harness, context: Context) {
  const prior = await harness.snapshot(WorkerToolMigration, context);
  if (prior?.native) return;

  const publicTools = ["memory_search", "memory_zoom", readToolOutput];
  let cursor: Cursor | undefined;
  do {
    cursor = await harness.commit(async (tx) => {
      const page = await tx.scanConversations({}, 100, cursor);
      for (const conversation of page.items) {
        const agent = await tx.doc(AgentDoc, conversation.id);
        if (!Array.isArray(agent.tools)) continue;
        // The adapter markers alone also occurred on restricted lists. Only the complete
        // generated worker catalog represented unrestricted access, including lazy MCP.
        const { tools, extensions } = agent;
        if (
          Array.isArray(extensions) &&
          extensions.length === generatedExtensions.length &&
          generatedExtensions.every((name) => extensions.includes(name)) &&
          tools.length === generatedWorkerTools.length &&
          generatedWorkerTools.every((name) => tools.includes(name)) &&
          (await tx.doc(WorkerDoc, conversation.id)).isSubagent
        ) {
          delete agent.tools;
        } else if (!prior?.complete) {
          for (const name of publicTools) {
            if (!tools.includes(name)) tools.push(name);
          }
        }
      }
      if (page.next === undefined) {
        const migration = await tx.doc(WorkerToolMigration);
        migration.complete = true;
        migration.native = true;
      }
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

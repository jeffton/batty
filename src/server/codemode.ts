import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  defineDoc,
  NestedCallDoc,
  type Agent,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  createCodemodeExtension,
  type CodemodeToolDetails,
} from "@earendil-works/pi-durable/codemode";

export const CodemodeStore = defineDoc<{ values: Record<string, JsonValue> }>({
  kind: "batty.codemode-store",
  checkpointWhen: () => false,
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({ values: {} }),
});

function image(value: JsonValue): value is JsonValue & ImageContent {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && value.type === "image"
  );
}

// The same native receipts exist on first completion and when Pi returns an already committed
// script result after a restart. No image bytes, UI metadata or turn controls cross QuickJS.
async function present(
  result: ToolExecutionResult,
  api: ToolExecutionApi,
  ctx: Context,
): Promise<ToolExecutionResult> {
  if (!result.details) return result;
  const details = result.details as CodemodeToolDetails;
  const images: ImageContent[] = [];
  const battyFileChanges: JsonValue[] = [];
  let control: ToolExecutionResult["control"];
  const calls = [];
  for (const row of details.calls) {
    const key = `c${row.id}`;
    const nested = (await api.snapshot(NestedCallDoc, api.taskId, key, ctx))?.result;
    const metadata = nested?.details;
    const fields =
      metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
    if (Array.isArray(fields.battyFileChanges)) battyFileChanges.push(...fields.battyFileChanges);
    if (nested?.control) control = nested.control;
    if ((row.name === "read" || row.name === "memory_zoom") && nested && !nested.isError) {
      const value = nested.structuredOutput;
      if (Array.isArray(value)) images.push(...value.filter(image));
      else if (value && image(value)) images.push(value);
    }
    calls.push({
      ...fields,
      ...row,
      id: `${api.callId}/${key}`,
      args: row.args || "undefined",
      details: metadata ?? null,
    });
  }
  return {
    ...result,
    output: [...(result.output ?? []), ...images],
    details: { ...details, calls, ...(battyFileChanges.length ? { battyFileChanges } : {}) },
    ...(control ? { control } : {}),
  };
}

export function createCodemode(agent: (api: ToolExecutionApi, ctx: Context) => Promise<Agent>) {
  const workers = new Set<Promise<void>>();
  const sandbox = new CodemodeSandbox({
    memoryLimitBytes: 256 * 1024 * 1024,
    onWorkerStarted: (exit) => {
      workers.add(exit);
      void exit.then(() => workers.delete(exit));
    },
  });
  const native = createCodemodeExtension({
    sandbox,
    models: false,
    timeoutMs: 300_000,
    storeDoc: CodemodeStore,
    compact: true,
  }).tools![0]!;
  const tool: ToolRegistration = {
    ...native,
    description: `${native.description}\nQuickJS has no Node, network, filesystem, or timers. ALL_TOOLS lists callable tool names.`,
    executionMode: "sequential",
    execute: async (args, api, ctx) => {
      const catalog = await agent(api, ctx);
      ctx.abortSignal?.throwIfAborted();
      const result = await native.execute(args, { ...api, agent: async () => catalog }, ctx);
      return result.kind === undefined ? present(result, api, ctx) : result;
    },
  };
  return {
    tool,
    async close() {
      await sandbox.close();
      await Promise.all(workers);
    },
  };
}

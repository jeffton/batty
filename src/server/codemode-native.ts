import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { withAbortSignal } from "@earendil-works/chord/context";
import {
  defineTool,
  AgentDoc,
  type Harness,
  type JsonObject,
  type NestedToolCall,
  type NestedToolExecutionResult,
  type Cursor,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { Compile } from "typebox/compile";
import { Type } from "typebox";
import type { McpService } from "./mcp-service";

export type CodemodeResult = { result: ToolExecutionResult; structured: JsonValue | null };
export function toolReplayPolicy(tool: ToolRegistration, args: unknown) {
  return tool.replayForArguments?.(args) ?? tool.replay ?? "unsafe";
}

export const codemodeAdapterName = (replay: "safe" | "unsafe") => `batty_codemode_${replay}`;

// Persisted worker allowlists predate caller-only adapters. Keep their public tools unchanged.
export async function enableCodemodeAdapters(harness: Harness, ctx: Context) {
  let cursor: Cursor | undefined;
  do {
    cursor = await harness.commit(async (tx) => {
      const page = await tx.scanConversations({}, 100, cursor);
      for (const conversation of page.items) {
        const agent = await tx.doc(AgentDoc, conversation.id);
        if (!Array.isArray(agent.tools) || !agent.tools.includes("codemode")) continue;
        for (const replay of ["safe", "unsafe"] as const) {
          const name = codemodeAdapterName(replay);
          if (!agent.tools.includes(name)) agent.tools.push(name);
        }
      }
      return page.next;
    }, ctx);
  } while (cursor !== undefined);
}

/** Native nested receipts retire with their caller; the envelope preserves Batty's program contract. */
export function createCodemodeAdapters(
  resolve: (api: ToolExecutionApi, ctx: Context) => Promise<ToolRegistration[]>,
  mcp: McpService,
) {
  return (["safe", "unsafe"] as const).map((replay) =>
    defineTool({
      name: codemodeAdapterName(replay),
      description: "Internal codemode result adapter",
      callers: ["tools"],
      replay,
      parameters: Type.Object({ name: Type.String(), args: Type.Any() }),
      structuredOutputSchema: Type.Any(),
      execute: async ({ name, args }, api, ctx) => {
        ctx.abortSignal?.throwIfAborted();
        const tool = (await resolve(api, ctx)).find((tool) => tool.name === name);
        ctx.abortSignal?.throwIfAborted();
        if (!tool || name === "codemode" || name.startsWith("batty_codemode_"))
          throw new Error(`Unknown nested tool: ${name}`);
        const validator = Compile(tool.parameters);
        if (!validator.Check(args)) throw new Error(`Invalid arguments for ${name}`);
        if (toolReplayPolicy(tool, args) !== replay)
          throw new Error(`Nested tool ${name} replay policy changed`);
        let output = "";
        const diagnostics: import("@earendil-works/pi-durable").ToolDiagnostic[] = [];
        let details: JsonValue | undefined;
        function executeTool(
          name: string,
          args: JsonObject,
          context: Context,
          options?: { key?: string; progress?: boolean; wait?: true },
        ): Promise<NestedToolExecutionResult>;
        function executeTool(
          name: string,
          args: JsonObject,
          context: Context,
          options: { key?: string; progress?: boolean; wait: false },
        ): Promise<NestedToolCall>;
        async function executeTool(
          name: string,
          args: JsonObject,
          context: Context,
          options?: { key?: string; progress?: boolean; wait?: boolean },
        ) {
          // A nested tool cannot detach subsequent dispatches from its owning
          // adapter by supplying a context without the task's abort signal.
          const signals = [ctx.abortSignal, context.abortSignal].filter(
            (signal): signal is AbortSignal => signal !== undefined,
          );
          const signal = AbortSignal.any(signals);
          signal.throwIfAborted();
          context = withAbortSignal(signal, context);
          const target = (await resolve(api, context)).find((tool) => tool.name === name);
          signal.throwIfAborted();
          if (!target) throw new Error(`Unknown nested tool: ${name}`);
          const adapter = codemodeAdapterName(toolReplayPolicy(target, args));
          function unwrap(nested: NestedToolExecutionResult): NestedToolExecutionResult {
            if (nested.isError || nested.structuredOutput === undefined) return nested;
            const { result, structured } = nested.structuredOutput as unknown as CodemodeResult;
            const output = result.output ?? [];
            return {
              taskId: nested.taskId,
              structuredOutput:
                result.structuredOutput ??
                structured ??
                ((output.length === 0
                  ? ""
                  : output.length === 1
                    ? output[0]!.type === "text"
                      ? output[0]!.text
                      : output[0]!
                    : output) as JsonValue),
              isError: result.isError ?? false,
              diagnostics: result.diagnostics ?? [],
              ...(result.details === undefined ? {} : { details: result.details }),
              ...(result.usage === undefined ? {} : { usage: result.usage }),
            };
          }
          if (options?.wait === false) {
            const call = await api.executeTool(adapter, { name, args }, context, {
              ...options,
              wait: false,
            });
            return {
              taskId: call.taskId,
              result: async (context: Context) =>
                unwrap(
                  await call.result(
                    withAbortSignal(
                      AbortSignal.any([
                        signal,
                        ...(context.abortSignal ? [context.abortSignal] : []),
                      ]),
                      context,
                    ),
                  ),
                ),
            };
          }
          return unwrap(
            await api.executeTool(adapter, { name, args }, context, { ...options, wait: true }),
          );
        }
        const result = await tool.execute(
          args,
          {
            ...api,
            executeTool,
            outputWindow: undefined,
            output: (chunk) => {
              output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
            },
            retainedOutput: () => ({ text: output, truncated: false }),
            diagnostic: (value) => {
              diagnostics.push(value);
            },
            details: async (value, context) => {
              details = value;
              await api.details(value, context);
            },
          },
          ctx,
        );
        if (result.kind !== undefined)
          throw new Error(`Nested tool ${name} cannot park inside a codemode adapter`);
        if (
          tool.structuredOutputSchema &&
          !(result.isError && result.structuredOutput === undefined)
        ) {
          const validator = Compile(tool.structuredOutputSchema);
          if (!validator.Check(result.structuredOutput))
            throw new Error(
              `Invalid structured output for ${name}: ${JSON.stringify([...validator.Errors(result.structuredOutput)])}`,
            );
        }
        const envelope: CodemodeResult = {
          result: {
            ...result,
            output: result.output ?? [{ type: "text", text: output }],
            diagnostics: [...diagnostics, ...(result.diagnostics ?? [])],
            ...(result.details === undefined && details !== undefined ? { details } : {}),
          },
          structured: (mcp.structuredResult(result) ?? null) as JsonValue,
        };
        return {
          output: [],
          structuredOutput: JSON.parse(JSON.stringify(envelope)),
          ...(result.usage ? { usage: result.usage } : {}),
        };
      },
    }),
  );
}

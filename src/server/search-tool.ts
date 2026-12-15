import { Type, type Static } from "typebox";
import type {
  createFindToolDefinition,
  createGrepToolDefinition,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SECONDS = 30;

export function withSearchTimeout(
  native: ReturnType<typeof createFindToolDefinition | typeof createGrepToolDefinition>,
) {
  const parameters = Type.Object({
    ...native.parameters.properties,
    timeout: Type.Optional(
      Type.Number({
        description: `Search timeout in seconds (default: ${DEFAULT_TIMEOUT_SECONDS})`,
        exclusiveMinimum: 0,
        maximum: 2_147_483_647 / 1000,
      }),
    ),
  });
  return {
    ...native,
    parameters,
    async execute(
      id: string,
      { timeout = DEFAULT_TIMEOUT_SECONDS, ...args }: Static<typeof parameters>,
      caller: AbortSignal | undefined,
      onUpdate: Parameters<typeof native.execute>[3],
      ctx: ExtensionToolContext,
    ) {
      const deadline = new AbortController();
      const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
      const timer = setTimeout(() => deadline.abort(), timeout * 1000);
      try {
        return await native.execute(id, args, signal, onUpdate, ctx);
      } catch (error) {
        if (deadline.signal.aborted && signal.reason === deadline.signal.reason)
          throw new Error(
            `${native.name} timed out after ${timeout}s. Narrow the search or increase timeout.`,
          );
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

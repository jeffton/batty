import { Type, type Static } from "typebox";
import type {
  createFindToolDefinition,
  createGrepToolDefinition,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_TIMEOUT_SECONDS = 30;

class SearchDeadline extends Error {}

type SearchFactory = (
  cwd: string,
  options: { partialOnAbort: (reason: unknown) => boolean },
) => ReturnType<typeof createFindToolDefinition | typeof createGrepToolDefinition>;

export function withSearchTimeout(cwd: string, create: SearchFactory) {
  const native = create(cwd, { partialOnAbort: (reason) => reason instanceof SearchDeadline });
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
      const expired = new SearchDeadline(
        `${native.name} timed out after ${timeout}s; results are incomplete.`,
      );
      const timer = setTimeout(() => deadline.abort(expired), timeout * 1000);
      try {
        const result = await native.execute(id, args, signal, onUpdate, ctx).catch((error) => {
          if (signal.reason !== expired) throw error;
          return { content: [], details: undefined };
        });
        if (signal.reason !== expired) return result;
        return {
          ...result,
          isError: true,
          content: [{ type: "text" as const, text: `[${expired.message}]\n` }, ...result.content],
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

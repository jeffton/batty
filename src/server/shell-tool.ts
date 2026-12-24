import { Type, type Static } from "typebox";
import type {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

export const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

type ShellToolDefinition = ReturnType<
  typeof createBashToolDefinition | typeof createPowerShellToolDefinition
>;

export function withShellTimeout<T extends ShellToolDefinition>(
  native: T,
  defaultTimeoutSeconds = DEFAULT_SHELL_TIMEOUT_SECONDS,
) {
  const parameters = Type.Object({
    ...native.parameters.properties,
    timeout: Type.Optional(
      Type.Number({
        description: `Timeout in seconds (default: ${defaultTimeoutSeconds})`,
        exclusiveMinimum: 0,
        maximum: MAX_TIMEOUT_SECONDS,
      }),
    ),
  });
  const description = native.description.replace(
    /Optionally provide a timeout in seconds\./,
    `Defaults to a ${defaultTimeoutSeconds} second timeout; pass timeout in seconds to override.`,
  );
  return {
    ...native,
    description,
    parameters,
    execute(
      id: string,
      { timeout = defaultTimeoutSeconds, ...args }: Static<typeof parameters>,
      signal: AbortSignal | undefined,
      onUpdate: Parameters<typeof native.execute>[3],
      ctx: ExtensionToolContext,
    ) {
      return native.execute(id, { ...args, timeout }, signal, onUpdate, ctx);
    },
  };
}

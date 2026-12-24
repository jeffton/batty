import { expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_SHELL_TIMEOUT_SECONDS, withShellTimeout } from "./shell-tool";
import { createToolsTestFixture } from "./tools-test-fixture";

const { fixture } = createToolsTestFixture();

it.each([
  ["bash", createBashToolDefinition],
  ["powershell", createPowerShellToolDefinition],
] as const)(
  "applies the default %s timeout and lets explicit timeout override it",
  async (_name, createDefinition) => {
    const exec = vi.fn().mockResolvedValue({ exitCode: 0 });
    const tool = withShellTimeout(
      createDefinition(process.cwd(), { operations: { exec }, exposeSessionEnvironment: false }),
    );
    const timeoutSchema = tool.parameters.properties.timeout as { description?: string };

    expect(tool.description).toContain(`${DEFAULT_SHELL_TIMEOUT_SECONDS} second timeout`);
    expect(tool.description).not.toContain("Optionally provide a timeout in seconds.");
    expect(timeoutSchema.description).toBe(
      `Timeout in seconds (default: ${DEFAULT_SHELL_TIMEOUT_SECONDS})`,
    );
    expect(timeoutSchema.description).not.toContain("no default timeout");

    const ctx = { cwd: process.cwd() } as ExtensionToolContext;
    await tool.execute("call-default", { command: "echo hi" }, undefined, undefined, ctx);
    expect(exec).toHaveBeenLastCalledWith(
      "echo hi",
      process.cwd(),
      expect.objectContaining({ timeout: DEFAULT_SHELL_TIMEOUT_SECONDS }),
    );

    await tool.execute(
      "call-override",
      { command: "echo hi", timeout: 300 },
      undefined,
      undefined,
      ctx,
    );
    expect(exec).toHaveBeenLastCalledWith(
      "echo hi",
      process.cwd(),
      expect.objectContaining({ timeout: 300 }),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "exposes the default timeout schema and returns clean timeout errors directly and via codemode",
  async () => {
    const { tools, faux, main } = await fixture();
    const bash = tools.extension.tools!.find((tool) => tool.name === "bash")!;
    expect(bash.description).toContain(`${DEFAULT_SHELL_TIMEOUT_SECONDS} second timeout`);
    expect(
      (bash.parameters as { properties: { timeout: { description: string } } }).properties.timeout
        .description,
    ).toBe(`Timeout in seconds (default: ${DEFAULT_SHELL_TIMEOUT_SECONDS})`);

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("bash", { command: "echo direct-before; sleep 10", timeout: 0.2 })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: 'return await tools.bash({ command: "echo nested-before; sleep 10", timeout: 0.2 });',
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("recovered")]),
    ]);

    const ctx = BACKGROUND_CONTEXT;
    const run = await (await main.submit({ type: "input", content: "run shell" }, ctx)).wait(ctx);
    expect(run.status).toBe("done");

    const results = (await main.context(ctx)).messages.filter(
      (message) => message.role === "toolResult",
    );
    expect(results.map((message) => message.isError)).toEqual([true, true]);
    const [directText, codemodeText] = results.map((message) =>
      message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
    );
    expect(directText).toContain("direct-before");
    expect(directText).toContain("Command timed out after 0.2 seconds");
    expect(codemodeText).toContain("nested-before");
    expect(codemodeText).toContain("Command timed out after 0.2 seconds");
  },
);

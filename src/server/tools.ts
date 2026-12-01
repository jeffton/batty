import path from "node:path";
import { createMutationTool } from "./mutation-tools";
import {
  createBashToolDefinition,
  createPowerShellToolDefinition,
  getPowerShellConfig,
  createFindToolDefinition,
  createGrepToolDefinition,
  type ToolDefinition,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  defineExtension,
  hook,
  GenerationTask,
  defineTool,
  section,
  type ToolRegistration,
  type ToolExecutionApi,
  type Harness,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { withoutAbortSignal } from "@earendil-works/chord/context";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { AppConfig } from "./config";
import { stateDirPath } from "./options";
import { workspaceForCwd } from "./workspaces";
import { BrowserService } from "./browser-service";
import { browserReplayPolicy, browserRecovery } from "./browser-recovery";
import { closeSharedBrowser } from "./browser-runtime";
import { SshSocksProxy } from "./ssh-socks-proxy";
import {
  createImportFilesTool,
  createBrowserTool,
  createSitesTool,
  createWebSearchTool,
} from "./custom-tools";
import { McpService } from "./mcp-service";
import { createCodemodeTool } from "./codemode";
import { persistentBashOperations } from "./durable-bash";
import { createBattyReadTool } from "./read-tool";
import { createCodemodeAdapters } from "./codemode-native";
import { createCodemodeTasks } from "./codemode-tasks";
import { cancelPersistentBashJobs } from "./durable-bash-cancel";
import { createBashAbortWatcher } from "./tools-abort-watcher";

type BridgedTool = Pick<
  ToolDefinition<any>,
  "description" | "parameters" | "execute" | "promptGuidelines"
>;

async function toolCwd(api: ToolExecutionApi, ctx: Context): Promise<string> {
  const cwd = api.env?.cwd ?? (await api.agent(ctx)).cwd;
  if (!cwd) throw new Error("Tool requires a conversation working directory");
  return cwd;
}

export async function createTools(
  config: AppConfig,
  resolveExtraTools?: (
    api: ToolExecutionApi,
    ctx: Context,
  ) => Promise<readonly ToolRegistration[]> | readonly ToolRegistration[],
) {
  const browserService = new BrowserService(
    config.browserTailscaleSshDestination
      ? new SshSocksProxy(config.browserTailscaleSshDestination)
      : undefined,
    config.browserMaxTabs,
    path.join(stateDirPath(config.battyDir), "browser"),
  );
  const mcp = await McpService.create(config);
  const sandboxes = new Set<CodemodeSandbox>();
  const registered = new Map<string, ToolRegistration>();
  let harness: Harness | undefined;
  const guidelines = new Set<string>();
  const jobsDir = path.join(stateDirPath(config.battyDir), "jobs");
  const abortWatcher = createBashAbortWatcher(jobsDir);

  const bridge = (
    name: string,
    metadata: BridgedTool,
    load: (cwd: string, api: ToolExecutionApi) => BridgedTool | Promise<BridgedTool>,
    replay: "safe" | "unsafe",
  ) => {
    for (const guideline of metadata.promptGuidelines ?? []) guidelines.add(guideline);
    return defineTool({
      name,
      description: metadata.description,
      parameters: metadata.parameters,
      replay,
      ...(name === "browser" ? { replayForArguments: browserReplayPolicy } : {}),
      execute: async (args, api, ctx) => {
        const cwd = await toolCwd(api, ctx);
        const definition = await load(cwd, api);
        const context = {
          cwd,
          signal: ctx.abortSignal,
          ...(name === "browser" && browserReplayPolicy(args) === "safe"
            ? { browserRecovery: await browserRecovery(api, ctx) }
            : {}),
          sessionManager: {
            getSessionId: () => String(api.conversationId),
            getSessionFile: () => `${api.conversationId}.jsonl`,
          },
        } as unknown as ExtensionToolContext;
        let streamed = "";
        const result = await definition.execute(
          api.callId,
          args,
          ctx.abortSignal,
          (partial) => {
            const text = partial.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("\n");
            if (text.startsWith(streamed)) api.output(text.slice(streamed.length));
            streamed = text;
          },
          context,
        );
        const wrapped = {
          output: result.content,
          isError: result.isError,
          ...(result.details === undefined
            ? {}
            : { details: JSON.parse(JSON.stringify(result.details)) }),
        };
        if (result.structuredContent !== undefined)
          mcp.rememberStructured(wrapped, result.structuredContent);
        return wrapped;
      },
    });
  };
  const unscoped = (
    name: string,
    factory: (cwd: string, api?: ToolExecutionApi) => BridgedTool,
    replay: "safe" | "unsafe" = "unsafe",
  ) => bridge(name, factory(process.cwd()), factory, replay);

  const native = [
    unscoped("read", createBattyReadTool, "safe"),
    unscoped("write", (cwd) => createMutationTool(cwd, "write")),
    unscoped("edit", (cwd) => createMutationTool(cwd, "edit")),
    process.platform === "win32"
      ? unscoped("powershell", (cwd) => {
          // The SDK also supports Windows PowerShell 5.1; Batty requires PowerShell 7.
          if (path.basename(getPowerShellConfig().shell).toLowerCase() !== "pwsh.exe")
            throw new Error("Batty requires PowerShell 7 (pwsh.exe) on PATH");
          return createPowerShellToolDefinition(cwd, { exposeSessionEnvironment: false });
        })
      : unscoped(
          "bash",
          (cwd, api) =>
            createBashToolDefinition(cwd, {
              operations: persistentBashOperations(
                jobsDir,
                `${api?.conversationId ?? "metadata"}-${api?.taskId ?? "metadata"}-${api?.callId ?? "metadata"}`,
              ),
              exposeSessionEnvironment: false,
            }),
          "safe",
        ),
    unscoped("find", (cwd) => createFindToolDefinition(cwd), "safe"),
    unscoped("grep", (cwd) => createGrepToolDefinition(cwd), "safe"),
  ];
  const scoped = (
    name: string,
    factory: (dependencies: Parameters<typeof createBrowserTool>[0]) => BridgedTool,
    replay: "safe" | "unsafe" = "unsafe",
  ) => {
    const dependencies = { config, browserService };
    return bridge(
      name,
      factory({
        ...dependencies,
        workspace: {
          id: "metadata",
          label: "metadata",
          path: process.cwd(),
          kind: "workspace",
          isPinned: false,
          isAssistant: false,
        },
      }),
      async (cwd) => {
        const workspace = await workspaceForCwd(config, cwd);
        return factory({ ...dependencies, workspace: { ...workspace, path: cwd } });
      },
      replay,
    );
  };
  const local: ToolRegistration[] = [
    ...native,
    unscoped("web_search", () => createWebSearchTool(config), "safe"),
    scoped("browser", createBrowserTool),
    scoped("sites", createSitesTool),
    scoped("import_files", createImportFilesTool, "safe"),
  ];
  const resolveTools = async (api: ToolExecutionApi, ctx: Context) => {
    const agent = await api.agent(ctx);
    const all = new Map(
      [
        ...local,
        ...agent.tools,
        ...registered.values(),
        ...((await resolveExtraTools?.(api, ctx)) ?? []),
        ...(await mcp.tools()),
      ].map((tool) => [tool.name, tool]),
    );
    return [...all.values()].filter(
      (tool) => tool.name !== "memory_overview" && !tool.name.startsWith("batty_codemode_"),
    );
  };
  const nestedTask = createCodemodeTasks(resolveTools, mcp, jobsDir);
  local.push(
    ...createCodemodeAdapters(resolveTools, mcp),
    createCodemodeTool(resolveTools, sandboxes, async (id, ctx) => {
      if (!harness)
        throw new Error("Tools must bindHarness() before cancelling nested codemode calls");
      await harness.abortTask(id, withoutAbortSignal(ctx));
    }),
  );
  const extension = defineExtension({
    name: "batty-tools",
    tools: local,
    tasks: [nestedTask],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: (request) => ({
          messages: request.messages.map((message) =>
            message.role === "system"
              ? {
                  ...message,
                  toolsAdded: message.toolsAdded?.filter(
                    (tool) => tool.name !== "tool_search" && !tool.name.startsWith("mcp__"),
                  ),
                }
              : message,
          ),
        }),
      }),
    ],
    sections: [
      section("tool-guidelines", () =>
        [
          "Use read for files and images; explicit limit removes the read byte cap. In codemode, read returns text only: image reads return a text note and forward images to the model automatically, even if the result is ignored or the script later fails. Do not wrap read in image().",
          "Use edit for exact unique replacements, merging overlapping changes.",
          "Use codemode instead of separate tool calls for independent batching, dependent chaining, and filtering results before returning them. Batch independent work with Promise.allSettled so one failure does not discard successful results, e.g. const results = await Promise.allSettled([tools.read({path: '/path/a'}), tools.read({path: '/path/b'})]); for (const result of results) text(result.status === 'fulfilled' ? result.value : String(result.reason));",
          "MCP tools are available only through codemode. Discover tools with the awaited GLOBAL helpers: const matches = await searchTools('query'); text(matches); text(await describeTool(matches[0].name)); Do not use tools.searchTools or tools.describeTool. Nested tools return strings, except web_search returns structured search/content objects with complete page content, shell tools return {output, exit_code, truncated, wall_time_seconds, full_output_path?} and MCP calls return CallToolResult objects.",
          ...guidelines,
        ].join("\n"),
      ),
    ],
  });
  return {
    extension,
    mcp,
    browserService,
    bindHarness(value: Harness) {
      harness = value;
      abortWatcher.bind(value);
    },
    registerTools(tools: readonly ToolRegistration[]) {
      for (const tool of tools) registered.set(tool.name, tool);
    },
    async abortConversation(conversationId: number) {
      await cancelPersistentBashJobs(jobsDir, conversationId);
      await browserService.closeSession(String(conversationId));
    },
    async close() {
      await abortWatcher.close();
      await Promise.all([...sandboxes].map((sandbox) => sandbox.close()));
      await mcp.dispose();
      await browserService.dispose();
      await closeSharedBrowser();
    },
  };
}

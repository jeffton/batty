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
  AgentDoc,
  defineExtension,
  hook,
  GenerationTask,
  defineTool,
  section,
  type ToolRegistration,
  type ToolExecutionApi,
  type Harness,
  type Registry,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import { awaitWithContext } from "@earendil-works/chord/context";
import { codemodeSection } from "@earendil-works/pi-codemode/discovery";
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
import { createCodemode } from "./codemode";
import { WebSearchOutputSchema } from "./tool-schemas";
import { isPiShellToolName } from "../shared/pi-tools";
import { persistentBashOperations } from "./durable-bash";
import { createBattyReadTool } from "./read-tool";
import { withSearchTimeout } from "./search-tool";
import { cancelPersistentBashJobs } from "./durable-bash-cancel";
import { createBashAbortWatcher } from "./tools-abort-watcher";

type BridgedTool = Pick<
  ToolDefinition<any>,
  "description" | "parameters" | "execute" | "promptGuidelines" | "outputSchema"
>;

async function toolCwd(api: ToolExecutionApi, ctx: Context): Promise<string> {
  const cwd = api.env?.cwd ?? (await api.agent(ctx)).cwd;
  if (!cwd) throw new Error("Tool requires a conversation working directory");
  return cwd;
}

export async function createTools(config: AppConfig) {
  const browserService = new BrowserService(
    config.browserTailscaleSshDestination
      ? new SshSocksProxy(config.browserTailscaleSshDestination)
      : undefined,
    config.browserMaxTabs,
    path.join(stateDirPath(config.battyDir), "browser"),
  );
  const mcp = await McpService.create(config);
  let harness: Harness;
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
    const structuredOutputSchema = isPiShellToolName(name)
      ? metadata.outputSchema
      : name === "web_search"
        ? WebSearchOutputSchema
        : undefined;
    return defineTool({
      name,
      structuredOutputSchema,
      // Read handles explicit limits; the browser adds refs after bounding its snapshot.
      ...(name === "read" || name === "browser"
        ? { outputLimits: { maxBytes: Infinity, maxLines: Infinity } }
        : {}),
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
        return {
          output: result.content,
          ...(structuredOutputSchema && result.structuredContent !== undefined
            ? {
                structuredOutput: copyJson(result.structuredContent, {
                  omitUndefinedProperties: true,
                }),
              }
            : {}),
          isError: result.isError,
          ...(result.details === undefined
            ? {}
            : { details: copyJson(result.details, { omitUndefinedProperties: true }) }),
        };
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
    unscoped("find", (cwd) => withSearchTimeout(cwd, createFindToolDefinition), "safe"),
    unscoped("grep", (cwd) => withSearchTimeout(cwd, createGrepToolDefinition), "safe"),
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
  const codemode = createCodemode(async (api, ctx) => {
    // The calling task's registry snapshot predates lazy MCP discovery. Resolve the
    // current conversation again, through Pi's extension and caller filters.
    await awaitWithContext(mcp.connect(), ctx);
    const agent = await (await harness.conversation(api.conversationId, ctx))!.agent(ctx);
    // Pi discovers namespace descriptions from extensions, not just callable tools.
    const allowed = new Set(agent.callable.map((tool) => tool.name));
    return {
      ...agent,
      extensions: agent.extensions.map((extension) => ({
        ...extension,
        tools: extension.tools?.filter((tool) => allowed.has(tool.name)),
      })),
    };
  });
  local.push(codemode.tool);
  const extension = defineExtension({
    name: "batty-tools",
    tools: local,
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
      section("codemode", async ({ read, conversationId, agent }, ctx) => {
        const policy = (await read.snapshot(AgentDoc, conversationId, ctx))?.tools;
        const namespaces = mcp.discoveryNamespaces().filter(({ name }) => {
          if (!policy) return true;
          if (Array.isArray(policy)) return policy.some((tool) => tool.startsWith(`${name}__`));
          return (
            !policy.remove.some((tool) => tool.startsWith(`${name}__`)) ||
            agent.callable.some((tool) => tool.namespace?.name === name)
          );
        });
        return codemodeSection({ tools: [], namespaces }, 0);
      }),
      section("tool-guidelines", () =>
        [
          "Use read for files and images; explicit limit removes the read byte cap. In codemode, read returns text only: image reads return a text note and forward images to the model automatically, even if the result is ignored or the script later fails. Do not wrap read in image().",
          "Use edit for exact unique replacements, merging overlapping changes.",
          "Use codemode instead of separate tool calls for independent batching, dependent chaining, and filtering results before returning them. Batch independent work with Promise.allSettled so one failure does not discard successful results, e.g. const results = await Promise.allSettled([tools.read({path: '/path/a'}), tools.read({path: '/path/b'})]); for (const result of results) text(result.status === 'fulfilled' ? result.value : String(result.reason));",
          "MCP tools are available only through codemode. Discover them with the global await api(namespaceOrName), or await api({ query, namespace }); do not call tools.api. Nested tools return strings, except web_search returns structured search/content objects with full extracted text or page errors, shell tools return {output, exit_code, truncated, wall_time_seconds, full_output_path?} and MCP calls return CallToolResult objects.",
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
    install(registry: Registry, extra: ToolRegistration[] = []) {
      mcp.publishTo((connected) => {
        registry.install({ ...extension, tools: [...local, ...extra, ...connected] });
      });
    },
    async abortConversation(conversationId: number) {
      await cancelPersistentBashJobs(jobsDir, conversationId);
      await browserService.closeSession(String(conversationId));
    },
    async close() {
      await abortWatcher.close();
      await codemode.close();
      await mcp.dispose();
      await browserService.dispose();
      await closeSharedBrowser();
    },
  };
}

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  ModelRuntime,
  readStoredCredential,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  configure,
  createRegistry,
  Harness,
  LiveDoc,
  InboxDoc,
  type Conversation,
  type ConversationId,
  type EntryRecord,
  type EntryId,
  type Storage,
  type ConversationView,
  type LiveState,
  type InboxState,
} from "@earendil-works/pi-durable";
import { releaseFinishedKeepers } from "./antigravity-job";
import { createExternalEngine } from "./external-engine";
import { ANTIGRAVITY, AntigravityModels } from "./external-models";
import {
  antigravityEffort,
  antigravityThinkingLevel,
  isAntigravityModel,
  presentedThinkingLevel,
} from "./antigravity-effort";
import { BATTY_MONITOR_ENTRY_KIND } from "./agent-monitor";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampMemoryThinkingLevel, getMemoryModel } from "./memory-model";
import { resolveNativeMemoryFallbackEffort } from "./memory-compression";
import type { AppConfig } from "./config";
import { DEFAULT_MEMORY_REASONING, stateDirPath } from "./options";
import { assertLegacyCodemodeSettled } from "./legacy-codemode-readiness";
import { listWorkspaces, workspaceForCwd } from "./workspaces";
import { directMessage, normalizeMessage, normalizeBlocks } from "./pi-state";
import { ArtifactResolver } from "./artifact-resolver";
import {
  resolvePresentation,
  type AttachmentSelection,
  type MessagePresentation,
} from "./message-presentation";
import { replayEntryAttachments } from "./message-attachment-replay";
import { queuedPromptDisplay } from "./queued-prompt-display";
import {
  BATTY_RUNTIME_NOTICE_CUSTOM_TYPE,
  projectRuntimeNoticeRequest,
  STEERING_NOTICE_PREFIX,
} from "./runtime-notices";
import { projectProviderImages } from "./provider-images";
import { createHistoryIndex } from "./history-index";
import type { ReportRange } from "./report-file-changes";
import { createMemorySearch } from "./memory-search";
import { conversationPolicy } from "./conversation-policy";
import { migrateWorkerToolAllowlists } from "./orchestration-worker-config";
import { ProviderAuthService } from "./provider-auth";
import { ProviderUsageService } from "./provider-usage";
import { createTools } from "./tools";
import { createReadToolOutput } from "./tool-output-pages";
import { createBrowserCleanup } from "./browser-cleanup";
import { createOrchestration } from "./orchestration";
import { networkAvailable, recoverNetwork } from "./network-recovery";
import {
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_STREAM_STALL_MAX_ATTEMPTS,
  withModelStreamTimeout,
} from "./model-stream-timeout";
import { RemoteWorkers, parseRemoteSession, remoteSessionId } from "./remote-workers";
import { createMemory } from "./memory";
import { migrateWorkerMemory } from "./worker-memory-migration";
import { createResources } from "./resources";
import type {
  SessionState,
  SessionMessagesPage,
  UiMessage,
  ModelCatalog,
  UiSteeringSender,
  UiTransferOrigin,
} from "@/shared/types";

export const context = BACKGROUND_CONTEXT;
const PAGE_SIZE = 120;

function defaultAgentModel(config: AppConfig) {
  const model = {
    provider: config.defaultProvider ?? "openai-codex",
    modelId: config.defaultModel ?? "gpt-6.1-sol",
  };
  return {
    model,
    thinkingLevel: (config.defaultThinkingLevel ??
      (model.provider === ANTIGRAVITY ? "off" : "medium")) as ModelThinkingLevel,
  };
}

export function entryMessages(
  entries: readonly EntryRecord[],
  exclusions?: { entryIds?: ReadonlySet<number>; toolCallIds?: ReadonlySet<string> },
): UiMessage[] {
  const omittedByMonitor = new Set<number>(exclusions?.entryIds);
  const omittedToolCallIds = new Set<string>(exclusions?.toolCallIds);
  for (const entry of entries) {
    if (entry.kind !== BATTY_MONITOR_ENTRY_KIND) continue;
    const monitor = (
      entry.data as
        | { monitor?: { rejectedEntryIds?: number[]; rejectedToolCallIds?: string[] } }
        | undefined
    )?.monitor;
    for (const id of monitor?.rejectedEntryIds ?? []) omittedByMonitor.add(id);
    for (const callId of monitor?.rejectedToolCallIds ?? []) omittedToolCallIds.add(callId);
  }
  return entries.flatMap((entry) => {
    if (omittedByMonitor.has(entry.id)) return [];
    if (entry.model?.length)
      return entry.model.flatMap((message, index) => {
        const normalized = normalizeMessage(message as AgentMessage, index);
        if (!normalized) return [];
        if (normalized.role === "assistant" && omittedToolCallIds.size > 0) {
          normalized.blocks = normalized.blocks.filter(
            (block) => block.type !== "toolCall" || !omittedToolCallIds.has(block.id),
          );
        }
        normalized.id = index ? `${entry.id}:${index}` : String(entry.id);
        if (normalized.role === "assistant") {
          if (entry.byTaskId !== undefined) normalized.runTaskId = String(entry.byTaskId);
          if (entry.kind === "batty.closed-task") normalized.rewindNotice = true;
        }
        return [normalized];
      });
    const data = entry.data as Record<string, unknown> | undefined;
    if (entry.kind === "batty.rewound-delivery")
      return [
        directMessage(
          String(entry.id),
          data!.timestamp as number,
          data!.text as string,
          data!.presentation as MessagePresentation | undefined,
        ),
      ];
    const original = data?.original as Record<string, unknown> | undefined;
    if (original?.type === "custom_message") {
      const message = normalizeMessage(
        {
          role: "custom",
          customType: original.customType,
          content: original.content,
          display: original.display,
          details: original.details,
          timestamp: Date.parse(String(original.timestamp)),
        } as unknown as AgentMessage,
        0,
      );
      if (message) {
        message.id = String(entry.id);
        return [message];
      }
    }
    if (data && typeof data.text === "string")
      return [
        {
          id: String(entry.id),
          role: "custom" as const,
          customType: entry.kind,
          timestamp: typeof data.timestamp === "number" ? data.timestamp : 0,
          text: data.text,
          data,
        },
      ];
    return [];
  });
}

export class Runtime {
  readonly appearanceListeners = new Set<(appearance: AppConfig["appearance"]) => void>();
  remotes!: RemoteWorkers;
  readonly streamId = randomUUID();
  private revision = 0;
  private readonly browserCleanup: ReturnType<typeof createBrowserCleanup>;
  private constructor(
    readonly config: AppConfig,
    readonly models: ModelRuntime,
    readonly harness: Harness,
    readonly storage: Storage,
    readonly main: Conversation,
    readonly tools: Awaited<ReturnType<typeof createTools>>,
    readonly resolveAttachments: (
      conversationId: ConversationId,
      selection: AttachmentSelection,
    ) => ReturnType<typeof resolvePresentation>,
    readonly orchestration: ReturnType<typeof createOrchestration>,
    readonly memory: ReturnType<typeof createMemory>,
    readonly resources: ReturnType<typeof createResources>,
    readonly providerAuth: ProviderAuthService,
    readonly providerUsage: ProviderUsageService,
    private readonly historyIndex: Awaited<ReturnType<typeof createHistoryIndex>>,
    private readonly antigravityModels: AntigravityModels,
  ) {
    this.browserCleanup = createBrowserCleanup(tools.browserService, async () =>
      (await listWorkspaces(config)).map((workspace) => workspace.id),
    );
  }

  static async open(
    config: AppConfig,
    {
      resume = true,
      beforeStart,
    }: { resume?: boolean; beforeStart?: (runtime: Runtime) => void | Promise<void> } = {},
  ): Promise<Runtime> {
    await assertLegacyCodemodeSettled(config.battyDir);
    const dir = stateDirPath(config.battyDir);
    await fs.mkdir(dir, { recursive: true });
    const authPath = process.env.BATTY_PROVIDER_AUTH_PATH ?? path.join(dir, "auth.json");
    const models = await ModelRuntime.create({
      authPath,
      modelsPath: path.join(dir, "models.json"),
      modelsStorePath: path.join(dir, "models-store.json"),
      allowModelNetwork: true,
    });
    const registry = createRegistry();
    const tools = await createTools(config);
    const artifactResolver = new ArtifactResolver(config);
    const resolveAttachments = (conversationId: ConversationId, selection: AttachmentSelection) =>
      resolvePresentation(artifactResolver, selection, async (id) => {
        const conversation = (await harness.conversation(conversationId, context))!;
        const cwd = (await conversation.agent(context)).cwd!;
        const workspace = await workspaceForCwd(config, cwd);
        return tools.browserService.messageBrowser(workspace.id, id);
      });
    const antigravityModels = new AntigravityModels(
      undefined,
      () => config.antigravityEnabled !== false,
    );
    const orchestration = createOrchestration(config, networkAvailable, {
      workerMetadata: (id) => historyIndex.workerMetadata(id),
      resolvePresentation: resolveAttachments,
      resolveFileSource: (ref) => artifactResolver.resolveFileSource(ref),
      validateAntigravityModel: (id, effort) =>
        config.antigravityEnabled === false
          ? Promise.resolve()
          : antigravityModels.validate(id, effort),
      workerThinkingLevels: async ({ provider, modelId }) => {
        if (provider === ANTIGRAVITY) {
          if (config.antigravityEnabled === false) return;
          return (await antigravityModels.find(`${provider}/${modelId}`))?.thinkingLevels;
        }
        const model = models.getModel(provider, modelId);
        return model && getSupportedThinkingLevels(model);
      },
      agentMonitor: {
        isEnabled: () => config.monitoringEnabled === true,
        fallbackSelection: () => {
          const fallbackId = config.monitoringFallbackModel;
          if (!fallbackId) return undefined;
          const slash = fallbackId.indexOf("/");
          if (slash < 1) return undefined;
          const provider = fallbackId.slice(0, slash);
          const modelId = fallbackId.slice(slash + 1);
          if (!modelId) return undefined;
          if (provider === ANTIGRAVITY) {
            if (config.antigravityEnabled === false) return undefined;
            const effort = antigravityEffort(config.monitoringFallbackReasoning);
            const option = antigravityModels.option(fallbackId);
            return {
              model: { provider, modelId },
              thinkingLevel: antigravityThinkingLevel(effort),
              label: option?.label.split(" · ", 1)[0] ?? modelId,
            };
          }
          const physical = models.getPhysicalModel(provider, modelId);
          if (!physical) return undefined;
          const preference = config.monitoringFallbackReasoning ?? "medium";
          const thinkingLevel = clampMemoryThinkingLevel(
            physical,
            preference,
          ) as ModelThinkingLevel;
          return {
            model: { provider, modelId },
            thinkingLevel,
            label: physical.name,
          };
        },
      },
    });
    const memory = createMemory(
      {
        noiseBackupDir: path.join(dir, "memory-backups"),
        rebuildRequested: existsSync(path.join(dir, "memory-rebuild.request")),
        get memoryLanguage() {
          return config.memoryLanguage;
        },
        get memoryModel() {
          return config.memoryModel;
        },
        get memoryFallbackModel() {
          return config.memoryFallbackModel;
        },
        get memoryFallbackReasoning() {
          return isAntigravityModel(config.memoryFallbackModel)
            ? antigravityEffort(config.memoryFallbackReasoning)
            : config.memoryFallbackReasoning;
        },
        get memoryReasoning() {
          return isAntigravityModel(config.memoryModel)
            ? antigravityEffort(config.memoryReasoning)
            : (config.memoryReasoning ?? DEFAULT_MEMORY_REASONING);
        },
        antigravity: {
          enabled: () => config.antigravityEnabled !== false,
        },
      },
      models,
      (id) => getMemoryModel({ getModel: models.getPhysicalModel.bind(models) }, id),
    );
    const database = await openDiffContentSqliteDatabase(path.join(dir, "runtime.sqlite"));
    const storage = await SqliteStorage.open(database);
    tools.install(registry, [createReadToolOutput(storage)]);
    await tools.mcp.prepareRecovery(database);
    registry.install(orchestration.extension);
    registry.install(memory.extension);
    const resources = createResources(config);
    registry.install(resources.extension);
    const baseExtensions = registry.snapshot().installed();
    const workspaces = await listWorkspaces(config);
    database.enableDiffContentWrites();
    const historyIndex = await createHistoryIndex(database);
    const keeperRoot = path.join(dir, "antigravity-turns");
    const harness = await Harness.open(
      storage,
      {
        models,
        registry,
        externalTurn: createExternalEngine(
          keeperRoot,
          (conversationId, messages) => memory.validateRequest({ messages }, { conversationId }),
          () => config.antigravityEnabled !== false,
        ),
        settings: {
          extensions: baseExtensions,
          compaction: { enabled: true },
          toolExecution: "parallel",
          // Drain pending inputs together, preserving separate entries and native
          // steer (post-tools) versus follow-up (final-answer) boundaries.
          steeringMode: "all",
          followUpMode: "all",
          stream: {
            timeoutMs: MODEL_STREAM_IDLE_TIMEOUT_MS,
            stallMaxAttempts: MODEL_STREAM_STALL_MAX_ATTEMPTS,
          },
        },
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? config.selfPath }),
        onReport: (report) => console.error("Durable runtime", report),
      },
      context,
    );
    const cwd = workspaces.find((workspace) => workspace.isAssistant)?.path ?? config.selfPath;
    const main = await harness.root(context, {
      agent: { ...defaultAgentModel(config), cwd },
    });
    await migrateWorkerMemory(harness, storage, main.id, context);
    resources.bindMain(main.id);
    // Main uses the installed extensions' tools. Older MCP discovery persisted a
    // fixed allowlist, which otherwise hides tools added by later releases.
    await main.configure({ tools: null }, context);
    await migrateWorkerToolAllowlists(harness, context);
    if (!(await main.agent(context)).model) {
      await main.configure({ ...defaultAgentModel(config), cwd }, context);
    }
    tools.bindHarness(harness);
    await memory.bind(harness, main, storage, await createMemorySearch(database));
    const streamSimple = recoverNetwork(
      withModelStreamTimeout(models.streamSimple.bind(models), projectProviderImages),
    );
    models.streamSimple = (model, request, options) => {
      const projected = projectRuntimeNoticeRequest(request);
      memory.validateRequest(projected, options);
      return streamSimple(model, projected, options);
    };
    const settings = SettingsManager.create(cwd, dir);
    const providerAuth = new ProviderAuthService(
      models,
      (id) => readStoredCredential(id, authPath),
      async () => {
        const id = settings.getOrCreateDeviceId();
        await settings.flush();
        return id;
      },
    );
    const runtime = new Runtime(
      config,
      models,
      harness,
      storage,
      main,
      tools,
      resolveAttachments,
      orchestration,
      memory,
      resources,
      providerAuth,
      new ProviderUsageService(models, (id) => readStoredCredential(id, authPath), {
        antigravityEnabled: config.antigravityEnabled !== false,
      }),
      historyIndex,
      antigravityModels,
    );
    // bind() admits due cron jobs and can resume all persisted tasks. Install
    // their services and completion observers before that startup boundary.
    runtime.remotes = await RemoteWorkers.open(runtime);
    orchestration.setRemoteWorkers(runtime.remotes);
    await releaseFinishedKeepers(keeperRoot, async (id) => {
      const task = await harness.getTask(id, context);
      return !task || task.state.status === "terminal";
    });
    await runtime.browserCleanup.bind();
    await beforeStart?.(runtime);
    await orchestration.bind(harness, main);
    runtime.remotes.start();
    if (resume) harness.resume();
    return runtime;
  }

  latestEntryId(id: ConversationId) {
    return this.historyIndex.latestEntry(id);
  }

  async conversation(id: string): Promise<Conversation> {
    const conversation =
      id === "main"
        ? this.main
        : await this.harness.conversation(Number(id) as ConversationId, context);
    if (!conversation) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
    return conversation;
  }

  async listModels(refreshExternal = true): Promise<ModelCatalog> {
    const [available, external] = await Promise.all([
      this.models.getAvailable(),
      this.config.antigravityEnabled === false
        ? { models: [] }
        : refreshExternal
          ? this.antigravityModels.list()
          : this.antigravityModels.snapshot(),
    ]);
    const models = available.map((model) => ({
      id: `${model.provider}/${model.id}`,
      label: `${model.name} · ${model.provider}`,
      provider: model.provider,
      ...(!this.models.getPhysicalModel(model.provider, model.id) ? { virtual: true } : {}),
      reasoning: model.reasoning,
      thinkingLevels: getSupportedThinkingLevels(model),
      supportsImages: model.input.includes("image"),
    }));
    if (this.config.antigravityEnabled === false) return { models };
    return { ...external, models: [...models, ...external.models] };
  }

  configuredEffort() {
    return presentedThinkingLevel(this.config.defaultProvider, this.config.defaultThinkingLevel);
  }

  configuredMemoryEffort() {
    if (isAntigravityModel(this.config.memoryModel)) {
      return antigravityEffort(this.config.memoryReasoning) ?? "";
    }
    const preference = this.config.memoryReasoning ?? DEFAULT_MEMORY_REASONING;
    const model = getMemoryModel(this.models, this.config.memoryModel);
    return model && preference ? clampMemoryThinkingLevel(model, preference) : preference || "off";
  }

  configuredMemoryFallbackEffort() {
    if (!this.config.memoryFallbackModel) return undefined;
    if (isAntigravityModel(this.config.memoryFallbackModel)) {
      return antigravityEffort(this.config.memoryFallbackReasoning);
    }
    const primary = isAntigravityModel(this.config.memoryModel)
      ? antigravityEffort(this.config.memoryReasoning)
      : this.config.memoryReasoning;
    const preference = resolveNativeMemoryFallbackEffort(
      this.config.memoryFallbackReasoning,
      primary,
    );
    const model = getMemoryModel(
      { getModel: this.models.getPhysicalModel.bind(this.models) },
      this.config.memoryFallbackModel,
    );
    return model ? clampMemoryThinkingLevel(model, preference) : preference;
  }

  configuredMonitoringFallbackEffort() {
    if (!this.config.monitoringFallbackModel) return undefined;
    if (isAntigravityModel(this.config.monitoringFallbackModel)) {
      return antigravityEffort(this.config.monitoringFallbackReasoning);
    }
    const preference = this.config.monitoringFallbackReasoning ?? "medium";
    const model = getMemoryModel(
      { getModel: this.models.getPhysicalModel.bind(this.models) },
      this.config.monitoringFallbackModel,
    );
    return model ? clampMemoryThinkingLevel(model, preference) : preference;
  }

  validateAntigravityModel(id: string, level: string | undefined) {
    return this.antigravityModels.validate(id, level);
  }

  describeModel(model: string, thinkingLevel: string | undefined) {
    if (!model.startsWith(`${ANTIGRAVITY}/`)) return { model, thinkingLevel };
    const variant = this.antigravityModels.snapshot().antigravityAliases?.[model];
    return {
      model: variant?.id ?? model,
      thinkingLevel: variant?.thinkingLevel ?? thinkingLevel,
    };
  }

  nextRevision(): number {
    return ++this.revision;
  }

  async state(
    id = "main",
    view?: ConversationView,
    includeHistory = true,
    after?: string,
  ): Promise<SessionState> {
    if (parseRemoteSession(id)) return this.remotes.state(id, after);
    const conversation = await this.conversation(id);
    const agent = await conversation.agent(context);
    const live = view
      ? (view.docs["pi.live"] as unknown as LiveState)
      : await this.harness.snapshot(LiveDoc, conversation.id, context);
    const inbox = view
      ? (view.docs["pi.inbox"] as unknown as InboxState)
      : await this.harness.snapshot(InboxDoc, conversation.id, context);
    const workspaces = await listWorkspaces(this.config);
    const workspace = workspaces.find((item) => item.path === agent.cwd);
    const model = agent.model && this.models.getModel(agent.model.provider, agent.model.modelId);
    const selected = agent.model
      ? this.describeModel(
          `${agent.model.provider}/${agent.model.modelId}`,
          presentedThinkingLevel(agent.model.provider, agent.thinkingLevel),
        )
      : undefined;
    const external =
      agent.model?.provider === ANTIGRAVITY
        ? { provider: ANTIGRAVITY, id: agent.model.modelId }
        : undefined;
    const externalOption =
      external && selected ? this.antigravityModels.option(selected.model) : undefined;
    const boundary = !includeHistory
      ? undefined
      : after !== undefined
        ? await this.historyIndex.nextBoundary(conversation.id, after, PAGE_SIZE)
        : { end: (await this.historyIndex.latestEntry(conversation.id)) ?? 0, more: false };
    const historyEnd = boundary ? (boundary.end ?? Number(after!.split(":")[0])) : undefined;
    const history = includeHistory
      ? await this.history(conversation.id, undefined, PAGE_SIZE, after, historyEnd)
      : undefined;
    const activeTools = await Promise.all(
      (live?.tools ?? [])
        .filter((tool) => tool.status !== "done")
        .map(async (tool) => {
          const task =
            tool.taskId === undefined
              ? undefined
              : await this.harness.getTask(tool.taskId, context);
          const assistantId = (task?.input as { assistant: EntryId } | undefined)?.assistant;
          const entries =
            assistantId === undefined
              ? (
                  await this.storage.scanEntries(
                    { conversationId: conversation.id },
                    PAGE_SIZE,
                    undefined,
                    context,
                  )
                ).items
              : [(await this.storage.entry(conversation.id, assistantId, context))!.entry];
          const call = entries
            .flatMap((entry) => entry.model ?? [])
            .flatMap((message) => (message.role === "assistant" ? message.content : []))
            .find((block) => block.type === "toolCall" && block.id === tool.callId);
          return {
            toolCallId: tool.callId,
            toolName: tool.name,
            args: call?.type === "toolCall" ? call.arguments : {},
            blocks: normalizeBlocks(tool.output ?? ""),
            status: "running" as const,
            isError: false,
            details: tool.details as Record<string, unknown> | undefined,
          };
        }),
    );
    const all = history?.messages ?? [];
    const totalMessageCount = await this.historyIndex.count(conversation.id);
    await this.attachClientIds(conversation.id, all);
    const queuedClientIds = new Map(
      await Promise.all(
        (inbox?.items ?? []).map(
          async (item) =>
            [item.id, (await this.storage.submission(item.id, context))?.requestId] as const,
        ),
      ),
    );
    const worker =
      conversation.id === this.main.id
        ? undefined
        : await this.orchestration.metadata(conversation.id);
    const role =
      conversation.id === this.main.id ? "assistant" : worker?.isCron ? "cron" : "worker";
    const policy = conversationPolicy(role);
    const activeAssistant = live?.generation?.message
      ? normalizeMessage(
          live.generation.message as unknown as AgentMessage,
          Number.MAX_SAFE_INTEGER,
          { streamingAssistant: true },
        )
      : undefined;
    const failure = live?.runFailure;
    const failureLabel =
      failure && !live?.run
        ? {
            model_error: "Model request failed",
            no_model: "Model unavailable",
            interrupted: "Run interrupted while answering",
            restart_limit: "Run stopped after repeated interruptions",
            faulted: "Run failed",
            orphaned: "Run could not resume",
            turn_limit: "Run reached its tool-round limit",
            aborted: undefined,
            reset: undefined,
            nothing_to_answer: undefined,
          }[failure.reason]
        : undefined;
    const state: SessionState = {
      id: String(conversation.id),
      sessionId: String(conversation.id),
      path: `durable:${conversation.id}`,
      workspaceId: workspace?.id ?? "batty2",
      cwd: agent.cwd ?? this.config.selfPath,
      model: selected?.model,
      modelLabel: external ? externalOption?.label.split(" · ", 1)[0] : model?.name,
      thinkingLevel: selected?.thinkingLevel ?? "off",
      availableThinkingLevels: external
        ? (externalOption?.thinkingLevels ?? [])
        : model
          ? getSupportedThinkingLevels(model)
          : ["off"],
      isStreaming: Boolean(live?.run),
      streamRetry:
        live?.run && live?.generation?.stallRetry
          ? {
              attempt: live.generation.stallRetry.attempt,
              maxAttempts: live.generation.stallRetry.maxAttempts,
            }
          : null,
      runFailure: failureLabel
        ? `${failureLabel}${failure?.detail ? `: ${failure.detail}` : ""}`
        : null,
      rewoundRanges: role === "assistant" ? this.memory.rewoundRanges() : undefined,
      // Main declines native compaction tasks; only workers produce native summaries.
      isCompacting: policy.nativeCompaction && Boolean(live?.compactions?.length),
      memoryPreparation: conversation.id === this.main.id ? this.memory.status() : undefined,
      pendingMessageCount: inbox?.items?.length ?? 0,
      queuedPrompts: (inbox?.items ?? []).flatMap((item) =>
        item.mode === "write"
          ? []
          : [
              {
                kind: item.mode,
                index: item.id,
                clientMessageId: queuedClientIds.get(item.id),
                ...queuedPromptDisplay(item.content),
              },
            ],
      ),
      updatedAt: all.at(-1)?.timestamp ?? Date.now(),
      contextWindow: model?.contextWindow ?? null,
      ...(await this.historyIndex.contextUsage(conversation.id, external ?? model)),
      totalMessageCount,
      hasMoreMessages: totalMessageCount > all.length,
      historyAfter: after,
      historyCursor: includeHistory ? String(historyEnd) : undefined,
      hasMoreRecentMessages: boundary?.more ?? false,
      messagesDetailLevel: "full",
      messages: all,
      activeAssistant: activeAssistant?.role === "assistant" ? activeAssistant : undefined,
      activeTools,
      title: role === "assistant" ? "Batty" : role === "cron" ? "Cron" : "Subagent",
      isSubagentSession: role !== "assistant",
      canStopSubagent:
        role === "worker" && (await this.orchestration.canStopWorker(String(conversation.id))),
      isCronSession: role === "cron",
      streamId: this.streamId,
      revision: this.nextRevision(),
    };
    return state;
  }

  async messages(id: string, before?: string, limit = PAGE_SIZE): Promise<SessionMessagesPage> {
    if (parseRemoteSession(id)) return this.remotes.messages(id, before, limit);
    const conversation = await this.conversation(id);
    const page = await this.history(conversation.id, before, limit);
    await this.attachClientIds(conversation.id, page.messages);
    return {
      ...page,
      totalMessageCount: await this.historyIndex.count(conversation.id),
    };
  }

  private async history(
    conversationId: ConversationId,
    before: string | undefined,
    limit: number,
    after?: string,
    maximum?: number,
  ) {
    const [page, exclusions] = await Promise.all([
      this.historyIndex.entries(conversationId, before, limit, after, maximum),
      this.historyIndex.monitorExclusions(conversationId),
    ]);
    const entries = await replayEntryAttachments(page.entries, (selection) =>
      this.resolveAttachments(conversationId, selection),
    );
    const messages = entryMessages(entries, exclusions);
    await this.attachTransferSenders(conversationId, messages);
    return { messages, hasMoreMessages: page.hasMoreMessages, nextBefore: page.nextBefore };
  }

  private localTransferSender(sessionId: string): UiSteeringSender {
    return sessionId === String(this.main.id)
      ? { kind: "main", sessionId }
      : { kind: "agent", sessionId };
  }

  transferSender(origin: UiTransferOrigin): UiSteeringSender {
    const peer = this.remotes.access
      .listConnections()
      .find((item) => item.instanceId === origin.instanceId);
    const name = peer?.label ?? origin.label;
    if (peer && origin.actor?.kind === "agent") {
      return {
        kind: "agent",
        sessionId: remoteSessionId(peer.id, origin.actor.sessionId),
        name: `Agent ${origin.actor.sessionId} · ${name}`,
      };
    }
    return { kind: "peer", name };
  }

  private async attachTransferSenders(conversationId: ConversationId, messages: UiMessage[]) {
    const notices = new Map(
      messages.flatMap((message) =>
        message.role === "custom" &&
        message.customType === `${BATTY_RUNTIME_NOTICE_CUSTOM_TYPE}:subagent`
          ? [[message.id, message] as const]
          : [],
      ),
    );
    const reports: ReportRange[] = [];
    for (const source of await this.historyIndex.transferReceipts(conversationId, [
      ...notices.keys(),
    ])) {
      const message = notices.get(String(source.entry))!;
      const action = source.requestId.split(":", 1)[0];
      const isAssignment =
        action === "batty-deliver" &&
        source.taskKind === "batty.delivery" &&
        source.childId === conversationId &&
        source.runId === null;
      const isSteering =
        action === "batty-steer" &&
        conversationId !== this.main.id &&
        message.text.startsWith(STEERING_NOTICE_PREFIX) &&
        (source.taskKind === "pi.tool" || source.taskKind === "batty.node-command");
      if (isAssignment || isSteering) {
        if (isAssignment)
          message.transferKind =
            source.action === "resume"
              ? "resumed"
              : source.action === "queue" || source.previous !== null
                ? "queued"
                : "assignment";
        if (source.peerOrigin) {
          message.transferOrigin = JSON.parse(source.peerOrigin) as UiTransferOrigin;
          message.steeringSender = this.transferSender(message.transferOrigin);
        } else if (source.grantId || source.taskKind === "batty.node-command") {
          const peer = source.grantId && this.remotes.access.pairedConnection(source.grantId);
          if (peer) message.steeringSender = { kind: "peer", name: peer.label };
        } else if (source.callerId !== null) {
          message.steeringSender = this.localTransferSender(String(source.callerId));
        }
        continue;
      }

      const reported = message.data?.subagent as { sessionId?: string } | undefined;
      if (!reported?.sessionId) continue;
      const sessionId = reported.sessionId;
      if (
        action === "batty-progress" &&
        source.taskKind === "pi.tool" &&
        String(source.callerId) === sessionId
      ) {
        message.transferKind = "report";
        const childId = Number(sessionId) as ConversationId;
        const range = await this.historyIndex.workerReportRange(
          conversationId,
          childId,
          source.requestId.slice("batty-progress:".length),
        );
        if (range) reports.push({ messageId: message.id, childId, ...range });
      } else if (
        (action === "batty-report" &&
          source.taskKind === "batty.delivery" &&
          !source.runId &&
          source.workerId === sessionId) ||
        (action === "batty-join" &&
          source.taskKind === "batty.await-child" &&
          source.workerId === sessionId)
      ) {
        message.transferKind = "result";
      } else {
        const remote = parseRemoteSession(sessionId);
        if (!remote) continue;
        const [, node, messageOrAssignment, recipient, retry, attempt] =
          source.requestId.split(":");
        if (
          action === "remote" &&
          node === remote.node &&
          messageOrAssignment === remote.session &&
          /^\d+$/.test(recipient ?? "") &&
          source.requestId === `${sessionId}:${recipient}`
        ) {
          message.transferKind = "report";
        } else if (
          action === "remote-result" &&
          node === remote.node &&
          /^\d+$/.test(messageOrAssignment ?? "") &&
          source.requestId ===
            `remote-result:${remote.node}:${messageOrAssignment}:${conversationId}${
              retry === "retry" && /^\d+$/.test(attempt ?? "") ? `:retry:${attempt}` : ""
            }`
        ) {
          message.transferKind = "result";
        } else continue;
        message.steeringSender = {
          kind: "agent",
          sessionId,
          name: `Agent ${remote.session} · ${remote.node}`,
        };
        continue;
      }
      message.steeringSender = this.localTransferSender(sessionId);
    }
    for (const [id, fileChanges] of await this.historyIndex.reportFileChanges(reports)) {
      const message = notices.get(id)!;
      const presentation = message.data?.runtimePresentation as MessagePresentation | undefined;
      message.data = {
        ...message.data,
        runtimePresentation: { ...presentation, fileChanges },
      };
    }
  }

  private async attachClientIds(conversationId: ConversationId, messages: UiMessage[]) {
    const ids = await this.historyIndex.clientIds(
      conversationId,
      messages.filter((message) => message.role === "user").map((message) => message.id),
    );
    for (const message of messages)
      if (message.role === "user") message.clientMessageId = ids.get(message.id);
  }

  async useDefaultModel(): Promise<void> {
    await this.main.commit(async (tx) => {
      await configure(tx, this.main.id, defaultAgentModel(this.config));
    }, context);
  }

  async close(): Promise<void> {
    await this.remotes.close();
    await this.orchestration.close();
    await this.providerAuth.dispose();
    await this.browserCleanup.close();
    this.tools.browserService.beginShutdown();
    await this.harness.close(context);
    await this.memory.close();
    await this.models.dispose();
    await this.tools.close();
  }
}

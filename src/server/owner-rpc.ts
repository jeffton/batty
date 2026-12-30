import fs from "node:fs/promises";
import path from "node:path";
import { Check } from "typebox/value";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { clampMemoryThinkingLevel, getMemoryModel } from "./memory-model";
import type {
  OwnerInputs,
  OwnerOutputs,
  OwnerEvents,
  RemoteOwnerOperation,
} from "../shared/owner-api";
import { RpcError, rpcRegistry, type RpcHandler } from "../shared/rpc";
import type { AppSettingsStatus, CronRunLog } from "../shared/types";
import { isSubscriptionProvider } from "../shared/provider-auth";
import { Runtime, context } from "./runtime";
import { ANTIGRAVITY, ANTIGRAVITY_DISABLED } from "./external-models";
import {
  antigravityEffort,
  isAntigravityModel,
  presentedThinkingLevel,
} from "./antigravity-effort";
import type { TranscriptImages } from "./transcript-images";
import type { WebPushService } from "./web-push";
import type { PasskeyAuthService } from "./passkeys";
import { environmentNames, readEnvironmentFile, updateEnvironmentFile } from "./config";
import { hasTypesafeApiKey, validTypesafeApiKey } from "./agent-monitor-jev";
import {
  DEFAULT_MEMORY_REASONING,
  DEFAULT_THINKING_LEVELS,
  type DefaultThinkingLevel,
  stateDirPath,
  setAppearance,
  setAntigravityEnabled,
  setBraveSearchKey,
  setDefaultModel,
  setMemoryFallbackModel,
  setMemoryLanguage,
  setMemoryModel,
  setMonitoringEnabled,
  setMonitoringFallbackModel,
} from "./options";
import { listWorkspaces } from "./workspaces";
import { changeAssistantWorkspace } from "./assistant-settings";
import { workspaceBrowserKey } from "./browser-service";
import { CloudBrowserControlSchema } from "./browser-schemas";
import { CloudBrowserCredentialsSchema } from "./cloud-browser-credentials-schema";
import { getSite, setSitePublic } from "./sites";
import { SiteRecents } from "./site-recents";
import { executeSiteFunction } from "./site-functions";
import type { BrowserErrorReport } from "../shared/browser-errors";
import type { CronJob, CronRun } from "./orchestration";
import { cronCommand } from "./cron-command";
import { repairMemory } from "./memory-api";
import { cronJobView, type Schedule } from "./orchestration-state";
import { workspaceGit, workspaceFiles, workspaceSearch } from "./routes/workspace-files";
import { assistantAgentsRead, assistantAgentsWrite } from "./routes/assistant-agents";
import { createSessionOperations } from "./session-api";
import { rpcError } from "./rpc-errors";

export interface OwnerRpcServices {
  transcriptImages: TranscriptImages;
  webPush: WebPushService;
  passkeys: PasskeyAuthService;
  settingsStatus: () => AppSettingsStatus;
  buildId: string;
  browserAvailable: boolean;
  logSubmission?: (correlationId: string) => void;
  reportBrowserError?: (report: BrowserErrorReport) => Promise<void>;
  remoteOperation?: (
    operation: RemoteOwnerOperation,
    input: OwnerInputs[RemoteOwnerOperation],
  ) => Promise<OwnerOutputs[RemoteOwnerOperation]>;
}

function badInput(message: string): never {
  throw new RpcError("BAD_INPUT", message);
}
function requireName(name: string) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name))
    badInput("Invalid MCP server name");
}
export function scheduleLabel(schedule: Schedule): string {
  if (schedule.kind === "multiple") return schedule.triggers.map(scheduleLabel).join(" · ");
  return schedule.kind === "at"
    ? `At ${schedule.at}`
    : schedule.kind === "every"
      ? `Every ${schedule.every}`
      : `${schedule.expression} (${schedule.timezone})`;
}
function cronModel(runtime: Runtime, job: CronJob | undefined) {
  const { defaultProvider, defaultModel, defaultThinkingLevel } = runtime.config;
  const model = job?.model ?? `${defaultProvider}/${defaultModel}`;
  if (!isAntigravityModel(model))
    return {
      model,
      thinkingLevel:
        job?.thinkingLevel ?? presentedThinkingLevel(defaultProvider, defaultThinkingLevel),
    };
  const inherited = job?.model
    ? undefined
    : presentedThinkingLevel(defaultProvider, defaultThinkingLevel);
  return runtime.describeModel(model, job?.thinkingLevel ?? inherited);
}

function cronRunLog(runtime: Runtime, run: CronRun, jobs: CronJob[]): CronRunLog {
  const job = jobs.find((item) => item.id === run.jobId) ?? run.job;
  return {
    runId: run.id,
    jobId: run.jobId,
    workspaceId: run.workspaceId,
    title: run.job?.title ?? job?.title ?? "Cron run",
    ...cronModel(runtime, job),
    scheduleLabel: job ? scheduleLabel(job.schedule) : "",
    startedAtMs: run.startedAt,
    sessionId: run.sessionId,
    sessionPath: `durable:${run.sessionId}`,
    status: run.status === "running" ? "running" : run.status === "completed" ? "success" : "error",
    completedAtMs: run.finishedAt,
    durationMs: run.finishedAt ? run.finishedAt - run.startedAt : undefined,
    error: run.status === "failed" ? run.output : undefined,
  };
}

/** Explicit owner API. Authorization belongs to the authenticated socket boundary. */
export function createOwnerRpcHandler(runtime: Runtime, services: OwnerRpcServices): RpcHandler {
  const { config } = runtime;
  const siteRecents = new SiteRecents(config);
  const { webPush, passkeys, settingsStatus } = services;
  const { operations, add, streaming } = rpcRegistry<OwnerInputs, OwnerOutputs, OwnerEvents>(
    createSessionOperations(runtime, services),
  );
  add("workspace.list", async () => ({ workspaces: await listWorkspaces(config, true) }));
  add("workspace.git", ({ workspaceId }) => workspaceGit(config, workspaceId));
  add("workspace.files", ({ workspaceId, path }) => workspaceFiles(config, workspaceId, path));
  add("workspace.file", ({ workspaceId, path }) => workspaceFiles(config, workspaceId, path));
  streaming("workspace.search", ({ workspaceId, name }, rpc) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    rpc.signal.addEventListener("abort", abort, { once: true });
    if (rpc.signal.aborted) abort();
    const matches = workspaceSearch(config, workspaceId, name, controller.signal);
    let done = false;
    return {
      value: {},
      events: new ReadableStream(
        {
          async pull(stream) {
            if (done) {
              stream.close();
              return;
            }
            try {
              const next = await matches.next();
              if (next.done) {
                done = true;
                rpc.signal.removeEventListener("abort", abort);
                stream.enqueue({ kind: "done" });
              } else stream.enqueue({ kind: "match", path: next.value });
            } catch (error) {
              done = true;
              rpc.signal.removeEventListener("abort", abort);
              stream.enqueue({ kind: "error", message: (error as Error).message });
            }
          },
          async cancel() {
            abort();
            rpc.signal.removeEventListener("abort", abort);
            await matches.return(undefined);
          },
        },
        { highWaterMark: 0 },
      ),
    };
  });
  add("assistant-agents.get", ({ workspaceId }) => assistantAgentsRead(config, workspaceId));
  add("assistant-agents.set", ({ workspaceId, content }) =>
    assistantAgentsWrite(config, workspaceId, content),
  );
  add("diagnostics.report", async ({ report }) => {
    await services.reportBrowserError!(report);
    return {};
  });
  for (const operation of [
    "remotes.get",
    "remotes.token.generate",
    "remotes.token.revoke",
    "remotes.connection.add",
    "remotes.connection.remove",
  ] as const)
    add(operation, (input) => services.remoteOperation!(operation, input));
  add("models.list", () => runtime.listModels());
  add("memory.tree", () => runtime.memory.browserOverview());
  add("memory.expand", ({ id, count }) => runtime.memory.browserNode(id, count));
  add("memory.status", () => runtime.memory.status());
  add("memory.usage", () => runtime.memory.usage());
  add("memory.repair", (input) => repairMemory(runtime.memory, input));
  add("cron.command", (input) => cronCommand(runtime.orchestration, input));
  add("cron.running", async () => {
    const [runs, jobs] = await Promise.all([
      runtime.orchestration.listRunningCron(),
      runtime.orchestration.listJobs(),
    ]);
    return runs.map((run) => cronRunLog(runtime, run, jobs));
  });
  add("workspace.cron.jobs", async ({ workspaceId }) =>
    (await runtime.orchestration.listJobs(workspaceId)).map((job) => ({
      ...cronJobView(job),
      ...cronModel(runtime, job),
      scheduleLabel: scheduleLabel(job.schedule),
      state: { nextRunAtMs: job.nextAt },
    })),
  );
  add("workspace.cron.logs", async ({ workspaceId }) => {
    const jobs = await runtime.orchestration.listJobs();
    return (await runtime.orchestration.listRunLogs(undefined, 100, workspaceId)).map((run) =>
      cronRunLog(runtime, run, jobs),
    );
  });
  add("provider.status", () => runtime.providerAuth.getStatus());
  add("provider.usage", ({ provider, model }) => runtime.providerUsage.getUsage(provider, model));
  add("provider.start", ({ providerId }) => {
    if (!isSubscriptionProvider(providerId)) badInput("Unsupported subscription provider");
    return runtime.providerAuth.start(providerId);
  });
  add("provider.attempt", ({ attemptId }) => runtime.providerAuth.getAttemptStatus(attemptId));
  add("provider.complete", async ({ attemptId, callbackUrl }) => {
    await runtime.providerAuth.complete(attemptId, callbackUrl);
    return runtime.providerAuth.getStatus();
  });
  add("provider.key", ({ providerId, apiKey }) => {
    if (providerId !== "google" && providerId !== "openrouter")
      badInput("Unsupported API-key provider");
    return runtime.providerAuth.setApiKey(providerId, apiKey);
  });
  add("provider.logout", async ({ providerId }) => {
    await runtime.models.logout(providerId);
    return runtime.providerAuth.getStatus();
  });
  add("settings.assistant-workspace", ({ workspaceId }) =>
    changeAssistantWorkspace(config, workspaceId, {
      state: () => runtime.state("main", undefined, false),
      configure: (cwd) => runtime.main.configure({ cwd }, context),
    }),
  );
  add("settings.brave-search", async ({ apiKey }) => {
    config.braveSearchKey = (await setBraveSearchKey(config.battyDir, apiKey)).braveSearchKey;
    return settingsStatus();
  });
  add("settings.antigravity", async ({ enabled }) => {
    if (typeof enabled !== "boolean") badInput("Expected a boolean");
    await setAntigravityEnabled(config.battyDir, enabled);
    config.antigravityEnabled = enabled;
    runtime.providerUsage.setAntigravityEnabled(enabled);
    return settingsStatus();
  });
  add("settings.wellbeing", (command) => webPush.wellbeing.change(command));
  add("wellbeing.activity", ({ at }) => {
    if (typeof at !== "number" || !Number.isFinite(at)) return badInput("Invalid activity time");
    webPush.wellbeing.message(Math.min(at, Date.now()));
    return { ok: true as const };
  });
  add("settings.appearance", async (patch) => {
    config.appearance = await setAppearance(config.battyDir, patch);
    for (const listener of runtime.appearanceListeners) listener(config.appearance);
    return settingsStatus();
  });
  add("settings.default-model", async ({ modelId, thinkingLevel }) => {
    const slash = modelId.indexOf("/");
    if (slash < 1 || !modelId.slice(slash + 1).trim()) badInput("Model must be provider/modelId");
    const provider = modelId.slice(0, slash);
    if (provider === ANTIGRAVITY) {
      if (config.antigravityEnabled === false) badInput(ANTIGRAVITY_DISABLED);
      try {
        await runtime.validateAntigravityModel(modelId, thinkingLevel);
      } catch (error) {
        badInput((error as Error).message);
      }
    }
    const settings = await setDefaultModel(
      config.battyDir,
      provider,
      modelId.slice(slash + 1),
      thinkingLevel,
    );
    Object.assign(config, {
      defaultProvider: settings.defaultProvider,
      defaultModel: settings.defaultModel,
      defaultThinkingLevel: settings.defaultThinkingLevel,
    });
    return settingsStatus();
  });
  async function validateFallbackModel(modelId: string, thinkingLevel?: string) {
    if (typeof modelId !== "string") badInput("Model must be provider/modelId or null");
    if (thinkingLevel !== undefined && typeof thinkingLevel !== "string")
      badInput("Thinking level must be a string");
    const slash = modelId.indexOf("/");
    const provider = modelId.slice(0, slash);
    if (slash < 1 || !modelId.slice(slash + 1).trim())
      badInput(`Fallback model unavailable: ${modelId}`);
    if (provider === ANTIGRAVITY) {
      if (config.antigravityEnabled === false) badInput(ANTIGRAVITY_DISABLED);
      try {
        await runtime.validateAntigravityModel(modelId, thinkingLevel);
      } catch (error) {
        badInput((error as Error).message);
      }
      return;
    }
    const model = runtime.models.getPhysicalModel(provider, modelId.slice(slash + 1));
    if (!model) badInput(`Fallback model unavailable: ${modelId}`);
    if (
      thinkingLevel !== undefined &&
      !getSupportedThinkingLevels(model).some((level) => level === thinkingLevel)
    )
      badInput(`Model ${modelId} does not offer effort ${thinkingLevel}`);
    return model;
  }
  async function fallbackModelSelection(
    modelId: string | null,
    thinkingLevel: string | undefined,
    previousModel: string | undefined,
    previousReasoning: string | undefined,
    defaultEffort: string,
  ): Promise<{ modelId?: string; thinkingLevel?: string }> {
    if (modelId === null) return {};
    const model = await validateFallbackModel(modelId, thinkingLevel);
    if (!model) return { modelId, thinkingLevel };
    const previous = isAntigravityModel(previousModel)
      ? antigravityEffort(previousReasoning)
      : previousReasoning;
    const validNative = (level: string | undefined) =>
      level && DEFAULT_THINKING_LEVELS.includes(level as DefaultThinkingLevel) ? level : undefined;
    const inherited =
      validNative(previous) ?? validNative(defaultEffort) ?? DEFAULT_MEMORY_REASONING;
    return { modelId, thinkingLevel: thinkingLevel ?? clampMemoryThinkingLevel(model, inherited) };
  }
  add("settings.memory-fallback-model", async ({ modelId, thinkingLevel }) => {
    const selection = await fallbackModelSelection(
      modelId,
      thinkingLevel,
      config.memoryFallbackModel,
      config.memoryFallbackReasoning,
      runtime.configuredMemoryEffort(),
    );
    const settings = await setMemoryFallbackModel(
      config.battyDir,
      selection.modelId,
      selection.thinkingLevel,
    );
    config.memoryFallbackModel = settings.memoryFallbackModel;
    config.memoryFallbackReasoning = settings.memoryFallbackReasoning;
    return settingsStatus();
  });
  add("settings.monitoring-enabled", async ({ enabled }) => {
    if (typeof enabled !== "boolean") badInput("Expected a boolean");
    const settings = await setMonitoringEnabled(config.battyDir, enabled);
    config.monitoringEnabled = settings.monitoringEnabled;
    return settingsStatus();
  });
  add("settings.monitoring-fallback-model", async ({ modelId }) => {
    if (modelId !== null) await validateFallbackModel(modelId);
    const settings = await setMonitoringFallbackModel(config.battyDir, modelId ?? undefined);
    config.monitoringFallbackModel = settings.monitoringFallbackModel;
    return settingsStatus();
  });
  add("settings.memory-language", async ({ language }) => {
    if (!language.trim()) badInput("Enter a memory language");
    config.memoryLanguage = (
      await setMemoryLanguage(config.battyDir, language.trim())
    ).memoryLanguage;
    return settingsStatus();
  });
  add("settings.memory-model", async ({ modelId, thinkingLevel }) => {
    const slash = modelId.indexOf("/");
    if (slash < 1 || !modelId.slice(slash + 1).trim()) badInput("Model must be provider/modelId");
    const provider = modelId.slice(0, slash);
    if (provider === ANTIGRAVITY) {
      if (config.antigravityEnabled === false) badInput(ANTIGRAVITY_DISABLED);
      try {
        await runtime.validateAntigravityModel(modelId, thinkingLevel);
      } catch (error) {
        badInput((error as Error).message);
      }
      const settings = await setMemoryModel(config.battyDir, modelId, thinkingLevel);
      config.memoryModel = settings.memoryModel;
      config.memoryReasoning = settings.memoryReasoning;
      return settingsStatus();
    }
    const model = getMemoryModel(runtime.models, modelId);
    if (!model) badInput(`Memory model unavailable: ${modelId}`);
    const supported = getSupportedThinkingLevels(model).find((level) => level === thinkingLevel);
    if (thinkingLevel !== undefined && supported === undefined)
      badInput(`Model ${modelId} does not offer effort ${thinkingLevel}`);
    const previous = isAntigravityModel(config.memoryModel)
      ? antigravityEffort(config.memoryReasoning)
      : config.memoryReasoning;
    const inherited =
      previous && DEFAULT_THINKING_LEVELS.includes(previous as DefaultThinkingLevel)
        ? previous
        : DEFAULT_MEMORY_REASONING;
    const effort = supported ?? clampMemoryThinkingLevel(model, inherited);
    const settings = await setMemoryModel(config.battyDir, modelId, effort);
    config.memoryModel = settings.memoryModel;
    config.memoryReasoning = settings.memoryReasoning;
    return settingsStatus();
  });
  add("settings.copy-value", async ({ kind, name }) => {
    if (!["provider", "environment", "brave-search"].includes(kind) || typeof name !== "string")
      badInput("Invalid setting");
    if (kind === "environment" && name === "TYPESAFE_API_KEY")
      badInput("TYPESAFE_API_KEY cannot be revealed from settings");
    const env = kind === "environment" ? await readEnvironmentFile(config.battyDir) : undefined;
    const value =
      kind === "provider"
        ? await runtime.providerAuth.getApiKey(name)
        : kind === "brave-search"
          ? config.braveSearchKey || undefined
          : Object.hasOwn(env!, name)
            ? env![name]
            : undefined;
    if (value === undefined) throw new RpcError("NOT_FOUND", "Saved value not found");
    return { value };
  });
  add("settings.typesafe-key", async ({ apiKey }) => {
    if (apiKey !== null && (typeof apiKey !== "string" || !validTypesafeApiKey(apiKey.trim())))
      badInput("Enter a valid TypeSafe API key.");
    await updateEnvironmentFile(config.battyDir, "TYPESAFE_API_KEY", apiKey ?? undefined);
    return { configured: hasTypesafeApiKey() };
  });
  add("environment.list", async () => ({
    names: environmentNames(await readEnvironmentFile(config.battyDir)),
  }));
  add("environment.set", async ({ name, value }) => ({
    names: await updateEnvironmentFile(config.battyDir, name, value),
  }));
  add("environment.remove", async ({ name }) => ({
    names: await updateEnvironmentFile(config.battyDir, name),
  }));
  add("agents.get", async () => ({
    content: await fs.readFile(path.join(stateDirPath(config.battyDir), "AGENTS.md"), "utf8"),
  }));
  add("agents.set", async ({ content }) => {
    await fs.writeFile(path.join(stateDirPath(config.battyDir), "AGENTS.md"), content);
    return { content };
  });
  const mcp = runtime.tools.mcp;
  const globalMcpInput = (input: object, allowed: string[]) => {
    if (Object.keys(input).some((key) => !allowed.includes(key)))
      badInput("MCP settings are global");
  };
  add("mcp.settings", (input) => {
    globalMcpInput(input, []);
    return mcp.readSettings();
  });
  add("mcp.set", (input) => {
    globalMcpInput(input, ["name", "config"]);
    const { name, config: serverConfig } = input;
    requireName(name);
    if (!serverConfig || typeof serverConfig !== "object" || Array.isArray(serverConfig))
      badInput("MCP server config must be an object");
    return mcp.setServer(name, serverConfig);
  });
  add("mcp.remove", (input) => {
    globalMcpInput(input, ["name"]);
    requireName(input.name);
    return mcp.removeServer(input.name);
  });
  add("mcp.status", () => mcp.getStatus());
  add("mcp.reconnect", ({ name }) => {
    requireName(name);
    return mcp.reconnect(name);
  });
  add("mcp.logout", ({ name }) => {
    requireName(name);
    return mcp.logout(name);
  });
  add("mcp.login", ({ name }) => {
    requireName(name);
    return mcp.startAuth(name);
  });
  add("mcp.attempt", ({ attemptId }) => mcp.getAuthAttempt(attemptId));
  add("mcp.complete", ({ attemptId, callbackUrl }) => {
    if (typeof callbackUrl !== "string" || !callbackUrl)
      badInput("callbackUrl must be a non-empty string");
    return mcp.completeAuth(attemptId, callbackUrl);
  });
  add("mcp.cancel", ({ attemptId }) => mcp.cancelAuth(attemptId));
  add("push.key", () => ({ publicKey: webPush.getPublicKey() }));
  add("push.save", async ({ subscription, existingOnly }) => {
    if (typeof existingOnly !== "boolean") badInput("Expected existingOnly to be a boolean");
    return { ok: await webPush.upsertSubscription(subscription, existingOnly) };
  });
  add("push.delete", async ({ endpoint }) => {
    await webPush.removeSubscription(endpoint);
    return { ok: true as const };
  });
  add("push.ack", ({ clientId, challengeId }) => ({
    ok: webPush.foreground.acknowledge(clientId, challengeId),
  }));
  add("site.catalog", () => siteRecents.catalog());
  add("site.latest", () => siteRecents.latest());
  add("site.open", ({ siteId }) => {
    if (typeof siteId !== "string") badInput("siteId must be a string");
    return siteRecents.open(siteId);
  });
  add("site.get", async ({ siteId }) => {
    if (typeof siteId !== "string") badInput("siteId must be a string");
    return (await getSite(config.sitesDir, config.baseUrl, siteId)).descriptor;
  });
  add("site.public", ({ siteId, public: isPublic }) => {
    if (typeof isPublic !== "boolean") badInput("public must be a boolean");
    return setSitePublic(config.sitesDir, config.baseUrl, siteId, isPublic);
  });
  add("site.call", ({ siteId, name, input }) =>
    executeSiteFunction(config.sitesDir, siteId, name, input),
  );
  const browser = runtime.tools.browserService;
  add("browser.open", async ({ workspaceId }) => {
    if (!services.browserAvailable)
      throw new RpcError("UNAVAILABLE", "Cloud browser is unavailable on this host.");
    if (!(await listWorkspaces(config)).some((workspace) => workspace.id === workspaceId))
      throw new RpcError("NOT_FOUND", "Workspace not found.");
    return browser.openCloudBrowser(workspaceBrowserKey(workspaceId));
  });
  add("browser.state", ({ browserId }) => browser.cloudState(browserId));
  add("browser.control", ({ browserId, control }) => {
    if (!Check(CloudBrowserControlSchema, control)) badInput("Invalid browser control command.");
    return browser.cloudControl(browserId, control);
  });
  add("browser.credentials.prepare", ({ browserId }) => browser.prepareCloudCredentials(browserId));
  add("browser.credentials.fill", async ({ browserId, credentials }) => {
    if (!Check(CloudBrowserCredentialsSchema, credentials)) badInput("Invalid credential request.");
    try {
      await browser.fillCloudCredentials(browserId, credentials);
    } catch (error) {
      const failure = error as Error & { statusCode?: number };
      throw Object.assign(
        new Error("Credential fill failed. Reopen the login panel and try again."),
        { statusCode: failure.statusCode },
      );
    }
    return {};
  });
  add("auth.status", () => passkeys.getStatus());
  add("auth.setup-code", () => passkeys.issueSetupCode("settings"));
  return async (operation, input, rpc) => {
    const handler = operations.get(operation);
    if (!handler) throw new RpcError("NOT_FOUND", `Unknown owner operation: ${operation}`);
    if (!input || typeof input !== "object" || Array.isArray(input))
      badInput("Operation input must be an object");
    rpc.signal.throwIfAborted();
    try {
      return await handler(input, rpc);
    } catch (error) {
      throw rpcError(error);
    }
  };
}

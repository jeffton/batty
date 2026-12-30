import { normalizeWorkingHours, type WorkingHours } from "@/shared/working-hours";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  ANTIGRAVITY,
  antigravityEffort,
  isAntigravityModel,
  packAntigravityEffort,
} from "./antigravity-effort";
import {
  APP_COLOR_OPTIONS,
  DEFAULT_APP_COLOR,
  legacyAssistantName,
  COSTUMES,
  type AppAppearance,
  type Costume,
  type AppColor,
} from "@/shared/appearance";

export const DEFAULT_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type DefaultThinkingLevel = (typeof DEFAULT_THINKING_LEVELS)[number];

export const DEFAULT_BROWSER_MAX_TABS = 16;
export const DEFAULT_MEMORY_REASONING = "low";

export interface StoredAppOptions {
  workingHours?: WorkingHours;
  savedWorkingHours?: WorkingHours;
  memoryModel?: string;
  memoryFallbackModel?: string;
  memoryFallbackReasoning?: string;
  memoryReasoning?: string;
  memoryLanguage?: string;
  monitoringEnabled?: boolean;
  monitoringFallbackModel?: string;
  monitoringFallbackReasoning?: string;
  authSecret?: string;
  workspacesRoots?: string[];
  webPushSubject?: string;
  assistantName?: string;
  appCostume?: Costume;
  pushTitle?: string;
  braveSearchKey?: string;
  antigravityEnabled?: boolean;
  browserTailscaleSshDestination?: string;
  browserMaxTabs?: number;
  pinnedWorkspaceIds?: string[];
  assistantWorkspaceId?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  baseUrl?: string;
  appTitle?: string;
  appColor?: AppColor;
}

/** Application mount path, never a network origin or URL. */
export type AppBasePath = `/${string}`;

export interface AppOptions {
  workingHours?: WorkingHours;
  savedWorkingHours?: WorkingHours;
  memoryModel: string;
  memoryFallbackModel?: string;
  memoryFallbackReasoning?: string;
  memoryReasoning?: string;
  memoryLanguage: string;
  monitoringEnabled: boolean;
  monitoringFallbackModel?: string;
  monitoringFallbackReasoning?: string;
  authSecret: string;
  workspacesRoots: string[];
  webPushSubject: string;
  assistantName: string;
  appCostume: Costume;
  braveSearchKey?: string;
  antigravityEnabled?: boolean;
  browserTailscaleSshDestination?: string;
  browserMaxTabs?: number;
  pinnedWorkspaceIds: string[];
  assistantWorkspaceId?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  baseUrl: AppBasePath;
  appColor: AppColor;
}

export function stateDirPath(battyDir: string): string {
  return path.join(battyDir, ".batty");
}

export function optionsFilePath(projectRoot: string): string {
  return path.join(stateDirPath(projectRoot), "options.json");
}

function createAuthSecret(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function normalizeBaseUrl(value: unknown): AppBasePath {
  if (value == null) {
    return "/";
  }
  if (typeof value !== "string") {
    throw new Error(`Invalid baseUrl in options.json: ${String(value)}. Expected a URL path.`);
  }

  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === "/") {
    return "/";
  }
  if (
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    /^[a-z][a-z\d+.-]*:/i.test(trimmed) ||
    trimmed.startsWith("//")
  ) {
    throw new Error(`Invalid baseUrl in options.json: ${trimmed}. Expected a URL path.`);
  }

  return `/${trimmed.replace(/^\/+/, "").replace(/\/+$/, "")}`;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeBrowserMaxTabs(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(
      `Invalid browserMaxTabs in options.json: ${String(value)}. Expected a positive safe integer.`,
    );
  }
  return value as number;
}

function assistantName(value: unknown): string {
  const name = normalizeOptionalString(value);
  if (!name) throw new Error("Enter an assistant name");
  return name;
}

function normalizeCostume(value: unknown): Costume {
  if (COSTUMES.some((option) => option.id === value)) return value as Costume;
  throw new Error(`Invalid appCostume: ${String(value)}`);
}

function normalizeAppColor(value: unknown): AppColor {
  // Migrate the removed experimental theme without invalidating saved options.
  if (value == null || value === "neon") {
    return DEFAULT_APP_COLOR;
  }
  if (APP_COLOR_OPTIONS.some((option) => option.id === value)) {
    return value as AppColor;
  }
  throw new Error(
    `Invalid appColor in options.json: ${String(value)}. Expected ${APP_COLOR_OPTIONS.map((option) => option.id).join(", ")}.`,
  );
}

function normalizeThinkingLevel(
  value: unknown,
  setting = "defaultThinkingLevel in options.json",
): DefaultThinkingLevel | undefined {
  if (value == null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(
      `Invalid ${setting}: ${String(value)}. Expected off, minimal, low, medium, high, xhigh, or max.`,
    );
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  if (DEFAULT_THINKING_LEVELS.includes(normalized as DefaultThinkingLevel)) {
    return normalized as DefaultThinkingLevel;
  }

  throw new Error(
    `Invalid ${setting}: ${normalized}. Expected off, minimal, low, medium, high, xhigh, or max.`,
  );
}

function normalizeWorkspacesRoots(options: StoredAppOptions | undefined): string[] {
  const roots = Array.isArray(options?.workspacesRoots) ? options.workspacesRoots : [];

  return [
    ...new Set(
      roots
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ),
  ];
}

function normalizeStoredModelEffort(
  modelId: string | undefined,
  value: unknown,
  setting: string,
): string | undefined {
  if (!modelId) return undefined;
  if (isAntigravityModel(modelId)) {
    return packAntigravityEffort(antigravityEffort(typeof value === "string" ? value : undefined));
  }
  return normalizeThinkingLevel(value, setting);
}

function normalizeStoredOptions(options: StoredAppOptions | undefined): AppOptions {
  const workspacesRoots = normalizeWorkspacesRoots(options);
  const memoryModel = options?.memoryModel ?? "openai-codex/gpt-6-luna";
  const memoryFallbackModel = normalizeOptionalString(options?.memoryFallbackModel);
  const monitoringFallbackModel = normalizeOptionalString(options?.monitoringFallbackModel);

  return {
    authSecret:
      typeof options?.authSecret === "string" && options.authSecret.trim().length > 0
        ? options.authSecret.trim()
        : createAuthSecret(),
    workspacesRoots,
    workingHours: normalizeWorkingHours(options?.workingHours),
    savedWorkingHours: normalizeWorkingHours(options?.savedWorkingHours),
    assistantName: assistantName(
      options?.assistantName ?? legacyAssistantName(options?.appTitle, options?.pushTitle),
    ),
    appCostume: normalizeCostume(options?.appCostume ?? "none"),
    webPushSubject:
      typeof options?.webPushSubject === "string" ? options.webPushSubject.trim() : "",
    braveSearchKey: normalizeOptionalString(options?.braveSearchKey),
    antigravityEnabled: options?.antigravityEnabled,
    browserTailscaleSshDestination: normalizeOptionalString(
      options?.browserTailscaleSshDestination,
    ),
    browserMaxTabs: normalizeBrowserMaxTabs(options?.browserMaxTabs),
    pinnedWorkspaceIds: Array.isArray(options?.pinnedWorkspaceIds)
      ? options.pinnedWorkspaceIds.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )
      : [],
    assistantWorkspaceId: normalizeOptionalString(options?.assistantWorkspaceId),
    defaultProvider: normalizeOptionalString(options?.defaultProvider),
    defaultModel: normalizeOptionalString(options?.defaultModel),
    memoryModel,
    memoryFallbackModel,
    memoryFallbackReasoning: normalizeStoredModelEffort(
      memoryFallbackModel,
      options?.memoryFallbackReasoning,
      "memoryFallbackReasoning in options.json",
    ),
    memoryReasoning: isAntigravityModel(memoryModel)
      ? packAntigravityEffort(antigravityEffort(options?.memoryReasoning))
      : normalizeThinkingLevel(options?.memoryReasoning, "memoryReasoning in options.json"),
    memoryLanguage: options?.memoryLanguage ?? "English",
    monitoringEnabled: options?.monitoringEnabled === true,
    monitoringFallbackModel,
    monitoringFallbackReasoning: normalizeStoredModelEffort(
      monitoringFallbackModel,
      options?.monitoringFallbackReasoning,
      "monitoringFallbackReasoning in options.json",
    ),
    defaultThinkingLevel:
      options?.defaultProvider === ANTIGRAVITY
        ? packAntigravityEffort(antigravityEffort(options.defaultThinkingLevel))
        : normalizeThinkingLevel(options?.defaultThinkingLevel),
    baseUrl: normalizeBaseUrl(options?.baseUrl),
    appColor: normalizeAppColor(options?.appColor),
  };
}

function missingRequiredOptions(options: AppOptions): string[] {
  const missing = options.webPushSubject ? [] : ["webPushSubject"];

  if (options.workspacesRoots.length === 0) {
    missing.unshift("workspacesRoots");
  }

  return missing;
}

export async function readStoredOptions(
  projectRoot: string,
): Promise<StoredAppOptions | undefined> {
  try {
    const content = await fs.readFile(optionsFilePath(projectRoot), "utf8");
    return JSON.parse(content) as StoredAppOptions;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export async function writeStoredOptions(
  projectRoot: string,
  options: StoredAppOptions,
): Promise<void> {
  await fs.mkdir(stateDirPath(projectRoot), { recursive: true });
  const file = optionsFilePath(projectRoot);
  const pending = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(pending, `${JSON.stringify(options, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(pending, file);
  } finally {
    await fs.rm(pending, { force: true });
  }
}

const optionsUpdates = new Map<string, Promise<void>>();

function updateAppOptions(
  projectRoot: string,
  update: (options: AppOptions) => AppOptions,
): Promise<AppOptions> {
  const file = path.resolve(optionsFilePath(projectRoot));
  const result = (optionsUpdates.get(file) ?? Promise.resolve()).then(async () => {
    const stored = await readStoredOptions(projectRoot);
    const next = update(normalizeStoredOptions(stored));
    if (JSON.stringify(stored) !== JSON.stringify(next))
      await writeStoredOptions(projectRoot, next);
    return next;
  });
  const settled = result.then(
    () => {},
    () => {},
  );
  optionsUpdates.set(file, settled);
  void settled.then(() => {
    if (optionsUpdates.get(file) === settled) optionsUpdates.delete(file);
  });
  return result;
}

export function loadAppOptions(projectRoot: string): Promise<AppOptions> {
  return updateAppOptions(projectRoot, (options) => options);
}

export async function ensureOptionsFile(projectRoot: string): Promise<AppOptions> {
  const normalized = await loadAppOptions(projectRoot);
  const missing = missingRequiredOptions(normalized);
  if (missing.length > 0) {
    throw new Error(
      `Missing required options in ${optionsFilePath(projectRoot)}: ${missing.join(", ")}.`,
    );
  }

  return normalized;
}

export function setWorkspacePinned(projectRoot: string, workspaceId: string, pinned: boolean) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    pinnedWorkspaceIds: pinned
      ? [...new Set([...options.pinnedWorkspaceIds, workspaceId])]
      : options.pinnedWorkspaceIds.filter((id) => id !== workspaceId),
  }));
}

export function setAssistantWorkspace(projectRoot: string, assistantWorkspaceId?: string) {
  return updateAppOptions(projectRoot, (options) => ({ ...options, assistantWorkspaceId }));
}

export function setDefaultModel(
  projectRoot: string,
  defaultProvider: string,
  defaultModel: string,
  defaultThinkingLevel?: string,
) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    defaultProvider: normalizeOptionalString(defaultProvider),
    defaultModel: normalizeOptionalString(defaultModel),
    defaultThinkingLevel:
      defaultProvider === ANTIGRAVITY
        ? packAntigravityEffort(defaultThinkingLevel)
        : normalizeThinkingLevel(defaultThinkingLevel),
  }));
}

export function setWorkingHours(projectRoot: string, workingHours?: WorkingHours) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    workingHours,
    savedWorkingHours: workingHours
      ? options.savedWorkingHours
      : (options.workingHours ?? options.savedWorkingHours),
  }));
}

export function setMemoryFallbackModel(
  projectRoot: string,
  memoryFallbackModel?: string,
  memoryFallbackReasoning?: string,
) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    memoryFallbackModel,
    memoryFallbackReasoning: !memoryFallbackModel
      ? undefined
      : isAntigravityModel(memoryFallbackModel)
        ? packAntigravityEffort(memoryFallbackReasoning)
        : normalizeThinkingLevel(
            memoryFallbackReasoning,
            "memoryFallbackReasoning in options.json",
          ),
  }));
}

export function setMemoryLanguage(projectRoot: string, memoryLanguage: string) {
  return updateAppOptions(projectRoot, (options) => ({ ...options, memoryLanguage }));
}

export function setMonitoringEnabled(projectRoot: string, monitoringEnabled: boolean) {
  return updateAppOptions(projectRoot, (options) => ({ ...options, monitoringEnabled }));
}

export function setMonitoringFallbackModel(
  projectRoot: string,
  monitoringFallbackModel?: string,
  monitoringFallbackReasoning?: string,
) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    monitoringFallbackModel,
    monitoringFallbackReasoning: !monitoringFallbackModel
      ? undefined
      : isAntigravityModel(monitoringFallbackModel)
        ? packAntigravityEffort(monitoringFallbackReasoning)
        : normalizeThinkingLevel(
            monitoringFallbackReasoning,
            "monitoringFallbackReasoning in options.json",
          ),
  }));
}

export function setMemoryModel(projectRoot: string, memoryModel: string, memoryReasoning?: string) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    memoryModel,
    memoryReasoning: isAntigravityModel(memoryModel)
      ? packAntigravityEffort(memoryReasoning)
      : normalizeThinkingLevel(memoryReasoning, "memoryReasoning in options.json"),
  }));
}

export function appearanceOf(options: AppOptions): AppAppearance {
  return {
    assistantName: options.assistantName,
    color: options.appColor,
    costume: options.appCostume,
  };
}

export async function setAppearance(projectRoot: string, patch: Partial<AppAppearance>) {
  const saved = await updateAppOptions(projectRoot, (options) => ({
    ...options,
    assistantName: assistantName(patch.assistantName ?? options.assistantName),
    appColor: normalizeAppColor(patch.color ?? options.appColor),
    appCostume: normalizeCostume(patch.costume ?? options.appCostume),
  }));
  return appearanceOf(saved);
}

export function setAntigravityEnabled(projectRoot: string, antigravityEnabled: boolean) {
  return updateAppOptions(projectRoot, (options) => ({ ...options, antigravityEnabled }));
}

export function setBraveSearchKey(projectRoot: string, apiKey: string | undefined) {
  return updateAppOptions(projectRoot, (options) => ({
    ...options,
    braveSearchKey: normalizeOptionalString(apiKey),
  }));
}

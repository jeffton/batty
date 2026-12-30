import type { WorkingHours } from "@/shared/working-hours";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AppAppearance } from "@/shared/appearance";
import { isAntigravityModel } from "./antigravity-effort";
import {
  appearanceOf,
  DEFAULT_BROWSER_MAX_TABS,
  DEFAULT_MEMORY_REASONING,
  ensureOptionsFile,
  stateDirPath,
  type AppBasePath,
} from "./options";

export interface AppConfig {
  workingHours?: WorkingHours;
  savedWorkingHours?: WorkingHours;
  host: string;
  port: number;
  workspacesRoots: string[];
  selfPath: string;
  battyDir: string;
  uploadsDir: string;
  sentFilesDir: string;
  sitesDir: string;
  publicDir: string;
  webPushDir: string;
  webPushSubject: string;
  appearance: AppAppearance;
  braveSearchKey?: string;
  antigravityEnabled?: boolean;
  browserTailscaleSshDestination?: string;
  browserMaxTabs: number;
  defaultProvider?: string;
  defaultModel?: string;
  memoryModel: string;
  memoryFallbackModel?: string;
  memoryFallbackReasoning?: string;
  memoryReasoning?: string;
  memoryLanguage: string;
  monitoringEnabled?: boolean;
  monitoringFallbackModel?: string;
  defaultThinkingLevel?: string;
  baseUrl: AppBasePath;
  cookieName: string;
  authSecret: string;
}

export function resolveBattyDir(argv = process.argv.slice(2)): string {
  const battyDir = argv[0]?.trim();
  if (!battyDir) {
    throw new Error("Missing batty directory argument. Pass the deployment root path as argv[2].");
  }

  return path.resolve(battyDir);
}

export function environmentFilePath(battyDir: string): string {
  return path.join(stateDirPath(battyDir), "environment.json");
}

export async function readEnvironmentFile(battyDir: string): Promise<Record<string, string>> {
  let contents: string;
  try {
    contents = await fs.readFile(environmentFilePath(battyDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(contents) as Record<string, string>;
  } catch {
    throw new Error("Cannot read environment variables: fix invalid JSON in environment.json.");
  }
}

const environmentWrites = new Map<string, Promise<void>>();
const inheritedTypesafeKey = Boolean(process.env.TYPESAFE_API_KEY?.trim());

export function environmentNames(environment: Record<string, string>): string[] {
  return Object.keys(environment)
    .filter((name) => name !== "TYPESAFE_API_KEY" || Boolean(environment[name]?.trim()))
    .sort();
}

export function updateEnvironmentFile(
  battyDir: string,
  name: string,
  value?: string,
): Promise<string[]> {
  const previous = environmentWrites.get(battyDir) ?? Promise.resolve();
  const update = previous.then(async () => {
    const environment = await readEnvironmentFile(battyDir);
    const isTypesafeKey = name === "TYPESAFE_API_KEY";
    const next = isTypesafeKey ? value?.trim() || undefined : value;
    if (next === undefined && !isTypesafeKey && !Object.hasOwn(environment, name)) {
      throw new Error("Environment variable not found");
    }
    const updated = { ...environment };
    if (next !== undefined) updated[name] = next;
    else if (isTypesafeKey && inheritedTypesafeKey) updated[name] = "";
    else delete updated[name];
    const filePath = environmentFilePath(battyDir);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify(updated, null, 2)}\n`, {
        mode: 0o600,
      });
      await fs.rename(temporaryPath, filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true });
    }
    if (next === undefined) delete process.env[name];
    else process.env[name] = next;
    return environmentNames(updated);
  });
  const settled = update.then(
    () => {},
    () => {},
  );
  environmentWrites.set(battyDir, settled);
  void settled.then(() => {
    if (environmentWrites.get(battyDir) === settled) environmentWrites.delete(battyDir);
  });
  return update;
}

export async function loadEnvironmentFile(battyDir: string): Promise<void> {
  for (const [key, value] of Object.entries(await readEnvironmentFile(battyDir))) {
    if (key === "TYPESAFE_API_KEY" && !value.trim()) delete process.env[key];
    else process.env[key] = value;
  }
}

export async function loadConfig(battyDir: string): Promise<AppConfig> {
  await loadEnvironmentFile(battyDir);

  const selfPath = process.env.BATTY_SELF_PATH?.trim() || process.cwd();
  const stateDir = stateDirPath(battyDir);
  const options = await ensureOptionsFile(battyDir);

  return {
    host: process.env.BATTY_HOST ?? "127.0.0.1",
    port: Number(process.env.BATTY_PORT ?? "3148"),
    workspacesRoots: options.workspacesRoots,
    selfPath,
    battyDir,
    uploadsDir: path.join(stateDir, "uploads"),
    sentFilesDir: path.join(stateDir, "sent-files"),
    sitesDir: path.join(stateDir, "sites"),
    publicDir: path.join(selfPath, "dist", "client"),
    webPushDir: path.join(stateDir, "web-push"),
    webPushSubject: options.webPushSubject,
    appearance: appearanceOf(options),
    workingHours: options.workingHours,
    savedWorkingHours: options.savedWorkingHours,
    braveSearchKey: options.braveSearchKey,
    antigravityEnabled: options.antigravityEnabled,
    browserTailscaleSshDestination: options.browserTailscaleSshDestination,
    browserMaxTabs: options.browserMaxTabs ?? DEFAULT_BROWSER_MAX_TABS,
    defaultProvider: options.defaultProvider,
    defaultModel: options.defaultModel,
    memoryModel: options.memoryModel,
    memoryFallbackModel: options.memoryFallbackModel,
    memoryFallbackReasoning: options.memoryFallbackReasoning,
    memoryReasoning: isAntigravityModel(options.memoryModel)
      ? options.memoryReasoning
      : (options.memoryReasoning ?? process.env.BATTY_MEMORY_REASONING ?? DEFAULT_MEMORY_REASONING),
    memoryLanguage: options.memoryLanguage,
    monitoringEnabled: options.monitoringEnabled,
    monitoringFallbackModel: options.monitoringFallbackModel,
    defaultThinkingLevel: options.defaultThinkingLevel,
    baseUrl: options.baseUrl,
    cookieName: "batty2-auth",
    authSecret: options.authSecret,
  };
}

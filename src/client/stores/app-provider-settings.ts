import {
  completeProviderAuth,
  getBattyAgentsFile,
  getModels,
  getProviderAuthStatus,
  setAppearance as setAppearanceRequest,
  setAntigravityEnabled as setAntigravityEnabledRequest,
  setAssistantWorkspace as setAssistantWorkspaceRequest,
  setBattyAgentsFile as setBattyAgentsFileRequest,
  setBraveSearchApiKey as setBraveSearchApiKeyRequest,
  setDefaultModel as setDefaultModelRequest,
  setMemoryFallbackModel as setMemoryFallbackModelRequest,
  setMemoryModel as setMemoryModelRequest,
  setMonitoringEnabled as setMonitoringEnabledRequest,
  setMonitoringFallbackModel as setMonitoringFallbackModelRequest,
  setMemoryLanguage as setMemoryLanguageRequest,
  setProviderApiKey,
  setTypesafeApiKey as setTypesafeApiKeyRequest,
  startProviderAuth,
} from "@/client/lib/api";
import type { SubscriptionProviderId } from "@/shared/provider-auth";
import { applyAppAppearance } from "@/client/lib/appearance";
import { getAppServiceWorkerController } from "@/client/lib/service-worker";
import type { AppAppearance } from "@/shared/appearance";
import type { AppActionContext } from "./app-state";

const pendingModelRefresh = new WeakMap<AppActionContext, Promise<void>>();

export const providerSettingsActions = {
  refreshModels(this: AppActionContext): Promise<void> {
    const existing = pendingModelRefresh.get(this);
    if (existing) return existing;
    const request = (async () => {
      const catalog = await getModels();
      this.models = this.settings.antigravityEnabled
        ? catalog.models
        : catalog.models.filter((model) => model.provider !== "antigravity");
      this.antigravityDiscoveryError = this.settings.antigravityEnabled
        ? catalog.antigravityDiscoveryError
        : undefined;
      this.antigravityAliases = this.settings.antigravityEnabled
        ? catalog.antigravityAliases
        : undefined;
    })().finally(() => {
      if (pendingModelRefresh.get(this) === request) pendingModelRefresh.delete(this);
    });
    pendingModelRefresh.set(this, request);
    return request;
  },

  async refreshProviderAuthStatus(this: AppActionContext): Promise<void> {
    this.providerAuth = await getProviderAuthStatus();
  },

  async startProviderAuth(providerId: SubscriptionProviderId) {
    return startProviderAuth(providerId);
  },

  async completeProviderAuth(
    this: AppActionContext,
    attemptId: string,
    callbackUrl: string,
  ): Promise<void> {
    this.providerAuth = await completeProviderAuth(attemptId, callbackUrl);
    await this.bootstrap();
  },

  async setProviderApiKey(
    this: AppActionContext,
    providerId: "google" | "openrouter",
    apiKey: string,
  ): Promise<void> {
    this.providerAuth = await setProviderApiKey(providerId, apiKey);
    await this.bootstrap();
  },

  async setMemoryLanguage(this: AppActionContext, language: string): Promise<void> {
    this.settings = await setMemoryLanguageRequest(language);
  },

  async setMemoryModel(
    this: AppActionContext,
    modelId: string,
    thinkingLevel?: string,
  ): Promise<void> {
    this.settings = await setMemoryModelRequest(modelId, thinkingLevel);
  },

  async setMemoryFallbackModel(
    this: AppActionContext,
    modelId: string | null,
    thinkingLevel?: string,
  ): Promise<void> {
    this.settings = await setMemoryFallbackModelRequest(modelId, thinkingLevel);
  },

  async setTypesafeApiKey(this: AppActionContext, apiKey: string | null): Promise<void> {
    this.settings.typesafeKeyConfigured = (await setTypesafeApiKeyRequest(apiKey)).configured;
  },

  async setMonitoringEnabled(this: AppActionContext, enabled: boolean): Promise<void> {
    this.settings = await setMonitoringEnabledRequest(enabled);
  },

  async setMonitoringFallbackModel(this: AppActionContext, modelId: string | null): Promise<void> {
    this.settings = await setMonitoringFallbackModelRequest(modelId);
  },

  async setDefaultModel(
    this: AppActionContext,
    modelId: string,
    thinkingLevel?: string,
  ): Promise<void> {
    this.settings = await setDefaultModelRequest(modelId, thinkingLevel);
  },

  async setAssistantWorkspace(this: AppActionContext, workspaceId: string): Promise<void> {
    this.workspaces = await setAssistantWorkspaceRequest(workspaceId);
    await this.bootstrap();
  },

  async setAppearance(this: AppActionContext, appearance: Partial<AppAppearance>): Promise<void> {
    this.settings = await setAppearanceRequest(appearance);
    applyAppAppearance(this.settings.appearance);
    getAppServiceWorkerController()?.postMessage({ type: "refresh-app-shell" });
  },

  async setAntigravityEnabled(this: AppActionContext, enabled: boolean): Promise<void> {
    this.settings = await setAntigravityEnabledRequest(enabled);
    if (!enabled) {
      this.models = this.models.filter((model) => model.provider !== "antigravity");
      this.antigravityDiscoveryError = undefined;
      this.antigravityAliases = undefined;
    }
  },

  async setBraveSearchApiKey(this: AppActionContext, apiKey: string): Promise<void> {
    this.settings = await setBraveSearchApiKeyRequest(apiKey);
  },

  async getBattyAgentsFile(): Promise<string> {
    return (await getBattyAgentsFile()).content;
  },

  async setBattyAgentsFile(content: string): Promise<string> {
    return (await setBattyAgentsFileRequest(content)).content;
  },
};

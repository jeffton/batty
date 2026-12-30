import type {
  AntigravityUsage,
  AppSettingsStatus,
  AuthStatus,
  ProviderAuthStatus,
  ProviderAuthAttemptStatus,
  ProviderUsageUpdate,
  McpAuthAttempt,
  SessionState,
  ModelCatalog,
  ModelOption,
  WorkspaceInfo,
} from "@/shared/types";
import { DEFAULT_APPEARANCE } from "@/shared/appearance";
export type ConnectionState = "online" | "offline" | "connecting";
export type AppActionContext = ReturnType<typeof createAppState> & Record<string, any>;
export function createAppState() {
  return {
    orchestrationVersion: 0,
    cronVersion: 0,
    authenticated: false,
    draftScope: undefined as string | undefined,
    bootstrapped: false,
    bootstrapFailed: false,
    auth: {
      passkeyCount: 0,
      passkeyLoginAvailable: false,
      registrationOpen: false,
      setupRequired: false,
    } as AuthStatus,
    providerAuth: { providers: [] } as ProviderAuthStatus,
    providerAuthAttempts: {} as Record<string, ProviderAuthAttemptStatus>,
    mcpAuthAttempts: {} as Record<string, McpAuthAttempt>,
    authAttemptsVersion: 0,
    providerUsage: undefined as ProviderUsageUpdate | undefined,
    antigravityUsage: undefined as AntigravityUsage | undefined,
    serverBuildId: undefined as string | undefined,
    wellbeing: undefined as import("@/shared/wellbeing").WellbeingStatus | undefined,
    serverClockOffset: 0,
    settings: {
      braveSearchConfigured: false,
      antigravityEnabled: false,
      monitoringEnabled: false,
      typesafeKeyConfigured: false,
      appearance: { ...DEFAULT_APPEARANCE },
    } as AppSettingsStatus,
    models: [] as ModelOption[],
    antigravityDiscoveryError: undefined as string | undefined,
    antigravityAliases: undefined as ModelCatalog["antigravityAliases"],
    workspaces: [] as WorkspaceInfo[],
    activeSession: undefined as SessionState | undefined,
    connectionState: "connecting" as ConnectionState,
    authError: undefined as string | undefined,
    lastError: undefined as string | undefined,
    loadingOlderMessages: false,
  };
}

import type { Credential } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  AntigravityUsage,
  ProviderUsage,
  ProviderUsageUpdate,
  ProviderUsageWindow,
} from "@/shared/types";
import { readAntigravityUsage } from "./antigravity-usage";
import { UsageCache, USAGE_CACHE_TTL_MS } from "./usage-cache";

const OPENAI_CODEX_PROVIDER = "openai-codex";
const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

interface WhamUsageWindow {
  used_percent: number;
  limit_window_seconds: number;
  reset_at: number;
}

interface WhamRateLimit {
  primary_window?: WhamUsageWindow;
  secondary_window?: WhamUsageWindow;
}

interface WhamAdditionalRateLimit {
  limit_name: string;
  metered_feature: string;
  rate_limit?: WhamRateLimit;
}

interface WhamUsageResponse {
  rate_limit?: WhamRateLimit;
  additional_rate_limits?: WhamAdditionalRateLimit[];
}

function toUsageWindow(id: string, window: WhamUsageWindow): ProviderUsageWindow {
  return {
    id,
    usedPercent: window.used_percent,
    windowSeconds: window.limit_window_seconds,
    resetsAt: window.reset_at * 1000,
  };
}

function windowsForRateLimit(
  rateLimit: WhamRateLimit | undefined,
  prefix = "",
): ProviderUsageWindow[] {
  return [
    ...(rateLimit?.primary_window
      ? [toUsageWindow(`${prefix}primary`, rateLimit.primary_window)]
      : []),
    ...(rateLimit?.secondary_window
      ? [toUsageWindow(`${prefix}secondary`, rateLimit.secondary_window)]
      : []),
  ];
}

function toUsage(response: WhamUsageResponse): ProviderUsage {
  const modelWindows: Record<string, ProviderUsageWindow[]> = {};
  for (const limit of response.additional_rate_limits ?? []) {
    const model = limit.limit_name.toLowerCase();
    modelWindows[model] = [
      ...(modelWindows[model] ?? []),
      ...windowsForRateLimit(limit.rate_limit, `${limit.metered_feature}:`),
    ];
  }
  return { windows: windowsForRateLimit(response.rate_limit), modelWindows };
}

const noOpenAIUsage: ProviderUsageUpdate = {
  provider: OPENAI_CODEX_PROVIDER,
  usage: { windows: [] },
};

export class ProviderUsageService {
  private readonly fetchUsage: typeof fetch;
  private readonly openAI: UsageCache<ProviderUsageUpdate>;
  readonly antigravity: UsageCache<AntigravityUsage>;
  private antigravityScope?: string;
  private antigravityEpoch = 0;

  constructor(
    private readonly modelRuntime: Pick<ModelRuntime, "getAuth">,
    private readonly readCredential: (providerId: string) => Credential | undefined,
    {
      fetchUsage = fetch,
      now = Date.now,
      antigravityEnabled = false,
      fetchAntigravityUsage = readAntigravityUsage,
    }: {
      fetchUsage?: typeof fetch;
      now?: () => number;
      antigravityEnabled?: boolean;
      fetchAntigravityUsage?: () => Promise<AntigravityUsage>;
    } = {},
  ) {
    this.fetchUsage = fetchUsage;
    if (antigravityEnabled) this.antigravityScope = "0";
    this.openAI = new UsageCache(
      () => this.accountId(),
      () => noOpenAIUsage,
      (account, previous) => this.refresh(account, previous?.usage),
      now,
    );
    this.antigravity = new UsageCache(
      () => this.antigravityScope,
      (scope) => ({ status: scope === undefined ? "disabled" : "loading" }),
      () => fetchAntigravityUsage(),
      now,
    );
  }

  setAntigravityEnabled(enabled: boolean) {
    if (enabled === (this.antigravityScope !== undefined)) return;
    this.antigravityScope = enabled ? String(++this.antigravityEpoch) : undefined;
    this.antigravity.scopeChanged();
  }

  async getUsage(provider: string, model: string): Promise<ProviderUsage> {
    if (provider !== OPENAI_CODEX_PROVIDER) return { windows: [] };
    const { scope, snapshot } = await this.openAI.get();
    if (scope !== this.accountId()) return this.getUsage(provider, model);
    if (snapshot.error) throw new Error(snapshot.error);
    const usage = snapshot.usage!;
    return {
      windows: [...usage.windows, ...(usage.modelWindows?.[model.toLowerCase()] ?? [])],
    };
  }

  subscribe(callback: (snapshot: ProviderUsageUpdate) => void): () => void {
    return this.openAI.subscribe(callback);
  }

  private accountId(): string | undefined {
    const credential = this.readCredential(OPENAI_CODEX_PROVIDER);
    return credential?.type === "oauth" && typeof credential.accountId === "string"
      ? credential.accountId
      : undefined;
  }

  private async refresh(
    accountId: string,
    lastUsage?: ProviderUsage,
  ): Promise<ProviderUsageUpdate> {
    let snapshot: ProviderUsageUpdate;
    try {
      const auth = await this.modelRuntime.getAuth(OPENAI_CODEX_PROVIDER, {
        minOAuthValidityMs: USAGE_CACHE_TTL_MS,
      });
      const credential = this.readCredential(OPENAI_CODEX_PROVIDER);
      if (accountId !== this.accountId()) {
        return { provider: OPENAI_CODEX_PROVIDER, usage: { windows: [] } };
      }
      if (auth === undefined || credential?.type !== "oauth") {
        throw new Error("ChatGPT usage authentication unavailable");
      }
      const response = await this.fetchUsage(WHAM_USAGE_URL, {
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${credential.access}`,
          "chatgpt-account-id": accountId,
          originator: "pi",
        },
      });
      if (!response.ok) {
        throw new Error(`ChatGPT usage request failed: ${response.status} ${response.statusText}`);
      }
      snapshot = {
        provider: OPENAI_CODEX_PROVIDER,
        usage: toUsage((await response.json()) as WhamUsageResponse),
      };
    } catch (error) {
      snapshot = {
        provider: OPENAI_CODEX_PROVIDER,
        ...(lastUsage ? { usage: lastUsage } : {}),
        error: error instanceof Error ? error.message : String(error),
      };
    }
    return snapshot;
  }
}

import type { ModelCatalog } from "@/shared/types";
import {
  type AntigravitySession,
  effortOption,
  initializeAntigravity,
  modelOption,
  setAntigravityOption,
} from "./antigravity-config";
import { AntigravityTransport, createAntigravityWorkspace } from "./antigravity-transport";

import { ANTIGRAVITY } from "./antigravity-effort";

export { ANTIGRAVITY };
export const ANTIGRAVITY_DISABLED = "Antigravity is disabled in Settings → Auth";

export class AntigravityModels {
  private current: ModelCatalog = { models: [] };
  private pending?: Promise<ModelCatalog>;

  constructor(
    private readonly executable = "agy",
    private readonly enabled: () => boolean = () => true,
  ) {}

  option(id: string) {
    return this.current.models.find((model) => model.id === id);
  }

  async find(id: string) {
    return this.option(id) ?? (await this.list()).models.find((model) => model.id === id);
  }

  async validate(id: string, level: string | undefined) {
    const model = await this.find(id);
    if (!model)
      throw new Error(
        this.current.antigravityDiscoveryError ?? `Antigravity does not offer model ${id}`,
      );
    if (level !== undefined && !model.thinkingLevels.includes(level))
      throw new Error(`Antigravity model ${id} does not offer effort ${level}`);
  }

  snapshot(): ModelCatalog {
    return this.current;
  }

  list(): Promise<ModelCatalog> {
    return (this.pending ??= this.discover()
      .then((catalog) => (this.current = catalog))
      .finally(() => {
        this.pending = undefined;
      }));
  }

  private async discover(): Promise<ModelCatalog> {
    if (!this.enabled()) return { models: [] };
    try {
      return await discoverModels(this.executable, this.enabled);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        (error instanceof Error &&
          error.message === "Antigravity ACP (-32000): Authentication required")
      )
        return { models: [] };

      const reason = error instanceof Error ? error.message : String(error);
      const antigravityDiscoveryError = `Antigravity model discovery failed: ${reason}`;
      console.warn(antigravityDiscoveryError);
      return { models: [], antigravityDiscoveryError };
    }
  }
}

async function discoverModels(executable: string, enabled: () => boolean): Promise<ModelCatalog> {
  if (!enabled()) return { models: [] };
  const workspace = await createAntigravityWorkspace();
  if (!enabled()) {
    await workspace.close();
    return { models: [] };
  }
  const transport = new AntigravityTransport(workspace.cwd, executable, (message) => {
    if (message.id !== undefined) transport.unsupported(message.id);
  });
  const timer = setTimeout(() => transport.fail(new Error("timed out")), 10_000).unref();
  try {
    const capabilities = await initializeAntigravity(transport);
    const scope = { cwd: workspace.cwd, mcpServers: [] };
    const session = await transport.request<AntigravitySession>("session/new", scope);
    const { sessionId } = session;
    const models = [];
    const aliases: NonNullable<ModelCatalog["antigravityAliases"]> = {};
    const model = modelOption(session);
    for (const { value, name } of model.options) {
      const selection = await setAntigravityOption(transport, sessionId, model, value);
      if (modelOption(selection).currentValue !== value)
        throw new Error(`Antigravity did not select model ${value}`);
      const effort = effortOption(selection);
      const id = `${ANTIGRAVITY}/${value}`;
      models.push({
        id,
        label: `${name} · Antigravity CLI`,
        provider: ANTIGRAVITY,
        thinkingLevels: effort?.options.map(({ value }) => value) ?? [],
        supportsImages: capabilities.promptCapabilities?.image === true,
      });
      if (!session.models || !effort) continue;
      for (const { value: thinkingLevel } of effort.options) {
        await setAntigravityOption(transport, sessionId, effort, thinkingLevel);
        const resumed = await transport.request<AntigravitySession>("session/resume", {
          ...scope,
          sessionId,
        });
        if (
          modelOption(resumed).currentValue !== value ||
          effortOption(resumed)?.currentValue !== thinkingLevel
        )
          throw new Error(`Antigravity did not retain effort ${thinkingLevel} for ${value}`);
        const variant = resumed.models?.currentModelId;
        if (variant && variant !== value)
          aliases[`${ANTIGRAVITY}/${variant}`] = { id, thinkingLevel };
      }
    }
    await transport.request("session/close", { sessionId });
    return { models, antigravityAliases: aliases };
  } finally {
    clearTimeout(timer);
    try {
      await transport.close();
    } finally {
      await workspace.close();
    }
  }
}

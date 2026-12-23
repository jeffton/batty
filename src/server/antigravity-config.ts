import type { AntigravityTransport } from "./antigravity-transport";

type ConfigOption = {
  id: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: { value: string; name: string }[];
};

export type AntigravitySession = {
  sessionId: string;
  configOptions: ConfigOption[];
  models?: { currentModelId: string; availableModels: { modelId: string }[] };
};

type SessionConfig = Pick<AntigravitySession, "configOptions">;

export async function initializeAntigravity(transport: AntigravityTransport) {
  const initialize = await transport.request<{
    protocolVersion: number;
    agentCapabilities: { promptCapabilities?: { image?: boolean } };
  }>("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "batty", version: "0.1.0" },
  });
  if (initialize.protocolVersion !== 1)
    throw new Error(`Unsupported Antigravity ACP version: ${initialize.protocolVersion}`);
  return initialize.agentCapabilities;
}

export function modelOption({ configOptions }: SessionConfig) {
  const option = configOptions.find(
    ({ category, type }) => category === "model" && type === "select",
  );
  if (!option) throw new Error("Antigravity ACP did not advertise a model selector");
  return option;
}

export function effortOption({ configOptions }: SessionConfig) {
  return configOptions.find(
    ({ category, type }) => category === "thought_level" && type === "select",
  );
}

export async function setAntigravityOption(
  transport: AntigravityTransport,
  sessionId: string,
  option: ConfigOption,
  value: string,
) {
  return transport.request<SessionConfig>("session/set_config_option", {
    sessionId,
    configId: option.id,
    value,
  });
}

export async function configureAntigravityTurn(
  transport: AntigravityTransport,
  session: AntigravitySession,
  modelId: string,
  effort: string | undefined,
  resume: () => Promise<AntigravitySession>,
  optionalEffort = false,
) {
  const model = modelOption(session);
  if (!model.options.some(({ value }) => value === modelId)) {
    if (!session.models?.availableModels.some((variant) => variant.modelId === modelId))
      throw new Error(`Antigravity does not offer model ${modelId}`);
    // Persisted jobs and conversations can still select AGY's exact variant ID.
    await transport.request("session/set_model", { sessionId: session.sessionId, modelId });
    if (
      !optionalEffort &&
      effort !== undefined &&
      effortOption(await resume())?.currentValue !== effort
    )
      throw new Error(`Select an Antigravity base model to set effort separately from ${modelId}`);
    return;
  }
  const selection = await setAntigravityOption(transport, session.sessionId, model, modelId);
  if (modelOption(selection).currentValue !== modelId)
    throw new Error(`Antigravity did not select model ${modelId}`);
  if (effort === undefined) return;
  const level = effortOption(selection);
  if (!level?.options.some(({ value }) => value === effort)) {
    if (optionalEffort) return;
    throw new Error(`Antigravity model ${modelId} does not offer effort ${effort}`);
  }
  const updated = await setAntigravityOption(transport, session.sessionId, level, effort);
  if (effortOption(updated)?.currentValue !== effort)
    throw new Error(`Antigravity did not select effort ${effort} for ${modelId}`);
}

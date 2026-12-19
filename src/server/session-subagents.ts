import type { ConversationId } from "@earendil-works/pi-durable";
import type { RunningSubagent } from "@/shared/types";
import { presentedThinkingLevel } from "./antigravity-effort";
import { context, type Runtime } from "./runtime";

export async function listSessionSubagents(
  runtime: Runtime,
  parentId: ConversationId,
): Promise<RunningSubagent[]> {
  const workers = await runtime.orchestration.listRunning(parentId);
  return [
    ...(await Promise.all(
      workers.map(async (worker) => {
        const agent = await (await runtime.conversation(worker.sessionId)).agent(context);
        const selection = agent.model
          ? runtime.describeModel(
              `${agent.model.provider}/${agent.model.modelId}`,
              presentedThinkingLevel(agent.model.provider, agent.thinkingLevel),
            )
          : undefined;
        return {
          ...worker,
          sessionPath: `durable:${worker.sessionId}`,
          parentSessionId: String(worker.parentId),
          ...selection,
          thinkingLevel: selection?.thinkingLevel ?? "off",
          startedAtMs: worker.startedAtMs,
        };
      }),
    )),
    ...runtime.remotes.tasks(parentId),
  ];
}

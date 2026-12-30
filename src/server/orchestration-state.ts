import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";

import { type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  defineDoc,
  type Agent,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type EntryId,
  type Harness,
  type ModelRef,
  type SubmissionId,
  type TaskId,
} from "@earendil-works/pi-durable";

import type { WorkspaceInfo } from "../shared/types.js";

import { type RuntimeNotice } from "./runtime-notices.js";

import type { AttachmentSelection, MessagePresentation } from "./message-presentation.js";

import { type WorkerRecord } from "./orchestration-history";

export type PrepareAgent = (cwd: string, agent: Agent, context: Context) => Promise<AgentChange>;
export type SingleScheduleInput =
  | { kind: "at"; at?: string; in?: string }
  | { kind: "every"; every: string }
  | { kind: "cron"; expression: string; timezone?: string };
export type ScheduleInput =
  | SingleScheduleInput
  | { kind: "multiple"; triggers: SingleScheduleInput[] };
export type SingleSchedule =
  | { kind: "at"; at: string }
  | { kind: "every"; every: string; everyMs: number }
  | { kind: "cron"; expression: string; timezone: string };
export type Schedule =
  | SingleSchedule
  | { kind: "multiple"; triggers: (SingleSchedule & { nextAt?: number })[] };
export type CronDelivery = "direct" | "assistant";
export type CronJobInput = {
  title: string;
  delivery?: CronDelivery;
  workspaceId?: string;
  enabled?: boolean;
  prompt: string;
  model?: string;
  thinkingLevel?: string;
  schedule: ScheduleInput;
};
export type CronJob = {
  title: string;
  delivery?: CronDelivery;
  id: string;
  workspaceId: string;
  enabled: boolean;
  prompt: string;
  model?: string;
  thinkingLevel?: string;
  schedule: Schedule;
  nextAt?: number;
  retryAt?: number;
  createdAt: number;
  updatedAt: number;
};
export function cronJobView(job: CronJob): CronJob {
  const fields: CronJob = {
    id: job.id,
    title: job.title,
    workspaceId: job.workspaceId,
    enabled: job.enabled,
    prompt: job.prompt,
    model: job.model,
    thinkingLevel: job.thinkingLevel,
    schedule: job.schedule,
    delivery: job.delivery,
    nextAt: job.nextAt,
    retryAt: job.retryAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as CronJob;
}

type Worker = WorkerRecord;
export type CronRun = {
  id: string;
  jobId: string;
  workspaceId: string;
  scheduledAt: number;
  startedAt: number;
  taskId: TaskId<string>;
  sessionId: string;
  status: "running" | "completed" | "failed" | "aborted";
  finishedAt?: number;
  output?: string;
  job?: CronJob;
};

/** Session-wide worker registry; subagent results belong to their spawning parent. */
export const OrchestrationDoc = defineDoc<{
  mainId?: ConversationId;
  workers: Record<string, Worker>;
  calls: Record<string, { workerId: string; taskId: TaskId<string> }>;
  joins?: Record<string, TaskId>;
  joinParents?: Record<string, SubmissionId>;
  jobs: Record<string, CronJob>;
  runs: Record<string, CronRun>;
  archived?: boolean;
}>({
  kind: "batty.orchestration",
  version: 1,
  scope: "session",
  initial: () => ({ workers: {}, calls: {}, jobs: {}, runs: {} }),
  checkpointWhen: (_, __, info) => info.deltasSinceBase >= 31,
});

export type WorkerMonitorPendingFlag = {
  taskId?: TaskId;
  callId: string;
  outerCallId?: string;
  nested?: boolean;
  toolName: string;
  toolArgs: string;
  category: import("../shared/types.js").MonitorCategory;
  score: number;
  scores: Record<string, number>;
  model: string;
  reason?: string;
};

export type WorkerMonitorState = {
  assignmentId: TaskId<string>;
  handedOver: boolean;
  modelSwitched?: boolean;
  pendingContinue?: boolean;
  continueSubmissionId?: SubmissionId;
  originalModel?: ModelRef | null;
  originalThinkingLevel?: ModelThinkingLevel;
  fallbackLabel?: string;
  handoverReport?: string;
  handoverReportSent?: boolean;
  pendingFlags?: WorkerMonitorPendingFlag[];
  reviewedAnswerEntryIds?: EntryId[];
};

export type AgentMonitorFallback = {
  model: ModelRef;
  thinkingLevels: readonly string[];
  label: string;
};

export type SecondOpinionEvaluator = (
  request: import("./agent-monitor-second-opinion.js").SecondOpinionRequest,
  signal?: AbortSignal,
) => Promise<import("./agent-monitor-second-opinion.js").SecondOpinionVerdict>;

export interface AgentMonitorConfig {
  isEnabled(): boolean;
  fallbackSelection(): Promise<AgentMonitorFallback | undefined>;
  threshold?(): number;
  hasApiKey?(): boolean;
  antigravityEnabled?(): boolean;
  evaluate?: typeof import("./agent-monitor-jev.js").evaluateWithJev;
  secondOpinion?: SecondOpinionEvaluator;
}

export type WorkerMetadata = {
  workspaceId?: string;
  parentId?: ConversationId;
  isSubagent: boolean;
  isCron: boolean;
  cronJobId?: string;
  latestResultAssignment?: TaskId<string>;
  monitor?: WorkerMonitorState;
  completion?: {
    owner: TaskId<string>;
    retiring?: boolean;
    inputs: SubmissionId[];
    waits: Record<string, TaskId<null>>;
    children?: Record<
      string,
      TaskId<string> | import("./orchestration-await-group").RemoteAwaitTarget
    >;
    stoppedChildren?: string[];
  };
};

export const WorkerDoc = defineDoc<
  WorkerMetadata & {
    latestReport?: {
      taskId: TaskId;
      assignmentId: TaskId<string>;
      text: string;
      presentation: MessagePresentation & Record<string, JsonValue>;
    };
  }
>({
  kind: "batty.worker",
  checkpointWhen: () => false,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ isSubagent: false, isCron: false }),
});

export interface OrchestrationConfig {
  resolvePresentation?: OrchestrationServices["resolvePresentation"];
  resolveFileSource?: OrchestrationServices["resolveFileSource"];
  validateAntigravityModel?: OrchestrationServices["validateAntigravityModel"];
  workerThinkingLevels?: OrchestrationServices["workerThinkingLevels"];
  agentMonitor?: AgentMonitorConfig;
  config?: unknown;
  fileStorage?: import("./worker-files").WorkerFileStorage;
  workspaces?:
    | readonly WorkspaceInfo[]
    | (() => readonly WorkspaceInfo[] | Promise<readonly WorkspaceInfo[]>);
  mainId?: ConversationId;
  prepareAgent?: PrepareAgent;
  /** Used when the host's workspace list is managed by a service. */
  resolveWorkspace?: (
    id?: string,
    parentId?: ConversationId,
  ) => Promise<Pick<WorkspaceInfo, "id" | "path">>;
  onError?: (error: unknown) => void;
}

export type RunChange = {
  cwd?: string | null;
  model?: ModelRef | null;
  thinkingLevel?: ModelThinkingLevel | null;
};
export interface AuthenticatedSteeringPeer {
  instanceId: string;
  label: string;
  actor?: { kind: "agent" | "main"; sessionId: string };
}
export type DeliveryInput = {
  delivery?: CronDelivery;
  remoteAssignment?: { grantId: string; requestId: string };
  steeringPeer?: AuthenticatedSteeringPeer;
  transferAction?: "run" | "resume" | "queue";
  workerId: string;
  childId: ConversationId;
  mainId: ConversationId;
  prompt: string;
  notice?: RuntimeNotice;
  files?: import("./worker-files").WorkerInputFile[];
  report: boolean;
  previous?: TaskId<string>;
  parentAssignment?: TaskId<string>;
  runId?: string;
  change?: RunChange;
  workspaceId?: string;
};
export interface RemoteWorkerService {
  reconcileChildren?(
    parentId: ConversationId,
    owner: TaskId<string>,
    context: Context,
    signal?: AbortSignal,
  ): Promise<"resolved" | "pending" | "offline">;
  waitForChildren?(
    parentId: ConversationId,
    owner: TaskId<string>,
    signal: AbortSignal,
    context: Context,
  ): Promise<void>;
  awaitTarget(
    sessionId: string,
    isMain: boolean,
    api: import("./orchestration-workers").WorkerCommandContext,
    context: Context,
  ): Promise<import("./orchestration-await-group").RemoteAwaitTarget>;
  waitForAssignment(
    target: import("./orchestration-await-group").RemoteAwaitTarget,
    signal?: AbortSignal,
  ): Promise<{ status: string; text?: string; presentation?: MessagePresentation }>;
  join(
    input: { node: string; session: string; assignmentId: string; parentId: ConversationId },
    signal: AbortSignal,
    waiter: TaskId,
  ): Promise<void>;
  command(
    args: import("./orchestration-workers").WorkerCommand,
    api: import("./orchestration-workers").WorkerCommandContext,
    context: Context,
  ): Promise<import("@earendil-works/pi-durable").ToolExecutionResult>;
  list(): unknown[];
  workspaces(node?: string, includePeers?: boolean): Promise<unknown>;
  models(
    node?: string,
    modelPrefix?: string,
  ): Promise<import("../shared/remotes").WorkerModelCatalog>;
}

export interface OrchestrationServices {
  workerMetadata(id: ConversationId, ctx: Context): Promise<Readonly<WorkerMetadata> | undefined>;
  resolvePresentation(
    conversationId: ConversationId,
    selection: AttachmentSelection,
  ): Promise<MessagePresentation>;
  resolveFileSource?(ref: string): Promise<{ name: string; path: string }>;
  validateAntigravityModel?(modelId: string, effort: string | undefined): Promise<void>;
  workerThinkingLevels?(model: ModelRef): Promise<readonly string[] | undefined>;
  readonly agentMonitor?: AgentMonitorConfig;
  readonly onError?: (error: unknown) => void;
  readonly fileStorage?: import("./worker-files").WorkerFileStorage;
  readonly remoteWorkers?: RemoteWorkerService;
  readonly harness: Harness;
  readonly main: Conversation;
  readonly prepareAgent: PrepareAgent | undefined;
  workspace(id?: string, parentId?: ConversationId): Promise<Pick<WorkspaceInfo, "id" | "path">>;
}

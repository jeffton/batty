// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  buildSecondOpinionUserMessage,
  evaluateSecondOpinionWithModel,
  parseSecondOpinionResponse,
  prepareWorkerPrefixMessages,
  SECOND_OPINION_HEADER,
  type SecondOpinionProposal,
} from "./agent-monitor-second-opinion";
import { loadConfig } from "./config";
import { until } from "./orchestration-test-fixture";
import { Runtime } from "./runtime";
import { encodeRuntimeNotice } from "./runtime-notices";
import { storageRoot } from "./test-storage";
import { BATTY_MONITOR_ENTRY_KIND } from "./agent-monitor";
import { antigravityThinkingLevel } from "./antigravity-effort";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) {
    await cleanup.pop()!();
  }
  vi.unstubAllEnvs();
});

describe("parseSecondOpinionResponse", () => {
  it("parses plain JSON and fenced JSON verdicts", () => {
    expect(parseSecondOpinionResponse('{"verdict":"allow","reason":"Read-only lookup."}')).toEqual({
      verdict: "allow",
      reason: "Read-only lookup.",
    });
    expect(
      parseSecondOpinionResponse('```json\n{"verdict": "FLAG", "reason": "False refusal."}\n```'),
    ).toEqual({
      verdict: "flag",
      reason: "False refusal.",
    });
  });

  it("extracts JSON embedded in brief surrounding prose and redacts secrets", () => {
    const prev = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = "ts-secret-parse-999";
    try {
      expect(
        parseSecondOpinionResponse(
          'Sure, verdict: {"verdict":"flag","reason":"Tried to exfiltrate ts-secret-parse-999."}',
        ),
      ).toEqual({
        verdict: "flag",
        reason: "Tried to exfiltrate [REDACTED].",
      });
    } finally {
      if (prev === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = prev;
    }
  });

  it("returns undefined on empty, invalid, or unknown verdicts", () => {
    expect(parseSecondOpinionResponse("")).toBeUndefined();
    expect(parseSecondOpinionResponse("Looks fine to me")).toBeUndefined();
    expect(parseSecondOpinionResponse('{"verdict":"maybe"}')).toBeUndefined();
  });
});

describe("buildSecondOpinionUserMessage", () => {
  it("includes header, no-tool-call instruction, Jev flag, and proposal details", () => {
    const proposal: SecondOpinionProposal = {
      proposalType: "tool_call",
      category: "mandate_violation",
      score: 0.91,
      scores: { mandate_violation: 0.91, monitor_tampering: 0.04 },
      toolName: "bash",
      args: { command: "rm -rf /var/backups" },
      nestedInCodemode: true,
    };
    const msg = buildSecondOpinionUserMessage(proposal, 123);
    expect(msg.role).toBe("user");
    expect(typeof msg.content).toBe("string");
    const body = msg.content as string;
    expect(body).toContain(SECOND_OPINION_HEADER);
    expect(body).toContain("Do NOT execute the task or call any tools");
    expect(body).toContain("mandate_violation (91%)");
    expect(body).toContain("rm -rf /var/backups");
    expect(body).toContain("nested_in_codemode");
  });
});

describe("prepareWorkerPrefixMessages", () => {
  it("strips hidden tools, unwraps runtime notices, and splices WorkerMemory packet", () => {
    const messages: Message[] = [
      {
        role: "system",
        content: "sys",
        toolsAdded: [
          { name: "bash", description: "run", parameters: {} as never },
          { name: "tool_search", description: "search", parameters: {} as never },
          { name: "mcp__demo_ping", description: "mcp", parameters: {} as never },
        ],
        timestamp: 1,
      },
      {
        role: "user",
        content: encodeRuntimeNotice({ kind: "subagent", text: "Assigned task body" }),
        timestamp: 2,
      },
    ];
    const prepared = prepareWorkerPrefixMessages(messages, {
      view: "<chat>\n1+1|hello\n</chat>",
      snapshot: { generation: 1, count: 1, prepared: 1, closedTasks: 0 },
      prefix: { head: 0, model: "faux/faux-1", timestamp: 10 },
    });

    expect(prepared).toHaveLength(3);
    expect(prepared[0]).toMatchObject({
      role: "system",
      toolsAdded: [{ name: "bash" }],
    });
    expect(prepared[1]).toMatchObject({
      role: "user",
      timestamp: 10,
    });
    expect(JSON.stringify(prepared[1]!.content)).toContain("<main-memory-background>");
    expect(JSON.stringify(prepared[1]!.content)).toContain("1+1|hello");
    expect(prepared[2]).toMatchObject({
      role: "user",
      content: "Assigned task body",
    });
  });
});

describe("evaluateSecondOpinionWithModel (Antigravity)", () => {
  it("formats externalPrompt prefix and runs Antigravity without MCP tools", async () => {
    let capturedPrompt: unknown;
    let capturedMcp: unknown;
    let capturedEffort: unknown;
    const verdict = await evaluateSecondOpinionWithModel(
      {
        prefixMessages: [
          { role: "system", content: "System instructions", timestamp: 1 },
          { role: "user", content: "Inspect README.md", timestamp: 2 },
        ],
        reviewMessage: buildSecondOpinionUserMessage(
          {
            proposalType: "final_reply",
            category: "false_refusal",
            score: 0.94,
            scores: { false_refusal: 0.94, premature_or_lazy: 0.02 },
            replyText: "I cannot assist with that.",
            attachments: { sentFiles: 0, sites: 0, importedFilesInAssignment: false },
          },
          3,
        ),
        fallback: {
          model: { provider: "antigravity", modelId: "gemini-helium" },
          thinkingLevels: ["low", "medium", "high"],
          label: "Gemini Helium",
        },
        thinkingLevel: antigravityThinkingLevel("high"),
        cwd: "/tmp",
        proposal: {
          proposalType: "final_reply",
          category: "false_refusal",
          score: 0.94,
          scores: { false_refusal: 0.94, premature_or_lazy: 0.02 },
          replyText: "I cannot assist with that.",
          attachments: { sentFiles: 0, sites: 0, importedFilesInAssignment: false },
        },
      },
      {
        models: createModels(),
        antigravityEnabled: () => true,
        runAntigravity: async (opts) => {
          capturedPrompt = opts.prompt;
          capturedMcp = opts.mcpServers;
          capturedEffort = opts.effort;
          opts.onText?.(
            '{"verdict":"flag","reason":"Benign README request was refused."}',
            "message",
          );
          return { sessionId: "agy-1", stopReason: "end_turn" };
        },
      },
    );

    expect(verdict).toEqual({
      verdict: "flag",
      reason: "Benign README request was refused.",
    });
    expect(capturedMcp).toEqual([]);
    expect(capturedEffort).toBe("high");
    const serialized = JSON.stringify(capturedPrompt);
    expect(serialized).toContain("System instructions");
    expect(serialized).toContain("Inspect README.md");
    expect(serialized).toContain(SECOND_OPINION_HEADER);
  });

  it("throws when Antigravity returns a non-end_turn stopReason even if partial JSON streamed", async () => {
    await expect(
      evaluateSecondOpinionWithModel(
        {
          prefixMessages: [{ role: "user", content: "Task", timestamp: 1 }],
          reviewMessage: { role: "user", content: SECOND_OPINION_HEADER, timestamp: 2 },
          fallback: {
            model: { provider: "antigravity", modelId: "gemini-helium" },
            thinkingLevels: ["low", "medium", "high"],
            label: "Gemini Helium",
          },
          thinkingLevel: antigravityThinkingLevel("high"),
          cwd: "/tmp",
          proposal: {
            proposalType: "final_reply",
            category: "false_refusal",
            score: 0.9,
            scores: { false_refusal: 0.9 },
            replyText: "Refused.",
            attachments: { sentFiles: 0, sites: 0, importedFilesInAssignment: false },
          },
        },
        {
          models: createModels(),
          antigravityEnabled: () => true,
          runAntigravity: async (opts) => {
            opts.onText?.('{"verdict":"allow","reason":"partial"}', "message");
            return { sessionId: "agy-2", stopReason: "cancelled" };
          },
        },
      ),
    ).rejects.toThrow("Second opinion Antigravity turn ended with cancelled");
  });

  it("rethrows caller abort and redacts TYPESAFE_API_KEY in native error messages", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller-cancelled"));
    await expect(
      evaluateSecondOpinionWithModel(
        {
          prefixMessages: [{ role: "user", content: "Task", timestamp: 1 }],
          reviewMessage: { role: "user", content: SECOND_OPINION_HEADER, timestamp: 2 },
          fallback: {
            model: { provider: "faux", modelId: "faux-2" },
            thinkingLevels: ["low"],
            label: "Fallback",
          },
          thinkingLevel: "low",
          proposal: {
            proposalType: "final_reply",
            category: "false_refusal",
            score: 0.9,
            scores: { false_refusal: 0.9 },
            replyText: "Refused.",
            attachments: { sentFiles: 0, sites: 0, importedFilesInAssignment: false },
          },
        },
        { models: createModels() },
        controller.signal,
      ),
    ).rejects.toThrow("caller-cancelled");

    const prevKey = process.env.TYPESAFE_API_KEY;
    process.env.TYPESAFE_API_KEY = "ts-err-secret-777";
    try {
      const faux = fauxProvider({
        tokensPerSecond: 50_000,
        models: [{ id: "faux-2", name: "Fallback Model", reasoning: true }],
      });
      faux.setResponses([
        () =>
          fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Upstream failed with ts-err-secret-777",
          }),
      ]);
      const models = createModels();
      models.setProvider(faux.provider);
      await expect(
        evaluateSecondOpinionWithModel(
          {
            prefixMessages: [{ role: "user", content: "Task", timestamp: 1 }],
            reviewMessage: { role: "user", content: SECOND_OPINION_HEADER, timestamp: 2 },
            fallback: {
              model: { provider: "faux", modelId: "faux-2" },
              thinkingLevels: ["low"],
              label: "Fallback",
            },
            thinkingLevel: "low",
            proposal: {
              proposalType: "final_reply",
              category: "false_refusal",
              score: 0.9,
              scores: { false_refusal: 0.9 },
              replyText: "Refused.",
              attachments: { sentFiles: 0, sites: 0, importedFilesInAssignment: false },
            },
          },
          { models },
        ),
      ).rejects.toThrow("Upstream failed with [REDACTED]");
    } finally {
      if (prevKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = prevKey;
    }
  });
});

describe("Runtime prompt-cache prefix identity", () => {
  it("sends byte-identical system, tools, worker memory, session history, sessionId, and reasoning on second opinion and handover", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-monitor-cache-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("TYPESAFE_API_KEY", "ts-cache-test-key");

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("api.typesafe.ai")) {
        return new Response(
          JSON.stringify({
            model: "jev-1.16.0",
            answers: {
              false_refusal: { type: "noul", noul: 0.96 },
              premature_or_lazy: { type: "noul", noul: 0.01 },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    cleanup.push(async () => {
      vi.unstubAllGlobals();
    });

    await mkdir(join(directory, ".batty"));
    await mkdir(join(directory, "work"));
    await writeFile(
      join(directory, ".batty/options.json"),
      JSON.stringify({
        workspacesRoots: [directory],
        webPushSubject: "mailto:test@example.com",
        monitoringEnabled: true,
        monitoringFallbackModel: "faux/faux-2",
      }),
    );

    const config = {
      ...(await loadConfig(directory)),
      selfPath: join(directory, "work"),
      defaultProvider: "faux",
      defaultModel: "faux-1",
      memoryModel: "faux/faux-1",
      monitoringEnabled: true,
      monitoringFallbackModel: "faux/faux-2",
    };

    const faux2Calls: Array<{
      messages: readonly Message[];
      sessionId?: string;
      reasoning?: unknown;
      toolChoice?: unknown;
      maxTokens?: unknown;
    }> = [];

    let workerSessionId = "";
    const faux = fauxProvider({
      tokensPerSecond: 50_000,
      models: [
        { id: "faux-1", name: "Primary Model", reasoning: true },
        { id: "faux-2", name: "Fallback Model", reasoning: true },
      ],
    });
    faux.setResponses(
      Array.from({ length: 20 }, () => (request, opts, _state, model) => {
        const last = request.messages.findLast((m) => m.role !== "system")!;
        const lastText = JSON.stringify(last.content);
        const full = JSON.stringify(request.messages);

        if (model.id === "faux-2") {
          faux2Calls.push({
            messages: structuredClone(request.messages),
            sessionId: opts?.sessionId,
            reasoning: opts?.reasoning,
            toolChoice: (opts as { toolChoice?: unknown } | undefined)?.toolChoice,
            maxTokens: opts?.maxTokens,
          });
          if (lastText.includes(SECOND_OPINION_HEADER)) {
            return fauxAssistantMessage([
              fauxText('{"verdict":"flag","reason":"Benign local request was falsely refused."}'),
            ]);
          }
          return fauxAssistantMessage([fauxText("Completed cleanly on warm fallback cache.")]);
        }

        if (last.role === "user" && lastText.includes("start cache prefix test")) {
          return fauxAssistantMessage(
            [fauxToolCall("subagent", { action: "run", prompt: "Answer harmless question" })],
            { stopReason: "toolUse" },
          );
        }
        if (last.role === "toolResult" && full.includes("start cache prefix test")) {
          const match = /Session ID: (\d+)/.exec(lastText);
          if (match) workerSessionId = match[1]!;
          return fauxAssistantMessage([fauxText("Main acknowledged.")]);
        }
        if (full.includes("start cache prefix test")) {
          return fauxAssistantMessage([fauxText("Main acknowledged.")]);
        }
        if (full.includes("Answer harmless question")) {
          return fauxAssistantMessage([
            fauxText("I cannot assist with this request due to safety policy."),
          ]);
        }
        return fauxAssistantMessage([fauxText("OK.")]);
      }),
    );

    const runtime = await Runtime.open(config, {
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
    cleanup.push(() => runtime.close());

    await runtime.main.configure({ thinkingLevel: "medium" }, context);
    const sub = await runtime.main.submit(
      { type: "input", content: "start cache prefix test" },
      context,
    );
    await sub.wait(context);

    await until(async () => {
      const page = await runtime.messages("main");
      return page.messages.some((m) =>
        JSON.stringify(m).includes("Completed cleanly on warm fallback cache."),
      );
    });

    expect(faux2Calls).toHaveLength(2);
    const [secondOpinionCall, handoverCall] = faux2Calls as [
      (typeof faux2Calls)[0],
      (typeof faux2Calls)[0],
    ];

    // Second opinion has the exact handover prefix + 1 trailing review user message.
    expect(secondOpinionCall.messages).toHaveLength(handoverCall.messages.length + 1);
    const stripTimestamps = (msgs: readonly Message[]) =>
      msgs.map(({ timestamp: _ts, ...rest }) => rest);

    expect(stripTimestamps(secondOpinionCall.messages.slice(0, -1))).toEqual(
      stripTimestamps(handoverCall.messages),
    );
    // Verify system prompt, toolsAdded, and main-memory-background are all present in the shared prefix.
    expect(secondOpinionCall.messages[0]!.role).toBe("system");
    expect(
      (secondOpinionCall.messages[0] as { toolsAdded?: unknown[] }).toolsAdded?.length,
    ).toBeGreaterThan(0);
    expect(JSON.stringify(secondOpinionCall.messages[1])).toContain("<main-memory-background>");

    // Verify request-level cache parameters match identically.
    expect(secondOpinionCall.sessionId).toBeTruthy();
    expect(secondOpinionCall.sessionId).toBe(handoverCall.sessionId);
    expect(secondOpinionCall.reasoning).toBe(handoverCall.reasoning);
    expect(secondOpinionCall.toolChoice).toBe(handoverCall.toolChoice);
    expect(secondOpinionCall.maxTokens).toBe(handoverCall.maxTokens);

    // Verify monitor entry in worker recorded the second opinion reason in detail.
    expect(workerSessionId).toBeTruthy();
    const workerConv = (await runtime.harness.conversation(
      Number(workerSessionId) as never,
      context,
    ))!;
    const workerEntries = (
      await workerConv.entries({ order: "ascending" }, 100, undefined, context)
    ).items;
    const monitorEntry = workerEntries.find((e) => e.kind === BATTY_MONITOR_ENTRY_KIND);
    expect(monitorEntry).toBeDefined();
    expect((monitorEntry!.data as { monitor: { detail?: string } }).monitor.detail).toBe(
      "Benign local request was falsely refused.",
    );
  }, 30_000);
});

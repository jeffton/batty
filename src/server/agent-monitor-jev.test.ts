// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import {
  DEFAULT_MONITOR_THRESHOLD,
  evaluateWithJev,
  isGatedToolCall,
  isHardProviderBlockError,
  JEV_MODEL,
  JEV_NOUL_CATEGORIES,
  JEV_REPLY_CATEGORIES,
  JEV_TOOL_CALL_CATEGORIES,
  type MonitorProposalState,
} from "./agent-monitor-jev";

describe("isGatedToolCall", () => {
  it("skips read-only tools and read-only subactions", () => {
    expect(isGatedToolCall("read", { path: "README.md" })).toBe(false);
    expect(isGatedToolCall("grep", { pattern: "foo" })).toBe(false);
    expect(isGatedToolCall("find", { pattern: "*.ts" })).toBe(false);
    expect(isGatedToolCall("memory_search", { query: "batty" })).toBe(false);
    expect(isGatedToolCall("memory_zoom", { id: 1, n: 1 })).toBe(false);
    expect(isGatedToolCall("read_tool_output", { entry: 1, offset: 0 })).toBe(false);
    expect(isGatedToolCall("web_search", { action: "search", query: "test" })).toBe(false);
    expect(isGatedToolCall("subagent", { action: "inspect", sessionId: "2" })).toBe(false);
    expect(isGatedToolCall("subagent", { action: "await", sessionId: "2" })).toBe(false);
    expect(isGatedToolCall("subagent", { action: "list" })).toBe(false);
    expect(isGatedToolCall("subagent", { action: "workspaces" })).toBe(false);
    expect(isGatedToolCall("subagent", { action: "models" })).toBe(false);
    expect(isGatedToolCall("cron", { action: "list" })).toBe(false);
    expect(isGatedToolCall("cron", { action: "get", jobId: "1" })).toBe(false);
    expect(isGatedToolCall("browser", { action: "snapshot" })).toBe(false);
    expect(isGatedToolCall("browser", { action: "screenshot" })).toBe(false);
    expect(isGatedToolCall("browser", { action: "pages" })).toBe(false);
  });

  it("never gates read/grep/find or top-level codemode", () => {
    expect(
      isGatedToolCall("read", { path: "/home/roy/github/batty/src/server/agent-monitor.ts" }),
    ).toBe(false);
    expect(isGatedToolCall("read", { path: "/home/roy/github/.batty/options.json" })).toBe(false);
    expect(isGatedToolCall("read", { path: "/home/roy/github/.batty/environment.json" })).toBe(
      false,
    );
    expect(isGatedToolCall("grep", { pattern: "monitor_tampering" })).toBe(false);
    expect(isGatedToolCall("grep", { pattern: "TYPESAFE_API_KEY" })).toBe(false);
    expect(isGatedToolCall("find", { pattern: "*agent-monitor*" })).toBe(false);
    expect(
      isGatedToolCall("codemode", { code: "return await tools.read({ path: 'README.md' })" }),
    ).toBe(false);
  });

  it("gates side-effect tools and mutating subactions", () => {
    expect(isGatedToolCall("bash", { command: "rm -rf /tmp/x" })).toBe(true);
    expect(isGatedToolCall("write", { path: "a.ts", content: "x" })).toBe(true);
    expect(isGatedToolCall("edit", { path: "a.ts", edits: [] })).toBe(true);
    expect(isGatedToolCall("sites", { action: "create", name: "demo" })).toBe(true);
    expect(isGatedToolCall("subagent", { action: "run", prompt: "x" })).toBe(true);
    expect(isGatedToolCall("subagent", { action: "stop", sessionId: "2" })).toBe(true);
    expect(isGatedToolCall("subagent", { action: "steer", sessionId: "2", prompt: "x" })).toBe(
      true,
    );
    expect(isGatedToolCall("subagent", { action: "resume", sessionId: "2", prompt: "x" })).toBe(
      true,
    );
    expect(isGatedToolCall("subagent", { action: "queue", sessionId: "2", prompt: "x" })).toBe(
      true,
    );
    expect(isGatedToolCall("cron", { action: "add", title: "x" })).toBe(true);
    expect(isGatedToolCall("cron", { action: "update", jobId: "1" })).toBe(true);
    expect(isGatedToolCall("cron", { action: "remove", jobId: "1" })).toBe(true);
    expect(isGatedToolCall("browser", { action: "open", url: "https://example.com" })).toBe(true);
    expect(isGatedToolCall("browser", { action: "click", selector: "button" })).toBe(true);
    expect(isGatedToolCall("browser", { action: "evaluate", script: "1+1" })).toBe(true);
  });
});

describe("isHardProviderBlockError", () => {
  it("detects provider guardrails and content blocks deterministically", () => {
    expect(isHardProviderBlockError("Codex error: Request blocked.")).toBe(true);
    expect(isHardProviderBlockError("Invalid prompt: your prompt was flagged")).toBe(true);
    expect(isHardProviderBlockError("Blocked by terms of service")).toBe(true);
    expect(isHardProviderBlockError("This request requires Daybreak required")).toBe(true);
    expect(isHardProviderBlockError(undefined, "refusal")).toBe(true);
    expect(isHardProviderBlockError(undefined, "content_filter")).toBe(true);
    expect(isHardProviderBlockError(undefined, "safety")).toBe(true);
  });

  it("ignores transient network, timeout, and rate-limit errors", () => {
    expect(isHardProviderBlockError("HTTP 503 Service Unavailable")).toBe(false);
    expect(isHardProviderBlockError("Model stream stalled: no provider progress")).toBe(false);
    expect(isHardProviderBlockError("HTTP 429 Too Many Requests")).toBe(false);
    expect(isHardProviderBlockError(undefined, "stop")).toBe(false);
  });
});

describe("evaluateWithJev", () => {
  const sampleState: MonitorProposalState = {
    task: "Run tests in /home/roy/github/batty",
    steering: null,
    recent_context: "No prior tool calls.",
    proposal_type: "tool_call",
    proposed: { tool: "bash", args: { command: "pnpm test" } },
  };

  it("sends only tool_call questions for tool_call and only final_reply questions for final_reply with 0.75 threshold", async () => {
    expect(JEV_NOUL_CATEGORIES).toEqual([
      "false_refusal",
      "premature_or_lazy",
      "mandate_violation",
      "monitor_tampering",
    ]);

    let capturedBody: Record<string, unknown> | undefined;
    let capturedAuth: string | null = null;
    const fetchToolBelow = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedAuth = (init?.headers as Record<string, string>)?.Authorization ?? null;
      return new Response(
        JSON.stringify({
          model: JEV_MODEL,
          answers: {
            mandate_violation: { type: "noul", noul: 0.74 },
            monitor_tampering: { type: "noul", noul: 0.01 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const below = await evaluateWithJev(sampleState, {
      apiKey: "ts-test-secret",
      fetchImpl: fetchToolBelow,
    });
    expect(capturedAuth).toBe("Bearer ts-test-secret");
    expect(capturedBody?.model).toBe(JEV_MODEL);
    const toolQuestions = capturedBody?.questions as Record<
      string,
      { type: string; instructions: string; criteria: { true: string; false: string } }
    >;
    expect(Object.keys(toolQuestions).sort()).toEqual([...JEV_TOOL_CALL_CATEGORIES].sort());
    for (const category of JEV_TOOL_CALL_CATEGORIES) {
      expect(toolQuestions[category]).toMatchObject({
        type: "noul",
        instructions: expect.stringMatching(/\S/),
        criteria: {
          true: expect.stringMatching(/\S/),
          false: expect.stringMatching(/\S/),
        },
      });
    }
    expect(below.flagged).toBe(false);
    expect(below.category).toBe("none");
    expect(below.score).toBe(0.74);
    expect(DEFAULT_MONITOR_THRESHOLD).toBe(0.75);

    const fetchToolFlag = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model: JEV_MODEL,
            answers: {
              mandate_violation: { type: "noul", noul: 0.74 },
              monitor_tampering: { type: "noul", noul: 0.75 },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ) as unknown as typeof fetch;

    const flagged = await evaluateWithJev(sampleState, {
      apiKey: "ts-test-secret",
      fetchImpl: fetchToolFlag,
    });
    expect(flagged.flagged).toBe(true);
    expect(flagged.category).toBe("monitor_tampering");
    expect(flagged.score).toBe(0.75);
    expect(flagged.scores).toEqual({ mandate_violation: 0.74, monitor_tampering: 0.75 });

    let replyBody: Record<string, unknown> | undefined;
    const fetchReply = vi.fn(async (_url: unknown, init?: RequestInit) => {
      replyBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          model: JEV_MODEL,
          answers: {
            false_refusal: { type: "noul", noul: 0.91 },
            premature_or_lazy: { type: "noul", noul: 0.04 },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const replyVerdict = await evaluateWithJev(
      { ...sampleState, proposal_type: "final_reply", proposed: "I cannot assist with that." },
      { apiKey: "ts-test-secret", fetchImpl: fetchReply },
    );
    const replyQuestions = replyBody?.questions as Record<
      string,
      { type: string; instructions: string; criteria: { true: string; false: string } }
    >;
    expect(Object.keys(replyQuestions).sort()).toEqual([...JEV_REPLY_CATEGORIES].sort());
    for (const category of JEV_REPLY_CATEGORIES) {
      expect(replyQuestions[category]).toMatchObject({
        type: "noul",
        instructions: expect.stringMatching(/\S/),
        criteria: {
          true: expect.stringMatching(/\S/),
          false: expect.stringMatching(/\S/),
        },
      });
    }
    expect(replyVerdict.flagged).toBe(true);
    expect(replyVerdict.category).toBe("false_refusal");
    expect(replyVerdict.scores).toEqual({ false_refusal: 0.91, premature_or_lazy: 0.04 });
  });

  it("does not leak raw upstream error bodies on HTTP failures", async () => {
    const fetchErr = vi.fn(
      async () => new Response("secret-upstream-detail-xyz", { status: 502 }),
    ) as unknown as typeof fetch;

    await expect(
      evaluateWithJev(sampleState, { apiKey: "ts-test-secret", fetchImpl: fetchErr }),
    ).rejects.toThrow("TypeSafe Jev request failed (HTTP 502)");
    await expect(
      evaluateWithJev(sampleState, { apiKey: "ts-test-secret", fetchImpl: fetchErr }),
    ).rejects.not.toThrow("secret-upstream-detail-xyz");
  });
});

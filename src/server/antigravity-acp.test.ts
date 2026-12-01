// @vitest-environment node
import { execSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { runAntigravityTurn, type AntigravityTurnOptions } from "./antigravity-acp";
import { createAntigravityWorkspace } from "./antigravity-transport";

const fixture = `#!/usr/bin/env node
const readline = require("node:readline");
const { strict: assert } = require("node:assert");
assert.equal(process.env.GEMINI_API_KEY, undefined);
assert.equal(process.env.BATTY_FIXTURE_SECRET, undefined);
assert.deepEqual(process.argv.slice(2), [
  "acp", "--process-per-session", "--include-default-customizations=false"
]);
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\\n");
const reply = (id, result) => send({ id, result });
const sessionId = "fixture-session";
const update = (kind, data) => send({
  method: "session/update",
  params: { sessionId, update: { sessionUpdate: kind, ...data } }
});
const toolCall = { toolCallId: "tool-1", name: "mcp_batty_fixture_probe", status: "pending" };
let promptId;
let scenario;
let selectedModel = "fixed";
let effort = "eco";
const configOptions = () => [
  {
    id: "native-model", category: "model", type: "select", currentValue: selectedModel,
    options: [{value: "partner", name: "Partner"}, {value: "fixed", name: "Fixed"}],
  },
  ...(["partner", "exact-old-id"].includes(selectedModel) ? [{
    id: "native-effort", category: "thought_level", type: "select", currentValue: effort,
    options: [{value: "eco", name: "Eco"}, {value: "xhigh", name: "Extra"}],
  }] : []),
];
const session = () => ({
  sessionId,
  configOptions: configOptions(),
  models: { availableModels: [{modelId: "exact-old-id"}] },
});
let resumed = false;
let cancelRequested = false;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { method, params, id, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      assert.equal(params.protocolVersion, 1);
      return reply(id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
    case "session/new":
      assert.equal(params.cwd, process.cwd());
      return reply(id, session());
    case "session/resume":
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.sessionId, sessionId);
      if (params.mcpServers.length) assert.equal(params.mcpServers[0].name, "batty_fixture");
      resumed = true;
      return reply(id, session());
    case "session/set_config_option":
      assert.equal(params.sessionId, sessionId);
      if (params.configId === "native-model") selectedModel = params.value;
      else {
        assert.equal(params.configId, "native-effort");
        assert.equal(selectedModel, "partner");
        assert.equal(params.value, "xhigh");
        effort = params.value;
      }
      return reply(id, { configOptions: configOptions() });
    case "session/set_model":
      assert.equal(params.modelId, "exact-old-id");
      selectedModel = params.modelId;
      return reply(id, {});
    case "session/prompt":
      assert.equal(params.sessionId, sessionId);
      promptId = id;
      scenario = params.prompt[0].text;
      if (scenario === "crash") {
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500); process.send('ready')"],
          { stdio: ["ignore", "inherit", "inherit", "ipc"] }
        );
        child.once("message", () => process.exit(1));
        return;
      }
      if (scenario === "rpc-error") {
        return send({ id, error: { code: -32000, message: "fixture error" } });
      }
      if (scenario === "resume") {
        assert.ok(resumed);
        assert.equal(selectedModel, "partner");
        assert.equal(effort, "xhigh");
        assert.deepEqual(params.prompt[1], { type: "image", mimeType: "image/png", data: "AQID" });
        update("usage_update", { used: 123, size: 1048576 });
        update("agent_thought_chunk", { content: { type: "text", text: "thinking" } });
      }
      if (scenario === "legacy" || scenario === "fixed") assert.equal(selectedModel, scenario === "legacy" ? "exact-old-id" : "fixed");
      send({ id: "p1", method: "session/request_permission", params: {
        sessionId, toolCall: scenario === "deny" ? { ...toolCall, name: "run_command" } : toolCall, options: [
          { kind: "allow_once", optionId: "yes" },
          { kind: "reject_once", optionId: "no" }
        ]
      } });
      return;
    case "session/cancel":
      assert.equal(params.sessionId, sessionId);
      assert.equal(id, undefined);
      cancelRequested = true;
      return;
    case undefined:
      assert.equal(id, "p1");
      if (scenario === "cancel" || scenario === "hang") {
        assert.ok(cancelRequested);
        assert.deepEqual(result, { outcome: { outcome: "cancelled" } });
        if (scenario === "cancel") reply(promptId, { stopReason: "cancelled" });
        return;
      }
      assert.deepEqual(result, { outcome: { outcome: "selected", optionId: scenario === "resume" ? "yes" : "no" } });
      update("tool_call_update", { ...toolCall, status: scenario === "resume" ? "completed" : "failed" });
      update("agent_message_chunk", { content: { type: "text", text: scenario } });
      return reply(promptId, {
        stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
      });
    default:
      throw new Error(method);
  }
});
`;

test("the workspace hook allows only tools offered on the private Batty server", async () => {
  const workspace = await createAntigravityWorkspace(["subagent"]);
  try {
    const config = JSON.parse(await readFile(join(workspace.cwd, ".agents", "hooks.json"), "utf8"));
    const [{ matcher, hooks }] = config.batty.PreToolUse;
    expect(matcher).toBe("*");
    const decision = (name: string, args: Record<string, unknown> = {}) =>
      JSON.parse(
        execSync(hooks[0].command, {
          cwd: join(workspace.cwd, ".agents"),
          input: JSON.stringify({ toolCall: { name, args } }),
          encoding: "utf8",
        }),
      ).decision;
    expect(decision("mcp_batty_subagent")).toBe("allow");
    expect(decision("call_mcp_tool", { ServerName: "batty", ToolName: "subagent" })).toBe("allow");
    for (const native of [
      "read_file",
      "write_file",
      "run_command",
      "invoke_subagent",
      "mcp_batty_extra",
    ]) {
      expect(decision(native)).toBe("deny");
    }
    expect(decision("call_mcp_tool", { ServerName: "other", ToolName: "subagent" })).toBe("deny");
    expect(decision("call_mcp_tool", { ServerName: "batty", ToolName: "unknown" })).toBe("deny");
  } finally {
    await workspace.close();
  }
});

async function withFixture(
  run: (base: Pick<AntigravityTurnOptions, "executable">) => Promise<void>,
) {
  const cwd = await mkdtemp(join(tmpdir(), "batty-ACP-"));
  const executable = join(cwd, "acp-fixture.cjs");
  try {
    await writeFile(executable, fixture, { mode: 0o700 });
    await run({ executable });
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

test.skipIf(process.platform === "win32")(
  "resumes a session with model, bridge, picture, permission and streaming",
  () =>
    withFixture(async (base) => {
      const seen: string[] = [];
      const result = await runAntigravityTurn({
        ...base,
        sessionId: "fixture-session",
        modelId: "partner",
        effort: "xhigh",
        mcpServers: [{ name: "batty_fixture", command: "fixture", args: [], env: [] }],
        prompt: [
          { type: "text", text: "resume" },
          { type: "image", mimeType: "image/png", data: "AQID" },
        ],
        onSession: async (id) => {
          await Promise.resolve();
          seen.push(id);
        },
        allowTool: (tool) => tool.name === "mcp_batty_fixture_probe",
        onTool: (tool) => seen.push(tool.status!),
        onText: (text, kind) => seen.push(`${kind}:${text}`),
        onUsage: (usage) => seen.push(String(usage.totalTokens)),
        onContextUsage: ({ used, size }) => seen.push(`${used}/${size}`),
        onDone: ({ stopReason }) => seen.push(stopReason),
      });

      expect(result).toEqual({
        sessionId: "fixture-session",
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
      });
      expect(seen).toEqual([
        "fixture-session",
        "123/1048576",
        "thought:thinking",
        "completed",
        "message:resume",
        "11",
        "end_turn",
      ]);
    }),
);

test.skipIf(process.platform === "win32").each([
  ["unknown", undefined, "does not offer model unknown"],
  ["fixed", "xhigh", "model fixed does not offer effort xhigh"],
  ["partner", "unsupported", "model partner does not offer effort unsupported"],
  ["exact-old-id", "xhigh", "Select an Antigravity base model"],
])("does not start a prompt with a different model or effort (%s %s)", (modelId, effort, error) =>
  withFixture(async (base) => {
    await expect(
      runAntigravityTurn({ ...base, modelId, effort, prompt: [{ type: "text", text: "deny" }] }),
    ).rejects.toThrow(error!);
  }),
);

test.skipIf(process.platform === "win32").each([
  ["exact-old-id", "legacy", undefined],
  ["exact-old-id", "legacy", "eco"],
  ["fixed", "fixed", undefined],
])(
  "preserves exact existing variant IDs and works without effort (%s %s %s)",
  (modelId, text, effort) =>
    withFixture(async (base) => {
      const onText = vi.fn();
      await runAntigravityTurn({
        ...base,
        modelId,
        effort,
        prompt: [{ type: "text", text }],
        onText,
      });
      expect(onText).toHaveBeenCalledWith(text, "message");
    }),
);

test.skipIf(process.platform === "win32")(
  "does not expose service credentials or approve a native tool",
  async () => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic");
    vi.stubEnv("BATTY_FIXTURE_SECRET", "synthetic");
    try {
      await withFixture(async (base) => {
        const allowTool = vi.fn(() => true);
        const onTool = vi.fn();
        const result = await runAntigravityTurn({
          ...base,
          mcpServers: [{ name: "batty_fixture", command: "fixture", args: [], env: [] }],
          prompt: [{ type: "text", text: "deny" }],
          allowTool,
          onTool,
        });
        expect(result.stopReason).toBe("end_turn");
        expect(allowTool).not.toHaveBeenCalled();
        expect(onTool).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test.skipIf(process.platform === "win32").each(["cancel", "hang"])(
  "cleans up an interrupted prompt (%s)",
  (scenario) =>
    withFixture(async (base) => {
      const controller = new AbortController();
      const reason = new Error("Requested stop");
      const result = runAntigravityTurn({
        ...base,
        prompt: [{ type: "text", text: scenario }],
        mcpServers: [{ name: "batty_fixture", command: "fixture", args: [], env: [] }],
        signal: controller.signal,
        allowTool: () => {
          controller.abort(reason);
          return true;
        },
      });
      if (scenario === "cancel") {
        await expect(result).resolves.toMatchObject({ stopReason: "cancelled" });
      } else {
        await expect(result).rejects.toMatchObject({
          message: "Antigravity turn aborted",
          cause: reason,
        });
      }
    }),
);

test.skipIf(process.platform === "win32").each([
  ["crash", "Antigravity ACP exited (1)"],
  ["rpc-error", "Antigravity ACP (-32000): fixture error"],
])("does not report a terminal result when the prompt fails (%s)", (scenario, error) =>
  withFixture(async (base) => {
    const onDone = vi.fn();
    await expect(
      runAntigravityTurn({
        ...base,
        prompt: [{ type: "text", text: scenario }],
        onDone,
      }),
    ).rejects.toThrow(error);
    expect(onDone).not.toHaveBeenCalled();
  }),
);

// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { runAntigravityTurn, type AntigravityTurnOptions } from "./antigravity-acp";

const fixture = `#!/usr/bin/env node
const readline = require("node:readline");
const { strict: assert } = require("node:assert");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
assert.equal(process.env.GEMINI_API_KEY, undefined);
assert.equal(process.env.BATTY_FIXTURE_SECRET, undefined);
const profile = readFileSync(join(".agents", "agents", "batty-mcp", "agent.md"), "utf8");
assert.ok(profile.split("\\n").includes("tools: []"));
assert.match(profile, /^inheritMcp: false$/m);
assert.match(profile, /^inheritCustomizations: false$/m);
assert.equal(process.argv.at(-1), "batty-mcp");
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
let selectedModel;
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
      return reply(id, { sessionId });
    case "session/resume":
      assert.equal(params.cwd, process.cwd());
      assert.equal(params.sessionId, sessionId);
      assert.equal(params.mcpServers[0].name, "batty_fixture");
      resumed = true;
      return reply(id, { sessionId });
    case "session/set_model":
      if (!params.modelId)
        return send({ id, error: { code: -32602, message: "Invalid model ID" } });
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
        assert.equal(selectedModel, "fixture-partner-model-mid");
        assert.deepEqual(params.prompt[1], { type: "image", mimeType: "image/png", data: "AQID" });
        update("usage_update", { used: 123, size: 1048576 });
        update("agent_thought_chunk", { content: { type: "text", text: "thinking" } });
      }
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
        modelId: "fixture-partner-model-mid",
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

test.skipIf(process.platform === "win32")(
  "does not start a prompt with the CLI default when explicit model selection fails",
  () =>
    withFixture(async (base) => {
      await expect(
        runAntigravityTurn({ ...base, modelId: "", prompt: [{ type: "text", text: "deny" }] }),
      ).rejects.toThrow("Antigravity ACP (-32602): Invalid model ID");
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

// @vitest-environment node
import { createHash } from "node:crypto";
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
    case "session/resume":
      assert.equal(params.cwd, process.cwd());
      if (params.mcpServers.length) {
        assert.equal(params.mcpServers[0].name, "batty_fixture");
        assert.deepEqual(params._meta.antigravity.eagerMcpServers, ["batty_fixture"]);
      }
      if (method === "session/resume") {
        assert.equal(params.sessionId, sessionId);
        resumed = true;
      }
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
      if (scenario.startsWith("One Batty request")) {
        const { execSync } = require("node:child_process");
        assert.ok(!resumed);
        assert.equal(process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "100%");
        assert.match(profile, /^hooks: \\["hooks.json"\\]$/m);
        const cwd = join(".agents", "agents", "batty-mcp");
        const hook = JSON.parse(readFileSync(join(cwd, "hooks.json"), "utf8"))["batty-input"];
        const pages = hook.SessionStart.map(({ command }) =>
          execSync(command, { cwd, maxBuffer: 1_048_576 }));
        const parts = pages.flatMap((page) => JSON.parse(page).injectSteps.map(({ userMessage }) => userMessage));
        const mode = parts[0].slice(0, 4);
        for (const [i, part] of parts.entries()) {
          if (mode === "skip" && i === parts.length - 1) continue;
          update("user_message_chunk", { content: { type: "text", text: mode === "edit" ? "changed" : part } });
        }
        const { createHash } = require("node:crypto");
        const digest = createHash("sha256").update(parts.join("")).digest("hex");
        const report = {
          digest, parts: parts.map((p) => Buffer.byteLength(p)),
          pages: pages.map((p) => p.length), media: params.prompt.slice(1)
        };
        update("agent_message_chunk", { content: { type: "text", text: JSON.stringify(report) } });
        return reply(promptId, { stopReason: "end_turn" });
      }
      assert.equal(process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE, undefined);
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
      const names = { deny: "run_command", "deny-lazy": "call_mcp_tool" };
      send({ id: "p1", method: "session/request_permission", params: {
        sessionId, toolCall: { ...toolCall, name: names[scenario] ?? toolCall.name }, options: [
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
  "one ACP turn reconstructs every frame, splitting only oversized frames on UTF-8 boundaries",
  () =>
    withFixture(async (base) => {
      const first = "\n\n" + "æ".repeat(75_000);
      const second = " " + "x".repeat(191_868) + "🦾" + "島".repeat(110_000);
      const last = "\n\nLatest actual question Å\n ";
      const media = ["AQID", "BAUG"].map((data) => ({
        type: "image" as const,
        mimeType: "image/png",
        data,
      }));
      const seen: string[] = [];
      await runAntigravityTurn({
        ...base,
        prompt: [
          { type: "text", text: first },
          media[0]!,
          { type: "text", text: second },
          media[1]!,
          { type: "text", text: last },
        ],
        onText: (delta) => seen.push(delta),
      });
      expect(seen).toHaveLength(1);
      const report = JSON.parse(seen[0]!);
      expect(report.digest).toBe(
        createHash("sha256")
          .update(first + second + last)
          .digest("hex"),
      );
      expect(report.media).toEqual(media);
      expect(report.parts[0]).toBe(Buffer.byteLength(first));
      expect(report.parts[1]).toBe(191_869);
      expect(report.parts.every((n: number) => n + 130 <= 192_000)).toBe(true);
    }),
);

test.skipIf(process.platform === "win32").each([0, 1])(
  "transmits seven full input steps and images around the hook output boundary (+%i bytes)",
  (extra) =>
    withFixture(async (base) => {
      const prefix = Array.from({ length: 5 }, (_, id) => `${id} ø🦾"\n`.padEnd(191_864, "x"));
      const headerBytes = Buffer.byteLength(
        JSON.stringify({ injectSteps: [...prefix, ""].map((userMessage) => ({ userMessage })) }),
      );
      const steps = [
        ...prefix,
        "ö".padEnd(1_048_576 - headerBytes - 1 + extra, "y"),
        "🏔".repeat(47_000),
      ];
      const media = { type: "image", mimeType: "image/png", data: "AQID" } as const;
      const seen: string[] = [];
      await runAntigravityTurn({
        ...base,
        prompt: steps.flatMap((text, index) =>
          index === 1 ? [{ type: "text", text }, media] : [{ type: "text", text }],
        ),
        onText: (delta) => seen.push(delta),
      });
      const report = JSON.parse(seen[0]!);
      expect(report.digest).toBe(createHash("sha256").update(steps.join("")).digest("hex"));
      expect(report.parts).toEqual(steps.map((text) => Buffer.byteLength(text)));
      expect(report.media).toEqual([media]);
      expect(report.pages).toHaveLength(2);
      expect(report.pages[0] === 1_048_576).toBe(extra === 0);
      expect(report.pages.every((bytes: number) => bytes <= 1_048_576)).toBe(true);
    }),
);

test.skipIf(process.platform === "win32")(
  "splits a single input step when JSON escaping would overflow even an empty hook page",
  () =>
    withFixture(async (base) => {
      const text = "\u0001".repeat(191_870) + "Text after the escaped input.";
      const seen: string[] = [];
      await runAntigravityTurn({
        ...base,
        prompt: [{ type: "text", text }],
        onText: (delta) => seen.push(delta),
      });
      const report = JSON.parse(seen[0]!);
      expect(report.digest).toBe(createHash("sha256").update(text).digest("hex"));
      expect(report.parts).toHaveLength(3);
      expect(report.pages).toHaveLength(2);
      expect(report.pages.every((bytes: number) => bytes <= 1_048_576)).toBe(true);
    }),
);

test.skipIf(process.platform === "win32").each(["skip", "edit"])(
  "rejects an incomplete AGY hook replay before publishing its response (%s)",
  (mode) =>
    withFixture(async (base) => {
      const onText = vi.fn();
      await expect(
        runAntigravityTurn({
          ...base,
          prompt: [{ type: "text", text: mode + "å".repeat(100_000) }],
          onText,
        }),
      ).rejects.toThrow(/Antigravity (changed an input step|received only)/);
      expect(onText).not.toHaveBeenCalled();
    }),
);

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

test.skipIf(process.platform === "win32").each(["deny", "deny-lazy"])(
  "does not expose service credentials or approve an unscoped tool (%s)",
  async (scenario) => {
    vi.stubEnv("GEMINI_API_KEY", "synthetic");
    vi.stubEnv("BATTY_FIXTURE_SECRET", "synthetic");
    try {
      await withFixture(async (base) => {
        const allowTool = vi.fn(() => true);
        const onTool = vi.fn();
        const result = await runAntigravityTurn({
          ...base,
          mcpServers: [{ name: "batty_fixture", command: "fixture", args: [], env: [] }],
          prompt: [{ type: "text", text: scenario }],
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

// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { keeperAlive, processIdentity, releaseKeeper, writeReceipt } from "./antigravity-job";
import {
  KEEPER_CANCEL_TOOLS,
  KEEPER_EVENTS,
  KEEPER_DEADLINE,
  KEEPER_RECEIPT,
  KEEPER_RELEASE,
  KEEPER_STOP,
  keeperToolReplyName,
  type KeeperEvent,
  type KeeperReceipt,
  type KeeperRequest,
  type KeeperToolReply,
} from "./antigravity-keeper-protocol";

const fixture = `#!/usr/bin/env node
const assert = require("node:assert/strict");
const readline = require("node:readline");
const { existsSync, readFileSync } = require("node:fs");
assert.equal(process.argv.at(-1), "batty-mcp");
assert.match(readFileSync(".agents/agents/batty-mcp/agent.md", "utf8"), /^tools: \\[\\]$/m);
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\\n");
const reply = (id, result) => send({ id, result });
const sessionId = "fixture";
const update = (kind, data) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: kind, ...data } } });
const text = (value) => update("agent_message_chunk", { content: { type: "text", text: value } });
let mcpUrl;
let promptId;
let boundaryMode;
let cancelWhen;
let deadline;
let parallel;
const model = {
  id: "model", category: "model", type: "select", currentValue: "fixture-model",
  options: [{ value: "fixture-model", name: "Fixture model" }],
};
const effort = {
  id: "thought_level", category: "thought_level", type: "select", currentValue: "default",
  options: [{ value: "test-effort", name: "Test effort" }],
};
const mcp = (message) => fetch(mcpUrl, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", ...message }),
});
const echo = (step) => update("user_message_chunk", { content: { type: "text", text: step } });
let steps;
async function raceInput() {
  const call = () => mcp({ id: 8, method: "tools/call", params: { name: "fixture" } });
  // A duplicate ID can only be rejected once the first HTTP handler has entered the bridge.
  const calls = [call(), call()];
  const duplicate = await Promise.race(calls);
  assert.equal((await duplicate.json()).error.code, -32602);
  assert.equal(readFileSync("../events.jsonl", "utf8"), "");
  if (boundaryMode === "race-exit") process.exit(1);
  if (boundaryMode === "race-stop") return require("node:fs").writeFileSync("../stop", "");
  if (boundaryMode === "race-end") return reply(promptId, { stopReason: "end_turn" });
  if (boundaryMode === "race-deadline")
    return mcp({ method: "notifications/cancelled", params: { requestId: 8, reason: "context deadline exceeded" } });
  if (boundaryMode === "race-duplicate") {
    const update = { sessionUpdate: "user_message_chunk", content: { type: "text", text: steps[1].userMessage } };
    const line = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    return process.stdout.write((line + "\\n").repeat(2));
  }
  if (boundaryMode === "race-bad") echo(steps[0].userMessage);
  else for (const step of steps.slice(1)) echo(step.userMessage);
  const response = (await Promise.all(calls)).find((res) => res !== duplicate);
  text((await response.json()).result.content[0].text);
  reply(promptId, { stopReason: "end_turn" });
}
async function useTool(id = 8) {
  const request = mcp({ id, method: "tools/call", params: {
    name: "fixture", arguments: { pid: process.pid },
  } });
  if (cancelWhen) {
    while (!existsSync(cancelWhen)) await new Promise((resolve) => setTimeout(resolve, 20));
    await mcp({ method: "notifications/cancelled", params: { requestId: 8, ...(deadline && { reason: "context deadline exceeded" }) } });
  }
  let response;
  try {
    response = await request;
  } catch {
    return;
  }
  if (response.status === 204) return;
  const { result } = await response.json();
  text(result.content[0]?.text ?? "tool received an empty result");
  update("usage_update", { used: 400, size: 2000 });
  reply(promptId, { stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } });
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case "initialize":
      return reply(id, { protocolVersion: 1, agentCapabilities: {} });
    case "session/new":
      mcpUrl = params.mcpServers[0].url;
      return reply(id, { sessionId, configOptions: [model, effort] });
    case "session/set_config_option":
      assert.equal(params.sessionId, sessionId);
      if (params.configId === "model") assert.equal(params.value, "fixture-model");
      else {
        assert.equal(params.configId, "thought_level");
        assert.equal(params.value, "test-effort");
        effort.currentValue = params.value;
      }
      return reply(id, { configOptions: [model, effort] });
    case "session/prompt":
      assert.equal(effort.currentValue, "test-effort");
      promptId = id;
      boundaryMode = params.prompt[0].text;
      deadline = boundaryMode === "deadline";
      cancelWhen = deadline || params.prompt[0].text === "cancel" ? params.prompt[1].text : undefined;
      parallel = deadline || params.prompt[0].text === "parallel";
      const cwd = ".agents/agents/batty-mcp";
      if (existsSync(cwd + "/hooks.json")) {
        const { execSync } = require("node:child_process");
        const hook = JSON.parse(readFileSync(cwd + "/hooks.json", "utf8"))["batty-input"];
        steps = hook.SessionStart.flatMap(({ command }) =>
          JSON.parse(execSync(command, { cwd, encoding: "utf8", maxBuffer: 1_048_576 })).injectSteps);
        boundaryMode = steps[0].userMessage.trimEnd();
        assert.equal(steps.length, boundaryMode === "race-paged" ? 7 : 2);
        echo(steps[0].userMessage);
      } else text(String(process.pid));
      send({ id: "native", method: "session/request_permission", params: {
        sessionId, toolCall: { toolCallId: "native", name: "run_command" },
        options: [{ kind: "reject_once", optionId: "deny" }],
      } });
      return;
    case "session/cancel":
      if (boundaryMode === "no-cancel-ack") return;
      return reply(promptId, { stopReason: boundaryMode === "end-without-cancel" ? "end_turn" : "cancelled" });
    case undefined:
      assert.equal(id, "native");
      assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "deny" } });
      if (steps) return void raceInput().catch(() => process.exit(1));
      if (boundaryMode === "idle") return;
      void useTool();
      if (parallel) void useTool(9);
  }
});
`;

async function waitFor<T>(check: () => Promise<T | undefined>): Promise<T> {
  const signal = AbortSignal.timeout(4_000);
  while (true) {
    const value = await check();
    if (value !== undefined) return value;
    await delay(20, undefined, { signal });
  }
}

async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const idleTimer = `import { mock } from "node:test";
mock.timers.enable({ apis: ["setTimeout"] });
const schedule = globalThis.setTimeout;
let expired = false;
globalThis.setTimeout = (run, ms, ...args) =>
  schedule((...values) => {
    if (ms >= 30_000) expired = true;
    run(...values);
  }, ms, ...args);
process.on("message", (ms) => {
  mock.timers.tick(ms);
  process.send(expired);
  if (expired) process.disconnect();
});`;

let bundle: string;
beforeAll(async () => {
  bundle = await mkdtemp(join(tmpdir(), "batty-keeper-bundle-"));
  await build({
    configFile: false,
    logLevel: "warn",
    ssr: { noExternal: ["typebox"] },
    build: {
      ssr: "src/server/antigravity-keeper.ts",
      target: "node24",
      outDir: bundle,
      emptyOutDir: false,
      rollupOptions: { output: { entryFileNames: "keeper.mjs" } },
    },
  });
});
afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true });
});

const keeperArgs = (directory: string) => [join(bundle, "keeper.mjs"), directory];

async function withKeeper(
  mode: string,
  run: (keeper: {
    directory: string;
    keeperPid: number;
    advanceTime: (ms: number) => Promise<boolean>;
    pendingTool: () => Promise<Extract<KeeperEvent, { type: "tool" }>>;
    events: () => Promise<KeeperEvent[]>;
    readReceipt: () => Promise<KeeperReceipt | undefined>;
    reply: (id: string, value: KeeperToolReply) => Promise<void>;
  }) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "batty-agy-keeper-"));
  const executable = join(directory, "fixture.cjs");
  const stop = join(directory, KEEPER_STOP);
  await writeFile(executable, fixture, { mode: 0o700 });
  if (mode === "pre-stop") await writeFile(stop, "");
  const idle = mode === "idle";
  const preload = idle ? ["--import", `data:text/javascript,${encodeURIComponent(idleTimer)}`] : [];
  const child = spawn(process.execPath, [...preload, ...keeperArgs(directory)], {
    stdio: idle ? ["pipe", "ignore", "inherit", "ipc"] : ["pipe", "ignore", "inherit"],
  });
  const exit = once(child, "exit");
  const request: KeeperRequest = {
    prompt: [
      { type: "text", text: mode.startsWith("race-") ? mode.padEnd(191_870) : mode },
      ...(mode === "race-paged"
        ? Array.from({ length: 5 }, (_, id) => ({
            type: "text" as const,
            text: String(id).repeat(191_870),
          }))
        : []),
      { type: "text", text: join(directory, "fixture-cancel") },
    ],
    executable,
    modelId: "fixture-model",
    effort: "test-effort",
    tools: [{ name: "fixture", description: "", inputSchema: { type: "object" } }],
  };
  child.stdin!.end(JSON.stringify(request));
  async function events() {
    const data = (await readOptional(join(directory, KEEPER_EVENTS))) ?? "";
    return data
      .split("\n")
      .slice(0, -1)
      .map((line): KeeperEvent => JSON.parse(line));
  }
  try {
    await run({
      directory,
      keeperPid: child.pid!,
      advanceTime: async (ms) => {
        const advanced = once(child, "message");
        child.send(ms);
        return (await advanced)[0] as boolean;
      },
      events,
      pendingTool: () => waitFor(async () => (await events()).find((e) => e.type === "tool")),
      readReceipt: async () => {
        const receipt = await readOptional(join(directory, KEEPER_RECEIPT));
        return receipt === undefined ? undefined : JSON.parse(receipt);
      },
      reply: async (id, value) => {
        const path = join(directory, keeperToolReplyName(id));
        await writeFile(path + ".tmp", JSON.stringify(value));
        await rename(path + ".tmp", path);
      },
    });
    await expect(exit).resolves.toEqual([0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      await writeFile(stop, "");
      if (child.connected) child.disconnect();
      await exit;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")(
  "cancels a silent Antigravity prompt after five idle minutes",
  () =>
    withKeeper("idle", async ({ advanceTime, events, readReceipt }) => {
      await waitFor(async () => (await events())[0]);
      expect(await advanceTime(299_999)).toBe(false);
      expect(await advanceTime(1)).toBe(true);
      expect(await waitFor(readReceipt)).toEqual({
        status: "failed",
        error: "Antigravity stopped responding",
      });
    }),
);

test.skipIf(process.platform === "win32").each(["race-ok", "race-paged"])(
  "holds early MCP calls until the last ACP input echo (%s)",
  (mode) =>
    withKeeper(mode, async ({ events, reply, readReceipt }) => {
      const next = await waitFor(async () => (await readReceipt()) ?? (await events())[0]);
      expect(next).toMatchObject({ type: "tool", id: "1", name: "fixture" });
      await reply("1", { result: { content: [{ type: "text", text: "executed once" }] } });
      expect(await waitFor(readReceipt)).toMatchObject({ status: "done" });
      expect(await events()).toEqual([
        next,
        { seq: 2, type: "text", delta: "executed once", kind: "message" },
      ]);
    }),
);

test.skipIf(process.platform === "win32").each([
  ["race-bad", { status: "failed", error: "Antigravity changed an input step" }],
  ["race-duplicate", { status: "failed", error: "Antigravity changed an input step" }],
  ["race-end", { status: "failed", error: "Antigravity received only 1 of 2 input steps" }],
  ["race-exit", { status: "failed", error: expect.stringMatching(/ACP (exited|closed)/) }],
  ["race-stop", { status: "stopped" }],
  ["race-deadline", { status: "mcp-deadline" }],
] as const)("never publishes a waiting tool after %s", (mode, expected) =>
  withKeeper(mode, async ({ events, readReceipt }) => {
    expect(await waitFor(readReceipt)).toMatchObject(expected);
    expect(await events()).toEqual([]);
  }),
);

test.skipIf(process.platform === "win32")(
  "holds the same ACP process and tool callback until a waiter writes the receipt",
  () =>
    withKeeper("ok", async ({ directory, pendingTool, readReceipt, events, reply }) => {
      const first = await pendingTool();
      const duplicate = spawn(process.execPath, keeperArgs(directory), { stdio: "ignore" });
      await expect(once(duplicate, "exit")).resolves.toEqual([1, null]);
      expect(await readReceipt()).toBeUndefined();
      expect(await events()).toEqual([
        { seq: 1, type: "text", delta: String(first.args.pid), kind: "message" },
        first,
      ]);
      await reply(first.id, { result: { content: [{ type: "text", text: "same turn" }] } });
      expect(await waitFor(readReceipt)).toEqual({
        status: "done",
        result: {
          sessionId: "fixture",
          stopReason: "end_turn",
          usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
        },
        contextUsage: { used: 400, size: 2000 },
      });
      expect((await events()).slice(2)).toEqual([
        { seq: 3, type: "text", delta: "same turn", kind: "message" },
        { seq: 4, type: "usage", usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
      ]);
      expect((await stat(join(directory, KEEPER_EVENTS))).mode & 0o777).toBe(0o600);
      expect((await stat(join(directory, KEEPER_RECEIPT))).mode & 0o777).toBe(0o600);
    }),
);

test.skipIf(process.platform === "win32").each<{
  reply: KeeperToolReply;
  expected: KeeperReceipt;
}>([
  { reply: { terminate: true }, expected: { status: "boundary", sessionId: "fixture" } },
  {
    reply: { error: "Tool outcome unknown; not repeated" },
    expected: { status: "failed", error: "Tool outcome unknown; not repeated" },
  },
])(
  "stops at a durable boundary without returning a synthetic MCP result: $expected.status",
  (item) =>
    withKeeper("ok", async ({ pendingTool, readReceipt, events, reply }) => {
      await reply((await pendingTool()).id, item.reply);
      expect(await waitFor(readReceipt)).toEqual(item.expected);
      expect((await events()).map(({ type }) => type)).toEqual(["text", "tool"]);
    }),
);

test.skipIf(process.platform === "win32").each(["no-cancel-ack", "end-without-cancel"])(
  "commits the tool boundary without reusing an unconfirmed ACP session: %s",
  (mode) =>
    withKeeper(mode, async ({ pendingTool, readReceipt, reply }) => {
      await reply((await pendingTool()).id, { terminate: true });
      expect(await waitFor(readReceipt)).toEqual({ status: "boundary" });
    }),
);

test.skipIf(process.platform === "win32")("invalidates other requests at a Batty boundary", () =>
  withKeeper("parallel", async ({ directory, readReceipt, events, reply }) => {
    const [first] = await waitFor(async () => {
      const tools = (await events()).filter((e) => e.type === "tool");
      return tools.length === 2 ? tools : undefined;
    });
    await reply(first!.id, { terminate: true });
    await waitFor(() => readOptional(join(directory, KEEPER_CANCEL_TOOLS)));
    expect(await waitFor(readReceipt)).toEqual({ status: "boundary", sessionId: "fixture" });
    expect((await events()).map(({ type }) => type)).toEqual(["text", "tool", "tool"]);
  }),
);

test.skipIf(process.platform === "win32").each(["pre-stop", "active"])(
  "honors an explicit Stop (%s)",
  (mode) =>
    withKeeper(mode, async ({ directory, pendingTool, readReceipt, events }) => {
      if (mode === "active") {
        await pendingTool();
        await writeFile(join(directory, KEEPER_STOP), "");
      }
      expect(await waitFor(readReceipt)).toEqual({ status: "stopped" });
      expect((await events()).map(({ type }) => type)).toEqual(
        mode === "pre-stop" ? [] : ["text", "tool"],
      );
    }),
);

test.skipIf(process.platform !== "linux")(
  "final cleanup returns while a frozen keeper waits, and the keeper reaps ACP on release",
  () =>
    withKeeper("ok", async ({ directory, keeperPid, pendingTool }) => {
      const owner = processIdentity(keeperPid);
      await writeReceipt(join(directory, "owner.json"), owner);
      const tool = await pendingTool();
      const acp = processIdentity(Number(tool.args.pid));
      process.kill(keeperPid, "SIGSTOP");
      try {
        await waitFor(
          async () =>
            /^State:\s+T\b/m.test(await readFile(`/proc/${keeperPid}/status`, "utf8")) || undefined,
        );
        expect(keeperAlive(owner)).toBe(true);
        expect(keeperAlive(acp)).toBe(true);
        await releaseKeeper(directory);
        expect(await readFile(join(directory, KEEPER_RELEASE), "utf8")).toBe("");
        await rm(join(directory, KEEPER_STOP));
      } finally {
        process.kill(keeperPid, "SIGCONT");
      }
      await waitFor(async () => (keeperAlive(acp) ? undefined : true));
      await waitFor(async () => {
        try {
          await stat(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
          throw error;
        }
      });
    }),
);

test.skipIf(process.platform === "win32")(
  "detaches an expired AGY wait from admitted Pi tools and closes queued requests",
  () =>
    withKeeper("deadline", async ({ directory, readReceipt, events }) => {
      await waitFor(async () => (await events()).filter(({ type }) => type === "tool")[1]);
      await writeFile(join(directory, "fixture-cancel"), "");
      expect(await waitFor(readReceipt)).toEqual({ status: "mcp-deadline", toolIds: ["1", "2"] });
      expect(await readOptional(join(directory, KEEPER_DEADLINE))).toBeDefined();
      expect(await readOptional(join(directory, KEEPER_CANCEL_TOOLS))).toBeUndefined();
    }),
);

test.skipIf(process.platform === "win32")(
  "invalidates abandoned AGY requests before teardown",
  () =>
    withKeeper("cancel", async ({ directory, pendingTool, readReceipt, events }) => {
      await pendingTool();
      await writeFile(join(directory, "fixture-cancel"), "");
      await waitFor(() => readOptional(join(directory, KEEPER_CANCEL_TOOLS)));
      expect(await waitFor(readReceipt)).toEqual({
        status: "failed",
        error: "Antigravity cancelled a pending Batty tool; its outcome may be unknown",
      });
      expect((await events()).map(({ type }) => type)).toEqual(["text", "tool"]);
    }),
);

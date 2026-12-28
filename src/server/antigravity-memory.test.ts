// @vitest-environment node
import { mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { expect, test, vi } from "vite-plus/test";
import type { AntigravityTurnOptions, AntigravityTurnResult } from "./antigravity-acp";
import { completeAntigravityMemory } from "./antigravity-memory";
import { loadConfig } from "./config";
import { AntigravityModels } from "./external-models";
import { MemoryNodesDoc } from "./memory-documents";
import { cleanup, fixture } from "./memory-test-fixture";
import { writeStoredOptions } from "./options";
import { createOwnerRpcHandler, type OwnerRpcServices } from "./owner-rpc";
import { Runtime } from "./runtime";
import "./test-setup";
import { storageRoot } from "./test-storage";

let onWorkspaceCreated: (() => void) | undefined;
vi.mock(import("./antigravity-transport"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    createAntigravityWorkspace: async (...args) => {
      const workspace = await mod.createAntigravityWorkspace(...args);
      onWorkspaceCreated?.();
      return workspace;
    },
  };
});

function failed(errorMessage: string, rawStopReason?: string) {
  return { ...fauxAssistantMessage([], { stopReason: "error", errorMessage }), rawStopReason };
}

function promptText(options: AntigravityTurnOptions) {
  return options.prompt
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

async function memoryFixture(options: {
  memoryModel: string;
  memoryFallbackModel?: string;
  memoryFallbackReasoning?: string;
  memoryReasoning?: string;
  retryMs?: number;
  reasoning?: boolean;
  antigravity: {
    enabled: () => boolean;
    executable?: string;
    idleTimeoutMs?: number;
    runTurn?: (opts: AntigravityTurnOptions) => Promise<AntigravityTurnResult>;
  };
}) {
  const f = await fixture();
  if (options.reasoning) {
    f.models.setProvider(
      fauxProvider({
        models: [{ id: "faux-1", reasoning: true }],
      }).provider,
    );
  }
  const complete = vi.fn<typeof f.models.completeSimple>();
  f.models.completeSimple = complete;
  const state = await f.open({
    compress: undefined,
    nodeBytes: 80,
    viewBytes: 10_000,
    onError: () => {},
    ...options,
  });
  const preparation = withCancel(context);
  let closing: Promise<void> | undefined;
  const close = () => {
    preparation.cancel();
    return (closing ??= state.memory.close().then(() => state.harness.close(context)));
  };
  cleanup.push(close);
  return {
    ...state,
    complete,
    cancel: () => preparation.cancel(),
    prepare: () => state.memory.prepare(preparation.context),
    append: async (...ids: number[]) =>
      state.main.commit(async (tx) => {
        for (const id of ids) {
          await tx.appendEntry(state.main.id, {
            kind: "pi.user",
            model: [{ role: "user", content: `leaf-${id}:${"x".repeat(120)}`, timestamp: id + 1 }],
          });
        }
      }, context),
    node: (key: string) => state.harness.snapshot(MemoryNodesDoc, state.main.id, key, context),
  };
}

function fakeAgyScript(callsLog: string) {
  return `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const rl = require("node:readline");
let selected = "gemini-4-neon", effort = "medium", pendingPromptId = null;
const levelsByModel = {
  "gemini-4-neon": ["low", "medium", "high"],
  "with-off": ["low", "off", "high"],
  "fixed-agy": [],
};
const configOptions = () => [{
  id: "model", category: "model", type: "select", currentValue: selected,
  options: [
    { value: "gemini-4-neon", name: "Gemini 4 Neon" },
    { value: "with-off", name: "With Off" },
    { value: "fixed-agy", name: "Fixed AGY" },
  ],
}, ...(levelsByModel[selected].length ? [{
  id: "thought_level", category: "thought_level", type: "select", currentValue: effort,
  options: levelsByModel[selected].map((value) => ({ value, name: value })),
}] : [])];
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\\n");
rl.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (res) => send({ id, result: res });
  if (!method && id === "perm-1") {
    assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "deny" } });
    send({ method: "session/update", params: {
      sessionId: "agy-mem-session",
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE THOUGHT" } },
    } });
    send({ method: "session/update", params: {
      sessionId: "agy-mem-session",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AGY summary (" + selected + ":" + (levelsByModel[selected].length ? effort : "fixed") + ")" } },
    } });
    return send({
      id: pendingPromptId,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145, cachedReadTokens: 10, thoughtTokens: 15 },
      },
    });
  }
  switch (method) {
    case "initialize":
      return reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } });
    case "session/new":
    case "session/resume":
      assert.deepEqual(params.mcpServers, []);
      return reply({ sessionId: "agy-mem-session", configOptions: configOptions() });
    case "session/set_config_option":
      if (params.configId === "model") {
        selected = params.value;
        effort = levelsByModel[selected][0] ?? "";
      } else if (levelsByModel[selected].includes(params.value)) {
        effort = params.value;
      } else {
        throw new Error("Unsupported effort " + params.value);
      }
      return reply({ configOptions: configOptions() });
    case "session/prompt": {
      pendingPromptId = id;
      fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({
        model: selected,
        effort: levelsByModel[selected].length ? effort : null,
        prompt: params.prompt,
      }) + "\\n");
      send({
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: "agy-mem-session",
          toolCall: { toolCallId: "t1", name: "bash", status: "pending" },
          options: [
            { kind: "allow_once", optionId: "allow" },
            { kind: "reject_once", optionId: "deny" },
          ],
        },
      });
      return;
    }
    case "session/close":
      return reply({});
    default:
      throw new Error(method);
  }
});
`;
}

test.skipIf(process.platform === "win32")(
  "Antigravity memory compression runs through real ACP without tools, denies tool permissions, ignores thoughts, accounts usage, and persists across restart",
  async () => {
    await using storage = await mkdtempDisposable(join(storageRoot, "batty-agy-memory-e2e-"));
    await using binDir = await mkdtempDisposable(join(tmpdir(), "batty-agy-memory-bin-"));
    const directory = storage.path;
    const bin = binDir.path;
    const workspace = join(directory, "work");
    const callsLog = join(directory, "agy-memory.jsonl");
    let runtime: Runtime | undefined;
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    try {
      await mkdir(workspace);
      await writeFile(callsLog, "");
      await writeFile(join(bin, "agy"), fakeAgyScript(callsLog), { mode: 0o700 });
      await writeStoredOptions(directory, {
        workspacesRoots: [directory],
        assistantWorkspaceId: "work",
        webPushSubject: "mailto:test@example.com",
        defaultProvider: "faux",
        defaultModel: "chat",
        memoryModel: "faux/native",
      });
      const faux = fauxProvider({ models: [{ id: "chat" }, { id: "native", reasoning: true }] });
      const open = async () =>
        Runtime.open(
          { ...(await loadConfig(directory)), selfPath: workspace },
          {
            resume: false,
            beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
          },
        );
      runtime = await open();
      const owner = createOwnerRpcHandler(runtime, {
        settingsStatus: () => ({
          memoryModel: runtime!.config.memoryModel,
          memoryReasoning: runtime!.configuredMemoryEffort(),
        }),
      } as OwnerRpcServices);
      const rpc = { signal: AbortSignal.timeout(15_000) };
      expect(
        (
          await owner(
            "settings.memory-model",
            { modelId: "antigravity/gemini-4-neon", thinkingLevel: "high" },
            rpc,
          )
        ).value,
      ).toEqual({
        memoryModel: "antigravity/gemini-4-neon",
        memoryReasoning: "high",
      });

      await runtime.main.commit(
        (tx) =>
          tx.appendEntry(runtime!.main.id, {
            kind: "pi.user",
            model: [{ role: "user", content: "Long message ".repeat(120), timestamp: 1 }],
          }),
        context,
      );
      await runtime.memory.prepare();

      const node0 = await runtime.harness.snapshot(MemoryNodesDoc, runtime.main.id, "0+1", context);
      expect(node0?.text).toBe("AGY summary (gemini-4-neon:high)");
      expect(node0?.text).not.toContain("PRIVATE THOUGHT");
      expect(await runtime.memory.usage()).toMatchObject({
        incremental: {
          attempts: 1,
          measured: 1,
          unmeasured: 0,
          input: 120,
          output: 25,
          cacheRead: 10,
          reasoning: 15,
          totalTokens: 145,
        },
      });
      const logged = (await readFile(callsLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ model: "gemini-4-neon", effort: "high" });

      await runtime.close();
      runtime = undefined;
      runtime = await open();
      expect(runtime.config).toMatchObject({
        memoryModel: "antigravity/gemini-4-neon",
        memoryReasoning: "agy:high",
      });
      expect(runtime.configuredMemoryEffort()).toBe("high");
    } finally {
      await runtime?.close();
      vi.unstubAllEnvs();
    }
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "cold native-to-Antigravity fallback configures effort live in ACP without catalog discovery, preserving supported off and omitting unsupported levels",
  async () => {
    await using binDir = await mkdtempDisposable(join(tmpdir(), "batty-agy-cold-fb-"));
    const callsLog = join(binDir.path, "calls.jsonl");
    const executable = join(binDir.path, "agy");
    await writeFile(callsLog, "");
    await writeFile(executable, fakeAgyScript(callsLog), { mode: 0o700 });

    // Supported effort ("high") is applied directly in the ACP turn.
    const supported = await memoryFixture({
      memoryModel: "faux/faux-1",
      memoryFallbackModel: "antigravity/gemini-4-neon",
      memoryReasoning: "high",
      antigravity: { enabled: () => true, executable },
    });
    supported.complete.mockResolvedValueOnce(failed("Codex error: Request blocked"));
    await supported.append(0);
    await supported.prepare();
    expect((await supported.node("0+1"))?.text).toBe("AGY summary (gemini-4-neon:high)");
    expect(supported.memory.status().fallback).toMatchObject({
      from: "faux/faux-1",
      to: "antigravity/gemini-4-neon",
      error: "Codex error: Request blocked",
    });

    // Unsupported effort ("xhigh" not in ["low", "medium", "high"]) is omitted cleanly.
    const unsupported = await memoryFixture({
      memoryModel: "faux/faux-1",
      memoryFallbackModel: "antigravity/gemini-4-neon",
      memoryReasoning: "xhigh",
      antigravity: { enabled: () => true, executable },
    });
    unsupported.complete.mockResolvedValueOnce(failed("HTTP 503"));
    await unsupported.append(0);
    await unsupported.prepare();
    expect((await unsupported.node("0+1"))?.text).toBe("AGY summary (gemini-4-neon:low)");

    // "off" is preserved when the AGY fallback model advertises "off".
    const withOff = await memoryFixture({
      memoryModel: "faux/faux-1",
      memoryFallbackModel: "antigravity/with-off",
      memoryReasoning: "off",
      antigravity: { enabled: () => true, executable },
    });
    withOff.complete.mockResolvedValueOnce(failed("HTTP 503"));
    await withOff.append(0);
    await withOff.prepare();
    expect((await withOff.node("0+1"))?.text).toBe("AGY summary (with-off:off)");

    // Disabled Antigravity fallback fails fatally without spawning AGY.
    const beforeDisabled = (await readFile(callsLog, "utf8")).trim().split("\n").length;
    const disabled = await memoryFixture({
      memoryModel: "faux/faux-1",
      memoryFallbackModel: "antigravity/gemini-4-neon",
      memoryReasoning: "high",
      antigravity: { enabled: () => false, executable },
    });
    disabled.complete.mockResolvedValueOnce(failed("HTTP 503"));
    await disabled.append(0);
    await expect(disabled.prepare()).rejects.toThrow(
      "memory fallback model unavailable: antigravity/gemini-4-neon",
    );
    expect((await readFile(callsLog, "utf8")).trim().split("\n")).toHaveLength(beforeDisabled);
  },
  20_000,
);

test.skipIf(process.platform === "win32")(
  "disabling Antigravity while workspace creation is pending prevents spawning the CLI in both memory and discovery",
  async () => {
    await using binDir = await mkdtempDisposable(join(tmpdir(), "batty-agy-race-"));
    const spawnLog = join(binDir.path, "spawned");
    const executable = join(binDir.path, "agy");
    await writeFile(spawnLog, "");
    await writeFile(
      executable,
      `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(spawnLog)}, "spawned\\n");\nprocess.exit(1);\n`,
      { mode: 0o700 },
    );
    try {
      let enabled = true;
      onWorkspaceCreated = () => {
        enabled = false;
      };
      const outcome = await completeAntigravityMemory({
        modelId: "gemini-4-neon",
        effort: "high",
        messages: [{ role: "user", content: "compress", timestamp: 0 }],
        signal: undefined,
        options: { enabled: () => enabled, executable },
      });
      expect(outcome).toMatchObject({
        stopReason: "error",
        failureMessage: "Antigravity is disabled in Settings → Auth",
        retryable: false,
      });

      enabled = true;
      const catalog = new AntigravityModels(executable, () => enabled);
      expect(await catalog.list()).toEqual({ models: [] });
      expect(await readFile(spawnLog, "utf8")).toBe("");
    } finally {
      onWorkspaceCreated = undefined;
    }
  },
);

test.each([
  [
    "refusal",
    async () => ({ sessionId: "agy-refusal", stopReason: "refusal" as const }),
    "Antigravity declined the request",
  ],
  [
    "thrown ACP error",
    async () => {
      throw new Error("Antigravity ACP (-32000): Internal failure");
    },
    "Antigravity ACP (-32000): Internal failure",
  ],
  [
    "idle timeout",
    async (opts: AntigravityTurnOptions) =>
      await new Promise<AntigravityTurnResult>((_resolve, reject) => {
        opts.signal?.addEventListener(
          "abort",
          () => reject(new Error("Antigravity turn aborted", { cause: opts.signal?.reason })),
          { once: true },
        );
      }),
    "Antigravity stopped responding",
  ],
])(
  "Antigravity primary failure (%s) falls back once to native model",
  async (_label, impl, expectedError) => {
    const runTurn = vi.fn(impl);
    const state = await memoryFixture({
      memoryModel: "antigravity/neon",
      memoryFallbackModel: "faux/faux-1",
      memoryReasoning: "high",
      reasoning: true,
      antigravity: { enabled: () => true, idleTimeoutMs: 30, runTurn },
    });
    state.complete.mockResolvedValueOnce(fauxAssistantMessage("native fallback summary"));

    await state.append(0);
    await state.prepare();

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(state.complete).toHaveBeenCalledTimes(1);
    expect(state.complete.mock.calls[0]?.[2]?.reasoning).toBe("high");
    expect((await state.node("0+1"))?.text).toBe("native fallback summary");
    expect(state.memory.status().fallback).toMatchObject({
      from: "antigravity/neon",
      to: "faux/faux-1",
      error: expectedError,
    });
    expect(state.memory.status().fallback?.fallbackError).toBeUndefined();
  },
);

test("AGY-only effort falls back to default memory effort on a native fallback instead of off", async () => {
  const runTurn = vi.fn(async (): Promise<AntigravityTurnResult> => ({
    sessionId: "s-refusal",
    stopReason: "refusal",
  }));
  const state = await memoryFixture({
    memoryModel: "antigravity/neon",
    memoryFallbackModel: "faux/faux-1",
    memoryReasoning: "eco",
    reasoning: true,
    antigravity: { enabled: () => true, runTurn },
  });
  state.complete.mockResolvedValueOnce(fauxAssistantMessage("native fallback summary"));

  await state.append(0);
  await state.prepare();

  expect(state.complete).toHaveBeenCalledTimes(1);
  expect(state.complete.mock.calls[0]?.[2]?.reasoning).toBe("low");
});

test("disabled Antigravity primary falls back to native fallback without invoking AGY, and fails fatally without fallback", async () => {
  const runTurn = vi.fn();
  const withFallback = await memoryFixture({
    memoryModel: "antigravity/neon",
    memoryFallbackModel: "faux/faux-1",
    antigravity: { enabled: () => false, runTurn },
  });
  withFallback.complete.mockResolvedValueOnce(fauxAssistantMessage("native rescue"));
  await withFallback.append(0);
  await withFallback.prepare();
  expect(runTurn).not.toHaveBeenCalled();
  expect((await withFallback.node("0+1"))?.text).toBe("native rescue");
  expect(withFallback.memory.status().fallback).toMatchObject({
    from: "antigravity/neon",
    to: "faux/faux-1",
    error: "Antigravity is disabled in Settings → Auth",
  });

  const withoutFallback = await memoryFixture({
    memoryModel: "antigravity/neon",
    antigravity: { enabled: () => false, runTurn },
  });
  await withoutFallback.append(0);
  await expect(withoutFallback.prepare()).rejects.toThrow(
    "Antigravity is disabled in Settings → Auth",
  );
  expect(runTurn).not.toHaveBeenCalled();
});

test("Antigravity primary falls back once to Antigravity fallback and surfaces dual failure cleanly", async () => {
  const seen: { modelId?: string; effort?: string; optionalEffort?: boolean }[] = [];
  const runTurn = vi.fn(async (opts: AntigravityTurnOptions): Promise<AntigravityTurnResult> => {
    seen.push({ modelId: opts.modelId, effort: opts.effort, optionalEffort: opts.optionalEffort });
    if (opts.modelId === "primary-agy") return { sessionId: "s1", stopReason: "refusal" };
    opts.onText?.("secondary agy summary", "message");
    return { sessionId: "s2", stopReason: "end_turn" };
  });
  const state = await memoryFixture({
    memoryModel: "antigravity/primary-agy",
    memoryFallbackModel: "antigravity/backup-agy",
    memoryReasoning: "eco",
    antigravity: { enabled: () => true, runTurn },
  });
  await state.append(0);
  await state.prepare();

  expect(seen).toEqual([
    { modelId: "primary-agy", effort: "eco", optionalEffort: false },
    { modelId: "backup-agy", effort: "eco", optionalEffort: true },
  ]);
  expect((await state.node("0+1"))?.text).toBe("secondary agy summary");
  expect(state.memory.status().fallback).toMatchObject({
    from: "antigravity/primary-agy",
    to: "antigravity/backup-agy",
    error: "Antigravity declined the request",
  });

  const bothFail = await memoryFixture({
    memoryModel: "antigravity/primary-agy",
    memoryFallbackModel: "antigravity/backup-agy",
    antigravity: {
      enabled: () => true,
      runTurn: vi.fn(async (opts: AntigravityTurnOptions) => {
        if (opts.modelId === "primary-agy") throw new Error("primary failed");
        throw new Error("backup failed");
      }),
    },
  });
  await bothFail.append(0);
  await expect(bothFail.prepare()).rejects.toThrow(
    "antigravity/primary-agy: primary failed; fallback antigravity/backup-agy: backup failed",
  );
  expect(bothFail.memory.status().fallback).toMatchObject({
    from: "antigravity/primary-agy",
    to: "antigravity/backup-agy",
    error: "primary failed",
    fallbackError: "backup failed",
  });
});

test("caller abort on Antigravity primary or fallback stops immediately without persisting fallback", async () => {
  const started = Promise.withResolvers<void>();
  const runTurn = vi.fn(async (opts: AntigravityTurnOptions) => {
    started.resolve();
    return await new Promise<AntigravityTurnResult>((_resolve, reject) => {
      opts.signal?.addEventListener(
        "abort",
        () => reject(new Error("Antigravity turn aborted", { cause: opts.signal?.reason })),
        { once: true },
      );
    });
  });
  const state = await memoryFixture({
    memoryModel: "antigravity/neon",
    memoryFallbackModel: "faux/faux-1",
    antigravity: { enabled: () => true, runTurn },
  });
  await state.append(0);
  const preparing = state.prepare();
  await started.promise;
  state.cancel();

  await expect(preparing).rejects.toThrow(/abort/i);
  expect(runTurn).toHaveBeenCalledTimes(1);
  expect(state.complete).not.toHaveBeenCalled();
  expect(state.memory.status().fallback).toBeUndefined();

  // Abort while an AGY fallback turn is in flight stops immediately without persisting fallbackError.
  const fbStarted = Promise.withResolvers<void>();
  const fbRunTurn = vi.fn(async (opts: AntigravityTurnOptions) => {
    fbStarted.resolve();
    return await new Promise<AntigravityTurnResult>((_resolve, reject) => {
      opts.signal?.addEventListener(
        "abort",
        () => reject(new Error("Antigravity turn aborted", { cause: opts.signal?.reason })),
        { once: true },
      );
    });
  });
  const fbState = await memoryFixture({
    memoryModel: "faux/faux-1",
    memoryFallbackModel: "antigravity/neon",
    antigravity: { enabled: () => true, runTurn: fbRunTurn },
  });
  fbState.complete.mockResolvedValueOnce(failed("HTTP 503"));
  await fbState.append(0);
  const fbPreparing = fbState.prepare();
  await fbStarted.promise;
  fbState.cancel();

  await expect(fbPreparing).rejects.toThrow(/abort/i);
  expect(fbRunTurn).toHaveBeenCalledTimes(1);
  expect(fbState.memory.status().fallback).toBeUndefined();
});

test("batch concurrency runs concurrent Antigravity nodes and stops sibling retries on fatal failure", async () => {
  let active = 0;
  let maxActive = 0;
  const runTurn = vi.fn(async (opts: AntigravityTurnOptions): Promise<AntigravityTurnResult> => {
    active++;
    maxActive = Math.max(maxActive, active);
    const text = promptText(opts);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active--;
    if (text.includes("leaf-1:")) return { sessionId: "s-refusal", stopReason: "refusal" };
    if (text.includes("leaf-2:")) throw new Error("transient glitch");
    opts.onText?.("ok summary", "message");
    return { sessionId: "s-ok", stopReason: "end_turn" };
  });
  const state = await memoryFixture({
    memoryModel: "antigravity/neon",
    retryMs: 60_000,
    antigravity: { enabled: () => true, runTurn },
  });
  await state.append(0, 1, 2, 3);
  await expect(state.prepare()).rejects.toThrow("Antigravity declined the request");
  expect(maxActive).toBeGreaterThan(1);
  expect((await state.node("0+1"))?.text).toBe("ok summary");
  expect((await state.node("3+1"))?.text).toBe("ok summary");
});

test("memory fallback uses explicit fallback effort across native and Antigravity models", async () => {
  const runTurn = vi.fn(async (opts: AntigravityTurnOptions): Promise<AntigravityTurnResult> => {
    if (opts.modelId === "primary-agy") return { sessionId: "s-fail", stopReason: "refusal" };
    opts.onText?.(`AGY:${opts.modelId}:${opts.effort ?? "default"}`, "message");
    return { sessionId: "s-ok", stopReason: "end_turn" };
  });

  // Native primary (high) -> AGY fallback with explicit low effort.
  const nativeToAgy = await memoryFixture({
    memoryModel: "faux/faux-1",
    memoryFallbackModel: "antigravity/backup-agy",
    memoryReasoning: "high",
    memoryFallbackReasoning: "low",
    reasoning: true,
    antigravity: { enabled: () => true, runTurn },
  });
  nativeToAgy.complete.mockResolvedValueOnce(failed("HTTP 503"));
  await nativeToAgy.append(0);
  await nativeToAgy.prepare();
  expect((await nativeToAgy.node("0+1"))?.text).toBe("AGY:backup-agy:low");

  // AGY primary (eco) -> native fallback with explicit high effort.
  const agyToNative = await memoryFixture({
    memoryModel: "antigravity/primary-agy",
    memoryFallbackModel: "faux/faux-1",
    memoryReasoning: "eco",
    memoryFallbackReasoning: "high",
    reasoning: true,
    antigravity: { enabled: () => true, runTurn },
  });
  agyToNative.complete.mockResolvedValueOnce(fauxAssistantMessage("native high summary"));
  await agyToNative.append(0);
  await agyToNative.prepare();
  expect(agyToNative.complete.mock.calls[0]?.[2]?.reasoning).toBe("high");

  // AGY primary (high) -> AGY fallback with explicit low effort.
  const agyToAgy = await memoryFixture({
    memoryModel: "antigravity/primary-agy",
    memoryFallbackModel: "antigravity/backup-agy",
    memoryReasoning: "high",
    memoryFallbackReasoning: "low",
    antigravity: { enabled: () => true, runTurn },
  });
  await agyToAgy.append(0);
  await agyToAgy.prepare();
  expect((await agyToAgy.node("0+1"))?.text).toBe("AGY:backup-agy:low");
});

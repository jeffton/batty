// @vitest-environment node
import { describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, awaitWithContext } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, defineDoc } from "@earendil-works/pi-durable";
import { createOrchestration, OrchestrationDoc, WorkerDoc } from "./orchestration";
import { migrateWorkerToolAllowlists } from "./orchestration-worker-config";
import { persistentBashOperations } from "./durable-bash";
import { stateDirPath } from "./options";
import { piShellToolNameForPlatform } from "../shared/pi-tools";
import { createToolsTestFixture } from "./tools-test-fixture";
import * as webSearch from "./web-search";

const shellName = piShellToolNameForPlatform(process.platform);
const { fixture, cleanups } = createToolsTestFixture();

describe("durable tool bridge", () => {
  it("enables native codemode when resuming a persisted worker with an old tool allowlist", async () => {
    const { directory, tools, harness, faux, reopen } = await fixture(true);
    await fs.writeFile(path.join(directory, "old-worker.txt"), "old worker resumed");
    const worker = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: "faux", modelId: "faux-1" },
          cwd: directory,
          tools: tools.extension.tools!.filter((tool) => ["codemode", "read"].includes(tool.name)),
        },
      },
      BACKGROUND_CONTEXT,
    );
    expect(
      (await worker.agent(BACKGROUND_CONTEXT)).callable.some(
        (tool) => tool.name === "batty_codemode_safe",
      ),
    ).toBe(false);
    const upgrading = await reopen();
    await migrateWorkerToolAllowlists(upgrading.harness, BACKGROUND_CONTEXT);
    const restarted = await reopen();
    const commit = vi.spyOn(restarted.harness, "commit");
    try {
      await migrateWorkerToolAllowlists(restarted.harness, BACKGROUND_CONTEXT);
      expect(commit).not.toHaveBeenCalled();
    } finally {
      commit.mockRestore();
    }
    const resumed = (await restarted.harness.conversation(worker.id, BACKGROUND_CONTEXT))!;
    expect(
      (await resumed.agent(BACKGROUND_CONTEXT)).tools.some((tool) =>
        tool.name.startsWith("batty_codemode_"),
      ),
    ).toBe(false);
    expect(
      (await resumed.agent(BACKGROUND_CONTEXT)).callable.filter((tool) =>
        tool.name.startsWith("batty_codemode_"),
      ),
    ).toHaveLength(0);
    expect((await resumed.agent(BACKGROUND_CONTEXT)).callable.map((tool) => tool.name)).toEqual([
      "read",
    ]);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("codemode", { code: 'text(await tools.read({path:"old-worker.txt"}));' })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    expect(
      (
        await (
          await resumed.submit({ type: "input", content: "resume smoke test" }, BACKGROUND_CONTEXT)
        ).wait(BACKGROUND_CONTEXT)
      ).status,
    ).toBe("done");
    const view = await resumed.watch(BACKGROUND_CONTEXT);
    expect(JSON.stringify(view.value.entries)).toContain("old worker resumed");
    expect(
      view.value.entries
        .filter((entry) => entry.kind === "pi.tool-result")
        .every((entry) => !(entry.model?.[0] as any)?.isError),
    ).toBe(true);
    view.stop();
  });

  it("restores MCP on a pre-cutover worker without lifting an explicit restriction", async () => {
    const { directory, tools, harness, faux, reopen } = await fixture(true);
    const ctx = BACKGROUND_CONTEXT;
    const server = path.join(directory, "worker-mcp.cjs");
    await fs.writeFile(
      server,
      `
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const {id, method} = JSON.parse(line);
        if (id === undefined) return;
        const result = method === 'initialize'
          ? {protocolVersion:'2025-11-25', capabilities:{tools:{}}, serverInfo:{name:'test',version:'1'}}
          : method === 'tools/list'
          ? {tools:[{name:'echo', inputSchema:{type:'object',properties:{}}}]}
          : {content:[{type:'text',text:'resumed worker MCP'}]};
        console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
      });`,
    );
    await tools.mcp.setServer("worker", { command: process.execPath, args: [server] });
    const old = defineDoc<{ complete: boolean }>({
      kind: "batty.migration.worker-tools-v1",
      scope: "session",
      version: 1,
      checkpointWhen: () => true,
      initial: () => ({ complete: false }),
    });
    const full = [
      "read",
      "write",
      "edit",
      shellName,
      "find",
      "grep",
      "web_search",
      "browser",
      "sites",
      "import_files",
      "codemode",
      "read_tool_output",
      "subagent",
      "cron",
      "memory_zoom",
      "memory_search",
      "batty_codemode_safe",
      "batty_codemode_unsafe",
    ];
    const create = async (names: string[]) => {
      const worker = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: directory },
        },
        ctx,
      );
      await worker.commit(async (tx) => {
        (await tx.doc(WorkerDoc, worker.id)).isSubagent = true;
        const agent = await tx.doc(AgentDoc, worker.id);
        agent.extensions = [
          "batty-tools",
          "batty-orchestration",
          "batty-optchat",
          "batty-resources",
        ];
        agent.tools = names;
        (await tx.doc(old)).complete = true;
      }, ctx);
      return worker.id;
    };
    const generated = await create(full);
    const custom = await create(full.filter((name) => name !== "write"));
    const upgrading = await reopen();
    await migrateWorkerToolAllowlists(upgrading.harness, ctx);
    const restarted = (await reopen()).harness;
    const worker = (await restarted.conversation(generated, ctx))!;
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: "return (await tools.mcp.worker.echo({})).content[0].text;",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const result = await (await worker.submit({ type: "input", content: "resume" }, ctx)).wait(ctx);
    expect(result.status).toBe("done");
    const messages = (await worker.context(ctx)).messages;
    expect(messages.find((message) => message.role === "toolResult")).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "resumed worker MCP" }],
    });
    const restricted = (await restarted.conversation(custom, ctx))!;
    const names = (await restricted.agent(ctx)).callable.map((tool) => tool.name);
    expect(names).not.toContain("mcp__worker__echo");
    expect(names).not.toContain("write");
    expect(names).toContain("read");
  });

  it.skipIf(process.platform === "win32")(
    "cancels a native nested persistent shell on a sandbox deadline",
    async () => {
      const { directory, config, run } = await fixture();
      const result = await run(
        '// @options: {"timeout_ms": 400}\nawait tools.bash({command:"echo running > started; sleep 10; echo leaked > leaked"});',
      );
      expect(result.isError).toBe(true);
      const jobs = path.join(stateDirPath(config.battyDir), "jobs");
      let receipts: any[] = [];
      for (let attempt = 0; attempt < 100; attempt++) {
        receipts = [];
        for (const entry of await fs.readdir(jobs, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          try {
            receipts.push(
              JSON.parse(await fs.readFile(path.join(jobs, entry.name, "receipt.json"), "utf8")),
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        if (receipts.length && receipts.every((receipt) => receipt.status === "done")) break;
        await delay(20);
      }
      expect(receipts).toHaveLength(1);
      expect(receipts[0].status).toBe("done");
      expect([130, 143, 137]).toContain(receipts[0].exitCode);
      await expect(fs.access(path.join(directory, "leaked"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("reports an invalid nested park instead of returning a successful result", async () => {
    const { register, run } = await fixture();
    register([
      {
        name: "parked",
        description: "Test a park through the nested tool bridge",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async () => ({ kind: "sleep" }),
      },
    ]);
    const result = await run('await tools.parked({}); text("finished");');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("invalid park");
    expect(result.content[0].text).not.toContain("finished");
    expect(result.details.calls).toMatchObject([{ name: "parked", status: "error" }]);
  });

  it("resumes a real nested tool at its durable checkpoint before continuing the script", async () => {
    const { register, run } = await fixture();
    register([
      {
        name: "parked",
        description: "Wait for wake",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_, api) =>
          api.wake
            ? { output: [{ type: "text", text: String(api.checkpoint) }] }
            : { kind: "sleep", until: api.now() + 5, checkpoint: "awake" },
      },
    ]);
    const result = await run('return await tools.parked({}) + ":finished";');
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe("awake:finished");
    expect(result.details.calls).toMatchObject([{ name: "parked", status: "ok" }]);
  });

  it("retires native nested payloads while retaining small task receipts and transcript results", async () => {
    const { directory, register, run } = await fixture(true);
    const secret = "unique-nested-payload-".repeat(4096);
    register([
      {
        name: "payload",
        description: "large nested output",
        outputLimits: { maxBytes: secret.length },
        parameters: Type.Object({}),
        replay: "safe",
        execute: async () => ({
          output: [{ type: "text", text: secret }],
          details: { retained: true },
        }),
      },
    ]);
    const result = await run("const value=await tools.payload({}); text(value.length);");
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe(String(secret.length));
    expect(result.details.calls[0].details).toEqual({ retained: true });
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(directory, "session.sqlite"), { readOnly: true });
    try {
      const tasks = db.prepare("SELECT kind, record FROM tasks").all();
      expect(tasks.some((row) => row.kind === "batty.codemode-tool")).toBe(false);
      expect(tasks.filter((row) => row.kind === "pi.tool")).toHaveLength(2);
      expect(tasks.every((row) => !String(row.record).includes("unique-nested-payload-"))).toBe(
        true,
      );
      const docs = db.prepare("SELECT record FROM documents").all();
      expect(docs.every((row) => !String(row.record).includes("unique-nested-payload-"))).toBe(
        true,
      );
      expect(
        db
          .prepare("SELECT COUNT(*) AS n FROM entries WHERE json_extract(record, '$.kind')=?")
          .get("pi.tool-result")!.n,
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it("cancels a tool-to-tool call left running when its caller settles", async () => {
    const { register, run } = await fixture();
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let cancelled = false;
    register([
      {
        name: "effect",
        description: "waiting effect",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_, _api, ctx) => {
          started();
          try {
            await awaitWithContext(new Promise(() => {}), ctx);
          } finally {
            cancelled = true;
          }
          return {};
        },
      },
      {
        name: "delegate",
        description: "starts unawaited call",
        parameters: Type.Object({}),
        execute: async (_, api, ctx) => {
          void api.executeTool("effect", {}, ctx).catch(() => {});
          await running;
          return { output: [{ type: "text", text: "settled" }] };
        },
      },
    ]);
    const result = await run("return await tools.delegate({});");
    expect(result.isError).toBe(false);
    expect(cancelled).toBe(true);
  });

  it("replays an interrupted nested web request once and commits its explicit size error", async () => {
    const { config, harness, main, faux, reopen } = await fixture(true);
    config.braveSearchKey = "fixture";
    const started = Promise.withResolvers<void>();
    let requests = 0;
    const server = createServer((_, response) => {
      requests++;
      response.setHeader("Content-Type", "text/html");
      if (requests === 1) {
        response.write("interrupted", () => started.resolve());
      } else {
        response.setHeader("Content-Length", 18_400_000);
        response.flushHeaders();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const search = vi
      .spyOn(webSearch, "runWebSearch")
      .mockImplementation((options, signal) =>
        webSearch.runWebSearchForTests(options, signal, { allowPrivateOrigins: [url] }),
      );
    cleanups.push(async () => search.mockRestore());
    const code = `return (await tools.web_search({action:"content",url:"${url}"})).content;`;
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const ctx = BACKGROUND_CONTEXT;
    const submission = await main.submit({ type: "input", content: "fetch page" }, ctx);
    harness.resume();
    await started.promise;
    const restarted = await reopen();
    const recovered = await restarted.harness.submission(submission.id, ctx);
    expect((await recovered!.wait(ctx)).status).toBe("done");
    const messages = (await restarted.main.context(ctx)).messages;
    expect(messages.find((message) => message.role === "toolResult")).toMatchObject({
      content: [{ type: "text", text: "Error: Page exceeds the 5 MiB size limit" }],
    });
    const again = await reopen();
    expect((await (await again.harness.submission(submission.id, ctx))!.wait(ctx)).status).toBe(
      "done",
    );
    expect(requests).toBe(2);
  });

  it("abandons nested work when an unsafe caller is interrupted by restart", async () => {
    const { register, harness, main, faux, reopen } = await fixture(true);
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let effects = 0;
    register([
      {
        name: "effect",
        description: "waiting effect",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_, _api, ctx) => {
          effects++;
          started();
          await awaitWithContext(new Promise(() => {}), ctx);
          return {};
        },
      },
      {
        name: "delegate",
        description: "unsafe caller",
        parameters: Type.Object({}),
        execute: async (_, api, ctx) => {
          await api.executeTool("effect", {}, ctx);
          return {};
        },
      },
    ]);
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("codemode", { code: "return await tools.delegate({});" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const submitted = await main.submit({ type: "input", content: "start" }, BACKGROUND_CONTEXT);
    harness.resume();
    await running;
    const restarted = await reopen();
    const recovered = await restarted.harness.submission(submitted.id, BACKGROUND_CONTEXT);
    expect((await recovered!.wait(BACKGROUND_CONTEXT)).status).toBe("done");
    expect(effects).toBe(1);
    const view = await restarted.main.watch(BACKGROUND_CONTEXT);
    expect(JSON.stringify(view.value.entries)).toContain(
      "Tool delegate was interrupted and may have partially run",
    );
    view.stop();
  });

  const workerStopTimeout = 15_000;

  it(
    "stops a worker's native shell after an explicit subagent stop",
    async () => {
      const { directory, harness, main, registry, faux } = await fixture();
      const command = (
        process.platform === "win32"
          ? [
              "Set-Content worker-pid.tmp $PID",
              "Move-Item worker-pid.tmp worker-started",
              "$wait = [Diagnostics.Stopwatch]::StartNew()",
              `while (!(Test-Path worker-release)) { if ($wait.ElapsedMilliseconds -ge ${workerStopTimeout}) { exit 1 }; Start-Sleep -Milliseconds 25 }`,
              "Set-Content worker-marker survived",
            ]
          : [
              'echo "$$" > worker-pid.tmp',
              "mv worker-pid.tmp worker-started",
              `deadline=$((SECONDS + ${workerStopTimeout / 1000} + 1))`,
              "while [ ! -f worker-release ]; do (( SECONDS < deadline )) || exit 1; sleep 0.025; done",
              "echo survived > worker-marker",
            ]
      ).join("; ");
      const orchestration = createOrchestration({
        workspaces: [
          {
            id: "test",
            path: directory,
            label: "test",
            kind: "workspace",
            isPinned: false,
            isAssistant: false,
          },
        ],
      });
      registry.install(orchestration.extension);

      await orchestration.bind(harness, main);
      cleanups.push(async () => {
        orchestration.close();
      });
      let workerId = "";
      faux.setResponses(
        Array.from({ length: 20 }, () => (request) => {
          const last = request.messages.findLast((message) => message.role !== "system");
          if (last?.role === "user" && last.content === "launch worker")
            return fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "run", prompt: "worker shell" })],
              { stopReason: "toolUse" },
            );
          if (
            last?.role === "user" &&
            typeof last.content === "string" &&
            last.content.endsWith("Assigned task:\n\nworker shell")
          )
            return fauxAssistantMessage([fauxToolCall(shellName, { command })], {
              stopReason: "toolUse",
            });
          if (last?.role === "user" && last.content === "stop worker")
            return fauxAssistantMessage(
              [fauxToolCall("subagent", { action: "stop", sessionId: workerId })],
              { stopReason: "toolUse" },
            );
          return fauxAssistantMessage([fauxText("done")]);
        }),
      );
      await (
        await main.submit({ type: "input", content: "launch worker" }, BACKGROUND_CONTEXT)
      ).wait(BACKGROUND_CONTEXT);
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          await fs.access(path.join(directory, "worker-started"));
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await delay(10);
      }
      const shellPid = Number(await fs.readFile(path.join(directory, "worker-started"), "utf8"));
      workerId = Object.keys(
        (await harness.snapshot(OrchestrationDoc, BACKGROUND_CONTEXT))!.workers,
      )[0]!;
      await (
        await main.submit({ type: "input", content: "stop worker" }, BACKGROUND_CONTEXT)
      ).wait(BACKGROUND_CONTEXT);
      await fs.writeFile(path.join(directory, "worker-release"), "");
      await expect
        .poll(() => {
          try {
            process.kill(shellPid, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
            throw error;
          }
        })
        .toBe(true);
      await expect(fs.access(path.join(directory, "worker-marker"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
    workerStopTimeout,
  );

  it("gives two subagent calls distinct durable identities and exposes their details", async () => {
    const { directory, harness, main, registry, faux } = await fixture();
    const orchestration = createOrchestration({
      workspaces: [
        {
          id: "test",
          path: directory,
          label: "test",
          kind: "workspace",
          isPinned: false,
          isAssistant: false,
        },
      ],
    });
    registry.install(orchestration.extension);

    await orchestration.bind(harness, main);
    cleanups.push(async () => {
      orchestration.close();
    });
    const code =
      'return await Promise.all([tools.subagent({action:"run",prompt:"first worker"}), tools.subagent({action:"run",prompt:"second worker"})])';
    faux.setResponses(
      Array.from({ length: 15 }, () => (request) => {
        const last = request.messages.findLast((message) => message.role !== "system");
        return last?.role === "user" && last.content === "launch"
          ? fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" })
          : fauxAssistantMessage([fauxText("done")]);
      }),
    );
    await (
      await main.submit({ type: "input", content: "launch" }, BACKGROUND_CONTEXT)
    ).wait(BACKGROUND_CONTEXT);
    const state = await (
      await import("./orchestration-test-history")
    ).orchestrationHistory(harness);
    expect(Object.keys(state.workers)).toHaveLength(2);
    expect(Object.keys(state.calls)).toHaveLength(2);
    const view = await main.watch(BACKGROUND_CONTEXT);
    const result = view.value.entries.find(
      (entry) =>
        entry.kind === "pi.tool-result" &&
        entry.model?.[0]?.role === "toolResult" &&
        entry.model[0].toolName === "codemode",
    )!.model![0] as any;
    expect(result.isError).toBe(false);
    expect(result.details.calls.map((call: any) => call.subagent.prompt).sort()).toEqual([
      "first worker",
      "second worker",
    ]);
    view.stop();
  });

  it.skipIf(process.platform === "win32")(
    "replays a script's read->bash journal after SQLite reopen without repeating the shell effect",
    async () => {
      const { directory, harness, main, faux, reopen } = await fixture(true);
      await fs.writeFile(path.join(directory, "seed"), "original");
      const code =
        'const source=await tools.read({path:"seed"}); const bash=await tools.bash({command:"echo run >> count; sleep 1; echo finished"}); return source+":"+bash.output;';
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const submission = await main.submit(
        { type: "input", content: "run script" },
        BACKGROUND_CONTEXT,
      );
      harness.resume();
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          await fs.access(path.join(directory, "count"));
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await delay(10);
      }
      expect(await fs.readFile(path.join(directory, "count"), "utf8")).toBe("run\n");
      await fs.writeFile(path.join(directory, "seed"), "changed");
      const restarted = await reopen();
      const recovered = await restarted.harness.submission(submission.id, BACKGROUND_CONTEXT);
      expect((await recovered!.wait(BACKGROUND_CONTEXT)).status).toBe("done");
      expect(await fs.readFile(path.join(directory, "count"), "utf8")).toBe("run\n");
      const view = await restarted.main.watch(BACKGROUND_CONTEXT);
      const result = view.value.entries.findLast(
        (entry) =>
          entry.kind === "pi.tool-result" &&
          entry.model?.[0]?.role === "toolResult" &&
          entry.model[0].toolName === "codemode",
      )!.model![0] as any;
      expect(result.isError, JSON.stringify(result)).toBe(false);
      expect(result.content[0].text).toContain("original:finished");
      view.stop();
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "reconnects a running bash job after its service process is killed without executing it twice",
    async () => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batty-bash-test-"));
      cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
      const waiter = path.join(directory, "waiter.mjs");
      const module = pathToFileURL(path.join(process.cwd(), "src/server/durable-bash.ts")).href;
      await fs.writeFile(
        waiter,
        `import {persistentBashOperations} from ${JSON.stringify(module)}; await persistentBashOperations(${JSON.stringify(directory)},'job').exec('echo run >> count; sleep 1; echo finished',${JSON.stringify(directory)},{onData:()=>{}});`,
      );
      const child = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(createRequire(path.join(process.cwd(), "package.json")).resolve("tsx"))
            .href,
          waiter,
        ],
        { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (data) => {
        stderr += data.toString();
      });
      const exited = once(child, "exit");
      for (let attempts = 0; attempts < 100; attempts++) {
        try {
          if ((await fs.readFile(path.join(directory, "count"), "utf8")).includes("run")) break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await delay(20);
      }
      expect(stderr).toBe("");
      expect(await fs.readFile(path.join(directory, "count"), "utf8")).toBe("run\n");
      child.kill("SIGKILL");
      await exited;
      let output = "";
      const result = await persistentBashOperations(directory, "job").exec(
        "echo duplicated >> count",
        directory,
        {
          onData: (data) => {
            output += data.toString();
          },
        },
      );
      expect(result.exitCode, output).toBe(0);
      expect(output).toContain("finished");
      expect(await fs.readFile(path.join(directory, "count"), "utf8")).toBe("run\n");
    },
    15_000,
  );
});

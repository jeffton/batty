// @vitest-environment node
import { expect, it, vi } from "vite-plus/test";
import { Type } from "typebox";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import type { Page } from "patchright";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { hook, ToolTask, type ToolTaskInput } from "@earendil-works/pi-durable";
import { BrowserService } from "./browser-service";
import { browserSessionDirectory } from "./browser-persistence";
import { removeBrowserIsolation } from "./browser-isolation";
import { createToolsTestFixture } from "./tools-test-fixture";

const { fixture, cleanups } = createToolsTestFixture();

it("joins real nested browser recovery before a sandbox timeout returns, preventing delayed mutations", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-codemode-browser-cancel-"));
  const service = new BrowserService(undefined, 4, root);
  let evaluationStarted!: () => void;
  const entered = new Promise<void>((resolve) => (evaluationStarted = resolve));
  const website = http.createServer((request, response) => {
    if (request.url === "/started") evaluationStarted();
    response.end("<h1>Ready</h1>");
  });
  cleanups.push(async () => {
    await service.closeSession("worker");
    await service.dispose();
    website.closeAllConnections();
    await new Promise<void>((resolve) => website.close(() => resolve()));
    await removeBrowserIsolation(browserSessionDirectory(root, "worker"));
    await fs.rm(root, { recursive: true, force: true });
  });
  website.listen(0, "127.0.0.1");
  await once(website, "listening");
  const url = `http://127.0.0.1:${(website.address() as { port: number }).port}/`;
  await service.execute("worker", { action: "open", url });
  await service.execute("worker", { action: "open", url, newPage: true });
  const pages = (
    service as unknown as {
      sessions: Map<string, { pages: Map<string, Page> }>;
    }
  ).sessions.get("worker")!.pages;
  const survivor = pages.get("page-1")!;
  const target = pages.get("page-2")!;
  const { harness, register, run } = await fixture();
  let closedWhenAbortReturned = false;
  let closedWhenCodemodeReturned = false;
  // Check at the actual commit: a browser query could wait behind delayed cleanup.
  const observer = harness.observeCommits({
    advance({ changes }) {
      for (const change of changes) {
        if (change.type === "task" && change.value.kind === "pi.tool") {
          const task = change.value;
          const input = task.input as unknown as ToolTaskInput;
          if (
            input.kind === "nested" &&
            input.call.name === "browser" &&
            task.state.status === "terminal" &&
            task.state.outcome.status === "aborted"
          )
            closedWhenAbortReturned = target.isClosed() && !survivor.isClosed();
        }
        if (change.type === "entry" && change.value.kind === "pi.tool-result")
          closedWhenCodemodeReturned = target.isClosed() && !survivor.isClosed();
      }
    },
    end() {},
  });
  cleanups.push(async () => observer.detach());
  register([
    {
      name: "browser",
      description: "evaluate in the real browser",
      replay: "unsafe",
      parameters: Type.Object({ script: Type.String() }),
      execute: async (args, _api, ctx) => {
        const result = await service.execute(
          "worker",
          {
            action: "evaluate",
            pageId: "page-2",
            script: (args as { script: string }).script,
            timeoutMs: 10000,
          },
          ctx.abortSignal,
        );
        return { output: [{ type: "text", text: result.text }] };
      },
    },
  ]);
  const script =
    "() => new Promise(() => { setTimeout(() => localStorage.setItem('late', 'bad'), 3000); void fetch('/started'); })";
  const pending = run(
    `// @options: {"timeout_ms": 1000}\nawait tools.browser({script: ${JSON.stringify(script)}});`,
  );
  await entered;
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("Execution timed out after");
  expect(closedWhenAbortReturned).toBe(true);
  expect(closedWhenCodemodeReturned).toBe(true);
  const remaining = await service.execute("worker", { action: "pages" });
  expect(remaining.details.pages?.map((page) => page.id)).toEqual(["page-1"]);
  // Wait past the page's delayed write, not merely past receipt of abort.
  await new Promise((resolve) => setTimeout(resolve, 3100));
  expect(
    (
      await service.execute("worker", {
        action: "evaluate",
        pageId: "page-1",
        script: "() => localStorage.getItem('late')",
      })
    ).text,
  ).toContain("Evaluation result:\nnull");
}, 20000);

it("joins a delayed nested admission before publishing a sandbox timeout", async () => {
  const { registry, run, register } = await fixture();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let aborted = false;
  let dispatched = false;
  registry.install({
    name: "delay-admission",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, _api, ctx) => {
          if (call.name !== "slow") return;
          entered.resolve();
          await gate.promise;
          aborted = ctx.abortSignal!.aborted;
        },
      }),
    ],
  });
  register([
    {
      name: "slow",
      description: "gated",
      parameters: Type.Object({}),
      execute: async () => {
        dispatched = true;
        return {};
      },
    },
  ]);
  let settled = false;
  const pending = run('// @options: {"timeout_ms": 400}\nawait tools.slow({});').finally(() => {
    settled = true;
  });
  try {
    await entered.promise;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled).toBe(false);
  } finally {
    gate.resolve();
  }
  expect((await pending).isError).toBe(true);
  expect(aborted).toBe(true);
  expect(dispatched).toBe(false);
});

it.each(["interrupted", "restart_limit"])("blocks retries and store writes on %s", async (code) => {
  const { register, run, main } = await fixture(true);
  const diagnostic = { code, severity: "error" as const, message: "Outcome unknown" };
  let dispatches = 0;
  register([
    {
      name: "effect",
      description: "unknown effect",
      parameters: Type.Object({}),
      execute: async () => {
        dispatches++;
        return { isError: true, diagnostics: [diagnostic] };
      },
    },
  ]);
  const result = await run(`
    store("attempted", true);
    for (let i=0; i<2; i++) { try { await tools.effect({}); } catch {} }
    return "ignored";
  `);
  expect(dispatches).toBe(1);
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(diagnostic.message);
  const view = await main.watch(BACKGROUND_CONTEXT);
  try {
    expect(view.value.entries.find((entry) => entry.kind === "pi.tool-result")?.data).toMatchObject(
      { diagnostics: [diagnostic] },
    );
  } finally {
    view.stop();
  }
  expect((await run('return load("attempted") === undefined;')).content[0].text).toBe("true");
});

it("does not enter a target after cancellation during async discovery", async () => {
  const { tools, register, main, faux } = await fixture();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let dispatches = 0;
  vi.spyOn(tools.mcp, "connect").mockImplementation(async () => {
    entered.resolve();
    await gate.promise;
  });
  register([
    {
      name: "effect",
      description: "effect",
      parameters: Type.Object({}),
      execute: async () => {
        dispatches++;
        return {};
      },
    },
  ]);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code: "await tools.effect({})" })], {
      stopReason: "toolUse",
    }),
  ]);
  const pending = await main.submit({ type: "input", content: "start" }, BACKGROUND_CONTEXT);
  await entered.promise;
  try {
    await main.abort(BACKGROUND_CONTEXT);
  } finally {
    gate.resolve();
  }
  await pending.wait(BACKGROUND_CONTEXT);
  expect(dispatches).toBe(0);
});

it.each(["deadline", "abort"])(
  "propagates sandbox %s to a real durable nested tool",
  async (mode) => {
    let started!: () => void;
    const entered = new Promise<void>((resolve) => (started = resolve));
    let sawAbort = false;
    let lateDispatches = 0;
    let blockedDispatch = false;
    const { register, main, faux } = await fixture();
    register([
      {
        name: "slow",
        description: "wait for cancellation",
        replay: "safe",
        parameters: Type.Object({}),
        execute: async (_args, api, ctx) => {
          started();
          await new Promise<void>((resolve) => {
            const abort = () => {
              sawAbort = true;
              resolve();
            };
            if (ctx.abortSignal!.aborted) abort();
            else ctx.abortSignal!.addEventListener("abort", abort, { once: true });
          });
          try {
            await api.executeTool("effect", {}, BACKGROUND_CONTEXT);
          } catch {
            blockedDispatch = true;
          }
          ctx.abortSignal!.throwIfAborted();
          return {};
        },
      },
      {
        name: "effect",
        description: "must not run",
        replay: "safe",
        parameters: Type.Object({}),
        execute: async () => {
          lateDispatches++;
          return {};
        },
      },
    ]);
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: '// @options: {"timeout_ms": 500}\nawait tools.slow({}); await tools.effect({});',
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const submission = await main.submit({ type: "input", content: "run" }, BACKGROUND_CONTEXT);
    await entered;
    if (mode === "abort") await main.abort(BACKGROUND_CONTEXT);
    await submission.wait(BACKGROUND_CONTEXT);
    expect(sawAbort).toBe(true);
    expect(blockedDispatch).toBe(true);
    expect(lateDispatches).toBe(0);
  },
);

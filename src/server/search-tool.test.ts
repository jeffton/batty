import { channel } from "node:diagnostics_channel";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
  createGrepToolDefinition,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { withSearchTimeout } from "./search-tool";
import { createToolsTestFixture } from "./tools-test-fixture";

const { fixture } = createToolsTestFixture();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function installBinary(directory: string, command: string, source: string) {
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  const bin = path.join(directory, "bin");
  await fs.mkdir(bin, { recursive: true });
  const name = process.platform === "win32" ? `${command}.exe` : command;
  await fs.writeFile(path.join(bin, name), source, { mode: 0o755 });
}

async function expectReaped(directory: string, command: string) {
  const pid = Number(await fs.readFile(path.join(directory, command), "utf8"));
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    })
    .toBe(true);
}

it.skipIf(process.platform === "win32")(
  "kills hung fd and rg, discards partial matches and lets the agent continue",
  async () => {
    const { directory, faux, main } = await fixture();
    const match = {
      type: "match",
      data: { path: { text: "partial" }, line_number: 1, lines: { text: "partial" } },
    };
    for (const [command, line] of [
      ["fd", "partial"],
      ["rg", JSON.stringify(match)],
    ] as const) {
      await installBinary(
        directory,
        command,
        `#!/usr/bin/env node
        process.on("SIGTERM", () => {});
        console.log(${JSON.stringify(line)});
        require("node:fs").writeFileSync(${JSON.stringify(path.join(directory, command))}, String(process.pid));
        setTimeout(() => process.exit(1), 10000);
      `,
      );
    }
    await fs.writeFile(path.join(directory, "next.txt"), "still running");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("find", { pattern: "*", timeout: 0.5 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: `const pending = tools.grep({ pattern: "x", timeout: 0.5 });
          text(await tools.read({ path: "next.txt" }));
          try { await pending; } catch (error) { text(error.message); }`,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const ctx = BACKGROUND_CONTEXT;
    const result = await (await main.submit({ type: "input", content: "search" }, ctx)).wait(ctx);
    expect(result.status).toBe("done");
    const results = (await main.context(ctx)).messages.filter(
      (message) => message.role === "toolResult",
    );
    expect(results.map((message) => message.isError)).toEqual([true, false]);
    const [find, grep] = results.map((message) => JSON.stringify(message.content));
    expect(find).toContain("find timed out after 0.5s");
    expect(grep).toContain("still running");
    expect(grep).toContain("grep timed out after 0.5s");
    expect(find).not.toContain("partial");
    expect(grep).not.toContain("partial");
    for (const command of ["fd", "rg"]) await expectReaped(directory, command);
  },
);

it.skipIf(process.platform === "win32")(
  "stops first-use extraction without blocking the server or leaving an archive",
  async () => {
    const { directory } = await fixture();
    const bin = path.join(directory, "bin");
    await installBinary(
      directory,
      "tar",
      `#!${process.execPath}
      const gzip = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: "inherit" });
      const fs = require("node:fs");
      fs.writeFileSync(${JSON.stringify(path.join(directory, "tar"))}, String(process.pid));
      fs.writeFileSync(${JSON.stringify(path.join(directory, "gzip"))}, String(gzip.pid));
    `,
    );
    vi.stubEnv("PATH", bin);
    vi.stubEnv("PI_OFFLINE", "0");
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/latest")
        ? Response.redirect("https://github.com/BurntSushi/ripgrep/releases/tag/15.0.0")
        : new Response("test archive"),
    );
    const grep = withSearchTimeout(createGrepToolDefinition(directory));
    const pending = grep.execute("search", { pattern: "x", timeout: 0.5 }, undefined, undefined, {
      cwd: directory,
    } as ExtensionToolContext);
    await expect(pending).rejects.toThrow("grep timed out after 0.5s");
    await expectReaped(directory, "tar");
    await expectReaped(directory, "gzip");
    await expect.poll(() => fs.readdir(bin)).toEqual(["tar"]);
  },
);

it.each(["deadline", "caller"])(
  "does not launch rg after %s cancellation during stat",
  async (source) => {
    const { directory } = await fixture();
    await installBinary(directory, "rg", "");
    const started = Promise.withResolvers<void>();
    const stat = Promise.withResolvers<boolean>();
    const tool = withSearchTimeout(
      createGrepToolDefinition(directory, {
        operations: {
          isDirectory() {
            started.resolve();
            return stat.promise;
          },
        },
      }),
    );
    const caller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = tool.execute("search", { pattern: "x" }, caller.signal, undefined, {
      cwd: directory,
    } as ExtensionToolContext);
    await started.promise;
    const expected = source === "caller" ? "Operation aborted" : "grep timed out after 30s";
    const check = expect(pending).rejects.toThrow(expected);
    vi.advanceTimersByTime(29_999);
    if (source === "caller") caller.abort();
    vi.advanceTimersByTime(1);
    caller.abort();
    await check;
    const children = channel("child_process");
    const spawned = vi.fn();
    children.subscribe(spawned);
    try {
      stat.resolve(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(spawned).not.toHaveBeenCalled();
    } finally {
      children.unsubscribe(spawned);
    }
  },
);

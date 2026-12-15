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
  const pids = (await fs.readFile(path.join(directory, command), "utf8"))
    .trim()
    .split("\n")
    .map(Number);
  for (const pid of pids) {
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
}

it.skipIf(process.platform === "win32")(
  "returns matches, not a torn record, from timed-out fd and rg and lets the agent continue",
  async () => {
    const { directory, faux, main } = await fixture();
    const paths = ["first.txt", "blå.txt"];
    const grepLines = ["first.txt:3: first hit", "blå.txt:4: blå hit"];
    const matches = paths.map((name, i) =>
      JSON.stringify({
        type: "match",
        data: {
          path: { text: name },
          line_number: i + 3,
          lines: { text: i === 0 ? "first hit\n" : "blå hit\n" },
        },
      }),
    );
    for (const [command, lines] of [
      ["fd", paths],
      ["rg", matches],
    ] as const) {
      await installBinary(
        directory,
        command,
        `#!/usr/bin/env node
        const fs = require("node:fs");
        process.on("SIGTERM", () => {});
        fs.appendFileSync(${JSON.stringify(path.join(directory, command))}, String(process.pid) + "\\n");
        fs.writeSync(1, Buffer.from(${JSON.stringify(lines.join("\n") + "\n")}));
        fs.writeSync(1, Buffer.concat([Buffer.from("torn record "), Buffer.from([0xc3])]));
        setTimeout(() => process.exit(1), 3000);
      `,
      );
    }
    await fs.writeFile(path.join(directory, "next.txt"), "still running");
    const args = { pattern: "hit", timeout: 0.25 };
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("find", args), fauxToolCall("grep", args)], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: `const args = ${JSON.stringify(args)};
              const pending = Promise.allSettled([tools.find(args), tools.grep(args)]);
              text(await tools.read({ path: "next.txt" }));
              for (const result of await pending) text(result.reason.message);`,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("codemode", { code: `return await tools.grep(${JSON.stringify(args)});` })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    const ctx = BACKGROUND_CONTEXT;
    expect(
      (await (await main.submit({ type: "input", content: "search" }, ctx)).wait(ctx)).status,
    ).toBe("done");
    const results = (await main.context(ctx)).messages.filter(
      (message) => message.role === "toolResult",
    );
    expect(results.map((message) => message.isError)).toEqual([true, true, false, true]);
    const [find, grep, codemode, uncaught] = results.map((message) =>
      message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
    );
    const findOutput = ["[find timed out after 0.25s; results are incomplete.]", ...paths];
    const grepOutput = ["[grep timed out after 0.25s; results are incomplete.]", ...grepLines];
    for (const line of [...findOutput, ...grepOutput, "still running"])
      expect(codemode).toContain(line);
    for (const line of findOutput) expect(find).toContain(line);
    for (const line of grepOutput) {
      expect(grep).toContain(line);
      expect(uncaught).toContain(line);
    }
    for (const output of [find, grep, codemode, uncaught]) {
      expect(output).not.toContain("torn record");
      expect(output).not.toContain("�");
    }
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
    const grep = withSearchTimeout(directory, createGrepToolDefinition);
    const pending = grep.execute("search", { pattern: "x", timeout: 0.5 }, undefined, undefined, {
      cwd: directory,
    } as ExtensionToolContext);
    await expect(pending).resolves.toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("grep timed out after 0.5s") }],
    });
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
    const tool = withSearchTimeout(directory, (cwd, options) =>
      createGrepToolDefinition(cwd, {
        ...options,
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
    const check =
      source === "caller"
        ? expect(pending).rejects.toThrow("Operation aborted")
        : expect(pending).resolves.toMatchObject({
            isError: true,
            content: [{ type: "text", text: expect.stringContaining("grep timed out after 30s") }],
          });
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

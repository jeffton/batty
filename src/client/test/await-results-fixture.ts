import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { storageRoot } from "../../server/test-storage";
import { join } from "node:path";
import { expect, vi } from "vite-plus/test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { JsonValue } from "@earendil-works/chord/json";
import { loadConfig } from "../../server/config";
import { until } from "../../server/orchestration-test-fixture";
import { Runtime, context } from "../../server/runtime";

export async function awaitResultsFixture(
  verify: (
    messages: Awaited<ReturnType<Runtime["messages"]>>["messages"],
    ids: string[],
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(storageRoot, "batty-await-browser-"));
  const workspaces = join(root, "workspaces");
  const work = join(workspaces, "worker");
  const repo = join(root, "project");
  const gate = Promise.withResolvers<void>();
  let runtime: Runtime | undefined;
  vi.stubEnv("PI_OFFLINE", "1");
  try {
    await Promise.all([
      mkdir(join(work, ".batty", "skills"), { recursive: true }),
      mkdir(join(root, ".batty", "skills"), { recursive: true }),
      mkdir(repo),
    ]);
    await writeFile(
      join(root, ".batty", "options.json"),
      JSON.stringify({ workspacesRoots: [workspaces], webPushSubject: "mailto:test@example.test" }),
    );
    for (const name of ["Alpha", "Beta"]) {
      await writeFile(join(repo, `${name.toLowerCase()}.txt`), `old ${name}\n`);
      await writeFile(join(work, `${name}.svg`), `<svg xmlns="http://www.w3.org/2000/svg"/>`);
    }
    const git = (...args: string[]) =>
      execFileSync("git", [
        "-C",
        repo,
        "-c",
        "user.name=Batty Test",
        "-c",
        "user.email=batty@example.test",
        ...args,
      ]);
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "Original");
    const config = {
      ...(await loadConfig(root)),
      selfPath: work,
      defaultProvider: "faux",
      defaultModel: "await-browser",
      memoryModel: "faux/await-browser",
    };
    const faux = fauxProvider({ models: [{ id: "await-browser" }], tokensPerSecond: 100_000 });
    const call = (name: string, args: Record<string, JsonValue>) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    const ids: string[] = [];
    let ready = 0;
    faux.setResponses(
      Array.from({ length: 40 }, () => async (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("Launch both workers"))
          return call("subagent", { action: "run", prompt: "Alpha task" });
        for (const name of ["Alpha", "Beta"]) {
          if (last.role === "user" && text.includes(`${name} task`)) {
            const path = join(repo, `${name.toLowerCase()}.txt`);
            return call("codemode", {
              code: `text(await tools.edit(${JSON.stringify({ path, edits: [{ oldText: `old ${name}`, newText: `new ${name}` }] })})); text(await tools.import_files(${JSON.stringify({ paths: [join(work, `${name}.svg`)] })}));`,
            });
          }
        }
        if (last.role === "toolResult" && last.toolName === "codemode") {
          expect(last.isError).toBeFalsy();
          const ref = text.match(/file:[a-f0-9-]+/)?.[0];
          expect(ref).toBeTruthy();
          const name = JSON.stringify(request.messages).includes("Alpha task") ? "Alpha" : "Beta";
          ready++;
          await gate.promise;
          return fauxAssistantMessage([
            fauxText(
              `${name} finished\n\n<batty-attachments>${JSON.stringify({ artifactRefs: [ref] })}</batty-attachments>`,
            ),
          ]);
        }
        if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
          ids.push(/Session ID: (\d+)/.exec(text)![1]!);
          return ids.length === 1
            ? call("subagent", { action: "run", prompt: "Beta task" })
            : call("subagent", { action: "await", sessionIds: ids });
        }
        return fauxAssistantMessage([fauxText("Both finished")]);
      }),
    );
    runtime = await Runtime.open(config, {
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
    const open = runtime;
    await (
      await open.main.submit({ type: "input", content: "Launch both workers" }, context)
    ).wait(context);
    await until(
      async () =>
        ready === 2 &&
        JSON.stringify((await open.messages("main")).messages).includes("Awaiting all subagents"),
    );
    gate.resolve();
    await until(
      async () =>
        (await open.messages("main")).messages.filter(
          (message) => message.role === "custom" && message.transferKind === "result",
        ).length === 2,
    );
    const messages = (await open.messages("main")).messages;
    await verify(messages, ids);
  } finally {
    gate.resolve();
    await runtime?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

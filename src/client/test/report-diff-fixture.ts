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
import { fileArtifactRef } from "@/shared/artifacts";
import { loadConfig } from "../../server/config";
import { until } from "../../server/orchestration-test-fixture";
import { Runtime, context } from "../../server/runtime";
import { storeSentFiles } from "../../server/send-files";

export async function workerReportDiffFixture(
  nested: boolean,
  verify: (messages: Awaited<ReturnType<Runtime["messages"]>>["messages"]) => Promise<void>,
) {
  const root = await mkdtemp(join(storageRoot, "batty-report-diff-"));
  const workspaces = join(root, "workspaces");
  const work = join(workspaces, "worker");
  const repo = join(root, "separate-project");
  const source = join(repo, "config.txt");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", repo, "-c", "user.name=Batty Test", "-c", "user.email=batty@example.test", ...args],
      { encoding: "utf8" },
    ).trim();
  const continueWorking = Promise.withResolvers<void>();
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
    await writeFile(source, "original worker rule\n".repeat(12));
    await writeFile(join(work, "watch.prg"), "fixture binary");
    git("init", "--quiet");
    git("add", "config.txt");
    git("commit", "--quiet", "-m", "Original");
    const config = {
      ...(await loadConfig(root)),
      selfPath: work,
      defaultProvider: "faux",
      defaultModel: "report-diff",
      memoryModel: "faux/report-diff",
    };
    const [file] = await storeSentFiles({
      rootDir: config.sentFilesDir,
      baseUrl: config.baseUrl,
      workspaceId: "worker",
      sessionId: "fixture",
      toolCallId: "fixture",
      paths: ["watch.prg"],
      cwd: work,
    });
    const faux = fauxProvider({
      models: [{ id: "report-diff" }],
      tokensPerSecond: 100_000,
    });
    const call = (name: string, args: Record<string, JsonValue>) =>
      fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    const edit = (original: string, edited: string) =>
      call("codemode", {
        code: `text(await tools.edit(${JSON.stringify({
          path: source,
          edits: [{ oldText: (original + "\n").repeat(12), newText: (edited + "\n").repeat(12) }],
        })}));`,
      });
    const report = (prompt: string, artifactRefs?: string[]) =>
      call("subagent", { action: "report", prompt, ...(artifactRefs ? { artifactRefs } : {}) });

    faux.setResponses(
      Array.from({ length: 28 }, () => async (request) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const text = JSON.stringify(last.content);
        if (last.role === "user" && text.includes("Launch code worker"))
          return call("subagent", {
            action: "run",
            prompt: nested ? "Coordinate code project" : "Edit separate project",
          });
        if (last.role === "user" && text.includes("Coordinate code project"))
          return call("subagent", { action: "run", prompt: "Edit separate project" });
        if (
          nested &&
          last.role === "toolResult" &&
          last.toolName === "subagent" &&
          text.includes("Started. Session ID:") &&
          request.messages.some(
            (message) =>
              message.role === "user" &&
              JSON.stringify(message.content).includes("Coordinate code project"),
          )
        )
          return call("subagent", {
            action: "await",
            sessionId: /Session ID: (\d+)/.exec(text)![1]!,
          });
        if (last.role === "user" && text.includes("Edit separate project"))
          return report("Planning only");
        if (
          last.role === "toolResult" &&
          last.toolName === "subagent" &&
          text.includes("Reported to parent")
        ) {
          const previous = request.messages.findLast((message) => message.role === "assistant");
          const tool = previous?.content.find((part) => part.type === "toolCall");
          if (tool?.arguments.prompt === "Planning only")
            return edit("original worker rule", "committed worker rule");
          await continueWorking.promise;
          return edit("committed worker rule", "later worker rule");
        }
        if (last.role === "toolResult" && last.toolName === "codemode") {
          expect(last.isError).toBeFalsy();
          if (git("diff", "--", "config.txt").includes("+committed worker rule")) {
            git("add", "config.txt");
            git("commit", "--quiet", "-m", "Reported commit");
            expect(git("status", "--porcelain")).toBe("");
            return report("Committed changes", [fileArtifactRef(file!.id)]);
          }
          return fauxAssistantMessage([fauxText("Further edits done")]);
        }
        return fauxAssistantMessage([fauxText("Acknowledged")]);
      }),
    );
    runtime = await Runtime.open(config, {
      beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
    });
    const open = runtime;
    await (
      await open.main.submit({ type: "input", content: "Launch code worker" }, context)
    ).wait(context);
    let parentId = "main";
    if (nested) {
      await until(async () => {
        const child = (await open.orchestration.listRunning()).find(
          ({ prompt }) => prompt === "Edit separate project",
        );
        if (!child) return false;
        parentId = String(child.parentId);
        return true;
      });
    }
    const reports = async (sessionId = parentId) =>
      (await open.messages(sessionId)).messages.filter(
        (message) => message.role === "custom" && message.transferKind === "report",
      );
    await until(async () => (await reports()).length === 2);
    if (nested) expect(await reports("main")).toHaveLength(0);
    const duringWork = await reports();
    expect(duringWork).toHaveLength(2);
    expect(duringWork[1]).toMatchObject({
      data: {
        runtimePresentation: {
          sentFiles: [{ name: "watch.prg" }],
          fileChanges: [{ path: source, patch: expect.stringContaining("+committed worker rule") }],
        },
      },
    });
    continueWorking.resolve();
    await until(async () => (await open.orchestration.listRunning()).length === 0);
    expect(git("diff", "--", "config.txt")).toContain("+later worker rule");
    const finished = await reports();
    expect(finished).toEqual(duringWork);
    await verify(finished);
  } finally {
    continueWorking.resolve();
    await runtime?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

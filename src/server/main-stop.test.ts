import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { stateDirPath } from "./options";
import { eventually, openInstance, storageRoot } from "./remote-workers.integration-fixtures";
import { context } from "./runtime";
import { createSessionOperations } from "./session-api";
import { TranscriptImages } from "./transcript-images";

async function runningShell(jobs: string, conversation: number) {
  let receipt = "";
  await eventually(async () => {
    for (const job of await fs.readdir(jobs)) {
      const file = path.join(jobs, job, "receipt.json");
      const data = await fs.readFile(file, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!data) continue;
      const { identity, status } = JSON.parse(data);
      if (identity.startsWith(`${conversation}-`) && status === "running") {
        receipt = file;
        return true;
      }
    }
    return false;
  }, "running shell");
  return receipt;
}

test.skipIf(process.platform === "win32").each([
  { tool: "bash", blocked: false },
  { tool: "codemode", blocked: false },
  { tool: "bash", blocked: true },
])(
  "main.stop targets only the active $tool shell (blocked: $blocked)",
  async ({ tool, blocked }) => {
    vi.stubEnv("PI_OFFLINE", "1");
    const directory = await fs.mkdtemp(path.join(storageRoot, "batty-stop-"));
    const instance = await openInstance(directory, "stop");
    const { runtime, faux, config } = instance;
    const jobs = path.join(stateDirPath(config.battyDir), "jobs");
    const archive = path.join(jobs, "unrelated");
    try {
      await fs.mkdir(archive, { recursive: true });
      await fs.writeFile(path.join(archive, "intent.json"), "{");
      const command = "sleep 10";
      const shell = () => {
        const call =
          tool === "bash"
            ? fauxToolCall("bash", { command })
            : fauxToolCall("codemode", {
                code: `await tools.bash(${JSON.stringify({ command })});`,
              });
        return fauxAssistantMessage([call], { stopReason: "toolUse" });
      };
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("subagent", { action: "run", prompt: "work" })], {
          stopReason: "toolUse",
        }),
        shell(),
        shell(),
      ]);
      await runtime.main.submit({ type: "input", content: "start" }, context);
      const receipt = await runningShell(jobs, runtime.main.id);
      const [worker] = await runtime.orchestration.listRunning(runtime.main.id);
      const child = await runningShell(jobs, Number(worker!.sessionId));
      const closeBrowser = vi.spyOn(runtime.tools.browserService, "closeSession");
      const operations = createSessionOperations(runtime, {
        transcriptImages: new TranscriptImages(path.join(directory, "previews")),
      });
      const stop = () => operations.get("main.stop")!({}, { signal: new AbortController().signal });
      if (blocked) {
        const obstruction = path.join(jobs, ".cancellations");
        await fs.writeFile(obstruction, "blocked");
        await expect(stop()).rejects.toThrow("Failed to stop a main shell");
        await fs.unlink(obstruction);
      }
      await stop();
      expect(JSON.parse(await fs.readFile(receipt, "utf8"))).toMatchObject({
        status: "done",
        exitCode: 130,
      });
      expect(JSON.parse(await fs.readFile(child, "utf8"))).toMatchObject({ status: "running" });
      expect(closeBrowser).not.toHaveBeenCalled();
      await runtime.orchestration.stopWorker(worker!.sessionId);
    } finally {
      await instance.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

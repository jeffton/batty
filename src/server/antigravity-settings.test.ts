// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { loadConfig } from "./config";
import { writeStoredOptions } from "./options";
import { createOwnerRpcHandler, type OwnerRpcServices } from "./owner-rpc";
import { OrchestrationDoc } from "./orchestration";
import { Runtime, context } from "./runtime";

vi.mock(import("./network-recovery"), async (original) => ({
  ...(await original()),
  networkAvailable: async () => true,
}));

test.skipIf(process.platform === "win32")(
  "Antigravity can be disabled persistently without invoking the CLI from any Batty role",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "batty-agy-settings-"));
    const workspace = join(directory, "work");
    const bin = join(directory, "bin");
    const log = join(directory, "agy-calls");
    const model = "antigravity/test-model";
    let runtime: Runtime | undefined;
    vi.stubEnv("PI_OFFLINE", "1");
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    try {
      await mkdir(workspace);
      await mkdir(bin);
      await writeFile(log, "");
      await writeFile(
        join(bin, "agy"),
        `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");
if (process.argv[2] === "models") process.stdout.write("test-model\\tTest AGY\\n");
else process.exitCode = 1;
`,
        { mode: 0o700 },
      );
      await writeStoredOptions(directory, {
        workspacesRoots: [directory],
        assistantWorkspaceId: "work",
        webPushSubject: "mailto:test@example.com",
        defaultProvider: "antigravity",
        defaultModel: "test-model",
        memoryModel: "faux/native",
      });
      const config = { ...(await loadConfig(directory)), selfPath: workspace };
      const faux = fauxProvider({ models: [{ id: "native" }] });
      faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("Native Pi")));
      runtime = await Runtime.open(config, {
        beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
      });
      const active = runtime;
      const { main, orchestration } = active;
      const owner = createOwnerRpcHandler(active, {
        settingsStatus: () => ({ antigravityEnabled: config.antigravityEnabled !== false }),
      } as OwnerRpcServices);
      const rpc = { signal: AbortSignal.timeout(15_000) };
      const call = (operation: string, input = {}) =>
        owner(operation, input, rpc).then((r) => r.value);

      expect(await readFile(log, "utf8")).toBe("");
      expect(await call("models.list")).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ id: model })]),
      });
      expect(await call("settings.antigravity", { enabled: false })).toEqual({
        antigravityEnabled: false,
      });
      expect((await loadConfig(directory)).antigravityEnabled).toBe(false);
      for (const refresh of [true, false]) {
        expect((await active.listModels(refresh)).models.map(({ id }) => id)).not.toContain(model);
      }
      expect((await active.providerUsage.antigravity.get()).snapshot).toEqual({
        status: "disabled",
      });
      await expect(
        call("main.submit", { kind: "prompt", text: "blocked", files: [] }),
      ).rejects.toThrow("Antigravity is disabled");
      await expect(
        call("settings.default-model", { modelId: model, thinkingLevel: "off" }),
      ).rejects.toThrow("Antigravity is disabled");

      // Previously admitted inputs, workers and scheduled jobs use the same provider gate.
      expect(
        await (
          await main.submit({ type: "input", content: "already admitted" }, context)
        ).wait(context),
      ).toMatchObject({
        status: "unanswered",
        detail: expect.stringContaining("Antigravity is disabled"),
      });
      await main.configure({ model: { provider: "faux", modelId: "native" } }, context);
      const worker = await orchestration.nodeCommand("fixture", "worker", {
        action: "run",
        prompt: "worker",
        model,
      });
      const workerReply = (worker!.output as { text: string }[]).map(({ text }) => text).join("\n");
      expect(workerReply).toMatch(/Session ID: \d+/);
      const workerId = workerReply.match(/Session ID: (\d+)/)![1]!;
      await vi.waitFor(async () =>
        expect((await active.state(workerId, undefined, false)).runFailure).toContain(
          "Antigravity is disabled",
        ),
      );

      const job = await orchestration.addJob({
        title: "Antigravity cron",
        prompt: "cron",
        model,
        schedule: { kind: "at", in: "1h" },
      });
      await main.commit(async (tx) => {
        (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
      }, context);
      await orchestration.tick();
      await vi.waitFor(async () =>
        expect((await orchestration.listRunLogs(job.id))[0]).toMatchObject({
          status: "failed",
          output: expect.stringContaining("Antigravity is disabled"),
        }),
      );
      expect(await readFile(log, "utf8")).toBe("models\n");

      await call("settings.antigravity", { enabled: true });
      expect((await loadConfig(directory)).antigravityEnabled).toBe(true);
      expect(await call("models.list")).toMatchObject({
        models: expect.arrayContaining([expect.objectContaining({ id: model })]),
      });
      expect(await readFile(log, "utf8")).toBe("models\nmodels\n");

      await Promise.all([
        call("settings.antigravity", { enabled: false }),
        call("settings.default-model", { modelId: "faux/native", thinkingLevel: "off" }),
      ]);
      expect(await loadConfig(directory)).toMatchObject({
        antigravityEnabled: false,
        defaultProvider: "faux",
        defaultModel: "native",
      });
    } finally {
      await runtime?.close();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);

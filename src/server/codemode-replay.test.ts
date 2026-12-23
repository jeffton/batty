import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "vite-plus/test";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC";

function launch(directory: string, phase: "start" | "commit" | "resume") {
  const script = fileURLToPath(new URL("./codemode-replay-child.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", script, directory, phase], {
    env: { ...process.env, BATTY_EPHEMERAL_BROWSER: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (result.stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (result.stderr += chunk.toString()));
  const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  return { child, closed, result };
}

async function waitForFile(file: string, process?: ReturnType<typeof launch>) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fs.access(file);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (process?.child.exitCode != null || process?.child.signalCode != null)
      throw new Error(`Fixture exited before ${path.basename(file)}: ${process.result.stderr}`);
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${path.basename(file)}: ${process?.result.stderr ?? ""}`);
}

async function kill(fixture: ReturnType<typeof launch>) {
  expect(fixture.child.kill("SIGKILL")).toBe(true);
  expect(await fixture.closed, fixture.result.stderr).toEqual([null, "SIGKILL"]);
}

function sqliteState(database: string) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const runDocuments = db
      .prepare(
        "SELECT kind FROM documents WHERE retired_at IS NULL AND kind IN ('pi.codemode.run', 'pi.codemode.journal') ORDER BY kind",
      )
      .all()
      .map(({ kind }) => kind);
    const results = db
      .prepare(
        "SELECT COUNT(*) AS n FROM entries WHERE json_extract(record, '$.kind') = 'pi.tool-result'",
      )
      .get()!.n;
    return { runDocuments, results };
  } finally {
    db.close();
  }
}

test.skipIf(process.platform === "win32")(
  "replays out-of-order Code Mode calls across SIGKILLs before and after the store/outcome commit",
  async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batty-codemode-replay-"));
    const file = (name: string) => path.join(directory, name);
    const release = () => fs.writeFile(file("release"), "");
    const children: ReturnType<typeof launch>[] = [];
    let shellRunning = false;
    try {
      await fs.writeFile(file("input.png"), Buffer.from(png, "base64"));
      const started = launch(directory, "start");
      children.push(started);
      await waitForFile(file("effects"), started);
      shellRunning = true;
      await waitForFile(file("ready"), started);
      await waitForFile(file("submission"), started);
      const checkpoint = await fs.readFile(file("checkpoint.json"), "utf8");
      const before = JSON.parse(checkpoint);
      expect(before).toMatchObject({ order: ["image"], count: 40 });
      const inFlight = sqliteState(file("runtime.sqlite"));
      await kill(started);

      await fs.writeFile(file("input.png"), "Do not reread this changed input");
      await release();
      await waitForFile(file("shell-finished"));
      shellRunning = false;

      const committed = launch(directory, "commit");
      children.push(committed);
      await waitForFile(file("outcome-committed"), committed);
      await kill(committed);
      expect(sqliteState(file("runtime.sqlite"))).toEqual(inFlight);

      const resumed = launch(directory, "resume");
      children.push(resumed);
      expect(await resumed.closed, resumed.result.stderr).toEqual([0, null]);
      const { recovered, checkStore, result, store } = JSON.parse(resumed.result.stdout);
      expect(await fs.readFile(file("effects"), "utf8")).toBe("ran\n");
      expect(await fs.readFile(file("checkpoint.json"), "utf8")).toBe(checkpoint);
      expect(inFlight).toEqual({
        runDocuments: ["pi.codemode.journal", "pi.codemode.run"],
        results: 1,
      });
      expect(recovered).toBe("done");
      expect(result.isError, JSON.stringify(result)).toBe(false);
      const payload = result.content.find((block: { type: string }) => block.type === "text");
      expect(JSON.parse(payload.text)).toEqual({
        before,
        order: ["image", "slow"],
        count: 41,
        imageNote: "Read image file input.png [image/png]",
      });
      expect(result.content.filter((block: { type: string }) => block.type === "image")).toEqual([
        { type: "image", mimeType: "image/png", data: png },
      ]);
      expect(
        result.details.calls.map(({ name, status }: { name: string; status: string }) => [
          name,
          status,
        ]),
      ).toEqual([
        ["bash", "ok"],
        ["read", "ok"],
        ["write", "ok"],
        ["bash", "ok"],
      ]);
      expect(result.details.battyFileChanges).toMatchObject([
        { path: file("checkpoint.json"), before: null, after: checkpoint },
      ]);
      expect(checkStore).toBe("done");
      expect(store.content[0].text).toBe("41");
      expect(sqliteState(file("runtime.sqlite"))).toEqual({ runDocuments: [], results: 3 });
    } finally {
      for (const { child, closed } of children) {
        child.kill("SIGKILL");
        await closed;
      }
      if (shellRunning) {
        await release();
        await waitForFile(file("shell-finished"));
      }
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

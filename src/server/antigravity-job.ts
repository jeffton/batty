import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskId } from "@earendil-works/pi-durable";
import { antigravityEnvironment } from "./antigravity-transport";
import { ANTIGRAVITY_DISABLED } from "./external-models";
import {
  KEEPER_EVENTS,
  KEEPER_RECEIPT,
  KEEPER_RELEASE,
  KEEPER_STOP,
  type KeeperEvent,
  type KeeperReceipt,
  type KeeperRequest,
} from "./antigravity-keeper-protocol";

export const SPOOL_INTERVAL_MS = 100;
export const keeperDirectory = (root: string, runId: string) =>
  join(root, createHash("sha256").update(runId).digest("hex"));

export async function readReceipt<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function writeReceipt(file: string, value: unknown) {
  await writeFile(file + ".tmp", JSON.stringify(value), { mode: 0o600 });
  await rename(file + ".tmp", file);
}

type ProcessIdentity = { pid: number; birth?: string };
type JobOwner = ProcessIdentity & { contextKey: string; taskId: TaskId };

function linuxBirth(pid: number) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? undefined : fields[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function processIdentity(pid: number): ProcessIdentity {
  return { pid, birth: process.platform === "linux" ? linuxBirth(pid) : undefined };
}

export function keeperAlive(owner: ProcessIdentity) {
  if (process.platform === "linux") return !!owner.birth && linuxBirth(owner.pid) === owner.birth;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

export const jobOwner = (directory: string) => readReceipt<JobOwner>(join(directory, "owner.json"));
export const terminalReceipt = (directory: string) =>
  readReceipt<KeeperReceipt>(join(directory, KEEPER_RECEIPT));

export async function startKeeper(
  directory: string,
  request: KeeperRequest,
  contextKey: string,
  taskId: TaskId,
  enabled: () => boolean,
) {
  await mkdir(directory, { mode: 0o700 });
  if (!enabled()) throw new Error(ANTIGRAVITY_DISABLED);
  const dev = import.meta.url.endsWith(".ts");
  const entry = new URL(`./antigravity-keeper.${dev ? "ts" : "mjs"}`, import.meta.url);
  const child = spawn(
    process.execPath,
    [...(dev ? ["--import", import.meta.resolve("tsx")] : []), fileURLToPath(entry), directory],
    { detached: true, stdio: ["pipe", "ignore", "ignore"], env: antigravityEnvironment() },
  );
  const input = child.stdin;
  const sending = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    input.once("error", reject);
    child.once("spawn", () => {
      void (async () => {
        await writeReceipt(join(directory, "owner.json"), {
          ...processIdentity(child.pid!),
          contextKey,
          taskId,
        } satisfies JobOwner);
        input.end(JSON.stringify(request), () => resolve());
      })().catch(reject);
    });
  });
  try {
    await sending;
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  } finally {
    input.destroy();
    child.unref();
  }
}

async function signalKeeper(directory: string, marker: string) {
  try {
    await writeFile(join(directory, marker), "", { mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

export const stopKeeper = (directory: string) => signalKeeper(directory, KEEPER_STOP);

export async function releaseKeeper(directory: string) {
  if (!(await signalKeeper(directory, KEEPER_RELEASE))) return;
  const owner = await jobOwner(directory);
  if (!owner || !keeperAlive(owner) || (await terminalReceipt(directory))) {
    await rm(directory, { recursive: true, force: true });
    return;
  }
  await stopKeeper(directory);
}

export async function releaseFinishedKeepers(
  root: string,
  isFinished: (id: TaskId) => Promise<boolean>,
) {
  if (!existsSync(root)) return;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    const owner = await jobOwner(directory);
    if (!owner || (await isFinished(owner.taskId))) await releaseKeeper(directory);
  }
}

type KeeperTextSpan = Extract<KeeperEvent, { type: "text" }> & { fromSeq: number };

export function readKeeperEvents(directory: string) {
  let position = 0;
  return async function* (cursor: number): AsyncGenerator<KeeperEvent | KeeperTextSpan> {
    let file;
    try {
      file = await open(join(directory, KEEPER_EVENTS));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const end = (await file.stat()).size;
      if (end === position) return;
      const stream = file.createReadStream({
        start: position,
        end: end - 1,
        autoClose: false,
        encoding: "utf8",
      });
      let pending = "";
      let span: KeeperTextSpan | undefined;
      for await (const chunk of stream) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          position += Buffer.byteLength(line) + 1;
          const event = JSON.parse(line) as KeeperEvent;
          if (event.seq <= cursor && event.type !== "tool") continue;
          if (event.type === "text" && span?.kind === event.kind && span.seq + 1 === event.seq) {
            span.seq = event.seq;
            span.delta += event.delta;
          } else {
            if (span) yield span;
            if (event.type === "text") span = { ...event, fromSeq: event.seq };
            else {
              span = undefined;
              yield event;
            }
          }
        }
      }
      if (span) yield span;
    } finally {
      await file.close();
    }
  };
}

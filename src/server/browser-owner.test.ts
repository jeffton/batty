// @vitest-environment node
import { expect, test } from "vite-plus/test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import { once } from "node:events";

async function running(pid: number): Promise<boolean> {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function fixture(
  startup: AbortSignal,
  mode: "test" | "persistent" | "ephemeral" = "test",
  rootPath = false,
  application = "sleep 600 & echo $$:$!; wait",
) {
  startup.throwIfAborted();
  const module = new URL("./browser-privilege.ts", import.meta.url).href;
  const persistent = mode === "persistent";
  const script = persistent
    ? 'sleep 600 & sleeper=$!; echo "$$:$sleeper"; if read -r ack; then echo ready; wait; else kill "$sleeper"; wait; fi'
    : application;
  const source = `
    import { spawnBrowserProcess } from ${JSON.stringify(module)};
    import { stopBrowserChild } from ${JSON.stringify(new URL("./browser-process.ts", import.meta.url).href)};
    ${rootPath ? "process.getuid = () => 0;" : ""}
    const child = spawnBrowserProcess('/bin/sh', ['-c', ${JSON.stringify(script)}], {
      detached: true, stdio: [${persistent ? "0" : "'ignore'"}, 'inherit', 'inherit'],
    }, ${mode === "ephemeral"});
    child.unref();
    ${persistent ? "" : 'process.stdin.on("data", async () => { await stopBrowserChild(child); });'}
    setInterval(() => {}, 1000);
  `;
  const owner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    env: {
      ...process.env,
      VITEST: mode === "test" ? "true" : "",
      BATTY_EPHEMERAL_BROWSER: "",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ready = Promise.withResolvers<{ application: number; descendant: number }>();
  let output = "";
  let errors = "";
  let pids: { application: number; descendant: number } | undefined;
  const readOutput = (data: Buffer) => {
    output += data.toString();
    const match = /^(\d+):(\d+)\r?\n/m.exec(output);
    if (match && !pids) {
      pids = { application: Number(match[1]), descendant: Number(match[2]) };
      if (persistent) owner.stdin!.end("detach\n");
    }
    if (pids && (!persistent || /^ready\r?\n/m.test(output))) ready.resolve(pids);
  };
  const readErrors = (data: Buffer) => {
    errors += data.toString();
  };
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    ready.reject(
      new Error(`Fixture owner exited before readiness (${signal ?? code}): ${errors.trim()}`),
    );
  };
  const onAbort = () => {
    ready.reject(
      new Error(`Fixture owner did not report readiness: ${errors.trim()}`, {
        cause: startup.reason,
      }),
    );
  };
  if (persistent) owner.stdin!.on("error", ready.reject);
  owner.stdout!.on("data", readOutput);
  owner.stderr!.on("data", readErrors);
  owner.once("error", ready.reject);
  owner.once("exit", onExit);
  startup.addEventListener("abort", onAbort, { once: true });
  try {
    return { owner, ...(await ready.promise) };
  } catch (error) {
    owner.stdout!.off("data", readOutput);
    await terminate(owner, "SIGKILL");
    if (persistent) {
      owner.stdin!.destroy();
      if (pids) await stopPersistentGroup(pids.application);
    }
    throw error;
  } finally {
    owner.stdout!.off("data", readOutput);
    owner.stderr!.off("data", readErrors);
    owner.off("error", ready.reject);
    owner.off("exit", onExit);
    startup.removeEventListener("abort", onAbort);
  }
}

async function terminate(owner: ChildProcess, signal: NodeJS.Signals) {
  if (owner.pid === undefined || owner.exitCode !== null || owner.signalCode !== null) return;
  const exited = once(owner, "exit");
  owner.kill(signal);
  await exited;
}

async function stopPersistentGroup(application: number) {
  // Only this fixture's freshly created group; never a profile/PID scan.
  const killer = spawn("sudo", ["-n", "--", "/bin/kill", "-s", "SIGTERM", "--", `-${application}`]);
  await once(killer, "exit");
  await expect.poll(() => running(application)).toBe(false);
}

// Real separate processes prove that teardown does not depend on finally or exit
// handlers in the killed worker, and that unrelated/user browsers are not scanned.
test.skipIf(process.platform !== "linux").for([
  { signal: "SIGTERM", rootPath: false },
  { signal: "SIGKILL", rootPath: false },
  { signal: "SIGKILL", rootPath: true },
] as const)(
  "test browser groups stop after owner $signal (root path: $rootPath), leaving others alone",
  { timeout: 15_000 },
  async ({ signal, rootPath }, { signal: startup }) => {
    const target = await fixture(startup, "test", rootPath);
    let unrelated: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      unrelated = await fixture(startup);
      await terminate(target.owner, signal);
      await expect.poll(() => running(target.application)).toBe(false);
      await expect.poll(() => running(target.descendant)).toBe(false);
      expect(await running(unrelated.application)).toBe(true);
      expect(await running(unrelated.descendant)).toBe(true);
    } finally {
      await terminate(target.owner, "SIGKILL");
      if (unrelated) {
        const { owner, application } = unrelated;
        await terminate(owner, "SIGKILL");
        await expect.poll(() => running(application)).toBe(false);
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "ephemeral production browsers escalate when their dead owner's children ignore SIGTERM",
  async ({ signal }) => {
    const target = await fixture(
      signal,
      "ephemeral",
      false,
      'trap "" TERM; sleep 600 & echo $$:$!; wait',
    );
    try {
      await terminate(target.owner, "SIGKILL");
      await expect.poll(() => running(target.application), { timeout: 3000 }).toBe(false);
      await expect.poll(() => running(target.descendant), { timeout: 3000 }).toBe(false);
    } finally {
      await terminate(target.owner, "SIGKILL");
    }
  },
  15_000,
);

test.skipIf(process.platform !== "linux")(
  "explicit teardown waits for its supervisor to kill a SIGTERM-resistant application",
  async ({ signal }) => {
    const target = await fixture(
      signal,
      "test",
      true,
      'trap "" TERM; sleep 600 & echo $$:$!; wait',
    );
    try {
      target.owner.stdin!.write("stop");
      await expect.poll(() => running(target.application), { timeout: 3000 }).toBe(false);
      await expect.poll(() => running(target.descendant), { timeout: 3000 }).toBe(false);
      expect(await running(target.owner.pid!)).toBe(true);
    } finally {
      await terminate(target.owner, "SIGKILL");
    }
  },
  15_000,
);

test.skipIf(process.platform !== "linux")(
  "an application exiting first does not leave descendants behind",
  async ({ signal }) => {
    const target = await fixture(signal, "test", false, "sleep 600 & echo $$:$!; exit 0");
    try {
      await expect.poll(() => running(target.application)).toBe(false);
      await expect.poll(() => running(target.descendant)).toBe(false);
    } finally {
      await terminate(target.owner, "SIGKILL");
    }
  },
  15_000,
);

test.skipIf(process.platform !== "linux")(
  "persistent production browsers survive their control-plane owner's exit",
  async ({ signal }) => {
    const target = await fixture(signal, "persistent");
    try {
      await terminate(target.owner, "SIGKILL");
      expect(await running(target.application)).toBe(true);
      expect(await running(target.descendant)).toBe(true);
    } finally {
      await stopPersistentGroup(target.application);
    }
  },
  15_000,
);

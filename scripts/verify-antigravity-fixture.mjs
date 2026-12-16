import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import WebSocket from "ws";
import { RpcChannel } from "../src/shared/rpc/channel.ts";

export const AGY = "antigravity/gemini-4-neon";
export const ORCHESTRATOR = "antigravity/gemini-pro-orchestrator";
export const PI = "qa-stub/native-pi";
const workspaceId = "qa-private-user";

export async function waitFor(label, poll, timeout = 120_000) {
  const end = Date.now() + timeout;
  do {
    const value = await poll();
    if (value) return value;
    await delay(250);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`);
}

export async function processIdentity(pid) {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] !== "Z" && { pid, parent: Number(fields[1]), started: fields[19] };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

export async function fixtureProcesses(root) {
  const processes = await Promise.all(
    (await fs.readdir("/proc"))
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        try {
          const cwd = await fs.readlink(`/proc/${entry}/cwd`);
          if (cwd !== root && !cwd.startsWith(`${root}${path.sep}`)) return false;
          const args = (await fs.readFile(`/proc/${entry}/cmdline`, "utf8")).split("\0");
          const identity = await processIdentity(Number(entry));
          return identity && { ...identity, args };
        } catch (error) {
          if (!["EACCES", "ENOENT", "EPERM", "ESRCH"].includes(error.code)) throw error;
          return false;
        }
      }),
  );
  return processes.filter(Boolean);
}

async function reapFixtureProcesses(root) {
  const signal = async (kind) => {
    for (const { pid, started } of await fixtureProcesses(root)) {
      if ((await processIdentity(pid))?.started !== started) continue;
      try {
        process.kill(pid, kind);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  };
  const empty = async () => !(await fixtureProcesses(root)).length;
  await signal("SIGTERM");
  try {
    await waitFor("fixture processes exited", empty, 2000);
  } catch {
    await signal("SIGKILL");
    await waitFor("fixture processes reaped", empty, 2000);
  }
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

function ownerCookie(secret) {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({ issuedAt: now, expiresAt: now + 60 * 60 * 1000 }),
  ).toString("base64url");
  return `batty2-auth=${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

const png = (value) =>
  sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="130"><rect width="360" height="130" fill="white"/><text x="20" y="85" font-family="sans-serif" font-size="60" fill="black">${value}</text></svg>`,
    ),
  )
    .png()
    .toBuffer();

const escaped = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

export async function createFixture(repo, { keepBrowserAcrossRestart = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-antigravity-qa-"));
  const state = path.join(root, ".batty");
  const workspace = path.join(root, "workspaces", workspaceId);
  const authSecret = randomBytes(32).toString("hex");
  const cookie = ownerCookie(authSecret);
  const marker = randomBytes(6).toString("hex");
  const phrase = `kestrel-verdict-${randomBytes(6).toString("hex")}`;
  const piAnswer = `PI-SEED-OK-${randomBytes(4).toString("hex")}`;
  const imageValue = String(randomBytes(2).readUInt16BE() + 10_000);
  const image = await png(imageValue);
  const title = "Synthetic Antigravity Browser";
  const postCounts = new Map();
  const count = (gate) => postCounts.get(gate) ?? 0;
  const gates = new Map();
  const held = (gate) => Boolean(gates.get(gate)?.size);
  const release = (gate) => {
    for (const res of gates.get(gate) ?? [])
      if (!res.writableEnded) res.end("synthetic gate released");
  };
  let piRequests = 0;
  const requests = http.createServer(async (req, res) => {
    if (req.url === "/screenshot-source") {
      res.setHeader("content-type", "text/html");
      res.end(
        `<!doctype html><title>${escaped(title)}</title><h1>${escaped(title)}</h1><img src="/pixels.png">`,
      );
    } else if (req.url === "/pixels.png") {
      res.setHeader("content-type", "image/png");
      res.end(image);
    } else if (
      req.method === "POST" &&
      [
        "/restart-effect",
        "/stop-effect",
        "/unknown-effect",
        "/worker-await",
        "/worker-steer",
      ].includes(req.url)
    ) {
      postCounts.set(req.url, count(req.url) + 1);
      if (!gates.has(req.url)) gates.set(req.url, new Set());
      const responses = gates.get(req.url);
      responses.add(res);
      res.on("close", () => responses.delete(res));
    } else if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const body = JSON.parse((await Array.fromAsync(req)).map(String).join(""));
      const finalUser = body.messages.findLast((msg) => msg.role === "user");
      const history = body.messages.slice(0, body.messages.indexOf(finalUser));
      piRequests++;
      let content = "fixture summary";
      if (JSON.stringify(finalUser?.content).includes("Native Pi seed")) content = piAnswer;
      if (JSON.stringify(finalUser?.content).includes("Native Pi continuity")) {
        const sawHistory = history.some(
          ({ role, content }) =>
            role === "assistant" &&
            String(content).includes("AGY-CONTINUITY-OK") &&
            String(content).includes(phrase),
        );
        content = sawHistory ? "PI-HISTORY-OK" : "PI-HISTORY-MISSING";
      }
      const chunk = (delta, finish_reason) => ({
        id: "fixture-pi",
        object: "chat.completion.chunk",
        created: 1,
        model: "native-pi",
        choices: [{ index: 0, delta, finish_reason }],
      });
      res.setHeader("content-type", "text/event-stream");
      res.end(
        [
          `data: ${JSON.stringify(chunk({ role: "assistant", content }, null))}\n\n`,
          `data: ${JSON.stringify(chunk({}, "stop"))}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
      );
    } else {
      res.writeHead(404).end();
    }
  });
  const fixturesOrigin = await listen(requests);
  const reservation = http.createServer();
  const origin = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  let child;
  let channel;
  const logPath = path.join(root, "server.log");
  const events = [];
  const call = async (operation, input = {}) =>
    (await channel.call(operation, input, { signal: AbortSignal.timeout(10_000) })).value;
  const get = (url, authenticated = true) =>
    fetch(new URL(url, origin), {
      headers: authenticated ? { cookie } : {},
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });

  await fs.mkdir(state);
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(
    path.join(workspace, "AGENTS.md"),
    "# Synthetic integration workspace\nFollow the user's test instructions, and use only this workspace and the explicitly requested Batty tools.\n",
  );
  await fs.writeFile(
    path.join(state, "options.json"),
    JSON.stringify({
      baseUrl: "/",
      authSecret,
      webPushSubject: "mailto:qa@example.invalid",
      assistantName: "Antigravity QA private fixture",
      workspacesRoots: [path.dirname(workspace)],
      assistantWorkspaceId: workspaceId,
      mainWorkspaceId: workspaceId,
      defaultProvider: "qa-stub",
      defaultModel: "native-pi",
      defaultThinkingLevel: "off",
      memoryModel: PI,
    }),
  );
  await fs.writeFile(
    path.join(state, "models.json"),
    JSON.stringify({
      providers: {
        "qa-stub": {
          api: "openai-completions",
          baseUrl: `${fixturesOrigin}/v1`,
          apiKey: "synthetic-loopback-only",
          models: [{ id: "native-pi", contextWindow: 50_000, maxTokens: 2000 }],
        },
      },
    }),
  );

  const start = async () => {
    const log = await fs.open(logPath, "a", 0o600);
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      LANG: process.env.LANG ?? "C.UTF-8",
      TMPDIR: root,
      // AGY reads its official auth under the current Unix user's HOME.
      // Batty gets a completely separate state and no production provider auth.
      BATTY_SELF_PATH: repo,
      BATTY_HOST: "127.0.0.1",
      BATTY_PORT: new URL(origin).port,
      BATTY_BUILD_ID: "antigravity-qa",
      BATTY_EPHEMERAL_BROWSER: keepBrowserAcrossRestart ? "0" : "1",
    };
    child = spawn(process.execPath, [path.join(repo, "dist/server/main.mjs"), root], {
      cwd: root,
      env,
      stdio: ["ignore", log.fd, log.fd],
    });
    await log.close();
    await waitFor(
      "packaged fixture server started",
      async () => {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error("Fixture Batty exited during startup");
        const response = await get("/healthz", false).catch(() => undefined);
        if (!response?.ok) return false;
        return (await response.json()).buildId === "antigravity-qa";
      },
      20_000,
    );

    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/api/socket`, {
      headers: { cookie, origin },
      handshakeTimeout: 5000,
    });
    await once(socket, "open");
    channel = new RpcChannel(socket);
    const watch = (await channel.call("session.watch", { sessionId: "main" })).events;
    void (async () => {
      try {
        for await (const event of watch) events.push(event);
      } catch {
        // The deliberate restart closes the old stream.
      }
    })();
  };

  const stop = async (signal = "SIGTERM", { expectCleanExit = false } = {}) => {
    channel?.close();
    channel = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill(signal);
      try {
        await waitFor(
          "fixture Batty stopped",
          () => child.exitCode !== null || child.signalCode !== null,
          12_000,
        );
      } catch (error) {
        child.kill("SIGKILL");
        await exited;
        throw error;
      }
    }
    const stopped = child;
    child = undefined;
    if (expectCleanExit) {
      assert.equal(stopped?.signalCode, null, "Restarts must not be caused by a crash signal");
      assert.equal(stopped?.exitCode, 0, "Batty did not shut down cleanly");
    }
  };

  const select = async (modelId) => {
    const { models } = await call("models.list");
    assert(
      models.some(({ id }) => id === modelId),
      `Owner model list missing ${modelId}`,
    );
    const status = await call("settings.default-model", {
      modelId,
      thinkingLevel: modelId === AGY ? "high" : modelId === ORCHESTRATOR ? undefined : "off",
    });
    assert.equal(status.defaultModel, modelId.split("/")[1]);
  };
  const submit = async (text, kind = "prompt") => {
    const clientMessageId = randomUUID();
    await call("main.submit", { kind, text, clientMessageId, files: [] });
    return clientMessageId;
  };
  const readScreenshot = async (screenshotPath) => {
    const directory = path.join(root, "batty-browser-screenshots");
    const resolved = await fs.realpath(screenshotPath);
    assert(
      resolved.startsWith(`${directory}${path.sep}`),
      "screenshot must be inside fixture state",
    );
    return fs.readFile(resolved);
  };
  const session = (sessionId = "main") => call("session.get", { sessionId });
  const history = async (sessionId = "main") =>
    (await call("session.messages", { sessionId, limit: 150 })).messages;
  const waitTurn = (id, label, pattern) =>
    waitFor(label, async () => {
      const snapshot = await session();
      if (snapshot.isStreaming) return;
      const messages = await history();
      const startIndex = messages.findIndex((message) => message.clientMessageId === id);
      if (startIndex < 0) return;
      const response = messages
        .slice(startIndex + 1)
        .find(
          (message) =>
            message.role === "assistant" &&
            message.turnPhase === "final" &&
            (!pattern || pattern.test(text(message))),
        );
      return response && { response, messages: messages.slice(startIndex + 1) };
    });

  const finish = async () => {
    try {
      await stop();
    } finally {
      for (const gate of gates.keys()) release(gate);
      requests.closeAllConnections();
      await new Promise((resolve) => requests.close(resolve));
      if (keepBrowserAcrossRestart) {
        const { tsImport } = await import("tsx/esm/api");
        const { removeTestBrowserRoot } = await tsImport(
          "../src/server/test-browser-cleanup.ts",
          import.meta.url,
        );
        const browserRoot = path.join(state, "browser");
        await fs.mkdir(browserRoot, { recursive: true });
        await removeTestBrowserRoot(browserRoot);
      }
      if (process.platform === "linux") await reapFixtureProcesses(root);
      if (process.env.BATTY_AGY_KEEP_FIXTURE === "1") console.log(`Private fixture: ${root}`);
      else await fs.rm(root, { recursive: true, force: true });
    }
  };
  return {
    root,
    marker,
    phrase,
    piAnswer,
    imageValue,
    title,
    fixturesOrigin,
    workspaceId,
    events,
    held,
    release,
    count,
    readScreenshot,
    get piRequests() {
      return piRequests;
    },
    call,
    get,
    start,
    stop,
    select,
    submit,
    session,
    history,
    waitTurn,
    finish,
  };
}

export const text = (message) =>
  message.role === "custom"
    ? message.text
    : message.blocks
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");

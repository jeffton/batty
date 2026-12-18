// Run after pnpm build. Exercises the production app shell and native browser storage.
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "patchright";
import mime from "mime-types";
import sharp from "sharp";
import { WebSocketServer } from "ws";
import { tsImport } from "tsx/esm/api";

const { RpcChannel, RpcError } = await tsImport("../src/shared/rpc/channel.ts", import.meta.url);
const preview = await sharp({
  create: { width: 768, height: 576, channels: 3, background: "teal" },
})
  .webp()
  .toBuffer();
const previewUrl = "/api/uploads/1/fixture/photo.png?preview=1";

const root = path.resolve("dist/client");
const now = Date.now();
const utcTime = (hours) => new Date(now + hours * 3600000).toISOString().slice(11, 16);
const messages = Array.from({ length: 150 }, (_, i) => ({
  id: String(i + 1),
  role: "user",
  timestamp: now - (149 - i) * 600_000,
  blocks: [{ type: "text", text: i === 149 ? "Cached thread newest" : `History ${i + 1}` }],
}));
messages[149].blocks.push({
  type: "image",
  mimeType: "image/png",
  url: "/api/uploads/1/fixture/photo.png",
  previewUrl,
});
const requests = [];
const unexpectedHttp = [];
const streams = new Set();
const calls = [];
let revision = 1;
let delayBootstrap = 0;
let previewsOnline = true;
let authenticated = true;
const metadata = {
  id: "1",
  sessionId: "1",
  workspaceId: "roy",
  cwd: "/tmp",
  model: "fixture/model",
  modelLabel: "Fixture",
  thinkingLevel: "off",
  availableThinkingLevels: ["off"],
  activeTools: [],
  queuedPrompts: [],
  isStreaming: false,
  pendingMessageCount: 0,
  contextTokens: null,
  contextWindow: null,
  contextPercent: null,
  totalMessageCount: messages.length,
  hasMoreMessages: true,
  messagesDetailLevel: "full",
  streamId: "offline-fixture",
  updatedAt: now,
};
const state = (after) => ({
  ...metadata,
  totalMessageCount: messages.length,
  messages: after
    ? messages.filter((message) => Number(message.id) >= Number(after))
    : messages.slice(-120),
  revision: ++revision,
});
const json = (response, body) => {
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify(body));
};
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  requests.push(url.pathname + url.search);
  if (!previewsOnline && url.pathname.endsWith("-sleep.webp")) return response.destroy();
  if (url.pathname === "/api/bootstrap") {
    if (delayBootstrap) await new Promise((resolve) => setTimeout(resolve, delayBootstrap));
    return json(response, {
      authenticated,
      cacheScope: "offline-test-user",
      draftScope: "offline-test-owner",
      cacheExpiresAt: now + 86_400_000,
      auth: { passkeyCount: 1 },
      providerAuth: { providers: [] },
      settings: {
        appearance: { assistantName: "Fixture", color: "blue", costume: "shades" },
        workingHours: {
          timeZone: "UTC",
          days: [1, 2, 3, 4, 5, 6, 7],
          start: utcTime(-1),
          end: utcTime(1),
        },
        braveSearchConfigured: false,
        memoryModel: "fixture/model",
        memoryLanguage: "English",
        memoryReasoning: "low",
        defaultThinkingLevel: "off",
        defaultProvider: "fixture",
        defaultModel: "model",
      },
      models: [
        {
          id: "fixture/model",
          label: "Fixture",
          thinkingLevels: ["off"],
          supportsImages: true,
          reasoning: false,
          provider: "fixture",
        },
      ],
      workspaces: [],
      buildId: "dev",
    });
  }
  if (url.pathname === "/api/uploads/1/fixture/photo.png") {
    if (!previewsOnline) return response.destroy();
    if (url.searchParams.has("delayed")) await new Promise((resolve) => setTimeout(resolve, 1500));
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "image/webp");
    return response.end(preview);
  }
  if (url.pathname === "/api/version") return json(response, { buildId: "dev" });
  if (url.pathname === "/api/drafts" && request.method === "GET")
    return json(response, { drafts: [] });
  if (url.pathname.startsWith("/api/drafts/") && request.method === "DELETE") {
    response.statusCode = 204;
    return response.end();
  }
  if (url.pathname.startsWith("/api/")) {
    unexpectedHttp.push(url.pathname);
    response.statusCode = 404;
    return json(response, { error: "Unexpected HTTP API request in native fixture" });
  }
  try {
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const content = await fs.readFile(path.join(root, file));
    response.setHeader("Content-Type", mime.lookup(file) || "application/octet-stream");
    response.end(content);
  } catch {
    response.statusCode = 404;
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
// Exercise native operation names and structured event items, not HTTP/SSE envelopes.
const channels = new Set();
const sockets = new WebSocketServer({ server, path: "/api/socket" });
sockets.on("connection", (socket) => {
  const channel = new RpcChannel(socket, {
    handle: async (operation, input) => {
      calls.push({ operation, input });
      if (!authenticated) throw new RpcError("UNAUTHORIZED", "Authentication required");
      switch (operation) {
        case "session.get":
          return { value: state(input.after) };
        case "session.messages":
          return {
            value: {
              messages: messages
                .filter((message) => Number(message.id) < Number(input.before))
                .slice(-500),
              totalMessageCount: messages.length,
              hasMoreMessages: false,
            },
          };
        case "session.watch": {
          let controller;
          return {
            value: null,
            events: new ReadableStream({
              start(value) {
                controller = value;
                streams.add(controller);
                controller.enqueue({
                  type: "reset",
                  state: state(input.after),
                  streamId: metadata.streamId,
                  revision,
                });
              },
              cancel() {
                streams.delete(controller);
              },
            }),
          };
        }
        case "provider.usage":
          return { value: { windows: [], provider: "fixture" } };
        case "provider.status":
          return { value: { providers: [] } };
        case "session.subagents":
          return { value: [] };
        case "session.resources":
          return { value: { files: [], sites: [] } };
        default:
          throw new RpcError("NOT_FOUND", `Unexpected offline fixture operation: ${operation}`);
      }
    },
  });
  channels.add(channel);
  void channel.closed.then(() => channels.delete(channel));
});
const browser = await chromium.launch({ headless: true });
try {
  for (const width of [390, 1100]) {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await context.newPage();
    const debug = await context.newCDPSession(page);
    await debug.send("Runtime.enable");
    debug.on("Runtime.consoleAPICalled", (event) => {
      if (event.type === "error" || event.type === "warning")
        console.log("CONSOLE", event.args.map((arg) => arg.description ?? arg.value).join(" "));
    });
    page.on("pageerror", (error) => console.log("PAGE ERROR", error.message));
    await page.goto(url);
    await page
      .getByText("Cached thread newest", { exact: true })
      .waitFor({ timeout: 5000 })
      .catch(async (error) => {
        console.log(await page.locator("body").innerHTML());
        console.log("URL", page.url());
        console.log(requests.filter((request) => request.startsWith("/api/")));
        await page.screenshot({ path: "/tmp/batty2-offline-failure.png" });
        throw error;
      });
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, {
      isolatedContext: false,
    });
    await page.waitForTimeout(1500);
    await page.evaluate(
      async (url) => {
        if (!(await fetch(url)).ok) throw new Error("Preview fetch failed");
      },
      previewUrl,
      { isolatedContext: false },
    );
    const populated = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open("batty:%2F:main-reading-v1");
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const rows = await new Promise((resolve) => {
        const r = db.transaction("messages").objectStore("messages").getAll();
        r.onsuccess = () => resolve(r.result);
      });
      return {
        count: rows.length,
        bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
        oldest: Math.min(...rows.map((row) => row.timestamp)),
      };
    });
    console.log(
      "populated",
      populated,
      requests.filter((request) => request.startsWith("/api/")),
    );
    if (!populated.count) console.log(await page.locator("body").innerText());
    assert(populated.count >= 150);
    assert(populated.oldest <= now - 86_400_000);
    // Browser context offline emulation does not block the service worker's own upstream fetch.
    previewsOnline = false;
    await context.setOffline(true);
    const started = Date.now();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByText("Cached thread newest", { exact: true }).waitFor({ timeout: 5000 });
    const restoreMs = Date.now() - started;
    assert.equal(await page.title(), "Fixture");
    const logo = page.locator(".header__brand img");
    assert.equal(await logo.getAttribute("src"), "/assets/batty/blue-shades-96.png");
    await logo.evaluate((image) => image.decode());
    await page.locator("textarea").fill("An offline draft");
    assert(await page.getByRole("button", { name: "Send prompt", exact: true }).isDisabled());
    const drafts = page.getByRole("button", { name: /^Drafts:/ });
    const draftList = page.getByRole("dialog", { name: "Drafts" });
    await drafts.click();
    await draftList.getByRole("button", { name: "Save to drafts" }).click();
    await page.getByRole("button", { name: "Drafts: 1 draft" }).waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Drafts: 1 draft" }).click();
    await draftList.getByRole("button", { name: "An offline draft", exact: true }).click();
    await draftList.waitFor({ state: "hidden" });
    assert.equal(await page.locator("textarea").inputValue(), "An offline draft");
    assert.equal(await page.getByRole("status", { name: "Loading chat", exact: true }).count(), 0);
    assert(
      await page.evaluate(async (url) => (await fetch(url)).ok, previewUrl, {
        isolatedContext: false,
      }),
    );
    await debug.send("ServiceWorker.enable");
    await debug.send("ServiceWorker.stopAllWorkers");
    assert(
      await page.evaluate(async (url) => (await fetch(url)).ok, previewUrl, {
        isolatedContext: false,
      }),
    );
    // A changed overlap record and a gap created while offline must merge by stable ID.
    messages[149] = { ...messages[149], blocks: [{ type: "text", text: "Updated anchor" }] };
    messages.push({
      id: "151",
      role: "user",
      timestamp: Date.now(),
      blocks: [{ type: "text", text: "New after reconnect" }],
    });
    delayBootstrap = 3000;
    requests.length = 0;
    calls.length = 0;
    previewsOnline = true;
    await context.setOffline(false);
    await page
      .getByText("New after reconnect", { exact: true })
      .waitFor({ timeout: 10_000 })
      .catch(async (error) => {
        console.log(
          "RECONNECT",
          await page.locator("body").innerText(),
          requests.filter((r) => r.startsWith("/api/")),
        );
        throw error;
      });
    assert(
      calls.some(({ operation, input }) => operation === "session.get" && input.after === "150"),
    );
    assert.equal(await page.getByText("Updated anchor", { exact: true }).count(), 1);
    await page.screenshot({ path: `/tmp/batty2-offline-${width}.png` });
    console.log(
      JSON.stringify({
        width,
        restoreMs,
        cache: populated,
        deltaCalls: calls.filter(({ operation }) => operation.startsWith("session.")),
      }),
    );
    await page.evaluate(
      (url) => {
        window.__pendingPreview = fetch(`${url}&delayed=1`).then((response) => response.status);
      },
      previewUrl,
      { isolatedContext: false },
    );
    await page.waitForTimeout(100);
    await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = (event) =>
            event.data.error ? reject(new Error(event.data.error)) : resolve();
          navigator.serviceWorker.controller.postMessage(
            { type: "clear-private-previews", cacheEpoch: "revoked-test" },
            [channel.port2],
          );
        }),
      undefined,
      { isolatedContext: false },
    );
    // An authorization queued with the old epoch must not restore permission after clearing.
    await page.evaluate(
      () =>
        navigator.serviceWorker.controller.postMessage({
          type: "authorize-private-previews",
          scope: "offline-test-user",
          expiresAt: Date.now() + 60_000,
          cacheEpoch: null,
        }),
      undefined,
      { isolatedContext: false },
    );
    assert.equal(
      await page.evaluate(() => window.__pendingPreview, undefined, { isolatedContext: false }),
      401,
    );
    await page.evaluate(
      (url) => {
        window.__unadmittedPreview = fetch(`${url}&delayed=2`).then((response) => response.status);
      },
      previewUrl,
      { isolatedContext: false },
    );
    await page.waitForTimeout(100);
    await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = (event) =>
            event.data.error ? reject(new Error(event.data.error)) : resolve();
          navigator.serviceWorker.controller.postMessage(
            { type: "clear-private-previews", cacheEpoch: "revoked-again" },
            [channel.port2],
          );
        }),
      undefined,
      { isolatedContext: false },
    );
    assert.equal(
      await page.evaluate(() => window.__unadmittedPreview, undefined, { isolatedContext: false }),
      401,
    );
    await debug.send("ServiceWorker.stopAllWorkers");
    await page.waitForFunction(
      async () => {
        const prefix = `batty:${encodeURIComponent(new URL("/", location.href).href)}:private-image-previews:`;
        return !(await caches.keys()).some(
          (name) => name.startsWith(prefix) && !name.endsWith(":permissions"),
        );
      },
      undefined,
      { isolatedContext: false },
    );
    previewsOnline = false;
    await context.setOffline(true);
    assert.equal(
      await page.evaluate(
        (url) =>
          fetch(url).then(
            ({ status }) => status,
            () => "rejected",
          ),
        previewUrl,
        { isolatedContext: false },
      ),
      "rejected",
      "Revoked preview must not be served after an offline service-worker restart",
    );
    await page.clock.setFixedTime(now + 7200000);
    await page.reload({ waitUntil: "domcontentloaded" });
    const sleeping = page.locator(".working-hours-logo");
    await sleeping.waitFor({ timeout: 5000 });
    assert.equal(await sleeping.getAttribute("src"), "/assets/batty/blue-none-sleep.webp");
    await page.locator(".working-hours-shades").evaluate((image) => image.decode());
    await sleeping.evaluate((image) => image.decode());
    const awake = page.locator(".working-hours-eye").first();
    assert.equal(await awake.getAttribute("src"), "/assets/batty/blue-none-192.png");
    await awake.evaluate((image) => image.decode());
    await context.close();
    previewsOnline = true;
    delayBootstrap = 0;
    messages.splice(150);
    messages[149] = {
      ...messages[149],
      blocks: [
        { type: "text", text: "Cached thread newest" },
        {
          type: "image",
          mimeType: "image/png",
          url: "/api/uploads/1/fixture/photo.png",
          previewUrl,
        },
      ],
    };
  }
  // Expiring a server-side session and disconnecting its app socket must return
  // the built app to login, not an offline reconnect loop.
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await page.getByText("Cached thread newest", { exact: true }).waitFor();
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, {
    isolatedContext: false,
  });
  authenticated = false;
  for (const channel of channels) channel.close();
  for (const stream of streams) stream.close();
  await page.waitForURL("**/login", { timeout: 10_000 });
  await page.getByRole("button", { name: "Sign in with passkey" }).waitFor();
  assert.equal(await page.getByText("Cached thread newest", { exact: true }).count(), 0);
  assert.deepEqual(unexpectedHttp, [], "Migrated app operations must not use HTTP endpoints");
  assert(calls.some(({ operation }) => operation === "session.subagents"));
  console.log("Expired session returns to login after app WebSocket disconnect");
  await context.close();
} finally {
  await browser.close();
  for (const channel of channels) channel.close();
  await new Promise((resolve) => sockets.close(resolve));
  for (const stream of streams) stream.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

// Run after pnpm build. Start the actual packaged server with isolated runtime data.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import http from "node:http";
import sharp from "sharp";
import { verifyAssistantIcons } from "./verify-assistant-icons.mjs";
import WebSocket from "ws";
import { RpcChannel } from "../src/shared/rpc/channel.ts";
import { setTimeout as delay } from "node:timers/promises";

const repo = process.cwd();
const artifact = path.join(repo, "dist/server/main.mjs");
await fs.access(artifact);

for (const baseUrl of ["/", "/batty"]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-startup-"));
  let child;
  let exited;
  let logs = "";
  let channel;
  try {
    const workspaceRoot = path.join(root, "workspaces");
    await fs.mkdir(path.join(workspaceRoot, "assistant"), { recursive: true });
    await fs.mkdir(path.join(root, ".batty"));
    const secret = crypto.randomBytes(32).toString("base64url");
    await fs.writeFile(
      path.join(root, ".batty/options.json"),
      JSON.stringify({
        baseUrl,
        authSecret: secret,
        workspacesRoots: [workspaceRoot],
        assistantWorkspaceId: "assistant",
        antigravityEnabled: false,
        webPushSubject: "mailto:smoke@example.invalid",
        workingHours: {
          timeZone: "Europe/Stockholm",
          days: [1, 2, 3, 4, 5],
          start: "08:00",
          end: "16:00",
        },
      }),
    );
    const reservation = net.createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise((resolve) => reservation.close(resolve));
    child = spawn(process.execPath, [artifact, root], {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        // Own every temporary child artifact, including site-isolation runtimes,
        // even when shutdown needs SIGKILL and cannot run the server close hooks.
        TMPDIR: root,
        XDG_CONFIG_HOME: path.join(root, "config"),
        BATTY_SELF_PATH: repo,
        BATTY_HOST: "127.0.0.1",
        BATTY_PORT: String(port),
        BATTY_BUILD_ID: "startup-smoke",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    exited = once(child, "exit");
    child.stdout.on("data", (chunk) => {
      logs = (logs + chunk).slice(-16_384);
    });
    child.stderr.on("data", (chunk) => {
      logs = (logs + chunk).slice(-16_384);
    });
    const origin = `http://127.0.0.1:${port}`;
    const get = (route, init) =>
      fetch(`${origin}${route}`, { ...init, signal: init?.signal ?? AbortSignal.timeout(2000) });
    let healthy = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Packaged server exited during startup (baseUrl=${baseUrl}).\n${logs}`);
      try {
        const response = await get("/healthz");
        const health = await response.json();
        if (response.ok && health.ok && health.buildId === "startup-smoke") {
          healthy = true;
          break;
        }
      } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED") throw error;
      }
      await delay(100);
    }
    assert(healthy, `Packaged server failed to become healthy (baseUrl=${baseUrl}).\n${logs}`);
    const html = await (await get("/")).text();
    assert(html.includes(`<base href="${baseUrl === "/" ? "/" : `${baseUrl}/`}">`));
    const version = await (await get("/api/version")).json();
    assert.equal(version.buildId, "startup-smoke");
    const id = "00000000-0000-0000-0000-000000000000";
    // Owner app operations are native RPC; obsolete HTTP paths must not survive.
    const removedRoutes = [
      `/api/cloud-browser/${id}/state`,
      "/api/cron/running",
      "/api/workspaces/assistant/files",
      "/api/workspaces/assistant/file-search?name=source",
      "/api/main/events",
    ];
    assert.equal((await get("/api/bootstrap")).status, 200);
    const payload = Buffer.from(
      JSON.stringify({ issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }),
    ).toString("base64url");
    const signature = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
    const cookie = `batty2-auth=${payload}.${signature}`;
    const bootstrap = await (await get("/api/bootstrap", { headers: { cookie } })).json();
    assert.deepEqual(bootstrap.settings.workingHours, {
      timeZone: "Europe/Stockholm",
      days: [1, 2, 3, 4, 5],
      start: "08:00",
      end: "16:00",
    });
    // Working hours govern UI and push only; authenticated API/RPC work below
    // remains available regardless of when this packaged-server check runs.
    await fs.writeFile(path.join(workspaceRoot, "assistant/source.ts"), "export const value = 42;");
    for (const route of removedRoutes)
      assert.equal((await get(route, { headers: { cookie } })).status, 404, route);
    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/api/socket`, {
      headers: { cookie, origin },
    });
    await once(socket, "open");
    channel = new RpcChannel(socket);
    const call = async (operation, input = {}) => (await channel.call(operation, input)).value;
    await verifyAssistantIcons(baseUrl, get, call);
    const sourceFile = await call("workspace.files", {
      workspaceId: "assistant",
      path: "source.ts",
    });
    const searchedFiles = await channel.call("workspace.search", {
      workspaceId: "assistant",
      name: "source",
    });
    const matches = [];
    for await (const event of searchedFiles.events) matches.push(event);
    assert.deepEqual(matches, [{ kind: "match", path: "source.ts" }, { kind: "done" }]);
    assert.deepEqual(sourceFile, {
      kind: "text",
      path: "source.ts",
      contents: "export const value = 42;",
    });
    const saveProviderKey = (providerId, apiKey) => call("provider.key", { providerId, apiKey });
    await assert.rejects(saveProviderKey("unsupported-provider", "fixture-key"));
    for (const providerId of ["google", "openrouter"]) {
      const key = `fixture-${providerId}-key`;
      const status = await saveProviderKey(providerId, `  ${key}  `);
      assert.equal(
        status.providers.find((provider) => provider.id === providerId)?.connected,
        true,
      );
      assert(!JSON.stringify(status).includes(key));
      const credentials = JSON.parse(
        await fs.readFile(path.join(root, ".batty/auth.json"), "utf8"),
      );
      assert.deepEqual(credentials[providerId], { type: "api_key", key });
      const refreshed = await call("provider.status");
      assert.equal(
        refreshed.providers.find((provider) => provider.id === providerId)?.connected,
        true,
      );
    }
    if (process.platform === "linux" && process.getuid?.() === 0) {
      const siteId = "10000000-0000-0000-0000-000000000001";
      const siteRoot = path.join(root, ".batty/sites", siteId);
      await fs.mkdir(path.join(siteRoot, "functions"), { recursive: true });
      await fs.writeFile(
        path.join(siteRoot, "manifest.json"),
        JSON.stringify({
          id: siteId,
          name: "Backend smoke",
          public: false,
          accessToken: "preview-only",
          createdAt: Date.now(),
        }),
      );
      await fs.writeFile(
        path.join(siteRoot, "functions/echo.json"),
        JSON.stringify({ code: "return { input: await tools.input(), process: typeof process };" }),
      );
      const call = (headers) =>
        get(`/api/sites/${siteId}/functions/echo`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ input: "packaged-backend" }),
          signal: AbortSignal.timeout(10000),
        });
      assert.equal((await call({ origin })).status, 401);
      assert.equal((await call({ cookie, origin: "https://attacker.invalid" })).status, 403);
      const response = await call({ cookie, origin });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        value: { input: "packaged-backend", process: "undefined" },
      });
      assert(
        (await fs.readdir(root)).some((name) => name.startsWith("batty-site-runtime-")),
        "Site backend runtime must remain inside the disposable smoke fixture",
      );
    }
    // Native nested tool-call IDs exceed Fastify's default 100-character parameter limit.
    const toolCallId =
      "call_b50e50d560364470ab737712f3e74b5a|ctc_047fbb1c4d566490016adc46e3f13881919e7d787565fa9778/codemode-2";
    const attachmentId = "f9727304-cee1-4306-9b44-0404c77f45e4";
    const attachmentName = "sommerhus-20261024.jpg";
    const attachmentDir = path.join(
      root,
      ".batty/sent-files/assistant/123",
      toolCallId.replace(/[^a-zA-Z0-9._-]+/g, "-"),
    );
    await fs.mkdir(attachmentDir, { recursive: true });
    const original = await sharp({
      create: { width: 1920, height: 1080, channels: 3, background: "teal" },
    })
      .jpeg()
      .toBuffer();
    await fs.writeFile(path.join(attachmentDir, attachmentName), original);
    const textId = "0eb978a4-36a3-4a74-926f-5eaf64644922";
    const text = '<script>not executable</script>\n{"ok":true}\n';
    await fs.writeFile(path.join(attachmentDir, "performance.log"), text);
    const videoId = "dfdb1328-9d8b-43f4-a537-e6c41d7a80df";
    const videoName = "Timelapse.mp4";
    const video = await fs.readFile("src/client/test/assets/commentary.mp4");
    await fs.writeFile(path.join(attachmentDir, videoName), video);
    const transportId = "40e2202c-d2f0-4888-9205-c970394476e0";
    const transportName = "Capture.mts";
    await fs.writeFile(path.join(attachmentDir, transportName), Buffer.alloc(188, 0x47));
    const svgId = crypto.randomUUID();
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48"/><script>void 0</script></svg>';
    const uploads = path.join(root, ".batty/uploads/1/smoke");
    await fs.mkdir(uploads, { recursive: true });
    const transcript = path.join(root, ".batty/transcript-images");
    const imageId = "a".repeat(64);
    await fs.mkdir(transcript, { recursive: true });
    await fs.writeFile(path.join(uploads, "fixture.svg"), svg);
    await fs.writeFile(path.join(uploads, "fixture.html"), "<h1>Download only</h1>");
    await fs.writeFile(path.join(attachmentDir, "fixture.svg"), svg);
    await fs.writeFile(path.join(transcript, imageId + ".mime"), "image/svg+xml");
    await fs.writeFile(path.join(transcript, imageId + ".original"), svg);
    await fs.writeFile(path.join(uploads, "source.ts"), "export const value = 'æøå';\n");
    await fs.writeFile(path.join(uploads, "transport.ts"), Buffer.from([0, 255, 20]));
    await fs.writeFile(
      path.join(attachmentDir, "manifest.json"),
      JSON.stringify({
        workspaceId: "assistant",
        sessionId: "123",
        toolCallId,
        createdAt: Date.now(),
        files: [
          {
            id: svgId,
            name: "fixture.svg",
            storedName: "fixture.svg",
            size: Buffer.byteLength(svg),
            mimeType: "image/svg+xml",
            kind: "image",
          },
          {
            id: attachmentId,
            name: attachmentName,
            storedName: attachmentName,
            size: original.length,
            mimeType: "image/jpeg",
            kind: "image",
          },
          {
            id: textId,
            name: "performance.log",
            storedName: "performance.log",
            size: Buffer.byteLength(text),
            mimeType: "application/octet-stream",
            kind: "file",
          },
          {
            id: videoId,
            name: videoName,
            storedName: videoName,
            size: video.length,
            mimeType: "video/mp4",
            kind: "video",
          },
          {
            id: transportId,
            name: transportName,
            storedName: transportName,
            size: 188,
            mimeType: "video/mp2t",
            kind: "video",
          },
        ],
      }),
    );
    const attachmentRoute = `/api/sent-files/assistant/123/${encodeURIComponent(toolCallId)}/${attachmentId}`;
    for (const route of [
      "/api/uploads/1/smoke/fixture.svg",
      attachmentRoute.replace(attachmentId, svgId),
      `/api/transcript-images/${imageId}`,
      "/api/uploads/1/smoke/fixture.html",
    ]) {
      const raw = await get(route, { headers: { cookie } });
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get("content-type"), "application/octet-stream");
      assert.equal(raw.headers.get("content-security-policy"), "sandbox");
      assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
      assert.match(raw.headers.get("content-disposition"), /^attachment;/);
      if (route.endsWith(".html")) {
        assert.equal(await raw.text(), "<h1>Download only</h1>");
        continue;
      }
      assert.equal(await raw.text(), svg);
      const thumb = await get(route + "?preview=1", { headers: { cookie } });
      assert.equal(thumb.headers.get("content-type"), "image/webp");
      assert.equal((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width, 48);
    }
    const inline = await get(attachmentRoute, { headers: { cookie } });
    assert.equal(inline.headers.get("content-disposition"), null);
    assert.equal(inline.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await inline.arrayBuffer()), original);
    for (const query of ["preview=1", "download=1"])
      assert.equal((await get(`${attachmentRoute}?${query}`)).status, 401);
    const preview = await get(`${attachmentRoute}?preview=1`, { headers: { cookie } });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/webp");
    const previewMetadata = await sharp(Buffer.from(await preview.arrayBuffer())).metadata();
    assert.equal(previewMetadata.width, 768);
    assert.equal(previewMetadata.height, 432);
    const download = await get(`${attachmentRoute}?download=1`, { headers: { cookie } });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "image/jpeg");
    assert.equal(
      download.headers.get("content-disposition"),
      `attachment; filename*=UTF-8''${attachmentName}`,
    );
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
    const videoRoute = attachmentRoute.replace(attachmentId, videoId);
    const range = "bytes=0-1";
    assert.equal((await get(videoRoute, { headers: { range } })).status, 401);
    const probe = await get(videoRoute, { headers: { cookie, range } });
    assert.equal(probe.status, 206);
    assert.equal(probe.headers.get("content-type"), "video/mp4");
    assert.equal(probe.headers.get("accept-ranges"), "bytes");
    assert.equal(probe.headers.get("content-range"), `bytes 0-1/${video.length}`);
    assert.equal(probe.headers.get("content-length"), "2");
    assert.equal(probe.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await probe.arrayBuffer()), video.subarray(0, 2));
    const tail = await get(videoRoute, { headers: { cookie, range: "bytes=-10" } });
    assert.equal(tail.status, 206);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), video.subarray(-10));
    const videoDownload = await get(`${videoRoute}?download=1`, { headers: { cookie } });
    assert.equal(videoDownload.status, 200);
    assert.equal(videoDownload.headers.get("content-length"), String(video.length));
    assert.equal(
      videoDownload.headers.get("content-disposition"),
      `attachment; filename*=UTF-8''${videoName}`,
    );
    assert.deepEqual(Buffer.from(await videoDownload.arrayBuffer()), video);
    const transport = await get(videoRoute.replace(videoId, transportId), {
      headers: { cookie, range },
    });
    assert.equal(transport.status, 206);
    assert.equal(transport.headers.get("content-type"), "video/mp2t");
    await transport.arrayBuffer();
    const logRoute = attachmentRoute.replace(attachmentId, textId);
    const sourceRoute = "/api/uploads/1/smoke/source.ts";
    for (const [route, expected] of [
      [logRoute, text],
      [sourceRoute, "export const value = 'æøå';\n"],
    ]) {
      assert.equal((await get(`${route}?text=1`)).status, 401);
      const textPreview = await get(`${route}?text=1`, { headers: { cookie } });
      assert.equal(textPreview.status, 200);
      assert.equal(textPreview.headers.get("content-type"), "text/plain; charset=utf-8");
      assert.equal(textPreview.headers.get("x-content-type-options"), "nosniff");
      assert.equal(await textPreview.text(), expected);
      const originalText = await get(`${route}?download=1`, { headers: { cookie } });
      assert.match(originalText.headers.get("content-disposition"), /^attachment;/);
      assert.equal(await originalText.text(), expected);
    }
    assert.equal(
      (await get("/api/uploads/1/smoke/transport.ts?text=1", { headers: { cookie } })).status,
      415,
    );
    const firstSite = "10000000-0000-0000-0000-000000000002";
    const secondSite = "10000000-0000-0000-0000-000000000003";
    const incompleteSite = "10000000-0000-0000-0000-000000000004";
    const makeSite = async (id, ready, createdAt) => {
      const dir = path.join(root, ".batty/sites", id);
      await fs.mkdir(path.join(dir, "content"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "manifest.json"),
        JSON.stringify({
          id,
          name: "Example",
          public: false,
          accessToken: "private-preview-token",
          createdAt,
        }),
      );
      if (ready) await fs.writeFile(path.join(dir, "content/index.html"), "<h1>Example</h1>");
    };
    await Promise.all([
      makeSite(firstSite, true, 1),
      makeSite(secondSite, true, 2),
      makeSite(incompleteSite, false, 3),
    ]);
    const sites = await call("site.catalog");
    assert.deepEqual(
      sites.sites.map(({ id }) => id),
      [secondSite, firstSite],
    );
    assert(!JSON.stringify(sites).includes("private-preview-token"));
    await call("site.open", { siteId: firstSite });
    await call("site.open", { siteId: incompleteSite });
    assert.deepEqual(
      (await call("site.catalog")).sites.map(({ id }) => id),
      [firstSite, secondSite],
    );
    const resumedSite = await call("site.open", { siteId: secondSite });
    assert.equal(resumedSite.id, secondSite);
    assert.equal(resumedSite.public, false);
    assert.deepEqual(await call("site.latest"), resumedSite);
    await assert.rejects(call("browser.state", { browserId: id }));
    assert.deepEqual(await call("cron.running"), []);
    assert.deepEqual(await call("push.ack", { clientId: id, challengeId: id }), { ok: false });
    const watch = await channel.call("session.watch", { sessionId: "main" });
    const reader = watch.events.getReader();
    let identity;
    while (!identity) {
      const event = await reader.read();
      assert(!event.done, "Session watch ended before push stream identity");
      if (event.value.type === "push-client") identity = event.value;
    }
    assert.match(identity.clientId, /^[a-f0-9-]{36}$/);
    await reader.cancel();
    const upgrade = (headers = {}) =>
      new Promise((resolve, reject) => {
        const request = http.get(`${origin}/api/cloud-browser/${id}/socket`, {
          agent: false,
          headers: {
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
            ...headers,
          },
          timeout: 2000,
        });
        request.on("response", (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        request.on("upgrade", (response, socket) => {
          socket.destroy();
          resolve(response.statusCode);
        });
        request.on("error", reject);
        request.on("timeout", () => request.destroy(new Error("WebSocket upgrade timed out")));
      });
    assert.equal(await upgrade({ origin }), 401);
    assert.equal(await upgrade({ cookie, origin: "https://attacker.example" }), 403);
    assert.equal(await upgrade({ cookie, origin }), 410);
    for (let attempt = 0; attempt < 3; attempt++) {
      await delay(200);
      assert.equal(child.exitCode, null);
      assert.equal((await get("/healthz")).status, 200);
    }
    console.log(
      `Packaged server startup passed: baseUrl=${baseUrl}, authenticated cloud routes, HTTPS origin, stable health`,
    );
  } finally {
    channel?.close();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (exited) {
      const terminated = await Promise.race([
        exited.then(() => true),
        delay(10_000, false, { ref: false }),
      ]);
      if (!terminated) {
        child.kill("SIGKILL");
        await exited;
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}

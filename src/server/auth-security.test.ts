import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import fastify from "fastify";
import cookie from "@fastify/cookie";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createAuthToken, revokeAuthToken, verifyAuthToken } from "./auth";
import { createLoginRateLimiter } from "./login-rate-limit";
import { registerAuthRoutes } from "./routes/auth";
import { registerApiAuth } from "./routes/api-auth";
import { registerCloudBrowserRoutes } from "./routes/cloud-browser";
import { loadConfig } from "./config";
import type { BrowserService } from "./browser-service";
import type { PasskeyAuthService } from "./passkeys";
import { createMaintenanceApp } from "./maintenance-app";
import { maintenanceDir, writeMaintenance } from "./maintenance-state";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createTempDir(authSecret?: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "batty-auth-sec-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, ".batty"));
  await writeFile(
    path.join(dir, ".batty", "options.json"),
    JSON.stringify({
      authSecret,
      workspacesRoots: [dir],
      webPushSubject: "mailto:test@example.com",
    }),
  );
  return dir;
}

describe("auth security hardening", () => {
  it("persists token revocation to battyDir and supports legacy tokens without jti", async () => {
    const dir = await createTempDir();
    const secret = "revocation-test-secret";
    const legacyPayload = Buffer.from(
      JSON.stringify({ issuedAt: Date.now(), expiresAt: Date.now() + 60_000 }),
      "utf8",
    ).toString("base64url");
    const legacySig = crypto.createHmac("sha256", secret).update(legacyPayload).digest("base64url");
    const legacyToken = `${legacyPayload}.${legacySig}`;
    const newToken = createAuthToken(secret, 60_000);

    expect(verifyAuthToken(secret, legacyToken, dir)).toBe(true);
    expect(verifyAuthToken(secret, newToken, dir)).toBe(true);
    expect(verifyAuthToken(secret, `${legacyToken}.`, dir)).toBe(false);

    revokeAuthToken(secret, legacyToken, dir);
    expect(verifyAuthToken(secret, legacyToken, dir)).toBe(false);
    expect(verifyAuthToken(secret, newToken, dir)).toBe(true);
  });

  it("applies revocations from a separate process to a running maintenance gateway", async () => {
    const secret = "maintenance-revocation-secret";
    const dir = await createTempDir(secret);
    const token = createAuthToken(secret);
    const other = createAuthToken(secret);
    await writeFile(path.join(dir, "maintenance.html"), "<head></head>");
    await mkdir(path.join(dir, "assets"));
    await mkdir(maintenanceDir(dir));
    await writeMaintenance(dir, {
      id: "fixture",
      phase: "offline",
      message: "Working",
      progress: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      model: { provider: "faux", modelId: "fixture", thinkingLevel: "low" },
    });
    const app = await createMaintenanceApp(dir, dir, "http://127.0.0.1:1");
    cleanups.push(() => app.close());
    const status = (value: string) =>
      app.inject({
        url: "/api/maintenance/status",
        headers: { cookie: `batty2-auth=${value}` },
      });
    const revokeInMain = (value: string) =>
      promisify(execFile)(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { revokeAuthToken } from ${JSON.stringify(new URL("./auth.ts", import.meta.url).href)};
        revokeAuthToken(process.argv[1], process.argv[2], process.argv[3]);`,
        secret,
        value,
        dir,
      ]);

    expect((await status(token)).json()).toMatchObject({ authenticated: true });
    await revokeInMain(other);
    expect((await status(token)).json()).toMatchObject({ authenticated: true });
    expect((await status(other)).json()).toMatchObject({ authenticated: false });
    await revokeInMain(token);
    expect((await status(token)).json()).toEqual({ active: true, authenticated: false });
    const chat = await app.inject({
      method: "POST",
      url: "/api/maintenance/chat",
      headers: { host: "localhost", origin: "http://localhost", cookie: `batty2-auth=${token}` },
      payload: { id: "fixture", messages: [{ role: "user", text: "Progress?" }] },
    });
    expect(chat.statusCode).toBe(401);
  });

  it("ends open cloud-browser sockets and rejects logout-racing or replayed upgrades", async () => {
    const dir = await createTempDir();
    const config = {
      ...(await loadConfig(dir)),
      authSecret: "cloud-logout-secret",
      cookieName: "session",
    };
    const app = fastify({ forceCloseConnections: true });
    await app.register(cookie);
    registerApiAuth(app, config, (_req, reply) => reply.code(401).send({ error: "No" }));
    registerAuthRoutes({
      app,
      config,
      passkeys: {} as PasskeyAuthService,
      authAttemptLimiter: createLoginRateLimiter(),
      routePath: (route) => route,
    });
    app.get("/api/private-fixture", () => ({ ok: true }));
    const targetLookup = Promise.withResolvers<void>();
    const lookupStarted = Promise.withResolvers<void>();
    const browser = {
      cloudTarget: async (id: string) => {
        if (id === "delayed") {
          lookupStarted.resolve();
          await targetLookup.promise;
        }
        return { browserId: id };
      },
      cloudStreamState: async () => ({}),
      cloudReleaseTouch: async () => {},
      on: () => {},
      off: () => {},
    } as unknown as BrowserService;
    const closeCloud = await registerCloudBrowserRoutes(app, browser, config.baseUrl, config);
    const connections = new Set<Socket>();
    app.server.on("connection", (connection) => {
      connections.add(connection);
      connection.once("close", () => connections.delete(connection));
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(async () => {
      for (const connection of connections) connection.destroy();
      await closeCloud();
      await app.close();
    });

    const token = createAuthToken(config.authSecret, 60_000);
    const connect = (id: string, value: string) => {
      const sock = new WebSocket(
        `${origin.replace("http:", "ws:")}/api/cloud-browser/${id}/socket`,
        { headers: { origin, cookie: `session=${value}` } },
      );
      sock.on("error", () => {});
      cleanups.push(async () => sock.terminate());
      return sock;
    };
    const outcome = (sock: WebSocket) =>
      new Promise<number | undefined>((resolve, reject) => {
        sock.once("open", () => resolve(101));
        sock.once("error", reject);
        sock.once("unexpected-response", (_request, response) => {
          resolve(response.statusCode);
          response.destroy();
          sock.terminate();
        });
      });
    const socket = connect("b1", token);
    await once(socket, "open");
    const pending = outcome(connect("delayed", token));
    await lookupStarted.promise;

    const logoutRequest = (requestOrigin: string) =>
      app.inject({
        method: "POST",
        url: "/api/logout",
        headers: { host: new URL(origin).host, origin: requestOrigin, cookie: `session=${token}` },
      });
    const closed = once(socket, "close");
    try {
      expect((await logoutRequest("https://other.example")).statusCode).toBe(403);
      expect((await logoutRequest(origin)).statusCode).toBe(200);
    } finally {
      targetLookup.resolve();
    }
    await closed;
    expect(await pending).toBe(401);
    expect(await outcome(connect("b1", token))).toBe(401);
    expect(
      (await app.inject({ url: "/api/private-fixture", headers: { cookie: `session=${token}` } }))
        .statusCode,
    ).toBe(401);
    const fresh = connect("b1", createAuthToken(config.authSecret, 60_000));
    expect(await outcome(fresh)).toBe(101);
    const freshClosed = once(fresh, "close");
    fresh.terminate();
    await freshClosed;
  });

  it("issues cookies for passkey setup and sign-in and resets both phase limits on success", async () => {
    const dir = await createTempDir();
    const config = await loadConfig(dir);
    const app = fastify();
    await app.register(cookie);
    cleanups.push(() => app.close());
    const denied = () => Object.assign(new Error("Invalid passkey"), { statusCode: 401 });
    const passkeys = {
      beginRegistration: async (code: string) => {
        if (code !== "fixture") throw denied();
        return { requestId: "register" };
      },
      finishRegistration: vi.fn(async () => {}),
      beginAuthentication: async () => ({ requestId: "login" }),
      finishAuthentication: vi.fn(async (id: string) => {
        if (id !== "login") throw denied();
      }),
    };
    registerAuthRoutes({
      app,
      config,
      passkeys: passkeys as unknown as PasskeyAuthService,
      authAttemptLimiter: createLoginRateLimiter(2, 60_000),
      routePath: (route) => route,
    });
    const post = (flow: "register" | "login", phase: "options" | "verify", payload = {}) =>
      app.inject({ method: "POST", url: `/api/auth/${flow}/${phase}`, payload });
    const expectSignedIn = (result: Awaited<ReturnType<typeof post>>) => {
      expect(result.statusCode).toBe(200);
      const token = result.cookies.find((item) => item.name === config.cookieName)?.value;
      expect(verifyAuthToken(config.authSecret, token, dir)).toBe(true);
    };

    expect((await post("register", "options", { setupCode: "wrong" })).statusCode).toBe(401);
    expect((await post("register", "options", { setupCode: "fixture" })).statusCode).toBe(200);
    expect((await post("register", "options", { setupCode: "fixture" })).statusCode).toBe(429);
    expect((await post("register", "verify")).statusCode).toBe(400);
    expectSignedIn(await post("register", "verify", { requestId: "register", response: {} }));
    expect(passkeys.finishRegistration).toHaveBeenCalledTimes(1);
    expect((await post("register", "options", { setupCode: "fixture" })).statusCode).toBe(200);
    expect((await post("register", "verify")).statusCode).toBe(400);

    expect((await post("login", "options")).statusCode).toBe(200);
    expect((await post("login", "options")).statusCode).toBe(200);
    expect((await post("login", "options")).statusCode).toBe(429);
    expect((await post("login", "verify", { requestId: "wrong", response: {} })).statusCode).toBe(
      401,
    );
    expectSignedIn(await post("login", "verify", { requestId: "login", response: {} }));
    expect((await post("login", "options")).statusCode).toBe(200);
    expect((await post("login", "verify", { requestId: "wrong", response: {} })).statusCode).toBe(
      401,
    );
  });

  it("enforces 32 KiB bodyLimit and atomic rate-limiting on /api/auth/* routes", async () => {
    const dir = await createTempDir();
    const config = {
      ...(await loadConfig(dir)),
      authSecret: "rate-limit-secret",
      cookieName: "session",
    };
    const app = fastify({ bodyLimit: 100 * 1024 * 1024 });
    await app.register(cookie);
    const gate = Promise.withResolvers<void>();
    const beginRegistration = vi.fn(async () => {
      await gate.promise;
      throw Object.assign(new Error("Invalid setup code"), { statusCode: 401 });
    });
    registerAuthRoutes({
      app,
      config,
      passkeys: { beginRegistration } as unknown as PasskeyAuthService,
      authAttemptLimiter: createLoginRateLimiter(2, 60_000),
      routePath: (route) => route,
    });
    cleanups.push(() => app.close());

    // Oversized body rejected before handler
    const oversized = await app.inject({
      method: "POST",
      url: "/api/auth/register/options",
      payload: { setupCode: "x".repeat(40 * 1024) },
    });
    expect(oversized.statusCode).toBe(413);
    expect(beginRegistration).not.toHaveBeenCalled();

    // Concurrent burst of 4 requests with limit=2: only 2 enter passkeys.beginRegistration
    const pending = Array.from({ length: 4 }, () =>
      app.inject({
        method: "POST",
        url: "/api/auth/register/options",
        payload: { setupCode: "1234-5678" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    const responses = await Promise.all(pending);
    const statuses = responses.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([401, 401, 429, 429]);
    expect(beginRegistration).toHaveBeenCalledTimes(2);
  });
});

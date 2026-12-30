import fs from "node:fs/promises";
import { createOwnerRpcHandler } from "./owner-rpc";
import path from "node:path";
import { createReadStream } from "node:fs";
import fastify from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticFiles from "@fastify/static";
import { loadConfig, resolveBattyDir } from "./config";
import { stateDirPath } from "./options";
import { listWorkspaces } from "./workspaces";
import { PasskeyAuthService, formatSetupCode } from "./passkeys";
import { authCacheScope, draftOwnerScope } from "./auth";
import { TranscriptImages, imagePreview } from "./transcript-images";
import { createLoginRateLimiter } from "./login-rate-limit";
import { registerAuthRoutes } from "./routes/auth";
import { registerApiAuth } from "./routes/api-auth";
import { manifest, renderAppShell } from "./app-shell";
import { createBrowserErrorReporter } from "./browser-errors";
import { registerCronRoutes } from "./routes/cron";
import { publishSystemNotification } from "./system-notification";
import { registerDraftRoutes } from "./routes/drafts";
import { registerSiteRoutes } from "./routes/sites";
import { sendArtifactText } from "./artifact-text";
import { applyFileResponseHeaders } from "./file-response";
import { registerCloudBrowserRoutes } from "./routes/cloud-browser";
import { cloudBrowserAvailable, registerCloudBrowserLauncher } from "./cloud-browser-launcher";
import { Runtime, context } from "./runtime";
import { readMaintenance } from "./maintenance-state";
import { acquireLock } from "./lock";
import { resolveUploadedFile, uploadedPreviewPath } from "./uploads";
import {
  registerRemoteRoutes,
  authenticateNode,
  executeRemoteOwnerOperation,
} from "./routes/remotes";
import { registerReverseRemoteRoutes, registerRpcSocketTransport } from "./routes/reverse-remotes";
import { resolveSentFile } from "./send-files";
import { WebPushService } from "./web-push";
import { logPushFailure } from "./wellbeing";
import { registerPushCompletions } from "./push-completions";
import { observeBreakActivity } from "./break-activity";

const config = await loadConfig(resolveBattyDir());
await fs.mkdir(stateDirPath(config.battyDir), { recursive: true });
const releaseLock = await acquireLock(path.join(stateDirPath(config.battyDir), "runtime.lock"));
if ((await readMaintenance(config.battyDir))?.phase === "offline") {
  console.log(
    "Batty is in maintenance mode. Run batty2 maintenance allow-start before starting it.",
  );
  await releaseLock();
  process.exit(0);
}
const webPush = new WebPushService(config);
await webPush.initialize();
let stopPushCompletions!: () => Promise<void>;
let stopBreakActivity!: () => void;
const runtime = await Runtime.open(config, {
  resume: false,
  beforeStart: (runtime) => {
    stopBreakActivity = observeBreakActivity(runtime, (at) => webPush.wellbeing.message(at));
    stopPushCompletions = registerPushCompletions(runtime, webPush, (error) =>
      logPushFailure("Push completion", error),
    );
  },
});
const transcriptImages = new TranscriptImages(
  path.join(stateDirPath(config.battyDir), "transcript-images"),
  config.baseUrl,
);
const passkeys = new PasskeyAuthService(config.battyDir, config.authSecret);
const setup = await passkeys.initialize();
if (setup)
  console.log(
    `Setup code: ${formatSetupCode(setup.code)} (expires ${new Date(setup.expiresAt).toISOString()})`,
  );
const app = fastify({
  logger: true,
  forceCloseConnections: true,
  routerOptions: { maxParamLength: 256 },
  trustProxy: ["127.0.0.1", "::1"],
  bodyLimit: 100 * 1024 * 1024,
});
await app.register(cookie);
await registerRpcSocketTransport(app);
await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } });
registerApiAuth(app, config, (request, reply) =>
  authenticateNode(request, reply, runtime.remotes.access),
);
const routeContext = {
  app,
  config,
  passkeys,
  authAttemptLimiter: createLoginRateLimiter(),
  routePath: (route: string) => route,
};
registerAuthRoutes(routeContext);
registerRemoteRoutes(app, runtime);
registerReverseRemoteRoutes(app, runtime, (operation, input, rpc) =>
  ownerHandler(operation, input, rpc),
);
const reportBrowserError = createBrowserErrorReporter(
  app,
  path.join(stateDirPath(config.battyDir), "browser-errors.json"),
);
registerCronRoutes(app, runtime.orchestration, (id, text) =>
  publishSystemNotification(runtime.main, id, text),
);
const draftScope = draftOwnerScope(config.authSecret);
await registerDraftRoutes(app, stateDirPath(config.battyDir), draftScope);
registerSiteRoutes(routeContext);
const closeCloudBrowsers = await registerCloudBrowserRoutes(
  app,
  runtime.tools.browserService,
  config.baseUrl,
  config,
);
const browserAvailable = await cloudBrowserAvailable();
registerCloudBrowserLauncher(
  app,
  runtime.tools.browserService,
  config.baseUrl,
  browserAvailable,
  async () => (await listWorkspaces(config)).map((workspace) => workspace.id),
);
runtime.harness.resume();
const buildId =
  process.env.BATTY_BUILD_ID ??
  (
    await fs
      .readFile(path.join(config.selfPath, "BUILD_ID"), "utf8")
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "dev";
        throw error;
      })
  ).trim();
function settingsStatus(authenticated = true) {
  return {
    braveSearchConfigured: Boolean(config.braveSearchKey),
    antigravityEnabled: config.antigravityEnabled !== false,
    cloudBrowserAvailable: browserAvailable,
    defaultProvider: config.defaultProvider,
    defaultModel: config.defaultModel,
    ...(authenticated
      ? {
          memoryFallbackModel: config.memoryFallbackModel,
          memoryFallbackReasoning: runtime.configuredMemoryFallbackEffort(),
          monitoringEnabled: config.monitoringEnabled,
          monitoringFallbackModel: config.monitoringFallbackModel,
          monitoringFallbackReasoning: runtime.configuredMonitoringFallbackEffort(),
          typesafeKeyConfigured: Boolean(process.env.TYPESAFE_API_KEY?.trim()),
        }
      : {}),
    memoryModel: config.memoryModel,
    memoryLanguage: config.memoryLanguage,
    memoryReasoning: runtime.configuredMemoryEffort(),
    defaultThinkingLevel: runtime.configuredEffort(),
    appearance: config.appearance,
    workingHours: config.workingHours,
  };
}
app.get("/healthz", async () => ({ ok: true, mainSessionId: String(runtime.main.id), buildId }));
app.get("/api/maintenance-model", async (request, reply) => {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip))
    return reply.code(403).send({ error: "Model snapshot requires a local request" });
  const agent = await runtime.main.agent(context);
  if (!agent.model) return reply.code(503).send({ error: "Main model is not configured" });
  return {
    provider: agent.model.provider,
    modelId: agent.model.modelId,
    thinkingLevel: agent.thinkingLevel,
  };
});
app.get("/api/version", async (_request, reply) => {
  reply.header("Cache-Control", "no-store");
  return { buildId };
});
app.get("/api/bootstrap", async (request) => ({
  authenticated: request.auth,
  ...(request.auth
    ? {
        ...authCacheScope(config.authSecret, request.cookies[config.cookieName]!),
        draftScope,
        wellbeing: webPush.wellbeing.status(),
      }
    : {}),
  auth: request.auth
    ? await passkeys.getStatus()
    : {
        passkeyCount: 0,
        passkeyLoginAvailable: false,
        registrationOpen: false,
        setupRequired: false,
      },
  providerAuth: request.auth ? runtime.providerAuth.getStatus() : { providers: [] },
  settings: settingsStatus(request.auth),
  buildId,
  workspaceRoots: request.auth ? config.workspacesRoots : [],
  workspaces: request.auth ? await listWorkspaces(config) : [],
  workspaceUiSettings: {},
  workspaceSnapshots: [],
  ...(request.auth ? await runtime.listModels(false) : { models: [] }),
}));
const ownerHandler = createOwnerRpcHandler(runtime, {
  transcriptImages,
  webPush,
  passkeys,
  settingsStatus,
  buildId,
  browserAvailable,
  reportBrowserError,
  logSubmission: (correlationId) => app.log.info({ correlationId }, "Browser submission"),
  remoteOperation: (operation, input) =>
    executeRemoteOwnerOperation(
      runtime,
      operation,
      input as Parameters<typeof executeRemoteOwnerOperation>[2],
    ),
});
app.get<{ Params: { imageId: string }; Querystring: { preview?: string } }>(
  "/api/transcript-images/:imageId",
  async (request, reply) => {
    const file = await transcriptImages.resolve(
      request.params.imageId,
      request.query.preview === "1",
    );
    reply.header("Cache-Control", "no-store");
    applyFileResponseHeaders(reply, {
      mimeType: file.mimeType,
      filename: `${request.params.imageId}.${file.mimeType.split("/")[1]?.replace(/[^a-z0-9]+/gi, "") || "bin"}`,
    });
    return reply.send(createReadStream(file.path));
  },
);
app.get<{
  Params: { sessionId: string; batchId: string; name: string };
  Querystring: { preview?: string; download?: string; text?: string };
}>("/api/uploads/:sessionId/:batchId/:name", async (request, reply) => {
  const file = await resolveUploadedFile(
    config.uploadsDir,
    request.params.sessionId,
    request.params.batchId,
    request.params.name,
  );
  if (request.query.text === "1")
    return sendArtifactText(
      reply,
      { name: request.params.name, mimeType: file.mimeType },
      file.path,
    );
  if (request.query.download === "1") {
    applyFileResponseHeaders(reply, {
      mimeType: file.mimeType,
      filename: path.basename(file.path),
      forceDownload: true,
    });
    return reply.send(createReadStream(file.path));
  }
  if (request.query.preview === "1" && file.mimeType.startsWith("image/"))
    return reply
      .header("X-Content-Type-Options", "nosniff")
      .type("image/webp")
      .header("Cache-Control", "no-store")
      .send(await imagePreview(file.path, uploadedPreviewPath(config.uploadsDir, file.path)));
  applyFileResponseHeaders(reply, {
    mimeType: file.mimeType,
    filename: path.basename(file.path),
  });
  return reply.send(createReadStream(file.path));
});
app.get<{
  Params: { workspaceId: string; sessionId: string; toolCallId: string; fileId: string };
  Querystring: { download?: string; preview?: string; text?: string };
}>("/api/sent-files/:workspaceId/:sessionId/:toolCallId/:fileId", async (request, reply) => {
  const file = await resolveSentFile({
    rootDir: config.sentFilesDir,
    baseUrl: config.baseUrl,
    ...request.params,
  });
  if (request.query.text === "1") return sendArtifactText(reply, file.descriptor, file.storedPath);
  if (request.query.preview === "1" && file.descriptor.kind === "image")
    return reply
      .header("X-Content-Type-Options", "nosniff")
      .type("image/webp")
      .header("Cache-Control", "no-store")
      .send(await imagePreview(file.storedPath));
  applyFileResponseHeaders(reply, {
    mimeType: file.descriptor.mimeType,
    filename: file.descriptor.name,
    forceDownload: Boolean(request.query.download),
  });
  if (file.descriptor.kind === "video")
    return reply.sendFile(path.basename(file.storedPath), path.dirname(file.storedPath), {
      cacheControl: false,
      contentType: false,
    });
  return reply.send(createReadStream(file.storedPath));
});

const template = await fs.readFile(path.join(config.publicDir, "index.html"), "utf8");
const index = () => renderAppShell(template, config.baseUrl, config.appearance);
app.get("/manifest.webmanifest", async (request, reply) =>
  reply
    .type("application/manifest+json")
    .header("Cache-Control", "no-cache")
    .header("Vary", "User-Agent")
    .send(manifest(config.baseUrl, config.appearance, request.headers["user-agent"])),
);
const sendIndex = (reply: import("fastify").FastifyReply) =>
  reply.type("text/html").header("Cache-Control", "no-cache").send(index());
app.get("/index.html", async (_request, reply) => sendIndex(reply));
await app.register(staticFiles, { root: config.publicDir, prefix: "/" });
app.get("/", async (_request, reply) => sendIndex(reply));
app.setNotFoundHandler((request, reply) =>
  request.url.startsWith("/api/") || request.url.startsWith("/assets/batty/")
    ? reply.code(404).send({ error: "Not found" })
    : sendIndex(reply),
);
app.setErrorHandler((error, request, reply) => {
  request.log.error(error);
  const failure = error as Error & { statusCode?: number };
  reply.code(failure.statusCode ?? 500).send({ error: failure.message });
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  const closeWebPush = webPush.close();
  await closeCloudBrowsers();
  await runtime.close();
  stopBreakActivity();
  await stopPushCompletions();
  await closeWebPush;
  await app.close();
  await releaseLock();
  process.exit(0);
}
// WinSW stoparguments asks the parent to checkpoint and exit without killing
// detached shell supervisors or Chromium processes.
app.post("/api/service/stop", async (request, reply) => {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip))
    return reply.code(403).send({ error: "Service stop requires a local request" });
  reply.send({ ok: true });
  setImmediate(() => void shutdown());
});
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
await app.listen({ host: config.host, port: config.port });

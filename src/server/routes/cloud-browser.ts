import { randomUUID } from "node:crypto";
import { Check } from "typebox/value";
import type { FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { WebSocketServer } from "ws";
import type { IncomingMessage } from "node:http";
import type { CloudBrowserControl, CloudBrowserTouch } from "@/shared/cloud-browser";
import type { BrowserService } from "../browser-service";
import { CloudBrowserSocketCommandSchema } from "../browser-schemas";
import { CloudBrowserStreams } from "../cloud-browser-stream";
import { createCloudBrowserSocketWriter } from "../cloud-browser-events";
import { authTokenExpiresAt, onAuthTokenLogout } from "../auth";

type ScrollCommand = Extract<CloudBrowserControl, { action: "scroll" }>;

export async function registerCloudBrowserRoutes(
  app: FastifyInstance,
  browser: BrowserService,
  baseUrl: string,
  auth?: { authSecret: string; cookieName: string; battyDir: string },
): Promise<() => Promise<void>> {
  const sharedServer = app.hasDecorator("websocketServer") ? app.websocketServer : undefined;
  if (!sharedServer)
    await app.register(websocket, { options: { maxPayload: 2048, perMessageDeflate: false } });
  // ws checks maxPayload while decoding frames, before assembling their payload.
  // Keep browser commands at 2048 bytes even when RPC accepts larger JSON values.
  const controls = sharedServer
    ? new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false })
    : undefined;
  const controlRequests = new WeakSet<IncomingMessage>();
  if (sharedServer && controls) {
    const handleUpgrade = sharedServer.handleUpgrade;
    sharedServer.handleUpgrade = function (request, socket, head, callback) {
      if (controlRequests.has(request)) controls.handleUpgrade(request, socket, head, callback);
      else handleUpgrade.call(this, request, socket, head, callback);
    };
    app.addHook("preClose", async () => {
      sharedServer.handleUpgrade = handleUpgrade;
      for (const socket of controls.clients) socket.terminate();
      await new Promise<void>((resolve) => controls.close(() => resolve()));
    });
  }
  const streams = new CloudBrowserStreams(browser);
  const prefix = "/api/cloud-browser/:browserId";
  const selectionError = (
    error: Error & { statusCode?: number; pages?: unknown },
    _request: unknown,
    reply: import("fastify").FastifyReply,
  ) => {
    if (error.statusCode === 409 && error.pages)
      return reply.code(409).send({ error: error.message, pages: error.pages });
    throw error;
  };
  app.get<{ Params: { browserId: string } }>(
    `${prefix}/socket`,
    {
      websocket: true,
      errorHandler: selectionError,
      preValidation: async (request, reply) => {
        const origin = new URL(baseUrl, `${request.protocol}://${request.host}`).origin;
        if (request.headers.origin !== origin)
          return reply.code(403).send({ error: "Same-origin browser control required." });
        await browser.cloudTarget(request.params.browserId);
        if (
          auth &&
          authTokenExpiresAt(auth.authSecret, request.cookies[auth.cookieName], auth.battyDir) ===
            undefined
        )
          return reply.code(401).send({ error: "Authentication required" });
        controlRequests.add(request.raw);
      },
    },
    (socket, request) => {
      const token = auth ? request.cookies[auth.cookieName] : undefined;
      const expiresAt = auth
        ? authTokenExpiresAt(auth.authSecret, token, auth.battyDir)
        : Date.now() + 10 * 60_000;
      if (expiresAt === undefined) {
        socket.close(1001, "Authentication required");
        return;
      }
      const writer = createCloudBrowserSocketWriter(socket);
      let closed = false;
      let unsubscribe: (() => void) | undefined;
      let scrolling = false;
      const touchOwner = randomUUID();
      let touchHeld = false;
      const releaseTouch = async () => {
        if (!touchHeld) return;
        streams.scrolling(request.params.browserId, false);
        touchHeld = false;
        try {
          await browser.cloudReleaseTouch(request.params.browserId, touchOwner);
        } catch (error) {
          request.log.warn({ err: error }, "Cloud browser touch cancellation failed");
        }
      };
      const pendingScroll: Array<ScrollCommand | CloudBrowserTouch> = [];
      let fenceRequestId: number | undefined;
      let fenceQueued = false;
      let lastFenceRequestId = 0;
      const drain = () => {
        if (
          closed ||
          scrolling ||
          pendingScroll.length ||
          fenceQueued ||
          fenceRequestId === undefined
        )
          return;
        const requestId = fenceRequestId;
        fenceQueued = true;
        writer.send("scroll-drained", { requestId }, () => {
          fenceRequestId = undefined;
          fenceQueued = false;
        });
      };
      const fail = (error: unknown) => {
        const { message, statusCode } = error as Error & { statusCode?: number };
        writer.send("browser-error", {
          error: message,
          statusCode,
          pages: (error as { pages?: unknown }).pages,
          retryable:
            !(error as { pages?: unknown }).pages &&
            statusCode !== 410 &&
            statusCode !== 400 &&
            statusCode !== 403 &&
            statusCode !== 504,
        });
      };
      const scroll = async () => {
        if (scrolling) return;
        scrolling = true;
        try {
          while (!closed && pendingScroll.length) {
            const command = pendingScroll.shift()!;
            try {
              if (command.action === "touch") {
                await browser.cloudTouch(request.params.browserId, command, touchOwner);
                // Hold the motion quality across touch pauses and the release fling.
                touchHeld = command.phase === "start" || command.phase === "move";
                streams.scrolling(request.params.browserId, touchHeld);
              } else {
                await browser.cloudScroll(request.params.browserId, command);
                streams.scrolling(request.params.browserId);
              }
            } catch (error) {
              const { message, statusCode } = error as Error & { statusCode?: number };
              if (command.action === "touch") await releaseTouch();
              writer.send("scroll-error", { error: message, statusCode });
            }
          }
        } finally {
          scrolling = false;
          if (closed) await releaseTouch();
          drain();
        }
      };
      socket.on("message", (data, isBinary) => {
        if (closed) return;
        try {
          if (isBinary) throw new Error("Browser commands must be JSON text.");
          const parsed: unknown = JSON.parse(data.toString());
          if (!Check(CloudBrowserSocketCommandSchema, parsed))
            throw new Error("Invalid browser socket command.");
          const command = parsed as
            | ScrollCommand
            | CloudBrowserTouch
            | { action: "ack"; frameId: number }
            | { action: "flush"; requestId: number };
          if (command.action === "ack") writer.acknowledge(command.frameId);
          else if (command.action === "flush") {
            if (fenceRequestId !== undefined || command.requestId <= lastFenceRequestId)
              throw new Error(
                "Browser scroll fences require one outstanding request and increasing request IDs.",
              );
            fenceRequestId = command.requestId;
            lastFenceRequestId = command.requestId;
            drain();
          } else {
            const next = command;
            const last = pendingScroll.at(-1);
            // Only coalesce the same exact anchor; nested and outer scroll targets stay FIFO.
            if (
              last?.action === "scroll" &&
              next.action === "scroll" &&
              last.pageId === next.pageId &&
              last.revision === next.revision &&
              last.x === next.x &&
              last.y === next.y
            ) {
              last.deltaX += next.deltaX;
              last.deltaY += next.deltaY;
            } else if (
              last?.action === "touch" &&
              next.action === "touch" &&
              last.phase === "move" &&
              next.phase === "move" &&
              last.pageId === next.pageId &&
              last.revision === next.revision
            ) {
              pendingScroll[pendingScroll.length - 1] = next;
            } else if (pendingScroll.length < (next.action === "touch" ? 64 : 2))
              pendingScroll.push({ ...next });
            else {
              writer.send("scroll-error", {
                error: "Browser scroll input queue is full. Wait for pending input to finish.",
                statusCode: 409,
              });
              if (next.action === "touch") socket.close(1013, "Browser input queue is full");
              return;
            }
            void scroll();
          }
        } catch (error) {
          fail(Object.assign(error as Error, { statusCode: 400 }));
        }
      });
      let alive = true;
      socket.on("pong", () => {
        alive = true;
      });
      const heartbeat = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      }, 15_000);
      const cleanup = () => {
        if (closed) return;
        closed = true;
        pendingScroll.length = 0;
        fenceRequestId = undefined;
        writer.close();
        unsubscribe?.();
        stopLogout?.();
        // The input loop repeats this after any in-flight start has completed.
        void releaseTouch();
        clearInterval(heartbeat);
        clearTimeout(reauthenticate);
      };
      const close = (reason: string) => {
        cleanup();
        socket.close(1001, reason);
      };
      const stopLogout =
        auth && token
          ? onAuthTokenLogout(auth.authSecret, token, () => close("Signed out"))
          : undefined;
      const reauthenticate = setTimeout(
        () => close("Authentication revalidation"),
        Math.min(expiresAt - Date.now(), 10 * 60_000),
      );
      heartbeat.unref();
      reauthenticate.unref();
      socket.on("close", cleanup);
      socket.on("error", (error) => {
        request.log.warn({ err: error }, "Cloud browser socket failed");
        socket.terminate();
      });
      void streams
        .subscribe(request.params.browserId, writer.send)
        .then((stop) => {
          if (closed) stop();
          else unsubscribe = stop;
        })
        .catch(fail);
    },
  );
  return () => streams.close();
}

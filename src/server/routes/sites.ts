import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import { appBasePath } from "../app-shell";
import { SITE_CLIENT_SCRIPT, SITE_POPOVER_PATH } from "@/shared/site-functions";
import { executeSiteFunction } from "../site-functions";
import { closeSiteFunctionRuntime } from "../site-isolation";
import { resolveSiteFile } from "../sites";
import type { RouteContext } from "./context";

export function registerSiteRoutes({
  app,
  config,
  routePath,
}: Pick<RouteContext, "app" | "config" | "routePath">): void {
  app.addHook("onClose", closeSiteFunctionRuntime);
  app.get(routePath("/site-runtime.js"), async (_request, reply) => {
    return reply
      .header("Access-Control-Allow-Origin", "*")
      .type("application/javascript")
      .send(SITE_CLIENT_SCRIPT);
  });
  app.post<{ Params: { siteId: string; name: string }; Body: { input?: unknown } }>(
    routePath("/api/sites/:siteId/functions/:name"),
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      if (!request.auth) return reply.code(401).send({ error: "Authentication required" });
      if (request.headers.origin !== `${request.protocol}://${request.host}`)
        return reply.code(403).send({ error: "Same-origin required" });
      return {
        value: await executeSiteFunction(
          config.sitesDir,
          request.params.siteId,
          request.params.name,
          request.body?.input,
        ),
      };
    },
  );

  function publicPath(requestPath: string): string {
    return `${appBasePath(config.baseUrl)}${requestPath.slice(1)}`;
  }

  function encodeSitePath(requestPath: string): string {
    return requestPath.split("/").map(encodeURIComponent).join("/");
  }

  function capabilityUrl(siteId: string, accessToken: string, requestPath: string): string {
    return `${publicPath("/site-preview")}/${encodeURIComponent(siteId)}/${encodeURIComponent(accessToken)}/${encodeSitePath(requestPath)}`;
  }

  async function serveSite(
    request: FastifyRequest,
    reply: FastifyReply,
    siteId: string,
    requestPath: string,
    capabilityToken?: string,
    popoverPath?: string,
  ) {
    const resolved = await resolveSiteFile(config.sitesDir, config.baseUrl, siteId, requestPath);
    const hasCapability = capabilityToken === resolved.accessToken;
    if (capabilityToken !== undefined && !hasCapability) {
      return reply.code(401).send({ error: "Authentication required" });
    }
    if (!resolved.descriptor.public && !request.auth && !hasCapability) {
      if (request.headers.accept?.includes("text/html")) {
        const loginUrl = `${publicPath("/login")}?returnTo=${encodeURIComponent(publicPath(request.url))}`;
        return reply.redirect(loginUrl);
      }
      return reply.code(401).send({ error: "Authentication required" });
    }
    if (!resolved.descriptor.public && request.auth && !hasCapability) {
      const queryIndex = request.url.indexOf("?");
      const query = queryIndex === -1 ? "" : request.url.slice(queryIndex);
      const destination = popoverPath
        ? `${popoverPath}/${resolved.accessToken}/${encodeSitePath(requestPath)}`
        : capabilityUrl(siteId, resolved.accessToken, requestPath);
      return reply.redirect(destination + query);
    }

    const stats = await fs.stat(resolved.filePath);
    reply.header("Cache-Control", "no-store");
    reply.header("Content-Type", resolved.mimeType);
    reply.header("Content-Length", String(stats.size));
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header(
      "Content-Security-Policy",
      "sandbox allow-downloads allow-forms allow-modals allow-popups allow-scripts",
    );
    return reply.send(createReadStream(resolved.filePath));
  }

  function withTrailingSlash(requestUrl: string): string {
    const queryIndex = requestUrl.indexOf("?");
    if (queryIndex === -1) return `${publicPath(requestUrl)}/`;
    return `${publicPath(requestUrl.slice(0, queryIndex))}/${requestUrl.slice(queryIndex)}`;
  }

  app.get<{ Params: { siteId: string } }>(routePath("/sites/:siteId"), (request, reply) =>
    reply.redirect(withTrailingSlash(request.url)),
  );
  app.get<{ Params: { siteId: string; "*": string } }>(
    routePath("/sites/:siteId/*"),
    (request, reply) => serveSite(request, reply, request.params.siteId, request.params["*"]),
  );

  app.get<{ Params: { siteId: string; nonce: string; access: string; "*": string } }>(
    routePath(`/${SITE_POPOVER_PATH}/:siteId/:nonce/:access/*`),
    (request, reply) => {
      const { siteId, nonce, access, "*": requestPath } = request.params;
      if (!/^[0-9a-f]{32}$/.test(nonce)) return reply.code(404).send({ error: "Site not found" });
      reply.header("Referrer-Policy", "no-referrer").header("Cache-Control", "no-store");
      const popoverPath = publicPath(
        `/${SITE_POPOVER_PATH}/${encodeURIComponent(siteId)}/${nonce}`,
      );
      return serveSite(
        request,
        reply,
        siteId,
        requestPath,
        access === "entry" ? undefined : access,
        popoverPath,
      );
    },
  );
  app.get<{ Params: { siteId: string; accessToken: string } }>(
    routePath("/site-preview/:siteId/:accessToken"),
    (request, reply) => reply.redirect(withTrailingSlash(request.url)),
  );
  app.get<{ Params: { siteId: string; accessToken: string } }>(
    routePath("/site-preview/:siteId/:accessToken/"),
    (request, reply) =>
      serveSite(request, reply, request.params.siteId, "", request.params.accessToken),
  );
  app.get<{ Params: { siteId: string; accessToken: string; "*": string } }>(
    routePath("/site-preview/:siteId/:accessToken/*"),
    (request, reply) =>
      serveSite(
        request,
        reply,
        request.params.siteId,
        request.params["*"],
        request.params.accessToken,
      ),
  );
}

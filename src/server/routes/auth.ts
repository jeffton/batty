import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { createAuthToken, revokeAuthToken } from "../auth";
import type { RouteContext } from "./context";

const AUTH_ROUTE_BODY_LIMIT = 32 * 1024;

export function requestOrigin(request: FastifyRequest): string {
  return new URL(`${request.protocol}://${request.host}`).origin;
}

export function requestRpId(request: FastifyRequest): string {
  return new URL(requestOrigin(request)).hostname;
}

function authRateLimitKey(
  request: FastifyRequest,
  flow: "login-options" | "login" | "register-options" | "register-verify",
): string {
  return `${flow}:${request.ip}`;
}

type LoginContext = Omit<RouteContext, "config"> & {
  config: Pick<RouteContext["config"], "authSecret" | "cookieName" | "baseUrl">;
};

function setAuthCookie(context: LoginContext, request: FastifyRequest, reply: FastifyReply): void {
  reply.setCookie(context.config.cookieName, createAuthToken(context.config.authSecret), {
    httpOnly: true,
    sameSite: "lax",
    path: context.config.baseUrl,
    secure: request.protocol === "https",
    maxAge: 60 * 60 * 24 * 30,
  });
}

export function registerLoginRoutes(context: LoginContext): void {
  const { app, passkeys, authAttemptLimiter, routePath } = context;

  app.post(
    routePath("/api/auth/login/options"),
    { bodyLimit: AUTH_ROUTE_BODY_LIMIT },
    async (request, reply) => {
      const rateLimitKey = authRateLimitKey(request, "login-options");
      if (!authAttemptLimiter.consume(rateLimitKey)) {
        reply.code(429).send({ error: "Too many sign-in attempts. Try again in a minute." });
        return;
      }
      return passkeys.beginAuthentication(requestOrigin(request), requestRpId(request));
    },
  );

  app.post<{ Body: { requestId?: string; response?: AuthenticationResponseJSON } }>(
    routePath("/api/auth/login/verify"),
    { bodyLimit: AUTH_ROUTE_BODY_LIMIT },
    async (request, reply) => {
      const rateLimitKey = authRateLimitKey(request, "login");
      if (!authAttemptLimiter.consume(rateLimitKey)) {
        reply.code(429).send({ error: "Too many sign-in attempts. Try again in a minute." });
        return;
      }
      if (!request.body?.requestId || !request.body.response) {
        reply.code(400).send({ error: "Missing passkey sign-in response" });
        return;
      }

      await passkeys.finishAuthentication(
        request.body.requestId,
        request.body.response,
        requestOrigin(request),
        requestRpId(request),
      );

      authAttemptLimiter.reset(rateLimitKey);
      authAttemptLimiter.reset(authRateLimitKey(request, "login-options"));
      setAuthCookie(context, request, reply);
      reply.send({ ok: true });
    },
  );
}

export function registerAuthRoutes(context: RouteContext): void {
  registerLoginRoutes(context);
  const { app, passkeys, authAttemptLimiter, routePath, config } = context;

  app.post<{ Body: { setupCode?: string } }>(
    routePath("/api/auth/register/options"),
    { bodyLimit: AUTH_ROUTE_BODY_LIMIT },
    async (request, reply) => {
      const rateLimitKey = authRateLimitKey(request, "register-options");
      if (!authAttemptLimiter.consume(rateLimitKey)) {
        reply.code(429).send({ error: "Too many setup code attempts. Try again in a minute." });
        return;
      }
      if (!request.body?.setupCode) {
        reply.code(400).send({ error: "Missing setup code" });
        return;
      }

      return await passkeys.beginRegistration(
        request.body.setupCode,
        requestOrigin(request),
        requestRpId(request),
      );
    },
  );

  app.post<{ Body: { requestId?: string; response?: RegistrationResponseJSON } }>(
    routePath("/api/auth/register/verify"),
    { bodyLimit: AUTH_ROUTE_BODY_LIMIT },
    async (request, reply) => {
      const rateLimitKey = authRateLimitKey(request, "register-verify");
      if (!authAttemptLimiter.consume(rateLimitKey)) {
        reply.code(429).send({ error: "Too many setup code attempts. Try again in a minute." });
        return;
      }
      if (!request.body?.requestId || !request.body.response) {
        reply.code(400).send({ error: "Missing passkey registration response" });
        return;
      }

      await passkeys.finishRegistration(
        request.body.requestId,
        request.body.response,
        requestOrigin(request),
        requestRpId(request),
      );

      authAttemptLimiter.reset(rateLimitKey);
      authAttemptLimiter.reset(authRateLimitKey(request, "register-options"));
      setAuthCookie(context, request, reply);
      reply.send({ ok: true });
    },
  );

  app.post(
    routePath("/api/logout"),
    { bodyLimit: AUTH_ROUTE_BODY_LIMIT },
    async (request, reply) => {
      if (request.headers.origin !== requestOrigin(request))
        return reply.code(403).send({ error: "Same-origin logout required" });
      revokeAuthToken(config.authSecret, request.cookies[config.cookieName], config.battyDir);
      reply.clearCookie(config.cookieName, { path: config.baseUrl });
      reply.send({ ok: true });
    },
  );
}

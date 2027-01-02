// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { MiddlewareHandler } from "hono";

import { matchedRoutes } from "hono/route";
import { notFound } from "./http-utils.ts";

/**
 * Who may reach a route. `owner-scoped` needs a runtime or administrator credential, `admin-only` needs the
 * administrator token, `app-only` needs an app key,
 * `public` needs none, and `disabled` answers 404 to everyone. A class only says who is let in:
 * a route that touches owner records also reads one owner with `readRequestOwner`.
 */
export type RouteClass = "public" | "owner-scoped" | "app-only" | "admin-only" | "disabled";

/**
 * The class of every HTTP and MCP route on the application, keyed by method and registered path.
 * A route that is not listed here is refused. `auth.ts` enforces the credentials; the gate below enforces
 * `disabled` and the refusal of unlisted routes.
 */
export const routeClasses: ReadonlyMap<string, RouteClass> = new Map<string, RouteClass>([
  ["GET /health", "public"],
  ["GET /oauth/callback", "public"],
  ["GET /oauth/link", "public"],
  ["POST /oauth/link", "public"],
  ["POST /oauth/link/slack", "public"],
  ["GET /oauth/link/slack/callback", "public"],

  ["GET /v1/health", "owner-scoped"],
  ["GET /v1/providers", "owner-scoped"],
  ["GET /v1/actions", "owner-scoped"],
  ["GET /v1/actions/search", "owner-scoped"],
  ["GET /v1/actions/:actionId", "owner-scoped"],
  ["POST /v1/actions/:actionId", "owner-scoped"],
  ["POST /v1/proxy/:service", "owner-scoped"],
  ["GET /v1/apps", "owner-scoped"],
  ["GET /v1/apps/authenticated", "owner-scoped"],
  ["GET /v1/apps/services/:service", "owner-scoped"],
  ["POST /mcp", "owner-scoped"],
  ["GET /mcp", "owner-scoped"],
  ["DELETE /mcp", "owner-scoped"],
  ["GET /mcp/tools", "owner-scoped"],
  ["GET /api/files/:fileId", "owner-scoped"],

  ["POST /v1/approval-links", "app-only"],

  ["GET /v1/providers/:service/setup", "admin-only"],
  ["GET /v1/connections", "admin-only"],
  ["GET /v1/connections/by-id/:appId", "admin-only"],
  ["GET /v1/connection-requests/:connectionRequestId", "admin-only"],
  ["POST /v1/connections/:service/connect", "admin-only"],
  ["POST /v1/connections/:service/connect/api-key", "admin-only"],
  ["POST /v1/connections/:service/connect/custom-credential", "admin-only"],
  ["POST /v1/connections/by-id/:appId/connect", "admin-only"],
  ["POST /v1/connections/by-id/:appId/connect/api-key", "admin-only"],
  ["POST /v1/connections/by-id/:appId/connect/custom-credential", "admin-only"],
  ["GET /openapi.json", "admin-only"],
  ["GET /docs", "admin-only"],
  ["GET /api/providers", "admin-only"],
  ["GET /api/providers/:service", "admin-only"],
  ["GET /api/actions", "admin-only"],
  ["GET /api/actions/search", "admin-only"],
  ["GET /api/actions/:actionId/agent.md", "admin-only"],
  ["GET /api/actions/:actionId", "admin-only"],
  ["GET /api/runs", "admin-only"],
  ["GET /api/runs/:id", "admin-only"],
  ["POST /api/files", "admin-only"],
  ["DELETE /api/files/:fileId", "admin-only"],
  ["GET /api/runtime-tokens", "admin-only"],
  ["POST /api/runtime-tokens", "admin-only"],
  ["PUT /api/runtime-tokens/:id", "admin-only"],
  ["DELETE /api/runtime-tokens/:id", "admin-only"],
  ["GET /api/runtime-policy", "admin-only"],
  ["PUT /api/runtime-policy", "admin-only"],
  ["GET /api/connections", "admin-only"],
  ["PUT /api/connections/:service", "admin-only"],
  ["DELETE /api/connections/:service", "admin-only"],
  ["GET /api/oauth/configs", "admin-only"],
  ["PUT /api/oauth/configs/:service", "admin-only"],
  ["DELETE /api/oauth/configs/:service", "admin-only"],
  ["POST /api/oauth/connection-requests", "admin-only"],
  ["POST /api/oauth/authorizations", "admin-only"],
  ["POST /api/oauth/private-links", "admin-only"],
  ["POST /api/oauth/approval-pages", "admin-only"],
  ["GET /api/client-apps", "admin-only"],
  ["POST /api/client-apps", "admin-only"],
  ["DELETE /api/client-apps/:id", "admin-only"],
  ["GET /api/app-approvals", "admin-only"],
  ["DELETE /api/app-approvals/:id", "admin-only"],

  // Console sign-in, which only the disabled web console uses.
  ["GET /api/auth/session", "disabled"],
  ["POST /api/auth/logout", "disabled"],
  // Inbound event verification, unused; it has its own token, neither the administrator nor a runtime one.
  ["POST /v1/providers/slackbot/events/verify", "disabled"],
  ["POST /v1/providers/microsoft_teams_bot/events/verify", "disabled"],
  // Marketplace.
  ["GET /api/marketplace", "disabled"],
  ["GET /api/marketplace/discovery", "disabled"],
  ["PUT /api/marketplace", "disabled"],
  ["PATCH /api/marketplace", "disabled"],
  ["DELETE /api/marketplace", "disabled"],
  ["GET /api/provider-preferences", "disabled"],
  ["PATCH /api/provider-preferences/:service", "disabled"],
  // SaaS.
  ["GET /api/oauth/managed-project", "disabled"],
  ["PUT /api/oauth/managed-project", "disabled"],
  ["DELETE /api/oauth/managed-project", "disabled"],
  ["GET /api/oauth/managed-project/provider-configs", "disabled"],
  ["GET /api/oauth/sources/:service", "disabled"],
  ["PUT /api/oauth/sources/:service", "disabled"],
  ["GET /oauth/saas/complete", "disabled"],
  ["POST /api/oauth/connection-requests/:id/sync", "disabled"],
  // Triggers.
  ["GET /v1/providers/:service/trigger-permissions", "disabled"],
  ["POST /v1/providers/:service/triggers/:triggerId/execute", "disabled"],
  ["GET /api/trigger-subscriptions", "disabled"],
  ["POST /api/trigger-subscriptions/:id/cancel", "disabled"],
  ["POST /api/trigger-subscriptions/:id/abandon", "disabled"],
]);

/**
 * Routes the Cloudflare MCP OAuth provider answers in front of the application, only when `OAUTH_KV` is bound.
 * All are public by the OAuth protocol; approving a client on the authorize page needs the administrator token.
 */
export const mcpOAuthPaths = {
  authorize: "/oauth/mcp/authorize",
  token: "/oauth/mcp/token",
  register: "/oauth/mcp/register",
  authorizationServerMetadata: "/.well-known/oauth-authorization-server",
  protectedResourceMetadata: "/.well-known/oauth-protected-resource",
} as const;

/** The class of each of those paths. The key type makes a new path without a class a compile error. */
export const mcpOAuthRouteClasses: Record<keyof typeof mcpOAuthPaths, RouteClass> = {
  authorize: "public",
  token: "public",
  register: "public",
  authorizationServerMetadata: "public",
  protectedResourceMetadata: "public",
};

export interface RouteClassGateOptions {
  /** Serve `disabled` routes and the console fallback. Off in every deployment; upstream tests turn it on. */
  mountDisabledRoutes?: boolean;
}

/** Answer 404, before authentication, for any route that is disabled or has no class. */
export function createRouteClassGate({ mountDisabledRoutes = false }: RouteClassGateOptions = {}): MiddlewareHandler {
  return async (context, next) => {
    // Middleware and catch-all handlers are registered as ALL; the first other match is the route that answers.
    const route = matchedRoutes(context).find((match) => match.method !== "ALL");
    const routeClass = route && routeClasses.get(`${route.method} ${route.path}`);
    const served = route
      ? routeClass !== undefined && (routeClass !== "disabled" || mountDisabledRoutes)
      : mountDisabledRoutes;
    if (!served) {
      return notFound(context);
    }
    await next();
  };
}

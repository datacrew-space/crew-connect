// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { ClientApp } from "../storage/client-app-store.ts";
import type { RuntimeGrant } from "../storage/runtime-token-service.ts";
import type { RuntimeJwtVerifier } from "./runtime-jwt.ts";
import type { Context, MiddlewareHandler } from "hono";

import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { appKeyPrefix } from "../client-apps/client-app-service.ts";
import { isConsoleShellRequest } from "./console-paths.ts";
import { jsonError } from "./http-utils.ts";
import { writeRuntimeFailure } from "./runtime-api.ts";

const bearerScheme = "bearer";
const authCookieName = "oomol_connect_admin_session";
const authCookieVersion = "v1";
const authCookieMaxAgeSeconds = 2_592_000;
const authCookieMaxAgeMs = authCookieMaxAgeSeconds * 1000;

/**
 * Optional API authentication for HTTP, web console, and MCP callers.
 */
export interface LocalAuthOptions {
  adminToken?: string;
  runtimeToken?: string;
  /** Keep runtime endpoints protected even when the last stored token is revoked. */
  requireRuntimeAuth?: boolean;
  hasRuntimeTokens?(): Promise<boolean>;
  resolveRuntimeToken?(token: string): Promise<RuntimeGrant | undefined>;
  resolveAppKey?(key: string): Promise<ClientApp | undefined>;
  verifyRuntimeJwt?: RuntimeJwtVerifier;
}

export interface LocalAuthSession {
  adminAuthConfigured: boolean;
  authenticated: boolean;
}

type AuthScope = "admin" | "runtime";

const adminBearerRequests = new WeakSet<Request>();

export function hasAdminBearer(context: Context): boolean {
  return adminBearerRequests.has(context.req.raw);
}

const adminRequests = new WeakSet<Request>();

/**
 * Whether this request holds administrator authority, which lets it name the owner it acts for.
 * That is the admin credential where one is configured. Without one, it is any caller of an admin
 * route, and any caller at all while no runtime credential is enforced either.
 */
export function isAdminRequest(context: Context): boolean {
  return adminRequests.has(context.req.raw);
}

const runtimeGrants = new WeakMap<Request, RuntimeGrant>();

export function readRuntimeGrant(context: Context): RuntimeGrant | undefined {
  return runtimeGrants.get(context.req.raw);
}

const appCallers = new WeakMap<Request, ClientApp>();

/** The app whose key made this request. */
export function readAppCaller(context: Context): ClientApp | undefined {
  return appCallers.get(context.req.raw);
}

/** The whole of what an app key reaches: running an action and asking for its own approval. */
function isAppPath(path: string, method: string): boolean {
  return method === "POST" && (path === "/v1/approval-links" || /^\/v1\/actions\/[^/]+$/.test(path));
}

export function createLocalAuthMiddleware(options: LocalAuthOptions): MiddlewareHandler {
  const adminToken = normalizeToken(options.adminToken);
  const runtimeToken = normalizeToken(options.runtimeToken);
  if (
    !adminToken &&
    !runtimeToken &&
    !options.requireRuntimeAuth &&
    !options.hasRuntimeTokens &&
    !options.resolveRuntimeToken &&
    !options.resolveAppKey &&
    !options.verifyRuntimeJwt
  ) {
    return async (context, next) => {
      adminRequests.add(context.req.raw);
      await next();
    };
  }

  return async (context, next) => {
    const scope = readAuthScope(context.req.path, context.req.method);
    if (isPublicPath(context.req.path, context.req.method)) {
      await next();
      return;
    }

    // An app key is never any other credential: it reaches its two routes and nothing else.
    const bearer = readBearerToken(context);
    if (bearer?.startsWith(appKeyPrefix)) {
      const app = await options.resolveAppKey?.(bearer);
      if (app) {
        if (!isAppPath(context.req.path, context.req.method)) {
          return writeRuntimeFailure(context, {
            status: 403,
            errorCode: "forbidden",
            message: "An app key cannot use this route.",
          });
        }
        appCallers.set(context.req.raw, app);
        await next();
        return;
      }
    }

    if (
      isConnectionManagementPath(context.req.path) &&
      !adminToken &&
      (runtimeToken ||
        options.verifyRuntimeJwt ||
        (options.hasRuntimeTokens ? await options.hasRuntimeTokens() : options.resolveRuntimeToken !== undefined))
    ) {
      return writeRuntimeFailure(context, {
        status: 403,
        errorCode: "forbidden",
        message: "Configure an admin token to manage connections.",
      });
    }
    if (adminToken && matchesConfiguredToken(context, adminToken)) adminBearerRequests.add(context.req.raw);
    if (await hasValidToken(context, options, scope)) {
      if (await isAdminCaller(context, options, scope)) adminRequests.add(context.req.raw);
      if (scope === "admin") {
        await installAdminCookieForBearer(context, options);
      }
      await next();
      return;
    }

    // Admin elevation, for action runs and transit file reads, is only available when an admin token is
    // configured. Without that, a missing admin token must not open POST
    // /v1/actions/* while runtime tokens/JWT are otherwise enforcing auth.
    if (
      canUseAdminAuth(context.req.path, context.req.method) &&
      normalizeToken(options.adminToken) &&
      (await hasValidToken(context, options, "admin"))
    ) {
      adminRequests.add(context.req.raw);
      await installAdminCookieForBearer(context, options);
      await next();
      return;
    }

    if (isConnectionManagementPath(context.req.path)) {
      return writeRuntimeFailure(context, {
        status: 401,
        errorCode: "unauthorized",
        message: "A valid administrator bearer token is required.",
      });
    }
    if (context.req.path.startsWith("/v1/")) {
      return writeRuntimeFailure(context, {
        status: 401,
        errorCode: "unauthorized",
        message: "A valid local bearer token is required.",
      });
    }
    return jsonError(context, 401, "unauthorized", "A valid local bearer token is required.");
  };
}

async function installLocalAuthCookie(context: Context, options: LocalAuthOptions): Promise<void> {
  const token = normalizeToken(options.adminToken);
  if (!token) {
    return;
  }

  setCookie(context, authCookieName, await createAuthCookieValue(token), {
    httpOnly: true,
    maxAge: authCookieMaxAgeSeconds,
    sameSite: "Strict",
    secure: context.req.url.startsWith("https://"),
    path: "/",
  });
}

function isPublicPath(path: string, method: string): boolean {
  return (
    path === "/health" ||
    (method === "GET" && path === "/oauth/saas/complete") ||
    path === "/oauth/callback" ||
    // The private link page: the signed link in the request is its credential.
    ((method === "GET" || method === "POST") && path === "/oauth/link") ||
    (method === "POST" && path === "/oauth/link/slack") ||
    (method === "GET" && path === "/oauth/link/slack/callback") ||
    path.startsWith("/oauth/callback/") ||
    (method === "GET" && path === "/api/auth/session") ||
    (method === "POST" && path === "/api/auth/logout") ||
    // This route performs its own dedicated bearer check; the global admin/runtime
    // middleware must not require a different token.
    (method === "POST" && path === "/v1/providers/slackbot/events/verify") ||
    (method === "POST" && path === "/v1/providers/microsoft_teams_bot/events/verify") ||
    isConsoleShellRequest(path, method)
  );
}

export async function readLocalAuthSession(context: Context, options: LocalAuthOptions): Promise<LocalAuthSession> {
  const adminToken = normalizeToken(options.adminToken);
  if (!adminToken) {
    return { adminAuthConfigured: false, authenticated: true };
  }

  const authenticated = await hasRequestToken(context, adminToken);
  if (authenticated) {
    await installAdminCookieForBearer(context, options);
  }

  return {
    adminAuthConfigured: true,
    authenticated,
  };
}

export function clearLocalAuthCookie(context: Context): void {
  deleteCookie(context, authCookieName, {
    httpOnly: true,
    sameSite: "Strict",
    secure: context.req.url.startsWith("https://"),
    path: "/",
  });
}

async function installAdminCookieForBearer(context: Context, options: LocalAuthOptions): Promise<void> {
  const token = normalizeToken(options.adminToken);
  if (token && matchesConfiguredToken(context, token)) {
    await installLocalAuthCookie(context, options);
  }
}

async function hasValidToken(context: Context, options: LocalAuthOptions, scope: AuthScope): Promise<boolean> {
  const token = tokenForScope(options, scope);
  if (!token) {
    if (scope === "admin") {
      return true;
    }
    const hasRuntimeTokens = options.hasRuntimeTokens
      ? await options.hasRuntimeTokens()
      : options.resolveRuntimeToken !== undefined;
    if (!options.requireRuntimeAuth && !hasRuntimeTokens && !options.verifyRuntimeJwt) {
      return true;
    }
    return hasValidRuntimeToken(context, options);
  }

  if (await hasRequestToken(context, token)) {
    return true;
  }

  return scope === "runtime" ? await hasValidRuntimeToken(context, options) : false;
}

async function isAdminCaller(context: Context, options: LocalAuthOptions, scope: AuthScope): Promise<boolean> {
  const adminToken = normalizeToken(options.adminToken);
  if (adminToken) return await hasRequestToken(context, adminToken);
  if (scope === "admin") return true;
  if (normalizeToken(options.runtimeToken) || options.requireRuntimeAuth || options.verifyRuntimeJwt) return false;
  return !(options.hasRuntimeTokens ? await options.hasRuntimeTokens() : options.resolveRuntimeToken !== undefined);
}

async function hasRequestToken(context: Context, token: string): Promise<boolean> {
  if (context.req.header("authorization") !== undefined) return matchesConfiguredToken(context, token);
  return await hasValidAuthCookie(context, token);
}

async function hasValidAuthCookie(context: Context, token: string): Promise<boolean> {
  const cookie = getCookie(context, authCookieName);
  if (!cookie) {
    return false;
  }

  const [version, issuedAt, nonce, signature, ...extra] = cookie.split(".");
  if (version !== authCookieVersion || !issuedAt || !nonce || !signature || extra.length > 0) {
    return false;
  }

  const issuedAtMs = Number(issuedAt);
  if (!Number.isFinite(issuedAtMs) || issuedAtMs > Date.now() || Date.now() - issuedAtMs > authCookieMaxAgeMs) {
    return false;
  }

  const payload = `${version}.${issuedAt}.${nonce}`;
  return constantTimeEqual(signature, await signAuthCookiePayload(payload, token));
}

async function createAuthCookieValue(token: string): Promise<string> {
  const payload = `${authCookieVersion}.${Date.now()}.${base64Url(crypto.getRandomValues(new Uint8Array(16)))}`;
  return `${payload}.${await signAuthCookiePayload(payload, token)}`;
}

async function signAuthCookiePayload(payload: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", utf8(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64Url(await crypto.subtle.sign("HMAC", key, utf8(payload)));
}

function utf8(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer as ArrayBuffer;
}

function base64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(bytes).toString("base64url");
}

// Deployment secrets (`OOMOL_CONNECT_ADMIN_TOKEN` / `OOMOL_CONNECT_RUNTIME_TOKEN`) are long-lived,
// so the credential is compared in constant time instead of with `===`, which short-circuits on the
// first differing character and leaks how much of the token an attacker already guessed. Stored
// runtime tokens already get the same treatment through `timingSafeEqual` on their hashes.
function matchesConfiguredToken(context: Context, token: string): boolean {
  return constantTimeEqual(readBearerCredential(context), token);
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function normalizeToken(token: string | undefined): string | undefined {
  const value = token?.trim();
  return value ? value : undefined;
}

function isTransitFileRead(path: string, method: string): boolean {
  return (method === "GET" || method === "HEAD") && path.startsWith("/api/files/");
}

function readAuthScope(path: string, method: string): AuthScope {
  if (isConnectionManagementPath(path)) return "admin";
  if (isTransitFileRead(path, method)) return "runtime";
  return path === "/mcp" || path.startsWith("/mcp/") || path === "/v1" || path.startsWith("/v1/") ? "runtime" : "admin";
}

function canUseAdminAuth(path: string, method: string): boolean {
  return isTransitFileRead(path, method) || (method === "POST" && /^\/v1\/actions\/[^/]+$/.test(path));
}

function tokenForScope(options: LocalAuthOptions, scope: AuthScope): string | undefined {
  const adminToken = normalizeToken(options.adminToken);
  const runtimeToken = normalizeToken(options.runtimeToken);
  return scope === "runtime" ? runtimeToken : adminToken;
}

async function hasValidRuntimeToken(context: Context, options: LocalAuthOptions): Promise<boolean> {
  const token = readBearerToken(context);
  if (!token) {
    return false;
  }
  const grant = await options.resolveRuntimeToken?.(token);
  if (grant) {
    runtimeGrants.set(context.req.raw, grant);
    return true;
  }
  return await (options.verifyRuntimeJwt?.(token) ?? false);
}

function readBearerToken(context: Context): string | undefined {
  return normalizeToken(readBearerCredential(context));
}

/**
 * Bearer credential exactly as sent, so configured tokens still require a byte-for-byte match.
 *
 * Authentication schemes are case-insensitive (RFC 9110), so `bearer` and `BEARER` are accepted;
 * only the credentials stay case-sensitive.
 */
function readBearerCredential(context: Context): string {
  const authorization = context.req.header("authorization") ?? "";
  const separator = authorization.indexOf(" ");
  if (separator < 0 || authorization.slice(0, separator).toLowerCase() !== bearerScheme) {
    return "";
  }

  return authorization.slice(separator + 1);
}

function isConnectionManagementPath(path: string): boolean {
  return (
    /^\/v1\/providers\/[^/]+\/setup$/.test(path) ||
    path === "/v1/connections" ||
    path.startsWith("/v1/connections/") ||
    path.startsWith("/v1/connection-requests/") ||
    path === "/api/oauth/private-links" ||
    path === "/api/oauth/approval-pages" ||
    path === "/api/client-apps" ||
    path.startsWith("/api/client-apps/") ||
    path === "/api/app-approvals" ||
    path.startsWith("/api/app-approvals/") ||
    path === "/api/oauth/connection-requests" ||
    path.startsWith("/api/oauth/connection-requests/")
  );
}

// Added for crew-connect. See NOTICE.md.
import type { RuntimeLogger } from "../../core/types.ts";
import type { OAuthFlowService } from "../../oauth/oauth-flow-service.ts";
import type { LinkCookie, PrivateLinkService, PrivateLinkView } from "../../oauth/private-link-service.ts";
import type { Context, MiddlewareHandler } from "hono";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createHash, randomBytes } from "node:crypto";
import { ConnectionError } from "../../connection-error.ts";
import { optionalString, requiredRawString, requiredStringArray } from "../../core/cast.ts";
import { OAuthClientConfigError } from "../../oauth/oauth-client-config-service.ts";
import { OAuthFlowError } from "../../oauth/oauth-flow-service.ts";
import { PrivateLinkError } from "../../oauth/private-link-service.ts";
import { ProviderDispatchRequestError } from "../../providers/provider-runtime.ts";
import { ClientAppError } from "../client-apps/client-app-service.ts";
import { readAppCaller } from "./auth.ts";
import { HttpRequestError, jsonError, readJsonBody } from "./http-utils.ts";
import { renderOAuthCompletionPage } from "./oauth-completion-page.ts";
import {
  renderApprovalsPage,
  renderApprovedPage,
  renderApprovePage,
  renderMoveOnPage,
  renderPrivateLinkPage,
  renderPrivateLinkRefusal,
  renderSlackSignInPage,
} from "./private-link-page.ts";

/** More than any link, so an anonymous caller cannot make the server read more. */
const maxFormBytes = 16_384;

/** Matches how long the pending sign-in lives. */
const cookieMaxAgeSeconds = 600;

/** Matches how long a link lives. */
const pageCookieMaxAgeSeconds = 900;

const browserSecretPattern = /^[A-Za-z0-9_-]{43}$/;

export interface PrivateLinkRoutesOptions {
  privateLinks: PrivateLinkService;
  logger?: RuntimeLogger;
}

/** Making a private link (administrator) and the pages it opens (public). */
export function createPrivateLinkRoutes({ privateLinks, logger }: PrivateLinkRoutesOptions): Hono {
  const app = new Hono();

  app.post("/api/oauth/private-links", async (context) => {
    const body = await readJsonBody(context);
    const read = (name: string): string => requiredRawString(body[name], name, invalid);
    return answerLink(context, () =>
      privateLinks.create({
        workspaceId: read("workspaceId"),
        userId: read("userId"),
        service: read("service"),
        connectionName: read("connectionName"),
        scopes: requiredStringArray(body.scopes, "scopes", invalid),
        displayName: read("displayName"),
        appId: optionalString(body.appId),
        actions: body.actions === undefined ? undefined : requiredStringArray(body.actions, "actions", invalid),
      }),
    );
  });

  app.post("/api/oauth/approval-pages", async (context) => {
    const body = await readJsonBody(context);
    const read = (name: string): string => requiredRawString(body[name], name, invalid);
    return answerLink(context, () =>
      privateLinks.createApprovalsLink({ workspaceId: read("workspaceId"), userId: read("userId") }),
    );
  });

  app.post("/v1/approval-links", async (context) => {
    const caller = readAppCaller(context);
    if (!caller) {
      throw new HttpRequestError("forbidden", "Only an app key can ask for an approval.", 403);
    }
    const body = await readJsonBody(context);
    if (body.appId !== undefined) throw invalid("Leave appId out: an app asks only for itself");
    const read = (name: string): string => requiredRawString(body[name], name, invalid);
    return answerLink(context, () =>
      privateLinks.createApprovalLink(caller, {
        workspaceId: read("workspaceId"),
        userId: read("userId"),
        service: read("service"),
        connectionName: read("connectionName"),
        actions: requiredStringArray(body.actions, "actions", invalid),
      }),
    );
  });

  app.get("/oauth/link", async (context) => {
    const token = context.req.query("token") ?? "";
    try {
      const cookie = await privateLinks.pageCookie(token);
      // Kept when present, so a second tab of the same link does not end the first one.
      const held = readCookie(context, cookie);
      const browserSecret =
        held !== undefined && browserSecretPattern.test(held) ? held : randomBytes(32).toString("base64url");
      const view = await privateLinks.view(token, browserSecret);
      writeCookie(context, cookie, browserSecret, pageCookieMaxAgeSeconds);
      // Relative, so the form stays on the origin and mount path the page was served from.
      return await renderSlackSignInPage(context, "link/slack", token, view.browser);
    } catch (error) {
      return refuseLink(context, error, logger);
    }
  });

  // The default answer is an exception the server's error handler reports as its own failure.
  const formLimit = bodyLimit({ maxSize: maxFormBytes, onError: (context) => renderPrivateLinkRefusal(context, 413) });

  // The pages post to this server only. This turns away other sites' forms.
  const sameSiteForm: MiddlewareHandler = async (context, next) => {
    const site = context.req.header("sec-fetch-site");
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      logger?.warn({ errorCode: "cross_site_request" }, "private link refused");
      return renderPrivateLinkRefusal(context, 403);
    }
    await next();
  };

  app.post("/oauth/link/slack", sameSiteForm, formLimit, async (context) => {
    try {
      const form = new URLSearchParams(await context.req.text());
      const token = form.get("token") ?? "";
      const pageCookie = await privateLinks.pageCookie(token);
      const browserSecret = readCookie(context, pageCookie);
      const url = await privateLinks.startSlackSignIn(token, {
        value: form.get("browser") ?? "",
        secret: browserSecret,
      });
      // Renewed, so the cookie is still there when the person comes back.
      writeCookie(context, pageCookie, browserSecret!, pageCookieMaxAgeSeconds);
      return await renderMoveOnPage(context, url);
    } catch (error) {
      return refuseLink(context, error, logger);
    }
  });

  app.get("/oauth/link/slack/callback", async (context) => {
    const state = context.req.query("state") ?? "";
    try {
      const pageCookie = privateLinks.slackSignInCookie(state);
      const browserSecret = readCookie(context, pageCookie);
      const { token, view } = await privateLinks.finishSlackSignIn({
        state,
        // An error answer carries no code worth using.
        code: context.req.query("error") === undefined ? context.req.query("code") : undefined,
        browserSecret,
        signal: context.req.raw.signal,
      });
      writeCookie(context, pageCookie, browserSecret!, pageCookieMaxAgeSeconds);
      // Relative to this address, back to the path the link itself has.
      return await renderView(context, view, "../../link", token);
    } catch (error) {
      return refuseLink(context, error, logger);
    }
  });

  app.post("/oauth/link", sameSiteForm, formLimit, async (context) => {
    try {
      const form = new URLSearchParams(await context.req.text());
      const token = form.get("token") ?? "";
      const pageCookie = await privateLinks.pageCookie(token);
      const outcome = await privateLinks.confirm(token, form.get("proof") ?? "", readCookie(context, pageCookie), {
        scheduled: form.get("scheduled") === "on",
        approvalId: form.get("approvalId") ?? "",
      });
      // The list stays open for another withdrawal, so it keeps its cookie.
      if (outcome.kind === "approvals") return await renderApprovalsPage(context, outcome, "link", token);
      removeCookie(context, pageCookie);
      if (outcome.kind === "approved") return await renderApprovedPage(context, outcome.appName);
      const signIn = outcome;
      const callbackCookie = { name: cookieName(signIn.state), secure: signIn.secure, path: signIn.cookiePath };
      writeCookie(context, callbackCookie, signIn.browserSecret, cookieMaxAgeSeconds);
      return await renderMoveOnPage(context, signIn.authorizationUrl);
    } catch (error) {
      return refuseLink(context, error, logger);
    }
  });

  return app;
}

const invalid = (message: string): HttpRequestError => new HttpRequestError("invalid_input", `${message}.`);

/** The answer to a caller that asked for a link. */
async function answerLink(context: Context, make: () => Promise<unknown>): Promise<Response> {
  try {
    return context.json(await make());
  } catch (error) {
    if (error instanceof PrivateLinkError || error instanceof ClientAppError)
      return context.json({ error: { code: error.code, message: error.message } }, error.status);
    if (isFlowError(error))
      return jsonError(context, error.code === "unknown_service" ? 404 : 400, error.code, error.message);
    throw error;
  }
}

function renderView(context: Context, view: PrivateLinkView, action: string, token: string): Promise<Response> {
  if (view.kind === "approve") return renderApprovePage(context, view, action, token);
  if (view.kind === "approvals") return renderApprovalsPage(context, view, action, token);
  return renderPrivateLinkPage(context, view, action, token);
}

export interface LinkCallbackOptions {
  privateLinks: PrivateLinkService;
  oauthFlow: OAuthFlowService;
  logger?: RuntimeLogger;
  oauthCloseDelaySeconds?: number;
}

/**
 * The provider's return for a sign-in a private link started. Every outcome needs the browser's cookie, and
 * every failure gets the same page.
 */
export async function completeLinkCallback(
  context: Context,
  state: string,
  { privateLinks, oauthFlow, logger, oauthCloseDelaySeconds }: LinkCallbackOptions,
): Promise<Response> {
  const code = context.req.query("code");
  const providerError = context.req.query("error");
  try {
    const cookie = { name: cookieName(state), ...privateLinks.callbackCookie() };
    const browserSecret = readCookie(context, cookie);
    // The sign-in ends here for the browser that holds the cookie, so the cookie has no further use.
    if (browserSecret !== undefined) removeCookie(context, cookie);
    if (providerError !== undefined || !code) {
      await oauthFlow.rejectAuthorization(state, providerError === "access_denied", browserSecret);
      logger?.warn({ errorCode: "oauth_provider_error" }, "private link sign-in refused");
      return renderPrivateLinkRefusal(context, 400);
    }
    const callbackUrl = new URL(context.req.url);
    const completed = await oauthFlow.completeAuthorization({
      state,
      code,
      browserSecret,
      callbackParameters: Object.fromEntries(callbackUrl.searchParams),
      callbackQuery: callbackUrl.search,
      signal: context.req.raw.signal,
    });
    logger?.info({ service: completed.service }, "private link sign-in completed");
    return context.html(renderOAuthCompletionPage(completed.service, oauthCloseDelaySeconds));
  } catch (error) {
    return refuseLink(context, error, logger);
  }
}

/**
 * On HTTPS the `__Host-` prefix keeps a neighbouring subdomain from planting a cookie, and the name without it
 * is never read. A browser accepts the prefix only with Secure and `Path=/`.
 */
function hostCookie(cookie: LinkCookie): LinkCookie {
  return cookie.secure ? { name: `__Host-${cookie.name}`, secure: true, path: "/" } : cookie;
}

function readCookie(context: Context, cookie: LinkCookie): string | undefined {
  return getCookie(context, hostCookie(cookie).name);
}

function writeCookie(context: Context, cookie: LinkCookie, value: string, maxAge: number): void {
  const { name, secure, path } = hostCookie(cookie);
  // Lax, not Strict: the return from a sign-in is a top-level GET from another site.
  setCookie(context, name, value, { httpOnly: true, sameSite: "Lax", secure, path, maxAge });
}

function removeCookie(context: Context, cookie: LinkCookie): void {
  const { name, secure, path } = hostCookie(cookie);
  deleteCookie(context, name, { secure, path });
}

function cookieName(state: string): string {
  return `oo_link_${createHash("sha256").update(state).digest("hex").slice(0, 16)}`;
}

type FlowError = OAuthClientConfigError | OAuthFlowError | ConnectionError;

function isFlowError(error: unknown): error is FlowError {
  return error instanceof OAuthClientConfigError || error instanceof OAuthFlowError || error instanceof ConnectionError;
}

/** The plain page for an expected refusal. Only the error code is logged; anything else propagates. */
function refuseLink(context: Context, error: unknown, logger: RuntimeLogger | undefined): Promise<Response> {
  if (error instanceof PrivateLinkError) {
    logger?.warn({ errorCode: error.code }, "private link refused");
    return renderPrivateLinkRefusal(context, error.status, error.code);
  }
  if (isFlowError(error) || error instanceof ProviderDispatchRequestError) {
    logger?.warn({ errorCode: isFlowError(error) ? error.code : "rate_limited" }, "private link refused");
    const mismatch = isFlowError(error) && error.code === "account_mismatch";
    return renderPrivateLinkRefusal(context, 400, mismatch ? "account_mismatch" : undefined);
  }
  throw error;
}

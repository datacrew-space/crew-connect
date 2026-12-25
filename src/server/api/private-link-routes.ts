// Added for crew-connect. See NOTICE.md.
import type { RuntimeLogger } from "../../core/types.ts";
import type { OAuthFlowService } from "../../oauth/oauth-flow-service.ts";
import type { PrivateLinkService } from "../../oauth/private-link-service.ts";
import type { Context } from "hono";

import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createHash } from "node:crypto";
import { ConnectionError } from "../../connection-error.ts";
import { requiredRawString, requiredStringArray } from "../../core/cast.ts";
import { OAuthClientConfigError } from "../../oauth/oauth-client-config-service.ts";
import { OAuthFlowError } from "../../oauth/oauth-flow-service.ts";
import { PrivateLinkError } from "../../oauth/private-link-service.ts";
import { ProviderDispatchRequestError } from "../../providers/provider-runtime.ts";
import { HttpRequestError, jsonError, readJsonBody } from "./http-utils.ts";
import { renderOAuthCompletionPage } from "./oauth-completion-page.ts";
import { renderPrivateLinkPage, renderPrivateLinkRefusal } from "./private-link-page.ts";

/** More than any link, so an anonymous caller cannot make the server read more. */
const maxFormBytes = 16_384;

/** Matches how long the pending sign-in lives. */
const cookieMaxAgeSeconds = 600;

export interface PrivateLinkRoutesOptions {
  privateLinks: PrivateLinkService;
  logger?: RuntimeLogger;
}

/** Making a private link (administrator) and the page it opens (public). */
export function createPrivateLinkRoutes({ privateLinks, logger }: PrivateLinkRoutesOptions): Hono {
  const app = new Hono();

  app.post("/api/oauth/private-links", async (context) => {
    const body = await readJsonBody(context);
    const invalid = (message: string): HttpRequestError => new HttpRequestError("invalid_input", `${message}.`);
    const read = (name: string): string => requiredRawString(body[name], name, invalid);
    try {
      return context.json(
        await privateLinks.create({
          workspaceId: read("workspaceId"),
          userId: read("userId"),
          service: read("service"),
          connectionName: read("connectionName"),
          scopes: requiredStringArray(body.scopes, "scopes", invalid),
          displayName: read("displayName"),
        }),
      );
    } catch (error) {
      if (error instanceof PrivateLinkError)
        return context.json({ error: { code: error.code, message: error.message } }, error.status);
      if (isFlowError(error))
        return jsonError(context, error.code === "unknown_service" ? 404 : 400, error.code, error.message);
      throw error;
    }
  });

  app.get("/oauth/link", async (context) => {
    const token = context.req.query("token") ?? "";
    try {
      const view = await privateLinks.view(token);
      // Relative, so the form stays on the origin and mount path the page was served from.
      return await renderPrivateLinkPage(context, view, "link", token);
    } catch (error) {
      return refuseLink(context, error, logger);
    }
  });

  // The default answer is an exception the server's error handler reports as its own failure.
  const formLimit = bodyLimit({ maxSize: maxFormBytes, onError: (context) => renderPrivateLinkRefusal(context, 413) });

  app.post("/oauth/link", formLimit, async (context) => {
    // The page posts to itself. The signed link is what authorizes; this turns away other sites' forms.
    const site = context.req.header("sec-fetch-site");
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      logger?.warn({ errorCode: "cross_site_request" }, "private link refused");
      return renderPrivateLinkRefusal(context, 403);
    }
    try {
      const token = new URLSearchParams(await context.req.text()).get("token") ?? "";
      const signIn = await privateLinks.confirm(token);
      setCookie(context, cookieName(signIn.state), signIn.browserSecret, {
        httpOnly: true,
        // Lax, not Strict: the provider's return is a top-level GET from another site.
        sameSite: "Lax",
        secure: signIn.secure,
        path: signIn.cookiePath,
        maxAge: cookieMaxAgeSeconds,
      });
      return context.redirect(signIn.authorizationUrl, 303);
    } catch (error) {
      return refuseLink(context, error, logger);
    }
  });

  return app;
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
  const name = cookieName(state);
  const browserSecret = getCookie(context, name);
  const code = context.req.query("code");
  const providerError = context.req.query("error");
  try {
    const cookie = privateLinks.callbackCookie();
    // The sign-in ends here for the browser that holds the cookie, so the cookie has no further use.
    if (browserSecret !== undefined) deleteCookie(context, name, { path: cookie.path, secure: cookie.secure });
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
    return renderPrivateLinkRefusal(context, error.status);
  }
  if (isFlowError(error) || error instanceof ProviderDispatchRequestError) {
    logger?.warn({ errorCode: isFlowError(error) ? error.code : "rate_limited" }, "private link refused");
    return renderPrivateLinkRefusal(context, 400);
  }
  throw error;
}

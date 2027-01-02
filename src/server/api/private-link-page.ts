// Added for crew-connect. See NOTICE.md.
import type {
  ActionView,
  ApprovalsView,
  ApproveView,
  ConnectView,
  PrivateLinkError,
} from "../../oauth/private-link-service.ts";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { oauthCompletionStyles } from "./oauth-completion-page.ts";

const styles = `${oauthCompletionStyles}
ul { margin: 8px 0 0; padding-left: 20px; }
li { line-height: 24px; }
`;
let stylesHash: Promise<string> | undefined;

async function hashStyles(): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(styles));
  return `'sha256-${Buffer.from(digest).toString("base64")}'`;
}

/**
 * The page a private link opens. Whoever holds the link sees this, so it names no person, workspace, provider
 * or connection.
 */
export function renderSlackSignInPage(
  context: Context,
  action: string,
  token: string,
  browser: string,
): Promise<Response> {
  return respond(
    context,
    200,
    "Sign in with Slack",
    `<div class="header">
    <h1>Sign in with Slack to continue</h1>
    <p>This link was made for one person. Sign in to Slack to show that it is you.</p>
  </div>
  <form class="actions" method="post" action="${escapeHtml(action)}">
    <input type="hidden" name="token" value="${escapeHtml(token)}">
    <input type="hidden" name="browser" value="${escapeHtml(browser)}">
    <button class="button" type="submit">Sign in with Slack</button>
  </form>`,
    "'self'",
  );
}

/** The page after the Slack sign-in. Agreeing posts the link back; nothing is spent until then. */
export function renderPrivateLinkPage(
  context: Context,
  view: ConnectView,
  action: string,
  token: string,
): Promise<Response> {
  const provider = escapeHtml(view.providerName);
  const scopes = view.scopes.map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`).join("");
  const approves = view.app
    ? `<p>Linking also lets the app <strong><bdi>${escapeHtml(view.app.name)}</bdi></strong>, and no other app, use this connection for:</p>
    ${actionList(view.app.actions)}`
    : "";
  return respond(
    context,
    200,
    `Connect ${provider}`,
    `<div class="header">
    <h1>Connect your ${provider} account</h1>
    <p>This link was made for <strong><bdi>${escapeHtml(view.displayName)}</bdi></strong> in Slack workspace <code>${escapeHtml(view.workspaceId)}</code>. If that is not you, close this page.</p>
    <p>${provider} will be asked for:</p>
    <ul>${scopes}</ul>
    <p>It is saved as the connection <code>${escapeHtml(view.connectionName)}</code>. An account already connected under this name will be replaced.</p>
    ${approves}
  </div>
  <form class="actions" method="post" action="${escapeHtml(action)}">
    <input type="hidden" name="token" value="${escapeHtml(token)}">
    <input type="hidden" name="proof" value="${escapeHtml(view.proof)}">
    ${view.app ? scheduledSwitch : ""}
    <button class="button" type="submit">Continue to ${provider}</button>
  </form>`,
    "'self'",
  );
}

/** The page on which a person lets one app use one connection. */
export function renderApprovePage(
  context: Context,
  view: ApproveView,
  action: string,
  token: string,
): Promise<Response> {
  const app = escapeHtml(view.appName);
  return respond(
    context,
    200,
    "Approve an app",
    `<div class="header">
    <h1>Let <bdi>${app}</bdi> use your ${escapeHtml(view.providerName)} account?</h1>
    <p>Connection <code>${escapeHtml(view.connectionName)}</code>, account <strong><bdi>${escapeHtml(view.accountName)}</bdi></strong>.</p>
    <p>The app may do this, until you or an administrator withdraw it:</p>
    ${actionList(view.actions)}
    <p>If you did not expect this, close this page.</p>
  </div>
  <form class="actions" method="post" action="${escapeHtml(action)}">
    <input type="hidden" name="token" value="${escapeHtml(token)}">
    <input type="hidden" name="proof" value="${escapeHtml(view.proof)}">
    ${scheduledSwitch}
    <button class="button" type="submit">Approve</button>
  </form>`,
    "'self'",
  );
}

export function renderApprovedPage(context: Context, appName: string): Promise<Response> {
  return respond(
    context,
    200,
    "Approved",
    `<div class="header">
    <h1>Approved</h1>
    <p><bdi>${escapeHtml(appName)}</bdi> can now use the connection. You can close this page.</p>
  </div>`,
    "'none'",
  );
}

/** A person's approvals, each with a button that withdraws it. */
export function renderApprovalsPage(
  context: Context,
  view: ApprovalsView,
  action: string,
  token: string,
): Promise<Response> {
  const rows = view.approvals.map(
    (
      approval,
    ) => `<p><strong><bdi>${escapeHtml(approval.appName)}</bdi></strong> may use your ${escapeHtml(approval.providerName)} connection <code>${escapeHtml(approval.connectionName)}</code>. Scheduled jobs: ${approval.scheduled ? "yes" : "no"}.</p>
    <ul>${approval.actions.map((id) => `<li><code>${escapeHtml(id)}</code></li>`).join("")}</ul>
    <form class="actions" method="post" action="${escapeHtml(action)}">
      <input type="hidden" name="token" value="${escapeHtml(token)}">
      <input type="hidden" name="proof" value="${escapeHtml(view.proof)}">
      <input type="hidden" name="approvalId" value="${escapeHtml(approval.id)}">
      <button class="button" type="submit">Withdraw</button>
    </form>`,
  );
  return respond(
    context,
    200,
    "Your approvals",
    `<div class="header">
    <h1>Your approvals</h1>
    ${rows.length === 0 ? "<p>No app can use your connections.</p>" : ""}
  </div>
  ${rows.join("")}`,
    "'self'",
  );
}

const scheduledSwitch =
  '<label><input type="checkbox" name="scheduled"> Also let its scheduled jobs use this connection</label>';

function actionList(actions: ActionView[]): string {
  const items = actions.map(
    (action) => `<li><code>${escapeHtml(action.id)}</code> ${escapeHtml(action.description)}</li>`,
  );
  return `<ul>${items.join("")}</ul>`;
}

/**
 * The answer to a form that leads to another site. Browsers apply `form-action` to every redirect that answers a
 * form, and a sign-in may redirect to addresses no policy can list, so the page moves on by itself instead.
 */
export function renderMoveOnPage(context: Context, url: string): Promise<Response> {
  const target = escapeHtml(url);
  return respond(
    context,
    200,
    "Continue to sign in",
    `<div class="header">
    <h1>Continue to sign in</h1>
  </div>
  <div class="actions"><a class="button" href="${target}">Continue</a></div>`,
    "'self'",
    `<meta http-equiv="refresh" content="0;url=${target}">`,
  );
}

const askForNewLink =
  "This link or sign-in cannot be used. Ask for a new link and open it in one browser from start to finish.";

type RefusalCode = PrivateLinkError["code"] | "account_mismatch";

/** The refusals the person can act on. Every other one reads the same. */
const refusals: Partial<Record<RefusalCode, string>> = {
  account_mismatch: "This is a different Google account or channel than the one connected. Nothing was changed.",
  private_link_unavailable: "Private links are not set up on this server.",
  private_link_slack_failed: "Slack sign-in did not finish. Open the link again and try once more.",
  private_link_wrong_account: "This link is not for the Slack account you signed in with.",
  private_link_no_connection: "You have no connected account to approve here. Connect it, then ask for a new link.",
};

/** The answer for a link or sign-in that cannot go on. It gives no internal reason and names nothing. */
export function renderPrivateLinkRefusal(
  context: Context,
  status: ContentfulStatusCode,
  code?: RefusalCode,
): Promise<Response> {
  return respond(
    context,
    status,
    "Not connected",
    `<div class="header">
    <h1>Not connected</h1>
    <p>${(code && refusals[code]) ?? askForNewLink}</p>
  </div>`,
    "'none'",
  );
}

async function respond(
  context: Context,
  status: ContentfulStatusCode,
  title: string,
  body: string,
  formAction: string,
  head = "",
): Promise<Response> {
  stylesHash ??= hashStyles();
  context.header(
    "Content-Security-Policy",
    `default-src 'none'; style-src ${await stylesHash}; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
  );
  context.header("Referrer-Policy", "no-referrer");
  context.header("X-Content-Type-Options", "nosniff");
  context.header("X-Frame-Options", "DENY");
  return context.html(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
${head}
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${styles}</style>
</head>
<body>
<main class="card">
  ${body}
</main>
</body>
</html>`,
    status,
  );
}

const htmlEntities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => htmlEntities[character]!);
}

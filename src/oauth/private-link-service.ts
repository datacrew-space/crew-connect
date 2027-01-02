// Added for crew-connect. See NOTICE.md.
import type { CatalogStore } from "../catalog-store.ts";
import type { StoredLocalConnection } from "../connection-store.ts";
import type { RuntimeLogger } from "../core/types.ts";
import type { OwnerId } from "../owner.ts";
import type { ClientAppService } from "../server/client-apps/client-app-service.ts";
import type { ISecretCodec } from "../server/secrets/secret-codec-core.ts";
import type { AppApproval, ClientApp, LinkedApproval } from "../server/storage/client-app-store.ts";
import type { ISlackPersonStore } from "../server/storage/slack-person-store.ts";
import type { ISlackSignInStore } from "../server/storage/slack-sign-in-store.ts";
import type { ISpentLinkStore } from "../server/storage/spent-link-store.ts";
import type { OAuthFlowService, PreparedLinkAuthorization } from "./oauth-flow-service.ts";
import type { SlackClient, SlackPerson } from "./slack-sign-in.ts";

import { createHash } from "node:crypto";
import { normalizeConnectionName } from "../connection-service.ts";
import { ClientAppError } from "../server/client-apps/client-app-service.ts";
import { secretContext, secretRecords } from "../server/secrets/secret-records.ts";
import { verifiedAccountId } from "../server/storage/client-app-store.ts";
import { browserBindingHash } from "../server/storage/connection-request-store.ts";
import { isSlackId } from "../server/storage/slack-person-store.ts";
import { maxPrivateLinkLength, signPrivateLink, slackProofLabel, verifyPrivateLink } from "./private-link-token.ts";
import { identifySlackPerson, slackAuthorizationUrl, SlackSignInError } from "./slack-sign-in.ts";

const linkKinds: ReadonlySet<string> = new Set(["connect", "approve", "approvals"]);
const linkVersion = "3";
const linkLifetimeMs = 15 * 60_000;
/** How long the person has to finish at Slack, and then to agree. Neither outlives the link. */
const slackSignInLifetimeMs = 10 * 60_000;
const slackProofLifetimeMs = 5 * 60_000;
const slackStatePattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;
const linkIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Control, line and text-direction characters, which would let a name pretend to be more than a name. */
const unprintable = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;
const maxDisplayNameLength = 80;

/** What a link that connects an account is about. It travels encrypted inside the link. */
export interface PrivateLinkSubject {
  workspaceId: string;
  userId: string;
  service: string;
  connectionName: string;
  scopes: string[];
  displayName: string;
  /** Set when the account is linked through an app, which is then the only app approved. */
  appId?: string;
  /** What that app may do with the connection. */
  actions?: string[];
}

/** What an app's request for an approval names. The app itself comes from its key. */
export interface ApprovalRequest {
  workspaceId: string;
  userId: string;
  service: string;
  connectionName: string;
  actions: string[];
}

/** The person whose approvals a page lists. */
export interface PersonSubject {
  workspaceId: string;
  userId: string;
}

type LinkSubject =
  | ({ kind: "connect" } & PrivateLinkSubject)
  | ({ kind: "approve"; appId: string } & ApprovalRequest)
  | ({ kind: "approvals" } & PersonSubject);

/** The encrypted part of a link: its subject and the owner that was found for its person. */
type LinkPayload = LinkSubject & { ownerId: OwnerId };

export interface PrivateLink {
  url: string;
  ownerId: OwnerId;
  expiresAt: string;
}

export interface ActionView {
  id: string;
  description: string;
}

/** What the person is shown before they connect an account. */
export interface ConnectView {
  kind: "connect";
  /** What the form posts back to show that this person signed in to Slack in this browser. */
  proof: string;
  providerName: string;
  workspaceId: string;
  displayName: string;
  connectionName: string;
  scopes: string[];
  /** The app that linking also approves, if any. */
  app?: { name: string; actions: ActionView[] };
}

/** What the person is shown before they approve an app. */
export interface ApproveView {
  kind: "approve";
  proof: string;
  appName: string;
  providerName: string;
  connectionName: string;
  accountName: string;
  actions: ActionView[];
}

export interface ApprovalsView {
  kind: "approvals";
  proof: string;
  approvals: {
    id: string;
    appName: string;
    providerName: string;
    connectionName: string;
    actions: string[];
    scheduled: boolean;
  }[];
}

export type PrivateLinkView = ConnectView | ApproveView | ApprovalsView;

/** What agreeing on a link's page led to. */
export type LinkOutcome =
  | ({ kind: "sign_in"; secure: boolean; cookiePath: string } & PreparedLinkAuthorization)
  | { kind: "approved"; appName: string }
  | ApprovalsView;

/** What a page's form posts besides the link and the proof. */
export interface LinkForm {
  /** The person's own switch for scheduled jobs, off unless they ticked it. */
  scheduled: boolean;
  approvalId: string;
}

/** A cookie of the link pages. */
export interface LinkCookie {
  name: string;
  secure: boolean;
  path: string;
}

/** What starting the Slack sign-in must present besides the link. */
export interface LinkBrowser {
  /** The form value of the page. */
  value: string;
  /** The value of this link's cookie. */
  secret: string | undefined;
}

export interface PrivateLinkServiceOptions {
  catalog: CatalogStore;
  oauthFlow: OAuthFlowService;
  people: ISlackPersonStore;
  spentLinks: ISpentLinkStore;
  slackSignIns: ISlackSignInStore;
  clientApps: ClientAppService;
  secretCodec: ISecretCodec;
  /** The Slack app that says who is at the browser. Without both values private links are off. */
  slackClientId?: string;
  slackClientSecret?: string;
  encryptionKey?: string;
  /** The public origin the operator set. Never one derived from a request. */
  configuredOrigin?: string;
  logger?: RuntimeLogger;
}

export class PrivateLinkError extends Error {
  readonly code:
    | "private_link_unavailable"
    | "invalid_private_link"
    | "private_link_used"
    | "invalid_input"
    | "private_link_other_browser"
    | "private_link_sign_in_required"
    | "private_link_slack_failed"
    | "private_link_wrong_account"
    | "private_link_no_connection";

  constructor(code: PrivateLinkError["code"], message: string) {
    super(message);
    this.name = "PrivateLinkError";
    this.code = code;
  }

  get status(): 400 | 403 | 410 | 503 {
    if (this.code === "private_link_unavailable") return 503;
    if (
      this.code === "private_link_other_browser" ||
      this.code === "private_link_sign_in_required" ||
      this.code === "private_link_wrong_account"
    ) {
      return 403;
    }
    return this.code === "private_link_used" ? 410 : 400;
  }
}

interface Settings {
  /** Configured origin with any mount path and no trailing slash. */
  base: string;
  secure: boolean;
  encryptionKey: string;
  slack: SlackClient;
}

/** What is kept, encrypted, while the person is at Slack. */
interface PendingSlackSignIn {
  linkToken: string;
  nonce: string;
}

interface VerifiedLink {
  id: string;
  expiresAt: string;
  subject: LinkPayload;
}

/**
 * Links an administrator hands to one Slack person so they can connect their own account. A link is signed,
 * expires, and starts at most one sign-in, and only for a browser where that person has signed in to Slack.
 */
export class PrivateLinkService {
  private readonly options: PrivateLinkServiceOptions;

  constructor(options: PrivateLinkServiceOptions) {
    this.options = options;
  }

  /** A link that connects an account, and approves the app it names, if any. */
  async create(subject: PrivateLinkSubject): Promise<PrivateLink> {
    const settings = this.requireSettings();
    let checked: LinkSubject = { kind: "connect", ...checkSubject(subject) };
    if (subject.appId !== undefined) {
      await this.options.clientApps.requireApp(subject.appId);
      checked = { ...checked, actions: this.options.clientApps.checkActions(subject.service, subject.actions ?? []) };
    } else if (subject.actions !== undefined) {
      throw new PrivateLinkError("invalid_input", "actions need the appId they are approved for.");
    }
    const ownerId = await this.options.people.ownerFor(checked.workspaceId, checked.userId);
    const scopes = await this.options.oauthFlow.linkScopes({ ...checked, owner: ownerId });
    checked = { ...checked, scopes };
    // Refuse now whatever would be refused when the person confirms.
    await this.prepare(settings, ownerId, checked);
    return this.sign(settings, { ...checked, ownerId });
  }

  /**
   * A link on which a person may approve `app`. No connection is looked up here, so the answer is the same
   * whether or not the person or the connection exists.
   */
  async createApprovalLink(app: ClientApp, request: ApprovalRequest): Promise<PrivateLink> {
    const settings = this.requireSettings();
    const person = checkPerson(request);
    const subject: LinkSubject = {
      kind: "approve",
      appId: app.id,
      ...person,
      service: request.service,
      connectionName: normalizeConnectionName(request.connectionName),
      actions: this.options.clientApps.checkActions(request.service, request.actions),
    };
    const ownerId = await this.options.people.ownerFor(person.workspaceId, person.userId);
    return this.sign(settings, { ...subject, ownerId });
  }

  /** A link to the page where a person sees their approvals and withdraws them. */
  async createApprovalsLink(request: PersonSubject): Promise<PrivateLink> {
    const settings = this.requireSettings();
    const person = checkPerson(request);
    const ownerId = await this.options.people.ownerFor(person.workspaceId, person.userId);
    return this.sign(settings, { kind: "approvals", ...person, ownerId });
  }

  private async sign(settings: Settings, contents: LinkPayload): Promise<PrivateLink> {
    const id = crypto.randomUUID();
    const expiry = Math.floor((Date.now() + linkLifetimeMs) / 1000);
    const payload = await this.options.secretCodec.encode(
      JSON.stringify(contents),
      secretContext(secretRecords.privateLink(id)),
    );
    const token = await signPrivateLink(settings.encryptionKey, [
      contents.kind,
      linkVersion,
      id,
      String(expiry),
      Buffer.from(payload).toString("base64url"),
    ]);
    if (token.length > maxPrivateLinkLength) {
      throw new PrivateLinkError("invalid_input", "This makes the link too long. Ask for less at once.");
    }
    this.options.logger?.info({ linkKind: contents.kind, linkId: id }, "private link created");
    return {
      url: `${settings.base}/oauth/link?token=${token}`,
      ownerId: contents.ownerId,
      expiresAt: new Date(expiry * 1000).toISOString(),
    };
  }

  /** The cookie that ties one link's pages to one browser. */
  async pageCookie(token: string): Promise<LinkCookie> {
    const settings = this.requireSettings();
    const link = await this.open(settings, token);
    return pageCookieOf(settings, link.id);
  }

  /**
   * Whether the link could still be used. Returns the value its form posts back, tied to the browser holding
   * `browserSecret`, and nothing about the link. Reading it changes nothing.
   */
  async view(token: string, browserSecret: string): Promise<{ browser: string }> {
    const settings = this.requireSettings();
    await this.openUnused(settings, token);
    return { browser: browserBindingHash(browserSecret) };
  }

  /** The address of a new Slack sign-in for one link in one browser. */
  async startSlackSignIn(token: string, browser: LinkBrowser): Promise<string> {
    const settings = this.requireSettings();
    if (browser.secret === undefined || browser.value !== browserBindingHash(browser.secret)) {
      throw otherBrowser();
    }
    const { link } = await this.openUnused(settings, token);
    const state = `${link.id}.${randomValue()}`;
    const pending: PendingSlackSignIn = { linkToken: token, nonce: randomValue() };
    await this.options.slackSignIns.save(
      state,
      browserBindingHash(browser.secret),
      await this.options.secretCodec.encode(JSON.stringify(pending), secretContext(secretRecords.slackSignIn(state))),
      new Date(Math.min(Date.now() + slackSignInLifetimeMs, Date.parse(link.expiresAt))).toISOString(),
    );
    return slackAuthorizationUrl(settings.slack.clientId, slackRedirectUri(settings), state, pending.nonce);
  }

  /** The cookie of the link a Slack sign-in was started for. */
  slackSignInCookie(state: string): LinkCookie {
    const settings = this.requireSettings();
    const id = slackStatePattern.exec(state)?.[1];
    if (!id) throw invalidLink();
    return pageCookieOf(settings, id);
  }

  /**
   * The person is back from Slack. Each return is taken once, by the browser that started it. The link's
   * details are given out only when the Slack person is the one the link was made for.
   */
  async finishSlackSignIn(input: {
    state: string;
    code: string | undefined;
    browserSecret: string | undefined;
    signal: AbortSignal;
  }): Promise<{ token: string; view: PrivateLinkView }> {
    const settings = this.requireSettings();
    const { state, code, browserSecret } = input;
    if (browserSecret === undefined) throw otherBrowser();
    const saved = await this.options.slackSignIns.take(state, browserBindingHash(browserSecret));
    if (saved === undefined) throw invalidLink();
    if (!code) throw slackFailed();
    const context = secretContext(secretRecords.slackSignIn(state));
    const pending = JSON.parse(await this.options.secretCodec.decode(saved, context)) as PendingSlackSignIn;
    const { link } = await this.openUnused(settings, pending.linkToken);
    const { subject } = link;
    const person = await this.identify(settings, code, pending.nonce, input.signal);
    if (person.workspaceId !== subject.workspaceId || person.userId !== subject.userId) {
      throw new PrivateLinkError("private_link_wrong_account", "The Slack account is not the link's.");
    }
    const owner = await this.requireOwner(subject);
    const expiry = Math.floor(Math.min(Date.now() + slackProofLifetimeMs, Date.parse(link.expiresAt)) / 1000);
    const proofFields = [link.id, browserBindingHash(browserSecret), person.workspaceId, person.userId, String(expiry)];
    const sign = (fields: string[]) => signPrivateLink(settings.encryptionKey, fields, slackProofLabel);
    const token = pending.linkToken;
    if (subject.kind === "connect") {
      return {
        token,
        view: {
          kind: "connect",
          proof: await sign(proofFields),
          providerName: this.providerName(subject.service),
          workspaceId: subject.workspaceId,
          displayName: subject.displayName,
          connectionName: subject.connectionName,
          scopes: subject.scopes,
          app:
            subject.appId === undefined
              ? undefined
              : { name: (await this.linkApp(subject.appId)).name, actions: this.actionViews(subject.actions!) },
        },
      };
    }
    if (subject.kind === "approve") {
      const app = await this.linkApp(subject.appId);
      const connection = await this.options.clientApps.findApprovable(owner, subject.service, subject.connectionName);
      if (!connection || connection.credential.authType === "no_auth") {
        throw new PrivateLinkError("private_link_no_connection", "There is no connected account to approve.");
      }
      return {
        token,
        view: {
          kind: "approve",
          // The proof carries what was shown, so only that account can be approved with it.
          proof: await sign([...proofFields, connectionBinding(connection)]),
          appName: app.name,
          providerName: this.providerName(subject.service),
          connectionName: subject.connectionName,
          accountName: connection.credential.profile.displayName,
          actions: this.actionViews(subject.actions),
        },
      };
    }
    // The link shows the list once; withdrawing from it then needs the proof.
    if (!(await this.options.spentLinks.spend(link.id, link.expiresAt))) throw usedLink();
    return { token, view: await this.approvalsView(owner, await sign(proofFields)) };
  }

  /** What the person agreed to on a link's page. */
  async confirm(token: string, proof: string, browserSecret: string | undefined, form: LinkForm): Promise<LinkOutcome> {
    const settings = this.requireSettings();
    const link = await this.open(settings, token);
    const { subject } = link;
    const shown = await this.requireProof(settings, link, proof, browserSecret);
    const owner = await this.requireOwner(subject);
    if (subject.kind === "approvals") {
      try {
        await this.options.clientApps.withdraw(form.approvalId, owner);
      } catch (error) {
        // Already gone, so the list that follows says what is still approved.
        if (!(error instanceof ClientAppError)) throw error;
      }
      return this.approvalsView(owner, proof);
    }
    if (subject.kind === "approve") {
      const app = await this.linkApp(subject.appId);
      const connection = await this.options.clientApps.findApprovable(owner, subject.service, subject.connectionName);
      if (!connection || connectionBinding(connection) !== shown) throw invalidLink();
      if (!(await this.options.spentLinks.spend(link.id, link.expiresAt))) throw usedLink();
      if (!(await this.options.clientApps.approve(app.id, connection, subject.actions, form.scheduled))) {
        throw invalidLink();
      }
      return { kind: "approved", appName: app.name };
    }
    const prepared = await this.prepare(settings, owner, subject);
    if (subject.appId !== undefined) {
      const approval: LinkedApproval = {
        appId: (await this.linkApp(subject.appId)).id,
        actions: subject.actions!,
        scheduled: form.scheduled,
      };
      prepared.request.approval = approval;
    }
    // The one place that decides whether a link may be spent: every condition on a confirm goes above this.
    // Spent before the sign-in is saved: a failure in between costs a link, never gives a second use.
    if (!(await this.options.spentLinks.spend(link.id, link.expiresAt))) throw usedLink();
    await this.options.oauthFlow.saveLinkAuthorization(prepared);
    this.options.logger?.info({ service: subject.service, linkId: link.id }, "private link confirmed");
    return {
      ...prepared,
      kind: "sign_in",
      secure: settings.secure,
      cookiePath: cookiePath(settings.base, "/oauth/callback"),
    };
  }

  /** Where the browser cookie of a sign-in lives. */
  callbackCookie(): { secure: boolean; path: string } {
    const settings = this.requireSettings();
    return { secure: settings.secure, path: cookiePath(settings.base, "/oauth/callback") };
  }

  /** The link must be unused, its person's owner unchanged and its sign-in possible. */
  private async openUnused(settings: Settings, token: string): Promise<{ link: VerifiedLink }> {
    const link = await this.open(settings, token);
    if (await this.options.spentLinks.isSpent(link.id)) throw usedLink();
    const owner = await this.requireOwner(link.subject);
    const { subject } = link;
    if (subject.kind === "connect") await this.prepare(settings, owner, subject);
    if (subject.kind !== "approvals" && subject.appId !== undefined) await this.linkApp(subject.appId);
    return { link };
  }

  /** The app a link names, which may have been removed since. */
  private async linkApp(appId: string): Promise<ClientApp> {
    try {
      return await this.options.clientApps.requireApp(appId);
    } catch (error) {
      if (!(error instanceof ClientAppError)) throw error;
      throw invalidLink();
    }
  }

  private providerName(service: string): string {
    return this.options.catalog.providers.find((item) => item.service === service)?.displayName ?? service;
  }

  private actionViews(actions: string[]): ActionView[] {
    return actions.map((id) => ({ id, description: this.options.catalog.actionsById.get(id)?.description ?? "" }));
  }

  private async approvalsView(owner: OwnerId, proof: string): Promise<ApprovalsView> {
    const names = new Map((await this.options.clientApps.list()).map((app) => [app.id, app.name]));
    const approvals = await this.options.clientApps.listApprovals(owner);
    return {
      kind: "approvals",
      proof,
      approvals: approvals.map((approval: AppApproval) => ({
        id: approval.id,
        appName: names.get(approval.appId) ?? approval.appId,
        providerName: this.providerName(approval.service),
        connectionName: approval.connectionName,
        actions: approval.actions,
        scheduled: approval.scheduled,
      })),
    };
  }

  /**
   * The proof must be ours, unexpired, and about this link, this browser and the link's Slack person. Returns what
   * an approval page showed, which only its proof carries.
   */
  private async requireProof(
    settings: Settings,
    link: VerifiedLink,
    proof: string,
    browserSecret: string | undefined,
  ): Promise<string | undefined> {
    const fields = await verifyPrivateLink(settings.encryptionKey, proof, slackProofLabel);
    const [id, browserHash, workspaceId, userId, expiry, shown] = fields ?? [];
    if (
      fields?.length !== (link.subject.kind === "approve" ? 6 : 5) ||
      browserSecret === undefined ||
      id !== link.id ||
      browserHash !== browserBindingHash(browserSecret) ||
      workspaceId !== link.subject.workspaceId ||
      userId !== link.subject.userId ||
      !(Number(expiry) * 1000 > Date.now())
    ) {
      throw new PrivateLinkError("private_link_sign_in_required", "Sign in with Slack in this browser first.");
    }
    return shown;
  }

  private async identify(settings: Settings, code: string, nonce: string, signal: AbortSignal): Promise<SlackPerson> {
    const redirectUri = slackRedirectUri(settings);
    try {
      return await identifySlackPerson({ client: settings.slack, code, redirectUri, nonce, signal });
    } catch (error) {
      if (!(error instanceof SlackSignInError)) throw error;
      this.options.logger?.warn({ reason: error.reason }, "Slack sign-in failed");
      throw slackFailed();
    }
  }

  /**
   * The person's owner, which must still be the one the link was made with: after a data reset the pair has
   * no owner or a new one, and the link is refused.
   */
  private async requireOwner(subject: LinkPayload): Promise<OwnerId> {
    const owner = await this.options.people.findOwner(subject.workspaceId, subject.userId);
    if (owner !== subject.ownerId) throw invalidLink();
    return owner;
  }

  private prepare(settings: Settings, owner: OwnerId, subject: PrivateLinkSubject): Promise<PreparedLinkAuthorization> {
    return this.options.oauthFlow.prepareLinkAuthorization({
      owner,
      service: subject.service,
      connectionName: subject.connectionName,
      scopes: subject.scopes,
      redirectUri: `${settings.base}/oauth/callback`,
    });
  }

  private requireSettings(): Settings {
    const { configuredOrigin, encryptionKey, secretCodec } = this.options;
    if (!configuredOrigin) throw unavailable("Set OOMOL_CONNECT_ORIGIN to use private links.");
    if (!encryptionKey || !secretCodec.encrypted) {
      throw unavailable("Set OOMOL_CONNECT_ENCRYPTION_KEY to use private links.");
    }
    const url = new URL(configuredOrigin);
    const secure = url.protocol === "https:";
    if (!secure && !loopbackHosts.has(url.hostname)) {
      throw unavailable("Private links need an HTTPS OOMOL_CONNECT_ORIGIN; HTTP works on loopback only.");
    }
    const clientId = this.options.slackClientId?.trim();
    const clientSecret = this.options.slackClientSecret?.trim();
    if (!clientId || !clientSecret) {
      throw unavailable(
        "Set OOMOL_CONNECT_SLACK_CLIENT_ID and OOMOL_CONNECT_SLACK_CLIENT_SECRET to use private links.",
      );
    }
    return {
      base: configuredOrigin.replace(/\/+$/, ""),
      secure,
      encryptionKey,
      slack: { clientId, clientSecret },
    };
  }

  private async open(settings: Settings, token: string): Promise<VerifiedLink> {
    const fields = await verifyPrivateLink(settings.encryptionKey, token);
    if (!fields || fields.length !== 5) throw invalidLink();
    const [kind, version, id, expiry, payload] = fields as [string, string, string, string, string];
    if (!linkKinds.has(kind) || version !== linkVersion || !linkIdPattern.test(id) || !/^[0-9]{1,12}$/.test(expiry)) {
      throw invalidLink();
    }
    const expiresAt = Number(expiry) * 1000;
    if (Date.now() >= expiresAt) throw invalidLink();
    // The signature proves this server wrote the payload.
    const subject = JSON.parse(
      await this.options.secretCodec.decode(
        Buffer.from(payload, "base64url").toString("utf8"),
        secretContext(secretRecords.privateLink(id)),
      ),
    ) as LinkPayload;
    // The signed kind decides what the link does.
    if (subject.kind !== kind) throw invalidLink();
    return { id, expiresAt: new Date(expiresAt).toISOString(), subject };
  }
}

function checkPerson({ workspaceId, userId }: PersonSubject): PersonSubject {
  if (!isSlackId(workspaceId) || !isSlackId(userId)) {
    throw new PrivateLinkError("invalid_input", "workspaceId and userId must be Slack ids.");
  }
  return { workspaceId, userId };
}

function checkSubject(subject: PrivateLinkSubject): PrivateLinkSubject {
  checkPerson(subject);
  const displayName = subject.displayName.trim();
  if (!displayName || displayName.length > maxDisplayNameLength || unprintable.test(displayName)) {
    throw new PrivateLinkError(
      "invalid_input",
      `displayName must be 1 to ${maxDisplayNameLength} printable characters.`,
    );
  }
  return { ...subject, connectionName: normalizeConnectionName(subject.connectionName), displayName };
}

/**
 * What of a connection an approval page showed: the account, or the exact stored credential where the provider
 * gives no verified account.
 */
function connectionBinding(connection: StoredLocalConnection): string {
  const account = verifiedAccountId(connection.credential) ?? `revision ${connection.revision}`;
  return createHash("sha256").update(`${connection.id} ${account}`).digest("base64url");
}

function pageCookieOf(settings: Settings, linkId: string): LinkCookie {
  return { name: `oo_page_${linkId}`, secure: settings.secure, path: cookiePath(settings.base, "/oauth/link") };
}

function slackRedirectUri(settings: Settings): string {
  return `${settings.base}/oauth/link/slack/callback`;
}

function randomValue(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function otherBrowser(): PrivateLinkError {
  return new PrivateLinkError("private_link_other_browser", "Open the link in this browser again.");
}

function slackFailed(): PrivateLinkError {
  return new PrivateLinkError("private_link_slack_failed", "Slack sign-in did not finish.");
}

function cookiePath(base: string, route: string): string {
  return new URL(`${base}${route}`).pathname;
}

function unavailable(message: string): PrivateLinkError {
  return new PrivateLinkError("private_link_unavailable", message);
}

function invalidLink(): PrivateLinkError {
  return new PrivateLinkError("invalid_private_link", "This link is not valid or has expired.");
}

function usedLink(): PrivateLinkError {
  return new PrivateLinkError("private_link_used", "This link has already been used.");
}

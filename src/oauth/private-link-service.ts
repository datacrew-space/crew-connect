// Added for crew-connect. See NOTICE.md.
import type { CatalogStore } from "../catalog-store.ts";
import type { RuntimeLogger } from "../core/types.ts";
import type { OwnerId } from "../owner.ts";
import type { ISecretCodec } from "../server/secrets/secret-codec-core.ts";
import type { ISlackPersonStore } from "../server/storage/slack-person-store.ts";
import type { ISlackSignInStore } from "../server/storage/slack-sign-in-store.ts";
import type { ISpentLinkStore } from "../server/storage/spent-link-store.ts";
import type { OAuthFlowService, PreparedLinkAuthorization } from "./oauth-flow-service.ts";
import type { SlackClient, SlackPerson } from "./slack-sign-in.ts";

import { normalizeConnectionName } from "../connection-service.ts";
import { secretContext, secretRecords } from "../server/secrets/secret-records.ts";
import { browserBindingHash } from "../server/storage/connection-request-store.ts";
import { isSlackId } from "../server/storage/slack-person-store.ts";
import { maxPrivateLinkLength, signPrivateLink, slackProofLabel, verifyPrivateLink } from "./private-link-token.ts";
import { identifySlackPerson, slackAuthorizationUrl, SlackSignInError } from "./slack-sign-in.ts";

const linkKind = "connect";
const linkVersion = "2";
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

/** What a link is about. It travels encrypted inside the link. */
export interface PrivateLinkSubject {
  workspaceId: string;
  userId: string;
  service: string;
  connectionName: string;
  scopes: string[];
  displayName: string;
}

/** The encrypted part of a link: its subject and the owner the administrator was given for it. */
interface PrivateLinkPayload extends PrivateLinkSubject {
  ownerId: OwnerId;
}

export interface PrivateLink {
  url: string;
  ownerId: OwnerId;
  expiresAt: string;
}

/** What the person is shown before they agree. */
export interface PrivateLinkView {
  /** What the form posts back to show that this person signed in to Slack in this browser. */
  proof: string;
  providerName: string;
  workspaceId: string;
  displayName: string;
  connectionName: string;
  scopes: string[];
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
    | "private_link_wrong_account";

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
  subject: PrivateLinkPayload;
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

  async create(subject: PrivateLinkSubject): Promise<PrivateLink> {
    const settings = this.requireSettings();
    const checked = checkSubject(subject);
    const ownerId = await this.options.people.ownerFor(checked.workspaceId, checked.userId);
    // Refuse now whatever would be refused when the person confirms.
    await this.prepare(settings, ownerId, checked);
    const id = crypto.randomUUID();
    const expiry = Math.floor((Date.now() + linkLifetimeMs) / 1000);
    const contents: PrivateLinkPayload = { ...checked, ownerId };
    const payload = await this.options.secretCodec.encode(
      JSON.stringify(contents),
      secretContext(secretRecords.privateLink(id)),
    );
    const token = await signPrivateLink(settings.encryptionKey, [
      linkKind,
      linkVersion,
      id,
      String(expiry),
      Buffer.from(payload).toString("base64url"),
    ]);
    if (token.length > maxPrivateLinkLength) {
      throw new PrivateLinkError("invalid_input", "These scopes make the link too long. Ask for fewer at once.");
    }
    this.options.logger?.info({ service: checked.service, linkId: id }, "private link created");
    return {
      url: `${settings.base}/oauth/link?token=${token}`,
      ownerId,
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
    const expiry = Math.floor(Math.min(Date.now() + slackProofLifetimeMs, Date.parse(link.expiresAt)) / 1000);
    const proof = await signPrivateLink(
      settings.encryptionKey,
      [link.id, browserBindingHash(browserSecret), person.workspaceId, person.userId, String(expiry)],
      slackProofLabel,
    );
    return {
      token: pending.linkToken,
      view: {
        proof,
        providerName:
          this.options.catalog.providers.find((item) => item.service === subject.service)?.displayName ??
          subject.service,
        workspaceId: subject.workspaceId,
        displayName: subject.displayName,
        connectionName: subject.connectionName,
        scopes: subject.scopes,
      },
    };
  }

  /** Spend the link and start its one sign-in. */
  async confirm(
    token: string,
    proof: string,
    browserSecret: string | undefined,
  ): Promise<PreparedLinkAuthorization & { secure: boolean; cookiePath: string }> {
    const settings = this.requireSettings();
    const link = await this.open(settings, token);
    const { subject } = link;
    await this.requireProof(settings, link, proof, browserSecret);
    const prepared = await this.prepare(settings, await this.requireOwner(subject), subject);
    // The one place that decides whether a link may be spent: every condition on a confirm goes above this.
    // Spent before the sign-in is saved: a failure in between costs a link, never gives a second use.
    if (!(await this.options.spentLinks.spend(link.id, link.expiresAt))) throw usedLink();
    await this.options.oauthFlow.saveLinkAuthorization(prepared);
    this.options.logger?.info({ service: subject.service, linkId: link.id }, "private link confirmed");
    return { ...prepared, secure: settings.secure, cookiePath: cookiePath(settings.base, "/oauth/callback") };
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
    await this.prepare(settings, await this.requireOwner(link.subject), link.subject);
    return { link };
  }

  /** The proof must be ours, unexpired, and about this link, this browser and the link's Slack person. */
  private async requireProof(
    settings: Settings,
    link: VerifiedLink,
    proof: string,
    browserSecret: string | undefined,
  ): Promise<void> {
    const fields = await verifyPrivateLink(settings.encryptionKey, proof, slackProofLabel);
    const [id, browserHash, workspaceId, userId, expiry] = fields ?? [];
    if (
      fields?.length !== 5 ||
      browserSecret === undefined ||
      id !== link.id ||
      browserHash !== browserBindingHash(browserSecret) ||
      workspaceId !== link.subject.workspaceId ||
      userId !== link.subject.userId ||
      !(Number(expiry) * 1000 > Date.now())
    ) {
      throw new PrivateLinkError("private_link_sign_in_required", "Sign in with Slack in this browser first.");
    }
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
  private async requireOwner(subject: PrivateLinkPayload): Promise<OwnerId> {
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
    if (kind !== linkKind || version !== linkVersion || !linkIdPattern.test(id) || !/^[0-9]{1,12}$/.test(expiry)) {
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
    ) as PrivateLinkPayload;
    return { id, expiresAt: new Date(expiresAt).toISOString(), subject };
  }
}

function checkSubject(subject: PrivateLinkSubject): PrivateLinkSubject {
  if (!isSlackId(subject.workspaceId) || !isSlackId(subject.userId)) {
    throw new PrivateLinkError("invalid_input", "workspaceId and userId must be Slack ids.");
  }
  const displayName = subject.displayName.trim();
  if (!displayName || displayName.length > maxDisplayNameLength || unprintable.test(displayName)) {
    throw new PrivateLinkError(
      "invalid_input",
      `displayName must be 1 to ${maxDisplayNameLength} printable characters.`,
    );
  }
  return { ...subject, connectionName: normalizeConnectionName(subject.connectionName), displayName };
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

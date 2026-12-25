// Added for crew-connect. See NOTICE.md.
import type { ActionDefinition, ProviderDefinition, RuntimeLogger } from "../core/types.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { ConnectApp, ConnectAppOptions } from "./connect-app.ts";
import type { RuntimeDatabase } from "./storage/runtime-database.ts";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { signPrivateLink, slackProofLabel } from "../oauth/private-link-token.ts";
import { provider as github } from "../providers/github/definition.ts";
import { createConnectApp } from "./connect-app.ts";
import { TransitFileService } from "./files/transit-files.ts";
import { PlainTextSecretCodec } from "./secrets/secret-codec-core.ts";
import { AesGcmSecretCodec } from "./secrets/secret-codec.ts";
import { D1RuntimeDatabase } from "./storage/d1/runtime-store.ts";
import { SqliteD1Database } from "./storage/d1/test-database.ts";
import { MongoRuntimeDatabase } from "./storage/mongo/runtime-store.ts";
import { emptyTestMongo, testMongoUrl } from "./storage/mongo/test-database.ts";
import { migratePostgresRuntimeDatabase } from "./storage/node-runtime-database.ts";
import { PostgresRuntimeDatabase } from "./storage/postgres/runtime-store.ts";
import { startPGliteTestServer } from "./storage/postgres/test-database.ts";
import { SqliteRuntimeDatabase } from "./storage/sqlite/runtime-store.ts";

const origin = "http://localhost:3000";
const encryptionKey = "link-test-key";
const ownerHeader = "x-oo-connector-owner";
const workspaceId = "T0AAAA";
const alice = "U0ALICE";
const bob = "U0BOB";

const echo: ActionDefinition = {
  id: "github.echo",
  service: "github",
  name: "echo",
  description: "Echo the token that ran the action.",
  operationType: "write",
  requiredScopes: [],
  providerPermissions: [],
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
};

const manyScopes = Array.from({ length: 100 }, (_, index) => `scope-${index}-${"x".repeat(80)}`);

/** A provider that declares plain scopes, with no authorization options to pick them by. */
const plain: ProviderDefinition = {
  service: "plain",
  displayName: "Plain",
  categories: [],
  authTypes: ["oauth2"],
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://example.com/oauth/authorize",
      tokenUrl: "https://example.com/oauth/token",
      scopes: ["read", "write", ...manyScopes],
      tokenEndpointAuthMethod: "client_secret_post",
    },
  ],
  homepageUrl: "https://example.com",
  actions: [],
};

/** The real GitHub sign-in definition with one stand-in action, and the plain provider. */
const providers: ProviderDefinition[] = [{ ...github, actions: [echo] }, plain];

/** Stands in for GitHub: the code a browser brings back names the account it signed in to. */
const providerLoader: IProviderLoader = {
  async loadActionExecutor() {
    return async (_input, context) => {
      const credential = await context.getCredential("github");
      return { ok: true, output: { token: credential?.authType === "oauth2" ? credential.accessToken : null } };
    };
  },
  async loadProxyExecutor() {
    return undefined;
  },
  async loadCredentialValidators() {
    return {
      oauth2: async (credential) => ({
        profile: { accountId: credential.accessToken, displayName: credential.accessToken },
        grantedScopes: ["read:user", "repo"],
      }),
    };
  },
  async loadProviderOAuthRuntime() {
    return {
      exchangeCode: async ({ code }) => ({ accessToken: `token-of-${code}`, tokenType: "Bearer", metadata: {} }),
    };
  },
};

interface SlackAccount {
  workspaceId: string;
  userId: string;
}

const slackClientId = "slack-client";
const slackClientSecret = "slack-client-secret-value";

/**
 * Stands in for Slack's token and user info endpoints. A test signs someone in at the authorize address with
 * `signInToSlack`, and can spoil any answer with `spoil`.
 */
const slack = {
  codes: new Map<string, { account: SlackAccount; nonce: string; redirectUri: string }>(),
  tokens: new Map<string, SlackAccount>(),
  /** Every address asked, in order. */
  asked: [] as string[],
  /** Every secret value this stand-in issued or received. */
  secrets: [] as string[],
  spoil: {} as {
    token?: (answer: Record<string, unknown>) => unknown;
    claims?: (claims: Record<string, unknown>) => Record<string, unknown>;
    userInfo?: (answer: Record<string, unknown>) => unknown;
    status?: number;
    redirect?: string;
  },
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    slack.asked.push(request.url);
    if (slack.spoil.redirect) return new Response(null, { status: 307, headers: { location: slack.spoil.redirect } });
    const reply = (body: unknown) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status: slack.spoil.status ?? 200 });
    const subject = (account: SlackAccount) => `${account.workspaceId}-${account.userId}`;
    if (request.url === "https://slack.com/api/openid.connect.token") {
      const form = new URLSearchParams(await request.text());
      const grant = slack.codes.get(form.get("code") ?? "");
      slack.codes.delete(form.get("code") ?? "");
      if (form.get("client_id") !== slackClientId || form.get("client_secret") !== slackClientSecret) {
        return reply({ ok: false, error: "bad_client_secret" });
      }
      if (!grant || form.get("redirect_uri") !== grant.redirectUri) return reply({ ok: false, error: "invalid_code" });
      const accessToken = `slack-access-${crypto.randomUUID()}`;
      slack.tokens.set(accessToken, grant.account);
      const base = {
        iss: "https://slack.com",
        aud: slackClientId,
        exp: Math.floor(Date.now() / 1000) + 300,
        nonce: grant.nonce,
        sub: subject(grant.account),
      };
      const claims = slack.spoil.claims?.(base) ?? base;
      const idToken = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
      slack.secrets.push(accessToken, idToken);
      const answer = { ok: true, access_token: accessToken, id_token: idToken };
      return reply(slack.spoil.token?.(answer) ?? answer);
    }
    if (request.url === "https://slack.com/api/openid.connect.userInfo") {
      const account = slack.tokens.get((request.headers.get("authorization") ?? "").replace("Bearer ", ""));
      if (!account) return reply({ ok: false, error: "invalid_auth" });
      const answer = {
        ok: true,
        sub: subject(account),
        "https://slack.com/team_id": account.workspaceId,
        "https://slack.com/user_id": account.userId,
      };
      return reply(slack.spoil.userInfo?.(answer) ?? answer);
    }
    throw new Error(`Unexpected request to ${request.url}`);
  },
};

/** Sign one person in at the authorize address, giving the code Slack would send back. */
function signInToSlack(authorizationUrl: URL, account: SlackAccount): string {
  const code = `slack-code-${crypto.randomUUID()}`;
  slack.secrets.push(code);
  slack.codes.set(code, {
    account,
    nonce: authorizationUrl.searchParams.get("nonce")!,
    redirectUri: authorizationUrl.searchParams.get("redirect_uri")!,
  });
  return code;
}

beforeEach(() => {
  slack.codes.clear();
  slack.tokens.clear();
  slack.secrets = [];
  slack.asked = [];
  slack.spoil = {};
  vi.stubGlobal("fetch", slack.fetch);
});

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const close of closers.splice(0)) await close();
});

let postgres: Awaited<ReturnType<typeof startPGliteTestServer>> | undefined;
beforeAll(async () => {
  postgres = await startPGliteTestServer();
  await migratePostgresRuntimeDatabase({ connectionString: postgres.url, connectionTimeoutMs: 10_000 });
}, 30_000);
afterAll(async () => {
  await postgres?.close();
});

const backends = ["SQLite", "PostgreSQL", "MongoDB", "D1"] as const;
type Backend = (typeof backends)[number];

async function openDatabase(backend: Backend): Promise<RuntimeDatabase> {
  const secretCodec = new AesGcmSecretCodec(encryptionKey);
  if (backend === "D1") return new D1RuntimeDatabase(new SqliteD1Database(), { secretCodec });
  if (backend === "SQLite") {
    const database = new SqliteRuntimeDatabase(":memory:", { secretCodec });
    closers.push(() => database.close());
    return database;
  }
  if (backend === "PostgreSQL") {
    const database = await PostgresRuntimeDatabase.open(postgres!.url, { secretCodec });
    closers.push(() => database.close());
    await database.resetRuntimeData();
    return database;
  }
  const url = testMongoUrl("private_link");
  await emptyTestMongo(url);
  const database = await MongoRuntimeDatabase.open(url, { secretCodec });
  closers.push(() => database.close());
  return database;
}

async function createApp(
  database: RuntimeDatabase,
  options: Partial<ConnectAppOptions> = {},
): Promise<ConnectApp["app"]> {
  const { app } = await createConnectApp({
    catalog: createCatalogStore(providers, { executableActionIds: [echo.id] }),
    providerLoader,
    runtimeDatabase: database,
    publicOrigin: origin,
    configuredOrigin: origin,
    secretCodec: new AesGcmSecretCodec(encryptionKey),
    encryptionKey,
    slackClientId,
    slackClientSecret,
    adminToken: "admin",
    requireRuntimeAuth: true,
    transitFiles: new TransitFileService({
      rootDir: ".tmp/private-link-tests",
      publicOrigin: origin,
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
    ...options,
  });
  return app;
}

function admin(app: ConnectApp["app"], method: string, path: string, body?: unknown, owner?: string) {
  const headers: Record<string, string> = { authorization: "Bearer admin", "content-type": "application/json" };
  if (owner) headers[ownerHeader] = owner;
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** An app on one backend with a GitHub OAuth client configured. */
async function setUp(backend: Backend = "SQLite", options: Partial<ConnectAppOptions> = {}) {
  const database = await openDatabase(backend);
  const app = await createApp(database, options);
  const configured = await admin(app, "PUT", "/api/oauth/configs/github", {
    clientId: "client",
    clientSecret: "client-secret",
  });
  expect(configured.status).toBe(200);
  return { app, database };
}

const linkInput = {
  workspaceId,
  userId: alice,
  service: "github",
  connectionName: "default",
  scopes: ["read:user", "repo"],
  displayName: "Alice Example",
};

interface CreatedLink {
  url: string;
  ownerId: string;
  expiresAt: string;
}

/** Who each link made by `createLink` is for. */
const linkedPeople = new Map<string, SlackAccount>();

async function createLink(app: ConnectApp["app"], input: Partial<typeof linkInput> = {}): Promise<CreatedLink> {
  const full = { ...linkInput, ...input };
  const response = await admin(app, "POST", "/api/oauth/private-links", full);
  expect(response.status).toBe(200);
  const link = (await response.json()) as CreatedLink;
  linkedPeople.set(tokenOf(link), full);
  return link;
}

const tokenOf = (link: CreatedLink): string => new URL(link.url).searchParams.get("token")!;

const open = (app: ConnectApp["app"], token: string) => app.request(`/oauth/link?token=${encodeURIComponent(token)}`);

/** What a browser holds once it may agree to a link: its cookie and the form it would post. */
interface Agreement {
  cookie: string;
  fields: Record<string, string>;
}

/** The hidden values of a page's form. Every one of them is made of characters HTML leaves alone. */
function formFields(page: string): Record<string, string> {
  const inputs = page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g);
  return Object.fromEntries([...inputs].map((input) => [input[1]!, input[2]!]));
}

const cookiePair = (response: Response): string => response.headers.get("set-cookie")!.split(";")[0]!;

/** A browser on its way to Slack: it opened the link and pressed the sign-in button. */
interface AtSlack {
  cookie: string;
  authorizationUrl: URL;
  state: string;
}

function submit(app: ConnectApp["app"], path: string, agreement: Agreement, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: agreement.cookie, ...headers },
    body: new URLSearchParams(agreement.fields).toString(),
  });
}

/** What a browser holds after opening a link: its cookie and the sign-in form. */
async function visit(app: ConnectApp["app"], token: string): Promise<Agreement> {
  const response = await open(app, token);
  expect(response.status).toBe(200);
  return { cookie: cookiePair(response), fields: formFields(await response.text()) };
}

async function goToSlack(app: ConnectApp["app"], token: string): Promise<AtSlack> {
  const page = await visit(app, token);
  const authorizationUrl = await movesTo(await submit(app, "/oauth/link/slack", page));
  return { cookie: page.cookie, authorizationUrl, state: authorizationUrl.searchParams.get("state")! };
}

function slackReturns(app: ConnectApp["app"], query: Record<string, string>, cookie?: string) {
  return app.request(`/oauth/link/slack/callback?${new URLSearchParams(query)}`, {
    headers: cookie ? { cookie } : {},
  });
}

/** The answer to coming back from Slack as `account`. */
async function returnFromSlack(app: ConnectApp["app"], at: AtSlack, account: SlackAccount): Promise<Response> {
  return slackReturns(app, { state: at.state, code: signInToSlack(at.authorizationUrl, account) }, at.cookie);
}

async function agree(app: ConnectApp["app"], token: string): Promise<Agreement> {
  const at = await goToSlack(app, token);
  const response = await returnFromSlack(app, at, linkedPeople.get(token)!);
  expect(response.status).toBe(200);
  return { cookie: at.cookie, fields: formFields(await response.text()) };
}

function post(app: ConnectApp["app"], agreement: Agreement, headers: Record<string, string> = {}) {
  return submit(app, "/oauth/link", agreement, headers);
}

/** A post from someone who only has the link and never loaded the page. */
function confirm(app: ConnectApp["app"], token: string, headers: Record<string, string> = {}) {
  return post(app, { cookie: "", fields: { token } }, headers);
}

/** Where a page moves the browser on to. */
async function movesTo(response: Response): Promise<URL> {
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("content-security-policy")).toContain("form-action 'self';");
  const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(await response.text())![1]!;
  return new URL(target.replaceAll("&amp;", "&"));
}

interface SignIn {
  state: string;
  /** The `name=value` pair the browser sends back. */
  cookie: string;
  setCookie: string;
  authorizationUrl: URL;
}

async function startSignIn(app: ConnectApp["app"], token: string): Promise<SignIn> {
  const response = await post(app, await agree(app, token));
  const setCookie = response.headers.getSetCookie().find((cookie) => cookie.includes("oo_link_"))!;
  const authorizationUrl = await movesTo(response);
  return {
    state: authorizationUrl.searchParams.get("state")!,
    cookie: setCookie.split(";")[0]!,
    setCookie,
    authorizationUrl,
  };
}

function callback(app: ConnectApp["app"], query: Record<string, string>, cookie?: string) {
  return app.request(`/oauth/callback?${new URLSearchParams(query)}`, { headers: cookie ? { cookie } : {} });
}

/** Link one person's GitHub account from the link to the callback. */
async function linkAccount(app: ConnectApp["app"], userId: string, account: string): Promise<CreatedLink> {
  const link = await createLink(app, { userId });
  const signIn = await startSignIn(app, tokenOf(link));
  const done = await callback(app, { state: signIn.state, code: account }, signIn.cookie);
  expect(done.status).toBe(200);
  return link;
}

/** The token each of an owner's GitHub actions runs with. */
async function actingToken(app: ConnectApp["app"], owner: string): Promise<unknown> {
  const issued = await admin(app, "POST", "/api/runtime-tokens", { name: owner, allowedActions: ["*"] }, owner);
  const { token } = (await issued.json()) as { token: string };
  const run = await app.request("/v1/actions/github.echo", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ input: {} }),
  });
  return ((await run.json()) as { data?: { token: string } }).data?.token ?? run.status;
}

async function connectionsOf(app: ConnectApp["app"], owner: string): Promise<unknown[]> {
  const response = await admin(app, "GET", "/api/connections", undefined, owner);
  return (await response.json()) as unknown[];
}

const refusedText = "Ask for a new link";

async function expectRefused(response: Response, text: string = refusedText): Promise<void> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(response.status).toBeLessThan(500);
  expect(response.headers.get("content-type")).toContain("text/html");
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("set-cookie")?.includes("Max-Age=600") ?? false).toBe(false);
  expect(await response.text()).toContain(text);
}

describe.each(backends)("private account links on %s", (backend) => {
  it("lets two Slack people each link GitHub and act only through their own account", async () => {
    const { app } = await setUp(backend);

    const first = await linkAccount(app, alice, "alice-account");
    const second = await linkAccount(app, bob, "bob-account");

    expect(first.ownerId).not.toBe(second.ownerId);
    expect((await createLink(app)).ownerId).toBe(first.ownerId);
    expect(await actingToken(app, first.ownerId)).toBe("token-of-alice-account");
    expect(await actingToken(app, second.ownerId)).toBe("token-of-bob-account");
  });

  it("starts one sign-in for two simultaneous confirms on two servers", async () => {
    const { app, database } = await setUp(backend);
    const other = await createApp(database);
    const agreement = await agree(app, tokenOf(await createLink(app)));

    const responses = await Promise.all([post(app, agreement), post(other, agreement)]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 410]);
  });
});

describe.each(backends)("the private link flow on %s", (backend) => {
  it("spends nothing on a GET, however often it is repeated", async () => {
    const { app } = await setUp(backend);
    const token = tokenOf(await createLink(app));

    for (let attempt = 0; attempt < 3; attempt++) expect((await open(app, token)).status).toBe(200);

    await startSignIn(app, token);
  });

  it("refuses a used link, to look at and to confirm", async () => {
    const { app } = await setUp(backend);
    const token = tokenOf(await createLink(app));
    const agreement = await agree(app, token);
    await startSignIn(app, token);

    await expectRefused(await open(app, token));
    await expectRefused(await post(app, agreement));
  });

  it("refuses an expired link", async () => {
    const { app } = await setUp(backend);
    const link = await createLink(app);
    expect(Date.parse(link.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(15 * 60_000);

    const agreement = await agree(app, tokenOf(link));

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 15 * 60_000 + 1_000 });

    await expectRefused(await open(app, tokenOf(link)));
    await expectRefused(await post(app, agreement));
  });

  it("refuses an altered, foreign-signed, other-kind, other-version or missing link", async () => {
    const { app } = await setUp(backend);
    const token = tokenOf(await createLink(app));
    const [kind, version, id, expiry, payload, signature] = token.split(".") as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const resign = (parts: string[], key: string = encryptionKey) => signPrivateLink(key, parts);
    const flip = (value: string) => `${value.startsWith("A") ? "B" : "A"}${value.slice(1)}`;
    const forged = [
      [kind, version, crypto.randomUUID(), expiry, payload, signature].join("."),
      [kind, version, id, `${Number(expiry) + 3600}`, payload, signature].join("."),
      [kind, version, id, expiry, flip(payload), signature].join("."),
      [kind, version, id, expiry, payload, flip(signature)].join("."),
      `${token}.extra`,
      `${token}=`,
      await resign([kind, version, id, expiry, payload], "another-key"),
      // Properly signed, so only the named field is wrong.
      await resign(["login", version, id, expiry, payload]),
      await resign([kind, "1", id, expiry, payload]),
      await resign([kind, version, id, "soon", payload]),
      "",
      "not-a-link",
    ];
    expect(await resign([kind, version, id, expiry, payload])).toBe(token);
    const agreement = await agree(app, token);

    for (const altered of forged) {
      await expectRefused(await open(app, altered));
      await expectRefused(await post(app, { ...agreement, fields: { ...agreement.fields, token: altered } }));
    }
    await startSignIn(app, token);
  });

  it.each([
    ["no cookie", () => undefined],
    ["another browser's cookie", (signIn: SignIn) => `${signIn.cookie.split("=")[0]}=someone-else`],
  ])("refuses a callback with %s on success, refusal and a missing code", async (_name, cookieFor) => {
    const { app } = await setUp(backend);
    const link = await linkAccount(app, alice, "first-account");
    const before = await connectionsOf(app, link.ownerId);
    const signIn = await startSignIn(app, tokenOf(await createLink(app)));
    const cookie = cookieFor(signIn);

    await expectRefused(await callback(app, { state: signIn.state, code: "intruder" }, cookie));
    await expectRefused(await callback(app, { state: signIn.state, error: "access_denied" }, cookie));
    await expectRefused(await callback(app, { state: signIn.state }, cookie));

    expect(await connectionsOf(app, link.ownerId)).toEqual(before);
    expect(await actingToken(app, link.ownerId)).toBe("token-of-first-account");
    // Nothing above ended the sign-in: the browser that started it still finishes it.
    expect((await callback(app, { state: signIn.state, code: "second-account" }, signIn.cookie)).status).toBe(200);
    expect(await actingToken(app, link.ownerId)).toBe("token-of-second-account");
  });

  it("ends the sign-in when the right browser brings a refusal", async () => {
    const { app } = await setUp(backend);
    const signIn = await startSignIn(app, tokenOf(await createLink(app)));

    await expectRefused(await callback(app, { state: signIn.state, error: "access_denied" }, signIn.cookie));

    await expectRefused(await callback(app, { state: signIn.state, code: "late" }, signIn.cookie));
  });

  it("reconnects an account the owner already linked", async () => {
    const { app } = await setUp(backend);
    const link = await linkAccount(app, alice, "first-account");

    await linkAccount(app, alice, "second-account");

    expect(await connectionsOf(app, link.ownerId)).toHaveLength(1);
    expect(await actingToken(app, link.ownerId)).toBe("token-of-second-account");
  });
});

const wrongAccountText = "This link is not for the Slack account you signed in with.";
const slackFailedText = "Slack sign-in did not finish.";
const notSetUpText = "Private links are not set up on this server.";

describe.each(backends)("Sign in with Slack before a private link on %s", (backend) => {
  it.each([
    ["another user of the workspace", { workspaceId, userId: bob }],
    ["the same user id in another workspace", { workspaceId: "T0BBBB", userId: alice }],
  ])("refuses %s and leaves the link unused", async (_name, stranger) => {
    const { app } = await setUp(backend);
    const link = await createLink(app, { connectionName: "private-project" });
    const token = tokenOf(link);
    const at = await goToSlack(app, token);

    const response = await returnFromSlack(app, at, stranger);

    expect(response.status).toBe(403);
    const page = await response.text();
    expect(page).toContain(wrongAccountText);
    for (const value of ["Alice", workspaceId, alice, "GitHub", "private-project", link.ownerId, "<form"]) {
      expect(page).not.toContain(value);
    }
    await expectRefused(await confirm(app, token));
    await expectRefused(await post(app, { cookie: at.cookie, fields: { token } }));
    await startSignIn(app, token);
  });

  it("accepts a proof only for its own link and browser", async () => {
    const { app } = await setUp(backend);
    const token = tokenOf(await createLink(app));
    const otherToken = tokenOf(await createLink(app));
    const mine = await agree(app, token);
    const other = await visit(app, otherToken);
    const secondBrowser = await visit(app, token);
    const { proof } = mine.fields as { proof: string };

    // For another link of the same person, in the same browser and in a browser that holds that link's cookie.
    await expectRefused(
      await post(app, { cookie: `${mine.cookie}; ${other.cookie}`, fields: { token: otherToken, proof } }),
    );
    // The other link's cookie holding this browser's value, so only the link the proof names differs.
    const sameValue = `${other.cookie.split("=")[0]}=${mine.cookie.split("=")[1]}`;
    await expectRefused(await post(app, { cookie: sameValue, fields: { token: otherToken, proof } }));
    // In another browser, and in none.
    await expectRefused(await post(app, { cookie: secondBrowser.cookie, fields: mine.fields }));
    await expectRefused(await post(app, { cookie: "", fields: mine.fields }));
    // Altered, and signed for links rather than proofs.
    const parts = proof.split(".");
    const forged = [
      "",
      `${proof}x`,
      parts.with(4, bob).join("."),
      await signPrivateLink(encryptionKey, parts.slice(0, -1)),
      // Properly signed, but naming another Slack user or workspace than the link does.
      await signPrivateLink(encryptionKey, parts.slice(0, -1).with(3, bob), slackProofLabel),
      await signPrivateLink(encryptionKey, parts.slice(0, -1).with(2, "T0BBBB"), slackProofLabel),
    ];
    for (const altered of forged) {
      await expectRefused(await post(app, { cookie: mine.cookie, fields: { token, proof: altered } }));
    }

    expect((await post(app, mine)).status).toBe(200);
  });

  it("takes each return from Slack once, on either of two servers", async () => {
    const { app, database } = await setUp(backend);
    const other = await createApp(database);
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);
    const query = () => ({ state: at.state, code: signInToSlack(at.authorizationUrl, linkedPeople.get(token)!) });
    const [first, second] = [query(), query()];

    const responses = await Promise.all([slackReturns(app, first, at.cookie), slackReturns(other, second, at.cookie)]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
    await expectRefused(await slackReturns(app, query(), at.cookie));
  });

  it("refuses a return from Slack in another browser, which leaves it for the right one", async () => {
    const { app } = await setUp(backend);
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);
    const stranger = await visit(app, token);
    const code = signInToSlack(at.authorizationUrl, linkedPeople.get(token)!);
    const query = { state: at.state, code };

    await expectRefused(await slackReturns(app, query));
    await expectRefused(await slackReturns(app, query, stranger.cookie));
    await expectRefused(await slackReturns(app, { state: `${at.state}x`, code }, at.cookie));
    await expectRefused(await slackReturns(app, { state: "", code }, at.cookie));

    expect((await slackReturns(app, query, at.cookie)).status).toBe(200);
  });
});

describe("the Slack sign-in of a private link", () => {
  it("asks Slack for identity only, at Slack's own address, and names no workspace", async () => {
    const { app } = await setUp();

    const at = await goToSlack(app, tokenOf(await createLink(app)));

    expect(at.authorizationUrl.origin + at.authorizationUrl.pathname).toBe(
      "https://slack.com/openid/connect/authorize",
    );
    const { searchParams } = at.authorizationUrl;
    expect([...searchParams.keys()].sort()).toEqual([
      "client_id",
      "nonce",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    expect(searchParams.get("client_id")).toBe(slackClientId);
    expect(searchParams.get("response_type")).toBe("code");
    expect(searchParams.get("scope")).toBe("openid");
    expect(searchParams.get("redirect_uri")).toBe(`${origin}/oauth/link/slack/callback`);
  });

  it("gives each sign-in its own state and nonce", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));

    const [first, second] = [await goToSlack(app, token), await goToSlack(app, token)];

    expect(first.state).not.toBe(second.state);
    expect(first.authorizationUrl.searchParams.get("nonce")).not.toBe(
      second.authorizationUrl.searchParams.get("nonce"),
    );
  });

  it("refuses a cancelled Slack sign-in and leaves the link unused", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);

    await expectRefused(
      await slackReturns(app, { state: at.state, error: "access_denied" }, at.cookie),
      slackFailedText,
    );

    await startSignIn(app, token);
  });

  const without = (name: string) => (body: Record<string, unknown>) => ({ ...body, [name]: undefined });
  const change = (name: string, value: unknown) => (body: Record<string, unknown>) => ({ ...body, [name]: value });
  it.each([
    ["an error answer with HTTP 200", { token: () => ({ ok: false, error: "invalid_code" }) }],
    ["a token answer that is otherwise complete but not ok", { token: change("ok", false) }],
    ["user info that is otherwise complete but not ok", { userInfo: change("ok", false) }],
    ["an HTTP error", { status: 500 }],
    ["an answer that is not JSON", { token: () => "<html>" }],
    ["no id token", { token: without("id_token") }],
    ["no access token", { token: without("access_token") }],
    ["an id token that cannot be read", { token: change("id_token", "a.b.c") }],
    ["another nonce", { claims: change("nonce", "another") }],
    ["no nonce", { claims: without("nonce") }],
    ["another issuer", { claims: change("iss", "https://example.com") }],
    ["another audience", { claims: change("aud", "another-client") }],
    ["an expired id token", { claims: change("exp", 1) }],
    ["no expiry", { claims: without("exp") }],
    ["user info about another subject", { userInfo: change("sub", "another") }],
    ["no workspace claim", { userInfo: without("https://slack.com/team_id") }],
    ["no user claim", { userInfo: without("https://slack.com/user_id") }],
    ["an error from user info", { userInfo: () => ({ ok: false, error: "invalid_auth" }) }],
  ])("refuses %s and leaves the link unused", async (_name, spoil) => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);
    slack.spoil = spoil;

    await expectRefused(await returnFromSlack(app, at, linkedPeople.get(token)!), slackFailedText);

    slack.spoil = {};
    await startSignIn(app, token);
  });

  it("follows no redirect from Slack, which would carry the client secret elsewhere", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);
    slack.spoil = { redirect: "https://example.com/collect" };

    await expectRefused(await returnFromSlack(app, at, linkedPeople.get(token)!), slackFailedText);

    expect(slack.asked).toEqual(["https://slack.com/api/openid.connect.token"]);
  });

  it("refuses a proof five minutes after the Slack sign-in, while the link still opens", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const agreement = await agree(app, token);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 + 1_000 });

    await expectRefused(await post(app, agreement));
    await startSignIn(app, token);
  });

  it("starts no Slack sign-in for a used link, and one already started shows nothing", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app, { connectionName: "private-project" }));
    const page = await visit(app, token);
    const early = await goToSlack(app, token);
    await startSignIn(app, token);

    await expectRefused(await submit(app, "/oauth/link/slack", page));
    const response = await returnFromSlack(app, early, linkedPeople.get(token)!);

    expect(response.status).toBe(410);
    expect(await response.text()).not.toContain("private-project");
    expect(slack.asked).toHaveLength(2);
  });

  it("gives up on a Slack that does not answer", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);
    const asked = vi.fn();
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => {
      asked();
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const response = returnFromSlack(app, at, linkedPeople.get(token)!);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(10_000);

    await expectRefused(await response, slackFailedText);
  });

  it.each([
    ["neither setting", { slackClientId: undefined, slackClientSecret: undefined }],
    ["no client id", { slackClientId: undefined }],
    ["no client secret", { slackClientSecret: undefined }],
    ["a blank client secret", { slackClientSecret: "  " }],
  ])("is refused with %s, when making a link and at every step of opening one", async (_name, missing) => {
    const { app, database } = await setUp();
    const off = await createApp(database, missing);
    const token = tokenOf(await createLink(app));
    const page = await visit(app, token);
    const at = await goToSlack(app, token);
    const agreement = await agree(app, token);

    const made = await admin(off, "POST", "/api/oauth/private-links", linkInput);
    expect(made.status).toBe(503);
    expect(await made.text()).toContain("OOMOL_CONNECT_SLACK_CLIENT_SECRET");
    for (const response of [
      await open(off, token),
      await submit(off, "/oauth/link/slack", page),
      await returnFromSlack(off, at, linkedPeople.get(token)!),
      await post(off, agreement),
    ]) {
      expect(response.status).toBe(503);
      expect(await response.text()).toContain(notSetUpText);
    }
    expect((await post(app, agreement)).status).toBe(200);
  });

  it("logs no secret, code, token or link", async () => {
    const lines: unknown[] = [];
    const record = (...values: unknown[]) => void lines.push(values);
    const logger = { info: record, warn: record, error: record, debug: record } as unknown as RuntimeLogger;
    const { app } = await setUp("SQLite", { logger });
    const token = tokenOf(await createLink(app));
    const at = await goToSlack(app, token);
    slack.spoil = { token: () => ({ ok: false, error: slackClientSecret }) };
    await returnFromSlack(app, at, linkedPeople.get(token)!);
    slack.spoil = { claims: (claims) => ({ ...claims, nonce: "another" }) };
    await returnFromSlack(app, await goToSlack(app, token), linkedPeople.get(token)!);
    slack.spoil = {};
    await startSignIn(app, token);

    const written = JSON.stringify(lines);
    for (const secret of [slackClientSecret, token, at.state, ...slack.secrets]) {
      expect(written).not.toContain(secret);
    }
    expect(written).toContain("private_link_slack_failed");
  });

  it("is never stored by a cache", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const page = await visit(app, token);
    const start = await submit(app, "/oauth/link/slack", page);
    expect(start.headers.get("cache-control")).toBe("no-store");
    const at = await goToSlack(app, token);
    const back = await returnFromSlack(app, at, linkedPeople.get(token)!);
    expect(back.headers.get("cache-control")).toBe("no-store");
    expect(back.headers.get("referrer-policy")).toBe("no-referrer");
    expect(back.headers.get("content-security-policy")).toContain("form-action 'self';");
  });
});

describe("the private link page and request", () => {
  it("names no person, workspace, provider or connection before the Slack sign-in", async () => {
    const { app } = await setUp();
    const link = await createLink(app, { connectionName: "private-project" });

    const response = await open(app, tokenOf(link));

    const page = (await response.text()).replace(tokenOf(link), "");
    for (const value of ["Alice", workspaceId, alice, "GitHub", "private-project", "read:user", link.ownerId]) {
      expect(page).not.toContain(value);
    }
    expect(page).toContain("Sign in with Slack");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-security-policy")).toContain("form-action 'self';");
  });

  it("shows the provider, person, workspace and exact scopes, with every value as text", async () => {
    const { app } = await setUp();
    const displayName = `<script>alert(1)</script>"'&`;

    const token = tokenOf(await createLink(app, { displayName }));
    const response = await returnFromSlack(app, await goToSlack(app, token), linkedPeople.get(token)!);

    const page = await response.text();
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(page).not.toContain("<script");
    expect(page).toContain("GitHub");
    expect(page).toContain(workspaceId);
    expect([...page.matchAll(/<li><code>([^<]*)<\/code>/g)].map((match) => match[1])).toEqual(["read:user", "repo"]);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const policy = response.headers.get("content-security-policy")!;
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("form-action 'self';");
    expect(policy).not.toContain("github.com");
    expect(policy).toMatch(/style-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(policy).not.toContain("unsafe");
  });

  it("names the connection and says an account already on it will be replaced", async () => {
    const { app } = await setUp();

    const token = tokenOf(await createLink(app, { connectionName: "work" }));
    const page = await (await returnFromSlack(app, await goToSlack(app, token), linkedPeople.get(token)!)).text();

    expect(page).toContain("<code>work</code>");
    expect(page).toContain("An account already connected under this name will be replaced.");
  });

  it("refuses a sign-in start without the value of the browser that loaded the page", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const mine = await visit(app, token);
    const theirs = await visit(app, token);
    const start = (cookie: string, fields: Record<string, string>) =>
      submit(app, "/oauth/link/slack", { cookie, fields });

    // Another site can submit the link, but has neither the cookie nor the form value.
    await expectRefused(await start("", { token }));
    await expectRefused(await start("", mine.fields));
    await expectRefused(await start(mine.cookie, { token }));
    await expectRefused(await start(theirs.cookie, mine.fields));

    expect((await start(mine.cookie, mine.fields)).status).toBe(200);
  });

  it("does not start a Slack sign-in for a cross-site post", async () => {
    const { app } = await setUp();
    const page = await visit(app, tokenOf(await createLink(app)));

    for (const site of ["cross-site", "same-site"]) {
      await expectRefused(await submit(app, "/oauth/link/slack", page, { "sec-fetch-site": site }));
    }
  });

  it("lets two links be open in one browser at once", async () => {
    const { app } = await setUp();
    const first = await agree(app, tokenOf(await createLink(app)));
    const second = await agree(app, tokenOf(await createLink(app, { userId: bob })));
    const cookie = `${first.cookie}; ${second.cookie}`;

    expect((await post(app, { cookie, fields: first.fields })).status).toBe(200);
    expect((await post(app, { cookie, fields: second.fields })).status).toBe(200);
  });

  it("keeps the browser's value when the same link is opened twice", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const first = await visit(app, token);

    const again = await app.request(`/oauth/link?token=${encodeURIComponent(token)}`, {
      headers: { cookie: first.cookie },
    });

    expect(formFields(await again.text())).toEqual(first.fields);
  });

  it("asks the provider for exactly the named scopes", async () => {
    const { app } = await setUp();

    const signIn = await startSignIn(app, tokenOf(await createLink(app, { scopes: ["read:user"] })));

    expect(signIn.authorizationUrl.origin + signIn.authorizationUrl.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(signIn.authorizationUrl.searchParams.get("scope")).toBe("read:user");
    expect(signIn.authorizationUrl.searchParams.get("redirect_uri")).toBe(`${origin}/oauth/callback`);
  });

  it("narrows a provider without authorization options to the named scopes", async () => {
    const { app } = await setUp();
    await admin(app, "PUT", "/api/oauth/configs/plain", { clientId: "client", clientSecret: "client-secret" });

    const signIn = await startSignIn(app, tokenOf(await createLink(app, { service: "plain", scopes: ["read"] })));

    expect(signIn.authorizationUrl.searchParams.get("scope")).toBe("read");
  });

  it("refuses to make a link too long to be opened", async () => {
    const { app } = await setUp();
    await admin(app, "PUT", "/api/oauth/configs/plain", { clientId: "client", clientSecret: "client-secret" });

    const response = await admin(app, "POST", "/api/oauth/private-links", {
      ...linkInput,
      service: "plain",
      scopes: manyScopes,
    });

    expect(response.status).toBe(400);
  });

  it("carries no name, workspace, user or connection in the clear", async () => {
    const { app } = await setUp();

    const link = await createLink(app, { connectionName: "private-project" });

    const token = tokenOf(link);
    const readable = [token, ...token.split(".").map((part) => Buffer.from(part, "base64url").toString("utf8"))].join();
    for (const value of ["Alice", workspaceId, alice, "private-project", link.ownerId]) {
      expect(readable).not.toContain(value);
    }
    expect(link.url.startsWith(`${origin}/oauth/link?token=`)).toBe(true);
  });

  it.each([
    ["no scopes", { scopes: undefined }],
    ["an empty scope list", { scopes: [] }],
    ["a scope the provider does not offer", { scopes: ["read:user", "admin:org"] }],
    ["a list without a scope the provider requires", { scopes: ["repo"] }],
    ["a workspace id with a separator", { workspaceId: "T0AAAA:U0" }],
    ["a lower-case user id", { userId: "u0alice" }],
    ["an empty display name", { displayName: " " }],
    ["a display name with a line break", { displayName: "a\nb" }],
    ["a display name with a text-direction override", { displayName: "Alice \u202E example" }],
    ["a display name with a direction mark", { displayName: "Alice\u200F" }],
    ["a bad connection name", { connectionName: "a b" }],
    ["an unknown service", { service: "nowhere" }],
  ])("refuses to make a link with %s", async (_name, change) => {
    const { app } = await setUp();

    const response = await admin(app, "POST", "/api/oauth/private-links", { ...linkInput, ...change });

    expect([400, 404]).toContain(response.status);
  });

  it("makes links for the administrator only", async () => {
    const { app } = await setUp();

    const response = await app.request("/api/oauth/private-links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(linkInput),
    });

    expect(response.status).toBe(401);
  });

  it("does not start a sign-in for a cross-site post, and leaves the link unused", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));

    const agreement = await agree(app, token);

    for (const site of ["cross-site", "same-site"]) {
      await expectRefused(await post(app, agreement, { "sec-fetch-site": site }));
    }
    await expectRefused(await confirm(app, "", { "sec-fetch-site": "same-origin" }));
    expect((await post(app, agreement, { "sec-fetch-site": "same-origin" })).status).toBe(200);
  });

  it("reads no more than a link's worth of an anonymous post", async () => {
    const { app } = await setUp();

    expect((await confirm(app, "x".repeat(20_000))).status).toBe(413);
  });

  it("keeps the link spent when the sign-in cannot be saved", async () => {
    const { app, database } = await setUp();
    const token = tokenOf(await createLink(app));
    const create = vi
      .spyOn(database.connectionRequestStore, "create")
      .mockRejectedValueOnce(new Error("The database is gone."));
    const agreement = await agree(app, token);

    expect((await post(app, agreement)).status).toBe(500);
    create.mockRestore();

    await expectRefused(await post(app, agreement));
  });

  it("sets a browser cookie that is HttpOnly, SameSite=Lax and, on HTTPS, Secure", async () => {
    const local = await setUp();
    const localSignIn = await startSignIn(local.app, tokenOf(await createLink(local.app)));
    const publicOrigin = "https://connect.example.com";
    const hosted = await setUp("SQLite", { publicOrigin, configuredOrigin: publicOrigin });
    const link = await createLink(hosted.app);
    // A proxy that ends TLS passes the request on over HTTP; the configured origin decides.
    const hostedSignIn = await startSignIn(hosted.app, tokenOf(link));

    for (const signIn of [localSignIn, hostedSignIn]) {
      expect(signIn.setCookie).toContain("HttpOnly");
      expect(signIn.setCookie).toContain("SameSite=Lax");
      expect(signIn.setCookie).toContain("Max-Age=600");
      expect(signIn.setCookie).not.toContain("Domain=");
    }
    expect(localSignIn.cookie.startsWith("oo_link_")).toBe(true);
    expect(localSignIn.setCookie).toContain("Path=/oauth/callback");
    expect(localSignIn.setCookie).not.toContain("Secure");
    expect(hostedSignIn.cookie.startsWith("__Host-oo_link_")).toBe(true);
    expect(hostedSignIn.setCookie).toContain("Path=/;");
    expect(hostedSignIn.setCookie).toContain("Secure");
    expect(link.url.startsWith(`${publicOrigin}/oauth/link?`)).toBe(true);
  });

  it("never accepts a cookie without the __Host- prefix on HTTPS", async () => {
    const publicOrigin = "https://connect.example.com";
    const { app } = await setUp("SQLite", { publicOrigin, configuredOrigin: publicOrigin });
    const token = tokenOf(await createLink(app));
    const agreement = await agree(app, token);
    expect(agreement.cookie.startsWith("__Host-")).toBe(true);
    const unprefixed = (cookie: string): string => cookie.slice("__Host-".length);

    await expectRefused(await post(app, { ...agreement, cookie: unprefixed(agreement.cookie) }));
    const signIn = await startSignIn(app, token);
    await expectRefused(await callback(app, { state: signIn.state, code: "planted" }, unprefixed(signIn.cookie)));
    expect((await callback(app, { state: signIn.state, code: "own" }, signIn.cookie)).status).toBe(200);
  });

  it("takes the public origin from configuration, not from the request", async () => {
    const { app } = await setUp();

    const response = await app.request("http://attacker.example/api/oauth/private-links", {
      method: "POST",
      headers: {
        authorization: "Bearer admin",
        "content-type": "application/json",
        "x-forwarded-host": "attacker.example",
      },
      body: JSON.stringify(linkInput),
    });

    expect(((await response.json()) as CreatedLink).url.startsWith(`${origin}/`)).toBe(true);
  });

  it.each([
    ["no configured origin", { configuredOrigin: undefined }, "OOMOL_CONNECT_ORIGIN"],
    ["an HTTP origin that is not loopback", { configuredOrigin: "http://connect.example.com" }, "HTTPS"],
    ["no encryption key", { encryptionKey: undefined, secretCodec: new PlainTextSecretCodec() }, "ENCRYPTION_KEY"],
  ])("refuses the feature with %s", async (_name, options, named) => {
    const app = await createApp(await openDatabase("SQLite"), options);

    const made = await admin(app, "POST", "/api/oauth/private-links", linkInput);

    expect(made.status).toBe(503);
    expect(await made.text()).toContain(named);
    expect((await open(app, "anything")).status).toBe(503);
    expect((await confirm(app, "anything")).status).toBe(503);
  });

  it("refuses a link when the OAuth client redirects somewhere the cookie cannot follow", async () => {
    const { app } = await setUp();
    await admin(app, "PUT", "/api/oauth/configs/github", {
      clientId: "client",
      clientSecret: "client-secret",
      redirectUri: "https://elsewhere.example.com/oauth/callback",
    });

    const response = await admin(app, "POST", "/api/oauth/private-links", linkInput);

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("redirect");
  });

  it.each(["SQLite", "PostgreSQL", "MongoDB"] as const)(
    "refuses a link made before a data reset on %s, and opening it creates no person",
    async (backend) => {
      const { app, database } = await setUp(backend);
      const token = tokenOf(await createLink(app));
      const agreement = await agree(app, token);
      await (database as RuntimeDatabase & { resetRuntimeData(): void | Promise<void> }).resetRuntimeData();
      await admin(app, "PUT", "/api/oauth/configs/github", { clientId: "client", clientSecret: "client-secret" });

      await expectRefused(await open(app, token));
      await expectRefused(await post(app, agreement));

      expect(await database.slackPersonStore.findOwner(workspaceId, alice)).toBeUndefined();
    },
  );

  it("finishes an administrator-started sign-in without any cookie", async () => {
    const { app } = await setUp();
    const started = await admin(
      app,
      "POST",
      "/api/oauth/connection-requests",
      { service: "github", connectionName: "default" },
      "owner-a",
    );
    const { stateHandle } = (await started.json()) as { stateHandle: string };

    const done = await callback(app, { state: stateHandle, code: "admin-account" });

    expect(done.status).toBe(200);
    expect(await actingToken(app, "owner-a")).toBe("token-of-admin-account");
  });

  it("logs no link, state, cookie value or code", async () => {
    const lines: string[] = [];
    const record = (fields: Record<string, unknown>, message: string): void => {
      lines.push(JSON.stringify(fields) + message);
    };
    const logger: RuntimeLogger = { info: record, warn: record, error: record };
    const { app } = await setUp("SQLite", { logger });
    const token = tokenOf(await createLink(app));
    const agreement = await agree(app, token);
    const signIn = await startSignIn(app, token);
    await callback(app, { state: signIn.state, code: "secret-code" });
    await callback(app, { state: signIn.state, error: "access_denied" });
    await callback(app, { state: signIn.state, code: "secret-code" }, signIn.cookie);
    await post(app, agreement);

    const log = lines.join("\n");

    expect(log).toContain("private link");
    for (const secret of [token, signIn.state, signIn.cookie.split("=")[1]!, "secret-code", "Alice"]) {
      expect(log).not.toContain(agreement.cookie.split("=")[1]!);
      expect(log).not.toContain(secret);
    }
  });
});

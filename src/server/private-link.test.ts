// Added for crew-connect. See NOTICE.md.
import type { ActionDefinition, ProviderDefinition, RuntimeLogger } from "../core/types.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { ConnectApp, ConnectAppOptions } from "./connect-app.ts";
import type { RuntimeDatabase } from "./storage/runtime-database.ts";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { signPrivateLink } from "../oauth/private-link-token.ts";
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

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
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

async function createLink(app: ConnectApp["app"], input: Partial<typeof linkInput> = {}): Promise<CreatedLink> {
  const response = await admin(app, "POST", "/api/oauth/private-links", { ...linkInput, ...input });
  expect(response.status).toBe(200);
  return (await response.json()) as CreatedLink;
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

async function agree(app: ConnectApp["app"], token: string): Promise<Agreement> {
  const response = await open(app, token);
  expect(response.status).toBe(200);
  return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, fields: formFields(await response.text()) };
}

function post(app: ConnectApp["app"], agreement: Agreement, headers: Record<string, string> = {}) {
  return app.request("/oauth/link", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: agreement.cookie, ...headers },
    body: new URLSearchParams(agreement.fields).toString(),
  });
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

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(response.status).toBeLessThan(500);
  expect(response.headers.get("content-type")).toContain("text/html");
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("set-cookie")?.includes("Max-Age=600") ?? false).toBe(false);
  expect(await response.text()).toContain(refusedText);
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

describe("the private link page and request", () => {
  it("shows the provider, person, workspace and exact scopes, with every value as text", async () => {
    const { app } = await setUp();
    const displayName = `<script>alert(1)</script>"'&`;

    const response = await open(app, tokenOf(await createLink(app, { displayName })));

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

    const page = await (await open(app, tokenOf(await createLink(app, { connectionName: "work" })))).text();

    expect(page).toContain("<code>work</code>");
    expect(page).toContain("An account already connected under this name will be replaced.");
  });

  it("refuses a confirm without the value of the browser that loaded the page, and leaves the link unused", async () => {
    const { app } = await setUp();
    const token = tokenOf(await createLink(app));
    const mine = await agree(app, token);
    const theirs = await agree(app, token);

    // Another site can submit the link, but has neither the cookie nor the form value.
    await expectRefused(await confirm(app, token));
    await expectRefused(await post(app, { cookie: "", fields: mine.fields }));
    await expectRefused(await post(app, { cookie: mine.cookie, fields: { token } }));
    await expectRefused(await post(app, { cookie: theirs.cookie, fields: mine.fields }));

    expect((await post(app, mine)).status).toBe(200);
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
    const first = await agree(app, token);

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

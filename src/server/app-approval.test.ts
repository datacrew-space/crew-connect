// Added for crew-connect. See NOTICE.md.
import type { ActionDefinition } from "../core/types.ts";
import type { OwnerId } from "../owner.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { ConnectApp } from "./connect-app.ts";
import type { RuntimeDatabase } from "./storage/runtime-database.ts";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { provider as github } from "../providers/github/definition.ts";
import { routeClasses } from "./api/route-classes.ts";
import { createConnectApp } from "./connect-app.ts";
import { TransitFileService } from "./files/transit-files.ts";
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
const encryptionKey = "approval-test-key";
const workspaceId = "T0AAAA";
const alice = "U0ALICE";
const bob = "U0BOB";

function action(name: string): ActionDefinition {
  return {
    id: `github.${name}`,
    service: "github",
    name,
    description: `Test action ${name}.`,
    operationType: "write",
    requiredScopes: [],
    providerPermissions: [],
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
  };
}

const echo = action("echo");
const other = action("other");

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

/** Stands in for Slack: each code names the account that signed in and the nonce of that sign-in. */
const slackCodes = new Map<string, { account: SlackAccount; nonce: string }>();

async function slackFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const subject = (account: SlackAccount) => `${account.workspaceId}-${account.userId}`;
  if (request.url === "https://slack.com/api/openid.connect.token") {
    const grant = slackCodes.get(new URLSearchParams(await request.text()).get("code") ?? "")!;
    const claims = {
      iss: "https://slack.com",
      aud: "slack-client",
      exp: Math.floor(Date.now() / 1000) + 300,
      nonce: grant.nonce,
      sub: subject(grant.account),
    };
    const idToken = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    return Response.json({ ok: true, access_token: JSON.stringify(grant.account), id_token: idToken });
  }
  if (request.url === "https://slack.com/api/openid.connect.userInfo") {
    const account = JSON.parse(request.headers.get("authorization")!.replace("Bearer ", "")) as SlackAccount;
    return Response.json({
      ok: true,
      sub: subject(account),
      "https://slack.com/team_id": account.workspaceId,
      "https://slack.com/user_id": account.userId,
    });
  }
  throw new Error(`Unexpected request to ${request.url}`);
}

const closers: (() => void | Promise<void>)[] = [];
beforeEach(() => {
  slackCodes.clear();
  vi.stubGlobal("fetch", slackFetch);
});
afterEach(async () => {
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
type Database = RuntimeDatabase & { deleteOwner(owner: OwnerId): Promise<void> };

async function openDatabase(backend: Backend): Promise<Database> {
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
  const url = testMongoUrl("app_approval");
  await emptyTestMongo(url);
  const database = await MongoRuntimeDatabase.open(url, { secretCodec });
  closers.push(() => database.close());
  return database;
}

type App = ConnectApp["app"];

async function createApp(database: RuntimeDatabase, adminToken = "admin"): Promise<App> {
  const { app } = await createConnectApp({
    catalog: createCatalogStore([{ ...github, actions: [echo, other] }], {
      executableActionIds: [echo.id, other.id],
    }),
    providerLoader,
    runtimeDatabase: database,
    publicOrigin: origin,
    configuredOrigin: origin,
    secretCodec: new AesGcmSecretCodec(encryptionKey),
    encryptionKey,
    slackClientId: "slack-client",
    slackClientSecret: "slack-client-secret-value",
    adminToken,
    requireRuntimeAuth: true,
    transitFiles: new TransitFileService({
      rootDir: ".tmp/app-approval-tests",
      publicOrigin: origin,
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
  });
  return app;
}

function call(app: App, token: string, method: string, path: string, body?: unknown, headers = {}) {
  return app.request(path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const admin = (app: App, method: string, path: string, body?: unknown) => call(app, "admin", method, path, body);

async function json<T>(response: Response | Promise<Response>): Promise<T> {
  const answer = await response;
  expect(answer.status).toBe(200);
  return (await answer.json()) as T;
}

interface ClientApp {
  id: string;
  key: string;
}

const register = (app: App, name: string) => json<ClientApp>(admin(app, "POST", "/api/client-apps", { name }));

interface Link {
  url: string;
  ownerId: OwnerId;
}

const tokenOf = (link: Link): string => new URL(link.url).searchParams.get("token")!;

/** What a browser holds on a page of a link: its cookie and the values the page's form posts. */
interface Agreement {
  cookie: string;
  fields: Record<string, string>;
}

const formFields = (page: string): Record<string, string> =>
  Object.fromEntries(
    [...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((input) => [input[1]!, input[2]!]),
  );

function submit(app: App, path: string, agreement: Agreement) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: agreement.cookie },
    body: new URLSearchParams(agreement.fields).toString(),
  });
}

async function movesTo(response: Response): Promise<URL> {
  expect(response.status).toBe(200);
  const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(await response.text())![1]!;
  return new URL(target.replaceAll("&amp;", "&"));
}

/** Open a link and sign in to Slack as `userId`. */
async function signIn(app: App, token: string, userId: string) {
  const opened = await app.request(`/oauth/link?token=${encodeURIComponent(token)}`);
  if (opened.status !== 200) return { response: opened, cookie: "" };
  const cookie = opened.headers.get("set-cookie")!.split(";")[0]!;
  const moved = await submit(app, "/oauth/link/slack", { cookie, fields: formFields(await opened.text()) });
  const slackUrl = await movesTo(moved);
  const code = `code-${crypto.randomUUID()}`;
  slackCodes.set(code, { account: { workspaceId, userId }, nonce: slackUrl.searchParams.get("nonce")! });
  const state = slackUrl.searchParams.get("state")!;
  const response = await app.request(`/oauth/link/slack/callback?${new URLSearchParams({ state, code })}`, {
    headers: { cookie },
  });
  return { response, cookie };
}

/** The page a signed-in person sees, ready to post. */
async function page(app: App, token: string, userId: string) {
  const { response, cookie } = await signIn(app, token, userId);
  expect(response.status).toBe(200);
  const html = await response.text();
  return { html, agreement: { cookie, fields: formFields(html) } };
}

/** Connect `userId`'s GitHub account `account`. Returns the person's owner and the page they agreed on. */
async function connect(app: App, userId: string, account: string, extra: Record<string, unknown> = {}) {
  const link = await json<Link>(
    admin(app, "POST", "/api/oauth/private-links", {
      workspaceId,
      userId,
      service: "github",
      connectionName: "default",
      scopes: ["read:user", "repo"],
      displayName: userId,
      ...extra,
    }),
  );
  const { html, agreement } = await page(app, tokenOf(link), userId);
  const confirmed = await submit(app, "/oauth/link", agreement);
  const stateCookie = confirmed.headers.getSetCookie().find((cookie) => cookie.includes("oo_link_"))!;
  const state = (await movesTo(confirmed)).searchParams.get("state")!;
  const done = await app.request(`/oauth/callback?${new URLSearchParams({ state, code: account })}`, {
    headers: { cookie: stateCookie.split(";")[0]! },
  });
  expect(done.status).toBe(200);
  return { owner: link.ownerId, html };
}

const wanted = (userId: string, extra: Record<string, unknown> = {}) => ({
  workspaceId,
  userId,
  service: "github",
  connectionName: "default",
  actions: [echo.id],
  ...extra,
});

const askApproval = (app: App, client: ClientApp, userId: string, extra: Record<string, unknown> = {}) =>
  call(app, client.key, "POST", "/v1/approval-links", wanted(userId, extra));

/** Ask for an approval and have the person give it. */
async function approve(app: App, client: ClientApp, userId: string, scheduled = false) {
  const link = await json<Link>(askApproval(app, client, userId));
  const { html, agreement } = await page(app, tokenOf(link), userId);
  if (scheduled) agreement.fields.scheduled = "on";
  expect((await submit(app, "/oauth/link", agreement)).status).toBe(200);
  return { html };
}

function run(app: App, client: ClientApp, owner: string, headers = {}, actionId = echo.id) {
  return call(
    app,
    client.key,
    "POST",
    `/v1/actions/${actionId}`,
    { input: {} },
    { "x-oo-connector-owner": owner, ...headers },
  );
}

/** The one answer every unapproved request gets. Returns its whole body, without the run's own id. */
async function expectRefused(response: Response | Promise<Response>): Promise<string> {
  const answer = await response;
  const body = (await answer.json()) as { errorCode: string; message: string };
  expect({ status: answer.status, errorCode: body.errorCode }).toEqual({
    status: 403,
    errorCode: "app_approval_required",
  });
  return JSON.stringify({ ...body, meta: undefined });
}

const tokenUsed = async (response: Response | Promise<Response>): Promise<string> =>
  (await json<{ data: { token: string } }>(response)).data.token;

interface Approval {
  id: string;
  appId: string;
  ownerId: string;
  actions: string[];
  scheduled: boolean;
}

const approvals = async (app: App) =>
  (await json<{ approvals: Approval[] }>(admin(app, "GET", "/api/app-approvals"))).approvals;

const withdrawAll = async (app: App) => {
  for (const approval of await approvals(app)) {
    await json(admin(app, "DELETE", `/api/app-approvals/${approval.id}`));
  }
};

describe.each(backends)("app approvals on %s", (backend) => {
  async function setUp() {
    const database = await openDatabase(backend);
    const app = await createApp(database);
    await json(admin(app, "PUT", "/api/oauth/configs/github", { clientId: "client", clientSecret: "client-secret" }));
    const bot = await register(app, "Slack bot");
    const second = await register(app, "Second app");
    return { app, database, bot, second };
  }

  it("lets a second app in by approval and out again by withdrawal", async () => {
    const { app, second } = await setUp();
    const { owner } = await connect(app, alice, "work");

    await expectRefused(run(app, second, owner));
    const { html } = await approve(app, second, alice);
    expect(html).toContain("Second app");
    expect(html).toContain(echo.id);
    expect(html).toContain("token-of-work");
    expect(await tokenUsed(run(app, second, owner))).toBe("token-of-work");

    const runs = await json<{ items: { app?: { id: string; name: string } }[] }>(
      call(app, "admin", "GET", "/api/runs", undefined, { "x-oo-connector-owner": owner }),
    );
    expect(runs.items[0]!.app).toEqual({ id: second.id, name: "Second app" });

    const link = await json<Link>(admin(app, "POST", "/api/oauth/approval-pages", { workspaceId, userId: alice }));
    const mine = await page(app, tokenOf(link), alice);
    expect(mine.html).toContain("Second app");
    expect((await submit(app, "/oauth/link", mine.agreement)).status).toBe(200);
    await expectRefused(run(app, second, owner));
    expect(await approvals(app)).toEqual([]);
  });

  it("lets the administrator withdraw", async () => {
    const { app, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    await approve(app, second, alice);

    const [approval] = await approvals(app);
    expect(approval).toMatchObject({ appId: second.id, ownerId: owner, actions: [echo.id], scheduled: false });
    await withdrawAll(app);
    await expectRefused(run(app, second, owner));
  });

  it("gives every unapproved request one answer", async () => {
    const { app, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    await connect(app, alice, "home", { connectionName: "home" });
    const bobs = await connect(app, bob, "bob");
    await approve(app, second, alice);

    const answers = [
      // Another action, connection or person than the approved ones.
      await expectRefused(run(app, second, owner, {}, other.id)),
      await expectRefused(run(app, second, owner, { "x-oo-connector-alias": "home" })),
      await expectRefused(run(app, second, bobs.owner)),
      // A person and a connection that do not exist.
      await expectRefused(run(app, second, crypto.randomUUID())),
      await expectRefused(run(app, second, owner, { "x-oo-connector-alias": "missing" })),
      await expectRefused(run(app, second, owner, { "x-oo-connector-app-id": crypto.randomUUID() })),
    ];
    // The action's id is the only thing an answer repeats, and it came from the request.
    expect(new Set(answers.map((answer) => answer.replaceAll(other.id, echo.id))).size).toBe(1);
  });

  it("refuses scheduled use unless its owner switched it on", async () => {
    const { app, bot, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    const { html } = await approve(app, second, alice);
    expect(html).toContain('<input type="checkbox" name="scheduled">');
    await approve(app, bot, alice, true);

    const scheduled = { "x-oo-connector-scheduled": "true" };
    await expectRefused(run(app, second, owner, scheduled));
    expect(await tokenUsed(run(app, bot, owner, scheduled))).toBe("token-of-work");
    expect(await tokenUsed(run(app, second, owner))).toBe("token-of-work");
  });

  it("keeps one app away from another's approval and saved answers", async () => {
    const { app, bot, second } = await setUp();
    const { owner } = await connect(app, alice, "work");

    expect((await askApproval(app, second, alice, { appId: bot.id })).status).toBe(400);
    await approve(app, second, alice);
    await expectRefused(run(app, bot, owner));

    const key = { "idempotency-key": "same-key" };
    expect(await tokenUsed(run(app, second, owner, key))).toBe("token-of-work");
    await expectRefused(run(app, bot, owner, key));
    await withdrawAll(app);
    await expectRefused(run(app, second, owner, key));
  });

  it("uses an approval link once and only for its person", async () => {
    const { app, second } = await setUp();
    await connect(app, alice, "work");
    await connect(app, bob, "bob");

    const link = await json<Link>(askApproval(app, second, alice));
    expect((await signIn(app, tokenOf(link), bob)).response.status).toBe(403);
    expect(await approvals(app)).toEqual([]);

    const { agreement } = await page(app, tokenOf(link), alice);
    expect((await submit(app, "/oauth/link", agreement)).status).toBe(200);
    expect((await submit(app, "/oauth/link", agreement)).status).toBe(410);
    expect((await signIn(app, tokenOf(link), alice)).response.status).toBe(410);
    expect(await approvals(app)).toHaveLength(1);
  });

  it("approves only the app an account was linked through", async () => {
    const { app, bot, second } = await setUp();

    const { owner, html } = await connect(app, alice, "work", { appId: bot.id, actions: [echo.id] });

    expect(html).toContain("Slack bot");
    expect(html).toContain(echo.id);
    expect(await tokenUsed(run(app, bot, owner))).toBe("token-of-work");
    await expectRefused(run(app, second, owner));
    await expectRefused(run(app, bot, owner, { "x-oo-connector-scheduled": "true" }));
  });

  it("approves nothing when an account is linked through no app", async () => {
    const { app } = await setUp();

    await connect(app, alice, "work");

    expect(await approvals(app)).toEqual([]);
  });

  it("ends approvals when the connection is reconnected to another account", async () => {
    const { app, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    await approve(app, second, alice);

    await connect(app, alice, "work");
    expect(await tokenUsed(run(app, second, owner))).toBe("token-of-work");

    await connect(app, alice, "home");
    await connect(app, alice, "work");
    await expectRefused(run(app, second, owner));
    expect(await approvals(app)).toEqual([]);
  });

  it("does not approve another account than the one the page showed", async () => {
    const { app, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    const link = await json<Link>(askApproval(app, second, alice));
    const { agreement } = await page(app, tokenOf(link), alice);

    await connect(app, alice, "home");

    expect((await submit(app, "/oauth/link", agreement)).status).toBe(400);
    await expectRefused(run(app, second, owner));
  });

  it("refuses a request whose approval is withdrawn while it runs", async () => {
    const { app, database, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    await approve(app, second, alice);

    const store = database.clientAppStore;
    const find = store.findApproval.bind(store);
    vi.spyOn(store, "findApproval").mockImplementationOnce(async (...query) => {
      const approval = await find(...query);
      await store.deleteApproval(approval!.id);
      return approval;
    });
    const answer = await run(app, second, owner);

    expect(await answer.json()).toMatchObject({ errorCode: "app_approval_required" });
  });

  it("keeps each app's idempotency keys apart", async () => {
    const { app, bot, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    await approve(app, second, alice);
    await approve(app, bot, alice);

    const key = { "idempotency-key": "same-key" };
    expect(await tokenUsed(run(app, second, owner, key))).toBe("token-of-work");
    expect(await tokenUsed(run(app, bot, owner, key))).toBe("token-of-work");
  });

  it("removes approvals with their connection, their owner or their app", async () => {
    const { app, database, bot, second } = await setUp();
    const { owner } = await connect(app, alice, "work");
    const bobs = await connect(app, bob, "bob");
    await approve(app, second, alice);
    await approve(app, bot, alice);
    await approve(app, bot, bob);

    await database.deleteOwner(owner);
    expect((await approvals(app)).map((approval) => approval.ownerId)).toEqual([bobs.owner]);

    await approve(app, second, bob);
    await json(admin(app, "DELETE", `/api/client-apps/${bot.id}`));
    expect((await approvals(app)).map((approval) => approval.appId)).toEqual([second.id]);
    expect((await run(app, bot, bobs.owner)).status).toBe(401);

    await database.connectionStore.delete(bobs.owner, "github", "default");
    expect(await approvals(app)).toEqual([]);
  });
});

describe("what an app key can reach", () => {
  async function setUp() {
    const database = await openDatabase("SQLite");
    const app = await createApp(database);
    return { app, database, client: await register(app, "Second app") };
  }

  const allowed = new Set(["POST /v1/actions/:actionId", "POST /v1/approval-links"]);
  const refused = [...routeClasses]
    .filter(([route, routeClass]) => !allowed.has(route) && routeClass !== "public" && routeClass !== "disabled")
    .map(([route]) => route);

  it.each(refused)("refuses an app key on %s", async (route) => {
    const { app, client } = await setUp();
    const [method, path] = route.split(" ") as [string, string];

    const response = await call(app, client.key, method, path.replace(/:\w+/g, "x"));

    expect(response.status).toBe(403);
  });

  it("gives approval links to app keys only", async () => {
    const { app } = await setUp();

    expect((await admin(app, "POST", "/v1/approval-links", wanted(alice))).status).toBe(401);
  });

  it("refuses an approval that names no action", async () => {
    const { app, client } = await setUp();

    expect((await askApproval(app, client, alice, { actions: [] })).status).toBe(400);
    expect((await askApproval(app, client, alice, { actions: ["github.*"] })).status).toBe(400);
    const linked = await admin(app, "POST", "/api/oauth/private-links", {
      ...wanted(alice),
      scopes: ["repo"],
      displayName: "Alice",
      appId: client.id,
      actions: [],
    });
    expect(linked.status).toBe(400);
  });

  it("gives no app key without an administrator token", async () => {
    const database = await openDatabase("SQLite");
    const app = await createApp(database, "");

    const response = await app.request("/api/client-apps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Second app" }),
    });

    expect(response.status).toBe(403);
  });
});

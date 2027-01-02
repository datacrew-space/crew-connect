// Added for crew-connect. See NOTICE.md.
import type { ConnectorRuntime } from "./connector-runtime.ts";

import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migratedOwnerId } from "../owner.ts";
import { ownerHeader } from "./api/request-owner.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";
import { testMongoUrl } from "./storage/mongo/test-database.ts";

const origin = "https://host.example";
const workspaceId = "T0AAAA";
const alice = "U0ALICE";
const bob = "U0BOB";

const auth = "https://www.googleapis.com/auth/";
const calendarRead = `${auth}calendar.readonly`;
const calendarEvents = `${auth}calendar.events`;
const gmailSend = `${auth}gmail.send`;
const gmailReadonly = `${auth}gmail.readonly`;
const youtubeUpload = `${auth}youtube.upload`;
const youtubeRead = `${auth}youtube.readonly`;
const identity = ["openid", "email", "profile"];
const calendarScopes = [calendarRead, ...identity];

/** One consent at the Google stand-in, named by the code the browser brings back. */
interface Consent {
  email: string;
  /** What Google reports as granted. Identity scopes come back under their long names, as Google reports them. */
  scopes: string[];
  /** Google sends a refresh token on a first authorization only. */
  withoutRefreshToken?: boolean;
  expiresIn?: number;
  channel?: string;
}

const consents = new Map<string, Consent>();
/** Refresh tokens whose grant the person removed. */
const revoked = new Set<string>();
/** Every refresh token the token endpoint was asked to use, in order. */
const refreshed: string[] = [];
const slackCodes = new Map<string, { userId: string; nonce: string }>();

const reported = (scopes: string[]): string =>
  scopes.map((scope) => (scope === "email" || scope === "profile" ? `${auth}userinfo.${scope}` : scope)).join(" ");

async function standIn(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.host === "slack.com") return slack(request);
  if (url.href === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(await request.text());
    const renewing = form.get("grant_type") === "refresh_token";
    const presented = renewing ? form.get("refresh_token")! : form.get("code")!;
    if (renewing) refreshed.push(presented);
    const code = presented.replace(/^refresh-of-/, "");
    const consent = consents.get(code)!;
    if (revoked.has(presented)) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({
      access_token: renewing ? `access-of-${code}-renewed` : `access-of-${code}`,
      refresh_token: renewing || consent.withoutRefreshToken ? undefined : `refresh-of-${code}`,
      expires_in: renewing ? 3600 : (consent.expiresIn ?? 3600),
      scope: reported(consent.scopes),
      token_type: "Bearer",
    });
  }
  const token = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
  const consent = consents.get(token.replace(/^access-of-|-renewed$/g, ""))!;
  const has = (...scopes: string[]) => scopes.some((scope) => consent.scopes.includes(scope));
  const refuse = () => Response.json({ error: { errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 });
  if (url.pathname === "/oauth2/v3/userinfo") {
    return has("openid", "email") ? Response.json({ sub: consent.email, email: consent.email }) : refuse();
  }
  if (url.pathname === "/gmail/v1/users/me/profile") {
    return has(gmailReadonly) ? Response.json({ emailAddress: consent.email }) : refuse();
  }
  if (url.pathname === "/youtube/v3/channels") {
    if (!has(youtubeRead)) return refuse();
    return Response.json({ items: [{ id: consent.channel, snippet: { title: consent.channel } }] });
  }
  if (url.pathname === "/calendar/v3/users/me/calendarList") {
    return Response.json({ items: [{ id: consent.email, summary: token }] });
  }
  if (url.pathname.startsWith("/calendar/v3/calendars/")) {
    return has(calendarEvents) ? Response.json({ id: "event" }) : refuse();
  }
  return new Response("unexpected request", { status: 500 });
}

async function slack(request: Request): Promise<Response> {
  const subject = (userId: string) => `${workspaceId}-${userId}`;
  if (request.url === "https://slack.com/api/openid.connect.token") {
    const grant = slackCodes.get(new URLSearchParams(await request.text()).get("code")!)!;
    const claims = {
      iss: "https://slack.com",
      aud: "slack-client",
      exp: Math.floor(Date.now() / 1000) + 300,
      nonce: grant.nonce,
      sub: subject(grant.userId),
    };
    const idToken = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    return Response.json({ ok: true, access_token: grant.userId, id_token: idToken });
  }
  const userId = request.headers.get("authorization")!.replace("Bearer ", "");
  return Response.json({
    ok: true,
    sub: subject(userId),
    "https://slack.com/team_id": workspaceId,
    "https://slack.com/user_id": userId,
  });
}

let runtime: ConnectorRuntime | undefined;
const directories: string[] = [];

beforeEach(() => {
  consents.clear();
  revoked.clear();
  slackCodes.clear();
  refreshed.length = 0;
  vi.stubGlobal("fetch", standIn);
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function send(
  path: string,
  options: { body?: unknown; token?: string; method?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const { body, token = "admin-token", headers } = options;
  return runtime!.fetch(
    new Request(`${origin}${path}`, {
      method: options.method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

async function setUp(storage: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "crew-connect-google-link-"));
  directories.push(root);
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  for (const service of ["gmail", "googlecalendar", "youtube"]) {
    const file = `catalog/apps/${service}.json`;
    await cp(resolve(import.meta.dirname, "../..", file), join(catalogDir, `${service}.json`));
  }
  runtime = await createConnectorRuntime({
    dataDir: join(root, "state"),
    publicOrigin: origin,
    encryptionKey: "fixture-encryption-key",
    adminToken: "admin-token",
    slackClientId: "slack-client",
    slackClientSecret: "slack-client-secret-value",
    mongo: storage === "mongo" ? { connectionString: testMongoUrl() } : undefined,
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
  });
  for (const service of ["gmail", "googlecalendar", "youtube"]) {
    const configured = await send(`/api/oauth/configs/${service}`, {
      body: { clientId: "fixture-client", clientSecret: "fixture-secret" },
      method: "PUT",
    });
    expect(configured.status).toBe(200);
  }
}

interface Link {
  url: string;
  ownerId: string;
}

interface LinkRequest {
  userId?: string;
  service?: string;
  scopes: string[];
  appId?: string;
  actions?: string[];
}

function requestLink({ userId = alice, service = "googlecalendar", ...rest }: LinkRequest): Promise<Response> {
  return send("/api/oauth/private-links", {
    body: { workspaceId, userId, service, connectionName: "default", displayName: userId, ...rest },
  });
}

const formFields = (page: string): Record<string, string> =>
  Object.fromEntries(
    [...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((input) => [input[1]!, input[2]!]),
  );

async function movesTo(response: Response): Promise<URL> {
  expect(response.status).toBe(200);
  const target = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(await response.text())![1]!;
  return new URL(target.replaceAll("&amp;", "&"));
}

function submit(path: string, cookie: string, fields: Record<string, string>): Promise<Response> {
  return runtime!.fetch(
    new Request(`${origin}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams(fields).toString(),
    }),
  );
}

function visit(path: string, cookie = ""): Promise<Response> {
  return runtime!.fetch(new Request(`${origin}${path}`, { headers: { cookie } }));
}

interface LinkResult {
  owner: string;
  /** The page the person agreed on. */
  page: string;
  authorizationUrl: URL;
  /** The answer to coming back from Google. */
  done: Response;
}

/** A person opens a link, signs in to Slack, agrees and comes back from Google with `consent`. */
async function link(request: LinkRequest, consent: Consent): Promise<LinkResult> {
  const created = await requestLink(request);
  expect(created.status).toBe(200);
  const { url, ownerId } = (await created.json()) as Link;
  const token = new URL(url).searchParams.get("token")!;
  const opened = await visit(`/oauth/link?token=${encodeURIComponent(token)}`);
  const cookie = opened.headers.get("set-cookie")!.split(";")[0]!;
  const slackUrl = await movesTo(await submit("/oauth/link/slack", cookie, formFields(await opened.text())));
  const slackCode = `slack-${crypto.randomUUID()}`;
  slackCodes.set(slackCode, { userId: request.userId ?? alice, nonce: slackUrl.searchParams.get("nonce")! });
  const back = new URLSearchParams({ state: slackUrl.searchParams.get("state")!, code: slackCode });
  const returned = await visit(`/oauth/link/slack/callback?${back}`, cookie);
  const page = await returned.text();
  expect(returned.status).toBe(200);
  const confirmed = await submit("/oauth/link", cookie, formFields(page));
  const signInCookie = confirmed.headers.getSetCookie().find((value) => value.includes("oo_link_"))!;
  const authorizationUrl = await movesTo(confirmed);
  const code = `google-${crypto.randomUUID()}`;
  consents.set(code, consent);
  const answer = new URLSearchParams({ state: authorizationUrl.searchParams.get("state")!, code });
  const done = await visit(`/oauth/callback?${answer}`, signInCookie.split(";")[0]!);
  return { owner: ownerId, page, authorizationUrl, done };
}

async function registerApp(name: string): Promise<{ id: string; key: string }> {
  return (await (await send("/api/client-apps", { body: { name } })).json()) as { id: string; key: string };
}

function run(key: string, owner: string, actionId: string, input: unknown = {}): Promise<Response> {
  return send(`/v1/actions/${actionId}`, { body: { input }, token: key, headers: { [ownerHeader]: owner } });
}

/** The access token a person's calendar listing ran with. */
async function calendarToken(key: string, owner: string): Promise<unknown> {
  const body = await (await run(key, owner, "googlecalendar.list_calendars")).json();
  return body.success ? body.data.items[0].summary : body.errorCode;
}

interface Connection {
  id: string;
  service: string;
  profile: { displayName: string; grantedScopes: string[] };
  status?: string;
}

async function connection(owner: string, service = "googlecalendar"): Promise<Connection> {
  const listed = await (await send("/api/connections", { headers: { [ownerHeader]: owner } })).json();
  return listed.find((item: Connection) => item.service === service);
}

const asked = (url: URL): string[] => url.searchParams.get("scope")!.split(" ");

const listCalendars = "googlecalendar.list_calendars";

describe.each(["sqlite", "mongo"])("linking a Google account (%s)", (storage) => {
  /** Alice links her calendar through an app that may list calendars. */
  async function linked(consent: Partial<Consent> = {}) {
    await setUp(storage);
    const app = await registerApp("Slack bot");
    const first = await link(
      { scopes: calendarScopes, appId: app.id, actions: [listCalendars] },
      { email: "alice@example.com", scopes: calendarScopes, ...consent },
    );
    expect(first.done.status).toBe(200);
    return { app, owner: first.owner };
  }

  it("lets two people link Google and an app act only on the asking person's account", async () => {
    await setUp(storage);
    const app = await registerApp("Slack bot");
    const request = { scopes: calendarScopes, appId: app.id, actions: [listCalendars] };
    const first = await link(request, { email: "alice@example.com", scopes: calendarScopes });
    const second = await link({ ...request, userId: bob }, { email: "bob@example.com", scopes: calendarScopes });

    expect(asked(first.authorizationUrl)).toEqual(calendarScopes);
    expect(first.authorizationUrl.searchParams.get("access_type")).toBe("offline");
    expect(first.owner).not.toBe(second.owner);
    const aliceRun = await (await run(app.key, first.owner, listCalendars)).json();
    const bobRun = await (await run(app.key, second.owner, listCalendars)).json();
    expect(aliceRun.data.items.map((item: { id: string }) => item.id)).toEqual(["alice@example.com"]);
    expect(bobRun.data.items.map((item: { id: string }) => item.id)).toEqual(["bob@example.com"]);
    // Nobody approved the app for the migrated owner.
    expect((await (await run(app.key, migratedOwnerId, listCalendars)).json()).errorCode).toBe("app_approval_required");
  });

  it("refreshes an expired access token with no action from the person", async () => {
    const { app, owner } = await linked({ expiresIn: 1 });

    expect(await calendarToken(app.key, owner)).toMatch(/-renewed$/);
    expect(refreshed).toHaveLength(1);
  });

  it("refuses a call for a scope the person did not grant, and names it", async () => {
    await setUp(storage);
    const app = await registerApp("Slack bot");
    const create = "googlecalendar.create_event";
    const first = await link(
      { scopes: [calendarRead, calendarEvents, ...identity], appId: app.id, actions: [create] },
      // The person unticked the write permission at Google.
      { email: "alice@example.com", scopes: calendarScopes },
    );

    const response = await run(app.key, first.owner, create, {
      calendarId: "primary",
      event: { summary: "x", start: { date: "2030-01-01" }, end: { date: "2030-01-02" } },
    });
    const answer = await response.json();

    expect(response.status).toBe(403);
    expect(answer.errorCode).toBe("insufficient_scope");
    expect(answer.message).toContain(calendarEvents);
    expect((await connection(first.owner)).status).toBe("active");
  });

  it("reports a revoked grant as needing a reconnect", async () => {
    const { app, owner } = await linked({ expiresIn: 1 });
    for (const code of consents.keys()) revoked.add(`refresh-of-${code}`);

    expect(await calendarToken(app.key, owner)).toBe("oauth_reauth_required");
    expect((await connection(owner)).status).toBe("reauth_required");
  });

  it("adds a scope without losing the connection, the refresh token or widening an approval", async () => {
    const { app, owner } = await linked();
    const before = await connection(owner);
    const [firstCode] = consents.keys();

    const wider = await link(
      // The link names only what is new; what was granted before is asked for again and shown.
      { scopes: [calendarEvents] },
      {
        email: "alice@example.com",
        scopes: [calendarEvents, ...calendarScopes],
        withoutRefreshToken: true,
        expiresIn: 1,
      },
    );

    expect(wider.done.status).toBe(200);
    expect(asked(wider.authorizationUrl).toSorted()).toEqual([calendarEvents, ...calendarScopes].toSorted());
    for (const scope of [calendarEvents, ...calendarScopes]) expect(wider.page).toContain(scope);
    const after = await connection(owner);
    expect(after.id).toBe(before.id);
    expect(after.profile.grantedScopes).toContain(calendarEvents);
    expect(after.profile.grantedScopes).toContain(calendarRead);
    expect(await calendarToken(app.key, owner)).toMatch(/-renewed$/);
    expect(refreshed).toEqual([`refresh-of-${firstCode}`]);
    const create = await run(app.key, owner, "googlecalendar.create_event", {
      calendarId: "primary",
      event: { summary: "x" },
    });
    expect((await create.json()).errorCode).toBe("app_approval_required");
  });

  it("refuses a consent with a different account and leaves the connection unchanged", async () => {
    const { app, owner } = await linked();
    const before = await connection(owner);
    const used = await calendarToken(app.key, owner);

    const other = await link(
      { scopes: [calendarEvents] },
      { email: "someone-else@example.com", scopes: [calendarEvents, ...calendarScopes] },
    );

    expect(other.done.status).toBe(400);
    expect(await other.done.text()).toContain("different Google account or channel");
    expect(await connection(owner)).toEqual(before);
    expect(await calendarToken(app.key, owner)).toBe(used);
  });

  it("refuses a different account on a console sign-in too", async () => {
    const { app, owner } = await linked();
    const before = await connection(owner);
    const started = await send("/api/oauth/authorizations", {
      body: { service: "googlecalendar", connectionName: "default" },
      headers: { [ownerHeader]: owner },
    });
    const { state } = (await started.json()) as { state: string };
    consents.set("console-code", { email: "someone-else@example.com", scopes: calendarScopes });

    const done = await visit(`/oauth/callback?${new URLSearchParams({ state, code: "console-code" })}`);

    expect(done.status).toBeGreaterThanOrEqual(400);
    expect(await connection(owner)).toEqual(before);
    expect(await calendarToken(app.key, owner)).toMatch(/^access-of-google-/);
  });

  it("refuses a different YouTube channel of the same account", async () => {
    await setUp(storage);
    const scopes = [youtubeUpload, youtubeRead, ...identity];
    const request = { service: "youtube", scopes };
    const first = await link(request, { email: "alice@example.com", scopes, channel: "UC-first" });
    const before = await connection(first.owner, "youtube");
    expect(before.profile.displayName).toBe("UC-first (UC-first)");

    const switched = await link(request, { email: "alice@example.com", scopes, channel: "UC-second" });
    const same = await link(request, { email: "alice@example.com", scopes, channel: "UC-first" });

    expect(switched.done.status).toBe(400);
    expect(same.done.status).toBe(200);
    expect((await connection(first.owner, "youtube")).profile.displayName).toBe("UC-first (UC-first)");
  });

  it("refuses to widen a connection whose YouTube channel is unknown", async () => {
    await setUp(storage);
    const scopes = [youtubeUpload, ...identity];
    const first = await link({ service: "youtube", scopes }, { email: "alice@example.com", scopes });
    expect(first.done.status).toBe(200);

    const again = await requestLink({ service: "youtube", scopes: [youtubeRead] });

    expect(again.status).toBe(400);
    expect((await again.json()).error.code).toBe("account_unknown");
  });

  it("widens send-only Gmail that was linked with identity, and only for the same address", async () => {
    await setUp(storage);
    const scopes = [gmailSend, ...identity];
    const request = { service: "gmail", scopes };
    const first = await link(request, { email: "alice@example.com", scopes });
    expect((await connection(first.owner, "gmail")).profile.displayName).toBe("alice@example.com");

    const wider = [gmailReadonly, ...scopes];
    const other = await link({ service: "gmail", scopes: wider }, { email: "other@example.com", scopes: wider });
    const same = await link({ service: "gmail", scopes: wider }, { email: "alice@example.com", scopes: wider });

    expect(other.done.status).toBe(400);
    expect(same.done.status).toBe(200);
    expect((await connection(first.owner, "gmail")).profile.grantedScopes).toContain(gmailReadonly);
  });

  it("refuses to widen send-only Gmail whose account Google never named", async () => {
    await setUp(storage);
    const first = await link(
      { service: "gmail", scopes: [gmailSend] },
      { email: "alice@example.com", scopes: [gmailSend] },
    );
    expect(first.done.status).toBe(200);

    const again = await requestLink({ service: "gmail", scopes: [gmailReadonly] });

    expect((await again.json()).error.code).toBe("account_unknown");
  });
});

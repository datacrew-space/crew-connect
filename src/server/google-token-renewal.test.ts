// Added for crew-connect. See NOTICE.md.
import type { ProviderHttpDispatchOptions } from "../core/provider-http-dispatch.ts";
import type { ConnectorRuntime, ConnectorRuntimeOptions } from "./connector-runtime.ts";

import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migratedOwnerId } from "../owner.ts";
import { ownerHeader } from "./api/request-owner.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";
import { testMongoUrl } from "./storage/mongo/test-database.ts";

const publicOrigin = "https://host.example/connector";
const googleTokenUrl = "https://oauth2.googleapis.com/token";
const githubTokenUrl = "https://github.com/login/oauth/access_token";
const driveFilePath = "/drive/v3/files/new-doc";
const sendPath = "/gmail/v1/users/me/messages/send";
const messagesPath = "/gmail/v1/users/me/messages";
const services = ["googledrive", "gmail", "youtube", "github"];
const missingPermission = "may be missing a permission";

let runtime: ConnectorRuntime | undefined;
const directories: string[] = [];

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface Call {
  url: URL;
  authorization: string | null;
}

/** A stand-in for Google (and GitHub): it honours only the access tokens it issued and has not dropped. */
class StandIn {
  readonly accepted = new Set<string>();
  readonly calls: Call[] = [];
  /** Paths that answer 401 whatever the token, as a missing permission does. */
  readonly refused = new Set<string>();
  refreshes = 0;
  sent = 0;
  revoked = false;
  tokenOutage = false;
  tokenUnreachable = false;
  /** Holds the answer to a refresh until it resolves. */
  holdRefresh?: Promise<void>;
  onRejected: () => void = () => {};
  onListed: () => void = () => {};
  private issued = 0;

  dropTokens(): void {
    this.accepted.clear();
  }

  revoke(): void {
    this.revoked = true;
    this.dropTokens();
  }

  to(path: string): Call[] {
    return this.calls.filter((call) => call.url.pathname === path);
  }

  install(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input, init) => this.answer(new Request(input, init))),
    );
  }

  private async answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const authorization = request.headers.get("authorization");
    this.calls.push({ url, authorization });
    if (url.href === googleTokenUrl || url.href === githubTokenUrl) return this.token(url, await request.text());
    if (url.pathname.startsWith("/caller-media/")) return new Response(null, { status: 401 });
    const token = authorization?.split(" ")[1];
    if (!token || !this.accepted.has(token) || this.refused.has(url.pathname)) {
      this.onRejected();
      return Response.json({ error: { message: "Invalid Credentials" } }, { status: 401 });
    }
    return this.api(url);
  }

  private async token(url: URL, body: string): Promise<Response> {
    if (body.includes("grant_type=refresh_token")) {
      this.refreshes += 1;
      await this.holdRefresh;
      if (this.tokenUnreachable) throw new TypeError("fetch failed");
      if (this.tokenOutage) return Response.json({ error: "backend_error" }, { status: 500 });
      if (this.revoked) return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const accessToken = `access-${++this.issued}`;
    this.accepted.add(accessToken);
    return Response.json({
      access_token: accessToken,
      refresh_token: "fixture-refresh-token",
      expires_in: 3600,
      token_type: "Bearer",
      // GitHub refuses a sign-in that does not name the account scope as granted.
      scope: url.href === githubTokenUrl ? "read:user" : undefined,
    });
  }

  private api(url: URL): Response {
    if (url.hostname === "api.github.com") return Response.json({ id: 1, login: "person" });
    switch (url.pathname) {
      case "/drive/v3/about":
        return Response.json({ user: { permissionId: "person", displayName: "Person" } });
      case driveFilePath:
        return Response.json({ id: "new-doc", name: "Notes", mimeType: "text/plain" });
      case "/gmail/v1/users/me/profile":
        return Response.json({ emailAddress: "person@example.com" });
      case sendPath:
        this.sent += 1;
        return Response.json({ id: "sent", threadId: "thread" });
      case messagesPath:
        queueMicrotask(this.onListed);
        return Response.json({ messages: ["one", "two", "three"].map((id) => ({ id, threadId: id })) });
      case "/oauth2/v3/userinfo":
        return Response.json({ sub: "person", name: "Person" });
      case "/youtube/v3/channels":
        return Response.json({ items: [{ id: "UC123", snippet: { title: "Channel" } }] });
    }
    if (url.pathname.startsWith(`${messagesPath}/`)) {
      const id = url.pathname.slice(messagesPath.length + 1);
      return Response.json({ id, threadId: id, payload: { headers: [] } });
    }
    return new Response("unexpected request", { status: 500 });
  }
}

interface Linked {
  alias: string;
  token: string;
}

interface Answer {
  status: number;
  body: { success: boolean; errorCode?: string; message?: string };
}

describe.each(["sqlite", "mongo"])("a Google access token rejected before it expires (%s)", (storage) => {
  async function start(
    service: string,
    providerHttpDispatch?: ProviderHttpDispatchOptions,
  ): Promise<{ google: StandIn; linked: Linked }> {
    const google = new StandIn();
    google.install();
    runtime = await createConnectorRuntime({
      ...(await fixture()),
      providerHttpDispatch,
      ...(storage === "mongo" ? { mongo: { connectionString: testMongoUrl() } } : {}),
    });
    const linked = await link(service);
    google.calls.length = 0;
    return { google, linked };
  }

  it("refreshes once and sends the email once", async () => {
    const { google, linked } = await start("gmail");
    google.dropTokens();

    const answer = await sendEmail(linked);

    expect(answer.body).toMatchObject({ success: true });
    expect(google.sent).toBe(1);
    expect(google.refreshes).toBe(1);
    expect(google.to(sendPath).map((call) => call.authorization)).toEqual(["Bearer access-1", "Bearer access-2"]);
    expect(await status()).toBe("active");

    // The refreshed token is saved, so the next call needs no second refresh.
    expect((await sendEmail(linked)).body).toMatchObject({ success: true });
    expect(google.refreshes).toBe(1);
    expect(google.to(sendPath)).toHaveLength(3);

    const runs = await (await send("/api/runs")).text();
    expect(runs).not.toMatch(/access-\d|fixture-refresh-token/);
  });

  it("refreshes once for a proxy request", async () => {
    const { google, linked } = await start("googledrive");
    google.dropTokens();

    const answer = await proxyFile(linked);

    expect(answer.status).toBe(200);
    expect(google.refreshes).toBe(1);
    expect(google.to(driveFilePath)).toHaveLength(2);
  });

  it.each(["action", "proxy"])("asks for a reconnect when the grant is revoked (%s)", async (kind) => {
    const { google, linked } = await start("googledrive");
    const call = kind === "action" ? getFile : proxyFile;
    google.revoke();

    const answer = await call(linked);

    expect(answer.status).toBe(409);
    expect(answer.body.errorCode).toBe("oauth_reauth_required");
    expect(google.refreshes).toBe(1);
    expect(google.to(driveFilePath)).toHaveLength(1);
    expect(await status()).toBe("reauth_required");

    google.calls.length = 0;
    expect((await call(linked)).body.errorCode).toBe("oauth_reauth_required");
    expect(google.calls).toEqual([]);
  });

  it.each(["action", "proxy"])(
    "keeps the connection when the call is still refused after the refresh (%s)",
    async (kind) => {
      const { google, linked } = await start("googledrive");
      google.refused.add(driveFilePath);

      const answer = await (kind === "action" ? getFile : proxyFile)(linked);

      expect(answer.body.errorCode).toBe("authorization_failed");
      expect(answer.body.message).toContain(missingPermission);
      expect(google.refreshes).toBe(1);
      expect(google.to(driveFilePath)).toHaveLength(2);
      expect(await status()).toBe("active");
    },
  );

  it("leaves the connection active when the refresh fails for another reason", async () => {
    const { google, linked } = await start("googledrive");
    google.dropTokens();
    google.tokenOutage = true;

    const answer = await getFile(linked);

    expect(answer.status).toBe(409);
    expect(answer.body.errorCode).toBe("oauth_token_refresh_failed");
    expect(await status()).toBe("active");
  });

  it.each(["action", "proxy"])(
    "leaves the connection active when the token endpoint cannot be reached (%s)",
    async (kind) => {
      const { google, linked } = await start("googledrive");
      google.dropTokens();
      google.tokenUnreachable = true;

      const answer = await (kind === "action" ? getFile : proxyFile)(linked);

      expect(answer.body.errorCode).toBe("oauth_token_refresh_failed");
      expect(await status()).toBe("active");
    },
  );

  it.each(["action", "proxy"])("reports a refresh that the host did not admit as rate limited (%s)", async (kind) => {
    let denying = false;
    const { google, linked } = await start("googledrive", {
      beforeAttempt: (attempt) => ({ allow: !(denying && attempt.context.operation === "oauth") }),
    });
    google.dropTokens();
    denying = true;

    const answer = await (kind === "action" ? getFile : proxyFile)(linked);

    expect(answer.status).toBe(429);
    expect(answer.body.errorCode).toBe("rate_limited");
    expect(google.refreshes).toBe(0);
    expect(await status()).toBe("active");
  });

  it("refreshes once for two calls rejected together", async () => {
    const { google, linked } = await start("googledrive");
    google.dropTokens();
    let rejected = 0;
    google.holdRefresh = new Promise((resolve) => {
      google.onRejected = () => {
        if (++rejected === 2) setTimeout(resolve, 20);
      };
    });

    const answers = await Promise.all([proxyFile(linked), getFile(linked)]);

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(google.refreshes).toBe(1);
    expect(google.to(driveFilePath)).toHaveLength(4);
  });

  it("refreshes once for an action whose later requests are rejected together", async () => {
    const { google, linked } = await start("gmail");
    google.onListed = () => google.dropTokens();

    const answer = await action(linked, "gmail.fetch_emails", { maxResults: 3 });

    expect(answer.body).toMatchObject({ success: true });
    expect(google.refreshes).toBe(1);
    expect(google.to(messagesPath)).toHaveLength(1);
    expect(google.to(`${messagesPath}/one`).at(-1)!.authorization).toBe("Bearer access-2");
  });

  it.each(["https://media.example.com/caller-media/a.png", "https://www.googleapis.com/caller-media/a.png"])(
    "refreshes nothing when a caller's media address refuses (%s)",
    async (imageUrl) => {
      const { google, linked } = await start("youtube");

      const answer = await action(linked, "youtube.set_thumbnail_from_url", { videoId: "video", imageUrl });

      expect(answer.body.errorCode).toBe("authorization_failed");
      expect(answer.body.message).not.toContain(missingPermission);
      expect(google.refreshes).toBe(0);
      expect(google.calls.map((call) => [call.url.href, call.authorization])).toEqual([[imageUrl, null]]);
      expect(await status()).toBe("active");
    },
  );

  it("does not repeat or refresh a refused request for a provider that is not Google", async () => {
    const { google, linked } = await start("github");
    google.dropTokens();

    const answer = await proxy(linked, "github", "/user");

    expect(answer.body.errorCode).toBe("authorization_failed");
    expect(answer.body.message).not.toContain(missingPermission);
    expect(google.refreshes).toBe(0);
    expect(google.to("/user")).toHaveLength(1);
    expect(await status()).toBe("active");
  });
});

async function link(service: string): Promise<Linked> {
  const configured = await send(
    `/api/oauth/configs/${service}`,
    { clientId: "fixture-client", clientSecret: "fixture-secret" },
    "admin-token",
    "PUT",
  );
  expect(configured.status).toBe(200);
  const attempt = (await (await send(`/v1/connections/${service}/connect`, {})).json()).data;
  const state = new URL(attempt.authorizationUrl).searchParams.get("state")!;
  const callback = await send(`/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`);
  expect(callback.status, await callback.text()).toBe(200);
  const connections = (await (await send("/v1/connections")).json()).data;
  const issued = await send("/api/runtime-tokens", { name: "host", allowedProxies: ["*"] });
  const { token } = (await issued.json()) as { token: string };
  return { alias: connections[0].alias, token };
}

async function status(): Promise<string> {
  return (await (await send("/v1/connections")).json()).data[0].status;
}

async function answered(response: Response): Promise<Answer> {
  return { status: response.status, body: await response.json() };
}

async function action(linked: Linked, actionId: string, input: Record<string, unknown>): Promise<Answer> {
  return answered(await send(`/v1/actions/${actionId}`, { alias: linked.alias, input }, linked.token));
}

async function proxy(linked: Linked, service: string, endpoint: string): Promise<Answer> {
  return answered(await send(`/v1/proxy/${service}`, { alias: linked.alias, endpoint, method: "GET" }, linked.token));
}

function getFile(linked: Linked): Promise<Answer> {
  return action(linked, "googledrive.files.get", { fileId: "new-doc" });
}

function proxyFile(linked: Linked): Promise<Answer> {
  return proxy(linked, "googledrive", driveFilePath);
}

function sendEmail(linked: Linked): Promise<Answer> {
  return action(linked, "gmail.send_email", { to: "someone@example.com", subject: "Hi", body: "Hello" });
}

async function fixture(): Promise<ConnectorRuntimeOptions> {
  const root = await mkdtemp(join(tmpdir(), "open-connector-renewal-"));
  directories.push(root);
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  for (const service of services) {
    await cp(resolve(import.meta.dirname, `../../catalog/apps/${service}.json`), join(catalogDir, `${service}.json`));
  }
  return {
    dataDir: join(root, "state"),
    publicOrigin,
    encryptionKey: "fixture-encryption-key",
    adminToken: "admin-token",
    runtimeToken: "runtime-token",
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
  };
}

function send(path: string, body?: unknown, token = "admin-token", method = body ? "POST" : "GET"): Promise<Response> {
  return runtime!.fetch(
    new Request(`${publicOrigin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", [ownerHeader]: migratedOwnerId },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

// Added for crew-connect. See NOTICE.md.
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
const driveFile = "https://www.googleapis.com/auth/drive.file";
const documentType = "application/vnd.google-apps.document";
const markdown = "# Title\n\nSome **bold** text, caf\u00e9.\n";
const driveMetadata = "https://www.googleapis.com/auth/drive.metadata.readonly";
const webViewLink = "https://docs.google.com/document/d/new-doc/edit";

let runtime: ConnectorRuntime | undefined;
const directories: string[] = [];

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("a Google Drive connection granted drive.file alone", () => {
  it.each(["sqlite", "mongo"])("creates a Google Doc from Markdown and reads it back (%s)", async (storage) => {
    const calls: Array<{ url: URL; method: string; headers: Headers; body: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        calls.push({ url, method: request.method, headers: request.headers, body: await request.text() });
        return standIn(url);
      }),
    );
    runtime = await createConnectorRuntime({
      ...(await fixture()),
      ...(storage === "mongo" ? { mongo: { connectionString: testMongoUrl() } } : {}),
    });

    const { alias, token, connection } = await connect();
    expect(connection.scopes).toEqual([driveFile]);

    const boundary = "doc-boundary";
    const body = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify({ name: "Notes", mimeType: documentType }),
      `--${boundary}`,
      "Content-Type: text/markdown; charset=UTF-8",
      "",
      markdown,
      `--${boundary}--`,
    ].join("\r\n");
    const created = await send(
      "/v1/proxy/googledrive",
      {
        alias,
        endpoint: "/upload/drive/v3/files",
        method: "POST",
        query: { uploadType: "multipart", fields: "id,name,mimeType,webViewLink" },
        headers: { "content-type": `multipart/related; boundary=${boundary}` },
        body,
      },
      token,
    );
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ data: { data: { id: "new-doc", webViewLink } } });

    const upload = calls.find((call) => call.url.pathname === "/upload/drive/v3/files")!;
    expect(upload.method).toBe("POST");
    expect(upload.url.searchParams.get("uploadType")).toBe("multipart");
    expect(upload.headers.get("content-type")).toBe(`multipart/related; boundary=${boundary}`);
    expect(upload.headers.get("authorization")).toBe("Bearer fixture-access-token");
    expect(upload.body).toBe(body);
    expect(upload.body).toContain(`"mimeType":"${documentType}"`);
    expect(upload.body).toContain(`Content-Type: text/markdown; charset=UTF-8\r\n\r\n${markdown}`);

    const read = await send("/v1/actions/googledrive.files.get", { alias, input: { fileId: "new-doc" } }, token);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ data: { id: "new-doc", mimeType: documentType, webViewLink } });

    const exported = await send(
      "/v1/proxy/googledrive",
      { alias, endpoint: "/drive/v3/files/new-doc/export", method: "GET", query: { mimeType: "text/markdown" } },
      token,
    );
    expect(exported.status).toBe(200);
    expect(await exported.json()).toMatchObject({ data: { data: markdown } });
  });
});

describe("a Google scope refusal", () => {
  it.each([
    ["insufficientPermissions", "insufficient_scope"],
    ["insufficientFilePermissions", "authorization_failed"],
  ])("answers %s as %s for an action and the proxy, and keeps the connection", async (reason, errorCode) => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(new Request(input).url);
        if (url.pathname !== "/drive/v3/files/new-doc") return standIn(url);
        return Response.json({ error: { message: "upstream words", errors: [{ reason }] } }, { status: 403 });
      }),
    );
    runtime = await createConnectorRuntime(await fixture());
    const { alias, token } = await connect();

    const action = await send("/v1/actions/googledrive.files.get", { alias, input: { fileId: "new-doc" } }, token);
    const proxied = await send(
      "/v1/proxy/googledrive",
      { alias, endpoint: "/drive/v3/files/new-doc", method: "GET" },
      token,
    );

    for (const response of [action, proxied]) {
      expect(response.status).toBe(403);
      const answer = await response.json();
      expect(answer.errorCode).toBe(errorCode);
      if (errorCode === "insufficient_scope") expect(JSON.stringify(answer)).not.toContain("upstream words");
    }
    const after = (await (await send("/v1/connections")).json()).data;
    expect(after[0].status).toBe("active");
  });

  it("says which declared scopes are missing when Google names none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(new Request(input).url);
        if (url.pathname !== "/drive/v3/drives/shared") return standIn(url);
        return Response.json({ error: { errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 });
      }),
    );
    runtime = await createConnectorRuntime(await fixture());
    const { alias, token } = await connect();

    const answer = await send("/v1/actions/googledrive.drives.get", { alias, input: { driveId: "shared" } }, token);

    expect((await answer.json()).message).toContain(
      "Going by this action's declaration, not Google's answer, the connection lacks: " +
        "https://www.googleapis.com/auth/drive.readonly",
    );
  });
});

const gmailSend = "https://www.googleapis.com/auth/gmail.send";
const gmailReadonly = "https://www.googleapis.com/auth/gmail.readonly";
const youtubeUpload = "https://www.googleapis.com/auth/youtube.upload";

interface GrantStandIn {
  /** What the token endpoint reports as granted; a refresh reports `refreshedScope`. */
  scope: string;
  refreshedScope?: string;
  expiresIn?: number;
  /** Paths Google refuses for insufficient scope. */
  refused?: string[];
  /** Paths Google refuses with a 403 carrying this reason. */
  errors?: Record<string, string>;
  channel?: { id: string; title: string };
}

function stubGoogle(grant: GrantStandIn): string[] {
  const paths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      paths.push(url.pathname);
      if (url.href === "https://oauth2.googleapis.com/token") {
        const refresh = (await request.text()).includes("grant_type=refresh_token");
        return Response.json({
          access_token: "fixture-access-token",
          refresh_token: "fixture-refresh-token",
          expires_in: grant.expiresIn ?? 3600,
          scope: refresh ? grant.refreshedScope : grant.scope,
          token_type: "Bearer",
        });
      }
      if (grant.refused?.includes(url.pathname)) {
        return Response.json({ error: { errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 });
      }
      const reason = grant.errors?.[url.pathname];
      if (reason) return Response.json({ error: { errors: [{ reason }] } }, { status: 403 });
      if (url.pathname === "/youtube/v3/channels") {
        const { id, title } = grant.channel!;
        return Response.json({ items: [{ id, snippet: { title } }] });
      }
      if (url.pathname === "/oauth2/v3/userinfo") return Response.json({ sub: "person", name: "Person" });
      if (url.pathname === "/gmail/v1/users/me/messages/send") return Response.json({ id: "sent", threadId: "thread" });
      return standIn(url);
    }),
  );
  return paths;
}

describe("narrow and changing Google grants", () => {
  it("connects Gmail with gmail.send alone and sends", async () => {
    stubGoogle({ scope: gmailSend, refused: ["/gmail/v1/users/me/profile"] });
    runtime = await createConnectorRuntime(await fixture("gmail"));

    const { alias, token, connection } = await connect("gmail", [gmailSend]);
    expect(connection).toMatchObject({ displayName: "Gmail (address unknown)", scopes: [gmailSend] });

    const sent = await send(
      "/v1/actions/gmail.send_email",
      { alias, input: { to: "someone@example.com", subject: "Hi", body: "Hello" } },
      token,
    );
    expect(await sent.json()).toMatchObject({ success: true });
  });

  it("connects Gmail send only when Google refuses the profile without saying why", async () => {
    stubGoogle({ scope: gmailSend, errors: { "/gmail/v1/users/me/profile": "forbidden" } });
    runtime = await createConnectorRuntime(await fixture("gmail"));

    const { connection } = await connect("gmail", [gmailSend]);

    expect(connection.displayName).toBe("Gmail (address unknown)");
  });

  it.each([
    ["a mailbox grant", gmailReadonly, "accessNotConfigured"],
    ["a send-only grant", gmailSend, "userRateLimitExceeded"],
    ["a send-only grant", gmailSend, "accessNotConfigured"],
    ["a send-only grant", gmailSend, "domainPolicy"],
  ])("does not connect Gmail for %s refused with %s", async (_case, scope, reason) => {
    stubGoogle({ scope, errors: { "/gmail/v1/users/me/profile": reason } });
    runtime = await createConnectorRuntime(await fixture("gmail"));

    await expect(connect("gmail", [scope])).rejects.toThrow();
  });

  it("does not connect Gmail for a send-only grant when the API is disabled and only the details say so", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.href === "https://oauth2.googleapis.com/token")
          return Response.json({ access_token: "fixture-access-token", scope: gmailSend, token_type: "Bearer" });
        if (url.pathname !== "/gmail/v1/users/me/profile") return standIn(url);
        const error = { status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] };
        return Response.json({ error }, { status: 403 });
      }),
    );
    runtime = await createConnectorRuntime(await fixture("gmail"));

    await expect(connect("gmail", [gmailSend])).rejects.toThrow();
  });

  it("names the scope Google asks for when the refusal has only a header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input) => {
        const url = new URL(new Request(input).url);
        if (url.pathname !== "/drive/v3/files/new-doc") return standIn(url);
        const challenge = `Bearer error="insufficient_scope", scope="${driveMetadata}"`;
        return new Response(null, { status: 403, headers: { "www-authenticate": challenge } });
      }),
    );
    runtime = await createConnectorRuntime(await fixture());
    const { alias, token } = await connect();

    const answer = await send("/v1/actions/googledrive.files.get", { alias, input: { fileId: "new-doc" } }, token);

    expect(await answer.json()).toMatchObject({
      errorCode: "insufficient_scope",
      message: expect.stringContaining(`Google accepts any one of these: ${driveMetadata}.`),
    });
  });

  it("connects YouTube with youtube.upload alone and says the channel is unknown", async () => {
    stubGoogle({ scope: youtubeUpload, refused: ["/oauth2/v3/userinfo", "/youtube/v3/channels"] });
    runtime = await createConnectorRuntime(await fixture("youtube"));

    const { connection } = await connect("youtube", [youtubeUpload]);

    expect(connection).toMatchObject({ displayName: "YouTube User (channel unknown)", scopes: [youtubeUpload] });
  });

  it.each(["sqlite", "mongo"])("shows the chosen YouTube channel (%s)", async (storage) => {
    stubGoogle({ scope: "openid", channel: { id: "UC123", title: "My\n channel" } });
    runtime = await createConnectorRuntime({
      ...(await fixture("youtube")),
      ...(storage === "mongo" ? { mongo: { connectionString: testMongoUrl() } } : {}),
    });

    const { connection } = await connect("youtube", null);

    expect(connection.displayName).toBe("My  channel (UC123)");
  });

  it.each([
    ["sqlite", "names new scopes", driveMetadata, [driveMetadata]],
    ["mongo", "names new scopes", driveMetadata, [driveMetadata]],
    ["sqlite", "names none", undefined, [driveFile]],
    ["mongo", "names none", undefined, [driveFile]],
  ])("records the granted scopes after a %s refresh that %s", async (storage, _case, refreshedScope, expected) => {
    const paths = stubGoogle({ scope: driveFile, refreshedScope, expiresIn: 1 });
    runtime = await createConnectorRuntime({
      ...(await fixture()),
      ...(storage === "mongo" ? { mongo: { connectionString: testMongoUrl() } } : {}),
    });
    const { alias, token } = await connect();
    paths.length = 0;

    await send("/v1/actions/googledrive.files.get", { alias, input: { fileId: "new-doc" } }, token);

    expect(paths).toContain("/token");
    const after = (await (await send("/v1/connections")).json()).data;
    expect(after[0].scopes).toEqual(expected);
  });
});

async function connect(
  service = "googledrive",
  requestedScopes: string[] | null = [driveFile],
): Promise<{ alias: string; token: string; connection: { displayName: string; scopes: string[] } }> {
  const configured = await send(
    `/api/oauth/configs/${service}`,
    { clientId: "fixture-client", clientSecret: "fixture-secret", requestedScopes: requestedScopes ?? undefined },
    "admin-token",
    "PUT",
  );
  expect(configured.status).toBe(200);
  const attempt = (await (await send(`/v1/connections/${service}/connect`, {})).json()).data;
  const authorizationUrl = new URL(attempt.authorizationUrl);
  if (requestedScopes) expect(authorizationUrl.searchParams.get("scope")).toBe(requestedScopes.join(" "));
  const state = authorizationUrl.searchParams.get("state")!;
  expect((await send(`/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`)).status).toBe(200);
  const connections = (await (await send("/v1/connections")).json()).data;
  const issued = await send("/api/runtime-tokens", { name: "host", allowedProxies: ["*"] });
  const { token } = (await issued.json()) as { token: string };
  return { alias: connections[0].alias, token, connection: connections[0] };
}

function standIn(url: URL): Response {
  const file = { id: "new-doc", name: "Notes", mimeType: documentType, webViewLink };
  if (url.href === "https://oauth2.googleapis.com/token") {
    return Response.json({
      access_token: "fixture-access-token",
      refresh_token: "fixture-refresh-token",
      expires_in: 3600,
      scope: driveFile,
      token_type: "Bearer",
    });
  }
  if (url.pathname === "/drive/v3/about") {
    return Response.json({ user: { permissionId: "person", displayName: "Person" } });
  }
  if (url.pathname === "/upload/drive/v3/files") return Response.json(file);
  if (url.pathname === "/drive/v3/files/new-doc") return Response.json(file);
  if (url.pathname === "/drive/v3/files/new-doc/export") {
    return new Response(markdown, { headers: { "content-type": "text/markdown" } });
  }
  return new Response("unexpected request", { status: 500 });
}

async function fixture(service = "googledrive"): Promise<ConnectorRuntimeOptions> {
  const root = await mkdtemp(join(tmpdir(), "open-connector-drive-"));
  directories.push(root);
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  await cp(resolve(import.meta.dirname, `../../catalog/apps/${service}.json`), join(catalogDir, `${service}.json`));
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

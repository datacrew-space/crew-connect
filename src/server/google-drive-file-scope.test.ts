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

    const { alias, token } = await connect();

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

async function connect(): Promise<{ alias: string; token: string }> {
  const configured = await send(
    "/api/oauth/configs/googledrive",
    { clientId: "fixture-client", clientSecret: "fixture-secret", requestedScopes: [driveFile] },
    "admin-token",
    "PUT",
  );
  expect(configured.status).toBe(200);
  const attempt = (await (await send("/v1/connections/googledrive/connect", {})).json()).data;
  const authorizationUrl = new URL(attempt.authorizationUrl);
  expect(authorizationUrl.searchParams.get("scope")).toBe(driveFile);
  const state = authorizationUrl.searchParams.get("state")!;
  expect((await send(`/oauth/callback?state=${encodeURIComponent(state)}&code=fixture-code`)).status).toBe(200);
  const connections = (await (await send("/v1/connections")).json()).data;
  expect(connections[0].scopes).toEqual([driveFile]);
  const issued = await send("/api/runtime-tokens", { name: "host", allowedProxies: ["*"] });
  const { token } = (await issued.json()) as { token: string };
  return { alias: connections[0].alias, token };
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

async function fixture(): Promise<ConnectorRuntimeOptions> {
  const root = await mkdtemp(join(tmpdir(), "open-connector-drive-"));
  directories.push(root);
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  await cp(resolve(import.meta.dirname, "../../catalog/apps/googledrive.json"), join(catalogDir, "googledrive.json"));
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

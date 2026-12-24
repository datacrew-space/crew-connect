import type { ConnectApp } from "./connect-app.ts";

import { afterEach, describe, expect, it } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { ProviderLoader } from "../providers/provider-loader.ts";
import { createConnectApp } from "./connect-app.ts";
import { TransitFileService } from "./files/transit-files.ts";
import { AesGcmSecretCodec } from "./secrets/secret-codec.ts";
import { SqliteRuntimeDatabase } from "./storage/sqlite/runtime-store.ts";

const databases: SqliteRuntimeDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

async function setup(): Promise<ConnectApp["app"]> {
  const secretCodec = new AesGcmSecretCodec("storage-key");
  const database = new SqliteRuntimeDatabase(":memory:", { secretCodec });
  databases.push(database);
  const { app } = await createConnectApp({
    catalog: createCatalogStore([]),
    providerLoader: new ProviderLoader({}),
    runtimeDatabase: database,
    publicOrigin: "https://connect.example",
    secretCodec,
    adminToken: "admin",
    runtimeToken: "runtime",
    transitFiles: new TransitFileService({
      rootDir: ".tmp/route-gate-tests",
      publicOrigin: "https://connect.example",
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
  });
  return app;
}

const asAdmin = { headers: { authorization: "Bearer admin" } };

describe("route gate", () => {
  it.each([
    ["GET", "/api/marketplace"],
    ["GET", "/api/provider-preferences"],
    ["GET", "/api/oauth/managed-project"],
    ["GET", "/api/oauth/sources/github"],
    ["GET", "/oauth/saas/complete"],
    ["GET", "/api/trigger-subscriptions"],
    ["GET", "/v1/providers/github/trigger-permissions"],
    ["GET", "/api/auth/session"],
    ["GET", "/"],
  ])("answers 404 to an administrator for the disabled %s %s", async (method, path) => {
    const app = await setup();

    expect((await app.request(path, { method, ...asAdmin })).status).toBe(404);
  });

  it("refuses a route that has no class", async () => {
    const app = await setup();
    app.get("/api/not-classed", (context) => context.json({ ok: true }));

    expect((await app.request("/api/not-classed", asAdmin)).status).toBe(404);
  });

  it.each(["/api/connections", "/oauth/callback"])("still serves %s", async (path) => {
    const app = await setup();

    expect((await app.request(path, asAdmin)).status).not.toBe(404);
  });
});

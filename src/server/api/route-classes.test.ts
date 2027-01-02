import type { RouteClass } from "./route-classes.ts";
import type { Hono } from "hono";

import { afterEach, describe, expect, it } from "vitest";
import { createCatalogStore } from "../../catalog-store.ts";
import { ProviderLoader } from "../../providers/provider-loader.ts";
import { createConnectApp } from "../connect-app.ts";
import { TransitFileService } from "../files/transit-files.ts";
import { AesGcmSecretCodec } from "../secrets/secret-codec.ts";
import { SqliteRuntimeDatabase } from "../storage/sqlite/runtime-store.ts";
import { routeClasses } from "./route-classes.ts";

const databases: SqliteRuntimeDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

/** The application as the server entry points configure it: no disabled routes and no anonymous runtime API. */
async function createShippedApp(): Promise<Hono> {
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
    requireRuntimeAuth: true,
    serveDocumentation: true,
    transitFiles: new TransitFileService({
      rootDir: ".tmp/route-class-tests",
      publicOrigin: "https://connect.example",
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
  });
  return app;
}

function registeredRoutes(app: Hono): string[] {
  return app.routes.filter((route) => route.method !== "ALL").map((route) => `${route.method} ${route.path}`);
}

function unclassedRoutes(app: Hono): string[] {
  return registeredRoutes(app).filter((route) => !routeClasses.has(route));
}

function routesOfClass(routeClass: RouteClass): [string, string][] {
  return [...routeClasses]
    .filter(([, value]) => value === routeClass)
    .map(([route]) => {
      const [method, path] = route.split(" ");
      return [method, path.replace(/:\w+/g, "x")];
    });
}

const asRuntime = { headers: { authorization: "Bearer runtime" } };

describe("route classes", () => {
  it("gives every registered route a class", async () => {
    expect(unclassedRoutes(await createShippedApp())).toEqual([]);
  });

  it("lists no route that is not registered", async () => {
    const registered = new Set(registeredRoutes(await createShippedApp()));

    expect([...routeClasses.keys()].filter((route) => !registered.has(route))).toEqual([]);
  });

  // ALL entries are not classed, so a new one has to be added here on purpose.
  it("registers only the known middleware for every method", async () => {
    const app = await createShippedApp();
    const middleware = app.routes.filter((route) => route.method === "ALL").map((route) => route.path);

    expect(middleware.sort()).toEqual(["/*", "/*", "/*", "/*", "/api/*"]);
  });

  it("reports and refuses a route added without a class", async () => {
    const app = await createShippedApp();
    app.get("/api/added-later", (context) => context.json({ ok: true }));
    app.all("/api/added-for-all-methods", (context) => context.json({ ok: true }));
    const asAdmin = { headers: { authorization: "Bearer admin" } };

    expect(unclassedRoutes(app)).toEqual(["GET /api/added-later"]);
    expect((await app.request("/api/added-later", asAdmin)).status).toBe(404);
    expect((await app.request("/api/added-for-all-methods", asAdmin)).status).toBe(404);
  });

  it.each(routesOfClass("public"))("serves the public %s %s without credentials", async (method, path) => {
    const app = await createShippedApp();

    expect([401, 403, 404]).not.toContain((await app.request(path, { method })).status);
  });

  it.each(routesOfClass("owner-scoped"))("needs a credential for %s %s", async (method, path) => {
    const app = await createShippedApp();

    expect((await app.request(path, { method })).status).toBe(401);
    expect((await app.request(path, { method, ...asRuntime })).status).not.toBe(401);
  });

  it.each(routesOfClass("app-only"))("needs an app key for %s %s", async (method, path) => {
    const app = await createShippedApp();

    expect((await app.request(path, { method })).status).toBe(401);
    expect((await app.request(path, { method, ...asRuntime })).status).toBe(403);
  });

  it.each(routesOfClass("admin-only"))("needs the administrator for %s %s", async (method, path) => {
    const app = await createShippedApp();

    expect((await app.request(path, { method })).status).toBe(401);
    expect((await app.request(path, { method, ...asRuntime })).status).toBe(401);
  });

  it.each(routesOfClass("disabled"))("answers 404 for the disabled %s %s", async (method, path) => {
    const app = await createShippedApp();

    expect((await app.request(path, { method, headers: { authorization: "Bearer admin" } })).status).toBe(404);
  });
});

describe("route classes beyond the table", () => {
  it("lets the administrator read transit files too", async () => {
    const app = await createShippedApp();
    const response = await app.request("/api/files/x", { headers: { authorization: "Bearer admin" } });

    expect(response.status).not.toBe(401);
  });

  it("classes a HEAD request by its GET route", async () => {
    const app = await createShippedApp();

    expect((await app.request("/health", { method: "HEAD" })).status).toBe(200);
    expect((await app.request("/api/marketplace", { method: "HEAD" })).status).toBe(404);
  });
});

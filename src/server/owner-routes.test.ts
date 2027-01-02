// Added for crew-connect. See NOTICE.md.
import type { ActionDefinition, ProviderDefinition, ResolvedCredential } from "../core/types.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { ConnectApp } from "./connect-app.ts";
import type { NodeRuntimeDatabase } from "./storage/node-runtime-database.ts";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { createOpenApiDocument } from "./api/openapi.ts";
import { routeClasses } from "./api/route-classes.ts";
import { createConnectApp } from "./connect-app.ts";
import { TransitFileService } from "./files/transit-files.ts";
import { AesGcmSecretCodec } from "./secrets/secret-codec.ts";
import { MongoRuntimeDatabase } from "./storage/mongo/runtime-store.ts";
import { emptyTestMongo, testMongoUrl } from "./storage/mongo/test-database.ts";
import { SqliteRuntimeDatabase } from "./storage/sqlite/runtime-store.ts";

const ownerHeader = "x-oo-connector-owner";
const ownerA = "owner-a";
const ownerB = "owner-b";

function action(service: string): ActionDefinition {
  return {
    id: `${service}.echo`,
    service,
    name: "echo",
    description: "Echo the credential that ran the action.",
    operationType: "write",
    requiredScopes: [],
    providerPermissions: [],
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
  };
}

function keyProvider(service: string): ProviderDefinition {
  return {
    service,
    displayName: service,
    categories: ["Developer Tools"],
    authTypes: ["api_key"],
    auth: [{ type: "api_key" }],
    actions: [action(service)],
  };
}

const providers: ProviderDefinition[] = [
  keyProvider("example"),
  // Only owner B ever connects this one, so any sign of it is owner A seeing B.
  keyProvider("only_b"),
  {
    service: "custom_example",
    displayName: "Custom Example",
    categories: ["Developer Tools"],
    authTypes: ["custom_credential"],
    auth: [
      {
        type: "custom_credential",
        fields: [{ key: "token", label: "Token", inputType: "password", required: true, secret: true }],
      },
    ],
    actions: [],
  },
  {
    service: "oauth_example",
    displayName: "OAuth Example",
    categories: ["Developer Tools"],
    authTypes: ["oauth2"],
    auth: [
      {
        type: "oauth2",
        authorizationUrl: "https://example.com/oauth/authorize",
        tokenUrl: "https://example.com/oauth/token",
        scopes: ["read"],
        tokenEndpointAuthMethod: "client_secret_post",
      },
    ],
    actions: [],
  },
];

const providerLoader: IProviderLoader = {
  async loadActionExecutor(actionId) {
    const service = actionId.split(".")[0]!;
    return async (_input, context) => {
      const credential = await context.getCredential(service);
      return { ok: true, output: { key: credential?.authType === "api_key" ? credential.apiKey : null } };
    };
  },
  async loadProxyExecutor(service) {
    return async (_input, context) => {
      const credential = await context.getCredential(service);
      return {
        ok: true,
        response: {
          status: 200,
          headers: {},
          data: { key: (credential as ResolvedCredential & { apiKey: string }).apiKey },
        },
      };
    };
  },
  async loadCredentialValidators() {
    return undefined;
  },
};

const backends = ["SQLite", "MongoDB"] as const;
/** One database per world a test holds open, reused by the next test. */
async function openEmptyMongo(options: Parameters<typeof MongoRuntimeDatabase.open>[1]): Promise<MongoRuntimeDatabase> {
  const url = testMongoUrl(`owner_routes_${databases.length}`);
  await emptyTestMongo(url);
  return MongoRuntimeDatabase.open(url, options);
}

/** The storage `World.create` opens. */
let backend: (typeof backends)[number] = "SQLite";

const databases: NodeRuntimeDatabase[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const database of databases.splice(0)) await database.close();
});

interface Connection {
  id: string;
  service: string;
  connectionName: string;
}

interface Reply {
  status: number;
  body: unknown;
}

interface SendOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

/** Records owner B has made: the targets owner A must not be able to reach. */
interface Theirs {
  connection: Connection;
  requestId: string;
  runId: string;
}

class World {
  private readonly app: ConnectApp["app"];
  readonly tokenA: string;
  readonly tokenB: string;

  private constructor(app: ConnectApp["app"], tokenA: string, tokenB: string) {
    this.app = app;
    this.tokenA = tokenA;
    this.tokenB = tokenB;
  }

  static async create(options: { mountDisabledRoutes?: boolean; runLimit?: number } = {}): Promise<World> {
    const secretCodec = new AesGcmSecretCodec("storage-key");
    const storage = { secretCodec, runLimit: options.runLimit };
    const database =
      backend === "MongoDB" ? await openEmptyMongo(storage) : new SqliteRuntimeDatabase(":memory:", storage);
    databases.push(database);
    const { app } = await createConnectApp({
      catalog: createCatalogStore(providers, {
        executableActionIds: ["example.echo", "only_b.echo"],
      }),
      providerLoader,
      runtimeDatabase: database,
      publicOrigin: "http://localhost:3000",
      secretCodec,
      adminToken: "admin",
      requireRuntimeAuth: true,
      runtimeToken: "static-token",
      verifyRuntimeJwt: async (token) => token === "jwt-token",
      eventVerifyToken: "verify-token",
      mountDisabledRoutes: options.mountDisabledRoutes,
      transitFiles: new TransitFileService({
        rootDir: ".tmp/owner-route-tests",
        publicOrigin: "http://localhost:3000",
        ttlSeconds: 60,
        maxBytes: 1024,
      }),
    });
    const bootstrap = new World(app, "", "");
    const tokens: string[] = [];
    for (const owner of [ownerA, ownerB]) {
      const reply = await bootstrap.admin(owner, "POST", "/api/runtime-tokens", {
        body: { name: owner, allowedActions: ["*"], allowedProxies: ["*"] },
      });
      tokens.push((reply.body as { token: string }).token);
    }
    const world = new World(app, tokens[0]!, tokens[1]!);
    await world.admin(ownerA, "PUT", "/api/oauth/configs/oauth_example", {
      body: { clientId: "client", clientSecret: "secret" },
    });
    return world;
  }

  async send(method: string, path: string, options: SendOptions = {}): Promise<Reply> {
    const headers: Record<string, string> = { ...options.headers };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const response = await this.app.request(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let body: unknown = text;
    if (response.headers.get("content-type")?.includes("application/json")) body = JSON.parse(text);
    return { status: response.status, body };
  }

  admin(owner: string, method: string, path: string, options: SendOptions = {}): Promise<Reply> {
    return this.send(method, path, {
      ...options,
      headers: { authorization: "Bearer admin", [ownerHeader]: owner, ...options.headers },
    });
  }

  runtime(token: string, method: string, path: string, options: SendOptions = {}): Promise<Reply> {
    return this.send(method, path, {
      ...options,
      headers: { authorization: `Bearer ${token}`, ...options.headers },
    });
  }

  mcp(token: string, tool: string, args: Record<string, unknown>): Promise<Reply> {
    return this.runtime(token, "POST", "/mcp", {
      headers: { accept: "application/json, text/event-stream" },
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
    });
  }

  async connect(owner: string, service: string, connectionName: string, apiKey: string): Promise<Connection> {
    const reply = await this.admin(owner, "PUT", `/api/connections/${service}`, {
      body: { authType: "api_key", connectionName, values: { apiKey } },
    });
    expect(reply.status).toBe(200);
    return { id: (reply.body as Connection).id, service, connectionName };
  }

  /** Owner B's connections (one with the same name as A's), a pending sign-in and a run. */
  async addOwnerB(): Promise<Theirs> {
    await this.connect(ownerB, "example", "shared", "key-b-shared");
    const connection = await this.connect(ownerB, "example", "b-only", "key-b-only");
    await this.connect(ownerB, "only_b", "default", "key-b-other");
    const started = await this.admin(ownerB, "POST", "/api/oauth/connection-requests", {
      body: { service: "oauth_example", connectionName: "b-sign-in" },
    });
    expect(started.status).toBe(200);
    const run = await this.runtime(this.tokenB, "POST", "/v1/actions/example.echo", {
      body: { input: {}, connectionName: "b-only" },
    });
    expect(run.status).toBe(200);
    return {
      connection,
      requestId: (started.body as { connectionRequestId: string }).connectionRequestId,
      runId: (run.body as { meta: { executionId: string } }).meta.executionId,
    };
  }

  /** Everything owner B can read about its own records, to prove owner A changed none of it. */
  async snapshotOwnerB(): Promise<unknown> {
    return {
      connections: (await this.admin(ownerB, "GET", "/v1/connections")).body,
      runs: (await this.admin(ownerB, "GET", "/api/runs")).body,
    };
  }
}

const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const isoTime = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;

/** Hide what legitimately differs between two answers: the echoed target and freshly made ids and times. */
function normalize(reply: Reply, echoed: string[]): string {
  let text = JSON.stringify(reply);
  for (const value of echoed) text = text.replaceAll(value, "<target>");
  return text
    .replace(uuid, "<uuid>")
    .replace(isoTime, "<time>")
    .replace(/"(createdAt|updatedAt|durationMs)":\d+/g, '"$1":0');
}

/** A route that names a record: the answer for B's record must be the answer for one that never existed. */
interface TargetProbe {
  kind: "target";
  run(world: World, target: Theirs): Promise<Reply[]>;
}

/** A route that lists or discovers: B making records must not change what A is told. */
interface ListProbe {
  kind: "list";
  run(world: World): Promise<Reply[]>;
}

function byId(connectionId: string): Record<string, string> {
  return { "x-oo-connector-app-id": connectionId };
}

const list = (run: ListProbe["run"]): ListProbe => ({ kind: "list", run });
const target = (run: TargetProbe["run"]): TargetProbe => ({ kind: "target", run });

function connectById(suffix: string, body: unknown): TargetProbe {
  return target(async (world, theirs) => [
    await world.admin(ownerA, "POST", `/v1/connections/by-id/${theirs.connection.id}/connect${suffix}`, { body }),
  ]);
}

const probes: Record<string, TargetProbe | ListProbe | (TargetProbe | ListProbe)[]> = {
  "GET /v1/actions/search": list(async (world) => [
    await world.runtime(world.tokenA, "GET", "/v1/actions/search?q=echo"),
  ]),
  "POST /v1/actions/:actionId": target(async (world, theirs) => [
    await world.runtime(world.tokenA, "POST", "/v1/actions/example.echo", {
      body: { input: {}, connectionName: theirs.connection.connectionName },
    }),
    await world.runtime(world.tokenA, "POST", "/v1/actions/example.echo", {
      body: { input: {} },
      headers: byId(theirs.connection.id),
    }),
  ]),
  "POST /v1/proxy/:service": target(async (world, theirs) => [
    await world.runtime(world.tokenA, "POST", "/v1/proxy/example", {
      body: { endpoint: "/x", method: "GET", connectionName: theirs.connection.connectionName },
    }),
    await world.runtime(world.tokenA, "POST", "/v1/proxy/example", {
      body: { endpoint: "/x", method: "GET" },
      headers: byId(theirs.connection.id),
    }),
  ]),
  "GET /v1/apps": list(async (world) => [await world.runtime(world.tokenA, "GET", "/v1/apps")]),
  "GET /v1/apps/authenticated": list(async (world) => [
    await world.runtime(world.tokenA, "GET", "/v1/apps/authenticated?service=example&service=only_b"),
  ]),
  "GET /v1/apps/services/:service": list(async (world) => [
    await world.runtime(world.tokenA, "GET", "/v1/apps/services/example"),
    await world.runtime(world.tokenA, "GET", "/v1/apps/services/only_b"),
  ]),
  "POST /mcp": [
    list(async (world) => [
      await world.mcp(world.tokenA, "list_apps", {}),
      await world.mcp(world.tokenA, "list_connections", {}),
      await world.mcp(world.tokenA, "list_connections", { service: "only_b" }),
      await world.mcp(world.tokenA, "search_actions", { query: "echo" }),
      await world.mcp(world.tokenA, "get_action_guide", { actionId: "only_b.echo" }),
      await world.mcp(world.tokenA, "execute_action", { actionId: "only_b.echo" }),
    ]),
    target(async (world, theirs) => [
      await world.mcp(world.tokenA, "get_action_guide", {
        actionId: "example.echo",
        connectionName: theirs.connection.connectionName,
      }),
      await world.mcp(world.tokenA, "execute_action", {
        actionId: "example.echo",
        connectionName: theirs.connection.connectionName,
      }),
    ]),
  ],
  "GET /v1/connections": list(async (world) => [await world.admin(ownerA, "GET", "/v1/connections")]),
  "GET /v1/connections/by-id/:appId": target(async (world, theirs) => [
    await world.admin(ownerA, "GET", `/v1/connections/by-id/${theirs.connection.id}`),
  ]),
  "GET /v1/connection-requests/:connectionRequestId": target(async (world, theirs) => [
    await world.admin(ownerA, "GET", `/v1/connection-requests/${theirs.requestId}`),
  ]),
  "POST /v1/connections/:service/connect": list(async (world) => [
    await world.admin(ownerA, "POST", "/v1/connections/only_b/connect", { body: {} }),
  ]),
  "POST /v1/connections/:service/connect/api-key": list(async (world) => [
    await world.admin(ownerA, "POST", "/v1/connections/only_b/connect/api-key", { body: { apiKey: "key-a-new" } }),
    await world.admin(ownerA, "GET", "/v1/connections/by-id/00000000-0000-4000-8000-000000000000"),
  ]),
  "POST /v1/connections/:service/connect/custom-credential": list(async (world) => [
    await world.admin(ownerA, "POST", "/v1/connections/custom_example/connect/custom-credential", {
      body: { values: { token: "token-a" } },
    }),
  ]),
  "POST /v1/connections/by-id/:appId/connect": connectById("", {}),
  "POST /v1/connections/by-id/:appId/connect/api-key": connectById("/api-key", { apiKey: "key-a-new" }),
  "POST /v1/connections/by-id/:appId/connect/custom-credential": connectById("/custom-credential", {
    values: { token: "token-a" },
  }),
  "GET /api/actions/search": list(async (world) => [await world.admin(ownerA, "GET", "/api/actions/search?q=echo")]),
  "GET /api/actions/:actionId/agent.md": list(async (world) => [
    await world.admin(ownerA, "GET", "/api/actions/only_b.echo/agent.md"),
    await world.admin(ownerA, "GET", "/api/actions/example.echo/agent.md"),
  ]),
  "GET /api/runs": list(async (world) => [await world.admin(ownerA, "GET", "/api/runs?limit=1")]),
  "GET /api/runs/:id": target(async (world, theirs) => [await world.admin(ownerA, "GET", `/api/runs/${theirs.runId}`)]),
  "GET /api/connections": list(async (world) => [await world.admin(ownerA, "GET", "/api/connections")]),
  "PUT /api/connections/:service": list(async (world) => [
    await world.admin(ownerA, "PUT", "/api/connections/example", {
      body: { authType: "api_key", connectionName: "shared", values: { apiKey: "key-a-shared" } },
    }),
  ]),
  "DELETE /api/connections/:service": target(async (world, theirs) => [
    await world.admin(ownerA, "DELETE", "/api/connections/example", {
      body: { connectionName: theirs.connection.connectionName },
    }),
  ]),
  "POST /api/oauth/connection-requests": target(async (world, theirs) => [
    await world.admin(ownerA, "POST", "/api/oauth/connection-requests", {
      body: { service: "example", connectionName: theirs.connection.connectionName, appId: theirs.connection.id },
    }),
  ]),
  "POST /api/oauth/authorizations": list(async (world) => [
    await world.admin(ownerA, "POST", "/api/oauth/authorizations", {
      body: { service: "only_b", connectionName: "default" },
    }),
  ]),
};

/** Routes with no owner-separation probe. Each says why it cannot reach an owned record. */
const exempt: Record<string, string> = {
  "GET /health": "Public liveness answer; reads no record.",
  "GET /oauth/callback": "Public; the owner comes from the pending sign-in. Covered by the callback test below.",
  "POST /api/oauth/private-links": "Names a Slack person, whose own owner it reads. Tested in private-link.test.ts.",
  "POST /api/oauth/approval-pages": "Names a Slack person, whose own owner it reads. Tested in app-approval.test.ts.",
  "POST /v1/approval-links": "App key only; names a Slack person and reads no record. Tested in app-approval.test.ts.",
  "GET /api/client-apps": "Admin only; apps belong to no owner. Tested in app-approval.test.ts.",
  "POST /api/client-apps": "Admin only; apps belong to no owner. Tested in app-approval.test.ts.",
  "DELETE /api/client-apps/:id": "Admin only; apps belong to no owner. Tested in app-approval.test.ts.",
  "GET /api/app-approvals": "Admin only; lists every owner's approvals and no secret. Tested in app-approval.test.ts.",
  "DELETE /api/app-approvals/:id": "Admin only; the administrator may withdraw any. Tested in app-approval.test.ts.",
  "GET /oauth/link": "Public; the owner comes from the signed link. Tested in private-link.test.ts.",
  "POST /oauth/link": "Public; the owner comes from the signed link. Tested in private-link.test.ts.",
  "POST /oauth/link/slack": "Public; starts a Slack sign-in for the signed link. Tested in private-link.test.ts.",
  "GET /oauth/link/slack/callback": "Public; the owner comes from the signed link. Tested in private-link.test.ts.",
  "GET /v1/health": "Liveness answer; reads no record.",
  "GET /v1/providers": "Catalog only.",
  "GET /v1/actions": "Catalog only.",
  "GET /v1/actions/:actionId": "Catalog only.",
  "GET /mcp": "Always 405.",
  "DELETE /mcp": "Always 405.",
  "GET /mcp/tools": "Static tool descriptions.",
  "GET /api/files/:fileId": "Transit files carry no owner (out of scope for this change).",
  "POST /api/files": "Transit files carry no owner (out of scope for this change).",
  "DELETE /api/files/:fileId": "Transit files carry no owner (out of scope for this change).",
  "GET /v1/providers/:service/setup": "Global OAuth client setup.",
  "GET /openapi.json": "Static description.",
  "GET /docs": "Static description.",
  "GET /api/providers": "Catalog only.",
  "GET /api/providers/:service": "Catalog only.",
  "GET /api/actions": "Catalog only.",
  "GET /api/actions/:actionId": "Catalog only.",
  "GET /api/runtime-tokens": "Token administration stays global.",
  "POST /api/runtime-tokens": "Sets the owner; covered by the token tests in this file.",
  "PUT /api/runtime-tokens/:id": "Token policy is global administration and cannot change an owner.",
  "DELETE /api/runtime-tokens/:id": "Token administration stays global.",
  "GET /api/runtime-policy": "Policy stays global.",
  "PUT /api/runtime-policy": "Policy stays global.",
  "GET /api/oauth/configs": "OAuth client settings stay global.",
  "PUT /api/oauth/configs/:service": "OAuth client settings stay global.",
  "DELETE /api/oauth/configs/:service": "OAuth client settings stay global.",
};

const disabledProbes = [
  "GET /api/trigger-subscriptions",
  "POST /api/trigger-subscriptions/:id/cancel",
  "POST /api/trigger-subscriptions/:id/abandon",
  "POST /api/oauth/connection-requests/:id/sync",
];

const globalSettings = "Global administration; reads no owner record.";
const disabledElsewhere: Record<string, string> = {
  "POST /v1/providers/:service/triggers/:triggerId/execute": "Takes runtime tokens only; tested below.",
  "POST /v1/providers/microsoft_teams_bot/events/verify": "Takes the event verify token; tested below.",
  "POST /v1/providers/slackbot/events/verify": "Uses the global OAuth client settings; reads no owner record.",
  "GET /v1/providers/:service/trigger-permissions": "Catalog only.",
  "GET /oauth/saas/complete": "Public completion page; finds the pending sign-in by the owner and id in its URL.",
  "GET /api/auth/session": "Console session; reads no record.",
  "POST /api/auth/logout": "Console session; reads no record.",
  "GET /api/marketplace": globalSettings,
  "GET /api/marketplace/discovery": globalSettings,
  "PUT /api/marketplace": globalSettings,
  "PATCH /api/marketplace": globalSettings,
  "DELETE /api/marketplace": globalSettings,
  "GET /api/provider-preferences": globalSettings,
  "PATCH /api/provider-preferences/:service": globalSettings,
  "GET /api/oauth/managed-project": globalSettings,
  "PUT /api/oauth/managed-project": globalSettings,
  "DELETE /api/oauth/managed-project": globalSettings,
  "GET /api/oauth/managed-project/provider-configs": globalSettings,
  "GET /api/oauth/sources/:service": globalSettings,
  "PUT /api/oauth/sources/:service": globalSettings,
};

const servedRoutes = [...routeClasses].filter(([, routeClass]) => routeClass !== "disabled").map(([route]) => route);

/** Every route that reads an owner, served or not. */
const ownerRoutes = [
  ...Object.keys(probes),
  // Exempt from probing because the token tests cover it, but it takes an owner.
  "POST /api/runtime-tokens",
  ...disabledProbes,
  // Disabled and tested on their own below; each still reads an owner.
  "POST /v1/providers/:service/triggers/:triggerId/execute",
  "POST /v1/providers/microsoft_teams_bot/events/verify",
];

type OpenApiPaths = Record<string, Record<string, { parameters?: { name: string; description: string }[] }>>;

/** The owner header's description on one route's operation, or undefined when it is not documented there. */
function ownerDescription(document: ReturnType<typeof createOpenApiDocument>, route: string): string | undefined {
  const [method, path] = route.split(" ") as [string, string];
  const operation = (document.paths as OpenApiPaths)[path.replaceAll(/:(\w+)/g, "{$1}")]?.[method.toLowerCase()];
  return operation?.parameters?.find((parameter) => parameter.name === ownerHeader)?.description;
}

function takesOwner(document: ReturnType<typeof createOpenApiDocument>, route: string): boolean {
  return ownerDescription(document, route) !== undefined;
}

describe.each(backends)("owner separation over HTTP and MCP on %s", { timeout: 30_000 }, (name) => {
  beforeEach(() => {
    backend = name;
  });

  it("does not let one owner's runs push out another's", async () => {
    const world = await World.create({ runLimit: 3 });
    const theirs = await world.addOwnerB();
    const before = await world.snapshotOwnerB();

    for (let call = 0; call < 4; call += 1) {
      const reply = await world.runtime(world.tokenA, "POST", "/v1/actions/example.echo", {
        body: { input: {}, connectionName: "never-made" },
      });
      expect(reply.status).toBe(404);
    }

    const mine = (await world.admin(ownerA, "GET", "/api/runs")).body as { items: unknown[] };
    expect(mine.items).toHaveLength(3);
    expect(await world.snapshotOwnerB()).toEqual(before);
    expect((await world.admin(ownerB, "GET", `/api/runs/${theirs.runId}`)).status).toBe(200);
  });

  it.each(Object.entries(probes))("%s shows owner A nothing of owner B", async (_route, probe) => {
    for (const item of [probe].flat()) {
      const world = await World.create();
      await world.connect(ownerA, "example", "shared", "key-a-shared");
      await world.connect(ownerA, "example", "a-only", "key-a-only");
      const own = await world.runtime(world.tokenA, "POST", "/v1/actions/example.echo", {
        body: { input: {}, connectionName: "a-only" },
      });
      expect(own.status).toBe(200);
      if (item.kind === "list") {
        const before = (await item.run(world)).map((reply) => normalize(reply, []));
        await world.addOwnerB();
        const theirRecords = await world.snapshotOwnerB();
        const after = (await item.run(world)).map((reply) => normalize(reply, []));
        expect(after).toEqual(before);
        expect(await world.snapshotOwnerB()).toEqual(theirRecords);
        continue;
      }
      const theirs = await world.addOwnerB();
      const missing: Theirs = {
        connection: { id: crypto.randomUUID(), service: "example", connectionName: "never-made" },
        requestId: crypto.randomUUID(),
        runId: crypto.randomUUID(),
      };
      const before = await world.snapshotOwnerB();
      const echoed = (value: Theirs): string[] => [
        value.connection.id,
        value.connection.connectionName,
        value.requestId,
        value.runId,
      ];
      const forTheirs = (await item.run(world, theirs)).map((reply) => normalize(reply, echoed(theirs)));
      const forMissing = (await item.run(world, missing)).map((reply) => normalize(reply, echoed(missing)));
      expect(forTheirs).toEqual(forMissing);
      expect(await world.snapshotOwnerB()).toEqual(before);
    }
  });

  it("gives the same answer by id when owner A's token is limited to named connections", async () => {
    const world = await World.create();
    const own = await world.connect(ownerA, "example", "a-only", "key-a-only");
    const theirs = await world.addOwnerB();
    const created = await world.admin(ownerA, "POST", "/api/runtime-tokens", {
      body: { name: "limited", allowedActions: ["*"], allowedProxies: ["*"], allowedConnections: [own.id] },
    });
    const token = (created.body as { token: string }).token;
    const run = async (id: string): Promise<string> =>
      normalize(
        await world.runtime(token, "POST", "/v1/actions/example.echo", { body: { input: {} }, headers: byId(id) }),
        [id],
      );

    expect(await run(theirs.connection.id)).toEqual(await run(crypto.randomUUID()));
  });

  it("keeps same-named connections apart, including after one owner deletes theirs", async () => {
    const world = await World.create();
    await world.connect(ownerA, "example", "shared", "key-a");
    await world.connect(ownerB, "example", "shared", "key-b");
    const run = async (token: string): Promise<unknown> =>
      (
        (
          await world.runtime(token, "POST", "/v1/actions/example.echo", {
            body: { input: {}, connectionName: "shared" },
          })
        ).body as { data?: unknown }
      ).data;

    expect(await run(world.tokenA)).toEqual({ key: "key-a" });
    expect(await run(world.tokenB)).toEqual({ key: "key-b" });

    await world.admin(ownerA, "DELETE", "/api/connections/example", { body: { connectionName: "shared" } });
    expect(await run(world.tokenB)).toEqual({ key: "key-b" });
  });

  it("lands a sign-in callback on the owner who started it", async () => {
    const world = await World.create();
    vi.stubGlobal("fetch", async () => Response.json({ access_token: "access-b", token_type: "Bearer" }));
    const startedA = await world.admin(ownerA, "POST", "/api/oauth/authorizations", {
      body: { service: "oauth_example", connectionName: "shared" },
    });
    const startedB = await world.admin(ownerB, "POST", "/api/oauth/authorizations", {
      body: { service: "oauth_example", connectionName: "shared" },
    });
    expect(startedA.status).toBe(200);
    const state = new URL((startedB.body as { authorizationUrl: string }).authorizationUrl).searchParams.get("state")!;
    const callback = await world.send("GET", `/oauth/callback?state=${state}&code=code`, {
      headers: { [ownerHeader]: ownerA },
    });
    expect(callback.status).toBe(200);

    const names = async (owner: string): Promise<string[]> =>
      ((await world.admin(owner, "GET", "/v1/connections")).body as { data: { service: string }[] }).data.map(
        (app) => app.service,
      );
    expect(await names(ownerB)).toEqual(["oauth_example"]);
    expect(await names(ownerA)).toEqual([]);
  });

  it("separates a reused idempotency key by owner", async () => {
    const world = await World.create();
    await world.connect(ownerA, "example", "shared", "key-a");
    await world.connect(ownerB, "example", "shared", "key-b");
    const run = (token: string): Promise<Reply> =>
      world.runtime(token, "POST", "/v1/actions/example.echo", {
        body: { input: {}, connectionName: "shared" },
        headers: { "idempotency-key": "same-key" },
      });

    const first = await run(world.tokenA);
    const second = await run(world.tokenB);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((second.body as { data: unknown }).data).toEqual({ key: "key-b" });
  });

  it("ignores an owner header sent with a stored token", async () => {
    const world = await World.create();
    await world.connect(ownerB, "example", "b-only", "key-b");
    const reply = await world.runtime(world.tokenA, "GET", "/v1/apps", { headers: { [ownerHeader]: ownerB } });

    expect(JSON.stringify(reply.body)).not.toContain("b-only");
  });

  it.each([
    ["GET", "/v1/connections"],
    ["GET", "/api/connections"],
    ["GET", "/api/runs"],
    ["GET", "/api/actions/search?q=echo"],
    ["POST", "/api/runtime-tokens"],
    ["POST", "/v1/actions/example.echo"],
    ["POST", "/api/oauth/authorizations"],
  ])("refuses an administrator request with no owner: %s %s", async (method, path) => {
    const world = await World.create();
    const body = method === "POST" ? { name: "x", service: "oauth_example", input: {} } : undefined;

    for (const owner of [undefined, "", "someone@example.com", "a,b", "two words"]) {
      const headers: Record<string, string> = { authorization: "Bearer admin" };
      if (owner !== undefined) headers[ownerHeader] = owner;
      const reply = await world.send(method, path, { headers, body });

      expect(reply.status).toBe(400);
    }
  });

  it.each(["static-token", "jwt-token"])(
    "refuses a runtime credential that carries no owner, even one naming an owner: %s",
    async (credential) => {
      const world = await World.create();
      await world.connect(ownerA, "example", "shared", "key-a");
      const options = { headers: { [ownerHeader]: ownerA } };
      const requests: [string, string, unknown?][] = [
        ["GET", "/v1/apps"],
        ["GET", "/v1/apps/authenticated?service=example"],
        ["GET", "/v1/apps/services/example"],
        ["GET", "/v1/actions/search?q=echo"],
        ["POST", "/v1/actions/example.echo", { input: {}, connectionName: "shared" }],
        ["POST", "/v1/proxy/example", { endpoint: "/x", method: "GET", connectionName: "shared" }],
      ];

      for (const [method, path, body] of requests) {
        const reply = await world.runtime(credential, method, path, { ...options, body });
        expect([path, reply.status]).toEqual([path, 403]);
        expect(JSON.stringify(reply.body)).toContain("connection_owner_required");
      }
      for (const tool of ["list_apps", "list_connections", "search_actions", "get_action_guide", "execute_action"]) {
        const reply = await world.mcp(credential, tool, { actionId: "example.echo", query: "echo" });
        expect([tool, JSON.stringify(reply.body).includes("connection_owner_required")]).toEqual([tool, true]);
        // The administrator token is refused on /mcp, so the answer must not send a caller to it.
        expect(JSON.stringify(reply.body)).not.toContain("administrator");
        expect(JSON.stringify(reply.body)).not.toContain("key-a");
      }
    },
  );
});

// These mount the disabled route groups, which only the SQL backends implement.
describe("owner separation in the route table, the API description and the disabled routes", () => {
  beforeEach(() => {
    backend = "SQLite";
  });

  it("probes or exempts every served route", () => {
    expect([...Object.keys(probes), ...Object.keys(exempt)].sort()).toEqual([...servedRoutes].sort());
  });

  it("documents the owner header on every operation that reads an owner and on no exempt one", () => {
    expect(ownerRoutes.filter((route) => !takesOwner(createOpenApiDocument(), route))).toEqual([]);
    expect(
      Object.keys(exempt).filter((route) => !ownerRoutes.includes(route) && takesOwner(createOpenApiDocument(), route)),
    ).toEqual([]);
  });

  it("tells an administrator to send the owner header only where the admin token is accepted", async () => {
    const world = await World.create({ mountDisabledRoutes: true });
    const document = createOpenApiDocument();
    const wrong: string[] = [];
    let refused = 0;
    for (const route of ownerRoutes) {
      const [method, path] = route.split(" ") as [string, string];
      const reply = await world.admin(ownerA, method, path.replaceAll(/:\w+/g, "example"), {
        body: method === "GET" ? undefined : {},
      });
      if (reply.status !== 401) continue;
      refused += 1;
      if (ownerDescription(document, route)?.includes("Required from an administrator")) wrong.push(route);
    }

    expect(refused).toBeGreaterThan(0);
    expect(wrong).toEqual([]);
  });

  // Route groups this fork does not serve, mounted so that turning one on cannot go round the owner check.
  it("accounts for every disabled route", () => {
    const disabled = [...routeClasses].filter(([, routeClass]) => routeClass === "disabled").map(([route]) => route);
    expect([...disabledProbes, ...Object.keys(disabledElsewhere)].sort()).toEqual(disabled.sort());
  });

  it.each(disabledProbes.map((route) => route.replace(":id", "some-id").split(" ")))(
    "requires an owner on a disabled route: %s %s",
    async (method, path) => {
      const world = await World.create({ mountDisabledRoutes: true });
      const body = method === "POST" ? {} : undefined;
      const headers = { "x-openconnector-request": "sync" };

      const admin = await world.send(method!, path!, {
        headers: { authorization: "Bearer admin", ...headers },
        body,
      });
      expect(admin.status).toBe(400);
      expect(JSON.stringify(admin.body)).toContain(ownerHeader);
      const ownerless = await world.runtime("static-token", method!, path!, {
        headers: { ...headers, [ownerHeader]: ownerA },
        body,
      });
      expect([401, 403]).toContain(ownerless.status);
    },
  );

  it("refuses trigger execution to the static runtime token and to the administrator", async () => {
    const world = await World.create({ mountDisabledRoutes: true });
    const path = "/v1/providers/example/triggers/example.on_event/execute";
    const options = { headers: { [ownerHeader]: ownerA }, body: {} };

    expect((await world.runtime("static-token", "POST", path, options)).status).toBe(403);
    expect((await world.runtime("admin", "POST", path, options)).status).toBe(401);
  });

  it("requires the Teams event verify caller to name the owner", async () => {
    const world = await World.create({ mountDisabledRoutes: true });
    const reply = await world.runtime("verify-token", "POST", "/v1/providers/microsoft_teams_bot/events/verify", {
      body: {},
    });

    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.body)).toContain(ownerHeader);
  });
});

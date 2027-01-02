// Added for crew-connect. See NOTICE.md.
import type { RawRecords } from "../owner-keys.cases.ts";
import type { Collection, Document } from "mongodb";

import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server-core";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { migratedOwnerId as owner, parseOwnerId } from "../../../owner.ts";
import { AesGcmSecretCodec } from "../../secrets/secret-codec.ts";
import { connectionRequestStoreTests } from "../connection-request-store.cases.ts";
import { createNodeRuntimeDatabase } from "../node-runtime-database.ts";
import { ownerKeyTests } from "../owner-keys.cases.ts";
import { ownerSeparationTests } from "../owner-separation.cases.ts";
import { privateLinkResetTests, privateLinkStoreTests } from "../private-link-store.cases.ts";
import { runtimeDatabaseTests } from "../runtime-database.cases.ts";
import { MongoSession } from "./client.ts";
import { MongoUnsupportedStorageError } from "./disabled-stores.ts";
import { MongoRuntimeDatabase } from "./runtime-store.ts";
import { emptyTestMongo, testMongoUrl } from "./test-database.ts";

const other = parseOwnerId("other-owner")!;

describe("MongoRuntimeDatabase", { timeout: 30_000 }, () => {
  // One database for the file, emptied before each test.
  const url = testMongoUrl("runtime_store");
  let database: MongoRuntimeDatabase;

  beforeEach(async () => {
    await emptyTestMongo(url);
    database = await MongoRuntimeDatabase.open(url, { secretCodec: new AesGcmSecretCodec("mongo-test"), runLimit: 3 });
  });

  afterEach(async () => {
    await database.close();
  });

  connectionRequestStoreTests(() => database);
  ownerSeparationTests(() => database, 3);
  privateLinkStoreTests(() => database);
  privateLinkResetTests(() => database);
  runtimeDatabaseTests((options) => MongoRuntimeDatabase.open(url, options));
  ownerKeyTests((options) => MongoRuntimeDatabase.open(url, options), mongoRawRecords(url), { disabledGroups: true });

  it("is selected by a MongoDB URL", async () => {
    const selected = await createNodeRuntimeDatabase({ backend: "mongodb", connectionString: url });
    expect(selected).toBeInstanceOf(MongoRuntimeDatabase);
    await selected.close();
  });

  it("lets two servers create the same indexes at once", async () => {
    const shared = testMongoUrl();
    const servers = await Promise.all([MongoRuntimeDatabase.open(shared), MongoRuntimeDatabase.open(shared)]);
    for (const server of servers) await server.close();
  });

  it("writes no secret in plain text into any document", async () => {
    const secrets = ["api-key-secret", "client-secret-value", "response-secret", "state-secret"];
    const profile = { accountId: "account", displayName: "Account", grantedScopes: [] };
    await database.connectionStore.set(owner, "example", "work", {
      authType: "api_key",
      apiKey: secrets[0]!,
      values: { apiKey: secrets[0]! },
      profile,
      metadata: {},
    });
    const config = { service: "example", clientId: "id", clientSecret: secrets[1]!, extra: {}, secretExtra: {} };
    await database.oauthClientConfigStore.set(config);
    const claim = { owner, keyHash: "key", requestHash: "request", claimId: "claim" };
    await database.idempotencyStore.claim({ ...claim, now: "2026-01-01", expiresAt: "2026-01-02" });
    await database.idempotencyStore.complete({
      ...claim,
      expiresAt: "2026-01-02",
      response: { status: 200, body: { success: true, message: "OK", data: secrets[2], meta: {} } },
    });
    const pending = {
      owner,
      service: "example",
      connectionName: "work",
      retirementGeneration: await database.connectionStore.getRetirementGeneration(owner, "example", "work"),
      createdAt: new Date().toISOString(),
      clientConfig: { ...config, clientSecret: secrets[3]! },
    };
    await database.oauthStateStore.set({ ...pending, state: "state" });
    await database.connectionRequestStore.create({
      ...pending,
      connectionRequestId: "request",
      state: "request-state",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const raw = await dump(url);

    for (const secret of secrets) expect(raw).not.toContain(secret);
    // Every document that holds a secret is there to be checked.
    expect(raw.match(/enc:owner:v1:/g)).toHaveLength(4);
    // The client settings and the owner's wrapped key are under the service key.
    expect(raw.match(/enc:v2:/g)).toHaveLength(2);
  });

  it("keeps the old key on every secret when rotation fails midway", async () => {
    await database.connectionStore.set(owner, "example", "work", {
      authType: "api_key",
      apiKey: "key",
      values: { apiKey: "key" },
      profile: { accountId: "account", displayName: "Account", grantedScopes: [] },
      metadata: {},
    });
    const state = {
      owner,
      service: "example",
      connectionName: "other",
      retirementGeneration: await database.connectionStore.getRetirementGeneration(owner, "example", "other"),
      createdAt: new Date().toISOString(),
      state: "state",
    };
    await database.oauthStateStore.set(state);
    await database.oauthClientConfigStore.set({
      service: "example",
      clientId: "id",
      clientSecret: "secret",
      extra: {},
      secretExtra: {},
    });
    const before = await dump(url);
    // Owner keys are rewrapped before client settings, so this fails the rotation after it has changed one secret.
    await rejectWrites(url, "oauth_client_configs", { service: "never" });

    await expect(database.rotateSecretCodec(new AesGcmSecretCodec("next-key"))).rejects.toThrow("validation");

    await expect(dump(url)).resolves.toBe(before);
    await expect(database.connectionStore.get(owner, "example", "work")).resolves.toMatchObject({
      credential: { apiKey: "key" },
    });
  });

  it("publishes no credential when the request cannot be marked connected", async () => {
    const request = {
      connectionRequestId: "request",
      state: "state",
      owner,
      service: "example",
      connectionName: "new",
      retirementGeneration: await database.connectionStore.getRetirementGeneration(owner, "example", "new"),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await database.connectionRequestStore.create(request);
    await database.connectionRequestStore.claim("state");
    await rejectWrites(url, "connection_requests", { status: { $ne: "connected" } });

    await expect(
      database.connectionRequestStore.complete(request, {
        authType: "api_key",
        apiKey: "key",
        values: { apiKey: "key" },
        profile: { accountId: "account", displayName: "Account", grantedScopes: [] },
        metadata: {},
      }),
    ).rejects.toThrow("validation");

    await expect(database.connectionStore.list(owner)).resolves.toEqual([]);
    await expect(database.connectionRequestStore.get("request", owner)).resolves.toMatchObject({
      status: "initiated",
      appId: null,
    });
  });

  it("does not let a run id another owner holds overwrite that owner's run", async () => {
    const run = {
      owner,
      id: "shared-run",
      service: "example",
      actionId: "example.read",
      caller: "http" as const,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      durationMs: 1000,
      input: {},
      ok: true,
    };
    await database.runLogStore.add(run);
    await expect(database.runLogStore.add({ ...run, owner: other, actionId: "example.write" })).rejects.toThrow(
      "duplicate key",
    );
    await expect(database.runLogStore.get(owner, run.id)).resolves.toMatchObject({ actionId: "example.read" });
    await expect(database.runLogStore.get(other, run.id)).resolves.toBeUndefined();
  });

  it("does not let a sign-in state another owner holds replace that owner's", async () => {
    const state = {
      owner,
      state: "shared-state",
      service: "example",
      connectionName: "work",
      retirementGeneration: await database.connectionStore.getRetirementGeneration(owner, "example", "work"),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    const retirementGeneration = await database.connectionStore.getRetirementGeneration(other, "example", "work");
    await database.oauthStateStore.set(state);
    await expect(database.oauthStateStore.set({ ...state, owner: other, retirementGeneration })).rejects.toThrow(
      "duplicate key",
    );
    await expect(database.oauthStateStore.take(state.state)).resolves.toMatchObject({ owner });
  });

  it("refuses every store of a disabled group by name", async () => {
    for (const call of [
      database.triggerStore.list(),
      database.marketplaceStore.listProviderPreferences(),
      database.saasProjectStore.inspectInstance(),
      database.connectionRequestStore.expireSaas(),
    ]) {
      await expect(call).rejects.toThrow(MongoUnsupportedStorageError);
    }
  });

  it("refuses an operator where a value belongs", async () => {
    const operator = { $ne: null } as unknown as string;
    await expect(database.connectionStore.get(owner, "example", operator)).rejects.toThrow("must be a string");
    await expect(database.oauthStateStore.take(operator)).rejects.toThrow("must be a string");
    await expect(database.runtimeTokenStore.findByHash(operator)).rejects.toThrow("must be a string");
  });
});

/** `RawRecords` for MongoDB, where the column that identifies a row is often its `_id`. */
function mongoRawRecords(url: string): RawRecords {
  const idColumns: Record<string, string> = {
    owner_keys: "owner",
    oauth_client_configs: "service",
    oauth_states: "state",
    connection_requests: "id",
  };
  const use = async <T>(table: string, work: (rows: Collection<Document>) => Promise<T>): Promise<T> => {
    const client = new MongoClient(url);
    try {
      return await work(client.db().collection(table));
    } finally {
      await client.close();
    }
  };
  const filter = (table: string, where: Record<string, string>): Document =>
    Object.fromEntries(
      Object.entries(where).map(([column, value]) => [idColumns[table] === column ? "_id" : column, value]),
    );
  return {
    read: (table, column, where) =>
      use(table, async (rows) => {
        const row = await rows.findOne(filter(table, where));
        return (row?.[column] ?? undefined) as string | undefined;
      }),
    write: (table, column, where, value) =>
      use(table, async (rows) => {
        await rows.updateOne(filter(table, where), { $set: { [column]: value } });
      }),
    remove: (table, where) =>
      use(table, async (rows) => {
        await rows.deleteMany(filter(table, where));
      }),
  };
}

describe("MongoDB connection URL", () => {
  it("refuses a URL that names no database", async () => {
    await expect(MongoRuntimeDatabase.open(inject("mongoUrl"))).rejects.toThrow("must name the database");
  });

  it("does not repeat the password of a URL the driver cannot parse", async () => {
    const failure = await MongoRuntimeDatabase.open("mongodb://user:pa%ssword-value@host:not-a-port/db").catch(
      (error: unknown) => error as Error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain("ssword-value");
    expect((failure as Error).cause).toBeUndefined();
  });

  it("keeps majority concern and primary reads whatever the URL asks for", async () => {
    const url = new URL(testMongoUrl());
    url.searchParams.set("w", "1");
    url.searchParams.set("journal", "false");
    url.searchParams.set("readPreference", "secondaryPreferred");
    url.searchParams.set("readConcernLevel", "local");
    const mongo = await MongoSession.connect(url.toString());
    try {
      for (const collection of Object.values(mongo.collections) as Collection[]) {
        expect(collection.writeConcern?.w).toBe("majority");
        expect(collection.writeConcern?.journal).toBe(true);
        expect(collection.readConcern?.level).toBe("majority");
        expect(collection.readPreference?.mode).toBe("primary");
      }
    } finally {
      await mongo.close();
    }
  });

  it("refuses a server that is not a replica set", { timeout: 60_000 }, async () => {
    const standalone = await MongoMemoryServer.create({ binary: { version: "8.0.9" } });
    try {
      await expect(MongoRuntimeDatabase.open(`${standalone.getUri()}crew_connect`)).rejects.toThrow(
        "requires a replica set",
      );
    } finally {
      await standalone.stop();
    }
  });
});

async function dump(url: string): Promise<string> {
  const client = new MongoClient(url);
  try {
    const database = client.db();
    const names = (await database.listCollections().toArray()).map((item) => item.name).sort();
    const documents = [];
    for (const name of names) documents.push([name, await database.collection(name).find().sort({ _id: 1 }).toArray()]);
    return JSON.stringify(documents);
  } finally {
    await client.close();
  }
}

/** Make MongoDB refuse any write to `collection` that leaves a document not matching `validator`. */
async function rejectWrites(url: string, collection: string, validator: Record<string, unknown>): Promise<void> {
  const client = new MongoClient(url);
  try {
    await client.db().command({ collMod: collection, validator, validationLevel: "strict" });
  } finally {
    await client.close();
  }
}

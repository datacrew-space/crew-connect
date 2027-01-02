// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../core/types.ts";
import type { OwnerId } from "../../owner.ts";
import type { RuntimeActionHttpResult } from "../api/runtime-api.ts";
import type { ISecretCodec } from "../secrets/secret-codec-core.ts";
import type { RuntimeDatabase } from "./runtime-database.ts";

import { afterEach, describe, expect, it } from "vitest";
import { parseOwnerId } from "../../owner.ts";
import { AesGcmSecretCodec, PlainTextSecretCodec } from "../secrets/secret-codec.ts";
import { secretContext, secretRecords } from "../secrets/secret-records.ts";
import { RuntimeTokenService } from "./runtime-token-service.ts";

/** Direct access to stored rows, as someone holding the database has it. */
export interface RawRecords {
  /** The string in `column` of the one row matching `where`, or undefined. */
  read(table: string, column: string, where: Record<string, string>): Promise<string | undefined>;
  write(table: string, column: string, where: Record<string, string>, value: string): Promise<void>;
  remove(table: string, where: Record<string, string>): Promise<void>;
}

interface KeyedDatabase extends RuntimeDatabase {
  rotateSecretCodec(nextSecretCodec: ISecretCodec): Promise<void>;
  rotateOwnerKey(owner: OwnerId): Promise<boolean>;
  deleteOwner(owner: OwnerId): Promise<void>;
  close?(): unknown;
}

type OpenDatabase = (options: { secretCodec: ISecretCodec }) => Promise<KeyedDatabase>;

const first = parseOwnerId("owner-first")!;
const second = parseOwnerId("owner-second")!;
const masterKey = "master-key-for-owner-tests";
const nextMasterKey = "next-master-key-for-owner-tests";

function apiKey(key: string): ResolvedCredential {
  const profile = { accountId: "account", displayName: "Account", grantedScopes: [] };
  return {
    authType: "api_key",
    apiKey: key,
    values: { apiKey: key },
    profile,
    metadata: { providerAccountVerified: true },
  };
}

function connectionOf(owner: OwnerId, name = "work"): Record<string, string> {
  return { owner, service: "example", connection_name: name };
}

/**
 * The keys of each owner, and what every persistent backend does with them. `disabledGroups` is set for a backend
 * that stores no triggers or SaaS requests.
 */
export function ownerKeyTests(open: OpenDatabase, raw: RawRecords, options: { disabledGroups?: boolean } = {}): void {
  const opened: KeyedDatabase[] = [];
  const connect = async (key = masterKey): Promise<KeyedDatabase> => {
    const database = await open({ secretCodec: new AesGcmSecretCodec(key) });
    opened.push(database);
    return database;
  };
  const save = (database: RuntimeDatabase, owner: OwnerId, secret: string, name = "work") =>
    database.connectionStore.set(owner, "example", name, apiKey(secret));
  const read = (database: RuntimeDatabase, owner: OwnerId, name = "work") =>
    database.connectionStore.get(owner, "example", name);
  const storedValue = async (owner: OwnerId, name = "work") =>
    (await raw.read("connections", "value", connectionOf(owner, name)))!;
  const wrappedKey = (owner: OwnerId) => raw.read("owner_keys", "wrapped_key", { owner });
  const dataKey = async (owner: OwnerId, key = masterKey) =>
    new AesGcmSecretCodec(key).decode((await wrappedKey(owner))!, secretContext(secretRecords.ownerKey(owner)));

  /** Writes one value of each kind an owner's key seals, and says where each landed. */
  async function storeEverything(database: KeyedDatabase, owner: OwnerId) {
    const secret = (kind: string) => `${kind}-secret-of-${owner}`;
    const clientConfig = { service: "example", clientId: "id", clientSecret: "", extra: {}, secretExtra: {} };
    const connection = await save(database, owner, secret("connection"));
    const generation = (name: string) => database.connectionStore.getRetirementGeneration(owner, "example", name);
    const pending = async (name: string) => ({
      owner,
      service: "example",
      connectionName: name,
      retirementGeneration: await generation(name),
      createdAt: new Date().toISOString(),
    });
    const expiresAt = new Date(Date.now() + 600_000).toISOString();

    const state = `state-${owner}`;
    await database.oauthStateStore.set({
      ...(await pending("state")),
      state,
      clientConfig: { ...clientConfig, clientSecret: secret("state") },
    });
    const request = {
      ...(await pending("request")),
      connectionRequestId: `request-${owner}`,
      state: `request-state-${owner}`,
      expiresAt,
      clientConfig: { ...clientConfig, clientSecret: secret("request") },
    };
    await database.connectionRequestStore.create(request);

    const claim = {
      owner,
      keyHash: `key-${owner}`,
      requestHash: "request",
      claimId: "claim",
      now: "2026-06-30T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    const response: RuntimeActionHttpResult = {
      status: 200,
      body: { success: true, message: "OK", data: secret("response"), meta: {} },
    };
    await database.idempotencyStore.claim(claim);
    await database.idempotencyStore.complete({ ...claim, response });

    const stored: [string, string, Record<string, string>][] = [
      ["connections", "value", connectionOf(owner)],
      ["oauth_states", "value", { state }],
      ["connection_requests", "value", { id: request.connectionRequestId }],
      ["idempotency_records", "response_value", { key_hash: claim.keyHash }],
    ];
    const checks: ((server: RuntimeDatabase) => Promise<void>)[] = [];

    if (!options.disabledGroups) {
      const { record: token } = await new RuntimeTokenService(database.runtimeTokenStore).createToken(owner, "token", {
        allowedActions: [],
        blockedActions: ["*"],
        allowedProxies: [],
      });
      const trigger = {
        ownerId: owner,
        id: `subscription-${owner}`,
        mode: "webhook" as const,
        tokenId: token.id,
        connectionId: connection.id,
        connectionRevision: connection.revision,
        providerAccountId: "account",
        service: "example",
        triggerId: "example.on_event",
        requestKey: `binding-${owner}`,
        config: {},
        endpointUrl: "https://callback.example/hook",
        callbackNonce: "nonce",
        callbackSecret: secret("trigger"),
        checkpoint: null,
        subscription: {},
        reconcileAt: Date.now() + 3_600_000,
        status: "active" as const,
      };
      await database.triggerStore.insertFlowTrigger(trigger);
      stored.push(["trigger_subscriptions", "value", { id: trigger.id }]);
      checks.push(async (server) => {
        await expect(server.triggerStore.getFlowTrigger(trigger.id)).resolves.toMatchObject({
          callbackSecret: secret("trigger"),
        });
      });

      const project = { id: "managed", projectId: "project", baseUrl: "https://example.com", apiKey: "project-key" };
      await database.saasProjectStore.saveProject(project);
      const saas = {
        ...(await pending("saas")),
        // A sign-in replaces the pending one of the same service, so this one gets a service of its own.
        service: "example_saas",
        connectionRequestId: `saas-${owner}`,
        connectionId: `saas-connection-${owner}`,
        managedProjectId: project.id,
        providerConfigId: "config",
        externalUserId: "user",
        expiresAt,
        returnUri: `oomol://return/${secret("return")}`,
      };
      const lease = await database.connectionRequestStore.createSaas(saas);
      await database.connectionRequestStore.saveSaasRequest(lease, `remote-${owner}`);
      await database.connectionRequestStore.saveSaasCandidate(lease, {
        connectedAccountId: "remote-account",
        profile: { accountId: "remote", displayName: secret("candidate"), grantedScopes: [] },
        status: "active",
        comment: null,
      });
      const id = saas.connectionRequestId;
      stored.push(
        ["connection_requests", "value", { id }],
        ["connection_requests", "candidate_value", { id }],
        ["connection_requests", "return_uri", { id }],
      );
      // Finishing the sign-in opens its request and candidate, and seals them again as a connection.
      checks.push(async (server) => {
        await expect(server.connectionRequestStore.completeSaas(lease)).resolves.toBe("connected");
        await expect(server.connectionStore.get(owner, saas.service, saas.connectionName)).resolves.toMatchObject({
          profile: { displayName: secret("candidate") },
        });
        await expect(server.connectionRequestStore.getSaasReturnUri(id, owner)).resolves.toBe(saas.returnUri);
      });
    }

    return {
      stored,
      values: () => Promise.all(stored.map(([table, column, where]) => raw.read(table, column, where))),
      /** Opens everything through the stores. Taking the state and claiming the request happen here, once. */
      async opensAll(server: RuntimeDatabase = database) {
        for (const check of checks) await check(server);
        await expect(read(server, owner)).resolves.toMatchObject({ credential: { apiKey: secret("connection") } });
        await expect(server.idempotencyStore.claim(claim)).resolves.toEqual({ kind: "completed", response });
        await expect(server.oauthStateStore.take(state)).resolves.toMatchObject({
          clientConfig: { clientSecret: secret("state") },
        });
        await expect(server.connectionRequestStore.claim(request.state)).resolves.toEqual(request);
      },
    };
  }

  describe("one key for each owner", { timeout: 30_000 }, () => {
    afterEach(async () => {
      for (const database of opened.splice(0)) await database.close?.();
    });

    it("encrypts two people's credentials with different keys", async () => {
      const database = await connect();
      await save(database, first, "first-secret");
      await save(database, second, "second-secret");

      expect(await dataKey(first)).not.toBe(await dataKey(second));
      for (const owner of [first, second]) {
        expect(await storedValue(owner)).toMatch(/^enc:owner:v1:/);
        expect(await storedValue(owner)).not.toContain("secret");
        expect(await wrappedKey(owner)).not.toContain(await dataKey(owner));
      }
    });

    it("refuses one person's stored value copied into another person's record", async () => {
      const database = await connect();
      await save(database, first, "first-secret");
      await save(database, second, "second-secret");

      await raw.write("connections", "value", connectionOf(second), await storedValue(first));

      await expect(read(database, second)).rejects.toThrow("cannot be opened");
    });

    it("refuses a value moved to another record of the same owner", async () => {
      const database = await connect();
      await save(database, first, "work-secret");
      await save(database, first, "home-secret", "home");

      await raw.write("connections", "value", connectionOf(first, "home"), await storedValue(first));

      await expect(read(database, first, "home")).rejects.toThrow("cannot be opened");
    });

    it("refuses one owner's wrapped key put in another owner's place", async () => {
      const database = await connect();
      await save(database, first, "first-secret");
      await save(database, second, "second-secret");

      await raw.write("owner_keys", "wrapped_key", { owner: second }, (await wrappedKey(first))!);

      await expect(read(database, second)).rejects.toThrow("cannot be opened");
    });

    it("opens nothing of an owner whose key is gone", async () => {
      const database = await connect();
      await storeEverything(database, first);
      await save(database, second, "second-secret");

      await raw.remove("owner_keys", { owner: first });

      await expect(read(database, first)).rejects.toThrow("no key");
      await expect(database.oauthStateStore.take(`state-${first}`)).rejects.toThrow("no key");
      await expect(database.connectionRequestStore.claim(`request-state-${first}`)).rejects.toThrow("no key");
      await expect(read(database, second)).resolves.toBeDefined();
      // Reading never makes a new key.
      await expect(wrappedKey(first)).resolves.toBeUndefined();
    });

    it("keeps nothing that opens after an owner is deleted", async () => {
      const database = await connect();
      const everything = await storeEverything(database, first);
      await save(database, second, "second-secret");
      const copied = await storedValue(first);

      await database.deleteOwner(first);

      await expect(wrappedKey(first)).resolves.toBeUndefined();
      expect((await everything.values()).filter((value) => value !== undefined)).toEqual([]);
      await expect(read(database, first)).resolves.toBeUndefined();
      await expect(read(database, second)).resolves.toMatchObject({ credential: { apiKey: "second-secret" } });

      // The same value restored from a copy, after the owner has a new key, stays closed.
      await save(database, first, "new-secret");
      await raw.write("connections", "value", connectionOf(first), copied);
      await expect(read(database, first)).rejects.toThrow("cannot be opened");
    });

    it("gives one key to two first uses at once", async () => {
      const servers = [await connect(), await connect()];
      for (let attempt = 0; attempt < 5; attempt++) {
        const owner = parseOwnerId(`owner-race-${attempt}`)!;
        const names = ["one", "two", "three", "four"];

        await Promise.all(names.map((name, index) => save(servers[index % 2]!, owner, `${name}-secret`, name)));

        for (const name of names) {
          await expect(read(servers[0]!, owner, name)).resolves.toMatchObject({
            credential: { apiKey: `${name}-secret` },
          });
        }
      }
    });

    it("rewraps owners' keys and leaves their data when the master key changes", async () => {
      const database = await connect();
      const everything = [await storeEverything(database, first), await storeEverything(database, second)];
      const config = { service: "example", clientId: "id", clientSecret: "secret", extra: {}, secretExtra: {} };
      await database.oauthClientConfigStore.set(config);
      const data = await Promise.all(everything.map((owned) => owned.values()));
      for (const value of data.flat()) expect(value).toMatch(/^enc:owner:v1:/);
      const keys = [await dataKey(first), await dataKey(second)];
      const wrapped = await wrappedKey(first);
      const clientValue = await raw.read("oauth_client_configs", "value", { service: "example" });
      expect(clientValue).toMatch(/^enc:v2:/);

      await database.rotateSecretCodec(new AesGcmSecretCodec(nextMasterKey));

      await expect(Promise.all(everything.map((owned) => owned.values()))).resolves.toEqual(data);
      expect(await wrappedKey(first)).not.toBe(wrapped);
      expect([await dataKey(first, nextMasterKey), await dataKey(second, nextMasterKey)]).toEqual(keys);
      await expect(raw.read("oauth_client_configs", "value", { service: "example" })).resolves.not.toBe(clientValue);
      await expect(read(await connect(), first)).rejects.toThrow("cannot be opened");

      const fresh = await connect(nextMasterKey);
      await expect(fresh.oauthClientConfigStore.get("example")).resolves.toEqual(config);
      // Every connection, sign-in, saved answer and trigger of both people still opens.
      for (const owned of everything) await owned.opensAll(fresh);
    });

    it("replaces one owner's key on its own", async () => {
      const database = await connect();
      const everything = await storeEverything(database, first);
      await save(database, second, "second-secret");
      const before = await everything.values();
      const oldKey = await dataKey(first);
      const other = [await storedValue(second), await wrappedKey(second)];

      await expect(database.rotateOwnerKey(first)).resolves.toBe(true);

      expect(await dataKey(first)).not.toBe(oldKey);
      const after = await everything.values();
      after.forEach((value, index) => expect(value).not.toBe(before[index]));
      expect([await storedValue(second), await wrappedKey(second)]).toEqual(other);
      await everything.opensAll();
      await raw.write("connections", "value", connectionOf(first), before[0]!);
      await expect(read(database, first)).rejects.toThrow("cannot be opened");
      await expect(database.rotateOwnerKey(parseOwnerId("owner-nobody")!)).resolves.toBe(false);
    });

    it("encrypts what was stored without a key, and back", async () => {
      const plain = await open({ secretCodec: new PlainTextSecretCodec() });
      opened.push(plain);
      await save(plain, first, "first-secret");
      await expect(wrappedKey(first)).resolves.toBeUndefined();

      await plain.rotateSecretCodec(new AesGcmSecretCodec(masterKey));

      expect(await storedValue(first)).toMatch(/^enc:owner:v1:/);
      const encrypted = await connect();
      await expect(read(encrypted, first)).resolves.toMatchObject({ credential: { apiKey: "first-secret" } });

      await encrypted.rotateSecretCodec(new PlainTextSecretCodec());

      await expect(wrappedKey(first)).resolves.toBeUndefined();
      await expect(read(plain, first)).resolves.toMatchObject({ credential: { apiKey: "first-secret" } });
    });

    it.each(["enc:v1:aXY.dGFn.Ym9keQ", '{"authType":"no_auth"}'])(
      "refuses the earlier format %s with a message that says what to do",
      async (stored) => {
        const database = await connect();
        await save(database, first, "first-secret");

        await raw.write("connections", "value", connectionOf(first), stored);

        await expect(read(database, first)).rejects.toThrow(/not in the current encrypted format.*runtime:data/su);
      },
    );

    it("names no key in what it throws", async () => {
      const database = await connect();
      await save(database, first, "first-secret");
      await save(database, second, "second-secret");
      const keys = [masterKey, nextMasterKey, await dataKey(first), await dataKey(second)];
      const wrapped = [await wrappedKey(first), await wrappedKey(second)];
      const thrown: unknown[] = [];
      const collect = (error: unknown) => void thrown.push(error);

      await read(await connect(nextMasterKey), first).catch(collect);
      await raw.write("connections", "value", connectionOf(second), await storedValue(first));
      await read(database, second).catch(collect);
      await raw.remove("owner_keys", { owner: first });
      await read(database, first).catch(collect);

      expect(thrown).toHaveLength(3);
      for (const error of thrown) {
        const { message, stack, cause } = error as Error;
        const text = [message, stack, String(cause)].join("\n");
        for (const secret of [...keys, ...wrapped, "first-secret"]) expect(text).not.toContain(secret);
      }
    });
  });
}

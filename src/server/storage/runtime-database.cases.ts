// Added for crew-connect. See NOTICE.md.
import type { StoredLocalConnection, IConnectionStore } from "../../connection-store.ts";
import type { ResolvedCredential } from "../../core/types.ts";
import type { RuntimeActionHttpResult } from "../api/runtime-api.ts";
import type { ISecretCodec } from "../secrets/secret-codec-core.ts";
import type { PendingConnectionRequest } from "./connection-request-store.ts";
import type { NodeRuntimeDatabase } from "./node-runtime-database.ts";
import type { RunLog } from "./runtime-store.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../connection-error.ts";
import { createGuardedFetch } from "../../core/guarded-fetch.ts";
import { TokenRenewal, withTokenRenewal } from "../../core/token-renewal.ts";
import { CredentialResolver } from "../../credential-resolver.ts";
import { migratedOwnerId as owner } from "../../owner.ts";
import { AesGcmSecretCodec } from "../secrets/secret-codec.ts";
import { RuntimeTokenService } from "./runtime-token-service.ts";

/** Opens another handle on the same stored data. The caller gives every test empty data. */
export type OpenRuntimeDatabase = (options: {
  secretCodec?: ISecretCodec;
  runLimit?: number;
}) => Promise<NodeRuntimeDatabase>;

type OAuthCredential = Extract<ResolvedCredential, { authType: "oauth2" }>;

const profile = { accountId: "account", displayName: "Account", grantedScopes: [] };

function apiKey(key: string): Extract<ResolvedCredential, { authType: "api_key" }> {
  return { authType: "api_key", apiKey: key, values: { apiKey: key }, profile, metadata: {} };
}

function expiredOAuth(): OAuthCredential {
  return {
    authType: "oauth2",
    accessToken: "access-0",
    refreshToken: "refresh-0",
    tokenType: "Bearer",
    expiresAt: "2026-01-01T00:00:00.000Z",
    profile,
    metadata: {},
  };
}

function unexpiredOAuth(accessToken: string, authorizationId = "first"): OAuthCredential {
  return {
    ...expiredOAuth(),
    accessToken,
    expiresAt: "2099-01-01T00:00:00.000Z",
    metadata: { oauthAuthorizationId: authorizationId },
  };
}

function run(id: string, second: number, extra: Partial<RunLog> = {}): RunLog {
  const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
  return {
    owner,
    id,
    service: "example",
    actionId: "example.echo",
    caller: "http",
    startedAt,
    completedAt: startedAt,
    durationMs: 0,
    ok: true,
    ...extra,
  };
}

const response: RuntimeActionHttpResult = {
  status: 200,
  body: { success: true, message: "OK", data: { secret: "replayed-response-secret" }, meta: {} },
};

const claim = {
  owner,
  keyHash: "key-hash",
  requestHash: "request-hash",
  claimId: "claim-1",
  now: "2026-06-30T00:00:00.000Z",
  expiresAt: "2026-07-01T00:00:00.000Z",
};

async function pendingRequest(
  database: NodeRuntimeDatabase,
  connectionName: string,
): Promise<PendingConnectionRequest> {
  return {
    connectionRequestId: crypto.randomUUID(),
    state: crypto.randomUUID(),
    owner,
    service: "example",
    connectionName,
    retirementGeneration: await database.connectionStore.getRetirementGeneration(owner, "example", connectionName),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

/** How often a pair of conflicting operations is raced, so both orders have a chance to happen. */
const races = 8;

/**
 * The stored behaviour every persistent backend of `RuntimeDatabase` must share, including what happens when two
 * conflicting operations run at once.
 */
/** Google keeps the refresh token, so two servers that refresh at once differ only by access token. */
export async function expectLosingRefreshKeepsTheWinner(
  first: IConnectionStore,
  second: IConnectionStore,
  google = true,
): Promise<void> {
  const stored = await first.set(owner, "example", "work", unexpiredOAuth("access-0"));
  let issued = 0;
  let started: () => void = () => {};
  const bothStarted = new Promise<void>((resolve) => (started = resolve));
  const renew = (store: IConnectionStore): Promise<OAuthCredential | undefined> =>
    new CredentialResolver({
      store,
      isGoogleOAuth: () => google,
      oauthCredentials: {
        refresh: async (_service, current) => {
          const accessToken = `access-${++issued}`;
          if (issued === 2) started();
          await bothStarted;
          return { ...current, accessToken };
        },
      },
    }).renewRejected(stored, stored.credential as OAuthCredential);

  const renewed = await Promise.all([renew(first), renew(second)]);

  const saved = (await first.get(owner, "example", "work")) as StoredLocalConnection;
  const { accessToken } = saved.credential as OAuthCredential;
  // Other providers keep their behaviour: each server answers with the token it was given.
  const expected = google ? [accessToken, accessToken] : ["access-1", "access-2"];
  expect(renewed.map((credential) => credential?.accessToken).sort()).toEqual(expected);
  expect(issued).toBe(2);
}

/** The owner reconnects while a refused token is being refreshed: whatever the refresh answers, theirs stands. */
export async function expectReconnectDuringRefreshToStand(store: IConnectionStore): Promise<void> {
  const reconnected = unexpiredOAuth("reconnected", "second");
  for (const answer of ["a new token", "grant gone"]) {
    const stored = await store.set(owner, "example", "work", unexpiredOAuth("access-0", "first"));
    const resolver = new CredentialResolver({
      store,
      isGoogleOAuth: () => true,
      oauthCredentials: {
        refresh: async (_service, current) => {
          await store.set(owner, "example", "work", reconnected);
          if (answer === "grant gone") throw new ConnectionError("oauth_reauth_required", "Gone.");
          return { ...current, accessToken: "access-1" };
        },
      },
    });

    const renewal = resolver.renewRejected(stored, stored.credential as OAuthCredential);

    if (answer === "grant gone") await expect(renewal).resolves.toBeUndefined();
    else await expect(renewal).rejects.toMatchObject({ code: "connection_not_found" });
    expect(await store.get(owner, "example", "work")).toMatchObject({ credential: reconnected });
  }
}

export function runtimeDatabaseTests(open: OpenRuntimeDatabase): void {
  const handles: NodeRuntimeDatabase[] = [];
  const connect = async (options: Parameters<OpenRuntimeDatabase>[0] = {}): Promise<NodeRuntimeDatabase> => {
    const database = await open(options);
    handles.push(database);
    return database;
  };
  afterEach(async () => {
    for (const database of handles.splice(0)) await database.close();
  });

  describe("runtime storage behaviour", { timeout: 30_000 }, () => {
    it("keeps a connection's id, moves its revision and refuses a stale write", async () => {
      const { connectionStore: store } = await connect();
      const created = await store.set(owner, "example", "work", apiKey("first"));
      const updated = await store.set(owner, "example", "work", apiKey("second"));
      expect(updated.id).toBe(created.id);
      expect(updated.revision).not.toBe(created.revision);

      await expect(store.updateCredential({ ...created, credential: apiKey("stale") })).resolves.toBe(false);
      await expect(store.updateCredential({ ...updated, credential: apiKey("third") })).resolves.toBe(true);
      await expect(store.updateCredential({ ...updated, credential: apiKey("again") })).resolves.toBe(false);
      await expect(store.get(owner, "example", "work")).resolves.toMatchObject({ credential: { apiKey: "third" } });

      await store.delete(owner, "example", "work");
      const recreated = await store.set(owner, "example", "work", apiKey("fourth"));
      expect(recreated.id).not.toBe(updated.id);
      await expect(store.updateCredential({ ...updated, credential: apiKey("stale") })).resolves.toBe(false);
      await expect(store.list(owner)).resolves.toMatchObject([{ id: recreated.id }]);
    });

    it("treats a name that looks like a pattern or an operator as text", async () => {
      const { connectionStore: store } = await connect();
      await store.set(owner, "example", "work", apiKey("key"));

      for (const name of [".*", "$ne", '{"$ne":null}']) {
        await expect(store.get(owner, "example", name)).resolves.toBeUndefined();
      }
    });

    it("gives one of two writes from the same revision the connection", async () => {
      const { connectionStore: store } = await connect();
      const stored = await store.set(owner, "example", "work", apiKey("start"));

      const won = await Promise.all(
        ["left", "right"].map((key) => store.updateCredential({ ...stored, credential: apiKey(key) })),
      );

      expect(won.filter(Boolean)).toHaveLength(1);
      await expect(store.get(owner, "example", "work")).resolves.toMatchObject({
        credential: { apiKey: won[0] ? "left" : "right" },
      });
    });

    it("keeps one connection and one fence when the same new name is written twice at once", async () => {
      const { connectionStore: store } = await connect();

      const generations = await Promise.all([
        store.getRetirementGeneration(owner, "example", "new"),
        store.getRetirementGeneration(owner, "example", "new"),
      ]);
      const written = await Promise.all(
        ["left", "right"].map((key) => store.set(owner, "example", "new", apiKey(key))),
      );

      expect(generations[0]).toBe(generations[1]);
      expect(written[0]!.id).toBe(written[1]!.id);
      await expect(store.list(owner)).resolves.toHaveLength(1);
    });

    // Two resolvers stand for two servers: each single-flights only its own refreshes. The provider accepts a
    // rotating refresh token once, so only one of the two can be answered.
    it.each(["the winner saves first", "the refusal is saved first"])(
      "keeps a working credential after two servers refresh at once and %s",
      async (order) => {
        const first = await connect();
        const second = await connect();
        const stored = await first.connectionStore.set(owner, "example", "work", expiredOAuth());
        const spent = new Set<string>();
        let refused: () => void = () => {};
        const refusal = new Promise<void>((resolve) => (refused = resolve));
        const resolver = (database: NodeRuntimeDatabase): CredentialResolver =>
          new CredentialResolver({
            store: database.connectionStore,
            oauthCredentials: {
              refresh: async (_service, current) => {
                if (spent.has(current.refreshToken!)) {
                  throw new ConnectionError("oauth_reauth_required", "The refresh token was already used.");
                }
                spent.add(current.refreshToken!);
                if (order === "the refusal is saved first") await refusal;
                return {
                  ...current,
                  accessToken: "access-1",
                  refreshToken: "refresh-1",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                };
              },
            },
          });

        const results = await Promise.allSettled(
          [first, second].map((database) =>
            resolver(database)
              .resolve(stored as StoredLocalConnection)
              .catch((error: unknown) => {
                refused();
                throw error;
              }),
          ),
        );

        expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
        const saved = await first.connectionStore.get(owner, "example", "work");
        expect(saved).toMatchObject({ credential: { accessToken: "access-1", refreshToken: "refresh-1" } });
        expect((saved!.credential as OAuthCredential).metadata).not.toHaveProperty("oauthReauthRequired");
      },
    );

    it("keeps the first saved token when two servers refresh a refused Google token at once", async () => {
      await expectLosingRefreshKeepsTheWinner((await connect()).connectionStore, (await connect()).connectionStore);
    });

    it("leaves another provider's simultaneous refreshes as they were", async () => {
      const stores = [(await connect()).connectionStore, (await connect()).connectionStore] as const;

      await expectLosingRefreshKeepsTheWinner(...stores, false);
    });

    it("refreshes once when a second refusal arrives while the token is being replaced", async () => {
      const store = (await connect()).connectionStore;
      const stored = await store.set(owner, "example", "work", {
        ...expiredOAuth(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      let refreshes = 0;
      let reads = 0;
      let finished: () => void = () => {};
      const firstFinished = new Promise<void>((resolve) => (finished = resolve));
      const resolver = new CredentialResolver({
        // A second read is held until the first renewal is over, so it would return what that one replaced.
        store: Object.assign(Object.create(store) as IConnectionStore, {
          get: async (...selector: Parameters<IConnectionStore["get"]>) => {
            const row = await store.get(...selector);
            if (++reads === 2) await firstFinished;
            return row;
          },
        }),
        oauthCredentials: {
          refresh: async (_service, current) => ({ ...current, accessToken: `access-${++refreshes}` }),
        },
      });
      const renew = () => resolver.renewRejected(stored, stored.credential as OAuthCredential);

      const first = renew().finally(finished);
      const second = renew();

      await expect(Promise.all([first, second])).resolves.toMatchObject([
        { accessToken: "access-1" },
        { accessToken: "access-1" },
      ]);
      expect(refreshes).toBe(1);
    });

    it.each(["before the refusal", "while its own refresh is refused"])(
      "takes the token another server saved for a refused one %s",
      async (when) => {
        const store = (await connect()).connectionStore;
        const stored = await store.set(owner, "example", "work", {
          ...expiredOAuth(),
          expiresAt: "2099-01-01T00:00:00.000Z",
        });
        const spent = stored.credential as OAuthCredential;
        const save = () => store.updateCredential({ ...stored, credential: { ...spent, accessToken: "access-1" } });
        if (when === "before the refusal") await save();
        let refreshes = 0;
        const resolver = new CredentialResolver({
          store,
          oauthCredentials: {
            refresh: async () => {
              refreshes += 1;
              await save();
              throw new ConnectionError("oauth_reauth_required", "Gone.");
            },
          },
        });

        await expect(resolver.renewRejected(stored, spent)).resolves.toMatchObject({ accessToken: "access-1" });
        expect(refreshes).toBe(when === "before the refusal" ? 0 : 1);
        const saved = await store.get(owner, "example", "work");
        expect((saved!.credential as OAuthCredential).metadata).not.toHaveProperty("oauthReauthRequired");
      },
    );

    // No Google action streams a request body today, so this drives the guarded fetch directly.
    it("sends a refused streamed body once, and still saves the refreshed token", async () => {
      const store = (await connect()).connectionStore;
      const stored = await store.set(owner, "example", "work", {
        ...expiredOAuth(),
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
      const spent = stored.credential as OAuthCredential;
      const resolver = new CredentialResolver({
        store,
        oauthCredentials: { refresh: async (_service, current) => ({ ...current, accessToken: "access-1" }) },
      });
      const transport = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
      const guarded = createGuardedFetch({ fetch: transport });

      const response = await withTokenRenewal(
        new TokenRenewal(spent, () => resolver.renewRejected(stored, spent)),
        () =>
          guarded("https://www.googleapis.com/upload", {
            method: "POST",
            headers: { authorization: "Bearer access-0" },
            body: new Blob(["content"]).stream(),
            duplex: "half",
          } as RequestInit),
      );

      expect(response.status).toBe(401);
      expect(transport).toHaveBeenCalledTimes(1);
      await expect(store.get(owner, "example", "work")).resolves.toMatchObject({
        credential: { accessToken: "access-1" },
      });
    });

    it("keeps a reconnect that happened while a refused token was being refreshed", async () => {
      await expectReconnectDuringRefreshToStand((await connect()).connectionStore);
    });

    it("never leaves a connection behind a disconnect that raced a write", async () => {
      const database = await connect();
      const store = database.connectionStore;
      for (let attempt = 0; attempt < races; attempt++) {
        const name = `race-${attempt}`;
        const stored = await store.set(owner, "example", name, apiKey("start"));
        const generation = await store.getRetirementGeneration(owner, "example", name);
        const state = crypto.randomUUID();

        await Promise.all([
          store.delete(owner, "example", name),
          store.updateCredential({ ...stored, credential: apiKey("refreshed") }),
          store.setIfCurrentGeneration(owner, "example", name, apiKey("fenced"), generation),
          database.oauthStateStore.set({
            owner,
            service: "example",
            connectionName: name,
            retirementGeneration: generation,
            state,
            createdAt: new Date().toISOString(),
          }),
        ]);

        await expect(store.get(owner, "example", name)).resolves.toBeUndefined();
        await expect(database.oauthStateStore.take(state)).resolves.toBeUndefined();
      }
    });

    it("never publishes a sign-in that raced a disconnect", async () => {
      const database = await connect();
      for (let attempt = 0; attempt < races; attempt++) {
        const request = await pendingRequest(database, `race-${attempt}`);
        await database.connectionRequestStore.create(request);
        await database.connectionRequestStore.claim(request.state);

        await Promise.all([
          database.connectionRequestStore.complete(request, apiKey("signed-in")),
          database.connectionStore.delete(owner, "example", request.connectionName),
        ]);

        await expect(database.connectionStore.get(owner, "example", request.connectionName)).resolves.toBeUndefined();
      }
    });

    it("leaves one sign-in pending when two start at once", async () => {
      const database = await connect();
      for (let attempt = 0; attempt < races; attempt++) {
        const requests = [
          await pendingRequest(database, `left-${attempt}`),
          await pendingRequest(database, `right-${attempt}`),
        ];

        await Promise.all(requests.map((request) => database.connectionRequestStore.create(request)));

        const claimed = await Promise.all(
          requests.map((request) => database.connectionRequestStore.claim(request.state)),
        );
        expect(claimed.filter(Boolean)).toHaveLength(1);
      }
    });

    it("deletes OAuth states created before a cutoff and gives each state to one caller", async () => {
      const database = await connect();
      const retirementGeneration = await database.connectionStore.getRetirementGeneration(owner, "example", "default");
      for (const [state, second] of [
        ["expired", 0],
        ["current", 1],
      ] as const) {
        await database.oauthStateStore.set({
          owner,
          service: "example",
          retirementGeneration,
          state,
          createdAt: run(state, second).startedAt,
        });
      }

      await database.oauthStateStore.deleteCreatedBefore(run("cutoff", 1).startedAt);

      await expect(database.oauthStateStore.take("expired")).resolves.toBeUndefined();
      const taken = await Promise.all([
        database.oauthStateStore.take("current"),
        database.oauthStateStore.take("current"),
      ]);
      expect(taken.filter(Boolean)).toMatchObject([{ state: "current", owner }]);
    });

    it("gives one of two claims of an idempotency key the key, and replays the completed response", async () => {
      const first = await connect();
      const second = await connect();

      const claims = await Promise.all([
        first.idempotencyStore.claim(claim),
        second.idempotencyStore.claim({ ...claim, claimId: "claim-2" }),
      ]);
      expect(claims.map((item) => item.kind).sort()).toEqual(["acquired", "in_progress"]);
      const claimId = claims[0]!.kind === "acquired" ? "claim-1" : "claim-2";
      await expect(
        first.idempotencyStore.claim({ ...claim, requestHash: "other", claimId: "claim-3" }),
      ).resolves.toEqual({ kind: "conflict" });

      const completion = { ...claim, claimId, response };
      await expect(first.idempotencyStore.complete(completion)).resolves.toBe(true);
      await expect(first.idempotencyStore.complete(completion)).resolves.toBe(false);
      await expect(second.idempotencyStore.claim({ ...claim, claimId: "claim-4" })).resolves.toEqual({
        kind: "completed",
        response,
      });
    });

    it("reclaims an expired key without letting the stale claim complete it", async () => {
      const { idempotencyStore: store } = await connect();
      const later = { ...claim, claimId: "claim-2", now: claim.expiresAt, expiresAt: "2026-07-02T00:00:00.000Z" };

      await expect(store.claim(claim)).resolves.toEqual({ kind: "acquired" });
      await expect(store.claim(later)).resolves.toEqual({ kind: "acquired" });
      await expect(store.complete({ ...claim, response })).resolves.toBe(false);
      await expect(store.complete({ ...later, response })).resolves.toBe(true);
    });

    it("keeps recent runs, pages them by cursor and filters them", async () => {
      const { runLogStore: runs } = await connect({ runLimit: 3 });
      const match = run("run-4", 3, { service: "mail", actionId: "mail.send", caller: "mcp", ok: false });
      for (const item of [run("run-1", 0), run("run-2", 1), run("run-3", 1), match]) await runs.add(item);

      const first = await runs.list(owner, { limit: 2 });
      expect(first.items.map((item) => item.id)).toEqual(["run-4", "run-3"]);
      const second = await runs.list(owner, { limit: 2, cursor: first.nextCursor });
      expect(second.items.map((item) => item.id)).toEqual(["run-2"]);
      expect(second.nextCursor).toBeUndefined();
      await expect(
        runs.list(owner, { service: "mail", actionId: "mail.send", caller: "mcp", ok: false }),
      ).resolves.toMatchObject({ items: [{ id: "run-4" }] });
      await expect(runs.get(owner, "run-4")).resolves.toEqual(match);
      await expect(runs.get(owner, "run-1")).resolves.toBeUndefined();
    });

    it("stores token hashes and supports policy changes and revocation", async () => {
      const { runtimeTokenStore } = await connect();
      const tokens = new RuntimeTokenService(runtimeTokenStore);
      const policy = {
        allowedActions: ["example.*"],
        blockedActions: ["example.remove"],
        allowedProxies: ["example"],
        allowedConnections: ["example:work"],
      };
      const created = await tokens.createToken(owner, "Desktop", policy);

      await expect(tokens.verifyToken(created.token)).resolves.toBe(true);
      const [listed] = await tokens.listTokens();
      expect(listed).toMatchObject({ id: created.record.id, name: "Desktop", ...policy });
      expect(listed?.lastUsedAt).toBeTruthy();
      await expect(
        tokens.updateTokenPolicy(created.record.id, { ...policy, allowedActions: [] }),
      ).resolves.toMatchObject({ allowedActions: [] });
      await expect(tokens.revokeToken(created.record.id)).resolves.toBe(true);
      await expect(tokens.revokeToken(created.record.id)).resolves.toBe(false);
      await expect(tokens.verifyToken(created.token)).resolves.toBe(false);
    });

    it("persists the runtime policy and OAuth client configs, and reset removes all runtime data", async () => {
      const database = await connect();
      const record = {
        rules: { allowedActions: ["example.*"], blockedActions: [], allowedProxies: [], blockedProxies: [] },
        updatedAt: claim.now,
      };
      const config = { service: "example", clientId: "id", clientSecret: "secret", extra: {}, secretExtra: {} };
      await expect(database.runtimePolicyStore.get()).resolves.toBeUndefined();
      await database.runtimePolicyStore.set(record);
      await database.oauthClientConfigStore.set(config);
      await database.connectionStore.set(owner, "example", "work", apiKey("key"));
      await database.runLogStore.add(run("run-1", 0));
      await database.idempotencyStore.claim(claim);
      const generation = await database.connectionStore.getRetirementGeneration(owner, "example", "work");

      const reopened = await connect();
      await expect(reopened.runtimePolicyStore.get()).resolves.toEqual(record);
      await expect(reopened.oauthClientConfigStore.get("example")).resolves.toEqual(config);
      await expect(reopened.oauthClientConfigStore.list()).resolves.toEqual([config]);

      await reopened.resetRuntimeData();

      await expect(reopened.runtimePolicyStore.get()).resolves.toBeUndefined();
      await expect(reopened.oauthClientConfigStore.list()).resolves.toEqual([]);
      await expect(reopened.connectionStore.list(owner)).resolves.toEqual([]);
      await expect(reopened.runLogStore.list(owner)).resolves.toEqual({ items: [] });
      await expect(reopened.idempotencyStore.claim(claim)).resolves.toEqual({ kind: "acquired" });
      await expect(reopened.connectionStore.getRetirementGeneration(owner, "example", "work")).resolves.not.toBe(
        generation,
      );
    });

    it("rotates the encryption of every stored secret", async () => {
      const database = await connect({ secretCodec: new AesGcmSecretCodec("old-key") });
      const config = { service: "example", clientId: "id", clientSecret: "secret", extra: {}, secretExtra: {} };
      await database.connectionStore.set(owner, "example", "work", apiKey("key"));
      await database.oauthClientConfigStore.set(config);
      await database.idempotencyStore.claim(claim);
      await database.idempotencyStore.complete({ ...claim, response });
      const request = await pendingRequest(database, "pending");
      await database.connectionRequestStore.create(request);
      await database.oauthStateStore.set({ ...request, state: "state" });

      await database.rotateSecretCodec(new AesGcmSecretCodec("new-key"));

      const stale = await connect({ secretCodec: new AesGcmSecretCodec("old-key") });
      await expect(stale.connectionStore.get(owner, "example", "work")).rejects.toThrow();
      const fresh = await connect({ secretCodec: new AesGcmSecretCodec("new-key") });
      await expect(fresh.connectionStore.get(owner, "example", "work")).resolves.toMatchObject({
        credential: { apiKey: "key" },
      });
      await expect(fresh.oauthClientConfigStore.get("example")).resolves.toEqual(config);
      await expect(fresh.oauthStateStore.take("state")).resolves.toMatchObject({ connectionName: "pending" });
      await expect(fresh.connectionRequestStore.claim(request.state)).resolves.toEqual(request);
      await expect(fresh.idempotencyStore.claim(claim)).resolves.toEqual({ kind: "completed", response });
    });
  });
}

// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../core/types.ts";
import type { OwnerId } from "../../owner.ts";
import type { RuntimeActionHttpResult } from "../api/runtime-api.ts";
import type { RuntimeDatabase } from "./runtime-database.ts";
import type { RunLog } from "./runtime-store.ts";

import { describe, expect, it } from "vitest";
import { CredentialResolver } from "../../credential-resolver.ts";
import { parseOwnerId } from "../../owner.ts";
import { RuntimeTokenService } from "./runtime-token-service.ts";

function owner(value: string): OwnerId {
  return parseOwnerId(value)!;
}

function apiKey(key: string): Extract<ResolvedCredential, { authType: "api_key" }> {
  return {
    authType: "api_key",
    apiKey: key,
    values: { apiKey: key },
    profile: { accountId: key, displayName: key, grantedScopes: [] },
    metadata: {},
  };
}

/**
 * What every backend of `RuntimeDatabase` must keep apart between two owners. It reaches the stores only through
 * their interfaces, so a new backend runs the same cases. `runLimit` is the run-log limit the database was opened
 * with; keep it small.
 */
export function ownerSeparationTests(getDatabase: () => RuntimeDatabase, runLimit: number): void {
  describe("owner separation", () => {
    const first = owner("owner-first");
    const second = owner("owner-second");

    it("keeps same-named connections apart on every lookup and write", async () => {
      const { connectionStore: store } = getDatabase();
      const service = `service-${crypto.randomUUID()}`;
      const mine = await store.set(first, service, "work", apiKey("first-key"));

      await expect(store.get(second, service, "work")).resolves.toBeUndefined();
      await expect(store.list(second)).resolves.not.toContainEqual(expect.objectContaining({ id: mine.id }));

      const theirs = await store.set(second, service, "work", apiKey("second-key"));
      expect(theirs.id).not.toBe(mine.id);
      await expect(store.get(first, service, "work")).resolves.toMatchObject({ id: mine.id, owner: first });
      await expect(store.updateCredential({ ...mine, owner: second, credential: apiKey("forged") })).resolves.toBe(
        false,
      );
      await expect(store.get(first, service, "work")).resolves.toMatchObject({ credential: { apiKey: "first-key" } });

      await store.delete(second, service, "work");
      await expect(store.get(first, service, "work")).resolves.toMatchObject({ id: mine.id });
    });

    it("refreshes same-named OAuth connections of two owners each on its own, even with one refresh token", async () => {
      const { connectionStore: store } = getDatabase();
      const service = `service-${crypto.randomUUID()}`;
      const spent: Extract<ResolvedCredential, { authType: "oauth2" }> = {
        authType: "oauth2",
        accessToken: "expired",
        refreshToken: "shared-refresh-token",
        tokenType: "Bearer",
        expiresAt: "2026-01-01T00:00:00.000Z",
        profile: apiKey("account").profile,
        metadata: {},
      };
      const connect = async (who: OwnerId, name: string) => {
        const stored = await store.set(who, service, "work", { ...spent, metadata: { name } });
        return { ...stored, source: "local" as const };
      };
      const mine = await connect(first, "first");
      const theirs = await connect(second, "second");
      const resolver = new CredentialResolver({
        store,
        oauthCredentials: {
          refresh: async (_service, current) => ({
            ...current,
            accessToken: `fresh-${String(current.metadata.name)}`,
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
        },
      });

      const [a, b] = await Promise.all([resolver.resolve(mine), resolver.resolve(theirs)]);

      expect([a, b]).toMatchObject([{ accessToken: "fresh-first" }, { accessToken: "fresh-second" }]);
      await expect(store.get(first, service, "work")).resolves.toMatchObject({
        credential: { accessToken: "fresh-first" },
      });
      await expect(store.get(second, service, "work")).resolves.toMatchObject({
        credential: { accessToken: "fresh-second" },
      });
    });

    it("retires one owner's alias without retiring the other's", async () => {
      const { connectionStore: store } = getDatabase();
      const service = `service-${crypto.randomUUID()}`;
      const mine = await store.getRetirementGeneration(first, service, "work");
      const theirs = await store.getRetirementGeneration(second, service, "work");

      await store.delete(second, service, "work");

      await expect(store.getRetirementGeneration(first, service, "work")).resolves.toBe(mine);
      await expect(store.getRetirementGeneration(second, service, "work")).resolves.not.toBe(theirs);
      await expect(store.setIfCurrentGeneration(first, service, "work", apiKey("key"), mine)).resolves.toBeDefined();
      await expect(
        store.setIfCurrentGeneration(second, service, "work", apiKey("key"), theirs),
      ).resolves.toBeUndefined();
    });

    it("keeps pending sign-ins with the owner who started them", async () => {
      const database = getDatabase();
      const service = `service-${crypto.randomUUID()}`;
      const start = async (who: OwnerId): Promise<string> => {
        const state = crypto.randomUUID();
        await database.oauthStateStore.set({
          owner: who,
          service,
          connectionName: "work",
          retirementGeneration: await database.connectionStore.getRetirementGeneration(who, service, "work"),
          state,
          createdAt: new Date().toISOString(),
        });
        return state;
      };
      const mine = await start(first);
      const theirs = await start(second);

      await database.connectionStore.delete(second, service, "work");

      await expect(database.oauthStateStore.take(theirs)).resolves.toBeUndefined();
      await expect(database.oauthStateStore.take(mine)).resolves.toMatchObject({ owner: first });
    });

    it("answers for another owner's run as for one that never existed", async () => {
      const { runLogStore: runs } = getDatabase();
      const run = (who: OwnerId, startedAt: string): RunLog => ({
        owner: who,
        id: crypto.randomUUID(),
        service: "example",
        actionId: "example.echo",
        caller: "http",
        startedAt,
        completedAt: startedAt,
        durationMs: 0,
        ok: true,
      });
      const mine = run(first, "2026-01-01T00:00:00.000Z");
      const theirs = run(second, "2026-01-01T00:00:01.000Z");
      await runs.add(mine);
      await runs.add(theirs);

      await expect(runs.get(second, mine.id)).resolves.toBeUndefined();
      const page = await runs.list(first, { limit: 1 });
      expect(page.items.map((item) => item.id)).toEqual([mine.id]);
      expect(page.nextCursor).toBeUndefined();
    });

    it("applies run retention to each owner on its own", async () => {
      const { runLogStore: runs } = getDatabase();
      const run = (who: OwnerId, second: number): RunLog => ({
        owner: who,
        id: crypto.randomUUID(),
        service: "example",
        actionId: "example.echo",
        caller: "http",
        startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
        completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
        durationMs: 0,
        ok: true,
      });
      // The second owner's runs are the oldest of all, so a limit shared between owners would drop them first.
      const theirs = Array.from({ length: runLimit }, (_, index) => run(second, index));
      const mine = Array.from({ length: runLimit + 1 }, (_, index) => run(first, runLimit + index));
      for (const item of [...theirs, ...mine]) await runs.add(item);

      const ids = async (who: OwnerId): Promise<string[]> => (await runs.list(who)).items.map((item) => item.id);
      await expect(ids(second)).resolves.toEqual(theirs.map((item) => item.id).reverse());
      await expect(ids(first)).resolves.toEqual(
        mine
          .slice(1)
          .map((item) => item.id)
          .reverse(),
      );
      await expect(runs.get(first, mine[0]!.id)).resolves.toBeUndefined();
    });

    it("keeps one idempotency key separate for each owner", async () => {
      const { idempotencyStore: store } = getDatabase();
      const claim = {
        keyHash: crypto.randomUUID(),
        requestHash: "request",
        now: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-02T00:00:00.000Z",
      };
      const response: RuntimeActionHttpResult = {
        status: 200,
        body: { success: true, message: "OK", data: {}, meta: {} },
      };

      await expect(store.claim({ ...claim, owner: first, claimId: "one" })).resolves.toEqual({ kind: "acquired" });
      await expect(store.complete({ ...claim, owner: second, claimId: "one", response })).resolves.toBe(false);
      await expect(store.claim({ ...claim, owner: second, claimId: "two" })).resolves.toEqual({ kind: "acquired" });
    });

    it("resolves a stored token to the one owner it was created for", async () => {
      const tokens = new RuntimeTokenService(getDatabase().runtimeTokenStore);
      const created = await tokens.createToken(first, "first");

      await expect(tokens.resolveToken(created.token)).resolves.toMatchObject({ owner: first });
      await expect(
        getDatabase().runtimeTokenStore.updatePolicy(created.record.id, {
          allowedActions: [],
          blockedActions: [],
          allowedProxies: [],
          allowedConnections: [],
        }),
      ).resolves.toMatchObject({ owner: first });
    });
  });
}

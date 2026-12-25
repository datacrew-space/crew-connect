// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../core/types.ts";
import type { OwnerId } from "../../owner.ts";
import type { PendingConnectionRequest } from "./connection-request-store.ts";
import type { RuntimeDatabase } from "./runtime-database.ts";

import { describe, expect, it } from "vitest";
import { migratedOwnerId, parseOwnerId } from "../../owner.ts";
import { browserBindingHash } from "./connection-request-store.ts";

const credential: Extract<ResolvedCredential, { authType: "api_key" }> = {
  authType: "api_key",
  apiKey: "secret",
  values: { apiKey: "secret" },
  profile: { accountId: "user", displayName: "User", grantedScopes: [] },
  metadata: {},
};

function pending(owner = migratedOwnerId): PendingConnectionRequest {
  return {
    connectionRequestId: crypto.randomUUID(),
    state: crypto.randomUUID(),
    owner,
    service: "example",
    connectionName: crypto.randomUUID(),
    retirementGeneration: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

/** The same transaction and lifecycle contracts must hold on every persistent backend. */
export function connectionRequestStoreTests(getDatabase: () => RuntimeDatabase): void {
  describe("connection request lifecycle", () => {
    it("isolates owners and claims each callback exactly once", async () => {
      const { connectionRequestStore: requests } = getDatabase();
      const request = pending();
      await requests.create(request);
      expect(await requests.get(request.connectionRequestId, parseOwnerId("other")!)).toBeUndefined();
      const claims = await Promise.all([requests.claim(request.state), requests.claim(request.state)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(claims.find(Boolean)).toEqual(request);
    });

    it("does not claim a request after it has expired", async () => {
      const { connectionRequestStore: requests } = getDatabase();
      const request = { ...pending(), expiresAt: new Date(Date.now() - 1_000).toISOString() };
      await requests.create(request);
      expect(await requests.claim(request.state)).toBeUndefined();
      expect(await requests.get(request.connectionRequestId, request.owner)).toMatchObject({ status: "expired" });
    });

    it("claims a browser-bound request only with the matching browser secret", async () => {
      const { connectionRequestStore: requests } = getDatabase();
      const request = { ...pending(), browserBindingHash: browserBindingHash("browser-secret") };
      await requests.create(request);
      expect(await requests.claim(request.state)).toBeUndefined();
      expect(await requests.claim(request.state, "another-browser")).toBeUndefined();
      expect(await requests.get(request.connectionRequestId, request.owner)).toMatchObject({ status: "initiated" });
      expect(await requests.claim(request.state, "browser-secret")).toEqual(request);
    });

    it("retires a pending request on disconnect, and only that owner's", async () => {
      const { connectionRequestStore: requests, connectionStore: connections } = getDatabase();
      const service = `service-${crypto.randomUUID()}`;
      // One request per owner and no second sign-in, so nothing but the disconnect can end either of them.
      const start = async (owner: OwnerId): Promise<PendingConnectionRequest> => {
        const request = {
          ...pending(owner),
          service,
          connectionName: "work",
          retirementGeneration: await connections.getRetirementGeneration(owner, service, "work"),
        };
        await requests.create(request);
        return request;
      };
      const mine = await start(parseOwnerId("retiring-owner")!);
      const theirs = await start(parseOwnerId("other-owner")!);

      await connections.delete(mine.owner, service, "work");

      expect(await requests.get(mine.connectionRequestId, mine.owner)).toMatchObject({
        status: "failed",
        errorCode: "connection_retired",
      });
      expect(await requests.claim(mine.state)).toBeUndefined();
      expect(await requests.get(theirs.connectionRequestId, theirs.owner)).toMatchObject({
        status: "initiated",
        errorCode: null,
      });
      expect(await requests.claim(theirs.state)).toEqual(theirs);
    });

    it("rolls back supersession when the new request cannot be saved", async () => {
      const { connectionRequestStore: requests } = getDatabase();
      const request = pending();
      await requests.create(request);
      await expect(
        requests.create({ ...pending(), connectionRequestId: request.connectionRequestId }),
      ).rejects.toThrow();
      expect(await requests.get(request.connectionRequestId, request.owner)).toMatchObject({
        status: "initiated",
        errorCode: null,
      });
      expect(await requests.claim(request.state)).toEqual(request);
    });

    it("does not supersede a claimed callback and never overwrites its terminal result", async () => {
      const database = getDatabase();
      const requests = database.connectionRequestStore;
      const request = pending();
      await requests.create(request);
      await requests.claim(request.state);
      await requests.create(pending());
      const id = await requests.complete(request, credential);
      expect(id).toEqual(expect.any(String));
      expect(await requests.get(request.connectionRequestId, request.owner)).toMatchObject({
        status: "connected",
        appId: id,
      });
      await requests.fail(request.connectionRequestId, "late", "Late error");
      expect(await requests.complete(request, credential)).toBeUndefined();
      expect(await requests.get(request.connectionRequestId, request.owner)).toMatchObject({
        status: "connected",
        appId: id,
      });
      expect(
        (await database.connectionStore.list(migratedOwnerId)).filter((connection) => connection.id === id),
      ).toHaveLength(1);
    });

    it("retains the original credential when reconnect races with a replacement", async () => {
      const database = getDatabase();
      const original = await database.connectionStore.set(migratedOwnerId, "example", crypto.randomUUID(), credential);
      const request = {
        ...pending(),
        connectionName: original.connectionName,
        target: { id: original.id, revision: original.revision },
      };
      await database.connectionRequestStore.create(request);
      await database.connectionRequestStore.claim(request.state);
      const replacement: ResolvedCredential = { ...credential, apiKey: "replacement" };
      await database.connectionStore.updateCredential({ ...original, credential: replacement });
      expect(await database.connectionRequestStore.complete(request, credential)).toBeUndefined();
      expect(
        (await database.connectionStore.get(migratedOwnerId, original.service, original.connectionName))?.credential,
      ).toEqual(replacement);
      expect(await database.connectionRequestStore.get(request.connectionRequestId, request.owner)).toMatchObject({
        status: "initiated",
        appId: null,
      });
    });

    it("never writes credentials after the request has failed", async () => {
      const database = getDatabase();
      const request = pending();
      await database.connectionRequestStore.create(request);
      await database.connectionRequestStore.claim(request.state);
      await database.connectionRequestStore.fail(request.connectionRequestId, "provider_error", "Failed");
      expect(await database.connectionRequestStore.complete(request, credential)).toBeUndefined();
      expect(
        await database.connectionStore.get(migratedOwnerId, request.service, request.connectionName!),
      ).toBeUndefined();
    });
  });
}

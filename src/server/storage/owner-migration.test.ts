// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../core/types.ts";

import { PGlite } from "@electric-sql/pglite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migratedOwnerId, parseOwnerId } from "../../owner.ts";
import { AesGcmSecretCodec, PlainTextSecretCodec } from "../secrets/secret-codec.ts";
import { defaultMigrationSource } from "./migration-source.ts";
import { hashRuntimeToken, RuntimeTokenService } from "./runtime-token-service.ts";
import { SqliteRuntimeDatabase } from "./sqlite/runtime-store.ts";

const ownerMigration = "0019_connection_owner.sql";
const otherOwner = parseOwnerId("owner-second")!;
const tokenText = "oct_stored-before-owners";
const createdAt = "2026-01-01T00:00:00.000Z";
const credential: Extract<ResolvedCredential, { authType: "api_key" }> = {
  authType: "api_key",
  apiKey: "old-key",
  values: { apiKey: "old-key" },
  profile: { accountId: "old", displayName: "old", grantedScopes: [] },
  metadata: {},
};
// Stored values as the previous release encoded them: neither names an owner.
const oldSignIn = { state: "state-1", service: "example", connectionName: "work", createdAt };
const oldSubscription = { id: "subscription-1", mode: "resource", service: "example", connectionId: "connection-1" };
const tables = [
  "connections",
  "connection_retirements",
  "oauth_states",
  "runtime_tokens",
  "runs",
  "idempotency_records",
  "trigger_subscriptions",
];

/** One row in every table that gains an owner, written the way the previous release wrote it. */
function oldRows(secret: string, run: string, signIn = secret, subscription = secret): string {
  return `
    insert into connections (id, service, connection_name, value, updated_at, revision)
      values ('connection-1', 'example', 'work', '${secret}', '${createdAt}', 'revision-1');
    insert into connection_retirements (service, connection_name, generation)
      values ('example', 'work', 'generation-1');
    insert into oauth_states (state, value, created_at, service, connection_name)
      values ('state-1', '${signIn}', '${createdAt}', 'example', 'work');
    insert into runtime_tokens (id, name, token_hash, created_at)
      values ('token-1', 'old', '${hashRuntimeToken(tokenText)}', '${createdAt}');
    insert into runs (id, action_id, started_at, completed_at, ok, value, service, caller)
      values ('run-1', 'example.echo', '${createdAt}', '${createdAt}', 1, '${run}', 'example', 'http');
    insert into idempotency_records (key_hash, claim_id, request_hash, state, created_at, expires_at)
      values ('key-1', 'claim-1', 'request-1', 'in_progress', '${createdAt}', '2099-01-01T00:00:00.000Z');
    insert into trigger_subscriptions (id, mode, token_id, connection_id, trigger_id, status, reconcile_at, value)
      values ('subscription-1', 'poll', 'token-1', 'connection-1', 'example.on_event', 'active', 1, '${subscription}');
  `;
}

describe("moving stored records to an owner", () => {
  const codec = new AesGcmSecretCodec("first-passphrase");
  // The earlier encrypted format is refused, so rows that stay readable are ones written without a key.
  const noKey = new PlainTextSecretCodec();
  let directory: string;
  let filename: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "owner-migration-"));
    filename = join(directory, "runtime.sqlite");
    const before = new SqliteRuntimeDatabase(filename, {
      secretCodec: noKey,
      migrations: {
        readMigrations: (dialect) =>
          defaultMigrationSource.readMigrations(dialect).filter((entry) => entry.name < ownerMigration),
      },
    });
    before.close();
    const raw = new DatabaseSync(filename);
    raw.exec(
      oldRows(
        JSON.stringify(credential),
        JSON.stringify({
          id: "run-1",
          service: "example",
          actionId: "example.echo",
          caller: "http",
          startedAt: createdAt,
          completedAt: createdAt,
          durationMs: 0,
          ok: true,
        }),
        JSON.stringify(oldSignIn),
        JSON.stringify(oldSubscription),
      ),
    );
    raw.close();
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("gives every existing row to the reserved owner and keeps its credentials readable", async () => {
    const database = new SqliteRuntimeDatabase(filename, { secretCodec: noKey });
    try {
      await database.rotateSecretCodec(codec);
    } finally {
      database.close();
    }
    const encrypted = new SqliteRuntimeDatabase(filename, { secretCodec: codec });
    try {
      await expect(encrypted.connectionStore.get(migratedOwnerId, "example", "work")).resolves.toMatchObject({
        id: "connection-1",
        owner: migratedOwnerId,
        credential: { apiKey: "old-key" },
      });
      await expect(encrypted.connectionStore.get(otherOwner, "example", "work")).resolves.toBeUndefined();
      await expect(encrypted.connectionStore.getRetirementGeneration(migratedOwnerId, "example", "work")).resolves.toBe(
        "generation-1",
      );
      await expect(new RuntimeTokenService(encrypted.runtimeTokenStore).resolveToken(tokenText)).resolves.toMatchObject(
        {
          owner: migratedOwnerId,
        },
      );
      await expect(encrypted.runLogStore.get(migratedOwnerId, "run-1")).resolves.toMatchObject({
        id: "run-1",
        owner: migratedOwnerId,
      });
      await expect(encrypted.runLogStore.get(otherOwner, "run-1")).resolves.toBeUndefined();
      await expect(encrypted.triggerStore.getFlowTrigger("subscription-1")).resolves.toEqual({
        ...oldSubscription,
        ownerId: migratedOwnerId,
      });
      await expect(encrypted.oauthStateStore.take("state-1")).resolves.toEqual({
        ...oldSignIn,
        owner: migratedOwnerId,
      });
    } finally {
      encrypted.close();
    }

    const raw = new DatabaseSync(filename);
    try {
      for (const table of tables) {
        // The sign-in was taken above, so its table is empty by now.
        const rows = table === "oauth_states" ? [] : [{ owner: migratedOwnerId }];
        expect([table, raw.prepare(`select owner from ${table}`).all()]).toEqual([table, rows]);
      }
    } finally {
      raw.close();
    }
  });

  it("rotates the key for same-named connections of two owners without crossing them", async () => {
    const next = new AesGcmSecretCodec("second-passphrase");
    const before = new SqliteRuntimeDatabase(filename, { secretCodec: noKey });
    await before.rotateSecretCodec(codec);
    before.close();
    const database = new SqliteRuntimeDatabase(filename, { secretCodec: codec });
    await database.connectionStore.set(otherOwner, "example", "work", {
      ...credential,
      apiKey: "other-key",
      values: { apiKey: "other-key" },
    });
    await database.rotateSecretCodec(next);
    database.close();

    const rotated = new SqliteRuntimeDatabase(filename, { secretCodec: next });
    try {
      await expect(rotated.connectionStore.get(migratedOwnerId, "example", "work")).resolves.toMatchObject({
        credential: { apiKey: "old-key" },
      });
      await expect(rotated.connectionStore.get(otherOwner, "example", "work")).resolves.toMatchObject({
        credential: { apiKey: "other-key" },
      });
    } finally {
      rotated.close();
    }
  });

  it("refuses a value an earlier version encrypted", async () => {
    const raw = new DatabaseSync(filename);
    raw.exec("update connections set value = 'enc:v1:aXY.dGFn.Ym9keQ'");
    raw.close();
    const database = new SqliteRuntimeDatabase(filename, { secretCodec: codec });
    try {
      await expect(database.connectionStore.get(migratedOwnerId, "example", "work")).rejects.toThrow(
        "not in the current encrypted format",
      );
    } finally {
      database.close();
    }
  });

  it("moves PostgreSQL rows to the reserved owner without rewriting their values", async () => {
    const database = await PGlite.create();
    try {
      const migrations = defaultMigrationSource.readMigrations("postgresql");
      for (const migration of migrations.filter((entry) => entry.name < ownerMigration)) {
        await database.exec(migration.sql);
      }
      await database.exec(oldRows("stored-secret", "{}"));
      for (const migration of migrations.filter((entry) => entry.name >= ownerMigration)) {
        await database.exec(migration.sql);
      }

      for (const table of tables) {
        const { rows } = await database.query(`select owner from ${table}`);
        expect([table, rows]).toEqual([table, [{ owner: migratedOwnerId }]]);
      }
      const { rows } = await database.query("select value from connections");
      expect(rows).toEqual([{ value: "stored-secret" }]);
    } finally {
      await database.close();
    }
  });
});

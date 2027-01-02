// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import type { RuntimeLogger } from "../../core/types.ts";
import type { OwnerId } from "../../owner.ts";
import type { ISecretCodec } from "../secrets/secret-codec-core.ts";
import type { MigrationSource } from "./migration-source.ts";
import type { RuntimeDatabase } from "./runtime-database.ts";

import { migratePostgresDatabase } from "./postgres/migrations.ts";
import { SqliteRuntimeDatabase } from "./sqlite/runtime-store.ts";

export interface NodeRuntimeDatabase extends RuntimeDatabase {
  close(): void | Promise<void>;
  resetRuntimeData(): void | Promise<void>;
  rotateSecretCodec(nextSecretCodec: ISecretCodec): Promise<void>;
  rotateOwnerKey(owner: OwnerId): Promise<boolean>;
  deleteOwner(owner: OwnerId): Promise<void>;
}

interface CommonOptions {
  logger?: RuntimeLogger;
  runLimit?: number;
  secretCodec?: ISecretCodec;
  migrations?: MigrationSource;
}

interface SqliteOptions extends CommonOptions {
  backend: "sqlite";
  path: string;
}

interface PostgresOptions extends CommonOptions {
  backend: "postgresql";
  connectionString: string;
  poolMax?: number;
  connectionTimeoutMs?: number;
}

interface MongoOptions extends CommonOptions {
  backend: "mongodb";
  connectionString: string;
  poolMax?: number;
  connectionTimeoutMs?: number;
}

export type NodeRuntimeDatabaseOptions = SqliteOptions | PostgresOptions | MongoOptions;

/** Which backend `OOMOL_CONNECT_DATABASE_URL` selects. A URL of neither kind is rejected by the PostgreSQL check. */
export function databaseUrlBackend(connectionString: string): "mongodb" | "postgresql" {
  return /^\s*mongodb(\+srv)?:/.test(connectionString) ? "mongodb" : "postgresql";
}

export interface MigratePostgresRuntimeDatabaseOptions {
  connectionString: string;
  connectionTimeoutMs: number;
  logger?: RuntimeLogger;
  migrations?: MigrationSource;
}

export async function createNodeRuntimeDatabase(options: NodeRuntimeDatabaseOptions): Promise<NodeRuntimeDatabase> {
  if (options.backend === "sqlite") {
    return new SqliteRuntimeDatabase(options.path, options);
  }

  const connectionString = options.connectionString.trim();
  if (options.backend === "mongodb") {
    // Like pg below, the driver is loaded only when a MongoDB URL selects it.
    const { MongoRuntimeDatabase } = await import("./mongo/runtime-store.ts");
    return await MongoRuntimeDatabase.open(connectionString, {
      ...options,
      serverSelectionTimeoutMs: options.connectionTimeoutMs,
    });
  }
  assertPostgresDatabaseUrl(connectionString);
  // pg is loaded only when OOMOL_CONNECT_DATABASE_URL selects PostgreSQL; the SQLite default never pays for it.
  const { PostgresRuntimeDatabase } = await import("./postgres/runtime-store.ts");
  return await PostgresRuntimeDatabase.open(connectionString, options);
}

/** What `migrate` entry points print without OOMOL_CONNECT_DATABASE_URL: SQLite has no explicit migrate step. */
export const sqliteMigrationsNotice =
  "SQLite migrations are applied automatically when the local runtime database opens.";

/** What `migrate` entry points print for a MongoDB URL. */
export const mongoMigrationsNotice =
  "MongoDB collections and indexes are created when the server starts; there is nothing to migrate.";

/** Validate the URL, open a single-connection pool named open-connector-migrate, apply pending migrations, and close the pool. */
export async function migratePostgresRuntimeDatabase(options: MigratePostgresRuntimeDatabaseOptions): Promise<void> {
  assertPostgresDatabaseUrl(options.connectionString);
  const { Pool } = await import("pg");
  const pool = new Pool({
    application_name: "open-connector-migrate",
    connectionString: options.connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMs,
    max: 1,
  });
  try {
    await migratePostgresDatabase({ pool, logger: options.logger, migrations: options.migrations });
  } finally {
    await pool.end();
  }
}

function assertPostgresDatabaseUrl(value: string): void {
  let protocol: string;
  try {
    protocol = new URL(value).protocol;
  } catch {
    throw new Error("OOMOL_CONNECT_DATABASE_URL must be a valid PostgreSQL or MongoDB connection URL.");
  }
  if (protocol !== "postgres:" && protocol !== "postgresql:") {
    throw new Error(
      "OOMOL_CONNECT_DATABASE_URL must use the postgres: or postgresql: scheme. MongoDB is selected by mongodb: or mongodb+srv:.",
    );
  }
}

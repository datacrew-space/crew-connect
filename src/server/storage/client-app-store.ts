// Added for crew-connect. See NOTICE.md.
import type { ResolvedCredential } from "../../core/types.ts";
import type { OwnerId } from "../../owner.ts";
import type { RequestStatement, RequestTransaction } from "./connection-request-store.ts";
import type { RuntimeRow } from "./runtime-sql.ts";

/** An app an administrator registered. Its key is stored only as a hash. */
export interface ClientApp {
  id: string;
  name: string;
  createdAt: string;
}

/** What one person let one app do with one of their connections. */
export interface AppApproval {
  id: string;
  appId: string;
  owner: OwnerId;
  connectionId: string;
  service: string;
  connectionName: string;
  /** The provider account the person saw, or null when the provider gives no verified one. */
  accountId: string | null;
  /** The exact action ids allowed. An empty list allows nothing. */
  actions: string[];
  /** Whether the app's scheduled jobs may use the connection too. */
  scheduled: boolean;
  createdAt: string;
}

/** What a sign-in made through an app approves once the account is linked. */
export interface LinkedApproval {
  appId: string;
  actions: string[];
  scheduled: boolean;
}

export interface IClientAppStore {
  createApp(app: ClientApp, keyHash: string): Promise<void>;
  listApps(): Promise<ClientApp[]>;
  getApp(id: string): Promise<ClientApp | undefined>;
  findAppByKeyHash(keyHash: string): Promise<ClientApp | undefined>;
  /** Remove an app and its approvals. */
  deleteApp(id: string): Promise<boolean>;
  /**
   * Save an approval, replacing the app's earlier one for the connection. Nothing is saved, and false returned,
   * unless the app is still registered and the owner's connection is still at `connectionRevision`.
   */
  saveApproval(approval: AppApproval, connectionRevision: string): Promise<boolean>;
  findApproval(appId: string, owner: OwnerId, connectionId: string): Promise<AppApproval | undefined>;
  /** One owner's approvals, or everyone's when no owner is given. */
  listApprovals(owner?: OwnerId): Promise<AppApproval[]>;
  /** Remove one approval. With an owner, only that owner's approval is removed. */
  deleteApproval(id: string, owner?: OwnerId): Promise<boolean>;
}

/** The provider account a credential is verified to belong to, as connection rows record it. */
export function verifiedAccountId(credential: ResolvedCredential): string | null {
  return credential.authType !== "no_auth" && credential.metadata.providerAccountVerified === true
    ? (credential.profile.accountId ?? null)
    : null;
}

/**
 * Ends the approvals of a connection that now holds another account, or one that cannot be told apart. It runs in
 * the transaction of the write and acts only when that write stored `revision`.
 */
export function endApprovals(owner: OwnerId, revision: string, credential: ResolvedCredential): RequestStatement {
  return {
    sql: `delete from app_approvals where connection_id in (select id from connections where owner = ? and revision = ?)
      and (account_id is null or account_id <> ?)`,
    // An empty string equals no account, so a credential without a verified one ends every approval.
    values: [owner, revision, verifiedAccountId(credential) ?? ""],
  };
}

/** Removes the approvals of the owner's connections that no longer exist. */
export function endOrphanedApprovals(owner: OwnerId): RequestStatement {
  return {
    sql: "delete from app_approvals where owner = ? and connection_id not in (select id from connections where owner = ?)",
    values: [owner, owner],
  };
}

/** Shared by SQLite, PostgreSQL and D1. */
export class SqlClientAppStore implements IClientAppStore {
  private readonly transaction: RequestTransaction;

  constructor(transaction: RequestTransaction) {
    this.transaction = transaction;
  }

  async createApp(app: ClientApp, keyHash: string): Promise<void> {
    await this.transaction([
      {
        sql: "insert into client_apps (id, name, key_hash, created_at) values (?, ?, ?, ?)",
        values: [app.id, app.name, keyHash, app.createdAt],
      },
    ]);
  }

  async listApps(): Promise<ClientApp[]> {
    const [rows] = await this.transaction([
      { sql: "select id, name, created_at from client_apps order by created_at, id", values: [] },
    ]);
    return rows.map(readApp);
  }

  getApp(id: string): Promise<ClientApp | undefined> {
    return this.findApp("id", id);
  }

  findAppByKeyHash(keyHash: string): Promise<ClientApp | undefined> {
    return this.findApp("key_hash", keyHash);
  }

  async deleteApp(id: string): Promise<boolean> {
    const [, rows] = await this.transaction([
      { sql: "delete from app_approvals where app_id = ?", values: [id] },
      { sql: "delete from client_apps where id = ? returning id", values: [id] },
    ]);
    return rows.length > 0;
  }

  async saveApproval(approval: AppApproval, connectionRevision: string): Promise<boolean> {
    const [, , rows] = await this.transaction([
      // Both no-op updates hold their rows, so a reconnect or a removal of the app waits for this one.
      { sql: "update connections set revision = revision where id = ?", values: [approval.connectionId] },
      { sql: "update client_apps set name = name where id = ?", values: [approval.appId] },
      {
        sql: `insert into app_approvals
          (id, app_id, owner, connection_id, service, connection_name, account_id, actions, scheduled, created_at)
          select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          where exists (select 1 from connections where id = ? and owner = ? and revision = ?)
          and exists (select 1 from client_apps where id = ?)
          on conflict (app_id, owner, connection_id) do update set
          id = excluded.id, account_id = excluded.account_id, actions = excluded.actions,
          scheduled = excluded.scheduled, created_at = excluded.created_at returning id`,
        values: [
          approval.id,
          approval.appId,
          approval.owner,
          approval.connectionId,
          approval.service,
          approval.connectionName,
          approval.accountId,
          JSON.stringify(approval.actions),
          approval.scheduled ? 1 : 0,
          approval.createdAt,
          approval.connectionId,
          approval.owner,
          connectionRevision,
          approval.appId,
        ],
      },
    ]);
    return rows.length > 0;
  }

  async findApproval(appId: string, owner: OwnerId, connectionId: string): Promise<AppApproval | undefined> {
    const [[row]] = await this.transaction([
      {
        sql: "select * from app_approvals where app_id = ? and owner = ? and connection_id = ?",
        values: [appId, owner, connectionId],
      },
    ]);
    return row ? readApproval(row) : undefined;
  }

  async listApprovals(owner?: OwnerId): Promise<AppApproval[]> {
    const [rows] = await this.transaction([
      {
        sql: `select * from app_approvals ${owner === undefined ? "" : "where owner = ?"} order by created_at, id`,
        values: owner === undefined ? [] : [owner],
      },
    ]);
    return rows.map(readApproval);
  }

  async deleteApproval(id: string, owner?: OwnerId): Promise<boolean> {
    const [rows] = await this.transaction([
      {
        sql: `delete from app_approvals where id = ? ${owner === undefined ? "" : "and owner = ?"} returning id`,
        values: owner === undefined ? [id] : [id, owner],
      },
    ]);
    return rows.length > 0;
  }

  private async findApp(column: "id" | "key_hash", value: string): Promise<ClientApp | undefined> {
    const [[row]] = await this.transaction([
      { sql: `select id, name, created_at from client_apps where ${column} = ?`, values: [value] },
    ]);
    return row ? readApp(row) : undefined;
  }
}

function readApp(row: RuntimeRow): ClientApp {
  return { id: row.id as string, name: row.name as string, createdAt: row.created_at as string };
}

function readApproval(row: RuntimeRow): AppApproval {
  return {
    id: row.id as string,
    appId: row.app_id as string,
    owner: row.owner as OwnerId,
    connectionId: row.connection_id as string,
    service: row.service as string,
    connectionName: row.connection_name as string,
    accountId: (row.account_id as string | null) ?? null,
    actions: JSON.parse(row.actions as string) as string[],
    scheduled: Number(row.scheduled) === 1,
    createdAt: row.created_at as string,
  };
}

// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../owner.ts";
import type { IOwnerKeyStore } from "../secrets/secret-vault.ts";
import type { RequestTransaction } from "./connection-request-store.ts";

export class SqlOwnerKeyStore implements IOwnerKeyStore {
  private readonly transaction: RequestTransaction;

  constructor(transaction: RequestTransaction) {
    this.transaction = transaction;
  }

  async find(owner: OwnerId): Promise<string | undefined> {
    const [[row]] = await this.transaction([
      { sql: "select wrapped_key from owner_keys where owner = ?", values: [owner] },
    ]);
    return row?.wrapped_key as string | undefined;
  }

  async insert(owner: OwnerId, wrappedKey: string): Promise<string> {
    // The no-op update makes one statement return the key that stays, whether this call wrote it or not.
    const [[row]] = await this.transaction([
      {
        sql: `insert into owner_keys (owner, wrapped_key, created_at) values (?, ?, ?)
          on conflict (owner) do update set owner = excluded.owner returning wrapped_key`,
        values: [owner, wrappedKey, new Date().toISOString()],
      },
    ]);
    return row.wrapped_key as string;
  }
}

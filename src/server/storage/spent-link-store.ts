// Added for crew-connect. See NOTICE.md.
import type { RequestTransaction } from "./connection-request-store.ts";

/** The private links that have already been used. */
export interface ISpentLinkStore {
  isSpent(linkId: string): Promise<boolean>;
  /** Record the link as used. Returns true for exactly one caller. */
  spend(linkId: string, expiresAt: string): Promise<boolean>;
}

/**
 * How long a record outlives its link. A link is refused from its expiry on, and the margin covers a server
 * whose clock runs behind the one that cleans up.
 */
export const spentLinkRetentionMs = 86_400_000;

export class SqlSpentLinkStore implements ISpentLinkStore {
  private readonly transaction: RequestTransaction;

  constructor(transaction: RequestTransaction) {
    this.transaction = transaction;
  }

  async isSpent(linkId: string): Promise<boolean> {
    const [rows] = await this.transaction([{ sql: "select id from spent_links where id = ?", values: [linkId] }]);
    return rows.length > 0;
  }

  async spend(linkId: string, expiresAt: string): Promise<boolean> {
    const [, rows] = await this.transaction([
      {
        sql: "delete from spent_links where expires_at < ?",
        values: [new Date(Date.now() - spentLinkRetentionMs).toISOString()],
      },
      {
        sql: "insert into spent_links (id, expires_at) values (?, ?) on conflict (id) do nothing returning id",
        values: [linkId, expiresAt],
      },
    ]);
    return rows.length > 0;
  }
}

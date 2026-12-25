// Added for crew-connect. See NOTICE.md.
import type { RequestTransaction } from "./connection-request-store.ts";

/** Sign in with Slack round trips that are waiting for their return. */
export interface ISlackSignInStore {
  save(state: string, browserHash: string, value: string, expiresAt: string): Promise<void>;
  /**
   * The saved value, deleted as it is read, so exactly one caller gets it. Undefined for another browser, which
   * leaves it in place, and from its expiry on.
   */
  take(state: string, browserHash: string): Promise<string | undefined>;
}

export class SqlSlackSignInStore implements ISlackSignInStore {
  private readonly transaction: RequestTransaction;

  constructor(transaction: RequestTransaction) {
    this.transaction = transaction;
  }

  async save(state: string, browserHash: string, value: string, expiresAt: string): Promise<void> {
    await this.transaction([
      { sql: "delete from slack_sign_ins where expires_at <= ?", values: [new Date().toISOString()] },
      {
        sql: "insert into slack_sign_ins (state, browser_hash, value, expires_at) values (?, ?, ?, ?)",
        values: [state, browserHash, value, expiresAt],
      },
    ]);
  }

  async take(state: string, browserHash: string): Promise<string | undefined> {
    const [[row]] = await this.transaction([
      {
        sql: "delete from slack_sign_ins where state = ? and browser_hash = ? and expires_at > ? returning value",
        values: [state, browserHash, new Date().toISOString()],
      },
    ]);
    return row?.value as string | undefined;
  }
}

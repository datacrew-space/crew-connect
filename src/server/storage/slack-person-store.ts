// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../owner.ts";
import type { RequestTransaction } from "./connection-request-store.ts";

/** The people who use the service from Slack: one permanent, random owner id for each workspace and user pair. */
export interface ISlackPersonStore {
  /** The owner of this pair, created on first use. Two simultaneous first uses get the same one. */
  ownerFor(workspaceId: string, userId: string): Promise<OwnerId>;
}

/** Slack workspace and user ids are short runs of capital letters and digits. */
export function isSlackId(value: string): boolean {
  return /^[A-Z0-9]{2,64}$/.test(value);
}

export class SqlSlackPersonStore implements ISlackPersonStore {
  private readonly transaction: RequestTransaction;

  constructor(transaction: RequestTransaction) {
    this.transaction = transaction;
  }

  async ownerFor(workspaceId: string, userId: string): Promise<OwnerId> {
    // The no-op update makes one statement return the owner whether this call created it or not.
    const [[row]] = await this.transaction([
      {
        sql: `insert into slack_people (workspace_id, user_id, owner, created_at) values (?, ?, ?, ?)
          on conflict (workspace_id, user_id) do update set workspace_id = excluded.workspace_id returning owner`,
        values: [workspaceId, userId, crypto.randomUUID(), new Date().toISOString()],
      },
    ]);
    return row.owner as OwnerId;
  }
}

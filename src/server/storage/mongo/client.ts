// Added for crew-connect. See NOTICE.md.
import type { ClientSession, Collection, MongoClientOptions } from "mongodb";

import { MongoClient, MongoServerError } from "mongodb";

export interface MongoTimeouts {
  serverSelectionTimeoutMs?: number;
  socketTimeoutMs?: number;
  poolMax?: number;
}

/** A connection row. Field names match the SQL columns, so the shared row decoders read either backend. */
export interface ConnectionDocument {
  _id: string;
  owner: string;
  service: string;
  connection_name: string;
  revision: string;
  value: string;
  updated_at: string;
  provider_account_id: string | null;
  /** Rewritten while an app approval is saved, so that a reconnect conflicts with it. */
  approval_fence?: string;
}

/** The durable fence of one owner's connection name. `lock` is only ever written to make transactions conflict. */
export interface RetirementDocument {
  owner: string;
  service: string;
  connection_name: string;
  generation: string;
  lock?: string;
}

export interface ConnectionRequestDocument {
  _id: string;
  owner: string;
  service: string;
  connection_name: string;
  state: string;
  phase: "pending" | "processing" | "completed";
  status: "initiated" | "connected" | "failed";
  value: string | null;
  app_id: string | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: string;
  created_at: number;
  updated_at: number;
}

export interface LockDocument {
  _id: string;
  lock?: string;
}

export interface OAuthStateDocument {
  _id: string;
  owner: string;
  service: string;
  connection_name: string;
  value: string;
  created_at: string;
}

export interface OAuthClientConfigDocument {
  _id: string;
  value: string;
  updated_at: string;
}

export interface RuntimeTokenDocument {
  _id: string;
  id: string;
  owner: string;
  name: string;
  token_hash: string;
  allowed_actions: string;
  blocked_actions: string;
  allowed_proxies: string;
  allowed_connections: string;
  allowed_triggers: string;
  created_at: string;
  last_used_at: string | null;
}

export interface RuntimePolicyDocument {
  _id: string;
  value: string;
  updated_at: string;
}

export interface RunDocument {
  _id: string;
  owner: string;
  service: string;
  action_id: string;
  caller: string;
  started_at: string;
  completed_at: string;
  ok: boolean;
  value: string;
}

export interface IdempotencyDocument {
  owner: string;
  key_hash: string;
  claim_id: string;
  request_hash: string;
  state: "in_progress" | "completed";
  response_value: string | null;
  created_at: string;
  expires_at: string;
}

/** One owner's data key, wrapped by the service key. */
export interface OwnerKeyDocument {
  _id: string;
  wrapped_key: string;
  created_at: string;
}

export interface SlackPersonDocument {
  workspace_id: string;
  user_id: string;
  owner: string;
  created_at: string;
}

export interface SlackSignInDocument {
  _id: string;
  browser_hash: string;
  value: string;
  expires_at: string;
}

export interface SpentLinkDocument {
  _id: string;
  expires_at: string;
}

export interface ClientAppDocument {
  _id: string;
  name: string;
  key_hash: string;
  created_at: string;
  /** Rewritten while an approval is saved, so that a removal of the app conflicts with it. */
  approval_fence?: string;
}

export interface AppApprovalDocument {
  _id: string;
  app_id: string;
  owner: string;
  connection_id: string;
  service: string;
  connection_name: string;
  account_id: string | null;
  actions: string[];
  scheduled: boolean;
  created_at: string;
}

export interface MongoCollections {
  connections: Collection<ConnectionDocument>;
  retirements: Collection<RetirementDocument>;
  requests: Collection<ConnectionRequestDocument>;
  requestLocks: Collection<LockDocument>;
  states: Collection<OAuthStateDocument>;
  clientConfigs: Collection<OAuthClientConfigDocument>;
  tokens: Collection<RuntimeTokenDocument>;
  policy: Collection<RuntimePolicyDocument>;
  runs: Collection<RunDocument>;
  idempotency: Collection<IdempotencyDocument>;
  slackPeople: Collection<SlackPersonDocument>;
  spentLinks: Collection<SpentLinkDocument>;
  slackSignIns: Collection<SlackSignInDocument>;
  ownerKeys: Collection<OwnerKeyDocument>;
  clientApps: Collection<ClientAppDocument>;
  appApprovals: Collection<AppApprovalDocument>;
}

/**
 * Every value that reaches a query filter goes through here: an object in place of a string would be read by
 * MongoDB as a query operator.
 */
export function text(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("A MongoDB query value must be a string.");
  return value;
}

export function isDuplicateKey(error: unknown): boolean {
  return error instanceof MongoServerError && error.code === 11000;
}

/**
 * The database the URL names. The driver would silently fall back to `test`, so a missing name is refused.
 * Messages never include the URL, which carries the password.
 */
export function readMongoDatabaseName(url: string): string {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^/?#]*@)?[^/?#@]+(?:\/([^?#]*))?(?:[?#].*)?$/.exec(url);
  if (!match) throw new Error("OOMOL_CONNECT_DATABASE_URL must be a valid MongoDB connection URL.");
  const name = match[1] ?? "";
  if (!/^[^/\\. "$%]{1,63}$/.test(name)) {
    throw new Error(
      "OOMOL_CONNECT_DATABASE_URL must name the database in its path, as in mongodb://host:27017/crew_connect.",
    );
  }
  return name;
}

/** The client, its collections and the one way a multi-document write runs. */
export class MongoSession {
  readonly collections: MongoCollections;
  private readonly client: MongoClient;

  private constructor(client: MongoClient, databaseName: string) {
    this.client = client;
    const database = client.db(databaseName);
    this.collections = {
      connections: database.collection("connections"),
      retirements: database.collection("connection_retirements"),
      requests: database.collection("connection_requests"),
      requestLocks: database.collection("request_locks"),
      states: database.collection("oauth_states"),
      clientConfigs: database.collection("oauth_client_configs"),
      tokens: database.collection("runtime_tokens"),
      policy: database.collection("runtime_policy"),
      runs: database.collection("runs"),
      idempotency: database.collection("idempotency_records"),
      slackPeople: database.collection("slack_people"),
      spentLinks: database.collection("spent_links"),
      slackSignIns: database.collection("slack_sign_ins"),
      clientApps: database.collection("client_apps"),
      appApprovals: database.collection("app_approvals"),
      ownerKeys: database.collection("owner_keys"),
    };
  }

  static async connect(url: string, timeouts: MongoTimeouts = {}): Promise<MongoSession> {
    const databaseName = readMongoDatabaseName(url);
    // These options win over anything the URL says, so a URL cannot weaken durability or read stale data.
    const options: MongoClientOptions = {
      appName: "open-connector",
      serverSelectionTimeoutMS: timeouts.serverSelectionTimeoutMs ?? 10_000,
      connectTimeoutMS: 10_000,
      socketTimeoutMS: timeouts.socketTimeoutMs ?? 30_000,
      waitQueueTimeoutMS: 30_000,
      maxPoolSize: timeouts.poolMax ?? 10,
      readPreference: "primary",
      // The URL spelling too: a `readConcernLevel` in the URL would otherwise win over `readConcern`.
      readConcern: { level: "majority" },
      readConcernLevel: "majority",
      writeConcern: { w: "majority", journal: true, wtimeoutMS: 30_000 },
      journal: true,
      ignoreUndefined: false,
    };
    let client: MongoClient;
    try {
      client = new MongoClient(url, options);
    } catch {
      // The driver's parse error can quote the URL, so neither it nor its cause is passed on.
      throw new Error("OOMOL_CONNECT_DATABASE_URL must be a valid MongoDB connection URL.");
    }
    try {
      await client.connect();
      const hello = await client.db(databaseName).admin().command({ hello: 1 });
      if (!hello.setName) {
        throw new Error(
          "MongoDB storage requires a replica set, because credential writes use transactions. " +
            "Start mongod with --replSet and run rs.initiate(); one node is enough.",
        );
      }
      return new MongoSession(client, databaseName);
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  /**
   * Run `work` in one transaction. The driver reruns it after a transient conflict and retries an unknown commit
   * result, for at most two minutes, so `work` must be safe to run again and must await each operation in turn.
   */
  transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    return this.client.withSession((session) =>
      session.withTransaction(() => work(session), {
        readPreference: "primary",
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
        maxCommitTimeMS: 30_000,
      }),
    );
  }

  /** Create collections and indexes. Creating what already exists does nothing, so two servers may start together. */
  async prepare(): Promise<void> {
    const c = this.collections;
    const byName = { owner: 1, service: 1, connection_name: 1 } as const;
    await c.connections.createIndex(byName, { unique: true });
    await c.retirements.createIndex(byName, { unique: true });
    await c.requests.createIndex({ state: 1 }, { unique: true });
    await c.requests.createIndex(byName);
    await c.requests.createIndex({ expires_at: 1 });
    await c.states.createIndex(byName);
    await c.states.createIndex({ created_at: 1 });
    await c.tokens.createIndex({ token_hash: 1 }, { unique: true });
    await c.runs.createIndex({ owner: 1, started_at: -1, _id: -1 });
    await c.idempotency.createIndex({ owner: 1, key_hash: 1 }, { unique: true });
    await c.idempotency.createIndex({ expires_at: 1 });
    await c.slackPeople.createIndex({ workspace_id: 1, user_id: 1 }, { unique: true });
    await c.slackPeople.createIndex({ owner: 1 }, { unique: true });
    await c.spentLinks.createIndex({ expires_at: 1 });
    await c.slackSignIns.createIndex({ expires_at: 1 });
    await c.clientApps.createIndex({ key_hash: 1 }, { unique: true });
    await c.appApprovals.createIndex({ app_id: 1, owner: 1, connection_id: 1 }, { unique: true });
    await c.appApprovals.createIndex({ owner: 1 });
    await c.appApprovals.createIndex({ connection_id: 1 });
    for (const collection of [c.requestLocks, c.clientConfigs, c.policy, c.ownerKeys]) {
      await createCollection(this.client.db(collection.dbName), collection.collectionName);
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

async function createCollection(database: ReturnType<MongoClient["db"]>, name: string): Promise<void> {
  try {
    await database.createCollection(name);
  } catch (error) {
    // 48 is NamespaceExists: an earlier start, or another server starting now, made it.
    if (!(error instanceof MongoServerError) || error.code !== 48) throw error;
  }
}

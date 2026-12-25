// Added for crew-connect. See NOTICE.md.
import type { OwnerId } from "../../../owner.ts";
import type { MongoSession } from "./client.ts";
import type { ClientSession } from "mongodb";

import { isDuplicateKey, text } from "./client.ts";

export interface ConnectionKey {
  owner: string;
  service: string;
  connection_name: string;
}

export function connectionKey(owner: OwnerId, service: string, connectionName: string): ConnectionKey {
  return { owner: text(owner), service: text(service), connection_name: text(connectionName) };
}

/**
 * Make sure the name has a fence and return its generation. A retired name's document is never removed. This
 * runs outside a transaction, where losing the race to create it can simply be read back.
 */
export async function initializeRetirement(
  mongo: MongoSession,
  key: ConnectionKey,
  generation: string,
): Promise<string> {
  const { retirements } = mongo.collections;
  try {
    const row = await retirements.findOneAndUpdate(
      key,
      { $setOnInsert: { generation: text(generation) } },
      { upsert: true, returnDocument: "after" },
    );
    if (row) return row.generation;
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
  }
  const row = await retirements.findOne(key);
  if (!row) throw new Error("The connection retirement fence is missing.");
  return row.generation;
}

/**
 * Hold the fence for the rest of the transaction. MongoDB detects conflicts only between writes that change a
 * document, so this writes a fresh value: a disconnect that commits first makes this transaction rerun and find
 * a new generation.
 */
export async function lockRetirement(
  mongo: MongoSession,
  key: ConnectionKey,
  generation: string,
  session: ClientSession,
): Promise<boolean> {
  const result = await mongo.collections.retirements.updateOne(
    { ...key, generation: text(generation) },
    { $set: { lock: crypto.randomUUID() } },
    { session },
  );
  return result.matchedCount === 1;
}

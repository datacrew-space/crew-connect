// Added for crew-connect. See NOTICE.md.
import { MongoClient } from "mongodb";
import { inject } from "vitest";

/** A URL for one database of its own on the shared test replica set, so suites cannot see each other's data. */
export function testMongoUrl(databaseName: string = `test_${crypto.randomUUID().replaceAll("-", "")}`): string {
  const url = new URL(inject("mongoUrl"));
  url.pathname = `/${databaseName}`;
  return url.toString();
}

/**
 * Delete every document and lift any validator, keeping the collections and indexes. Creating those again for each
 * test costs far more disk syncs than the test itself, so tests of one file reuse its database through this.
 */
export async function emptyTestMongo(url: string): Promise<void> {
  const client = new MongoClient(url, { writeConcern: { w: 1 } });
  try {
    const database = client.db();
    for (const { name, options } of await database.listCollections({}, { nameOnly: false }).toArray()) {
      if (options?.validator) await database.command({ collMod: name, validator: {} });
      await database.collection(name).deleteMany({});
    }
  } finally {
    await client.close();
  }
}

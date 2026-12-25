// Added for crew-connect. See NOTICE.md.
import { MongoClient } from "mongodb";
import { describe, expect, inject, it } from "vitest";

describe("in-process MongoDB test server", () => {
  it("is a replica set that commits and aborts transactions across collections", async () => {
    const client = new MongoClient(inject("mongoUrl"), { serverSelectionTimeoutMS: 10_000 });
    try {
      const database = client.db(`spike-${crypto.randomUUID()}`);
      await expect(database.admin().command({ hello: 1 })).resolves.toMatchObject({ setName: expect.any(String) });
      const first = await database.createCollection("first");
      const second = await database.createCollection("second");

      await client.withSession(async (session) => {
        session.startTransaction();
        await first.insertOne({ kept: true }, { session });
        await second.insertOne({ kept: true }, { session });
        await session.commitTransaction();
        session.startTransaction();
        await first.insertOne({ kept: false }, { session });
        await second.insertOne({ kept: false }, { session });
        await session.abortTransaction();
      });

      await expect(first.countDocuments()).resolves.toBe(1);
      await expect(second.countDocuments()).resolves.toBe(1);
      await database.dropDatabase();
    } finally {
      await client.close();
    }
  });
});

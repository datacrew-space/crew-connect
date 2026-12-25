// Added for crew-connect. See NOTICE.md.
import { inject } from "vitest";

/** A URL for one database of its own on the shared test replica set, so suites cannot see each other's data. */
export function testMongoUrl(databaseName: string = `test_${crypto.randomUUID().replaceAll("-", "")}`): string {
  const url = new URL(inject("mongoUrl"));
  url.pathname = `/${databaseName}`;
  return url.toString();
}

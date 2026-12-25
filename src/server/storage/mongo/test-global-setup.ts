// Added for crew-connect. See NOTICE.md.
import type { TestProject } from "vitest/node";

import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import { printDiagnostics } from "../../../../scripts/ci-diagnostics.ts";

/** Pinned so a run never picks up another server release on its own. */
const mongoVersion = "8.0.9";

declare module "vitest" {
  interface ProvidedContext {
    /** Connection URL of the one-node replica set every suite shares, without a database name. */
    mongoUrl: string;
  }
}

/**
 * Start one in-process MongoDB replica set for the whole run. The first run downloads the server, which is why this
 * is not done inside a test. A server that cannot start fails the run; no suite is skipped.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const replicaSet = await MongoMemoryReplSet.create({
    binary: { version: mongoVersion },
    // The default cache is half the host memory, which a capped CI job does not have.
    instanceOpts: [{ launchTimeout: 60_000, args: ["--wiredTigerCacheSizeGB", "0.25"] }],
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  process.stdout.write(`[diag] vitest maxWorkers=${project.config.maxWorkers}\n`);
  printDiagnostics("tests start");
  project.provide("mongoUrl", replicaSet.getUri());
  return async () => {
    printDiagnostics("tests end");
    await replicaSet.stop();
  };
}

import type { ChildProcess } from "node:child_process";

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

// Runs the real Node entry point as a process: only that proves an exit code and that nothing was opened.
const repositoryRoot = resolve(import.meta.dirname, "../..");
const adminToken = "startup-test-admin-token";
const encryptionKey = "startup-test-encryption-key";

const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((done) => child.once("close", done));
      child.kill();
      await closed;
    }
  }
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("server entry point", { timeout: 90_000 }, () => {
  it.each([
    ["OOMOL_CONNECT_ADMIN_TOKEN", undefined],
    ["OOMOL_CONNECT_ADMIN_TOKEN", ""],
    ["OOMOL_CONNECT_ADMIN_TOKEN", " \t "],
    ["OOMOL_CONNECT_ENCRYPTION_KEY", undefined],
    ["OOMOL_CONNECT_ENCRYPTION_KEY", ""],
    ["OOMOL_CONNECT_ENCRYPTION_KEY", "   "],
  ])("refuses to start when %s is %j", async (variable, value) => {
    const server = await startServer({ [variable]: value });

    const code = await server.exit(30_000);

    expect(code).not.toBe(0);
    expect(server.output()).toContain(variable);
    expect(server.output()).not.toContain(adminToken);
    expect(server.output()).not.toContain(encryptionKey);
    expect(server.output()).not.toContain("connect server listening");
    expect(existsSync(server.dataDir)).toBe(false);
  });

  it("starts and answers the health check when both secrets are set", async () => {
    const server = await startServer({});

    await expect(server.health()).resolves.toBe(200);
  });
});

async function startServer(overrides: Record<string, string | undefined>): Promise<{
  dataDir: string;
  output(): string;
  exit(timeoutMs: number): Promise<number | null>;
  health(): Promise<number>;
}> {
  const root = await mkdtemp(join(tmpdir(), "connect-startup-"));
  directories.push(root);
  const dataDir = join(root, "data");
  const port = await freePort();
  // Only what Node needs to run, so no OOMOL_CONNECT_* value leaks in from the host.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    PORT: String(port),
    OOMOL_CONNECT_DATA_DIR: dataDir,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const values: Record<string, string | undefined> = {
    OOMOL_CONNECT_ADMIN_TOKEN: adminToken,
    OOMOL_CONNECT_ENCRYPTION_KEY: encryptionKey,
    ...overrides,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) env[name] = value;
  }

  const child = spawn(process.execPath, ["src/server/index.ts"], { cwd: repositoryRoot, env });
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const closed = new Promise<number | null>((done) => child.once("close", (code) => done(code)));

  return {
    dataDir,
    output: () => output,
    async exit(timeoutMs) {
      const timeout = sleep(timeoutMs, undefined, { ref: false }).then(() => {
        throw new Error(`The server kept running.\n${output}`);
      });
      return await Promise.race([closed, timeout]);
    },
    async health() {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline && child.exitCode === null) {
        try {
          return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })).status;
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          await sleep(200);
        }
      }
      throw new Error(`The server did not answer.\n${output}`);
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? done(address.port) : fail(new Error("No port"))));
    });
  });
}

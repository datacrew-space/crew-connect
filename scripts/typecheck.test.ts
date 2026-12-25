// Added for crew-connect. See NOTICE.md.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

interface ScriptRun {
  code: number;
  stderr: string;
}

/** Run the real type check script against a stand-in compiler, so no real project is compiled. */
async function typecheckWith(compiler: string, env: NodeJS.ProcessEnv = {}): Promise<ScriptRun> {
  const directory = await mkdtemp(join(tmpdir(), "connect-typecheck-"));
  directories.push(directory);
  const bin = join(directory, "node_modules/typescript/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "tsc"), compiler);
  return new Promise((done) => {
    execFile(
      process.execPath,
      [resolve("scripts/typecheck.ts")],
      { cwd: directory, env: { ...process.env, GOMEMLIMIT: undefined, ...env } },
      (error, _stdout, stderr) => done({ code: typeof error?.code === "number" ? error.code : 0, stderr }),
    );
  });
}

it("names a killed compiler with its project and signal, and fails the run", async () => {
  const run = await typecheckWith(`
    const project = process.argv[process.argv.indexOf("-p") + 1];
    if (project.startsWith("scripts/")) process.kill(process.pid, "SIGKILL");
    else console.log("checked " + project);
  `);

  expect(run.code).toBe(1);
  // Windows has no signals: a process that kills itself there only leaves exit code 1.
  const ending = process.platform === "win32" ? "exited with code 1" : "was killed by SIGKILL";
  expect(run.stderr).toContain(`[scripts] compiler ${ending}`);
  expect(run.stderr).toContain("checked src/tsconfig.json");
  expect(run.stderr).toContain("checked examples/tsconfig.json");
});

it("gives each compiler a memory limit, and keeps one that the caller set", async () => {
  const compiler = "console.log(`limit ${process.env.GOMEMLIMIT}`); process.exitCode = 2;";

  expect((await typecheckWith(compiler)).stderr).toContain("limit 3000MiB");
  expect((await typecheckWith(compiler, { GOMEMLIMIT: "5GiB" })).stderr).toContain("limit 5GiB");
});

it("reports every failing project's errors, in project order", async () => {
  const run = await typecheckWith(`
    console.log("error in " + process.argv[process.argv.indexOf("-p") + 1]);
    process.exitCode = 2;
  `);

  expect(run.code).toBe(1);
  expect(run.stderr.match(/error in \S+/g)).toEqual([
    "error in src/tsconfig.json",
    "error in scripts/tsconfig.json",
    "error in examples/tsconfig.json",
  ]);
});

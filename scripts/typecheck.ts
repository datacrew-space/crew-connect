// Modified from upstream OOMOL Connect for crew-connect. See NOTICE.md.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const rootDir = process.cwd();
const tscBin = join(rootDir, "node_modules/typescript/bin/tsc");
const buildInfoDir = join(rootDir, ".tmp/tsbuildinfo");
const projectConfigs: TypecheckProject[] = [
  { name: "src", path: "src/tsconfig.json" },
  { name: "scripts", path: "scripts/tsconfig.json" },
  { name: "examples", path: "examples/tsconfig.json" },
];

// The compiler is a Go program, which by default does not know how much memory a CI job may use. The src project
// then grows to the job's 4 GiB limit and is sometimes killed there. This soft limit makes it collect garbage in time:
// the measured peak fell from about 3900 MiB to 3600 MiB, with no change in duration.
const compilerMemoryLimit = "3000MiB";

interface TypecheckProject {
  name: string;
  path: string;
}

interface TypecheckResult {
  project: TypecheckProject;
  exitCode: number;
  output: string;
  signal: NodeJS.Signals | null;
}

await mkdir(buildInfoDir, { recursive: true });

const projects = selectProjects(process.argv.slice(2));
// One compiler at a time, so that their memory use does not add up within the CI job's limit.
const results: TypecheckResult[] = [];
for (const project of projects) {
  results.push(await typecheckProject(project));
}
const failedResults = results.filter((result) => result.exitCode !== 0);

for (const result of failedResults.length > 0 ? results : results.filter((result) => result.output)) {
  if (result.output) {
    process.stderr.write(result.output);
  }
}

for (const failure of failedResults.map(describeSilentFailure)) {
  if (failure) {
    process.stderr.write(`${failure}\n`);
  }
}

if (failedResults.length > 0) {
  process.exitCode = 1;
} else {
  console.log(`Typechecked ${projects.map((project) => project.name).join(", ")}.`);
}

/** A killed compiler writes nothing, so without this line the run would fail without a reason. */
function describeSilentFailure(result: TypecheckResult): string | undefined {
  const prefix = `[${result.project.name}] compiler`;
  if (result.signal) {
    return `${prefix} was killed by ${result.signal}; its type errors are unknown.`;
  }

  return result.output ? undefined : `${prefix} exited with code ${result.exitCode} and no output.`;
}

function typecheckProject(project: TypecheckProject): Promise<TypecheckResult> {
  return new Promise((resolve, reject) => {
    const outputChunks: Buffer[] = [];
    const child = spawn(
      process.execPath,
      [
        tscBin,
        "-p",
        project.path,
        "--incremental",
        "--tsBuildInfoFile",
        join(buildInfoDir, `${project.name}.tsbuildinfo`),
        "--pretty",
        "false",
      ],
      {
        cwd: rootDir,
        env: { GOMEMLIMIT: compilerMemoryLimit, ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    child.stdout.on("data", (chunk: Buffer) => outputChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => outputChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode, signal) => {
      resolve({
        project,
        exitCode: exitCode ?? 1,
        output: outputChunks.length > 0 ? `\n[${project.name}]\n${Buffer.concat(outputChunks).toString()}` : "",
        signal,
      });
    });
  });
}

function selectProjects(names: string[]): TypecheckProject[] {
  if (names.length === 0) {
    return projectConfigs;
  }

  const projectsByName = new Map(projectConfigs.map((project) => [project.name, project]));
  return names.map((name) => {
    const project = projectsByName.get(name);
    if (!project) {
      throw new Error(`Unknown typecheck project: ${name}.`);
    }

    return project;
  });
}

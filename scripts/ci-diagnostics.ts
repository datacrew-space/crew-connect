// Temporary: measures the CI runner. Removed before this pull request is ready.
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus, freemem, loadavg, totalmem } from "node:os";

function read(path: string): string {
  try {
    return readFileSync(path, "utf8").trim().replaceAll("\n", "; ");
  } catch {
    return "unavailable";
  }
}

export function printDiagnostics(label: string): void {
  const lines = [
    `parallelism=${availableParallelism()} cpus=${cpus().length} load=${loadavg().join(",")}`,
    `totalmem=${Math.round(totalmem() / 2 ** 20)}MiB freemem=${Math.round(freemem() / 2 ** 20)}MiB`,
    ...[
      "cpu.max",
      "cpu.stat",
      "memory.max",
      "memory.high",
      "memory.current",
      "memory.peak",
      "memory.swap.max",
      "memory.events",
    ].map((name) => `${name}: ${read(`/sys/fs/cgroup/${name}`)}`),
    ...["cpu", "io", "memory"].map((name) => `pressure ${name}: ${read(`/proc/pressure/${name}`)}`),
  ];
  process.stdout.write(lines.map((line) => `[diag ${label}] ${line}\n`).join(""));
}

export async function measureCompilers(): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }

  const variants: Variant[] = [
    ...repeat(2, { label: "src GOMEMLIMIT=3000MiB", projects: ["src"], env: { GOMEMLIMIT: "3000MiB" } }),
    ...repeat(2, { label: "src GOMEMLIMIT=3300MiB", projects: ["src"], env: { GOMEMLIMIT: "3300MiB" } }),
    ...repeat(2, { label: "src alone", projects: ["src"], env: {} }),
    ...repeat(1, { label: "all three at once", projects: ["src", "scripts", "examples"], env: {} }),
  ];
  for (const { label, projects, env } of variants) {
    let peakAnon = 0;
    const sample = setInterval(() => {
      const anon = /(?:^|; )anon (\d+)/.exec(read("/sys/fs/cgroup/memory.stat"))?.[1];
      peakAnon = Math.max(peakAnon, Number(anon ?? 0));
    }, 20);
    const before = events();
    const started = Date.now();
    const results = await Promise.all(projects.map((project) => measure(project, env)));
    clearInterval(sample);
    const after = events();
    process.stdout.write(
      `[diag] ${label}: ${results.join(" | ")} peakAnon=${Math.round(peakAnon / 2 ** 20)}MiB ` +
        `ms=${Date.now() - started} oom_kill+=${after.oomKill - before.oomKill} max+=${after.max - before.max}\n`,
    );
  }
}

interface Variant {
  label: string;
  projects: string[];
  env: Record<string, string>;
}

function repeat(times: number, variant: Variant): Variant[] {
  return Array.from({ length: times }, () => variant);
}

function events(): { max: number; oomKill: number } {
  const text = read("/sys/fs/cgroup/memory.events");
  return {
    max: Number(/(?:^|; )max (\d+)/.exec(text)?.[1]),
    oomKill: Number(/oom_kill (\d+)/.exec(text)?.[1]),
  };
}

function measure(project: string, env: Record<string, string>): Promise<string> {
  const buildInfo = `.tmp/diag-${project}.tsbuildinfo`;
  rmSync(buildInfo, { force: true });
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "node_modules/typescript/bin/tsc",
        "-p",
        `${project}/tsconfig.json`,
        "--incremental",
        "--tsBuildInfoFile",
        buildInfo,
        "--pretty",
        "false",
      ],
      { stdio: "ignore", env: { ...process.env, ...env } },
    );
    // The kernel must pick this compiler, never the runner, when the job's memory limit is reached.
    writeFileSync(`/proc/${child.pid}/oom_score_adj`, "1000");
    child.on("close", (code, signal) => resolve(`${project} exit=${code} signal=${signal}`));
  });
}

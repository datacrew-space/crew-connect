// Temporary: measures the CI runner. Removed before this pull request is ready.
import { readFileSync } from "node:fs";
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

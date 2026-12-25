// Temporary: measures the CI runner. Removed before this pull request is ready.
import { spawn } from "node:child_process";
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

export async function measureCompilers(): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }

  const variants: [string, string[][]][] = [
    ["src", [["src"]]],
    ["scripts", [["scripts"]]],
    ["examples", [["examples"]]],
    ["src checkers=2", [["src", "--checkers", "2"]]],
    ["src checkers=1", [["src", "--checkers", "1"]]],
    ["src singleThreaded", [["src", "--singleThreaded"]]],
    ["all three at once", [["src"], ["scripts"], ["examples"]]],
  ];
  process.stdout.write(`[diag] memory.stat: ${read("/sys/fs/cgroup/memory.stat")}\n`);
  for (const [label, compilers] of variants) {
    let cgroupPeak = 0;
    const sample = setInterval(() => {
      cgroupPeak = Math.max(cgroupPeak, Number(read("/sys/fs/cgroup/memory.current")));
    }, 20);
    const started = Date.now();
    const results = await Promise.all(compilers.map(([project, ...flags]) => measure(project!, flags)));
    clearInterval(sample);
    process.stdout.write(
      `[diag] ${label}: ${results.join(" | ")} cgroupPeak=${Math.round(cgroupPeak / 2 ** 20)}MiB ` +
        `ms=${Date.now() - started} events=${read("/sys/fs/cgroup/memory.events")}\n`,
    );
  }
}

function measure(project: string, flags: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["node_modules/typescript/bin/tsc", "-p", `${project}/tsconfig.json`, "--noEmit", ...flags],
      { stdio: "ignore" },
    );
    let peakKib = 0;
    const sample = setInterval(() => {
      const value = /VmHWM:\s+(\d+) kB/.exec(read(`/proc/${child.pid}/status`))?.[1];
      peakKib = Math.max(peakKib, Number(value ?? 0));
    }, 20);
    child.on("close", (code, signal) => {
      clearInterval(sample);
      resolve(`${project} rss=${Math.round(peakKib / 1024)}MiB exit=${code} signal=${signal}`);
    });
  });
}

// Usage: REPS=5 WARMUP=1 TASKS=lookup MODES=tools,codemode node bench.ts (warm-up reps are saved, not summarized)
import { appendFileSync, mkdirSync } from "node:fs";

const BASE = process.env.BENCH_URL ?? "http://localhost:8787";
const REPS = Number(process.env.REPS ?? 3);
const TASKS = (
  process.env.TASKS ?? "lookup,eu-shipped,top-sku,priority-emails"
).split(",");
const MODES = (
  process.env.MODES ?? "tools,codemode,codemode-typed,codemode-typed-par"
).split(",");
const WARMUP = Number(process.env.WARMUP ?? 1);
const params = new URLSearchParams();
for (const k of ["model", "effort", "cache", "latency", "maxchars"]) {
  const v = process.env[k.toUpperCase()];
  if (v) params.set(k, v);
}

// $ per 1M tokens; cache write is 1.25x input for the 5-minute TTL (Anthropic pricing, 2026-11)
const PRICES: Record<string, { in: number; out: number; read: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, read: 0.2 },
  "claude-sonnet-5-5": { in: 2, out: 10, read: 0.1 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, read: 0.01 }
};

type Row = Record<string, number | string | boolean | null>;
const cost = (r: Row) => {
  const p = PRICES[r.model as string];
  if (!p) return NaN;
  const n = (k: string) => Number(r[k]);
  return (
    (n("input") * p.in +
      n("cacheWrite") * p.in * 1.25 +
      n("cacheRead") * p.read +
      n("output") * p.out) /
    1e6
  );
};

mkdirSync("results", { recursive: true });
const file = `results/${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
const rows: Row[] = [];

for (let rep = 0; rep < WARMUP + REPS; rep++) {
  const warmup = rep < WARMUP;
  // Rotating the order keeps any one mode from always running first
  const order = MODES.map((_, i) => MODES[(i + rep) % MODES.length]);
  for (const task of TASKS) {
    for (const mode of order) {
      params.set("task", task);
      params.set("mode", mode);
      const res = await fetch(`${BASE}/run?${params}`);
      const row = (await res.json()) as Row;
      if (!res.ok) {
        console.error(`rep ${rep} ${task}/${mode}:`, row.error);
        continue;
      }
      row.warmup = warmup;
      appendFileSync(file, JSON.stringify(row) + "\n");
      if (!warmup) rows.push(row);
      console.log(
        `${warmup ? "warm" : `rep ${rep - WARMUP}`} ${task.padEnd(16)} ${mode.padEnd(15)} ${row.correct ? "ok  " : "FAIL"} trips=${row.roundTrips} in=${Number(row.input) + Number(row.cacheWrite) + Number(row.cacheRead)} out=${row.output} ${row.ms}ms`
      );
    }
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const summary: Record<string, Record<string, string | number>> = {};
for (const task of TASKS) {
  for (const mode of MODES) {
    const g = rows.filter((r) => r.task === task && r.mode === mode);
    if (!g.length) continue;
    const m = (f: (r: Row) => number) => Math.round(mean(g.map(f)));
    summary[`${task} / ${mode}`] = {
      correct: `${g.filter((r) => r.correct).length}/${g.length}`,
      trips: Number(mean(g.map((r) => Number(r.roundTrips))).toFixed(1)),
      "in total": m(
        (r) => Number(r.input) + Number(r.cacheWrite) + Number(r.cacheRead)
      ),
      "cache read": m((r) => Number(r.cacheRead)),
      out: m((r) => Number(r.output)),
      ms: m((r) => Number(r.ms)),
      "$/run": Number(mean(g.map(cost)).toFixed(4))
    };
  }
}
console.table(summary);
console.log(`raw runs: ${file}`);

/**
 * rule-ai-profile.ts — Rule AI × 人类录像集的**整局仿真 profile 台架**。
 *
 * 用途：把「Rule AI 在 x202 上的整局仿真」作为**唯一负载**跑在**主进程**里
 * （worker 池不进 profiler），供 `bun --cpu-prof` 采样；同时给出无插桩的
 * 墙钟吞吐读数（ms/tick），用于优化前后 A/B。
 *
 * 与既有工具的关系：
 *   · `auto-goal-game.ts` 走 WorkerPool（并行、跨进程）⇒ CPU profile 采不到；
 *   · `profile-and-analyze.ts` 只跑 God AI（`runSimulation`）；
 *   · 本工具复用 `auto-goal-game-run.ts::runGameTask` + `defaultGameTask`
 *     ⇒ 与面板**同口径**（同缺省参数、同决策周期、同确定性世界）。
 *
 * 用法：
 *   # 无插桩计时（A/B 用）
 *   bun tools/perf/rule-ai-profile.ts --limit 40
 *   # 采集 CPU profile
 *   bun --cpu-prof --cpu-prof-dir=tools/perf/results --cpu-prof-name=rule-x202.cpuprofile \
 *     tools/perf/rule-ai-profile.ts --limit 40
 *   # 分析（既有分析器，按函数 / 模块自耗时聚合）
 *   bun tools/perf/profile-and-analyze.ts --analyze-only=tools/perf/results/rule-x202.cpuprofile --topN=40
 */
import { readFileSync } from 'node:fs'
import { defaultGameTask, runGameTask } from '../sim/human-replay/auto-goal-game-run'

function argStr(argv: string[], flag: string, dflt: string): string {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1]! : dflt
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v > 0 ? v : dflt
}

const replaysPath = argStr(
  process.argv.slice(2),
  '--replays',
  'nn-demo/human-classic35-hard-x202.ndjson',
)
const limit = Math.floor(argNum(process.argv.slice(2), '--limit', 40))
const warmup = Math.floor(argNum(process.argv.slice(2), '--warmup', 5))
const quiet = process.argv.includes('--quiet')

const lines = readFileSync(replaysPath, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const picked: { game: number; line: string }[] = []
for (let g = 0; g < lines.length && picked.length < limit; g++)
  picked.push({ game: g, line: lines[g]! })

/** 跑一批（warmup 或计时）；返回 {wallMs, ticks, wins}。 */
function runBatch(games: { game: number; line: string }[]): {
  wallMs: number
  ticks: number
  wins: number
} {
  const t0 = performance.now()
  let ticks = 0
  let wins = 0
  for (const g of games) {
    const task = { ...defaultGameTask(g.game, g.line, g.game), skipHumanArm: true }
    const row = runGameTask(task)
    ticks += row.ticks
    if (row.win) wins++
  }
  return { wallMs: performance.now() - t0, ticks, wins }
}

// --- warmup：热 JIT，不计时（同一批游戏，种子固定 ⇒ 结果可复现）---
if (warmup > 0) {
  const w = runBatch(picked.slice(0, Math.min(warmup, picked.length)))
  if (!quiet)
    console.error(
      `[warmup] ${Math.min(warmup, picked.length)} games ticks=${w.ticks} win=${w.wins} ${w.wallMs.toFixed(0)}ms`,
    )
}

// --- timed ---
const r = runBatch(picked)
const perTick = r.wallMs / Math.max(1, r.ticks)
console.log(
  `# rule-ai-profile: games=${picked.length} replays=${replaysPath} ` +
    `ticks=${r.ticks} wall=${r.wallMs.toFixed(0)}ms win=${r.wins} ` +
    `perGame=${(r.wallMs / picked.length).toFixed(1)}ms perTick=${perTick.toFixed(4)}ms`,
)

#!/usr/bin/env bun
/**
 * eval-option-low-gate.ts — P′-4c G1/G2 配对门（executor 臂 vs option-low 臂）。
 *
 * 每个 (stage, seed) 跑两局（同一 seed、同一 God-AI RNG 种子）：
 *   · exec 臂：`--policy hier-option`（冻结 option 执行器）；
 *   · low 臂：`--policy option-low`（执行器 + option-conditioned 低层 head + μ 采样）。
 *
 * 两道门：
 *   G1（--alpha 0）：逐局 outcome/ticks/kills/enemyHits 必须完全相同（零训练等价；
 *      逐 tick 世界哈希的严格版在 tests/nn/option-low-executor.test.ts）。
 *   G2（--alpha 0.5 默认）：low 臂胜率 ≥ exec 臂 − 3pp（冻结 head 的探索不崩）。
 *
 * Usage:
 *   bun tools/sim/eval-option-low-gate.ts --alpha 0   --out tmp/option-low-g1
 *   bun tools/sim/eval-option-low-gate.ts --alpha 0.5 --out tmp/option-low-g2
 *   # 小批：--games-per-stage 2 --stages 2000-2004 --workers 4
 *   # 补缺（集群缺行）：--only 2008:2000000002,2010:2000000002
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultWorkerCount, WorkerPool } from '../lib/worker-pool'
import type { StageJson } from '../../src/nn/config-stage'
import { courseStagesOf, parseCourseJsonc } from './eval-course-ckpt'
import type { GateRow, GateTask } from './eval-option-low-gate-worker'

const DEFAULT_LEVEL = 'nn-training/levels/classic35.jsonc'
const DEFAULT_OPTION_WEIGHTS =
  'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json'
const DEFAULT_LOW_WEIGHTS = 'tmp/option-low-warm/weights.json'

function arg(name: string, fallback = ''): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback
}

/** `--only stage:seed,...` → 过滤键集合（空集 = 跑整块面板）。 */
export function parseOnly(s: string): Set<string> {
  return new Set(
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  )
}

function parseRange(s: string): number[] {
  const out: number[] = []
  for (const part of s.split(',')) {
    if (part.includes('-')) {
      const [a, b] = part.split('-').map((x) => parseInt(x, 10))
      for (let i = a; i <= b; i++) out.push(i)
    } else out.push(parseInt(part, 10))
  }
  return out
}

interface LevelJson {
  stages?: StageJson[]
  difficulty?: string
  max_ticks?: number
  player?: { lives?: number; level?: number }
}

/** McNemar 精确二项检验（两侧；b/c = 不一致对数）。 */
export function mcnemarExact(b: number, c: number): number {
  const n = b + c
  if (n === 0) return 1
  const logFact = Array.from({ length: n + 1 }, () => 0)
  logFact[0] = 0
  for (let i = 1; i <= n; i++) logFact[i] = logFact[i - 1] + Math.log(i)
  const m = Math.min(b, c)
  let logSum = -Infinity
  for (let k = 0; k <= m; k++) {
    const l = logFact[n] - logFact[k] - logFact[n - k] - n * Math.log(2)
    logSum =
      logSum === -Infinity ? l : Math.max(logSum, l) + Math.log1p(Math.exp(-Math.abs(logSum - l)))
  }
  return Math.min(1, 2 * Math.exp(logSum))
}

/**
 * G3 判据的统计面：逐对差（low.win − exec.win ∈ {−1,0,1}）的 95% 下界（pp）。
 *
 * `LCB = 配对差均值 − 1.96 × 配对差标准误`（DECISIONS 口径；SE 用样本标准差 ddof=1）。
 * n=1 时 SE 记 0（下界=均值）；n=0 全 0 —— 调用方只应在 n≥哨兵局数时判决。
 */
export function pairedLcbPp(diffs: readonly number[]): {
  meanPp: number
  sePp: number
  lcbPp: number
} {
  const n = diffs.length
  if (n === 0) return { meanPp: 0, sePp: 0, lcbPp: 0 }
  const mean = diffs.reduce((a, b) => a + b, 0) / n
  if (n < 2) return { meanPp: mean * 100, sePp: 0, lcbPp: mean * 100 }
  const varSum = diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)
  const se = Math.sqrt(varSum / n)
  return { meanPp: mean * 100, sePp: se * 100, lcbPp: (mean - 1.96 * se) * 100 }
}

async function main(): Promise<void> {
  // 门禁要求两臂同一推理后端：worker 的 native 首用 attestation 可能在**第一条腿中途**
  // 降级（native→wasm），使同一 worker 的 exec/low 跨后端比较（差 ~1 ulp 就足以分叉）。
  // 统一强制 wasm/TS —— G1 只判行为等价，不判速度。
  process.env.NN_NATIVE = '0'
  const levelPath = arg('level', DEFAULT_LEVEL)
  const optionWeightsPath = arg('option-weights', DEFAULT_OPTION_WEIGHTS)
  const lowWeightsPath = arg('low-weights', DEFAULT_LOW_WEIGHTS)
  const alpha = Number(arg('alpha', '0.5'))
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    console.error(`[gate] --alpha 必须在 [0,1]，收到 ${arg('alpha')}`)
    process.exit(2)
  }
  /** `g2` = 历史 G1/G2 门；`g3` = G3 判据（700 局配对，LCB>0）。 */
  const passMode = arg('pass-mode', 'g2')
  if (passMode !== 'g2' && passMode !== 'g3') {
    console.error(`[gate] --pass-mode 非法（${passMode}；只认 g2|g3）`)
    process.exit(2)
  }
  const stageIds = parseRange(arg('stages', '2000-2034'))
  const gamesPerStage = parseInt(arg('games-per-stage', '20'), 10)
  const seed0 = parseInt(arg('seed0', '2000000001'), 10)
  const forceV6 = arg('force-v6', '0') === '1'
  const holdNull = arg('hold-null', '0') === '1'
  const workers = parseInt(arg('workers', String(defaultWorkerCount())), 10)
  const outDir = arg('out', `tmp/option-low-gate/a${alpha}`)
  // 补缺批次：只跑指定 `stage:seed`（集群缺行时由 worker/option_low_gate 调）。
  // 空集 = 整块面板；非空时 summary 的 `games` < stages×gamesPerStage 是正常的。
  const only = parseOnly(arg('only', ''))

  const level = parseCourseJsonc(readFileSync(levelPath, 'utf8')) as LevelJson
  const stages = courseStagesOf(level as unknown as Parameters<typeof courseStagesOf>[0])
  if (!stages || stages.length === 0) {
    console.error(`[gate] ${levelPath} 没有 stages`)
    process.exit(2)
  }
  const difficulty = arg('difficulty', level.difficulty ?? 'hard')
  const maxTicks = parseInt(arg('max-ticks', String(level.max_ticks ?? 36000)), 10)
  const lives = level.player?.lives ?? null
  const playerLevel = level.player?.level ?? null

  const tasks: GateTask[] = []
  let id = 0
  for (const sid of stageIds) {
    const local = sid - 2000
    const s = stages[local]
    if (!s) {
      console.error(`[gate] stage ${sid} 不存在（local=${local}）`)
      process.exit(2)
    }
    for (let g = 0; g < gamesPerStage; g++) {
      const seed = seed0 + g
      if (only.size > 0 && !only.has(`${sid}:${seed}`)) continue
      tasks.push({
        id: id++,
        stageLocal: local,
        stage: s as unknown as StageJson,
        stageName: s.name ?? String(sid),
        seed,
        difficulty,
        maxTicks,
        lives,
        level: playerLevel,
        optionWeightsPath,
        lowWeightsPath,
        alpha,
        forceV6,
        holdNull,
      })
    }
  }
  if (tasks.length === 0) {
    console.error(`[gate] --only 未命中任何 (stage,seed)（${[...only].join(',')}）`)
    process.exit(2)
  }

  console.log(
    `[gate] level=${levelPath} stages=${stageIds.length} games/stage=${gamesPerStage} ` +
      `alpha=${alpha} forceV6=${forceV6} holdNull=${holdNull} workers=${workers} maxTicks=${maxTicks}` +
      (only.size > 0 ? ` only=${tasks.length}` : ''),
  )
  const pool = new WorkerPool<GateTask, GateRow>(
    () => new Worker(new URL('./eval-option-low-gate-worker.ts', import.meta.url).href),
    workers,
    'option-low-gate',
  )
  const started = Date.now()
  const progressStep = Math.max(1, Math.floor(tasks.length / 10))
  const rows = await pool.runBatch(tasks, (n) => {
    if (n % progressStep === 0 || n === tasks.length) {
      console.log(`[gate] ${n}/${tasks.length} (${((Date.now() - started) / 1000).toFixed(0)}s)`)
    }
  })
  // Worker 线程常驻会挂住事件循环（CLI 不退出）——收完就终止。
  pool.terminate()
  const bad = rows.find((r) => (r as unknown as { error?: string }).error)
  if (bad) {
    console.error(`[gate] worker failed: ${(bad as unknown as { error: string }).error}`)
    process.exit(1)
  }
  const ok = rows.filter(Boolean)
  const execWins = ok.filter((r) => r.exec.win).length
  const lowWins = ok.filter((r) => r.low.win).length
  const both = ok.filter((r) => r.exec.win && r.low.win).length
  const neither = ok.filter((r) => !r.exec.win && !r.low.win).length
  const onlyExec = ok.filter((r) => r.exec.win && !r.low.win).length
  const onlyLow = ok.filter((r) => !r.exec.win && r.low.win).length
  const mismatches =
    alpha === 0 && !forceV6
      ? ok.filter(
          (r) =>
            r.exec.outcome !== r.low.outcome ||
            r.exec.ticks !== r.low.ticks ||
            r.exec.kills !== r.low.kills ||
            r.exec.enemyHits !== r.low.enemyHits,
        )
      : []
  const winRateExec = execWins / ok.length
  const winRateLow = lowWins / ok.length
  const deltaPp = (winRateLow - winRateExec) * 100
  const p = mcnemarExact(onlyExec, onlyLow)
  // G3：逐 (stage, seed) 配对差（low.win − exec.win）的 95% 下界。
  const diffs = ok.map((r) => (r.low.win ? 1 : 0) - (r.exec.win ? 1 : 0))
  const lcb = pairedLcbPp(diffs)
  const pass =
    forceV6 || holdNull
      ? true // 归因臂：只报读数，不判门
      : alpha === 0
        ? mismatches.length === 0 && execWins === lowWins
        : passMode === 'g3'
          ? lcb.lcbPp > 0
          : deltaPp >= -3
  const mean = (xs: number[]): number =>
    xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
  const armMeans = (arm: 'exec' | 'low') => {
    const rows2 = ok.map((r) => r[arm])
    const slots = rows2[0]?.slotWindows.length ?? 0
    const slotTotals = Array.from({ length: slots }, (_, i) =>
      rows2.reduce((a, r) => a + (r.slotWindows[i] ?? 0), 0),
    )
    return {
      shots: +mean(rows2.map((r) => r.playerShots)).toFixed(1),
      damage: +mean(rows2.map((r) => r.playerDamageTaken)).toFixed(1),
      kills: +mean(rows2.map((r) => r.kills)).toFixed(2),
      ticks: +mean(rows2.map((r) => r.ticks)).toFixed(0),
      slotWindows: slotTotals,
    }
  }
  const summary = {
    gate: forceV6
      ? holdNull
        ? 'DIAG-v6-hold-null'
        : 'DIAG-v6-contract-control'
      : alpha === 0
        ? 'G1-zero-training-equivalence'
        : 'G2-frozen-head-mix-sanity',
    alpha,
    passMode,
    forceV6,
    holdNull,
    level: levelPath,
    optionWeights: optionWeightsPath,
    lowWeights: lowWeightsPath,
    stages: stageIds,
    gamesPerStage,
    seed0,
    only: only.size > 0 ? [...only].sort() : null,
    difficulty,
    maxTicks,
    games: ok.length,
    execWins,
    lowWins,
    execWinRate: +winRateExec.toFixed(4),
    lowWinRate: +winRateLow.toFixed(4),
    deltaPp: +deltaPp.toFixed(2),
    both,
    neither,
    onlyExec,
    onlyLow,
    mcnemarP: +p.toFixed(6),
    pairedDiffPp: +lcb.meanPp.toFixed(2),
    pairedSePp: +lcb.sePp.toFixed(2),
    lcbPp: +lcb.lcbPp.toFixed(2),
    strictMismatches: alpha === 0 && !forceV6 ? mismatches.length : null,
    mismatchSample: mismatches.slice(0, 5),
    pass,
    means: { exec: armMeans('exec'), low: armMeans('low') },
    elapsedSec: +((Date.now() - started) / 1000).toFixed(1),
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'rows.jsonl'), ok.map((r) => JSON.stringify(r)).join('\n') + '\n')
  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(`[gate] ${summary.gate} alpha=${alpha}`)
  console.log(
    `[gate] exec ${execWins}/${ok.length} (${(winRateExec * 100).toFixed(2)}%) · ` +
      `low ${lowWins}/${ok.length} (${(winRateLow * 100).toFixed(2)}%) · ` +
      `Δ ${deltaPp >= 0 ? '+' : ''}${deltaPp.toFixed(2)}pp · McNemar p=${p.toFixed(4)}`,
  )
  console.log(
    `[gate] paired diff=${lcb.meanPp >= 0 ? '+' : ''}${lcb.meanPp.toFixed(2)}pp ` +
      `SE=${lcb.sePp.toFixed(2)}pp LCB95=${lcb.lcbPp >= 0 ? '+' : ''}${lcb.lcbPp.toFixed(2)}pp ` +
      `(mode=${passMode})`,
  )
  if (alpha === 0 && !forceV6) {
    console.log(`[gate] strict mismatches=${mismatches.length}（outcome/ticks/kills/enemyHits）`)
  }
  const m = summary.means
  console.log(
    `[gate] means: exec shots=${m.exec.shots} dmg=${m.exec.damage} k=${m.exec.kills} ` +
      `t=${m.exec.ticks} slots=${JSON.stringify(m.exec.slotWindows)}`,
  )
  console.log(
    `[gate]        low  shots=${m.low.shots} dmg=${m.low.damage} k=${m.low.kills} ` +
      `t=${m.low.ticks} slots=${JSON.stringify(m.low.slotWindows)}`,
  )
  console.log(
    `[gate] ${pass ? 'PASS' : 'FAIL'} · out=${outDir}` +
      (only.size > 0 ? '（--only 补缺批次，不判门）' : ''),
  )
  if (!pass && only.size === 0) process.exit(1)
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}

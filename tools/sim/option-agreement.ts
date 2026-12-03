#!/usr/bin/env bun
/**
 * option-agreement.ts — 选择层一致率诊断（2026-12-03）。
 *
 * 回答一个问题：学到策略 54.29% vs E1 天花板 74.00% 的 19.7pp，
 * **是「NN 选错」还是「NN 看不到」**？
 *
 * 做法：同一条世界轨迹上，驱动侧 = 冻结 def 策略（HierOptionExecutor / E2′ 委派），
 * 观测侧 = God 全链（只读）提供 tagger 意图；每 replan 窗口比对槽位。
 *
 * 输出（stdout 尾部 + `--out` JSONL）：
 *   · 总体一致率、分层一致率（opening / base_pressure / ring / combat）；
 *   · 6×6 混淆矩阵（行 = 策略槽，列 = tagger 槽）；
 *   · 局级：一致率与 win 的关系（四分位胜率）—— 一致率若与胜负无关，
 *     说明「选对频率」不是瓶颈，问题在关键帧/执行时序。
 *
 * 用法：
 *   bun tools/sim/option-agreement.ts --weights <def.it408.json> --games 700 \
 *     --seed0 2000000001 --max-ticks 36000 --out tmp/agreement/rows.jsonl
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import { allEnemiesCleared } from '../../src/game/SimulationEffects'
import type { OptionTargetMode } from '../../src/ai/intent/options'
import { OptionAgreementProbe } from '../../src/nn/option-agreement-probe'

interface Args {
  weights: string
  games: number
  seed0: number
  maxTicks: number
  replanTicks: number
  targetMode: OptionTargetMode
  out: string
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    weights: '',
    games: 700,
    seed0: 2000000001,
    maxTicks: 36000,
    replanTicks: 0,
    targetMode: 'nearest',
    out: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--weights') a.weights = argv[++i]
    else if (k === '--games') a.games = parseInt(argv[++i], 10)
    else if (k === '--seed0') a.seed0 = parseInt(argv[++i], 10)
    else if (k === '--max-ticks') a.maxTicks = parseInt(argv[++i], 10)
    else if (k === '--replan-ticks') a.replanTicks = parseInt(argv[++i], 10)
    else if (k === '--target-mode') {
      const v = argv[++i]
      if (v !== 'nearest' && v !== 'defense') {
        console.error(`[agreement] --target-mode 非法: ${v}`)
        process.exit(2)
      }
      a.targetMode = v
    } else if (k === '--out') a.out = argv[++i]
    else {
      console.error(`[agreement] 未知参数 ${k}`)
      process.exit(2)
    }
  }
  if (!a.weights) {
    console.error('[agreement] --weights required')
    process.exit(2)
  }
  return a
}

interface GameRow {
  stage: number
  seed: number
  win: boolean
  ticks: number
  replans: number
  agree: number
  /** 逐层：窗口数 / 一致数。 */
  layers: Record<string, [number, number]>
  /** 6×6 混淆：conf[policy][tag]。 */
  conf: number[][]
}

function runGame(stageIndex: number, seed: number, weightsText: string, a: Args): GameRow {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES
  const probe = new OptionAgreementProbe(world, {
    weightsText,
    seed,
    replanEvery: a.replanTicks > 0 ? a.replanTicks : undefined,
    targetMode: a.targetMode,
  })
  const sim = new Simulation(world, probe)
  const stage = STAGES[stageIndex]
  world.loadStageData(stage, stageIndex)
  probe.reset()

  let t = 0
  while (t < a.maxTicks) {
    if (world.state !== 'playing') break
    sim.tick()
    probe.endFrame()
    t++
  }

  const layers: Record<string, [number, number]> = {}
  const conf: number[][] = Array.from({ length: 6 }, () => Array<number>(6).fill(0))
  let agree = 0
  for (const r of probe.records) {
    const L = (layers[r.layer] ??= [0, 0])
    L[0]++
    if (r.slot === r.tagSlot) {
      L[1]++
      agree++
    }
    conf[r.slot][r.tagSlot]++
  }
  const cleared = world.state === 'stageclear' || allEnemiesCleared(world)
  return {
    stage: stageIndex,
    seed,
    win: cleared,
    ticks: t,
    replans: probe.records.length,
    agree,
    layers,
    conf,
  }
}

function main(): void {
  const a = parseArgs(process.argv.slice(2))
  const weightsText = readFileSync(a.weights, 'utf8')
  const nStages = STAGES.length
  const rows: GameRow[] = []
  for (let g = 0; g < a.games; g++) {
    const stageIndex = g % nStages
    const seed = a.seed0 + Math.floor(g / nStages)
    rows.push(runGame(stageIndex, seed, weightsText, a))
  }

  // ── 聚合 ────────────────────────────────────────────────────────────
  const totWin = rows.filter((r) => r.win).length
  const totReplans = rows.reduce((s, r) => s + r.replans, 0)
  const totAgree = rows.reduce((s, r) => s + r.agree, 0)
  const layerKeys = ['opening', 'base_pressure', 'ring', 'combat']
  const layerAgg: Record<string, [number, number]> = {}
  for (const k of layerKeys) layerAgg[k] = [0, 0]
  for (const r of rows) {
    for (const k of layerKeys) {
      const v = r.layers[k]
      if (!v) continue
      layerAgg[k][0] += v[0]
      layerAgg[k][1] += v[1]
    }
  }
  const conf: number[][] = Array.from({ length: 6 }, () => Array<number>(6).fill(0))
  for (const r of rows)
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) conf[i][j] += r.conf[i][j]

  // ★ 主指标 = **option 级（3 类）**一致率。槽级会被 pathMode 干扰：tagger 只在
  // CLEAR（1.5% 标签）上给 break，策略却偏爱 HUNT_break ⇒ 6 槽一致率系统性偏低且
  // 不反映「选对 option」这件事。balanced acc = 三类召回的算术平均（多数类是 HUNT）。
  const conf3: number[][] = Array.from({ length: 3 }, () => Array<number>(3).fill(0))
  for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) conf3[i >> 1][j >> 1] += conf[i][j]
  const rowSum = conf3.map((r) => r.reduce((a, b) => a + b, 0))
  const diag = conf3.map((r, i) => r[i])
  const total3 = rowSum.reduce((a, b) => a + b, 0)
  const agree3 = diag.reduce((a, b) => a + b, 0)
  const recall3 = diag.map((d, i) => (rowSum[i] ? d / rowSum[i] : null))
  const colSum = [0, 1, 2].map((j) => conf3.reduce((s2, r) => s2 + r[j], 0))
  const balancedAcc =
    recall3.filter((v) => v !== null).reduce((a, b) => a + (b as number), 0) /
    Math.max(1, recall3.filter((v) => v !== null).length)

  // 局级：按一致率四分位看胜率（一致率与胜负是否相关）。
  const sorted = [...rows].sort(
    (x, y) => x.agree / Math.max(1, x.replans) - y.agree / Math.max(1, y.replans),
  )
  const q = Math.floor(sorted.length / 4)
  const quartiles = [0, 1, 2, 3].map((i) => {
    const seg = sorted.slice(i * q, i === 3 ? sorted.length : (i + 1) * q)
    const wr = seg.filter((r) => r.win).length / Math.max(1, seg.length)
    const ar =
      seg.reduce((s, r) => s + r.agree / Math.max(1, r.replans), 0) / Math.max(1, seg.length)
    return { quartile: i + 1, n: seg.length, agree: ar, winRate: wr }
  })

  const out = {
    weights: a.weights,
    games: rows.length,
    window: { stages: nStages, seed0: a.seed0, maxTicks: a.maxTicks, replanTicks: a.replanTicks },
    winRate: totWin / Math.max(1, rows.length),
    agreement: totReplans ? totAgree / totReplans : 0,
    replans: totReplans,
    layers: Object.fromEntries(
      layerKeys.map((k) => [
        k,
        {
          windows: layerAgg[k][0],
          agreement: layerAgg[k][0] ? layerAgg[k][1] / layerAgg[k][0] : null,
        },
      ]),
    ),
    /** 主读数：option 级（3 类）一致率。 */
    agreement3: total3 ? agree3 / total3 : 0,
    balancedAcc3: balancedAcc,
    conf3,
    /** 诊断：槽级（6 类，含 pathMode）。 */
    conf,
    quartiles,
  }

  console.log(
    `[agreement] games=${rows.length} win=${(out.winRate * 100).toFixed(2)}% ` +
      `windows=${totReplans} agreement3=${(out.agreement3 * 100).toFixed(2)}% ` +
      `balancedAcc3=${(out.balancedAcc3 * 100).toFixed(2)}% ` +
      `(slot-level=${(out.agreement * 100).toFixed(2)}%)`,
  )
  console.log('  conf3 (row=policy option, col=tagger option)  rowTotals:')
  for (let i = 0; i < 3; i++)
    console.log(
      `    [${i}] ${conf3[i].join('	')}   n=${rowSum[i]} recall=${recall3[i] === null ? 'n/a' : ((recall3[i] as number) * 100).toFixed(1) + '%'}`,
    )
  console.log(`  colTotals (tagger 类分布): ${colSum.join(' / ')}`)
  for (const k of layerKeys) {
    const v = layerAgg[k]
    const pct = v[0] ? ((v[1] / v[0]) * 100).toFixed(2) + '%' : 'n/a'
    console.log(`  layer ${k.padEnd(14)} windows=${v[0]} agree=${pct}`)
  }
  console.log('  conf (row=policy, col=tagger):')
  for (let i = 0; i < 6; i++) console.log(`    [${i}] ${conf[i].join('\t')}`)
  for (const qq of quartiles) {
    console.log(
      `  Q${qq.quartile} n=${qq.n} agree=${(qq.agree * 100).toFixed(1)}% ` +
        `win=${(qq.winRate * 100).toFixed(1)}%`,
    )
  }

  if (a.out) {
    mkdirSync(dirname(a.out), { recursive: true })
    writeFileSync(a.out, JSON.stringify(out, null, 1), 'utf8')
    writeFileSync(
      `${a.out}.games.jsonl`,
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    )
    console.log(`  -> ${a.out}`)
  }
}

main()

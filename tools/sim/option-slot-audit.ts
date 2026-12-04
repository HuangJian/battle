#!/usr/bin/env bun
/**
 * option-slot-audit.ts — P-C：六槽成对分歧率 + 条件价值审计（2026-12-03）。
 *
 * 回答 postmortem §P-C 的两个问题：
 *   ① 六个槽在**同一世界状态**下产出的命令真的不同吗？（槽 0≡1 已知退化）
 *   ② 每个槽被策略选中时，反事实价值是否显著 > 0？（值 CI 含 0 ⇒ 该槽没有可辨识价值）
 *
 * 做法（预注册 `tmp/pc-prereg.v1.json`）：
 *   · 驱动 = 冻结 champion（def it408 + defense，replan=30），逐窗口记录实际槽；
 *   · 每个 replan 窗口，用同一 World 调 `buildOptionCommand(s, …)` 得 6 条命令，
 *     算 15 对逐字节分歧；
 *   · 6 个分支各自 `cloneWorld` + `HierOptionExecutor(rlPick: () => s)` 跑 H=120：
 *     前 30 拍记录 (玩家格, 朝向, 开火) 作行为分歧，结束时用
 *     `counterfactualWindowScore` 打分。同一窗口 6 条分支共用 God RNG 种子（CRN）。
 *
 * 条件价值：CV_s = score(s) − max_{t≠s} score(t)，只在**策略实际选中 s** 的窗口上取均值；
 * 另报全窗口 margin、唯一 argmax margin、策略 argmax 率与 regret。
 *
 * 用法：
 *   bun tools/sim/option-slot-audit.ts --weights <def.json> --shard 0/12 --out tmp/pc/shard-0
 *   bun tools/sim/option-slot-audit.ts --report tmp/pc        # 聚合 report.json/md
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL, type Direction } from '../../src/constants'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import type { InputLike } from '../../src/game/Input'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import { RNG } from '../../src/utils/RNG'
import type { OptionTargetMode } from '../../src/ai/intent/options'
import {
  OPTION_DIM,
  OPTION_SLOT_IDS,
  OPTION_SLOT_MASK,
  buildOptionCommand,
} from '../../src/ai/intent/options'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'
import { basePressure } from '../../src/nn/intent-rl-reward'
import { cloneWorld, restoreWorld } from '../../src/snapshot/WorldSerializer'
import { withFrozenIdCounterForDiagnostics } from '../../src/game/ids'
import { countBaseWall } from './rl-reward'
import { counterfactualWindowScore, countEnemies } from './window-score'

interface Args {
  weights: string
  games: number
  seed0: number
  maxTicks: number
  replanTicks: number
  targetMode: OptionTargetMode
  horizon: number
  behaviorTicks: number
  shard: number
  shards: number
  out: string
  report: string
  noBranches: boolean
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    weights: '',
    games: 210,
    seed0: 2000000001,
    maxTicks: 36000,
    replanTicks: 30,
    targetMode: 'defense',
    horizon: 120,
    behaviorTicks: 30,
    shard: 0,
    shards: 1,
    out: '',
    report: '',
    noBranches: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--weights') a.weights = argv[++i]
    else if (k === '--games') a.games = parseInt(argv[++i], 10)
    else if (k === '--seed0') a.seed0 = parseInt(argv[++i], 10)
    else if (k === '--max-ticks') a.maxTicks = parseInt(argv[++i], 10)
    else if (k === '--replan-ticks') a.replanTicks = parseInt(argv[++i], 10)
    else if (k === '--horizon') a.horizon = parseInt(argv[++i], 10)
    else if (k === '--behavior-ticks') a.behaviorTicks = parseInt(argv[++i], 10)
    else if (k === '--target-mode') {
      const v = argv[++i]
      if (v !== 'nearest' && v !== 'defense') {
        console.error(`[pc] --target-mode 非法: ${v}`)
        process.exit(2)
      }
      a.targetMode = v
    } else if (k === '--shard') {
      const [i0, n] = argv[++i].split('/').map((x) => parseInt(x, 10))
      if (!(n > 0) || !(i0 >= 0) || i0 >= n) {
        console.error('[pc] --shard 需 i/n')
        process.exit(2)
      }
      a.shard = i0
      a.shards = n
    } else if (k === '--out') a.out = argv[++i]
    else if (k === '--report') a.report = argv[++i]
    else if (k === '--no-branches') a.noBranches = true
    else {
      console.error(`[pc] 未知参数 ${k}`)
      process.exit(2)
    }
  }
  return a
}

/** 命令逐字节键（槽 → 执行语义的完整身份）。 */
function cmdKey(slot: number, world: World, threatened: boolean, mode: OptionTargetMode): string {
  const c = buildOptionCommand(slot, world, threatened, mode)
  const t = c.target ? `${c.target.col},${c.target.row}` : ''
  return `${c.option}|${c.targetKind}|${c.targetId ?? ''}|${t}|${c.pathMode}|${c.param}`
}

function playerCell(world: World): [number, number] {
  const p = world.player
  if (!p) return [-1, -1]
  return [Math.floor((p.x + p.w / 2) / CELL), Math.floor((p.y + p.h / 2) / CELL)]
}

interface WindowRow {
  stage: number
  seed: number
  tick: number
  actual: number
  scores: number[]
}

interface ShardSummary {
  shard: number
  shards: number
  games: number
  wins: number
  windows: number
  /** pair[a][b] = 命令不同的窗口数（a<b 使用；对称写入）。 */
  pairCmd: number[][]
  /** pair[a][b] = 前 30 拍行为至少一拍不同的窗口数。 */
  pairBeh: number[][]
  /** pair[a][b] = 第 30 拍结束格不同的窗口数。 */
  pairEnd: number[][]
  /** 6 条命令全不相同的窗口数。 */
  allDistinct: number
  /** 6 条命令全部相同的窗口数。 */
  allSame: number
  meta: {
    weights: string
    seed0: number
    games: number
    maxTicks: number
    replanTicks: number
    targetMode: OptionTargetMode
    horizon: number
    behaviorTicks: number
    noBranches: boolean
  }
}

/** 单槽反事实分支：clone → 强制槽跑 H 拍 → 窗口分 + 前 N 拍行为签名。 */
function runBranch(
  world: World,
  slot: number,
  branchSeed: number,
  a: Args,
): { score: number; sig: string; end: string } {
  const w = new World()
  restoreWorld(w, cloneWorld(world))
  const bexec = new HierOptionExecutor(w, {
    rlPick: () => slot,
    replanEvery: a.replanTicks,
    targetMode: a.targetMode,
    rng: new RNG(branchSeed),
    // 六槽审计必须用真 BREAK（2026-12-04 默认翻转为 HUNT 委托后，槽 1 会与槽 0 重复）。
    breakSlot: true,
  })
  const sim = new Simulation(w, bexec)
  const phi0 = basePressure(w)
  const enemies0 = countEnemies(w)
  const kills0 = w.killCount
  const lives0 = w.lives
  let wallNow = countBaseWall(w)
  let wallLoss = 0
  let sig = ''
  for (let h = 0; h < a.horizon; h++) {
    const dir: Direction | null = bexec.getMoveDirection()
    const fire = bexec.isFiring()
    sim.tick()
    if (h < a.behaviorTicks) {
      const [c, r] = playerCell(w)
      sig += `${c},${r},${dir ?? 'x'},${fire ? 1 : 0};`
    }
    bexec.endFrame()
    const wall = countBaseWall(w)
    if (wall < wallNow) {
      wallLoss += wallNow - wall
      wallNow = wall
    }
    if (w.state !== 'playing') break
  }
  const score = counterfactualWindowScore(
    w.killCount - kills0,
    Math.max(0, lives0 - w.lives),
    wallLoss,
    phi0 - basePressure(w),
    enemies0 - countEnemies(w),
  )
  const [ec, er] = playerCell(w)
  return { score, sig, end: `${ec},${er},${w.state}` }
}

function zeros(): number[][] {
  return Array.from({ length: OPTION_DIM }, () => Array<number>(OPTION_DIM).fill(0))
}

function bump(m: number[][], a: number, b: number): void {
  m[a][b]++
  m[b][a]++
}

/** 一局：champion 驱动 + 逐窗口审计。 */
function runGame(
  stageIndex: number,
  seed: number,
  weightsText: string,
  a: Args,
  rows: WindowRow[],
  sum: ShardSummary,
): { win: boolean; ticks: number } {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  // classic35 是**自定义关**（id 2000+i）：课程 `player.level=0`、`loadIndex=0`（与
  // export-eval-game 的自定义关路径一致）。用难度默认 1★ 或真实关号会让行为偏离 eval。
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES

  const exec = new HierOptionExecutor(world, {
    weightsText,
    replanEvery: a.replanTicks,
    targetMode: a.targetMode,
    recordDecisionTrace: true,
    rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
    // 审计对象是六个**语义不同**的槽 ⇒ 主 rollout 也要真 BREAK（与 cmdKey 对齐）。
    breakSlot: true,
  })

  const audit = (tick: number, actual: number, threatened: boolean): void => {
    const keys = Array.from({ length: OPTION_DIM }, (_, s) =>
      cmdKey(s, world, threatened, a.targetMode),
    )
    let allSame = true
    let allDistinct = true
    for (let x = 0; x < OPTION_DIM; x++) {
      for (let y = x + 1; y < OPTION_DIM; y++) {
        if (keys[x] !== keys[y]) {
          bump(sum.pairCmd, x, y)
          allSame = false
        } else {
          allDistinct = false
        }
      }
    }
    if (allSame) sum.allSame++
    if (allDistinct) sum.allDistinct++

    // CRN：同窗口 6 条分支同一个 God RNG 种子 + 同一 id 分配序列。
    const branchSeed = (Math.imul(seed ^ tick, 0x9e3779b1) ^ (tick + 1)) >>> 0
    const scores = Array<number>(OPTION_DIM).fill(0)
    if (!a.noBranches) {
      const sigs: string[] = []
      const ends: string[] = []
      for (let s = 0; s < OPTION_DIM; s++) {
        const b = withFrozenIdCounterForDiagnostics(() => runBranch(world, s, branchSeed, a))
        scores[s] = b.score
        sigs.push(b.sig)
        ends.push(b.end)
      }

      for (let x = 0; x < OPTION_DIM; x++) {
        for (let y = x + 1; y < OPTION_DIM; y++) {
          if (sigs[x] !== sigs[y]) bump(sum.pairBeh, x, y)
          if (ends[x] !== ends[y]) bump(sum.pairEnd, x, y)
        }
      }
    }

    rows.push({ stage: stageIndex, seed, tick, actual, scores })
    sum.windows++
  }

  const probe = new AuditProbe(exec, audit)
  const sim = new Simulation(world, probe)
  const stage = STAGES[stageIndex]
  // 自定义关：eval 的 loadIndex 恒 0（stageIndex 只用于选 STAGES 布局）。
  world.loadStageData(stage, 0)
  exec.reset()

  let t = 0
  while (t < a.maxTicks) {
    if (world.state !== 'playing') break
    sim.tick()
    probe.endFrame()
    t++
  }
  sum.games++
  return { win: world.state === 'stageclear', ticks: t }
}

/** InputLike 包装：在 replan 决策落地后（world 尚未 tick）触发审计。 */
class AuditProbe implements InputLike {
  private lastAudited = -1
  constructor(
    private exec: HierOptionExecutor,
    private audit: (tick: number, slot: number, threatened: boolean) => void,
  ) {}

  getMoveDirection(): Direction | null {
    const dir = this.exec.getMoveDirection()
    this.maybeAudit()
    return dir
  }

  isFiring(): boolean {
    const fire = this.exec.isFiring()
    this.maybeAudit()
    return fire
  }

  wasItemPressed(): false {
    return false
  }

  endFrame(): void {
    this.exec.endFrame()
  }

  reset(): void {
    this.exec.reset()
    this.lastAudited = -1
  }

  private maybeAudit(): void {
    const trace = this.exec.decisionTrace()
    const last = trace[trace.length - 1]
    if (!last || last.tick === this.lastAudited) return
    this.lastAudited = last.tick
    this.audit(last.tick, last.slot, last.threatened)
  }
}

// ── 聚合报告 ──────────────────────────────────────────────────────────

function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 4294967296
  }
}

/** 按局做 cluster bootstrap：每个 resample 重抽 210 局，再拼接局内值。 */
function clusterCI(
  byGame: number[][],
  seed: number,
  B = 10000,
): { mean: number; lo: number; hi: number; n: number } {
  const n = byGame.reduce((s, xs) => s + xs.length, 0)
  if (n === 0) return { mean: Number.NaN, lo: Number.NaN, hi: Number.NaN, n: 0 }
  const all = byGame.flat()
  const mean = all.reduce((s, x) => s + x, 0) / n
  const rnd = lcg(seed)
  const means: number[] = []
  for (let b = 0; b < B; b++) {
    let acc = 0
    let cnt = 0
    for (let g = 0; g < byGame.length; g++) {
      const xs = byGame[Math.floor(rnd() * byGame.length)]
      for (let i = 0; i < xs.length; i++) {
        acc += xs[i]
        cnt++
      }
    }
    means.push(acc / Math.max(1, cnt))
  }
  means.sort((x, y) => x - y)
  return { mean, lo: means[Math.floor(0.025 * B)], hi: means[Math.floor(0.975 * B)], n }
}

interface Ci {
  mean: number
  lo: number
  hi: number
  n: number
}

interface Report {
  panel: {
    games: number
    windows: number
    winRate: number
    seeds: string
    horizon: number
    behaviorTicks: number
  }
  pairwise: {
    command: number[][]
    behavior: number[][]
    endpoint: number[][]
    allDistinctShare: number
    anyDifferentShare: number
  }
  policy: { argmaxRate: number; strictArgmaxRate: number; meanRegret: number }
  slots: Array<{
    slot: number
    id: string
    masked: boolean
    selected: number
    selectedShare: number
    meanScore: number
    bestShare: number
    minCmdDivergence: number
    cmdDivergence: number[]
    behaviorDivergence: number[]
    cv: Ci
    divergencePass: boolean
    valuePass: boolean
    keep: boolean
  }>
  allMargin: Ci[]
  bestMargin: Ci[]
}

/** 按局分组（cluster bootstrap 的重采样单位 = 一局）。 */
function groupByGame(rows: WindowRow[], value: (r: WindowRow) => number | null): number[][] {
  const map = new Map<string, number[]>()
  for (const r of rows) {
    const v = value(r)
    if (v === null) continue
    const key = `${r.stage}:${r.seed}`
    let arr = map.get(key)
    if (!arr) {
      arr = []
      map.set(key, arr)
    }
    arr.push(v)
  }
  return [...map.keys()].sort().map((k) => map.get(k)!)
}

/** 可行动作空间里的“其他槽”最大分：masked 槽不是可选项，不参与比较。 */
function otherMax(scores: number[], s: number): number {
  let other = -Infinity
  for (let t = 0; t < OPTION_DIM; t++) {
    if (t !== s && OPTION_SLOT_MASK[t] === 1) other = Math.max(other, scores[t])
  }
  return other
}

function report(dir: string): void {
  const files = readdirSync(dir).filter((f) => /^shard-\d+\.summary\.json$/.test(f))
  if (files.length === 0) {
    console.error(`[pc] ${dir} 下没有 shard-*.summary.json`)
    process.exit(2)
  }
  let windows = 0
  let games = 0
  let wins = 0
  let allDistinct = 0
  let allSame = 0
  const pairCmd = zeros()
  const pairBeh = zeros()
  const pairEnd = zeros()
  const rows: WindowRow[] = []
  for (const f of files) {
    const s = JSON.parse(readFileSync(join(dir, f), 'utf8')) as ShardSummary
    windows += s.windows
    games += s.games
    wins += s.wins
    allDistinct += s.allDistinct
    allSame += s.allSame
    for (let a = 0; a < OPTION_DIM; a++)
      for (let b = 0; b < OPTION_DIM; b++) {
        pairCmd[a][b] += s.pairCmd[a][b]
        pairBeh[a][b] += s.pairBeh[a][b]
        pairEnd[a][b] += s.pairEnd[a][b]
      }
    const rp = join(dir, f.replace('.summary.json', '.rows.jsonl'))
    for (const line of readFileSync(rp, 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as WindowRow)
    }
  }

  const slots = Array.from({ length: OPTION_DIM }, (_, s) => {
    const sel = rows.filter((r) => r.actual === s)
    const cv = clusterCI(
      groupByGame(rows, (r) =>
        r.actual === s && r.actual >= 0 ? r.scores[s] - otherMax(r.scores, s) : null,
      ),
      12345 + s,
    )
    // 分歧门只看可行动作空间：masked 槽本来就不能被选中，不构成“重复槽”。
    const legal = Array.from({ length: OPTION_DIM }, (_, t) => t).filter(
      (t) => t !== s && OPTION_SLOT_MASK[t] === 1,
    )
    const div = Array.from({ length: OPTION_DIM }, (_, t) =>
      t === s ? 1 : windows > 0 ? pairCmd[s][t] / windows : 0,
    )
    const minDiv = Math.min(...legal.map((t) => div[t]))
    const beh = Array.from({ length: OPTION_DIM }, (_, t) =>
      t === s ? 1 : windows > 0 ? pairBeh[s][t] / windows : 0,
    )
    const meanScore = rows.reduce((acc, r) => acc + r.scores[s], 0) / Math.max(1, rows.length)
    let bestCount = 0
    for (const r of rows) {
      let best = -Infinity
      for (let t = 0; t < OPTION_DIM; t++) {
        if (OPTION_SLOT_MASK[t] === 1) best = Math.max(best, r.scores[t])
      }
      if (r.scores[s] === best) bestCount++
    }
    const divPass = minDiv >= 0.1
    const valPass = cv.n >= 30 && cv.lo > 0
    return {
      slot: s,
      id: OPTION_SLOT_IDS[s],
      masked: OPTION_SLOT_MASK[s] !== 1,
      selected: sel.length,
      selectedShare: windows > 0 ? sel.length / windows : 0,
      meanScore,
      bestShare: bestCount / Math.max(1, rows.length),
      minCmdDivergence: minDiv,
      cmdDivergence: div,
      behaviorDivergence: beh,
      cv,
      divergencePass: divPass,
      valuePass: valPass,
      keep: divPass && valPass,
    }
  })

  // 策略 argmax 命中率 + regret（一次扫描）。
  let argmaxHits = 0
  let strictHits = 0
  let regretSum = 0
  for (const r of rows) {
    let best = -Infinity
    let bestSlot = -1
    let tie = false
    for (let s = 0; s < OPTION_DIM; s++) {
      if (OPTION_SLOT_MASK[s] !== 1) continue
      const v = r.scores[s]
      if (v > best) {
        best = v
        bestSlot = s
        tie = false
      } else if (v === best) {
        tie = true
      }
    }
    if (tie) bestSlot = -1
    if (r.scores[r.actual] === best) argmaxHits++
    if (!tie && bestSlot === r.actual) strictHits++
    regretSum += best - r.scores[r.actual]
  }

  const out: Report = {
    panel: {
      games,
      windows,
      winRate: games > 0 ? wins / games : 0,
      seeds: '2000000001-2000000006',
      horizon: 120,
      behaviorTicks: 30,
    },
    pairwise: {
      command: pairCmd.map((r) => r.map((c) => c / Math.max(1, windows))),
      behavior: pairBeh.map((r) => r.map((c) => c / Math.max(1, windows))),
      endpoint: pairEnd.map((r) => r.map((c) => c / Math.max(1, windows))),
      allDistinctShare: allDistinct / Math.max(1, windows),
      anyDifferentShare: 1 - allSame / Math.max(1, windows),
    },
    policy: {
      argmaxRate: argmaxHits / Math.max(1, rows.length),
      strictArgmaxRate: strictHits / Math.max(1, rows.length),
      meanRegret: regretSum / Math.max(1, rows.length),
    },
    slots,
    allMargin: slots.map((_, i) =>
      clusterCI(
        groupByGame(rows, (r) => r.scores[i] - otherMax(r.scores, i)),
        900 + i,
      ),
    ),
    bestMargin: slots.map((_, i) =>
      clusterCI(
        groupByGame(rows, (r) => {
          let best = -Infinity
          let second = -Infinity
          let bestSlot = -1
          let tie = false
          for (let s = 0; s < OPTION_DIM; s++) {
            if (OPTION_SLOT_MASK[s] !== 1) continue
            const v = r.scores[s]
            if (v > best) {
              second = best
              best = v
              bestSlot = s
              tie = false
            } else if (v === best) {
              tie = true
            } else if (v > second) second = v
          }
          return bestSlot === i && !tie ? best - second : null
        }),
        950 + i,
      ),
    ),
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'report.json'), JSON.stringify(out, null, 1))
  const md = renderMd(out)
  writeFileSync(join(dir, 'report.md'), md)
  console.log(md)
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

function ci(v: { mean: number; lo: number; hi: number; n: number }): string {
  if (v.n === 0) return 'n/a'
  return `${v.mean.toFixed(3)} [${v.lo.toFixed(3)}, ${v.hi.toFixed(3)}] n=${v.n}`
}

function renderMd(o: Report): string {
  const lines: string[] = []
  lines.push('# P-C option 六槽成对分歧率与条件价值')
  lines.push('')
  lines.push(
    `panel: ${o.panel.games} 局 / ${o.panel.windows} 窗口，win=${pct(o.panel.winRate)}；` +
      `槽间至少一对不同 ${pct(o.pairwise.anyDifferentShare)}、六槽全异 ${pct(o.pairwise.allDistinctShare)}；` +
      `策略 argmax=${pct(o.policy.argmaxRate)}` +
      `（严格 ${pct(o.policy.strictArgmaxRate)}），mean regret=${o.policy.meanRegret.toFixed(3)}`,
  )
  lines.push('')
  lines.push(
    '| 槽 | 选中率 | 均分 | 最优占比 | min 命令分歧 | min 行为分歧 | CV(选中时) | 分歧门 | 价值门 | 保留 |',
  )
  lines.push('|---|---|---|---|---|---|---|---|---|---|')
  for (const s of o.slots) {
    lines.push(
      `| ${s.slot} ${s.id}${s.masked ? ' (masked)' : ''} | ${pct(s.selectedShare)} | ` +
        `${s.meanScore.toFixed(2)} | ${pct(s.bestShare)} | ` +
        `${pct(s.minCmdDivergence)} | ${pct(
          Math.min(
            ...s.behaviorDivergence.filter((_, t) => t !== s.slot && OPTION_SLOT_MASK[t] === 1),
          ),
        )} | ${ci(s.cv)} | ` +
        `${s.divergencePass ? '✓' : '✗'} | ${s.valuePass ? '✓' : '✗'} | ${s.keep ? '✓' : '✗'} |`,
    )
  }
  lines.push('')
  lines.push(
    '判据：命令最小成对分歧 ≥10%；CV（策略选中该槽的窗口，score(s) − max 其他槽）' +
      '按局 cluster bootstrap 95% LCB > 0 且 n≥30。槽 0/1 应逐字节相同（自检）。',
  )
  return lines.join('\n')
}

function main(): void {
  const a = parseArgs(process.argv.slice(2))
  if (a.report) {
    report(a.report)
    return
  }
  if (!a.weights) {
    console.error('[pc] --weights 或 --report 必填')
    process.exit(2)
  }
  const weightsText = readFileSync(a.weights, 'utf8')
  const sum: ShardSummary = {
    shard: a.shard,
    shards: a.shards,
    games: 0,
    wins: 0,
    windows: 0,
    pairCmd: zeros(),
    pairBeh: zeros(),
    pairEnd: zeros(),
    allDistinct: 0,
    allSame: 0,
    meta: {
      weights: a.weights,
      seed0: a.seed0,
      games: a.games,
      maxTicks: a.maxTicks,
      replanTicks: a.replanTicks,
      targetMode: a.targetMode,
      horizon: a.horizon,
      behaviorTicks: a.behaviorTicks,
      noBranches: a.noBranches,
    },
  }
  const rows: WindowRow[] = []
  const games: Array<{ stage: number; seed: number; win: boolean; ticks: number }> = []
  const nStages = STAGES.length
  for (let g = a.shard; g < a.games; g += a.shards) {
    const stageIndex = g % nStages
    const seed = a.seed0 + Math.floor(g / nStages)
    // 每局从同一 id 计数器起跑：eval 每局新进程，id 序列不跨局累积；
    // 否则 `genId()` 全局计数器会让第 2 局起的行为逐渐偏离 eval（实测 +6pp）。
    const r = withFrozenIdCounterForDiagnostics(() =>
      runGame(stageIndex, seed, weightsText, a, rows, sum),
    )
    if (r.win) sum.wins++
    games.push({ stage: stageIndex, seed, ...r })
  }
  if (!a.out) {
    console.error('[pc] --out required')
    process.exit(2)
  }
  mkdirSync(a.out, { recursive: true })
  const stem = join(a.out, `shard-${a.shard}`)
  writeFileSync(`${stem}.summary.json`, JSON.stringify(sum, null, 1))
  writeFileSync(`${stem}.rows.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  writeFileSync(`${stem}.games.jsonl`, games.map((r) => JSON.stringify(r)).join('\n') + '\n')
  console.log(
    `[pc] shard ${a.shard}/${a.shards} games=${sum.games} windows=${sum.windows} ` +
      `win=${((100 * sum.wins) / Math.max(1, sum.games)).toFixed(2)}% -> ${a.out}`,
  )
}

main()

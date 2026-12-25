#!/usr/bin/env bun
/**
 * pd-first-divergence.ts — P-D.1：only_god 池的**首个行为分歧点**定位（2026-12-03）。
 *
 * 面板 = `tmp/e1-gap/{def-policy,god}/rows.jsonl` 里 God 赢、def-policy 输的 120 局。
 * 同一 World、同一 seed：def-policy（HierOptionExecutor，def it408 + defense）与
 * GodAIInput 每拍各给一次动作；两者在分歧前逐拍相同，所以同一 World 足够。
 * 首个 `(moveDir, firing)` 不同处即分歧点；只定位，不做窗口替换（P-D.2）。
 *
 * 用法：
 *   bun tools/sim/pd-first-divergence.ts --out tmp/pd --shard 0/12
 *   bun tools/sim/pd-first-divergence.ts --report tmp/pd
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
import { GodAIInput, DEFAULT_GOD_AI_PARAMS } from '../../src/ai/GodAIInput'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'
import { countBaseIntruders } from '../../src/nn/danger-metrics'
import { countBaseWall } from './rl-reward'
import { countEnemies } from './window-score'

interface Args {
  defRows: string
  godRows: string
  weights: string
  out: string
  report: string
  shard: number
  shards: number
  maxTicks: number
  limit: number
  control: 'def' | 'god'
}

interface GameRef {
  stageId: number
  seed: number
}

interface Divergence {
  stageId: number
  seed: number
  tick: number
  dirA: string | null
  fireA: boolean
  dirB: string | null
  fireB: boolean
  kind: 'dir' | 'fire' | 'both'
  slot: number
  slotTraceLen: number
  traceLen: number
  replanTick: boolean
  ringIntruders: number
  threatened: boolean | null
  kills: number
  lives: number
  baseWall: number
  aliveEnemies: number
  playerCell: string
  phase: 'opening' | 'early' | 'mid' | 'late'
}

interface GameResult {
  stageId: number
  seed: number
  endedTick: number
  state: string
  divergence: Divergence | null
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    defRows: 'tmp/e1-gap/def-policy/rows.jsonl',
    godRows: 'tmp/e1-gap/god/rows.jsonl',
    weights: 'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json',
    out: '',
    report: '',
    shard: 0,
    shards: 1,
    maxTicks: 36000,
    limit: 0,
    control: 'def',
  }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--def-rows') a.defRows = argv[++i]
    else if (k === '--god-rows') a.godRows = argv[++i]
    else if (k === '--weights') a.weights = argv[++i]
    else if (k === '--out') a.out = argv[++i]
    else if (k === '--report') a.report = argv[++i]
    else if (k === '--max-ticks') a.maxTicks = parseInt(argv[++i], 10)
    else if (k === '--limit') a.limit = parseInt(argv[++i], 10)
    else if (k === '--control') {
      const v = argv[++i]
      if (v !== 'def' && v !== 'god') {
        console.error(`[pd] --control 非法: ${v}`)
        process.exit(2)
      }
      a.control = v
    } else if (k === '--shard') {
      const [i0, n] = argv[++i].split('/').map((x) => parseInt(x, 10))
      if (!(n > 0) || !(i0 >= 0) || i0 >= n) {
        console.error('[pd] --shard 需 i/n')
        process.exit(2)
      }
      a.shard = i0
      a.shards = n
    } else {
      console.error(`[pd] 未知参数 ${k}`)
      process.exit(2)
    }
  }
  return a
}

function phaseOf(tick: number): Divergence['phase'] {
  if (tick < 300) return 'opening'
  if (tick < 1500) return 'early'
  if (tick < 5500) return 'mid'
  return 'late'
}

function playerCell(world: World): string {
  const p = world.player
  if (!p) return '-1,-1'
  return `${Math.floor((p.x + p.w / 2) / CELL)},${Math.floor((p.y + p.h / 2) / CELL)}`
}

function poolOf(a: Args): GameRef[] {
  const read = (f: string): Array<Record<string, unknown>> =>
    readFileSync(f, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
  const d = new Map<string, Record<string, unknown>>()
  for (const r of read(a.defRows)) d.set(`${r.stageId as string}:${r.seed as unknown as string}`, r)
  const pool: GameRef[] = []
  for (const g of read(a.godRows)) {
    const key = `${g.stageId as string}:${g.seed as unknown as string}`
    const ours = d.get(key)
    if (g.win === true && ours && ours.win === false) {
      pool.push({ stageId: Number(g.stageId), seed: Number(g.seed) })
    }
  }
  pool.sort((x, y) => x.stageId - y.stageId || x.seed - y.seed)
  return a.limit > 0 ? pool.slice(0, a.limit) : pool
}

/** 同一 World 上两套策略的同步输入；A 的动作真正驱动世界。 */
class DualInput implements InputLike {
  diverged = false
  rec: Divergence | null = null
  private lastTick = -1

  constructor(
    private world: World,
    private stageId: number,
    private seed: number,
    private a: InputLike,
    private b: GodAIInput,
    private slotFn: () => number,
    private traceFn: () => { tick: number; slot: number; threatened: boolean } | null,
    private slotTraceLenFn: () => number,
    private traceLenFn: () => number,
  ) {}

  getMoveDirection(): Direction | null {
    const dirA = this.a.getMoveDirection()
    const fireA = this.a.isFiring()
    const dirB = this.b.getMoveDirection()
    const fireB = this.b.isFiring()
    const f = this.world.frame
    if (!this.diverged && this.lastTick !== f) {
      this.lastTick = f
      if (dirA !== dirB || fireA !== fireB) {
        const last = this.traceFn()
        const trace = last && last.tick === f ? last : null
        this.diverged = true
        this.rec = {
          stageId: this.stageId,
          seed: this.seed,
          tick: f,
          dirA,
          fireA,
          dirB,
          fireB,
          kind: dirA !== dirB && fireA !== fireB ? 'both' : dirA !== dirB ? 'dir' : 'fire',
          slot: this.slotFn(),
          slotTraceLen: this.slotTraceLenFn(),
          traceLen: this.traceLenFn(),
          replanTick: f % 30 === 0,
          ringIntruders: countBaseIntruders(this.world),
          threatened: trace ? trace.threatened : null,
          kills: this.world.killCount,
          lives: this.world.lives,
          baseWall: countBaseWall(this.world),
          aliveEnemies: countEnemies(this.world),
          playerCell: playerCell(this.world),
          phase: phaseOf(f),
        }
      }
    }
    return dirA
  }

  isFiring(): boolean {
    return this.a.isFiring()
  }

  wasItemPressed(): false {
    return false
  }

  endFrame(): void {
    this.a.endFrame()
    this.b.endFrame()
  }

  reset(): void {
    this.a.reset()
    this.b.reset()
    this.diverged = false
    this.rec = null
    this.lastTick = -1
  }
}

function runGame(ref: GameRef, weightsText: string, a: Args): GameResult {
  const world = new World()
  world.rng.reseed(ref.seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES

  const rngSeed = (ref.seed ^ 0x9e3779b9) >>> 0
  const defExec =
    a.control === 'god'
      ? null
      : new HierOptionExecutor(world, {
          weightsText,
          rng: new RNG(rngSeed),
          replanEvery: 30,
          targetMode: 'defense',
          recordDecisionTrace: true,
        })
  const aInput: InputLike =
    defExec ?? new GodAIInput(world, { ...DEFAULT_GOD_AI_PARAMS }, new RNG(rngSeed))
  const god = new GodAIInput(world, { ...DEFAULT_GOD_AI_PARAMS }, new RNG(rngSeed))
  const dual = new DualInput(
    world,
    ref.stageId,
    ref.seed,
    aInput,
    god,
    () => (defExec ? (defExec.slotTrace[defExec.slotTrace.length - 1] ?? -1) : -1),
    () => {
      if (!defExec) return null
      const tr = defExec.decisionTrace()
      return tr[tr.length - 1] ?? null
    },
    () => (defExec ? defExec.slotTrace.length : 0),
    () => (defExec ? defExec.decisionTrace().length : 0),
  )
  const sim = new Simulation(world, dual)
  const stageIdx = ref.stageId - 2000
  world.loadStageData(STAGES[stageIdx], 0)
  dual.reset()

  let t = 0
  while (t < a.maxTicks && world.state === 'playing' && !dual.diverged) {
    sim.tick()
    dual.endFrame()
    t++
  }
  return {
    stageId: ref.stageId,
    seed: ref.seed,
    endedTick: t,
    state: world.state,
    divergence: dual.rec,
  }
}

function quantile(xs: number[], q: number): number {
  if (xs.length === 0) return Number.NaN
  const s = [...xs].sort((x, y) => x - y)
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))]
}

function report(dir: string): void {
  const files = readdirSync(dir).filter((f) => /^shard-\d+\.jsonl$/.test(f))
  const rows: GameResult[] = []
  for (const f of files) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as GameResult)
    }
  }
  const div = rows.filter((r) => r.divergence).map((r) => r.divergence!)
  const ticks = div.map((d) => d.tick)
  const phases = { opening: 0, early: 0, mid: 0, late: 0 }
  const kinds = { dir: 0, fire: 0, both: 0 }
  const slots: Record<string, number> = {}
  let replanTicks = 0
  for (const d of div) {
    phases[d.phase]++
    kinds[d.kind]++
    slots[d.slot] = (slots[d.slot] ?? 0) + 1
    if (d.replanTick) replanTicks++
  }
  const byStage = new Map<number, number[]>()
  for (const d of div) {
    let xs = byStage.get(d.stageId)
    if (!xs) {
      xs = []
      byStage.set(d.stageId, xs)
    }
    xs.push(d.tick)
  }
  const out = {
    panel: { games: rows.length, diverged: div.length, noDivergence: rows.length - div.length },
    ticks: {
      min: ticks.length ? Math.min(...ticks) : null,
      p25: quantile(ticks, 0.25),
      median: quantile(ticks, 0.5),
      p75: quantile(ticks, 0.75),
      max: ticks.length ? Math.max(...ticks) : null,
    },
    phases,
    phaseShare: Object.fromEntries(
      Object.entries(phases).map(([k, v]) => [k, div.length ? v / div.length : null]),
    ),
    kinds,
    slots,
    replanShare: div.length ? replanTicks / div.length : null,
    threatenedShare: (() => {
      const known = div.filter((d) => d.threatened !== null)
      return known.length ? known.filter((d) => d.threatened === true).length / known.length : null
    })(),
    threatenedKnown: div.filter((d) => d.threatened !== null).length,
    meanAtDivergence: {
      kills: div.length ? div.reduce((s, d) => s + d.kills, 0) / div.length : null,
      lives: div.length ? div.reduce((s, d) => s + d.lives, 0) / div.length : null,
      baseWall: div.length ? div.reduce((s, d) => s + d.baseWall, 0) / div.length : null,
    },
    perStage: [...byStage.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([stageId, xs]) => ({
        stageId,
        n: xs.length,
        median: quantile(xs, 0.5),
        min: Math.min(...xs),
        max: Math.max(...xs),
      })),
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'report.json'), JSON.stringify(out, null, 1))
  const lines: string[] = []
  lines.push('# P-D.1 only_god 首个行为分歧点')
  lines.push('')
  lines.push(
    `games=${out.panel.games} diverged=${out.panel.diverged} noDivergence=${out.panel.noDivergence}`,
  )
  lines.push(
    `tick min=${out.ticks.min} p25=${out.ticks.p25} median=${out.ticks.median} ` +
      `p75=${out.ticks.p75} max=${out.ticks.max}`,
  )
  lines.push(
    `phase opening=${out.phases.opening} early=${out.phases.early} mid=${out.phases.mid} ` +
      `late=${out.phases.late}`,
  )
  lines.push(
    `kind dir=${out.kinds.dir} fire=${out.kinds.fire} both=${out.kinds.both}; ` +
      `replan=${out.replanShare}; slots=${JSON.stringify(out.slots)}; ` +
      `threatened=${out.threatenedShare}`,
  )
  lines.push(
    `at divergence: kills=${out.meanAtDivergence.kills?.toFixed(2)} ` +
      `lives=${out.meanAtDivergence.lives?.toFixed(2)} baseWall=${out.meanAtDivergence.baseWall?.toFixed(2)}`,
  )
  lines.push('')
  lines.push('| stage | n | median | min | max |')
  lines.push('|---|---|---|---|---|')
  for (const s of out.perStage)
    lines.push(`| ${s.stageId} | ${s.n} | ${s.median} | ${s.min} | ${s.max} |`)
  writeFileSync(join(dir, 'report.md'), lines.join('\n'))
  console.log(lines.join('\n'))
}

function main(): void {
  const a = parseArgs(process.argv.slice(2))
  if (a.report) {
    report(a.report)
    return
  }
  if (!a.out) {
    console.error('[pd] --out 或 --report 必填')
    process.exit(2)
  }
  const pool = poolOf(a)
  const weightsText = readFileSync(a.weights, 'utf8')
  const rows: GameResult[] = []
  for (let i = a.shard; i < pool.length; i += a.shards) {
    rows.push(runGame(pool[i], weightsText, a))
  }
  mkdirSync(a.out, { recursive: true })
  writeFileSync(
    join(a.out, `shard-${a.shard}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  )
  const nd = rows.filter((r) => r.divergence).length
  console.log(`[pd] shard ${a.shard}/${a.shards} games=${rows.length} diverged=${nd}`)
}

main()

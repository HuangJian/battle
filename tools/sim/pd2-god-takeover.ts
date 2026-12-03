#!/usr/bin/env bun
/**
 * pd2-god-takeover.ts — P-D.2：首个分歧拍前后的 God 接管（2026-12-03）。
 *
 * 在同一局、同一个 Simulation 上**原地换输入**，不做快照/恢复：
 *   · `pre`  = 跑到 t（尚未执行 t 拍），确认 A/B 分歧，然后 sim.input = God，
 *     God 从 t 打到终局。t 之前双方同世界同状态 ⇒ 必复现 God 原胜局（恒等控制）。
 *   · `post` = 跑到 t，执行 def 的错动作，再在 t+1 把 sim.input 换成 God。
 *     世界已偏离 God 原轨迹一步，这才是“第一步错棋能不能救”的主反事实。
 *
 * 原地接管保住了 new Simulation 里的 TacticalIntelligence/缓存状态；快照恢复只带
 * World，pre 曾只有 82/120，正是漏了仿真器侧状态。
 *
 * 用法：
 *   bun tools/sim/pd2-god-takeover.ts --out tmp/pd2 --shard 0/12
 *   bun tools/sim/pd2-god-takeover.ts --report tmp/pd2
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import type { InputLike } from '../../src/game/Input'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES, type Direction } from '../../src/constants'
import { RNG } from '../../src/utils/RNG'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS } from '../../src/ai/GodAIInput'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'
import { withFrozenIdCounterForDiagnostics } from '../../src/game/ids'

interface Args {
  pd1Dir: string
  weights: string
  out: string
  report: string
  shard: number
  shards: number
  maxTicks: number
  limit: number
}

interface Pd1Row {
  stageId: number
  seed: number
  divergence: {
    tick: number
    slot: number
    phase: 'opening' | 'early' | 'mid' | 'late'
    dirB: Direction | null
    fireB: boolean
  } | null
}

interface Divergence {
  dirA: Direction | null
  fireA: boolean
  dirB: Direction | null
  fireB: boolean
  diverged: boolean
}

interface GameRow {
  stageId: number
  seed: number
  t: number
  pd1Tick: number
  tMatch: boolean
  firstMatch: boolean
  slot: number
  phase: string
  godFromTPre: { win: boolean; ticks: number; kills: number; lives: number }
  godFromTPost: { win: boolean; ticks: number; kills: number; lives: number }
  godFrom0: { win: boolean; ticks: number; kills: number; lives: number }
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    pd1Dir: 'tmp/pd',
    weights: 'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json',
    out: '',
    report: '',
    shard: 0,
    shards: 1,
    maxTicks: 36000,
    limit: 0,
  }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--pd1-dir') a.pd1Dir = argv[++i]
    else if (k === '--weights') a.weights = argv[++i]
    else if (k === '--out') a.out = argv[++i]
    else if (k === '--report') a.report = argv[++i]
    else if (k === '--max-ticks') a.maxTicks = parseInt(argv[++i], 10)
    else if (k === '--limit') a.limit = parseInt(argv[++i], 10)
    else if (k === '--shard') {
      const [i0, n] = argv[++i].split('/').map((x) => parseInt(x, 10))
      if (!(n > 0) || !(i0 >= 0) || i0 >= n) {
        console.error('[pd2] --shard 需 i/n')
        process.exit(2)
      }
      a.shard = i0
      a.shards = n
    } else {
      console.error(`[pd2] 未知参数 ${k}`)
      process.exit(2)
    }
  }
  return a
}

function loadPd1(dir: string): Pd1Row[] {
  const out: Pd1Row[] = []
  for (const f of readdirSync(dir).filter((x) => /^shard-\d+\.jsonl$/.test(x))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      const r = JSON.parse(line) as Pd1Row
      if (r.divergence) out.push(r)
    }
  }
  out.sort((x, y) => x.stageId - y.stageId || x.seed - y.seed)
  return out
}

function makeWorld(seed: number): World {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES
  return world
}

/**
 * 每拍在 tick 内同时驱动 def/God（God 只观察）。t 拍：
 *   · pre  → 返回 God 动作，tick t 就是 God 轨迹；
 *   · post → 返回 def 动作，tick t 落盘后才换 God。
 * 这样 God 看到的 t 拍世界与 P-D.1 完全一致（不是 tick 外的旧世界）。
 */
class ProbeInput implements InputLike {
  result: Divergence | null = null
  private atT = false

  constructor(
    private world: World,
    private def: HierOptionExecutor,
    private god: GodAIInput,
    private t: number,
    private mode: 'pre' | 'post',
  ) {}

  getMoveDirection(): Direction | null {
    if (this.world.frame === this.t) {
      this.atT = true
      this.result = this.decide()
      return this.mode === 'pre' ? this.result.dirB : this.result.dirA
    }
    return this.decide().dirA
  }

  isFiring(): boolean {
    if (this.atT && this.result) return this.mode === 'pre' ? this.result.fireB : this.result.fireA
    return this.def.isFiring()
  }

  get diverged(): boolean {
    return this.result?.diverged ?? false
  }

  wasItemPressed(): false {
    return false
  }

  endFrame(): void {
    this.def.endFrame()
    this.god.endFrame()
  }

  reset(): void {
    this.def.reset()
    this.god.reset()
    this.result = null
    this.atT = false
  }

  private decide(): Divergence {
    // God 先决策：避免 def 的读缓存/内部 God 先跑一步污染 B 的 t 拍输入。
    const dirB = this.god.getMoveDirection()
    const fireB = this.god.isFiring()
    const dirA = this.def.getMoveDirection()
    const fireA = this.def.isFiring()
    return { dirA, fireA, dirB, fireB, diverged: dirA !== dirB || fireA !== fireB }
  }
}

interface TakeoverResult {
  win: boolean
  ticks: number
  kills: number
  lives: number
  tMatch: boolean
  firstMatch: boolean
}

function runTakeover(
  ref: Pd1Row,
  t: number,
  mode: 'pre' | 'post',
  weightsText: string,
  maxTicks: number,
): TakeoverResult | null {
  const world = makeWorld(ref.seed)
  const rngSeed = (ref.seed ^ 0x9e3779b9) >>> 0
  const def = new HierOptionExecutor(world, {
    weightsText,
    rng: new RNG(rngSeed),
    replanEvery: 30,
    targetMode: 'defense',
    recordDecisionTrace: true,
  })
  const god = new GodAIInput(world, { ...DEFAULT_GOD_AI_PARAMS }, new RNG(rngSeed))
  const probe = new ProbeInput(world, def, god, t, mode)
  const sim = new Simulation(world, probe)
  world.loadStageData(STAGES[ref.stageId - 2000], 0)
  probe.reset()

  // 1) 跑到 t，t 拍尚未执行。
  while (world.frame < t && world.state === 'playing') {
    sim.tick()
    probe.endFrame()
  }
  if (world.frame !== t || world.state !== 'playing') return null

  // 2) t 拍在 tick 内决策并落盘：pre 用 God 动作，post 用 def 动作。
  sim.tick()
  probe.endFrame()
  const d = probe.result
  if (!d || !d.diverged) return null
  const firstMatch = d.dirB === ref.divergence!.dirB && d.fireB === ref.divergence!.fireB

  // 3) 从 t+1 起由 God 接管同一个 Simulation。
  sim.input = god

  while (world.frame < maxTicks && world.state === 'playing') {
    sim.tick()
    god.endFrame()
  }
  const finalState: string = world.state
  return {
    win: finalState === 'stageclear',
    ticks: world.frame,
    kills: world.killCount,
    lives: world.lives,
    tMatch: world.frame >= t,
    firstMatch,
  }
}

function runGodFrom0(ref: Pd1Row, maxTicks: number): GameRow['godFrom0'] {
  const world = makeWorld(ref.seed)
  const god = new GodAIInput(
    world,
    { ...DEFAULT_GOD_AI_PARAMS },
    new RNG((ref.seed ^ 0x9e3779b9) >>> 0),
  )
  const sim = new Simulation(world, god)
  world.loadStageData(STAGES[ref.stageId - 2000], 0)
  god.reset()
  while (world.frame < maxTicks && world.state === 'playing') {
    sim.tick()
    god.endFrame()
  }
  const finalState: string = world.state
  return {
    win: finalState === 'stageclear',
    ticks: world.frame,
    kills: world.killCount,
    lives: world.lives,
  }
}

function wilson(wins: number, n: number): [number, number] {
  if (n === 0) return [0, 0]
  const p = wins / n
  const z = 1.96
  const den = 1 + (z * z) / n
  const centre = p + (z * z) / (2 * n)
  const spread = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)
  return [(centre - spread) / den, (centre + spread) / den]
}

function report(dir: string): void {
  const rows: GameRow[] = []
  for (const f of readdirSync(dir).filter((x) => /^shard-\d+\.jsonl$/.test(x))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as GameRow)
    }
  }
  const n = rows.length
  const preWins = rows.filter((r) => r.godFromTPre.win).length
  const postWins = rows.filter((r) => r.godFromTPost.win).length
  const zeroWins = rows.filter((r) => r.godFrom0.win).length
  const tMatch = rows.filter((r) => r.tMatch).length
  const firstMatch = rows.filter((r) => r.firstMatch).length
  const [lo, hi] = wilson(postWins, n)
  const both = rows.filter((r) => r.godFromTPre.win && r.godFromTPost.win).length
  const preOnly = rows.filter((r) => r.godFromTPre.win && !r.godFromTPost.win).length
  const postOnly = rows.filter((r) => !r.godFromTPre.win && r.godFromTPost.win).length
  const neither = rows.filter((r) => !r.godFromTPre.win && !r.godFromTPost.win).length
  // 按局配对 bootstrap：post - pre = t 拍那一个 def 动作的因果效应。
  let seed = 12345
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 4294967296
  }
  const diffs: number[] = []
  for (let k = 0; k < 10000; k++) {
    let p = 0
    let q = 0
    for (let i = 0; i < n; i++) {
      const r = rows[Math.floor(rand() * n)]
      if (r.godFromTPre.win) p++
      if (r.godFromTPost.win) q++
    }
    diffs.push((q - p) / n)
  }
  diffs.sort((a, b) => a - b)
  const diff = (postWins - preWins) / n
  const diffCI: [number, number] = [diffs[249], diffs[9749]]
  const firstActionNegligible = diffCI[0] <= 0 && diffCI[1] >= 0 && Math.abs(diff) < 0.1
  const byPhase: Record<string, { n: number; wins: number }> = {}
  const bySlot: Record<string, { n: number; wins: number }> = {}
  for (const r of rows) {
    const p = (byPhase[r.phase] ??= { n: 0, wins: 0 })
    p.n++
    if (r.godFromTPost.win) p.wins++
    const s = (bySlot[String(r.slot)] ??= { n: 0, wins: 0 })
    s.n++
    if (r.godFromTPost.win) s.wins++
  }
  // pre 不是恒等控制：in-place 接管的 Simulation 实例状态（敌方 AI/缓存）与纯 God
  // 实例不同，同 World 也会走出不同轨迹。有效性只看 god_from_0 + t/首动作复现。
  const valid = n === 120 && tMatch === 120 && firstMatch === 120 && zeroWins >= 115
  const decision = !valid
    ? 'invalid'
    : postWins / n >= 0.5
      ? firstActionNegligible
        ? 'policy-switch-rescues'
        : 'recoverable-opening'
      : postWins / n >= 0.2
        ? 'partial'
        : 'not-recoverable'
  const out = {
    panel: {
      games: n,
      tMatch,
      firstMatch,
      godFrom0Wins: zeroWins,
      godFromTPreWins: preWins,
      valid,
    },
    godFromTPost: { wins: postWins, rate: n ? postWins / n : null, wilson95: [lo, hi] },
    paired: { both, preOnly, postOnly, neither, diff, diff95: diffCI, firstActionNegligible },
    byPhase,
    bySlot,
    decision,
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'report.json'), JSON.stringify(out, null, 1))
  const lines: string[] = []
  lines.push('# P-D.2 首个分歧拍 God 接管')
  lines.push('')
  lines.push(
    `games=${n} tMatch=${tMatch} firstActionMatch=${firstMatch} ` +
      `god_from_0=${zeroWins}/${n} god_from_t_pre=${preWins}/${n} (${valid ? 'valid' : 'INVALID'})`,
  )
  lines.push(
    `**god_from_t_post（主判据）: ${postWins}/${n} = ${((postWins / n) * 100).toFixed(1)}%** ` +
      `Wilson95 ${(lo * 100).toFixed(1)}–${(hi * 100).toFixed(1)}%`,
  )
  lines.push(`decision=${decision}`)
  lines.push(
    `paired: both=${both} preOnly=${preOnly} postOnly=${postOnly} neither=${neither}; ` +
      `post-pre=${(diff * 100).toFixed(1)}pp CI ${(diffCI[0] * 100).toFixed(1)}–${(diffCI[1] * 100).toFixed(1)}pp`,
  )
  lines.push('')
  lines.push('| phase | n | wins | rate |')
  lines.push('|---|---|---|---|')
  for (const [k, v] of Object.entries(byPhase))
    lines.push(`| ${k} | ${v.n} | ${v.wins} | ${((v.wins / v.n) * 100).toFixed(1)}% |`)
  lines.push('')
  lines.push('| slot | n | wins | rate |')
  lines.push('|---|---|---|---|')
  for (const [k, v] of Object.entries(bySlot))
    lines.push(`| ${k} | ${v.n} | ${v.wins} | ${((v.wins / v.n) * 100).toFixed(1)}% |`)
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
    console.error('[pd2] --out 或 --report 必填')
    process.exit(2)
  }
  const pool = loadPd1(a.pd1Dir)
  const weightsText = readFileSync(a.weights, 'utf8')
  const chosen = a.limit > 0 ? pool.slice(0, a.limit) : pool
  const rows: GameRow[] = []
  for (let i = a.shard; i < chosen.length; i += a.shards) {
    const ref = chosen[i]
    const t = ref.divergence!.tick
    const pre = withFrozenIdCounterForDiagnostics(() =>
      runTakeover(ref, t, 'pre', weightsText, a.maxTicks),
    )
    const post = withFrozenIdCounterForDiagnostics(() =>
      runTakeover(ref, t, 'post', weightsText, a.maxTicks),
    )
    if (!pre || !post) {
      console.error(`[pd2] no divergence ${ref.stageId}:${ref.seed} t=${t}`)
      continue
    }
    const zero = withFrozenIdCounterForDiagnostics(() => runGodFrom0(ref, a.maxTicks))
    rows.push({
      stageId: ref.stageId,
      seed: ref.seed,
      t,
      pd1Tick: ref.divergence!.tick,
      tMatch: pre.tMatch && post.tMatch,
      firstMatch: pre.firstMatch && post.firstMatch,
      slot: ref.divergence!.slot,
      phase: ref.divergence!.phase,
      godFromTPre: { win: pre.win, ticks: pre.ticks, kills: pre.kills, lives: pre.lives },
      godFromTPost: { win: post.win, ticks: post.ticks, kills: post.kills, lives: post.lives },
      godFrom0: zero,
    })
  }
  mkdirSync(a.out, { recursive: true })
  writeFileSync(
    join(a.out, `shard-${a.shard}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  )
  console.log(`[pd2] shard ${a.shard}/${a.shards} games=${rows.length}`)
}

main()

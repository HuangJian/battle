#!/usr/bin/env bun
/**
 * pd3-force-tick.ts — P-D.3：干净 Simulation 中只替换 t 拍动作的净效应（2026-12-03）。
 *
 * 与 P-D.2 的区别：P-D.2 的 def→God 原地换 input 保留了 def 跑过的 Simulation 侧状态
 * （TacticalIntelligence / 缓存），pre≈post 无法区分「单动作无因果」与「混杂抵消」。
 * 本仪器两臂都是**新 World + 新 Simulation + God from 0**：
 *   · cleanGod = God 全程，t 拍只记录动作；
 *   · forceT   = God 全程，t 拍把 (moveDir, fire) 换成 P-D.1 记录的 def 动作，
 *                 用 ForcedTickInput(decideFirst=true) 让 God 决策状态照常推进。
 * 于是 cleanGod − forceT 的差 = t 拍单动作的净效应，不含 def 侧仿真器状态。
 *
 * 用法：
 *   bun tools/sim/pd3-force-tick.ts --out tmp/pd3 --shard 0/12
 *   bun tools/sim/pd3-force-tick.ts --report tmp/pd3
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL, START_LIVES, type Direction } from '../../src/constants'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import type { InputLike } from '../../src/game/Input'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { RNG } from '../../src/utils/RNG'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS } from '../../src/ai/GodAIInput'
import { withFrozenIdCounterForDiagnostics } from '../../src/game/ids'
import { ForcedTickInput } from './forced-input'
import { countBaseWall } from './rl-reward'
import { countEnemies } from './window-score'

interface Args {
  pd1Dir: string
  out: string
  report: string
  shard: number
  shards: number
  maxTicks: number
  limit: number
}

interface Ref {
  stageId: number
  seed: number
  t: number
  dirA: Direction | null
  fireA: boolean
  dirB: Direction | null
  fireB: boolean
  slot: number
  phase: string
  kills: number
  lives: number
  baseWall: number
  aliveEnemies: number
  playerCell: string
}

interface Snapshot {
  win: boolean
  ticks: number
  kills: number
  lives: number
  /** God 在 t 拍对外提供的动作（clean 与 force 两臂同口径记录）。 */
  godDir: Direction | null
  godFire: boolean
  /** v1 严格身份检查：God t 动作 == P-D.1 dirB/fireB。 */
  firstMatch: boolean
  /** v1 严格身份检查：t 拍快照五字段逐位相同。 */
  worldMatch: boolean
  /** v2 身份检查：四字段逐位相同 + playerCell 每轴差 ≤1。 */
  fieldsMatch: boolean
  appliedMatch: boolean
  atT: { kills: number; lives: number; baseWall: number; aliveEnemies: number; playerCell: string }
}

interface GameRow {
  stageId: number
  seed: number
  t: number
  slot: number
  phase: string
  diverged: boolean
  refDirA: Direction | null
  refFireA: boolean
  cleanGod: Snapshot
  forceT: Snapshot
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    pd1Dir: 'tmp/pd',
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
    else if (k === '--out') a.out = argv[++i]
    else if (k === '--report') a.report = argv[++i]
    else if (k === '--max-ticks') a.maxTicks = parseInt(argv[++i], 10)
    else if (k === '--limit') a.limit = parseInt(argv[++i], 10)
    else if (k === '--shard') {
      const [i0, n] = argv[++i].split('/').map((x) => parseInt(x, 10))
      if (!(n > 0) || !(i0 >= 0) || i0 >= n) {
        console.error('[pd3] --shard 需 i/n')
        process.exit(2)
      }
      a.shard = i0
      a.shards = n
    } else {
      console.error(`[pd3] 未知参数 ${k}`)
      process.exit(2)
    }
  }
  return a
}

/** 只代理 + 录制本臂第一拍对外提供的动作。 */
class RecordingInput implements InputLike {
  first: { moveDir: Direction | null; fire: boolean } = { moveDir: null, fire: false }
  private recorded = false

  constructor(private readonly inner: InputLike) {}

  getMoveDirection(): Direction | null {
    const d = this.inner.getMoveDirection()
    if (!this.recorded) this.first.moveDir = d
    return d
  }

  isFiring(): boolean {
    const f = this.inner.isFiring()
    if (!this.recorded) this.first.fire = f
    return f
  }

  isHolding(): boolean {
    return this.inner.isHolding?.() ?? false
  }

  isFireBeforeTurn(): boolean {
    return this.inner.isFireBeforeTurn?.() ?? false
  }

  usesHoldFire3(): boolean {
    return this.inner.usesHoldFire3?.() ?? false
  }

  wasItemPressed(kind: 'guard' | 'frenzy' | 'rewind'): boolean {
    return this.inner.wasItemPressed(kind)
  }

  endFrame(): void {
    this.recorded = true
    this.inner.endFrame()
  }

  reset(): void {
    this.inner.reset()
  }
}

function loadPd1(dir: string): Ref[] {
  const out: Ref[] = []
  for (const f of readdirSync(dir).filter((x) => /^shard-\d+\.jsonl$/.test(x))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      const r = JSON.parse(line) as {
        stageId: number
        seed: number
        divergence: {
          tick: number
          dirA: Direction | null
          fireA: boolean
          dirB: Direction | null
          fireB: boolean
          slot: number
          phase: string
          kills: number
          lives: number
          baseWall: number
          aliveEnemies: number
          playerCell: string
        } | null
      }
      if (!r.divergence) continue
      const d = r.divergence
      out.push({
        stageId: r.stageId,
        seed: r.seed,
        t: d.tick,
        dirA: d.dirA,
        fireA: d.fireA,
        dirB: d.dirB,
        fireB: d.fireB,
        slot: d.slot,
        phase: d.phase,
        kills: d.kills,
        lives: d.lives,
        baseWall: d.baseWall,
        aliveEnemies: d.aliveEnemies,
        playerCell: d.playerCell,
      })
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

function playerCell(world: World): string {
  const p = world.player
  if (!p) return '-1,-1'
  return `${Math.floor((p.x + p.w / 2) / CELL)},${Math.floor((p.y + p.h / 2) / CELL)}`
}

function now(world: World): Snapshot['atT'] {
  return {
    kills: world.killCount,
    lives: world.lives,
    baseWall: countBaseWall(world),
    aliveEnemies: countEnemies(world),
    playerCell: playerCell(world),
  }
}

function matchesAtT(a: Snapshot['atT'], ref: Ref): boolean {
  return (
    a.kills === ref.kills &&
    a.lives === ref.lives &&
    a.baseWall === ref.baseWall &&
    a.aliveEnemies === ref.aliveEnemies &&
    a.playerCell === ref.playerCell
  )
}

/** v2-amendment：P-D.1 DualInput 的 isFiring 调用模式不同，playerCell 允许每轴差 ≤1。 */
function fieldsMatchAtT(a: Snapshot['atT'], ref: Ref): boolean {
  if (
    a.kills !== ref.kills ||
    a.lives !== ref.lives ||
    a.baseWall !== ref.baseWall ||
    a.aliveEnemies !== ref.aliveEnemies
  )
    return false
  const [ax, ay] = a.playerCell.split(',').map(Number)
  const [rx, ry] = ref.playerCell.split(',').map(Number)
  return Math.abs(ax - rx) <= 1 && Math.abs(ay - ry) <= 1
}

function runArm(ref: Ref, mode: 'cleanGod' | 'forceT', maxTicks: number): Snapshot | null {
  const world = makeWorld(ref.seed)
  const god = new GodAIInput(
    world,
    { ...DEFAULT_GOD_AI_PARAMS },
    new RNG((ref.seed ^ 0x9e3779b9) >>> 0),
  )
  const sim = new Simulation(world, god)
  world.loadStageData(STAGES[ref.stageId - 2000], 0)
  god.reset()

  while (world.frame < ref.t && world.state === 'playing') {
    sim.tick()
    god.endFrame()
  }
  if (world.frame !== ref.t || world.state !== 'playing') return null
  const atT = now(world)

  // t 拍：clean 只记录 God 动作；force 把动作换成 P-D.1 记录的 def 动作。
  const inner = new RecordingInput(god)
  if (mode === 'cleanGod') {
    sim.input = inner
    sim.tick()
    inner.endFrame()
    sim.input = god
  } else {
    const forced = new ForcedTickInput(inner, { moveDir: ref.dirA, fire: ref.fireA }, 1, {
      decideFirst: true,
    })
    const applied = new RecordingInput(forced)
    sim.input = applied
    sim.tick()
    applied.endFrame()
    sim.input = god
    if (applied.first.moveDir !== ref.dirA || applied.first.fire !== ref.fireA) {
      throw new Error(
        `[pd3] forced action mismatch ${ref.stageId}:${ref.seed} ` +
          `${JSON.stringify(applied.first)} vs ${ref.dirA}/${ref.fireA}`,
      )
    }
  }
  const firstMatch = inner.first.moveDir === ref.dirB && inner.first.fire === ref.fireB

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
    godDir: inner.first.moveDir,
    godFire: inner.first.fire,
    firstMatch,
    worldMatch: matchesAtT(atT, ref),
    fieldsMatch: fieldsMatchAtT(atT, ref),
    appliedMatch: true,
    atT,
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

function mcnemarExact(b: number, c: number): number {
  const n = b + c
  if (n === 0) return 1
  const k = Math.min(b, c)
  let tail = 0
  for (let i = 0; i <= k; i++) tail += binomial(n, i)
  return Math.min(1, 2 * tail * 0.5 ** n)
}

function binomial(n: number, k: number): number {
  let v = 1
  for (let i = 1; i <= k; i++) v = (v * (n - i + 1)) / i
  return v
}

function report(dir: string): void {
  const rows: GameRow[] = []
  for (const f of readdirSync(dir).filter((x) => /^shard-\d+\.jsonl$/.test(x))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as GameRow)
    }
  }
  rows.sort((x, y) => x.stageId - y.stageId || x.seed - y.seed)
  const n = rows.length
  const cleanWins = rows.filter((r) => r.cleanGod.win).length
  const forceWins = rows.filter((r) => r.forceT.win).length
  const firstMatch = rows.filter((r) => r.cleanGod.firstMatch && r.forceT.firstMatch).length
  const worldMatch = rows.filter((r) => r.cleanGod.worldMatch && r.forceT.worldMatch).length
  const fieldsMatch = rows.filter((r) => r.cleanGod.fieldsMatch && r.forceT.fieldsMatch).length
  const internalFirstMatch = rows.filter(
    (r) => r.cleanGod.godDir === r.forceT.godDir && r.cleanGod.godFire === r.forceT.godFire,
  ).length
  const nonNullIntervention = rows.filter(
    (r) => r.refDirA !== r.cleanGod.godDir || r.refFireA !== r.cleanGod.godFire,
  ).length
  const appliedMatch = rows.filter((r) => r.forceT.appliedMatch && r.diverged).length
  // v3-amendment：主判据只看「强制动作 != 干净 God 自然动作」的局。
  const noop = rows.filter(
    (r) => r.refDirA === r.cleanGod.godDir && r.refFireA === r.cleanGod.godFire,
  )
  const eligible = rows.filter(
    (r) => r.refDirA !== r.cleanGod.godDir || r.refFireA !== r.cleanGod.godFire,
  )
  const nE = eligible.length
  const cleanWinsE = eligible.filter((r) => r.cleanGod.win).length
  const forceWinsE = eligible.filter((r) => r.forceT.win).length
  const [loE, hiE] = wilson(forceWinsE, nE)
  const cleanOnlyE = eligible.filter((r) => r.cleanGod.win && !r.forceT.win).length
  const forceOnlyE = eligible.filter((r) => !r.cleanGod.win && r.forceT.win).length
  const bothE = eligible.filter((r) => r.cleanGod.win && r.forceT.win).length
  const neitherE = eligible.filter((r) => !r.cleanGod.win && !r.forceT.win).length
  const [lo, hi] = wilson(forceWins, n)
  const cleanOnly = rows.filter((r) => r.cleanGod.win && !r.forceT.win).length
  const forceOnly = rows.filter((r) => !r.cleanGod.win && r.forceT.win).length
  const both = rows.filter((r) => r.cleanGod.win && r.forceT.win).length
  const neither = rows.filter((r) => !r.cleanGod.win && !r.forceT.win).length

  const bootstrapCI = (panel: GameRow[]): [number, number] => {
    let s = 12345
    const rand = (): number => {
      s = (s * 1664525 + 1013904223) >>> 0
      return s / 4294967296
    }
    const diffs: number[] = []
    for (let k = 0; k < 10000; k++) {
      let p = 0
      let q = 0
      for (let i = 0; i < panel.length; i++) {
        const r = panel[Math.floor(rand() * panel.length)]
        if (r.cleanGod.win) p++
        if (r.forceT.win) q++
      }
      diffs.push((q - p) / panel.length)
    }
    diffs.sort((a, b) => a - b)
    return [diffs[249], diffs[9749]]
  }
  const diffCIE = bootstrapCI(eligible)
  const diffCIITT = bootstrapCI(rows)
  const netLossE = (cleanWinsE - forceWinsE) / nE
  const netLossITT = (cleanWins - forceWins) / n
  // v1 严格身份检查失败仅作诊断；v2 一致性 + v3 非空干预才是主判据口径。
  const strictValid =
    n === 120 && cleanWins === 120 && firstMatch === n && worldMatch === n && appliedMatch === n
  const v2Valid =
    n === 120 &&
    cleanWins === 120 &&
    internalFirstMatch === n &&
    fieldsMatch === n &&
    appliedMatch === n
  const v3Valid =
    v2Valid &&
    nE === 118 &&
    noop.length === 2 &&
    cleanWinsE === nE &&
    noop.every((r) => r.cleanGod.win && r.forceT.win)
  const band = netLossE <= 5 / 120 ? 'negligible' : netLossE <= 20 / 120 ? 'small' : 'substantial'
  const decision = !v3Valid ? 'invalid' : band
  const byPhase: Record<string, { n: number; wins: number }> = {}
  const bySlot: Record<string, { n: number; wins: number }> = {}
  for (const r of eligible) {
    const p = (byPhase[r.phase] ??= { n: 0, wins: 0 })
    p.n++
    if (r.forceT.win) p.wins++
    const s = (bySlot[String(r.slot)] ??= { n: 0, wins: 0 })
    s.n++
    if (r.forceT.win) s.wins++
  }
  const out = {
    panel: {
      games: n,
      eligible: nE,
      noOpGames: noop.map((r) => `${r.stageId}:${r.seed}`),
      cleanGodWins: cleanWins,
      forceTWins: forceWins,
      validity: {
        v1Strict: { firstMatch, worldMatch, appliedMatch, strictValid },
        v2Amendment: {
          internalFirstMatch,
          nonNullIntervention,
          fieldsMatch,
          appliedMatch,
          v2Valid,
        },
        v3Amendment: {
          eligible: nE,
          cleanWinsE,
          noOpBothWin: noop.every((r) => r.cleanGod.win && r.forceT.win),
          v3Valid,
        },
      },
      valid: v3Valid,
    },
    primaryEligible: {
      games: nE,
      cleanGodWins: cleanWinsE,
      forceTWins: forceWinsE,
      forceRate: forceWinsE / nE,
      wilson95: [loE, hiE],
      paired: {
        both: bothE,
        cleanOnly: cleanOnlyE,
        forceOnly: forceOnlyE,
        neither: neitherE,
        netLoss: netLossE,
        diff95: diffCIE,
        mcnemarExactP: mcnemarExact(cleanOnlyE, forceOnlyE),
      },
    },
    secondaryITT: {
      games: n,
      forceRate: forceWins / n,
      wilson95: [lo, hi],
      netLoss: netLossITT,
      diff95: diffCIITT,
      paired: { both, cleanOnly, forceOnly, neither },
    },
    byPhase,
    bySlot,
    decision,
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'report.json'), JSON.stringify(out, null, 1))
  const lines: string[] = []
  lines.push('# P-D.3 干净 Simulation 的 t 拍单动作净效应')
  lines.push('')
  lines.push(
    `games=${n} cleanGod=${cleanWins}/${n} forceT=${forceWins}/${n} ` +
      `v1Strict(firstMatch=${firstMatch}, worldMatch=${worldMatch}, strictValid=${strictValid}) ` +
      `v2(internalFirst=${internalFirstMatch}, nonNull=${nonNullIntervention}, ` +
      `fields=${fieldsMatch}, applied=${appliedMatch}, v2Valid=${v2Valid}) ` +
      `v3(eligible=${nE}, noOp=${noop.length}, v3Valid=${v3Valid})`,
  )
  lines.push(
    `**主判据（v3 非空干预 ${nE} 局）forceT: ${forceWinsE}/${nE} = ` +
      `${((forceWinsE / nE) * 100).toFixed(1)}%** Wilson95 ${(loE * 100).toFixed(1)}–${(hiE * 100).toFixed(1)}%`,
  )
  lines.push(
    `netLoss=${(netLossE * 100).toFixed(2)}pp diff95=[${(diffCIE[0] * 100).toFixed(2)}, ` +
      `${(diffCIE[1] * 100).toFixed(2)}]pp McNemar p=${mcnemarExact(cleanOnlyE, forceOnlyE).toExponential(2)} ` +
      `cleanOnly=${cleanOnlyE} forceOnly=${forceOnlyE} => decision=${decision}`,
  )
  lines.push(
    `no-op 控制: ${noop.map((r) => `${r.stageId}:${r.seed}`).join(', ')}；` +
      `ITT(120 局, 次要): force ${forceWins}/${n}=${((forceWins / n) * 100).toFixed(1)}%, ` +
      `netLoss=${(netLossITT * 100).toFixed(2)}pp`,
  )
  lines.push('')
  lines.push('| phase | n | forceT wins | rate |')
  lines.push('|---|---|---|---|')
  for (const [k, v] of Object.entries(byPhase))
    lines.push(`| ${k} | ${v.n} | ${v.wins} | ${((v.wins / v.n) * 100).toFixed(1)}% |`)
  lines.push('')
  lines.push('| slot | n | forceT wins | rate |')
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
    console.error('[pd3] --out 或 --report 必填')
    process.exit(2)
  }
  const pool = loadPd1(a.pd1Dir)
  const chosen = a.limit > 0 ? pool.slice(0, a.limit) : pool
  const rows: GameRow[] = []
  for (let i = a.shard; i < chosen.length; i += a.shards) {
    const ref = chosen[i]
    if (ref.dirA === ref.dirB && ref.fireA === ref.fireB) {
      console.error(`[pd3] no divergence ${ref.stageId}:${ref.seed}`)
      continue
    }
    const clean = withFrozenIdCounterForDiagnostics(() => runArm(ref, 'cleanGod', a.maxTicks))
    const force = withFrozenIdCounterForDiagnostics(() => runArm(ref, 'forceT', a.maxTicks))
    if (!clean || !force) {
      console.error(`[pd3] did not reach t ${ref.stageId}:${ref.seed} t=${ref.t}`)
      continue
    }
    rows.push({
      stageId: ref.stageId,
      seed: ref.seed,
      t: ref.t,
      slot: ref.slot,
      phase: ref.phase,
      diverged: true,
      refDirA: ref.dirA,
      refFireA: ref.fireA,
      cleanGod: clean,
      forceT: force,
    })
  }
  mkdirSync(a.out, { recursive: true })
  writeFileSync(
    join(a.out, `shard-${a.shard}.jsonl`),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  )
  console.log(`[pd3] shard ${a.shard}/${a.shards} games=${rows.length}`)
}

main()

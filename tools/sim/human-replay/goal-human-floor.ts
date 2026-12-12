/**
 * goal-human-floor.ts — G3 人类目标流面板（Stage 0 交付物；Stage 1 的载体）。
 *
 * 做什么：把 `tmp/goal-labels-v2-x121/labels.ndjson` 的人类逐 tick 目标，按签名变化点
 * ∪ K=12 补洞选决策点，经 `goal-human-map.ts` 三处断层转换后喂给 `GoalController`
 * （`--arm controller`），或喂给人类自己的操作（`--arm human`，作 Stage 1 判据 0 的
 * 「人类锚」）。
 *
 * 口径（plan §2-G3 / §3 / §6）：
 *   · 空标签 / FREEZE 拍沿用上一有效目标集（不清空成 HOLD）；
 *   · SHOOT/HUNT 用人类局该拍的 `(tier, bonus, centerCell26)` 构 `matchKey`，不按 id 查执行器世界；
 *   · 完成率三口径：`completion_incl_kill`（判门）/ `completion_of_closed`（诊断）/
 *     `completion_excl_churn`（只报不判）；另报顶掉率、不可达率、unmappable；
 *   · 受击主判 `hitsPer1kAliveTicks`（G4，`tools/sim/hit-meter.ts`）；
 *   · 判门/读数统计：按局配对 → 由下游汇总脚本做；本工具只产逐局结果 + 聚合。
 *
 * 用法：
 *   bun tools/sim/human-replay/goal-human-floor.ts --labels tmp/goal-labels-v2-x121 \
 *     --replays nn-demo/human-classic35-hard-x121.ndjson --arm controller --out tmp/goal-human-x121
 *   bun tools/sim/human-replay/goal-human-floor.ts --arm both --stages 0,4,11,23,33 --ticks 2000 --limit 5
 *   bun tools/sim/human-replay/goal-human-floor.ts --arm controller --no-dodge --out tmp/goal-human-nododge
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL } from '../../../src/constants'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { Replay } from '../../../src/replay/types'
import { canonicalRank, type GoalType } from '../../../src/nn/goal-set'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_PICKUP,
  GOAL_SHOOT,
  GoalController,
  type GoalTokenLike,
} from '../../../src/nn/goal-controller'
import {
  buildGoalsFromLabels,
  goalSignature,
  resolveEntityByMatchKey,
  type GameLabels,
  type LabelsLine,
} from './goal-human-map'
import {
  consumeHitEvents,
  createHitMeter,
  hitsPer1kAliveTicks,
  mergeHitMeters,
  meterAliveTick,
  type HitMeter,
} from '../hit-meter'

const N = 25
const GRID = 26
const TYPE_NAMES = [
  'NONE',
  'DEFEND',
  'ATTACK',
  'PICKUP',
  'CARVE',
  'NAVIGATE',
  'HOLD',
  'SHOOT',
  'HUNT',
]

// ------------------------------------------------------------------ args

interface Args {
  replays: string
  labels: string
  out: string
  ticks: number
  decideEvery: number
  arm: 'controller' | 'human' | 'both'
  dodge: boolean
  stages: number[] | null
  limit: number
  quiet: boolean
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v > 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const armRaw = (() => {
    const i = argv.indexOf('--arm')
    return i >= 0 ? argv[i + 1] : 'controller'
  })()
  const stagesRaw = (() => {
    const i = argv.indexOf('--stages')
    return i >= 0 ? argv[i + 1] : ''
  })()
  return {
    replays: argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    labels: (() => {
      const i = argv.indexOf('--labels')
      return i >= 0 ? argv[i + 1]! : 'tmp/goal-labels-v2-x121'
    })(),
    out: (() => {
      const i = argv.indexOf('--out')
      return i >= 0 ? argv[i + 1]! : 'tmp/goal-human-x121'
    })(),
    ticks: Math.floor(argNum(argv, '--ticks', 12000)),
    decideEvery: Math.max(1, Math.floor(argNum(argv, '--decide-every', 12))),
    arm: armRaw === 'human' || armRaw === 'both' ? armRaw : 'controller',
    dodge: !argv.includes('--no-dodge'),
    stages: stagesRaw
      ? stagesRaw
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n >= 0)
      : null,
    limit: Math.floor(argNum(argv, '--limit', 0)),
    quiet: argv.includes('--quiet'),
  }
}

// ------------------------------------------------------------------ labels

/** 一行 `labels.ndjson` → 紧凑 typed arrays（`type` 位掩码 + 每类 26 格 / 敌 id）。 */
export function emptyGameLabels(ticks: number): GameLabels {
  return {
    ticks,
    mask: new Uint8Array(ticks),
    cells: new Uint16Array(ticks * 8),
    enemy: new Int32Array(ticks * 8),
    match: new Int32Array(ticks * 8),
    player: new Uint16Array(ticks).fill(0xffff),
  }
}

/** 玩家中心格（26 网格）；未知 ⇒ null。 */
export function playerCellAt(gl: GameLabels, tick: number): { col: number; row: number } | null {
  const v = gl.player[tick]
  if (v === undefined || v === 0xffff) return null
  return { col: v % GRID, row: (v / GRID) | 0 }
}

export function ingestLabelsFile(path: string, byGame: Map<number, GameLabels>): void {
  const text = readFileSync(path, 'utf8')
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const o = JSON.parse(line) as LabelsLine
    const gl = byGame.get(o.game)
    if (!gl || o.tick < 0 || o.tick >= gl.ticks) continue
    const base = o.tick * 8
    let mask = 0
    for (const l of o.labels) {
      if (l.type < 1 || l.type > 7) continue
      mask |= 1 << l.type
      gl.cells[base + l.type] = l.targetRow * GRID + l.targetCol
      const raw = l.meta?.targetEnemyId
      gl.enemy[base + l.type] =
        typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : -1
      const mkRaw = l.meta?.matchKey
      gl.match[base + l.type] =
        typeof mkRaw === 'number' ? mkRaw : typeof mkRaw === 'string' ? Number(mkRaw) || 0 : 0
    }
    gl.mask[o.tick] = mask
    if (o.player) gl.player[o.tick] = o.player.row * GRID + o.player.col
  }
}

/** 取一拍标签（只为**该拍**建小对象，不保留整份 labels.ndjson 的解析树）。 */
export function labelsAt(gl: GameLabels, tick: number): LabelsLine['labels'] {
  const mask = gl.mask[tick] ?? 0
  if (mask === 0) return []
  const base = tick * 8
  const out: LabelsLine['labels'] = []
  for (let type = 1; type <= 7; type++) {
    if (!(mask & (1 << type))) continue
    const cell = gl.cells[base + type] ?? 0
    out.push({
      type,
      targetCol: cell % GRID,
      targetRow: (cell / GRID) | 0,
      meta: {
        targetEnemyId: gl.enemy[base + type] ?? -1,
        matchKey: gl.match[base + type] ?? 0,
      },
    })
  }
  return out
}

// ------------------------------------------------------------------ replay / world

export interface GameInput {
  game: number
  stage: number
  replay: Replay
  lines: string
}

export function setupWorld(replay: Replay): World {
  const world = new World()
  const snap = replay.initialSnapshot
  const dkey = replay.metadata?.difficulty || snap.difficultyKey || 'classic'
  world.difficultyKey = dkey
  world.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']!
  world.rules = RULES[dkey] ?? DEFAULT_RULES
  const stageIdx = snap.stageIndex ?? replay.metadata?.stage ?? 0
  world.loadStageData(STAGES[stageIdx] ?? STAGES[0]!, stageIdx)
  restoreWorld(world, snap)
  world.state = 'playing'
  return world
}

function loadReplays(path: string, args: Args): GameInput[] {
  const text = readFileSync(path, 'utf8')
  const raw = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const out: GameInput[] = []
  for (let g = 0; g < raw.length; g++) {
    if (args.limit > 0 && out.length >= args.limit) break
    const line = raw[g]!
    const parsed = parseReplayFile(line)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    const snap = parsed.replay.initialSnapshot
    const stage = snap.stageIndex ?? parsed.replay.metadata?.stage ?? 0
    if (args.stages && !args.stages.includes(stage)) continue
    out.push({ game: g, stage, replay: parsed.replay, lines: line })
  }
  return out
}

// ------------------------------------------------------------------ token stream

interface StreamGoal extends GoalTokenLike {
  /** 生命周期身份（人类参考世界解析出的敌 id）；执行器不读。 */
  trackId?: number
}

/** 最小承诺：目标注入后至少执行这么多拍才允许被下一批标签顶掉（plan §4.2）。 */
const MIN_COMMIT_TICKS = 12

const EMPTY_UNMAPPABLE = (): number[] => Array.from({ length: 9 }, () => 0)

export interface TokenSpec {
  tick: number
  goals: StreamGoal[]
  unmappable: number
  /** 本次注入的集合签名是否变化（true = 锚点，false = K=12 补洞）。 */
  anchor: boolean
}

export interface SpecBuild {
  specs: TokenSpec[]
  unmappable: number
  unmappableEarly: number
  unmappableByType: number[]
  mapsAttempts: number
}

export function buildSpecs(
  game: GameInput,
  gl: GameLabels,
  maxTicks: number,
  decideEvery: number,
): SpecBuild {
  const world = setupWorld(game.replay)
  const input = new ReplayInput(game.replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const specs: TokenSpec[] = []
  let prev: StreamGoal[] = []
  let lastSig = ''
  let lastDecision = -1_000_000
  let unmappable = 0
  let unmappableEarly = 0
  const unmappableByType = EMPTY_UNMAPPABLE()
  let attempts = 0
  for (let t = 0; t < maxTicks && !input.isFinished && world.state === 'playing'; t++) {
    const labels = labelsAt(gl, t)
    const mapped = buildGoalsFromLabels(world, labels)
    unmappable += mapped.unmappable
    if (t < 2000) unmappableEarly += mapped.unmappable
    for (let k = 0; k < unmappableByType.length; k++) {
      unmappableByType[k]! += mapped.unmappableByType[k] ?? 0
    }
    attempts += labels.length
    // 空标签 / FREEZE / 全部 unmappable → 沿用上一有效集合（不清空）。
    const effective: StreamGoal[] = mapped.goals.length > 0 ? mapped.goals : prev
    const sig = goalSignature(effective)
    if (mapped.goals.length > 0) prev = effective
    const anchor = sig !== lastSig
    if (effective.length > 0 && (lastDecision < 0 || anchor || t - lastDecision >= decideEvery)) {
      specs.push({ tick: t, goals: effective, unmappable: mapped.unmappable, anchor })
      lastDecision = t
      lastSig = sig
    }
    sim.tick()
    input.advance()
    world.consumeEvents()
  }
  return {
    specs,
    unmappable,
    unmappableEarly,
    unmappableByType,
    mapsAttempts: attempts,
  }
}

// ------------------------------------------------------------------ lifecycle tracking

type GoalStatus =
  'pending' | 'completed' | 'killed' | 'unreachable' | 'expired' | 'invalid' | 'superseded'

export interface Tracked extends StreamGoal {
  status: GoalStatus
  injectTick: number
  /** 人类臂：注入时按 matchKey 在人类世界重锚到的本地 id（跨进程 id 不用）。 */
  enemyId?: number
  hp0: number
  hit0: number
}

interface TypeTally {
  newGoals: number
  completed: number
  killed: number
  timeSum: number
  timeN: number
}

function emptyTypeTally(): TypeTally[] {
  return Array.from({ length: 9 }, () => ({
    newGoals: 0,
    completed: 0,
    killed: 0,
    timeSum: 0,
    timeN: 0,
  }))
}

export interface Tally {
  newGoals: number
  carried: number
  completed: number
  killed: number
  unreachable: number
  expired: number
  invalid: number
  superseded: number
  pending: number
  unmappable: number
  unmappableEarly: number
  unmappableByType: number[]
  mapsAttempts: number
  newGoalsEarly: number
  invalidEarly: number
  unreachableEarly: number
  timeSum: number
  timeN: number
  byType: TypeTally[]
}

export function emptyTally(): Tally {
  return {
    newGoals: 0,
    carried: 0,
    completed: 0,
    killed: 0,
    unreachable: 0,
    expired: 0,
    invalid: 0,
    superseded: 0,
    pending: 0,
    unmappable: 0,
    unmappableEarly: 0,
    unmappableByType: EMPTY_UNMAPPABLE(),
    mapsAttempts: 0,
    newGoalsEarly: 0,
    invalidEarly: 0,
    unreachableEarly: 0,
    timeSum: 0,
    timeN: 0,
    byType: emptyTypeTally(),
  }
}

function sameGoal(a: StreamGoal, b: StreamGoal): boolean {
  if (a.type !== b.type) return false
  if ((a.targetKind ?? 1) !== (b.targetKind ?? 1)) return false
  if ((a.targetKind ?? 1) === 2) {
    // 同一敌人的连续标签 matchKey 会随子弹换 cell26；有 trackId 就按敌人认。
    if (a.trackId !== undefined && b.trackId !== undefined) return a.trackId === b.trackId
    return a.matchKey === b.matchKey
  }
  return a.cell === b.cell
}

export function settle(g: Tracked, status: GoalStatus, t: number, tally: Tally): void {
  if (g.status !== 'pending') return
  g.status = status
  if (status === 'completed' || status === 'killed') {
    if (status === 'completed') tally.completed += 1
    else tally.killed += 1
    const bt = tally.byType[g.type]!
    if (status === 'completed') bt.completed += 1
    else bt.killed += 1
    if (status === 'completed') {
      const dt = t - g.injectTick
      tally.timeSum += dt
      tally.timeN += 1
      bt.timeSum += dt
      bt.timeN += 1
    }
  } else if (status === 'unreachable') tally.unreachable += 1
  else if (status === 'expired') tally.expired += 1
  else if (status === 'invalid') tally.invalid += 1
  else if (status === 'superseded') tally.superseded += 1
}

/**
 * 注入新集合：同 (type, targetKind, cell/matchKey) 的 pending 目标续用（不算新目标）；
 * 其余 pending 判被顶掉。返回 canonical 排序后的集合（下标与控制器内部一致，便于
 * `reconcile` 按顺序归因）。
 */
export function injectGoals(
  cur: Tracked[],
  goals: StreamGoal[],
  tick: number,
  world: World | null,
  tally: Tally,
): Tracked[] {
  const sorted = goals
    .slice()
    .sort((a, b) => canonicalRank(a.type as GoalType) - canonicalRank(b.type as GoalType))
  const used = new Set<Tracked>()
  const next = sorted.map((g): Tracked => {
    const same = cur.find((p) => p.status === 'pending' && !used.has(p) && sameGoal(p, g))
    if (same) {
      used.add(same)
      tally.carried += 1
      return same
    }
    tally.newGoals += 1
    if (tick < 2000) tally.newGoalsEarly += 1
    tally.byType[g.type]!.newGoals += 1
    let hp0 = 0
    let hit0 = 0
    let enemyId: number | undefined
    if (world && (g.targetKind ?? 1) === 2 && g.matchKey !== undefined) {
      const cell26 = g.cell ?? -1
      const e = resolveEntityByMatchKey(
        world,
        g.matchKey,
        cell26 >= 0 ? { col: cell26 % 26, row: (cell26 / 26) | 0 } : null,
      )
      if (e) {
        enemyId = e.id
        hp0 = e.hp
        hit0 = e.hitCount ?? 0
      }
    }
    return { ...g, status: 'pending', injectTick: tick, enemyId, hp0, hit0 }
  })
  for (const p of cur) {
    if (p.status !== 'pending' || used.has(p)) continue
    // 最小承诺：还没跑满 12 拍的旧目标继续执行（标签换目标不算数），期满再让位。
    if (tick - p.injectTick < MIN_COMMIT_TICKS) {
      next.push(p)
      tally.carried += 1
      used.add(p)
    } else {
      settle(p, 'superseded', tick, tally)
    }
  }
  next.sort((a, b) => canonicalRank(a.type as GoalType) - canonicalRank(b.type as GoalType))
  return next
}

/** 控制器侧：把 stats 自上次快照以来的弹槽逐个归因到 pending 目标（与 goal-floor 同法）。 */
function reconcile(
  cur: Tracked[],
  controller: GoalController,
  snap: {
    switches: number
    completed: number
    expired: number
    unreachable: number
    invalid: number
    targetGone: number
  },
  tick: number,
  tally: Tally,
): typeof snap {
  const s = controller.stats
  const dS = s.switches - snap.switches
  if (dS > 0) {
    let c = s.completed - snap.completed
    let e = s.expired - snap.expired
    let i0 = s.invalid - snap.invalid
    let g0 = s.targetGone - snap.targetGone
    for (let k = 0; k < dS; k++) {
      const status: GoalStatus =
        c > 0
          ? 'completed'
          : e > 0
            ? 'expired'
            : i0 > 0
              ? 'invalid'
              : g0 > 0
                ? 'killed'
                : 'unreachable'
      if (status === 'completed') c -= 1
      else if (status === 'expired') e -= 1
      else if (status === 'invalid') i0 -= 1
      else if (status === 'killed') g0 -= 1
      const g = cur.find((x) => x.status === 'pending')
      if (!g) break
      settle(g, status, tick, tally)
    }
    if (tick < 2000) {
      tally.invalidEarly += s.invalid - snap.invalid
      tally.unreachableEarly += s.unreachable - snap.unreachable
    }
  }
  return {
    switches: s.switches,
    completed: s.completed,
    expired: s.expired,
    unreachable: s.unreachable,
    invalid: s.invalid,
    targetGone: s.targetGone,
  }
}

// ------------------------------------------------------------------ runs

interface GameResult {
  game: number
  stage: number
  arm: string
  ticks: number
  outcome: string
  tally: Omit<Tally, 'byType'> & { byType: TypeTally[] }
  hits: HitMeter
  hitsPer1k: number
  dodge: { dodges: number; perp: number; retreat: number }
  /** 逐拍位置/目标哈希（确定性重跑对账）。 */
  traceHash: string
}

function hashTick(h: number, v: number): number {
  h ^= v >>> 0
  return Math.imul(h, 0x01000193) >>> 0
}

function runControllerArm(
  game: GameInput,
  specs: TokenSpec[],
  maxTicks: number,
  dodge: boolean,
  build: SpecBuild,
): GameResult {
  const world = setupWorld(game.replay)
  const controller = new GoalController(world, { replanEvery: 30, dodge })
  const sim = new Simulation(world, controller)
  const tally = emptyTally()
  tally.unmappable = build.unmappable
  tally.unmappableEarly = build.unmappableEarly
  tally.unmappableByType = build.unmappableByType
  tally.mapsAttempts = build.mapsAttempts
  const meter = createHitMeter()
  let cur: Tracked[] = []
  let specIdx = 0
  let snap = {
    switches: 0,
    completed: 0,
    expired: 0,
    unreachable: 0,
    invalid: 0,
    targetGone: 0,
  }
  let t = 0
  let outcome = 'timeout'
  let h = 0x811c9dc5
  for (; t < maxTicks; t++) {
    if (t === specs[specIdx]?.tick) {
      const spec = specs[specIdx]!
      specIdx += 1
      reconcile(cur, controller, snap, t, tally)
      cur = injectGoals(cur, spec.goals, t, null, tally)
      // 先摆集合再 setGoals：`resolveGoal` 当场弹掉的非法目标要归因到**新**集合。
      snap = {
        switches: controller.stats.switches,
        completed: controller.stats.completed,
        expired: controller.stats.expired,
        unreachable: controller.stats.unreachable,
        invalid: controller.stats.invalid,
        targetGone: controller.stats.targetGone,
      }
      controller.setGoals(
        cur.map((g) => ({
          type: g.type,
          targetKind: g.targetKind,
          cell: g.cell,
          slot: g.slot,
          matchKey: g.matchKey,
        })),
      )
      reconcile(cur, controller, snap, t, tally)
      snap = {
        switches: controller.stats.switches,
        completed: controller.stats.completed,
        expired: controller.stats.expired,
        unreachable: controller.stats.unreachable,
        invalid: controller.stats.invalid,
        targetGone: controller.stats.targetGone,
      }
    }
    meterAliveTick(world, meter)
    sim.tick()
    controller.endFrame()
    consumeHitEvents(world, meter)
    reconcile(cur, controller, snap, t, tally)
    snap = {
      switches: controller.stats.switches,
      completed: controller.stats.completed,
      expired: controller.stats.expired,
      unreachable: controller.stats.unreachable,
      invalid: controller.stats.invalid,
      targetGone: controller.stats.targetGone,
    }
    const p = world.player
    const ac = controller.activeGoalCell
    h = hashTick(h, p ? (p.x * 8) | 0 : -1)
    h = hashTick(h, p ? (p.y * 8) | 0 : -1)
    h = hashTick(h, p?.hp ?? -1)
    h = hashTick(h, controller.activeGoal?.type ?? 0)
    h = hashTick(h, ac ? ac.col * 25 + ac.row : -1)
    if (world.state !== 'playing') {
      outcome =
        world.state === 'stageclear'
          ? 'stageclear'
          : world.state === 'gameover'
            ? 'lose'
            : 'state_end'
      break
    }
    if (!p || !p.alive) {
      outcome = 'dead'
      break
    }
  }
  for (const g of cur) if (g.status === 'pending') tally.pending += 1
  const s = controller.stats
  return {
    game: game.game,
    stage: game.stage,
    arm: dodge ? 'controller' : 'controller-no-dodge',
    ticks: t,
    outcome,
    tally: { ...tally, byType: tally.byType },
    hits: meter,
    hitsPer1k: hitsPer1kAliveTicks(meter),
    dodge: { dodges: s.dodges, perp: s.dodgePerp, retreat: s.dodgeRetreat },
    traceHash: h.toString(16),
  }
}

function runHumanArm(
  game: GameInput,
  specs: TokenSpec[],
  maxTicks: number,
  build: SpecBuild,
): GameResult {
  const world = setupWorld(game.replay)
  const input = new ReplayInput(game.replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const tally = emptyTally()
  tally.unmappable = build.unmappable
  tally.unmappableEarly = build.unmappableEarly
  tally.unmappableByType = build.unmappableByType
  tally.mapsAttempts = build.mapsAttempts
  const meter = createHitMeter()
  let cur: Tracked[] = []
  let specIdx = 0
  let t = 0
  let outcome = 'replay_end'
  let h = 0x811c9dc5
  for (; t < maxTicks; t++) {
    if (t === specs[specIdx]?.tick) {
      const spec = specs[specIdx]!
      specIdx += 1
      cur = injectGoals(cur, spec.goals, t, world, tally)
    }
    meterAliveTick(world, meter)
    sim.tick()
    input.advance()
    consumeHitEvents(world, meter)
    // 人类臂的完成判定：空间目标 = 2×2 足迹覆盖；实体目标 = 命中/击杀（与执行器同口径）。
    const p = world.player
    if (p && p.alive) {
      const pc = (p.x / CELL) | 0
      const pr = (p.y / CELL) | 0
      for (const g of cur) {
        if (g.status !== 'pending') continue
        if ((g.targetKind ?? 1) === 2) {
          if (g.enemyId === undefined) continue // 注入时没重锚到 ⇒ 不判完成/击杀（不倒数墓碑）
          const e = world.allTanks.find((x) => x.id === g.enemyId)
          if (!e || !e.alive) settle(g, 'killed', t, tally)
          else if (e.hp < g.hp0 || (e.hitCount ?? 0) > g.hit0) settle(g, 'completed', t, tally)
        } else {
          const cell = g.cell ?? -1
          const gc = cell % N
          const gr = (cell / N) | 0
          if (cell >= 0 && gc >= pc && gc <= pc + 1 && gr >= pr && gr <= pr + 1) {
            settle(g, 'completed', t, tally)
          }
        }
      }
    }
    h = hashTick(h, p ? (p.x * 8) | 0 : -1)
    h = hashTick(h, p ? (p.y * 8) | 0 : -1)
    h = hashTick(h, p?.hp ?? -1)
    h = hashTick(h, cur.find((g) => g.status === 'pending')?.type ?? 0)
    if (world.state !== 'playing') {
      outcome =
        world.state === 'stageclear'
          ? 'stageclear'
          : world.state === 'gameover'
            ? 'lose'
            : 'state_end'
      break
    }
    if (input.isFinished) {
      outcome = 'replay_end'
      break
    }
  }
  for (const g of cur) if (g.status === 'pending') tally.pending += 1
  return {
    game: game.game,
    stage: game.stage,
    arm: 'human',
    ticks: t,
    outcome,
    tally: { ...tally, byType: tally.byType },
    hits: meter,
    hitsPer1k: hitsPer1kAliveTicks(meter),
    dodge: { dodges: 0, perp: 0, retreat: 0 },
    traceHash: h.toString(16),
  }
}

// ------------------------------------------------------------------ report

interface RateView {
  newGoals: number
  completed: number
  killed: number
  unreachable: number
  expired: number
  invalid: number
  superseded: number
  pending: number
  carried: number
  completionInclKill: number
  completionOfClosed: number
  completionExclChurn: number
  churnRate: number
  unreachableRate: number
  mismatchRateEarly: number
  unmappable: number
  unmappableRate: number
  unmappableByType: number[]
  meanTimeToGoal: number | null
  hitsPer1k: number
}

function rates(rows: GameResult[]): RateView {
  const sum = (f: (r: GameResult) => number): number => rows.reduce((a, r) => a + f(r), 0)
  const newGoals = sum((r) => r.tally.newGoals)
  const completed = sum((r) => r.tally.completed)
  const killed = sum((r) => r.tally.killed)
  const unreachable = sum((r) => r.tally.unreachable)
  const expired = sum((r) => r.tally.expired)
  const invalid = sum((r) => r.tally.invalid)
  const superseded = sum((r) => r.tally.superseded)
  const pending = sum((r) => r.tally.pending)
  const unmappable = sum((r) => r.tally.unmappable)
  const attempts = sum((r) => r.tally.mapsAttempts)
  const closed = completed + killed + unreachable + expired + invalid + superseded
  const exclChurnBase = newGoals - superseded
  const timeSum = sum((r) => r.tally.timeSum)
  const timeN = sum((r) => r.tally.timeN)
  const newEarly = sum((r) => r.tally.newGoalsEarly)
  const badEarly = sum((r) => r.tally.invalidEarly + r.tally.unreachableEarly)
  const unmappableEarly = sum((r) => r.tally.unmappableEarly)
  const hitPooled = mergeHitMeters(rows.map((r) => r.hits))
  const unmappableByType = EMPTY_UNMAPPABLE()
  for (const r of rows) {
    for (let i = 0; i < unmappableByType.length; i++) {
      unmappableByType[i]! += r.tally.unmappableByType[i] ?? 0
    }
  }
  return {
    newGoals,
    completed,
    killed,
    unreachable,
    expired,
    invalid,
    superseded,
    pending,
    carried: sum((r) => r.tally.carried),
    completionInclKill: newGoals > 0 ? (completed + killed) / newGoals : 0,
    completionOfClosed: closed > 0 ? (completed + killed) / closed : 0,
    completionExclChurn: exclChurnBase > 0 ? (completed + killed) / exclChurnBase : 0,
    churnRate: newGoals > 0 ? superseded / newGoals : 0,
    unreachableRate: newGoals > 0 ? unreachable / newGoals : 0,
    mismatchRateEarly:
      newEarly + unmappableEarly > 0
        ? (badEarly + unmappableEarly) / (newEarly + unmappableEarly)
        : 0,
    unmappable,
    unmappableRate: attempts > 0 ? unmappable / attempts : 0,
    unmappableByType,
    meanTimeToGoal: timeN > 0 ? timeSum / timeN : null,
    hitsPer1k: hitsPer1kAliveTicks(hitPooled),
  }
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

/** Stage 1 的硬判 4 类：PICKUP(3)/DEFEND(1)/SHOOT(7)/HUNT(8)。 */
const HARD_TYPES = [GOAL_PICKUP, GOAL_DEFEND, GOAL_SHOOT, GOAL_HUNT]

function typeTable(rows: GameResult[]): Array<Record<string, number | string>> {
  return HARD_TYPES.map((type) => {
    let newGoals = 0
    let completed = 0
    let killed = 0
    let timeSum = 0
    let timeN = 0
    for (const r of rows) {
      const t = r.tally.byType[type]!
      newGoals += t.newGoals
      completed += t.completed
      killed += t.killed
      timeSum += t.timeSum
      timeN += t.timeN
    }
    return {
      type: TYPE_NAMES[type]!,
      newGoals,
      completed,
      killed,
      completionInclKill: newGoals > 0 ? (completed + killed) / newGoals : 0,
      meanTimeToGoal: timeN > 0 ? timeSum / timeN : -1,
    }
  })
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const games = loadReplays(args.replays, args)
  const byGame = new Map<number, GameLabels>()
  for (const g of games) {
    const frames = unpackFrames(g.replay.frames)?.p1.length ?? 0
    byGame.set(g.game, emptyGameLabels(Math.min(args.ticks, frames)))
  }
  ingestLabelsFile(join(args.labels, 'labels.ndjson'), byGame)

  const arms: Array<'controller' | 'human'> =
    args.arm === 'both' ? ['human', 'controller'] : [args.arm]
  const all: Record<string, GameResult[]> = {}
  for (const arm of arms) {
    const rows: GameResult[] = []
    for (const g of games) {
      const gl = byGame.get(g.game)!
      const maxTicks = Math.min(args.ticks, gl.ticks)
      if (maxTicks <= 0) continue
      const build = buildSpecs(g, gl, maxTicks, args.decideEvery)
      const res =
        arm === 'human'
          ? runHumanArm(g, build.specs, maxTicks, build)
          : runControllerArm(g, build.specs, maxTicks, args.dodge, build)
      rows.push(res)
      if (!args.quiet) {
        const r = rates([res])
        console.log(
          `[${arm}] game=${g.game} stage=${g.stage} ticks=${res.ticks} ` +
            `new=${r.newGoals} incl=${pct(r.completionInclKill)} churn=${pct(r.churnRate)} ` +
            `invalid=${r.invalid} unmappable=${r.unmappable} hits1k=${r.hitsPer1k.toFixed(2)}`,
        )
      }
    }
    all[arm] = rows
    const agg = rates(rows)
    const report = {
      generatedAt: new Date().toISOString(),
      panel: {
        replays: args.replays,
        labels: args.labels,
        games: rows.length,
        ticks: args.ticks,
        decideEvery: args.decideEvery,
        arm,
        dodge: arm === 'human' ? false : args.dodge,
        stages: args.stages,
      },
      aggregate: agg,
      byType: typeTable(rows),
      perStage: [...new Set(rows.map((r) => r.stage))]
        .sort((a, b) => a - b)
        .map((stage) => {
          const rs = rows.filter((r) => r.stage === stage)
          const v = rates(rs)
          return {
            stage,
            n: rs.length,
            completionInclKill: v.completionInclKill,
            churnRate: v.churnRate,
            newGoals: v.newGoals,
          }
        }),
      runDigest: createHash('sha256')
        .update(JSON.stringify(rows.map((r) => ({ game: r.game, h: r.traceHash, o: r.outcome }))))
        .digest('hex'),
      games: rows,
    }
    mkdirSync(args.out, { recursive: true })
    writeFileSync(join(args.out, `goal-human-${arm}.json`), JSON.stringify(report, null, 2), 'utf8')
    const md = [
      `# 人类目标流面板（${arm}${arm === 'controller' && !args.dodge ? ' / no-dodge' : ''}）`,
      '',
      `面板：${rows.length} 局 × ≤${args.ticks} 拍，决策 = 签名变化点 ∪ K=${args.decideEvery} 补洞；` +
        `dodge=${arm === 'human' ? 'n/a' : args.dodge}；runDigest=${report.runDigest.slice(0, 16)}`,
      '',
      `- **completion_incl_kill（判门主体）：${pct(agg.completionInclKill)}**（完成 ${agg.completed} + 击杀 ${agg.killed} / 新目标 ${agg.newGoals}）`,
      `- completion_of_closed（诊断）${pct(agg.completionOfClosed)} · completion_excl_churn（只报不判）${pct(agg.completionExclChurn)}`,
      `- 顶掉率 ${pct(agg.churnRate)}（${agg.superseded}/${agg.newGoals}）· 不可达率 ${pct(agg.unreachableRate)}（${agg.unreachable}）· A1 失效 ${agg.invalid} · 局终未结算 ${agg.pending}`,
      `- unmappable ${agg.unmappable}（占映射尝试 ${pct(agg.unmappableRate)}；拆分：${TYPE_NAMES.map((n, i) => `${n} ${agg.unmappableByType[i] ?? 0}`).join(' · ')}）· 前 2,000 拍失配率 ${pct(agg.mismatchRateEarly)}`,
      `- **hitsPer1kAliveTicks ${agg.hitsPer1k.toFixed(2)}** · 完成目标平均拍数 ${agg.meanTimeToGoal?.toFixed(1) ?? '—'}`,
      '',
      '## 硬判 4 类（PICKUP/DEFEND/SHOOT/HUNT）',
      '',
      '| type | new | completed | killed | completion_incl_kill | mean ticks |',
      '|---|---:|---:|---:|---:|---:|',
      ...typeTable(rows).map(
        (r) =>
          `| ${r.type} | ${r.newGoals} | ${r.completed} | ${r.killed} | ${pct(Number(r.completionInclKill))} | ${Number(r.meanTimeToGoal) >= 0 ? Number(r.meanTimeToGoal).toFixed(1) : '—'} |`,
      ),
      '',
      '## 按关（护栏，不作方差推断）',
      '',
      '| stage | n | new | completion_incl_kill | churn |',
      '|---|---:|---:|---:|---:|',
      ...report.perStage.map(
        (s) =>
          `| ${s.stage} | ${s.n} | ${s.newGoals} | ${pct(s.completionInclKill)} | ${pct(s.churnRate)} |`,
      ),
      '',
      '> 口径：执行器在首个分叉动作后即与人类局发散（失配随局长增长，按前 2,000 拍分段报）；' +
        '空标签 / FREEZE 沿用上一有效目标集；人类锚 = 同一套生命周期记账下人类自己完成自己标签的比率。',
    ].join('\n')
    writeFileSync(join(args.out, `goal-human-${arm}.md`), md, 'utf8')
    console.log(md)
  }
}

if (import.meta.main) void main()

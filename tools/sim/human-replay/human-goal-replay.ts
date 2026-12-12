/**
 * human-goal-replay.ts — 「人类确实完成过」的目标片段回放台（Stage 1 规则迭代的靶子）。
 *
 * 思路（用户 2026-12-10 口径）：只看人类**真的完成**的目标片段，把注入那一刻的人类世界
 * 原样克隆出来，只注入**这一个**目标、只给人类当时用掉的拍数（`settleTick - injectTick`），
 * 让规则执行器从同一状态、同一预算重跑。完成了 = 执行器做到；没完成 = 真 bug，不是
 * 「世界早就发散」或「标签换得太快」的噪声。
 *
 * 与 `goal-human-floor.ts` 的关系：复用其标签装载、决策点流（签名变化 ∪ K=12）、
 * 人类臂完成判据与 matchKey 重锚；本工具只负责**抽取已完成片段 + 单目标重放**。
 *
 * 用法：
 *   bun tools/sim/human-replay/human-goal-replay.ts --labels tmp/goal-labels-v2-x121 \
 *     --replays nn-demo/human-classic35-hard-x121.ndjson --ticks 2000 \
 *     --per-type 120 --out tmp/hgr-2k --trace 3
 *   bun tools/sim/human-replay/human-goal-replay.ts --ticks 12000 --per-type 150 --out tmp/hgr-12k
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import { GoalController, type GoalTokenLike } from '../../../src/nn/goal-controller'
import type { GameLabels } from './goal-human-map'
import { resolveEntityByMatchKey } from './goal-human-map'
import {
  buildSpecs,
  emptyGameLabels,
  emptyTally,
  ingestLabelsFile,
  injectGoals,
  settle,
  setupWorld,
  type GameInput,
  type Tracked,
} from './goal-human-floor'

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
  perType: number
  maxBudget: number
  trace: number
  /** 只抽这些目标类型（1..8；空 = 全抽）。 */
  typesOnly: number[] | null
  stages: number[] | null
  limit: number
  dodge: boolean
  quiet: boolean
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v > 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const stagesRaw = (() => {
    const i = argv.indexOf('--stages')
    return i >= 0 ? argv[i + 1]! : ''
  })()
  return {
    replays: argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    labels: (() => {
      const i = argv.indexOf('--labels')
      return i >= 0 ? argv[i + 1]! : 'tmp/goal-labels-v2-x121'
    })(),
    out: (() => {
      const i = argv.indexOf('--out')
      return i >= 0 ? argv[i + 1]! : 'tmp/human-goal-replay'
    })(),
    ticks: Math.floor(argNum(argv, '--ticks', 2000)),
    decideEvery: Math.max(1, Math.floor(argNum(argv, '--decide-every', 12))),
    perType: Math.floor(argNum(argv, '--per-type', 120)),
    maxBudget: Math.floor(argNum(argv, '--max-budget', 900)),
    trace: Math.floor(argNum(argv, '--trace', 0)),
    typesOnly: (() => {
      const i = argv.indexOf('--types')
      if (i < 0) return null
      const list = argv[i + 1]!.split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 8)
      return list.length > 0 ? list : null
    })(),
    stages: stagesRaw
      ? stagesRaw
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n >= 0)
      : null,
    limit: Math.floor(argNum(argv, '--limit', 0)),
    dodge: !argv.includes('--no-dodge'),
    quiet: argv.includes('--quiet'),
  }
}

function loadReplays(path: string, args: Args): GameInput[] {
  const text = readFileSync(path, 'utf8')
  const raw = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const out: GameInput[] = []
  for (let g = 0; g < raw.length; g++) {
    if (args.limit > 0 && out.length >= args.limit) break
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    const snap = parsed.replay.initialSnapshot
    const stage = snap.stageIndex ?? parsed.replay.metadata?.stage ?? 0
    if (args.stages && !args.stages.includes(stage)) continue
    out.push({ game: g, stage, replay: parsed.replay, lines: raw[g]! })
  }
  return out
}

// ------------------------------------------------------------------ completed-segment extraction

interface HumanFrame {
  x: number
  y: number
  dir: string
  fire: boolean
  move: string | null
}

interface CompletedEvent {
  game: number
  stage: number
  type: number
  targetKind: number
  cell: number
  matchKey?: number
  injectTick: number
  settleTick: number
  /** 人类从注入到完成用掉的拍数（执行器预算）。 */
  budget: number
  /** 人类是「到达/命中」还是「击杀」。 */
  human: 'completed' | 'killed'
  /** 人类当时的逐拍轨迹（分析用：同一段人类怎么走到射界/怎么开火）。 */
  humanPath: HumanFrame[]
}

/**
 * 跑人类臂（与 `goal-human-floor.runHumanArm` 同一完成判据/决策点流），把每个
 * `completed`/`killed` 的目标片段记下来。不做任何世界克隆。
 */
function collectEvents(
  game: GameInput,
  gl: GameLabels,
  maxTicks: number,
  decideEvery: number,
  onlyTypes: Set<number> | null,
): CompletedEvent[] {
  const world = setupWorld(game.replay)
  const input = new ReplayInput(game.replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const build = buildSpecs(game, gl, maxTicks, decideEvery)
  const tally = emptyTally()
  const events: CompletedEvent[] = []
  const humanTrace: HumanFrame[] = []
  let cur: Tracked[] = []
  let si = 0
  let t = 0
  /** bulletId → 开火拍（只读观测）：命中归因只认「注入后开火的弹」。 */
  const bulletBorn = new Map<number, number>()
  for (; t < maxTicks; t++) {
    if (t === build.specs[si]?.tick) {
      const spec = build.specs[si]!
      si += 1
      cur = injectGoals(cur, spec.goals, t, world, tally)
    }
    humanTrace.push({
      x: world.player ? Math.round(world.player.x) : -1,
      y: world.player ? Math.round(world.player.y) : -1,
      dir: world.player?.dir ?? '?',
      fire: input.isFiring(),
      move: input.getMoveDirection(),
    })
    sim.tick()
    input.advance()
    // 命中归因：本拍被「注入后开火的弹」打中的敌车（旧弹命中不算目标完成）。
    const hitNow = new Set<number>()
    for (const ev of world.consumeEvents()) {
      if (ev.type === 'bullet_fired') bulletBorn.set(ev.bullet.id, t)
      else if (ev.type === 'enemy_hit' && ev.bulletId !== undefined) {
        const born = bulletBorn.get(ev.bulletId)
        if (born === undefined) continue
        for (const g of cur) {
          if (g.status === 'pending' && g.enemyId === ev.targetId && born >= g.injectTick) {
            hitNow.add(ev.targetId)
          }
        }
      }
    }
    const p = world.player
    if (p && p.alive) {
      const pc = (p.x / CELL) | 0
      const pr = (p.y / CELL) | 0
      for (const g of cur) {
        if (g.status !== 'pending') continue
        if (onlyTypes && !onlyTypes.has(g.type)) continue
        const before = g.status
        if ((g.targetKind ?? 1) === 2) {
          if (g.enemyId === undefined) continue
          if (!hitNow.has(g.enemyId)) continue
          const e = world.allTanks.find((x) => x.id === g.enemyId)
          if (!e || !e.alive) settle(g, 'killed', t, tally)
          else settle(g, 'completed', t, tally)
        } else {
          const cell = g.cell ?? -1
          const gc = cell % 25
          const gr = (cell / 25) | 0
          if (cell >= 0 && gc >= pc && gc <= pc + 1 && gr >= pr && gr <= pr + 1) {
            settle(g, 'completed', t, tally)
          }
        }
        const after = g.status as string
        if (before === 'pending' && (after === 'completed' || after === 'killed')) {
          events.push({
            game: game.game,
            stage: game.stage,
            type: g.type,
            targetKind: g.targetKind ?? 1,
            cell: g.cell ?? -1,
            matchKey: g.matchKey,
            injectTick: g.injectTick,
            settleTick: t,
            budget: Math.max(1, t - g.injectTick),
            human: after as 'completed' | 'killed',
            humanPath: humanTrace.slice(
              g.injectTick,
              Math.min(humanTrace.length, g.injectTick + Math.max(1, t - g.injectTick) + 1),
            ),
          })
        }
      }
    }
    if (world.state !== 'playing' || input.isFinished) break
  }
  return events
}

/** 每类按等步长抽 `perType` 个（跨局长/关卡均匀；不取头部）。 */
function sampleEvents(events: CompletedEvent[], perType: number): CompletedEvent[] {
  const byType = new Map<number, CompletedEvent[]>()
  for (const e of events) {
    const list = byType.get(e.type)
    if (list) list.push(e)
    else byType.set(e.type, [e])
  }
  const out: CompletedEvent[] = []
  for (const list of byType.values()) {
    if (list.length <= perType) {
      out.push(...list)
      continue
    }
    const step = list.length / perType
    for (let i = 0; i < perType; i++) out.push(list[Math.floor(i * step)]!)
  }
  return out.sort((a, b) => a.game - b.game || a.injectTick - b.injectTick || a.type - b.type)
}

// ------------------------------------------------------------------ single-goal replay

interface TraceRow {
  t: number
  px: number
  py: number
  dir: string
  move: string | null
  fire: boolean
  activeType: number
  activeCell: number | null
  targetHp: number | null
  targetDist: number | null
}

interface ScenarioResult {
  game: number
  stage: number
  type: number
  injectTick: number
  budget: number
  status: 'completed' | 'killed' | 'timeout' | 'dead' | 'unmappable' | 'state_end' | 'refused'
  doneTick: number
  /** setGoals 当场弹掉/后续失效（A1）——控制器自己的诊断，不参与完成判定。 */
  invalidated: boolean
  unreachable: boolean
  finalPlayerCell: number
  finalTargetCell: number | null
  /** 超时局控制器实际开火次数（诊断：走位/射界 vs 不开火）。 */
  shots?: number
  trace?: TraceRow[]
  /** 同一段人类自己的逐拍轨迹（对照用）。 */
  humanPath: HumanFrame[]
}

function footprint(cell: number, px: number, py: number): boolean {
  const gc = cell % 25
  const gr = (cell / 25) | 0
  const pc = (px / CELL) | 0
  const pr = (py / CELL) | 0
  return gc >= pc && gc <= pc + 1 && gr >= pr && gr <= pr + 1
}

function cellOf(x: number, y: number): number {
  return (((y / CELL) | 0) * 25 + ((x / CELL) | 0)) | 0
}

function runScenario(
  snap: WorldSnapshot,
  replay: GameInput['replay'],
  ev: CompletedEvent,
  dodge: boolean,
  traceOn: boolean,
  maxBudget: number,
): ScenarioResult {
  const world = setupWorld(replay)
  restoreWorld(world, snap)
  world.state = 'playing'
  const ctl = new GoalController(world, { replanEvery: 30, dodge })
  const sim = new Simulation(world, ctl)
  const base: ScenarioResult = {
    game: ev.game,
    stage: ev.stage,
    type: ev.type,
    injectTick: ev.injectTick,
    budget: Math.min(ev.budget, maxBudget),
    status: 'timeout',
    doneTick: -1,
    invalidated: false,
    unreachable: false,
    finalPlayerCell: -1,
    finalTargetCell: null,
    humanPath: ev.humanPath,
  }
  let enemyId = -1
  if ((ev.targetKind ?? 1) === 2) {
    if (ev.matchKey === undefined) return { ...base, status: 'unmappable' }
    const e = resolveEntityByMatchKey(
      world,
      ev.matchKey,
      ev.cell >= 0 ? { col: ev.cell % GRID, row: (ev.cell / GRID) | 0 } : null,
    )
    if (!e) return { ...base, status: 'unmappable' }
    enemyId = e.id
  }
  const goal: GoalTokenLike = {
    type: ev.type as GoalTokenLike['type'],
    targetKind: (ev.targetKind ?? 1) as GoalTokenLike['targetKind'],
    cell: ev.cell,
    matchKey: ev.matchKey,
  }
  ctl.setGoals([goal])
  if (!ctl.activeGoal) return { ...base, status: 'refused', invalidated: true }
  const s0 = ctl.stats
  const trace: TraceRow[] = []
  const targetAt = (): { hp: number | null; cell: number | null } => {
    if (enemyId < 0) return { hp: null, cell: null }
    const e = world.allTanks.find((x) => x.id === enemyId)
    if (!e) return { hp: null, cell: null }
    return { hp: e.hp, cell: cellOf(e.x, e.y) }
  }
  // 命中归因与人类臂一致：只认本场景内（注入后）开火的弹。快照里的旧弹不算。
  const bulletBorn = new Map<number, number>()
  let hitNow = false
  for (let k = 1; k <= base.budget; k++) {
    if (traceOn) {
      const p = world.player
      const tg = targetAt()
      trace.push({
        t: k - 1,
        px: p ? Math.round(p.x) : -1,
        py: p ? Math.round(p.y) : -1,
        dir: p ? p.dir : '?',
        move: ctl.getMoveDirection(),
        fire: ctl.isFiring(),
        activeType: ctl.activeGoal?.type ?? -1,
        activeCell: ctl.activeGoalCell
          ? ctl.activeGoalCell.col + ctl.activeGoalCell.row * 25
          : null,
        targetHp: tg.hp,
        targetDist:
          tg.cell !== null && p
            ? Math.abs((tg.cell % 25) - ((p.x / CELL) | 0)) +
              Math.abs(((tg.cell / 25) | 0) - ((p.y / CELL) | 0))
            : null,
      })
    }
    sim.tick()
    ctl.endFrame()
    hitNow = false
    for (const e of world.consumeEvents()) {
      if (e.type === 'bullet_fired') bulletBorn.set(e.bullet.id, k)
      else if (e.type === 'enemy_hit' && e.bulletId !== undefined && e.targetId === enemyId) {
        const born = bulletBorn.get(e.bulletId)
        if (born !== undefined && born >= 1) hitNow = true
      }
    }
    // 完成判据与人类臂逐字一致：空间 = 2×2 足迹覆盖；实体 = 注入后开火的弹命中/击杀。
    if ((ev.targetKind ?? 1) === 2) {
      const e = world.allTanks.find((x) => x.id === enemyId)
      if (hitNow && (!e || !e.alive))
        return { ...base, status: 'killed', doneTick: k, ...traceOut(trace, k) }
      if (hitNow) return { ...base, status: 'completed', doneTick: k, ...traceOut(trace, k) }
    } else if (world.player?.alive && footprint(ev.cell, world.player.x, world.player.y)) {
      return { ...base, status: 'completed', doneTick: k, ...traceOut(trace, k) }
    }
    if (world.state !== 'playing') {
      return { ...base, status: 'state_end', doneTick: k, ...traceOut(trace, k) }
    }
    if (!world.player?.alive) return { ...base, status: 'dead', doneTick: k, ...traceOut(trace, k) }
    // 判完成的是本工具，不是控制器：它要是因「旧弹命中」把目标当成完成弹掉，
    // 就按固定目标重新注入，保证整段预算都有人执行（否则剩半段直接 HOLD）。
    if (!ctl.activeGoal) ctl.setGoals([goal])
  }
  const tg = targetAt()
  return {
    ...base,
    status: 'timeout',
    invalidated: ctl.stats.invalid > s0.invalid,
    unreachable: ctl.stats.unreachable > s0.unreachable,
    finalPlayerCell: world.player ? cellOf(world.player.x, world.player.y) : -1,
    finalTargetCell: tg.cell,
    shots: ctl.stats.shots,
    ...traceOut(trace, base.budget),
  }
}

function traceOut(trace: TraceRow[], _k: number): { trace?: TraceRow[] } {
  return trace.length > 0 ? { trace } : {}
}

/** 对一局：人类重放到每个片段的注入拍，克隆世界 → 单目标重放。 */
function runGameScenarios(game: GameInput, events: CompletedEvent[], args: Args): ScenarioResult[] {
  const world = setupWorld(game.replay)
  const input = new ReplayInput(game.replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const out: ScenarioResult[] = []
  let ei = 0
  const lastTick = events[events.length - 1]!.injectTick
  for (let t = 0; t <= lastTick; t++) {
    while (ei < events.length && events[ei]!.injectTick === t) {
      const snap = cloneWorld(world)
      out.push(
        runScenario(snap, game.replay, events[ei]!, args.dodge, args.trace > 0, args.maxBudget),
      )
      ei += 1
    }
    sim.tick()
    input.advance()
    world.consumeEvents()
  }
  return out
}

// ------------------------------------------------------------------ report

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

interface TypeReport {
  type: string
  n: number
  completed: number
  killed: number
  total: number
  rate: number
  meanDoneTick: number | null
  meanBudget: number
  fail: Record<string, number>
}

function typeReports(rows: ScenarioResult[]): TypeReport[] {
  const out: TypeReport[] = []
  for (let type = 1; type <= 8; type++) {
    const rs = rows.filter((r) => r.type === type)
    if (rs.length === 0) continue
    const fail: Record<string, number> = {}
    for (const r of rs) {
      if (r.status === 'completed' || r.status === 'killed') continue
      fail[r.status] = (fail[r.status] ?? 0) + 1
    }
    const done = rs.filter((r) => r.status === 'completed' || r.status === 'killed')
    out.push({
      type: TYPE_NAMES[type]!,
      n: rs.length,
      completed: rs.filter((r) => r.status === 'completed').length,
      killed: rs.filter((r) => r.status === 'killed').length,
      total: done.length,
      rate: done.length / rs.length,
      meanDoneTick: done.length ? done.reduce((a, r) => a + r.doneTick, 0) / done.length : null,
      meanBudget: rs.reduce((a, r) => a + r.budget, 0) / rs.length,
      fail,
    })
  }
  return out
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

  const onlyTypes = args.typesOnly ? new Set(args.typesOnly) : null
  const allEvents: CompletedEvent[] = []
  for (const g of games) {
    const gl = byGame.get(g.game)!
    const maxTicks = Math.min(args.ticks, gl.ticks)
    if (maxTicks <= 0) continue
    allEvents.push(...collectEvents(g, gl, maxTicks, args.decideEvery, onlyTypes))
  }
  const picked = sampleEvents(allEvents, args.perType)
  if (!args.quiet) {
    console.log(
      `完成片段 ${allEvents.length} 个；抽样 ${picked.length} 个（每类 ≤${args.perType}）——开始单目标重放`,
    )
  }

  const rows: ScenarioResult[] = []
  const byGameEvents = new Map<number, CompletedEvent[]>()
  for (const e of picked) {
    const list = byGameEvents.get(e.game)
    if (list) list.push(e)
    else byGameEvents.set(e.game, [e])
  }
  for (const g of games) {
    const evs = byGameEvents.get(g.game)
    if (!evs || evs.length === 0) continue
    const rs = runGameScenarios(g, evs, args)
    rows.push(...rs)
    if (!args.quiet) {
      const t = typeReports(rs)
      console.log(
        `[${g.game}/stage ${g.stage}] ` + t.map((r) => `${r.type} ${r.total}/${r.n}`).join(' · '),
      )
    }
  }

  const reports = typeReports(rows)
  mkdirSync(args.out, { recursive: true })
  const failures = rows.filter((r) => r.status !== 'completed' && r.status !== 'killed')
  const tracesOut: string[] = []
  if (args.trace > 0) {
    const perType = new Map<number, number>()
    const lines: string[] = []
    for (const f of failures) {
      const n = perType.get(f.type) ?? 0
      if (n >= args.trace) continue
      perType.set(f.type, n + 1)
      lines.push(JSON.stringify(f))
    }
    const path = join(args.out, 'failure-traces.ndjson')
    writeFileSync(path, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8')
    tracesOut.push(path)
    for (const r of rows) if (!(r.trace && r.trace.length)) delete r.trace
  }
  writeFileSync(
    join(args.out, 'human-goal-replay.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        panel: {
          replays: args.replays,
          labels: args.labels,
          games: games.length,
          ticks: args.ticks,
          perType: args.perType,
          dodge: args.dodge,
          completedEvents: allEvents.length,
          sampled: picked.length,
        },
        byType: reports,
        failures,
        traces: tracesOut,
        rows,
      },
      null,
      2,
    ),
    'utf8',
  )
  const md = [
    '# 人类已完成目标 · 单目标重放台',
    '',
    `面板：${games.length} 局 × ≤${args.ticks} 拍；人类完成片段 ${allEvents.length} 个，抽样 ${picked.length} 个（每类 ≤${args.perType}）；dodge=${args.dodge}`,
    '',
    '| type | n | completed | killed | rate | mean done tick | mean budget | fail |',
    '|---|---:|---:|---:|---:|---:|---:|---|',
    ...reports.map(
      (r) =>
        `| ${r.type} | ${r.n} | ${r.completed} | ${r.killed} | ${pct(r.rate)} | ${
          r.meanDoneTick === null ? '—' : r.meanDoneTick.toFixed(1)
        } | ${r.meanBudget.toFixed(1)} | ${
          Object.entries(r.fail)
            .map(([k, v]) => `${k} ${v}`)
            .join(' · ') || '—'
        } |`,
    ),
    '',
    '> 口径：只在人类**确实完成**（到达/命中/击杀）的片段上重放；世界 = 注入拍的人类快照（含 RNG），',
    '> 预算 = 人类当时用掉的拍数；只注入该目标。完成判据与人类臂逐字一致。',
  ].join('\n')
  writeFileSync(join(args.out, 'human-goal-replay.md'), md, 'utf8')
  console.log(md)
}

void main()

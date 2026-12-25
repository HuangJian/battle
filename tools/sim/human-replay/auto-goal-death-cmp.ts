/**
 * auto-goal-death-cmp.ts — 用**阵亡局**对比人类与「规则目标 + 执行器」：找出上层目标与底层执行的缺陷。
 *
 * 输入：整局面板的 `rows.ndjson`（`auto-goal-game.ts --out`）里 `dead === true` 的局。
 * 对每局：
 *   ① 人类臂（原始录像输入）逐拍记录：玩家格、移动/开火、6 格内活敌、被几个炮口指着、最近敌距、
 *      最近敌弹命中拍（不做遮挡计算）；
 *   ② 规则臂（缺省目标 + 执行器）逐拍记录同一串读数 + 当前目标；在 `tank_destroyed`（玩家）那一拍，
 *      用**上一拍冻结的上下文**记一条阵亡现场。
 *
 * 输出：每条阵亡一行（目标 / 位置 / 杀手 / 敌弹 ETA / 人类同拍），加聚合读数：
 *   按目标的分布、敌弹 ETA 分布、杀手距离、我方是否在敌车火线上、与人类同拍的最近敌距对比。
 *
 * 用法：
 *   bun tools/sim/human-replay/auto-goal-death-cmp.ts --out tmp/death-cmp
 *   bun tools/sim/human-replay/auto-goal-death-cmp.ts --rows tmp/agg-final2/rows.ndjson --trace
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DIR_VECTORS } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import type { GoalTokenLike } from '../../../src/ai/rule/types'
import { centerCell } from '../../../src/ai/rule/grid'
import { enemyLaneCovers } from '../../../src/ai/rule/threat'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import type { Replay } from '../../../src/replay/types'
import type { Bullet } from '../../../src/types'
import { setupWorld } from './goal-human-floor'
import { defaultGameTask, makeCtl, TYPE_NAMES, type GameTask } from './auto-goal-game-run'

interface Args {
  rows: string
  replays: string
  out: string
  every: number
  ticks: number
  trace: boolean
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : dflt
}

const args: Args = {
  rows: 'tmp/agg-final2/rows.ndjson',
  replays: 'nn-demo/human-classic35-hard-x185.ndjson',
  out: 'tmp/death-cmp',
  every: Math.max(1, Math.floor(argNum(process.argv, '--every', 12))),
  ticks: Math.floor(argNum(process.argv, '--ticks', 12000)),
  trace: process.argv.includes('--trace'),
}
if (process.argv.includes('--rows')) args.rows = process.argv[process.argv.indexOf('--rows') + 1]!
if (process.argv.includes('--replays'))
  args.replays = process.argv[process.argv.indexOf('--replays') + 1]!
if (process.argv.includes('--out')) args.out = process.argv[process.argv.indexOf('--out') + 1]!

interface Row {
  game: number
  dead: boolean
  endState?: string
}

const rowsAll = readFileSync(args.rows, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as Row)
const deadGames = rowsAll.filter((r) => r.dead).map((r) => r.game)
if (deadGames.length === 0) {
  console.log('no dead games in rows')
  process.exit(0)
}

const lines = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const replayOf = new Map<number, Replay>()
for (const g of deadGames) {
  const parsed = parseReplayFile(lines[g]!)
  if (!('error' in parsed)) replayOf.set(g, parsed.replay)
}

/** 弹丸沿当前方向的命中拍（只算对齐 + 距离，不算地形遮挡）。-1 = 不朝玩家。 */
function bulletEta(b: Bullet, px: number, py: number, pw: number, ph: number): number {
  if (b.isPlayer) return -1
  const v = DIR_VECTORS[b.dir]
  const ppt = b.speed > 0 ? b.speed : 4
  if (v.dy !== 0) {
    if (b.x + b.w <= px || b.x >= px + pw) return -1
    const gap = v.dy > 0 ? py - (b.y + b.h) : b.y - (py + ph)
    if (gap <= 0) return 0
    return Math.ceil(gap / ppt)
  }
  if (b.y + b.h <= py || b.y >= py + ph) return -1
  const gap = v.dx > 0 ? px - (b.x + b.w) : b.x - (px + pw)
  if (gap <= 0) return 0
  return Math.ceil(gap / ppt)
}

interface Ctx {
  k: number
  col: number
  row: number
  dir: string
  moving: boolean
  firing: boolean
  hp: number
  lives: number
  goal: string
  targetId: number | null
  nearest: number
  near6: number
  facing: number
  minEta: number
  inLane: boolean
}

function snapshot(
  w: World,
  activeGoal: GoalTokenLike | null,
  k: number,
  moving: boolean,
  firing: boolean,
): Ctx | null {
  const p = w.player
  if (!p || !p.alive) return null
  const pc = centerCell(p)
  let nearest = Infinity
  let near6 = 0
  let facing = 0
  for (const t of w.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < nearest) nearest = d
    if (d <= 6) near6 += 1
    if (enemyLaneCovers(w, t, pc)) facing += 1
  }
  let minEta = -1
  for (const b of w.bullets) {
    const eta = bulletEta(b, p.x, p.y, p.w, p.h)
    if (eta < 0) continue
    if (minEta < 0 || eta < minEta) minEta = eta
  }
  const g = activeGoal
  return {
    k,
    col: pc.col,
    row: pc.row,
    dir: p.dir,
    moving,
    firing,
    hp: p.hp,
    lives: w.lives,
    goal: g
      ? `${TYPE_NAMES[g.type] ?? g.type}${g.trackId !== undefined ? `#${g.trackId}` : g.cell !== undefined ? `@${g.cell % 25},${Math.floor(g.cell / 25)}` : ''}`
      : 'HOLD',
    targetId: g?.trackId ?? null,
    nearest,
    near6,
    facing,
    minEta,
    inLane: facing > 0,
  }
}

interface Death {
  game: number
  tick: number
  ctx: Ctx
  killerId: number
  killerDist: number
  killerKind: string
  killerDBase: number
  human: {
    col: number
    row: number
    moving: boolean
    firing: boolean
    nearest: number
    near6: number
    facing: number
    minEta: number
  } | null
}

const deaths: Death[] = []
const endStates: { game: number; state: string; deaths: number }[] = []
const humanByGame = new Map<number, Ctx[]>()
const humanDeaths = new Map<number, number>()

for (const game of deadGames) {
  const replay = replayOf.get(game)
  if (!replay) continue
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const task: GameTask = defaultGameTask(game, lines[game]!, 0)
  const budget = Math.min(task.ticks, frames + 2400)
  // --- 人类臂：逐拍读数（用于同拍对照）。
  {
    const w = setupWorld(replay)
    const input = new ReplayInput(replay.frames)
    const sim = new Simulation(w, input)
    sim.input2 = input.input2 ?? null
    const trace: Ctx[] = []
    let deathsN = 0
    for (let k = 1; k <= budget; k++) {
      const moving = input.getMoveDirection() !== null
      const firing = input.isFiring()
      trace.push(
        snapshot(w, null, k, moving, firing) ?? {
          k,
          col: -1,
          row: -1,
          dir: '?',
          moving,
          firing,
          hp: 0,
          lives: 0,
          goal: '-',
          targetId: null,
          nearest: -1,
          near6: 0,
          facing: 0,
          minEta: -1,
          inLane: false,
        },
      )
      sim.tick()
      input.advance()
      for (const ev of w.consumeEvents()) {
        if (ev.type === 'tank_destroyed' && ev.tank.isPlayer && ev.by === 'enemy') deathsN += 1
      }
      if (w.state !== 'playing') break
    }
    humanByGame.set(game, trace)
    humanDeaths.set(game, deathsN)
  }
  // --- 规则臂：同一世界，目标层 + 执行器。
  const w = setupWorld(replay)
  let deathsOfGame = 0
  const ctl = makeCtl(w, task)
  const sim = new Simulation(w, ctl)
  let lastSig = ''
  let lastDecision = -1000
  let prevGoals: GoalTokenLike[] = []
  for (let k = 1; k <= budget; k++) {
    if (k === 1 || k - lastDecision >= task.every) {
      const goals = inferGoals(w, {
        pickupRadius: task.pickupRadius,
        pickupFirstRadius: task.pickupFirstRadius,
        shoot: task.shoot,
        shootMode: task.shootMode,
        shootHold: task.shootHold,
        opening: task.opening,
        openingWindow: task.openingWindow,
        defendLos: task.defendLos,
        stick: task.stick,
        nearBaseDist: task.nearBaseDist,
        closeRadius: task.closeRadius,
        closeBaseSlack: task.closeBaseSlack,
        defendDist: task.defendDist,
        ringDanger: task.ringDanger,
        multiHunt: task.multiHunt,
        multiHuntBand: task.multiHuntBand,
        baseShooterFirst: task.baseShooterFirst,
        defendCover: task.defendCover,
        prev: prevGoals,
      })
      const sig = goals
        .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
        .join('|')
      if (goals.length > 0 && !ctl.baseFallbackActive && (sig !== lastSig || k === 1)) {
        ctl.setGoals(goals)
        lastDecision = k
        lastSig = sig
      }
      // `prev` 每次决策都更新：SHOOT 承诺期（`untilFrame`）续约与冷却靠它跨决策保留。
      prevGoals = goals
    }
    const ctx = snapshot(w, ctl.activeGoal, k, ctl.getMoveDirection() !== null, ctl.isFiring())
    const livesBefore = w.lives
    sim.tick()
    ctl.endFrame()
    for (const ev of w.consumeEvents()) {
      if (ev.type !== 'tank_destroyed' || !ev.tank.isPlayer || ev.by !== 'enemy') continue
      const p = ev.tank
      const pc = centerCell(p)
      const h = humanByGame.get(game)?.[k - 1] ?? null
      const killer = ev.byId === undefined ? undefined : w.allTanks.find((t) => t.id === ev.byId)
      const kc = killer ? centerCell(killer) : null
      if (ctx) {
        deaths.push({
          game,
          tick: k,
          ctx,
          killerId: ev.byId ?? -1,
          killerDist: kc ? Math.abs(kc.col - pc.col) + Math.abs(kc.row - pc.row) : -1,
          killerKind: killer?.kind ?? '?',
          killerDBase: kc ? Math.abs(kc.col - 12) + Math.abs(kc.row - 24) : -1,
          human: h
            ? {
                col: h.col,
                row: h.row,
                moving: h.moving,
                firing: h.firing,
                nearest: h.nearest,
                near6: h.near6,
                facing: h.facing,
                minEta: h.minEta,
              }
            : null,
        })
      }
      deathsOfGame += 1
      if (args.trace) {
        console.log(
          `g${game} death k=${k} lives ${livesBefore}->${w.lives} p=${ctx?.col},${ctx?.row} goal=${ctx?.goal} killer=${ev.byId}(${killer?.kind}) d=${kc ? Math.abs(kc.col - pc.col) + Math.abs(kc.row - pc.row) : -1} eta=${ctx?.minEta} facing=${ctx?.facing} hp=${ctx?.hp} | human k=${k} ${h ? `${h.col},${h.row} near=${h.nearest} facing=${h.facing} eta=${h.minEta}` : '-'}`,
        )
      }
    }
    if (w.state !== 'playing') break
  }
  const row = rowsAll.find((r) => r.game === game) as Row & { endState?: string }
  if (row?.endState && row.endState !== w.state) {
    console.log(`! g${game}: 分析臂结局 ${w.state} ≠ 面板 ${row.endState}（同局不可复现）`)
  }
  endStates.push({ game, state: w.state, deaths: deathsOfGame })
}

const p50 = (xs: number[]): number => {
  const v = xs.filter((x) => x >= 0).sort((a, b) => a - b)
  if (v.length === 0) return -1
  return v[Math.min(v.length - 1, Math.round(0.5 * (v.length - 1)))]!
}
const pct = (a: number, b: number): string => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`

mkdirSync(args.out, { recursive: true })
writeFileSync(
  join(args.out, 'deaths.ndjson'),
  deaths.map((d) => JSON.stringify(d)).join('\n') + '\n',
  'utf8',
)
const linesOut = [
  '# 阵亡局对比：规则目标+执行器 vs 人类',
  '',
  `dead games ${deadGames.length} · deaths ${deaths.length} · 人类臂阵亡 ${[...humanDeaths.values()].reduce((a, b) => a + b, 0)}`,
  '',
  '| game | tick | goal | p cell | hp | killer | 敌弹 ETA | 被指炮口 | 6 格敌 | 人类同拍 cell | 人类最近敌 | 人类 ETA |',
  '|---:|---:|---|---|---:|---|---:|---:|---:|---|---:|---:|',
  ...deaths.map(
    (d) =>
      `| g${d.game} | ${d.tick} | ${d.ctx.goal} | ${d.ctx.col},${d.ctx.row} | ${d.ctx.hp} | #${d.killerId} ${d.killerKind} d${d.killerDist} | ${d.ctx.minEta} | ${d.ctx.facing} | ${d.ctx.near6} | ${d.human ? `${d.human.col},${d.human.row}` : '-'} | ${d.human?.nearest ?? '-'} | ${d.human?.minEta ?? '-'} |`,
  ),
  '',
  `- 目标分布：${Object.entries(
    deaths.reduce<Record<string, number>>((acc, d) => {
      const t = d.ctx.goal.split(/[#@]/)[0]!
      acc[t] = (acc[t] ?? 0) + 1
      return acc
    }, {}),
  )
    .map(([t, n]) => `${t} ${n}`)
    .join(' · ')}`,
  `- 敌弹 ETA p50：${p50(deaths.map((d) => d.ctx.minEta))} 拍；≤6 拍 ${pct(deaths.filter((d) => d.ctx.minEta >= 0 && d.ctx.minEta <= 6).length, deaths.length)}`,
  `- 杀手距离 p50：${p50(deaths.map((d) => d.killerDist))} 格；≤6 格 ${pct(deaths.filter((d) => d.killerDist >= 0 && d.killerDist <= 6).length, deaths.length)}`,
  `- 被炮口指着：${pct(deaths.filter((d) => d.ctx.facing > 0).length, deaths.length)} · 人类同拍：${pct(deaths.filter((d) => (d.human?.facing ?? 0) > 0).length, deaths.length)}`,
  `- 最近敌距 p50：我方 ${p50(deaths.map((d) => d.ctx.nearest))} · 人类同拍 ${p50(deaths.map((d) => d.human?.nearest ?? -1))}`,
  `- 6 格内敌数 p50：我方 ${p50(deaths.map((d) => d.ctx.near6))} · 人类同拍 ${p50(deaths.map((d) => d.human?.near6 ?? -1))}`,
  `- 我方阵亡时在开火：${pct(deaths.filter((d) => d.ctx.firing).length, deaths.length)} · 人类同拍开火：${pct(deaths.filter((d) => d.human?.firing === true).length, deaths.length)}`,
  `- 人类同拍在移动：${pct(deaths.filter((d) => d.human?.moving === true).length, deaths.length)}`,
  '',
  '| game | 人类剩余命 |',
  '|---:|---:|',
  ...[...humanDeaths.entries()].map(([g, n]) => `| g${g} | ${3 - n} |`),
].join('\n')
writeFileSync(join(args.out, 'death-cmp.md'), linesOut, 'utf8')
console.log(linesOut)

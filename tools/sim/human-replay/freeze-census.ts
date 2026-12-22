/**
 * freeze-census.ts — 人类录像里 FREEZE（冰冻清场）阶段的**行为普查**（Stage 1.2，零训练）。
 *
 * 目的（用户 2026-12-11 口径）：FREEZE 不是目标而是阶段 —— 冰期要「消除隐患（defend）/
 * 扩大战果（hunt·shoot）/ 拾取道具（pickup）」。本工具先量人类在这三段里**到底先做哪件事**，
 * 供 `src/ai/rule/freeze.ts` 的优先级表定值，不做任何判定。
 *
 * 口径：
 *   · 冻结 = `world.freezeTimer > 0`（`POWERUP_DURATION_MS=20000` ⇒ 1200 拍；`+=` 可叠加）。
 *   · 段位按**归一化剩余** `rem = min(1, freezeTimer/20000)`：early `rem>0.66` / mid `0.33..0.66`
 *     / late `≤0.33`（plan §4.2 的「早期多打多捡、后期转防守」先验，这里只量不判）。
 *   · `pre` = 冻结起点前 180 拍；`post` = 冻结结束后 180 拍；`calm` = 其余非冻结拍（基线）。
 *   · 标签取 `tmp/goal-labels-v2-x121/labels.ndjson` 的非 FREEZE 类型（FREEZE 是阶段，不进目标）。
 *   · 产出：① 段位 × 可用性（敌人/道具/基地威胁）的标签率与产出率；② 段位 × 最近敌距的
 *     标签率；③ 冲突拍（敌人 ≤6 且道具 ≤6）的 12 拍意图（接近敌/接近道具/两者/都不是）；
 *     ④ 冻结起点后首次击杀/拾取/命中/受击的延迟。
 *
 * 用法：
 *   bun tools/sim/human-replay/freeze-census.ts
 *   bun tools/sim/human-replay/freeze-census.ts --limit 20 --out tmp/freeze-census-20
 *   bun tools/sim/human-replay/freeze-census.ts --replays nn-demo/human-classic35-hard-x135.ndjson --labels tmp/goal-labels-v2-x135
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS, CELL, GRID, POWERUP_DURATION_MS, TICK_MS } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import type { Replay } from '../../../src/replay/types'
import type { Tank } from '../../../src/types'
import {
  emptyGameLabels,
  ingestLabelsFile,
  labelsAt,
  setupWorld,
  type GameInput,
} from './goal-human-floor'
import { V2, type GameLabels } from './goal-human-map'

const FREEZE_FULL = POWERUP_DURATION_MS / TICK_MS // 1200 拍
const PRE_POST = 180
const AHEAD = 12 // 意图判定窗口（拍）
const GRID_N = GRID

// ------------------------------------------------------------------ args

interface Args {
  replays: string
  labels: string
  out: string
  limit: number
  ticks: number
  quiet: boolean
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v > 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  return {
    replays: argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    labels: (() => {
      const i = argv.indexOf('--labels')
      return i >= 0 ? argv[i + 1]! : 'tmp/goal-labels-v2-x121'
    })(),
    out: (() => {
      const i = argv.indexOf('--out')
      return i >= 0 ? argv[i + 1]! : 'tmp/freeze-census'
    })(),
    limit: Math.floor(num(argv, '--limit', 0)),
    ticks: Math.floor(num(argv, '--ticks', 12000)),
    quiet: argv.includes('--quiet'),
  }
}

// ------------------------------------------------------------------ geometry

function ringCells(): Set<number> {
  const out = new Set<number>()
  const bc = BASE_POS.col
  const br = BASE_POS.row
  const add = (c: number, r: number): void => {
    if (c >= 0 && c < GRID_N && r >= 0 && r < GRID_N) out.add(r * GRID_N + c)
  }
  for (let c = bc - 1; c <= bc + 2; c++) add(c, br - 1)
  add(bc - 1, br)
  add(bc - 1, br + 1)
  add(bc + 2, br)
  add(bc + 2, br + 1)
  return out
}
const RING = ringCells()
const BASE_CELL = BASE_POS.row * GRID_N + BASE_POS.col

const centerCellOf = (t: { x: number; y: number; w: number; h: number }): number =>
  (((t.y + t.h / 2) / CELL) | 0) * GRID_N + (((t.x + t.w / 2) / CELL) | 0)

const manhattan = (a: number, b: number): number =>
  Math.abs((a % GRID_N) - (b % GRID_N)) + Math.abs(((a / GRID_N) | 0) - ((b / GRID_N) | 0))

/**
 * 敌车炮口是否对着基地/环墙：沿朝向走，先撞 'base' 或**环墙砖**就算（同 defend-gap 口径）。
 */
function aimedAtBase(grid: readonly (readonly string[])[], t: Tank): boolean {
  const dx = t.dir === 'left' ? -1 : t.dir === 'right' ? 1 : 0
  const dy = t.dir === 'up' ? -1 : t.dir === 'down' ? 1 : 0
  if (dx === 0 && dy === 0) return false
  let col = Math.floor((t.x + t.w / 2) / CELL)
  let row = Math.floor((t.y + t.h / 2) / CELL)
  for (let k = 0; k < 40; k++) {
    col += dx
    row += dy
    if (col < 0 || col >= GRID_N || row < 0 || row >= GRID_N) return false
    const tt = grid[row]![col]!
    if (tt === 'base') return true
    if (tt === 'brick' || tt === 'steel') return RING.has(row * GRID_N + col)
  }
  return false
}

// ------------------------------------------------------------------ per-tick series

interface Series {
  game: number
  stage: number
  ticks: number
  freeze: Uint8Array
  rem: Float32Array
  enemyN: Uint8Array
  dEnemy: Int16Array
  e4: Uint8Array
  e6: Uint8Array
  e8: Uint8Array
  itemN: Uint8Array
  dItem: Int16Array
  /** 最近道具类型：0 none / 1 freeze / 2 其它。 */
  itemType: Uint8Array
  threatN: Uint8Array
  threatD: Int16Array
  labelMask: Uint8Array
  moving: Uint8Array
  firing: Uint8Array
  hits: Uint8Array
  kills: Uint8Array
  damage: Uint16Array
  hitsTaken: Uint8Array
  pickups: Uint8Array
  bricks: Uint8Array
  dBase: Int16Array
  playerCell: Int16Array
  alive: Uint8Array
}

function emptySeries(game: number, stage: number, ticks: number): Series {
  return {
    game,
    stage,
    ticks,
    freeze: new Uint8Array(ticks),
    rem: new Float32Array(ticks),
    enemyN: new Uint8Array(ticks),
    dEnemy: new Int16Array(ticks).fill(-1),
    e4: new Uint8Array(ticks),
    e6: new Uint8Array(ticks),
    e8: new Uint8Array(ticks),
    itemN: new Uint8Array(ticks),
    dItem: new Int16Array(ticks).fill(-1),
    itemType: new Uint8Array(ticks),
    threatN: new Uint8Array(ticks),
    threatD: new Int16Array(ticks).fill(-1),
    labelMask: new Uint8Array(ticks),
    moving: new Uint8Array(ticks),
    firing: new Uint8Array(ticks),
    hits: new Uint8Array(ticks),
    kills: new Uint8Array(ticks),
    damage: new Uint16Array(ticks),
    hitsTaken: new Uint8Array(ticks),
    pickups: new Uint8Array(ticks),
    bricks: new Uint8Array(ticks),
    dBase: new Int16Array(ticks).fill(-1),
    playerCell: new Int16Array(ticks).fill(-1),
    alive: new Uint8Array(ticks),
  }
}

function captureGame(game: GameInput, gl: GameLabels, maxTicks: number): Series {
  const world: World = setupWorld(game.replay)
  const input = new ReplayInput(game.replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const s = emptySeries(game.game, game.stage, maxTicks)
  const grid = world.tileMap.grid
  let prevX = -1
  let prevY = -1
  let t = 0
  for (; t < maxTicks && !input.isFinished && world.state === 'playing'; t++) {
    const player = world.player
    const pAlive = !!player && player.alive && (player.spawnTimer ?? 0) <= 0
    s.alive[t] = pAlive ? 1 : 0
    s.freeze[t] = world.freezeTimer > 0 ? 1 : 0
    s.rem[t] = Math.min(1, Math.max(0, world.freezeTimer / POWERUP_DURATION_MS))
    // 标签（非 FREEZE 位掩码）
    const labels = labelsAt(gl, t)
    let mask = 0
    for (let i = 0; i < labels.length; i++) {
      const type = labels[i]!.type
      if (type === V2.FREEZE || type === V2.NONE) continue
      mask |= 1 << type
    }
    s.labelMask[t] = mask
    if (pAlive && player) {
      const pc = centerCellOf(player)
      s.playerCell[t] = pc
      s.dBase[t] = manhattan(pc, BASE_CELL)
      s.moving[t] = prevX >= 0 && (prevX !== player.x || prevY !== player.y) ? 1 : 0
      prevX = player.x
      prevY = player.y
      // 敌人
      let n = 0
      let best = -1
      let c4 = 0
      let c6 = 0
      let c8 = 0
      let thN = 0
      let thD = -1
      const tanks = world.allTanks
      for (let i = 0; i < tanks.length; i++) {
        const e = tanks[i]!
        if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
        n += 1
        const ec = centerCellOf(e)
        const d = manhattan(pc, ec)
        if (best < 0 || d < best) best = d
        if (d <= 4) c4 += 1
        if (d <= 6) c6 += 1
        if (d <= 8) c8 += 1
        if (aimedAtBase(grid, e)) {
          thN += 1
          const db = manhattan(ec, BASE_CELL)
          if (thD < 0 || db < thD) thD = db
        }
      }
      s.enemyN[t] = n
      s.dEnemy[t] = best
      s.e4[t] = c4
      s.e6[t] = c6
      s.e8[t] = c8
      s.threatN[t] = thN
      s.threatD[t] = thD
      // 道具
      let itemN = 0
      let bestItem = -1
      let itemType = 0
      for (let i = 0; i < world.powerUps.length; i++) {
        const pu = world.powerUps[i]!
        if (!pu.alive) continue
        itemN += 1
        const d = manhattan(pc, centerCellOf(pu))
        if (bestItem < 0 || d < bestItem) {
          bestItem = d
          itemType = pu.type === 'freeze' ? 1 : 2
        }
      }
      s.itemN[t] = itemN
      s.dItem[t] = bestItem
      s.itemType[t] = itemType
    }
    sim.tick()
    input.advance()
    const ev = world.consumeEvents()
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i]!
      if (e.type === 'bullet_fired') {
        if (e.bullet.isPlayer) s.firing[t] = 1
      } else if (e.type === 'enemy_hit') {
        s.hits[t] = Math.min(255, s.hits[t]! + 1)
      } else if (e.type === 'tank_destroyed') {
        if (e.tank.allegiance === 'enemy') s.kills[t] = Math.min(255, s.kills[t]! + 1)
      } else if (e.type === 'player_hit') {
        s.hitsTaken[t] = Math.min(255, s.hitsTaken[t]! + 1)
      } else if (e.type === 'player_damage') {
        s.damage[t] = Math.min(65535, s.damage[t]! + e.damage)
      } else if (e.type === 'powerup_collected') {
        s.pickups[t] = Math.min(255, s.pickups[t]! + 1)
      } else if (e.type === 'terrain_destroyed') {
        s.bricks[t] = Math.min(255, s.bricks[t]! + 1)
      }
    }
  }
  s.ticks = t
  return s
}

// ------------------------------------------------------------------ phase model

type Phase = 'pre' | 'early' | 'mid' | 'late' | 'post' | 'calm'

interface Run {
  start: number
  end: number
}

function freezeRuns(s: Series): Run[] {
  const runs: Run[] = []
  let start = -1
  for (let t = 0; t < s.ticks; t++) {
    if (s.freeze[t]) {
      if (start < 0) start = t
    } else if (start >= 0) {
      runs.push({ start, end: t - 1 })
      start = -1
    }
  }
  if (start >= 0) runs.push({ start, end: s.ticks - 1 })
  return runs
}

function phaseAt(s: Series, runs: Run[], t: number): Phase {
  if (s.freeze[t]) {
    const rem = s.rem[t]!
    // 早期 >66% · 中期 25–66% · 后期 ≤25%（后期边界与 plan §4.2 的「剩余 ≤25% 转防守」对齐）。
    return rem > 0.66 ? 'early' : rem > 0.25 ? 'mid' : 'late'
  }
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i]!
    if (t >= r.start - PRE_POST && t < r.start) return 'pre'
    if (t > r.end && t <= r.end + PRE_POST) return 'post'
  }
  return 'calm'
}

// ------------------------------------------------------------------ aggregation

const PHASES: Phase[] = ['pre', 'early', 'mid', 'late', 'post', 'calm']
const LABEL_TYPES = [V2.PICKUP, V2.DEFEND, V2.SHOOT, V2.HUNT, V2.CARVE, V2.NAVIGATE] as const
const LABEL_NAMES: Record<number, string> = {
  [V2.PICKUP]: 'PICKUP',
  [V2.DEFEND]: 'DEFEND',
  [V2.SHOOT]: 'SHOOT',
  [V2.HUNT]: 'HUNT',
  [V2.CARVE]: 'CARVE',
  [V2.NAVIGATE]: 'NAVIGATE',
}

interface Agg {
  ticks: number
  aliveTicks: number
  labels: Record<string, number>
  /** SHOOT|HUNT 的并集（标签可共存，不能相加）。 */
  combat: number
  /** PICKUP 与 combat 同时存在。 */
  both: number
  /** 非 FREEZE 标签一个都没有。 */
  noLabel: number
  enemyN: number
  dEnemySum: number
  dEnemyN: number
  e4: number
  e6: number
  e8: number
  itemN: number
  item6: number
  threat: number
  moving: number
  firing: number
  hits: number
  kills: number
  damage: number
  hitsTaken: number
  pickups: number
  bricks: number
}

function emptyAgg(): Agg {
  const labels: Record<string, number> = {}
  for (const k of Object.values(LABEL_NAMES)) labels[k] = 0
  return {
    ticks: 0,
    aliveTicks: 0,
    labels,
    combat: 0,
    both: 0,
    noLabel: 0,
    enemyN: 0,
    dEnemySum: 0,
    dEnemyN: 0,
    e4: 0,
    e6: 0,
    e8: 0,
    itemN: 0,
    item6: 0,
    threat: 0,
    moving: 0,
    firing: 0,
    hits: 0,
    kills: 0,
    damage: 0,
    hitsTaken: 0,
    pickups: 0,
    bricks: 0,
  }
}

function addTick(a: Agg, s: Series, t: number): void {
  a.ticks += 1
  if (!s.alive[t]) return
  a.aliveTicks += 1
  const mask = s.labelMask[t]!
  for (const type of LABEL_TYPES) {
    if (mask & (1 << type)) a.labels[LABEL_NAMES[type]!]! += 1
  }
  const combat = !!(mask & ((1 << V2.SHOOT) | (1 << V2.HUNT)))
  const pick = !!(mask & (1 << V2.PICKUP))
  if (combat) a.combat += 1
  if (combat && pick) a.both += 1
  if (mask === 0) a.noLabel += 1
  a.enemyN += s.enemyN[t]!
  if (s.dEnemy[t]! >= 0) {
    a.dEnemySum += s.dEnemy[t]!
    a.dEnemyN += 1
  }
  if (s.dEnemy[t]! >= 0 && s.dEnemy[t]! <= 4) a.e4 += 1
  if (s.dEnemy[t]! >= 0 && s.dEnemy[t]! <= 6) a.e6 += 1
  if (s.dEnemy[t]! >= 0 && s.dEnemy[t]! <= 8) a.e8 += 1
  a.itemN += s.itemN[t]!
  if (s.dItem[t]! >= 0 && s.dItem[t]! <= 6) a.item6 += 1
  if (s.threatN[t]! > 0) a.threat += 1
  a.moving += s.moving[t]!
  a.firing += s.firing[t]!
  a.hits += s.hits[t]!
  a.kills += s.kills[t]!
  a.damage += s.damage[t]!
  a.hitsTaken += s.hitsTaken[t]!
  a.pickups += s.pickups[t]!
  a.bricks += s.bricks[t]!
}

const pct = (n: number, d: number): string => (d > 0 ? ((n * 100) / d).toFixed(1) : '0.0')
const per1k = (n: number, d: number): string => (d > 0 ? ((n * 1000) / d).toFixed(1) : '0.0')

function printPhaseTable(agg: Record<Phase, Agg>): void {
  console.log('\n## 1. 段位 × 标签率（% 存活拍）与产出（每千存活拍）')
  const head = [
    'phase',
    'ticks',
    'PICK',
    'DEF',
    'SHOOT',
    'HUNT',
    'CARVE',
    'NAV',
    'enemy',
    'dE',
    'item≤6',
    'threat',
    'move',
    'fire',
    'hit',
    'kill',
    'dmg',
    'taken',
    'pick',
    'brick',
  ]
  console.log(head.join(' | '))
  for (const ph of PHASES) {
    const a = agg[ph]
    const d = a.aliveTicks
    if (d === 0) continue
    console.log(
      [
        ph,
        a.ticks,
        pct(a.labels['PICKUP']!, d),
        pct(a.labels['DEFEND']!, d),
        pct(a.labels['SHOOT']!, d),
        pct(a.labels['HUNT']!, d),
        pct(a.labels['CARVE']!, d),
        pct(a.labels['NAVIGATE']!, d),
        (a.enemyN / d).toFixed(2),
        a.dEnemyN > 0 ? (a.dEnemySum / a.dEnemyN).toFixed(2) : '-',
        pct(a.item6, d),
        pct(a.threat, d),
        pct(a.moving, d),
        pct(a.firing, d),
        per1k(a.hits, d),
        per1k(a.kills, d),
        per1k(a.damage, d),
        per1k(a.hitsTaken, d),
        per1k(a.pickups, d),
        per1k(a.bricks, d),
      ].join(' | '),
    )
  }
}

interface DistBucket {
  name: string
  lo: number
  hi: number
}

const DIST_BUCKETS: DistBucket[] = [
  { name: '0-2', lo: 0, hi: 2 },
  { name: '3-4', lo: 3, hi: 4 },
  { name: '5-6', lo: 5, hi: 6 },
  { name: '7-10', lo: 7, hi: 10 },
  { name: '11+', lo: 11, hi: 99 },
]

const ITEM_BUCKETS: DistBucket[] = [
  { name: '0-2', lo: 0, hi: 2 },
  { name: '3-6', lo: 3, hi: 6 },
  { name: '7-10', lo: 7, hi: 10 },
  { name: '11+', lo: 11, hi: 99 },
]

function bucketOf(buckets: DistBucket[], d: number): string | null {
  for (const b of buckets) {
    if (d >= b.lo && d <= b.hi) return b.name
  }
  return null
}

function printPhaseDistTable(byPhaseDist: Record<Phase, Map<string, Agg>>): void {
  console.log('\n## 2. 段位 × 最近敌距（格）→ 标签率（%）与产出（每千拍）')
  console.log(
    'phase | dist | ticks | 交战(并) | SHOOT | HUNT | PICKUP | 兼有 | CARVE | hit | kill | taken',
  )
  for (const ph of ['early', 'mid', 'late'] as Phase[]) {
    const m = byPhaseDist[ph]
    for (const b of DIST_BUCKETS) {
      const a = m.get(b.name)
      if (!a || a.aliveTicks === 0) continue
      const d = a.aliveTicks
      console.log(
        [
          ph,
          b.name,
          a.ticks,
          pct(a.combat, d),
          pct(a.labels['SHOOT']!, d),
          pct(a.labels['HUNT']!, d),
          pct(a.labels['PICKUP']!, d),
          pct(a.both, d),
          pct(a.labels['CARVE']!, d),
          per1k(a.hits, d),
          per1k(a.kills, d),
          per1k(a.hitsTaken, d),
        ].join(' | '),
      )
    }
  }
}

/** 段位 × 敌距 × 道具距 → 人类在同一拍选了谁（标签并集）。 */
function printTwoWay(byPhase2D: Record<Phase, Map<string, Agg>>): void {
  console.log('\n## 3. 段位 × 敌距 × 道具距 → 交战/拾取/兼有（%）')
  console.log('phase | 敌距 | 道具距 | ticks | 交战 | PICKUP | 兼有 | 无标签')
  for (const ph of ['early', 'mid', 'late'] as Phase[]) {
    const m = byPhase2D[ph]
    for (const eb of DIST_BUCKETS) {
      for (const ib of ITEM_BUCKETS) {
        const a = m.get(`${eb.name}|${ib.name}`)
        if (!a || a.aliveTicks < 30) continue
        const d = a.aliveTicks
        console.log(
          [
            ph,
            eb.name,
            ib.name,
            a.ticks,
            pct(a.combat, d),
            pct(a.labels['PICKUP']!, d),
            pct(a.both, d),
            pct(a.noLabel, d),
          ].join(' | '),
        )
      }
      const none = m.get(`${eb.name}|none`)
      if (none && none.aliveTicks >= 30) {
        const d = none.aliveTicks
        console.log(
          [
            ph,
            eb.name,
            '无道具',
            none.ticks,
            pct(none.combat, d),
            '0.0',
            '0.0',
            pct(none.noLabel, d),
          ].join(' | '),
        )
      }
    }
  }
}

interface ConflictAgg {
  ticks: number
  approachEnemy: number
  approachItem: number
  both: number
  neither: number
  fire: number
  move: number
}

function emptyConflict(): ConflictAgg {
  return { ticks: 0, approachEnemy: 0, approachItem: 0, both: 0, neither: 0, fire: 0, move: 0 }
}

function printConflict(byPhase: Record<Phase, ConflictAgg>): void {
  console.log('\n## 3. 冲突拍（敌 ≤6 格 且 道具 ≤6 格）：未来 12 拍往哪走')
  console.log('phase | ticks | 只接近敌 | 只接近道具 | 两者 | 都不是 | 开火拍')
  for (const ph of PHASES) {
    const a = byPhase[ph]
    if (a.ticks === 0) continue
    console.log(
      [
        ph,
        a.ticks,
        pct(a.approachEnemy, a.ticks),
        pct(a.approachItem, a.ticks),
        pct(a.both, a.ticks),
        pct(a.neither, a.ticks),
        pct(a.fire, a.ticks),
      ].join(' | '),
    )
  }
}

interface OnsetAgg {
  runs: number
  withEnemy8: number
  withItem6: number
  withThreat: number
  firstKill: number[]
  firstHit: number[]
  firstPickup: number[]
  firstTaken: number[]
  dmg: number
  kills: number
  pickups: number
  hits: number
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = xs.slice().sort((a, b) => a - b)
  return s[(s.length / 2) | 0]!
}

function printOnset(o: OnsetAgg): void {
  console.log('\n## 4. 冻结起点（每段一次）')
  console.log(
    `runs=${o.runs} · 起点有敌≤8格 ${pct(o.withEnemy8, o.runs)}% · 有道具≤6格 ${pct(o.withItem6, o.runs)}% · 有基地威胁 ${pct(o.withThreat, o.runs)}%`,
  )
  const med = (xs: number[]): string => (xs.length === 0 ? '-' : `${median(xs)} (n=${xs.length})`)
  console.log(
    `首次击杀拍 p50 ${med(o.firstKill)} · 首次命中 ${med(o.firstHit)} · 首次拾取 ${med(o.firstPickup)} · 首次受击 ${med(o.firstTaken)}`,
  )
  console.log(
    `段均：击杀 ${(o.kills / Math.max(1, o.runs)).toFixed(2)} · 命中 ${(o.hits / Math.max(1, o.runs)).toFixed(2)} · 拾取 ${(o.pickups / Math.max(1, o.runs)).toFixed(2)} · damage ${(o.dmg / Math.max(1, o.runs)).toFixed(0)}`,
  )
}

// ------------------------------------------------------------------ main

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const t0 = Date.now()
  // 录像
  const text = readFileSync(args.replays, 'utf8')
  const raw = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const games: GameInput[] = []
  for (let g = 0; g < raw.length; g++) {
    if (args.limit > 0 && games.length >= args.limit) break
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    const snap = parsed.replay.initialSnapshot
    const stage = snap.stageIndex ?? parsed.replay.metadata?.stage ?? 0
    games.push({ game: g, stage, replay: parsed.replay as Replay, lines: raw[g]! })
  }
  // 标签
  const byGame = new Map<number, GameLabels>()
  for (const g of games) byGame.set(g.game, emptyGameLabels(args.ticks))
  ingestLabelsFile(join(args.labels, 'labels.ndjson'), byGame)

  const byPhase: Record<Phase, Agg> = {
    pre: emptyAgg(),
    early: emptyAgg(),
    mid: emptyAgg(),
    late: emptyAgg(),
    post: emptyAgg(),
    calm: emptyAgg(),
  }
  const byPhaseDist: Record<Phase, Map<string, Agg>> = {
    pre: new Map(),
    early: new Map(),
    mid: new Map(),
    late: new Map(),
    post: new Map(),
    calm: new Map(),
  }
  const byPhase2D: Record<Phase, Map<string, Agg>> = {
    pre: new Map(),
    early: new Map(),
    mid: new Map(),
    late: new Map(),
    post: new Map(),
    calm: new Map(),
  }
  const conflict: Record<Phase, ConflictAgg> = {
    pre: emptyConflict(),
    early: emptyConflict(),
    mid: emptyConflict(),
    late: emptyConflict(),
    post: emptyConflict(),
    calm: emptyConflict(),
  }
  const onset: OnsetAgg = {
    runs: 0,
    withEnemy8: 0,
    withItem6: 0,
    withThreat: 0,
    firstKill: [],
    firstHit: [],
    firstPickup: [],
    firstTaken: [],
    dmg: 0,
    kills: 0,
    pickups: 0,
    hits: 0,
  }
  let runsTotal = 0
  let freezeTicks = 0
  let stackRuns = 0
  let maxRem = 0
  const runLens: number[] = []
  const remHist = [0, 0, 0, 0, 0] // <0.25 / 0.25-0.5 / 0.5-0.66 / 0.66-1.0 / >1.0
  const perGame: Array<Record<string, number | string>> = []

  for (let gi = 0; gi < games.length; gi++) {
    const game = games[gi]!
    const gl = byGame.get(game.game)
    if (!gl) continue
    const s = captureGame(game, gl, args.ticks)
    const runs = freezeRuns(s)
    runsTotal += runs.length
    for (const r of runs) {
      runLens.push(r.end - r.start + 1)
      let stacked = false
      for (let t = r.start; t <= r.end; t++) {
        const rem = s.rem[t]!
        if (rem > 1.001) stacked = true
        maxRem = Math.max(maxRem, rem)
        remHist[rem < 0.25 ? 0 : rem < 0.5 ? 1 : rem < 0.66 ? 2 : rem <= 1.001 ? 3 : 4]! += 1
      }
      if (stacked) stackRuns += 1
    }
    // 逐拍聚合
    for (let t = 0; t < s.ticks; t++) {
      if (!s.alive[t]) continue
      if (s.freeze[t]) freezeTicks += 1
      const ph = phaseAt(s, runs, t)
      addTick(byPhase[ph], s, t)
      const d = s.dEnemy[t]!
      if (d >= 0) {
        let bucket: DistBucket | null = null
        for (const b of DIST_BUCKETS) {
          if (d >= b.lo && d <= b.hi) {
            bucket = b
            break
          }
        }
        if (bucket) {
          const m = byPhaseDist[ph]
          let a = m.get(bucket.name)
          if (!a) {
            a = emptyAgg()
            m.set(bucket.name, a)
          }
          addTick(a, s, t)
          // 2D：敌距 × 道具距（只在冻结段，pre/post/calm 不需要）
          if (ph === 'early' || ph === 'mid' || ph === 'late') {
            const ib = s.dItem[t]! >= 0 ? bucketOf(ITEM_BUCKETS, s.dItem[t]!) : 'none'
            if (ib) {
              const m2 = byPhase2D[ph]
              const key = `${bucket.name}|${ib}`
              let a2 = m2.get(key)
              if (!a2) {
                a2 = emptyAgg()
                m2.set(key, a2)
              }
              addTick(a2, s, t)
            }
          }
        }
      }
      // 冲突拍：敌≤6 且道具≤6
      if (d >= 0 && d <= 6 && s.dItem[t]! >= 0 && s.dItem[t]! <= 6) {
        const c = conflict[ph]
        c.ticks += 1
        if (s.firing[t]) c.fire += 1
        if (s.moving[t]) c.move += 1
        const t2 = t + AHEAD
        if (t2 < s.ticks && s.alive[t2] && s.playerCell[t2]! >= 0) {
          const de0 = s.dEnemy[t]!
          const di0 = s.dItem[t]!
          // 12 拍后重算到「当前最近敌/道具」的距离（目标可能移动/消失；消失按未接近计）
          const pc2 = s.playerCell[t2]!
          // 用 t2 拍的最近敌/道具距离不可比（目标可能换了）；改用 t 拍目标的格：
          // 这里用 dEnemy/dItem 的时序近似——t2 的 dEnemy 仍是「到最近敌」，可比性足够。
          const de1 = s.dEnemy[t2]!
          const di1 = s.dItem[t2]!
          const aE = de1 >= 0 && de1 < de0
          const aI = di1 >= 0 && di1 < di0
          if (aE && aI) c.both += 1
          else if (aE) c.approachEnemy += 1
          else if (aI) c.approachItem += 1
          else c.neither += 1
          Boolean(pc2)
        }
      }
    }
    // 起点事件
    for (const r of runs) {
      onset.runs += 1
      const t = r.start
      if (s.alive[t]) {
        if (s.dEnemy[t]! >= 0 && s.dEnemy[t]! <= 8) onset.withEnemy8 += 1
        if (s.dItem[t]! >= 0 && s.dItem[t]! <= 6) onset.withItem6 += 1
        if (s.threatN[t]! > 0) onset.withThreat += 1
      }
      let firstKill = -1
      let firstHit = -1
      let firstPickup = -1
      let firstTaken = -1
      for (let k = t; k <= r.end; k++) {
        if (firstKill < 0 && s.kills[k]) firstKill = k - t
        if (firstHit < 0 && s.hits[k]) firstHit = k - t
        if (firstPickup < 0 && s.pickups[k]) firstPickup = k - t
        if (firstTaken < 0 && (s.hitsTaken[k] || s.damage[k])) firstTaken = k - t
        onset.dmg += s.damage[k]!
        onset.kills += s.kills[k]!
        onset.hits += s.hits[k]!
        onset.pickups += s.pickups[k]!
      }
      if (firstKill >= 0) onset.firstKill.push(firstKill)
      if (firstHit >= 0) onset.firstHit.push(firstHit)
      if (firstPickup >= 0) onset.firstPickup.push(firstPickup)
      if (firstTaken >= 0) onset.firstTaken.push(firstTaken)
    }
    perGame.push({
      game: game.game,
      stage: game.stage,
      ticks: s.ticks,
      runs: runs.length,
      freezeTicks: s.freeze.reduce((a, b) => a + b, 0),
    })
    if (!args.quiet && (gi + 1) % 20 === 0) console.log(`… ${gi + 1}/${games.length}`)
  }

  mkdirSync(args.out, { recursive: true })
  printPhaseTable(byPhase)
  printPhaseDistTable(byPhaseDist)
  printTwoWay(byPhase2D)
  printConflict(conflict)
  printOnset(onset)

  console.log(
    `\n总计：${games.length} 局 · 冻结段 ${runsTotal} · 冻结拍 ${freezeTicks} · 叠加段 ${stackRuns} · maxRem ${maxRem.toFixed(2)} · 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  )
  const sortedLens = runLens.slice().sort((a, b) => a - b)
  const q = (p: number): number =>
    sortedLens.length === 0
      ? 0
      : sortedLens[Math.min(sortedLens.length - 1, Math.floor(sortedLens.length * p))]!
  console.log(
    `段长 p10/p50/p90 ${q(0.1)}/${q(0.5)}/${q(0.9)} 拍 · rem 分布 <0.25:${remHist[0]} 0.25-0.5:${remHist[1]} 0.5-0.66:${remHist[2]} 0.66-1:${remHist[3]} >1:${remHist[4]}`,
  )

  // JSON（下游/报告用）
  const dump = {
    meta: {
      replays: args.replays,
      labels: args.labels,
      games: games.length,
      runs: runsTotal,
      freezeTicks,
      stackRuns,
      maxRem,
      freezeFullTicks: FREEZE_FULL,
      prePost: PRE_POST,
      ahead: AHEAD,
      runLens: { p10: q(0.1), p50: q(0.5), p90: q(0.9) },
      remHist,
    },
    phases: byPhase,
    phaseDist: Object.fromEntries(
      Object.entries(byPhaseDist).map(([k, m]) => [k, Object.fromEntries(m)]),
    ),
    phase2D: Object.fromEntries(
      Object.entries(byPhase2D).map(([k, m]) => [k, Object.fromEntries(m)]),
    ),
    conflict,
    onset,
    perGame,
  }
  writeFileSync(join(args.out, 'census.json'), JSON.stringify(dump, null, 2))
  console.log(`写出 ${join(args.out, 'census.json')}`)
}

main()

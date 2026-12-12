/**
 * shoot-stance.ts — 人类录像的 SHOOT 站位分析（2026-12-12）。
 *
 * 目的：找出人类「站定对枪」的站位规律（距离 / 同排同列 / 相对基地 / 目标类型），
 * 供 `src/ai/rule/auto-goal.ts` 决定何时给 SHOOT（站定）而不是 HUNT（追击）。
 *
 * 口径（与 `export-goal-labels-v2.ts` 同源）：
 *   · SHOOT 标签 = 玩家像素停留 ≥60 拍、期间开火、至少一发非拆墙；
 *   · 每段 SHOOT 取起始拍的玩家/敌人/基地状态；目标 = 标签 `targetCol/Row` 最近的活敌；
 *   · 对齐 = 2×2 车身重叠：行差 ≤1（横射）或列差 ≤1（纵射）；
 *   · 对照拍 = HUNT 标签且非 SHOOT 的每拍，取离玩家最近的活敌。
 *
 * 用法：
 *   bun tools/sim/human-replay/shoot-stance.ts --limit 5 --trace
 *   bun tools/sim/human-replay/shoot-stance.ts --out tmp/shoot-stance
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS, CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { ringBricksLeft } from '../../../src/ai/rule/seal'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import type { Replay } from '../../../src/replay/types'
import { setupWorld } from './goal-human-floor'

const GRID = 26
const MAX_ENEMIES = 8

interface Args {
  replays: string
  labels: string
  only: number | null
  limit: number
  out: string
  quiet: boolean
  trace: boolean
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : dflt
}

function parseArgs(argv: string[]): Args {
  return {
    replays: argv.includes('--replays')
      ? argv[argv.indexOf('--replays') + 1]!
      : 'nn-demo/human-classic35-hard-x185.ndjson',
    labels: argv.includes('--labels')
      ? argv[argv.indexOf('--labels') + 1]!
      : 'tmp/goal-labels-v2-x185/labels.ndjson',
    only: argv.includes('--game') ? Math.floor(argNum(argv, '--game', -1)) : null,
    limit: Math.floor(argNum(argv, '--limit', 0)),
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/shoot-stance',
    quiet: argv.includes('--quiet'),
    trace: argv.includes('--trace'),
  }
}

interface Labels {
  shootCell: Int32Array
  shootHit: Uint8Array
  huntCell: Int32Array
  /** FREEZE 阶段（`freezeTimer > 0` 的清场期）——分析站位时要跳过这些拍。 */
  freeze: Uint8Array
}

function newLabels(ticks: number): Labels {
  return {
    shootCell: new Int32Array(ticks).fill(-1),
    shootHit: new Uint8Array(ticks),
    huntCell: new Int32Array(ticks).fill(-1),
    freeze: new Uint8Array(ticks),
  }
}

interface Segment {
  game: number
  stage: number
  start: number
  end: number
  len: number
  px: number
  py: number
  /** 目标敌人。 */
  ex: number
  ey: number
  kind: string
  hp: number
  level: string
  d: number
  rowGap: number
  colGap: number
  aligned: boolean
  sameRow: boolean
  sameCol: boolean
  dBase: number
  eDBase: number
  playerHp: number
  /** 段中点 / 末拍的对齐（目标格取该拍的 SHOOT 标签）。 */
  alignedMid: boolean
  alignedEnd: boolean
  targetRank: number
  enemyCount: number
  baseThreat: boolean
  ring: number
  hit: boolean
  died: boolean
  /** 结束时目标距离减起始距离（<0 = 靠近）。 */
  approach: number
  facing: boolean
  /** 段起始拍；本局第一个 SHOOT 段（开局站位）。 */
  tick: number
  opening: boolean
  /** 上一拍是 HUNT 标签（HUNT→SHOOT 切换）。 */
  fromHunt: boolean
  /** 段内出现过 FREEZE 阶段。 */
  frozen: boolean
  /** 起始拍离最近活敌的距离。 */
  nearD: number
  /** 起始拍与多少个敌人同行/同列（谁可能进火线）。 */
  alignN: number
  /** 起始拍站位是否不在任何敌车炮口射线上（几何口径，不查砖）。 */
  laneSafe: boolean
  /** 起始拍离出生点（玩家开局格）的曼哈顿距离。 */
  dSpawn: number
}

interface GameRun {
  game: number
  stage: number
  totalTicks: number
  segments: Segment[]
  huntTicks: {
    d: number
    aligned: boolean
    sameRow: boolean
    sameCol: boolean
    dBase: number
    eDBase: number
    hp: number
    kind: string
    enemyHp: number
  }[]
}

function cell26Of(x: number, y: number, w: number, h: number): number {
  const col = Math.floor((x + w / 2) / CELL)
  const row = Math.floor((y + h / 2) / CELL)
  return row * GRID + col
}

function manhattan(a: number, b: number): number {
  return Math.abs((a % GRID) - (b % GRID)) + Math.abs(((a / GRID) | 0) - ((b / GRID) | 0))
}

function base26(): number {
  return BASE_POS.row * GRID + BASE_POS.col
}

function runGame(game: number, replay: Replay, lab: Labels | null): GameRun {
  const cap = replay.totalTicks + 12
  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const playerCell = new Int32Array(cap).fill(-1)
  const hp = new Int16Array(cap)
  const dirs = new Uint8Array(cap)
  const enemyCount = new Uint8Array(cap)
  const enemyCell = new Int32Array(cap * MAX_ENEMIES).fill(-1)
  const enemyId = new Int32Array(cap * MAX_ENEMIES).fill(-1)
  const enemyKind = Array.from({ length: cap * MAX_ENEMIES }, () => '')
  const enemyHp = new Int16Array(cap * MAX_ENEMIES)
  const baseThreat = new Uint8Array(cap)
  const ring = new Uint8Array(cap)
  const enemyDir = new Uint8Array(cap * MAX_ENEMIES)
  let spawnCell = -1
  let t = 0
  while (t < cap && !input.isFinished && world.state === 'playing') {
    const p = world.player
    if (p && p.alive) {
      playerCell[t] = cell26Of(p.x, p.y, p.w, p.h)
      hp[t] = p.hp
      if (spawnCell < 0) spawnCell = playerCell[t]!
    }
    const d = p?.dir
    dirs[t] = d === 'up' ? 1 : d === 'down' ? 2 : d === 'left' ? 3 : d === 'right' ? 4 : 0
    ring[t] = ringBricksLeft(world)
    let n = 0
    let threat = false
    for (const e of world.allTanks) {
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      const c = cell26Of(e.x, e.y, e.w, e.h)
      if (n < MAX_ENEMIES) {
        const k = t * MAX_ENEMIES + n
        enemyCell[k] = c
        enemyId[k] = e.id
        enemyKind[k] = e.kind
        enemyHp[k] = e.hp
        enemyDir[k] = e.dir === 'up' ? 1 : e.dir === 'down' ? 2 : e.dir === 'left' ? 3 : 4
      }
      const dc = Math.abs((c % GRID) - BASE_POS.col) + Math.abs(((c / GRID) | 0) - BASE_POS.row)
      if (dc <= 12) threat = true
      n += 1
    }
    enemyCount[t] = Math.min(n, MAX_ENEMIES)
    baseThreat[t] = threat ? 1 : 0
    t += 1
    sim.tick()
    input.advance()
  }

  const segments: Segment[] = []
  let sawShoot = false
  if (lab) {
    for (let s = 0; s < t; s++) {
      if (lab.shootCell[s]! < 0) continue
      let e = s
      while (e + 1 < t && lab.shootCell[e + 1]! >= 0) e += 1
      const pc = playerCell[s]!
      if (pc < 0) {
        s = e
        continue
      }
      const tc = lab.shootCell[s]!
      const n0 = enemyCount[s]!
      // 目标 = 离标签目标格最近的活敌（容差 2 格；没有则取离玩家最近的）。
      let best = -1
      let bestD = 3
      for (let k = 0; k < n0; k++) {
        const d = manhattan(tc, enemyCell[s * MAX_ENEMIES + k]!)
        if (d < bestD) {
          bestD = d
          best = k
        }
      }
      if (best < 0) {
        bestD = 99
        for (let k = 0; k < n0; k++) {
          const d = manhattan(pc, enemyCell[s * MAX_ENEMIES + k]!)
          if (d < bestD) {
            bestD = d
            best = k
          }
        }
      }
      if (best < 0) {
        s = e
        continue
      }
      const ex = enemyCell[s * MAX_ENEMIES + best]! % GRID
      const ey = (enemyCell[s * MAX_ENEMIES + best]! / GRID) | 0
      const px = pc % GRID
      const py = (pc / GRID) | 0
      const rowGap = Math.abs(py - ey)
      const colGap = Math.abs(px - ex)
      const d = rowGap + colGap
      const id = enemyId[s * MAX_ENEMIES + best]!
      // 结束拍还在不在 / 距离变化。
      let died = true
      let dEnd = -1
      for (let k = 0; k < enemyCount[e]!; k++) {
        if (enemyId[e * MAX_ENEMIES + k] === id) {
          died = false
          dEnd = manhattan(pc, enemyCell[e * MAX_ENEMIES + k]!)
          break
        }
      }
      // 目标在敌车里的距离排名（1 = 离玩家最近）。
      const ds: number[] = []
      for (let k = 0; k < n0; k++) ds.push(manhattan(pc, enemyCell[s * MAX_ENEMIES + k]!))
      ds.sort((a, b) => a - b)
      const rank = ds.indexOf(d) + 1
      const dir = dirs[s]
      const facing =
        (dir === 1 && ex === px && ey < py) ||
        (dir === 2 && ex === px && ey > py) ||
        (dir === 3 && ey === py && ex < px) ||
        (dir === 4 && ey === py && ex > px)
      let hit = false
      for (let i = s; i <= e; i++) if (lab.shootHit[i]) hit = true
      const alignAt = (tick: number): boolean => {
        const tc2 = lab.shootCell[tick]!
        if (tc2 < 0) return false
        const n2 = enemyCount[tick]!
        let b2 = -1
        let bd2 = 3
        for (let k = 0; k < n2; k++) {
          const dd = manhattan(tc2, enemyCell[tick * MAX_ENEMIES + k]!)
          if (dd < bd2) {
            bd2 = dd
            b2 = k
          }
        }
        if (b2 < 0) return false
        const pc2 = playerCell[tick]!
        if (pc2 < 0) return false
        const p2x = pc2 % GRID
        const p2y = (pc2 / GRID) | 0
        const e2x = enemyCell[tick * MAX_ENEMIES + b2]! % GRID
        const e2y = (enemyCell[tick * MAX_ENEMIES + b2]! / GRID) | 0
        return Math.abs(p2y - e2y) <= 1 || Math.abs(p2x - e2x) <= 1
      }
      const mid = (s + e) >> 1
      // 站位特征（开局 / HUNT→SHOOT 两组的共同读数）。
      let nearD = 99
      let alignN = 0
      let laneSafe = true
      for (let k = 0; k < n0; k++) {
        const ec = enemyCell[s * MAX_ENEMIES + k]!
        const dk = manhattan(pc, ec)
        if (dk < nearD) nearD = dk
        const exk = ec % GRID
        const eyk = (ec / GRID) | 0
        if (Math.abs(py - eyk) <= 1 || Math.abs(px - exk) <= 1) alignN += 1
        const dk2 = enemyDir[s * MAX_ENEMIES + k]
        // 几何炮口射线（不查砖）：直列且敌人在我同侧，或同行且同侧 ⇒ 我在这辆车的火线上。
        if (dk2 === 1 && exk === px && eyk < py) laneSafe = false
        else if (dk2 === 2 && exk === px && eyk > py) laneSafe = false
        else if (dk2 === 3 && eyk === py && exk < px) laneSafe = false
        else if (dk2 === 4 && eyk === py && exk > px) laneSafe = false
      }
      let frozenSeg = false
      for (let i = s; i <= e; i++) if (lab.freeze[i]) frozenSeg = true
      const fromHunt = s > 0 && lab.huntCell[s - 1]! >= 0 && lab.shootCell[s - 1]! < 0
      const opening = !sawShoot
      sawShoot = true
      segments.push({
        game,
        stage: replay.metadata?.stage ?? -1,
        start: s,
        end: e,
        len: e - s + 1,
        px,
        py,
        ex,
        ey,
        kind: enemyKind[s * MAX_ENEMIES + best]!,
        hp: enemyHp[s * MAX_ENEMIES + best]!,
        level: '',
        d,
        rowGap,
        colGap,
        aligned: rowGap <= 1 || colGap <= 1,
        sameRow: rowGap <= 1,
        sameCol: colGap <= 1,
        dBase: manhattan(pc, base26()),
        eDBase: manhattan(ey * GRID + ex, base26()),
        playerHp: hp[s]!,
        alignedMid: alignAt(mid),
        alignedEnd: alignAt(e),
        targetRank: rank,
        enemyCount: n0,
        baseThreat: baseThreat[s] === 1,
        ring: ring[s]!,
        hit,
        died,
        approach: dEnd >= 0 ? dEnd - d : 0,
        facing,
        tick: s,
        opening,
        fromHunt,
        frozen: frozenSeg,
        nearD,
        alignN,
        laneSafe,
        dSpawn: spawnCell >= 0 ? manhattan(pc, spawnCell) : -1,
      })
      s = e
    }
  }
  // HUNT 对照拍（排除 SHOOT）：取离玩家最近的活敌。
  const huntTicks: GameRun['huntTicks'] = []
  if (lab) {
    for (let i = 0; i < t; i++) {
      if (lab.huntCell[i]! < 0 || lab.shootCell[i]! >= 0) continue
      const pc = playerCell[i]!
      if (pc < 0) continue
      let best = -1
      let bestD = 99
      for (let k = 0; k < enemyCount[i]!; k++) {
        const d = manhattan(pc, enemyCell[i * MAX_ENEMIES + k]!)
        if (d < bestD) {
          bestD = d
          best = k
        }
      }
      if (best < 0) continue
      const ec = enemyCell[i * MAX_ENEMIES + best]!
      const px = pc % GRID
      const py = (pc / GRID) | 0
      const ex = ec % GRID
      const ey = (ec / GRID) | 0
      const rowGap = Math.abs(py - ey)
      const colGap = Math.abs(px - ex)
      huntTicks.push({
        d: rowGap + colGap,
        aligned: rowGap <= 1 || colGap <= 1,
        sameRow: rowGap <= 1,
        sameCol: colGap <= 1,
        dBase: manhattan(pc, base26()),
        eDBase: manhattan(ec, base26()),
        hp: hp[i]!,
        kind: enemyKind[i * MAX_ENEMIES + best]!,
        enemyHp: enemyHp[i * MAX_ENEMIES + best]!,
      })
    }
  }
  return { game, stage: replay.metadata?.stage ?? -1, totalTicks: t, segments, huntTicks }
}

// ------------------------------------------------------------------ main

const args = parseArgs(process.argv.slice(2))
const replayLines = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const replays: (Replay | null)[] = replayLines.map((line) => {
  const p = parseReplayFile(line)
  return 'error' in p ? null : p.replay
})
let games = replays.map((_, i) => i)
if (args.only !== null) games = games.filter((g) => g === args.only)
if (args.limit > 0) games = games.slice(0, args.limit)
const wanted = new Set(games)

const labelsByGame = new Map<number, Labels>()
{
  const text = readFileSync(args.labels, 'utf8')
  let pos = 0
  while (pos < text.length) {
    let nl = text.indexOf('\n', pos)
    if (nl < 0) nl = text.length
    const line = text.slice(pos, nl)
    pos = nl + 1
    if (!line) continue
    const o = JSON.parse(line) as {
      game: number
      tick: number
      labels: {
        type: number
        targetCol: number
        targetRow: number
        meta?: { hitEnemy?: boolean }
      }[]
    }
    if (!wanted.has(o.game)) continue
    let lab = labelsByGame.get(o.game)
    if (!lab) {
      const cap = Math.max((replays[o.game]?.totalTicks ?? 0) + 12, o.tick + 1)
      lab = newLabels(cap)
      labelsByGame.set(o.game, lab)
    }
    if (o.tick >= lab.shootCell.length) {
      const growTo = o.tick + 1
      const shootCell = new Int32Array(growTo).fill(-1)
      shootCell.set(lab.shootCell)
      const shootHit = new Uint8Array(growTo)
      shootHit.set(lab.shootHit)
      const huntCell = new Int32Array(growTo).fill(-1)
      huntCell.set(lab.huntCell)
      const freeze = new Uint8Array(growTo)
      freeze.set(lab.freeze)
      lab = { shootCell, shootHit, huntCell, freeze }
      labelsByGame.set(o.game, lab)
    }
    for (const l of o.labels) {
      if (l.type === 6) {
        lab.shootCell[o.tick] = l.targetRow * GRID + l.targetCol
        lab.shootHit[o.tick] = l.meta?.hitEnemy ? 1 : 0
      } else if (l.type === 7) {
        lab.huntCell[o.tick] = l.targetRow * GRID + l.targetCol
      } else if (l.type === 4) {
        lab.freeze[o.tick] = 1
      }
    }
  }
}

const runs: GameRun[] = []
for (const g of games) {
  const replay = replays[g]
  if (!replay) continue
  const run = runGame(g, replay, labelsByGame.get(g) ?? null)
  runs.push(run)
  if (!args.quiet) console.log(`game ${g}: ${run.segments.length} shoot segments`)
}

const segments = runs.flatMap((r) => r.segments)
const huntTicks = runs.flatMap((r) => r.huntTicks)

function pct(n: number, d: number): string {
  return `${((100 * n) / Math.max(1, d)).toFixed(1)}%`
}

function pctl(xs: number[], p: number): number {
  if (xs.length === 0) return 0
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))]!
}

function bucket(d: number): number {
  if (d <= 2) return 0
  if (d <= 4) return 1
  if (d <= 6) return 2
  if (d <= 8) return 3
  if (d <= 10) return 4
  return 5
}

const BUCKETS = ['0-2', '3-4', '5-6', '7-8', '9-10', '11+']
const segD = segments.map((s) => s.d)
const hurtD = huntTicks.map((h) => h.d)

console.log(
  '# SHOOT：%d 段（%d/%d 局有）/ 时长 p50 %d 拍 · 距离 p25 %d / p50 %d / p75 %d',
  segments.length,
  new Set(segments.map((s) => s.game)).size,
  runs.length,
  pctl(
    segments.map((s) => s.len),
    50,
  ),
  pctl(segD, 25),
  pctl(segD, 50),
  pctl(segD, 75),
)
console.log(
  '# 对齐：起点 %s · 中点 %s · 末拍 %s · 同排 %s · 同列 %s · 完全同排/列 %s · 面向目标 %s',
  pct(segments.filter((s) => s.aligned).length, segments.length),
  pct(segments.filter((s) => s.alignedMid).length, segments.length),
  pct(segments.filter((s) => s.alignedEnd).length, segments.length),
  pct(segments.filter((s) => s.sameRow).length, segments.length),
  pct(segments.filter((s) => s.sameCol).length, segments.length),
  pct(segments.filter((s) => s.rowGap === 0 || s.colGap === 0).length, segments.length),
  pct(segments.filter((s) => s.facing).length, segments.length),
)
console.log(
  '# 相对基地：玩家 dBase p50 %d / ≤12 %s · 玩家更靠家 %s · 目标 dBase p50 %d · 环砖 p50 %d · 基地威胁 %s',
  pctl(
    segments.map((s) => s.dBase),
    50,
  ),
  pct(segments.filter((s) => s.dBase <= 12).length, segments.length),
  pct(segments.filter((s) => s.dBase <= s.eDBase).length, segments.length),
  pctl(
    segments.map((s) => s.eDBase),
    50,
  ),
  pctl(
    segments.map((s) => s.ring),
    50,
  ),
  pct(segments.filter((s) => s.baseThreat).length, segments.length),
)
console.log(
  '# 目标：最近敌 %s · 命中 %s · 段内死亡 %s · 靠近 %s · 玩家 HP p50 %d · 敌 HP p50 %d · 敌人种类 %s',
  pct(segments.filter((s) => s.targetRank === 1).length, segments.length),
  pct(segments.filter((s) => s.hit).length, segments.length),
  pct(segments.filter((s) => s.died).length, segments.length),
  pct(
    segments.filter((s) => s.approach < 0).length,
    segments.filter((s) => s.approach !== 0).length,
  ),
  pctl(
    segments.map((s) => s.playerHp),
    50,
  ),
  pctl(
    segments.map((s) => s.hp),
    50,
  ),
  JSON.stringify(
    segments.reduce<Record<string, number>>((m, s) => {
      m[s.kind] = (m[s.kind] ?? 0) + 1
      return m
    }, {}),
  ),
)
console.log('# 距离分桶（SHOOT 段 / HUNT 拍）：')
for (let b = 0; b < BUCKETS.length; b++) {
  console.log(
    `  ${BUCKETS[b].padEnd(5)} SHOOT ${segments.filter((s) => bucket(s.d) === b).length} · HUNT ${huntTicks.filter((h) => bucket(h.d) === b).length}`,
  )
}
console.log(
  '# HUNT 对照拍（n=%d）：距离 p25 %d / p50 %d / p75 %d · 对齐 %s · 同排 %s · 同列 %s · dBase p50 %d · 更靠家 %s · HP p50 %d · 敌 HP p50 %d · 种类 %s',
  huntTicks.length,
  pctl(hurtD, 25),
  pctl(hurtD, 50),
  pctl(hurtD, 75),
  pct(huntTicks.filter((h) => h.aligned).length, huntTicks.length),
  pct(huntTicks.filter((h) => h.sameRow).length, huntTicks.length),
  pct(huntTicks.filter((h) => h.sameCol).length, huntTicks.length),
  pctl(
    huntTicks.map((h) => h.dBase),
    50,
  ),
  pct(huntTicks.filter((h) => h.dBase <= h.eDBase).length, huntTicks.length),
  pctl(
    huntTicks.map((h) => h.hp),
    50,
  ),
  pctl(
    huntTicks.map((h) => h.enemyHp),
    50,
  ),
  JSON.stringify(
    huntTicks.reduce<Record<string, number>>((m, h) => {
      m[h.kind] = (m[h.kind] ?? 0) + 1
      return m
    }, {}),
  ),
)

const cellCount = new Map<string, number>()
for (const s of segments) {
  const k = `${s.px},${s.py}`
  cellCount.set(k, (cellCount.get(k) ?? 0) + 1)
}
const topCells = [...cellCount.entries()]
  .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .slice(0, 10)
console.log('# 常见站位（col,row）：%s', topCells.map(([k, n]) => `${k}×${n}`).join(' · '))

/** 一组段的共同特征（开局 / HUNT→SHOOT 切换）。 */
function reportGroup(name: string, group: Segment[]): void {
  const top = (() => {
    const m = new Map<string, number>()
    for (const s of group) {
      const k = `${s.px},${s.py}`
      m.set(k, (m.get(k) ?? 0) + 1)
    }
    return [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([k, n]) => `${k}×${n}`)
      .join(' · ')
  })()
  console.log(`\n# ${name}（n=%d，%d 局）`, group.length, new Set(group.map((s) => s.game)).size)
  if (group.length === 0) return
  console.log(
    '  起始拍 p25 %d / p50 %d / p75 %d · 段长 p50 %d',
    pctl(
      group.map((s) => s.tick),
      25,
    ),
    pctl(
      group.map((s) => s.tick),
      50,
    ),
    pctl(
      group.map((s) => s.tick),
      75,
    ),
    pctl(
      group.map((s) => s.len),
      50,
    ),
  )
  console.log(
    '  离最近敌：p25 %d / p50 %d / p75 %d · 目标=最近敌 %s · 同行/列敌数 p50 %d / ≥1 %s / ≥2 %s',
    pctl(
      group.map((s) => s.nearD),
      25,
    ),
    pctl(
      group.map((s) => s.nearD),
      50,
    ),
    pctl(
      group.map((s) => s.nearD),
      75,
    ),
    pct(group.filter((s) => s.targetRank === 1).length, group.length),
    pctl(
      group.map((s) => s.alignN),
      50,
    ),
    pct(group.filter((s) => s.alignN >= 1).length, group.length),
    pct(group.filter((s) => s.alignN >= 2).length, group.length),
  )
  console.log(
    '  dBase p50 %d / ≤12 %s · 离出生点 p50 %d / ≥5 格 %s · 不在敌车炮口射线 %s · 起点对齐 %s',
    pctl(
      group.map((s) => s.dBase),
      50,
    ),
    pct(group.filter((s) => s.dBase <= 12).length, group.length),
    pctl(
      group.map((s) => s.dSpawn),
      50,
    ),
    pct(group.filter((s) => s.dSpawn >= 5).length, group.length),
    pct(group.filter((s) => s.laneSafe).length, group.length),
    pct(group.filter((s) => s.aligned).length, group.length),
  )
  console.log('  常见站位（col,row）：%s', top)
}

reportGroup(
  '开局第一个 SHOOT 段（站位）',
  segments.filter((s) => s.opening && !s.frozen),
)
reportGroup(
  'HUNT→SHOOT 切换段（跳过 freeze）',
  segments.filter((s) => s.fromHunt && !s.frozen),
)

mkdirSync(args.out, { recursive: true })
writeFileSync(
  join(args.out, 'segments.ndjson'),
  segments.map((s) => JSON.stringify(s)).join('\n') + (segments.length ? '\n' : ''),
)
writeFileSync(
  join(args.out, 'hunt.ndjson'),
  huntTicks.map((h) => JSON.stringify(h)).join('\n') + (huntTicks.length ? '\n' : ''),
)
if (args.trace) {
  for (const s of segments.slice(0, 40)) {
    console.log(
      `  g${s.game} ${s.start}-${s.end} d=${s.d} (${s.px},${s.py})→(${s.ex},${s.ey}) ${s.kind} hp${s.hp} align=${s.aligned} dBase=${s.dBase}`,
    )
  }
}

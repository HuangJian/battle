/**
 * fire-gap-segments.ts — 「执行器 vs 人类」逐拍对齐 + 发散片段排名（Stage 1 打磨入口）。
 *
 * 与 `pickup-gap.ts` 的区别：那里只给**整局汇总**（完成/耗时/命中/受击），看不到
 * 「哪几拍开始不一样」。这里把同一快照上的两条臂**逐拍同步推进**，每拍记一行：
 * 走位、朝向、是否请求开火、实际开火、瞄准/命中、受击、最近敌人、可打机会等级。
 * 然后按滑动窗口给「人类打了 / 执行器没打」「执行器挨打 / 人类没挨」打分，输出
 * 最悬殊的片段**逐拍表**，供人工找人类操作的规律（用户 2026-12-11 口径）。
 *
 * 口径说明：
 *   · 两臂各自持有 World（RNG/事件互不干扰），但从同一快照、同一拍开始；
 *   · `opp` = 这一拍**开火前**的「前方射线可打」等级：
 *       0 = 前方射线上没有敌；1 = ≤5 格且横向 ≤0.75 格（执行器 `opportunisticFire` 口径）；
 *       2 = ≤8 格且横向 ≤1.5 格（放宽口径，用于量「人类打了而执行器判不到」的机会）；
 *   · `shot` = 本拍玩家子弹真的出膛（`bullet_fired`）；`hit` = 玩家弹命中敌人
 *     （`enemy_hit` 且 bulletId 属于玩家）；`taken` = `player_hit` + `player_damage`。
 *
 * 用法：
 *   bun tools/sim/human-replay/fire-gap-segments.ts --catalog tmp/scenarios-x121d --workers 8 \
 *     --out tmp/fire-gap --top 12
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import { GoalController } from '../../../src/nn/goal-controller'
import { enemySeesPlayer } from '../../../src/nn/goal/threat'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/nn/goal/tuning'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import type { Replay } from '../../../src/replay/types'
import type { Tank } from '../../../src/types'
import {
  classifyShot,
  rayHitsEnemy,
  readScenario,
  worldFromScenario,
  type ScenarioFile,
} from './scenario-common'

const DIRS = ['up', 'down', 'left', 'right'] as const
type Dir = (typeof DIRS)[number]
const DIR_CH = ['U', 'D', 'L', 'R']

/** 逐拍行字段下标（`TickRow.h/e` 共用；改这里必须同步 `armCells` 与统计口径）。 */
const I_CELL = 0
const I_DIR = 1
const I_MOVE = 2
const I_OPP = 3
const I_CD = 4
const I_LANE = 5
const I_INC = 6
const I_NDX = 7
const I_NDY = 8
const I_NDIR = 9
const I_FIRED = 11
const I_SDIR = 12
const I_HIT = 13
const I_TAKEN = 14
const I_MOVED = 15
const I_AIMED = 16
const I_CARVE = 17

function dirIdx(d: Dir | null | undefined): number {
  return d ? DIRS.indexOf(d) : -1
}

interface Args {
  catalog: string
  out: string
  workers: number
  limit: number
  maxTicks: number
  window: number
  top: number
  replays: string
  replanEvery: number
  dodge: boolean
  fireStep: boolean
  holdFire: boolean
  turnFire: boolean
  laneWait: boolean
  trace: boolean
  worker: boolean
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const value = (flag: string): string | null =>
    argv.includes(flag) ? (argv[argv.indexOf(flag) + 1] ?? null) : null
  return {
    catalog: value('--catalog') ?? 'tmp/scenarios-x121d',
    out: value('--out') ?? 'tmp/fire-gap',
    workers: Math.max(1, Math.floor(num(argv, '--workers', 8))),
    limit: Math.floor(num(argv, '--limit', 0)),
    maxTicks: Math.floor(num(argv, '--max-ticks', 600)),
    window: Math.max(10, Math.floor(num(argv, '--window', 40))),
    top: Math.max(1, Math.floor(num(argv, '--top', 12))),
    replays: value('--replays') ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    replanEvery: Math.max(1, Math.floor(num(argv, '--replan', 30))),
    dodge: argv.includes('--dodge'),
    fireStep: !argv.includes('--no-fire-step'),
    holdFire: !argv.includes('--no-hold-fire'),
    turnFire: !argv.includes('--no-turn-fire'),
    laneWait: argv.includes('--lane-wait'),
    trace: argv.includes('--trace'),
    worker: argv.includes('--worker'),
  }
}

// ------------------------------------------------------------------ 几何

/** 炮口点（与 `goal/aim.muzzleOf` 同口径；这里只用于射线判定）。 */
function muzzleOf(t: Tank): { x: number; y: number } {
  const cx = t.x + t.w / 2
  const cy = t.y + t.h / 2
  switch (t.dir) {
    case 'up':
      return { x: cx, y: cy - t.h / 2 - 2 }
    case 'down':
      return { x: cx, y: cy + t.h / 2 + 2 }
    case 'left':
      return { x: cx - t.w / 2 - 2, y: cy }
    default:
      return { x: cx + t.w / 2 + 2, y: cy }
  }
}

/** 前方射线可打等级：0 无、1 严格（执行器口径）、2 放宽。 */
function shootOpportunity(world: World, p: Tank): 0 | 1 | 2 {
  const dir = p.dir
  const vertical = dir === 'up' || dir === 'down'
  const pcx = p.x + p.w / 2
  const pcy = p.y + p.h / 2
  let best = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const dx = ecx - pcx
    const dy = ecy - pcy
    const fwd = vertical ? (dir === 'down' ? dy : -dy) : dir === 'right' ? dx : -dx
    if (fwd <= 0) continue
    const off = Math.abs(vertical ? dx : dy)
    const fwdCells = fwd / CELL
    const offCells = off / CELL
    if (fwdCells > 8 || offCells > 1.5) continue
    const strict = fwdCells <= 5 && offCells <= 0.75
    const mz = muzzleOf(p)
    if (!rayHitsEnemy(world, mz.x, mz.y, dir)) {
      // 人类常在敌人「即将进入射线」时提前开火；这里只量射线当拍可打，不做预判。
      continue
    }
    if (strict) best = 1
    else if (best === 0) best = 2
  }
  return best as 0 | 1 | 2
}

/** 最近敌人（格坐标相对量，0.1 精度）。 */
function nearestEnemy(world: World, p: Tank): number[] | null {
  const pcx = p.x + p.w / 2
  const pcy = p.y + p.h / 2
  let best: Tank | null = null
  let bestD = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const dx = e.x + e.w / 2 - pcx
    const dy = e.y + e.h / 2 - pcy
    const d = dx * dx + dy * dy
    if (d < bestD) {
      bestD = d
      best = e
    }
  }
  if (!best) return null
  const dx = (best.x + best.w / 2 - pcx) / CELL
  const dy = (best.y + best.h / 2 - pcy) / CELL
  return [
    Math.round(dx * 10) / 10,
    Math.round(dy * 10) / 10,
    dirIdx(best.dir),
    Math.round(Math.hypot(dx, dy) * 10) / 10,
  ]
}

/** 敌弹是否正朝玩家来（本臂的威胁信号，逐拍）。 */
function incomingThreat(world: World, p: Tank): boolean {
  const pcx = p.x + p.w / 2
  const pcy = p.y + p.h / 2
  for (const b of world.bullets) {
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    const bcx = b.x + b.w / 2
    const bcy = b.y + b.h / 2
    const dx = pcx - bcx
    const dy = pcy - bcy
    const maxPx = 12 * CELL
    if (b.dir === 'left' && dx < 0 && -dx <= maxPx && Math.abs(dy) < 24) return true
    if (b.dir === 'right' && dx > 0 && dx <= maxPx && Math.abs(dy) < 24) return true
    if (b.dir === 'up' && dy < 0 && -dy <= maxPx && Math.abs(dx) < 24) return true
    if (b.dir === 'down' && dy > 0 && dy <= maxPx && Math.abs(dx) < 24) return true
  }
  return false
}

/** 敌人枪口射线是否覆盖玩家 2×2 足迹。 */
function inEnemyLane(world: World, p: Tank): boolean {
  const cell = { col: Math.floor(p.x / CELL), row: Math.floor(p.y / CELL) }
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const DV: Record<Dir, [number, number]> = {
      up: [0, -1],
      down: [0, 1],
      left: [-1, 0],
      right: [1, 0],
    }
    const [vx, vy] = DV[e.dir]
    const m = muzzleOf(e)
    for (let step = 1; step <= 8; step++) {
      const fx = m.x + vx * step * CELL
      const fy = m.y + vy * step * CELL
      if (fx < 0 || fx >= 26 * CELL || fy < 0 || fy >= 26 * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const tile = world.tileMap.get(col, row)
      if (tile === 'brick' || tile === 'steel' || tile === 'base') break
      if (col >= cell.col && col <= cell.col + 1 && row >= cell.row && row <= cell.row + 1)
        return true
    }
  }
  return false
}

// ------------------------------------------------------------------ 一条臂的逐拍记录

interface ArmState {
  x: number
  y: number
  cell: number
  dir: number
  move: number
  opp: 0 | 1 | 2
  cd: number
  lane: number
  incoming: number
  near: number[] | null
}

function sampleArm(world: World, p: Tank | null, moveDir: Dir | null): ArmState {
  if (!p) {
    return {
      x: 0,
      y: 0,
      cell: -1,
      dir: -1,
      move: -1,
      opp: 0,
      cd: 0,
      lane: 0,
      incoming: 0,
      near: null,
    }
  }
  const iv = p.nextFireInterval ?? 0
  const since = world.frame * (1000 / 60) - (p.lastFire ?? -9999)
  const cd = iv > 0 && since < iv ? Math.ceil((iv - since) / (1000 / 60)) : 0
  return {
    x: p.x,
    y: p.y,
    cell: Math.floor(p.y / CELL) * 25 + Math.floor(p.x / CELL),
    dir: dirIdx(p.dir),
    move: dirIdx(moveDir),
    opp: shootOpportunity(world, p),
    cd,
    lane: inEnemyLane(world, p) ? 1 : 0,
    incoming: incomingThreat(world, p) ? 1 : 0,
    near: nearestEnemy(world, p),
  }
}

interface TickRow {
  t: number
  /** [cell, dir, move, opp, cd, lane, incoming, near..., fired, shotDir, hit, taken, moved] ×2 */
  h: number[]
  e: number[]
}

interface PairResult {
  id: string
  tier: string
  game: number
  stage: number
  startTick: number
  budget: number
  ticks: number
  rows: TickRow[]
  /** 每臂的落点事件（用于报告）。 */
  hEnd: string
  eEnd: string
  /** 汇总（整段）。 */
  sum: {
    hFired: number
    hAimed: number
    hCarve: number
    hHits: number
    hTaken: number
    eFired: number
    eAimed: number
    eCarve: number
    eHits: number
    eTaken: number
    waitTicks: number
    waitVisible: number
  }
}

function endReason(world: World, targetId: number): string {
  const pu = world.powerUps.find((x) => x.id === targetId)
  if (!pu || !pu.alive) return 'target_gone'
  if (!world.player || !world.player.alive) return 'dead'
  if (world.state !== 'playing') return world.state
  return 'timeout'
}

function runPair(sc: ScenarioFile, args: Args, replay: Replay): PairResult | null {
  const meta = sc.meta
  if (meta.success.kind !== 'pickup') return null
  const targetId = meta.success.powerUpId
  const maxTicks = Math.min(args.maxTicks, Math.max(60, meta.budget * 3))

  const wH = worldFromScenario(sc)
  if (!wH.player?.alive) return null
  const input = new ReplayInput(replay.frames)
  input.seekTo(meta.startTick + 1)
  const simH = new Simulation(wH, input)
  simH.input2 = input.input2 ?? null

  const wE = worldFromScenario(sc)
  const ctl = new GoalController(wE, {
    replanEvery: args.replanEvery,
    dodge: args.dodge,
    shootMinScore: BLIND_MIN_PROB,
    leadMinProb: LEAD_MIN_PROB,
    fireStep: args.fireStep,
    holdFire: args.holdFire,
    turnFire: args.turnFire,
    laneWait: args.laneWait,
  })
  ctl.setGoals(meta.goals)
  const simE = new Simulation(wE, ctl)

  const rows: TickRow[] = []
  const hBullets = new Set<number>()
  const eBullets = new Set<number>()
  const sum = {
    hFired: 0,
    hAimed: 0,
    hCarve: 0,
    hHits: 0,
    hTaken: 0,
    eFired: 0,
    eAimed: 0,
    eCarve: 0,
    eHits: 0,
    eTaken: 0,
    /** laneWait 停拍数。 */
    waitTicks: 0,
    /** 其中「至少一辆敌车看得见玩家」的拍数（掩体判定的反向指标）。 */
    waitVisible: 0,
  }
  let prevWaits = 0
  let prevH = wH.player ? { x: wH.player.x, y: wH.player.y } : { x: 0, y: 0 }
  let prevE = wE.player ? { x: wE.player.x, y: wE.player.y } : { x: 0, y: 0 }
  let done = 0

  for (let t = 1; t <= maxTicks; t++) {
    const hb = sampleArm(wH, wH.player, input.getMoveDirection())
    if (!ctl.activeGoal) ctl.setGoals(meta.goals)
    const eb = sampleArm(wE, wE.player, ctl.getMoveDirection())
    const hWant = input.getMoveDirection()

    simH.tick()
    input.advance()
    simE.tick()
    ctl.endFrame()

    let hFired = 0
    let hShotDir = -1
    let hAimed = 0
    let hCarve = 0
    let hHit = 0
    let hTaken = 0
    let eFired = 0
    let eShotDir = -1
    let eAimed = 0
    let eCarve = 0
    let eHit = 0
    let eTaken = 0

    for (const ev of wH.consumeEvents()) {
      if (ev.type === 'player_hit') hTaken += 1
      else if (ev.type === 'player_damage') hTaken += 1
      else if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        hFired += 1
        hShotDir = dirIdx(ev.bullet.dir)
        const aimed = rayHitsEnemy(wH, ev.bullet.x, ev.bullet.y, ev.bullet.dir)
        if (aimed) hAimed += 1
        else if (classifyShot(wH, ev.bullet.x, ev.bullet.y, ev.bullet.dir) === 'carve') hCarve += 1
        hBullets.add(ev.bullet.id)
      } else if (
        ev.type === 'enemy_hit' &&
        ev.bulletId !== undefined &&
        hBullets.has(ev.bulletId)
      ) {
        hHit += 1
      }
    }
    for (const ev of wE.consumeEvents()) {
      if (ev.type === 'player_hit') eTaken += 1
      else if (ev.type === 'player_damage') eTaken += 1
      else if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        eFired += 1
        eShotDir = dirIdx(ev.bullet.dir)
        const aimed = rayHitsEnemy(wE, ev.bullet.x, ev.bullet.y, ev.bullet.dir)
        if (aimed) eAimed += 1
        else if (classifyShot(wE, ev.bullet.x, ev.bullet.y, ev.bullet.dir) === 'carve') eCarve += 1
        eBullets.add(ev.bullet.id)
      } else if (
        ev.type === 'enemy_hit' &&
        ev.bulletId !== undefined &&
        eBullets.has(ev.bulletId)
      ) {
        eHit += 1
      }
    }

    sum.hFired += hFired
    sum.hAimed += hAimed
    sum.hCarve += hCarve
    sum.hHits += hHit
    sum.hTaken += hTaken
    sum.eFired += eFired
    sum.eAimed += eAimed
    sum.eCarve += eCarve
    sum.eHits += eHit
    sum.eTaken += eTaken

    // laneWait：本拍是不是在等 + 等的时候有没有敌车看得见我（掩体判定的反向指标）。
    if (ctl.stats.laneWaits > prevWaits) {
      prevWaits = ctl.stats.laneWaits
      sum.waitTicks += 1
      const wp = wE.player
      if (wp) {
        const tanks = wE.allTanks
        for (let i = 0; i < tanks.length; i++) {
          const en = tanks[i]!
          if (!en.alive || en.allegiance !== 'enemy' || en.spawnTimer > 0) continue
          if (enemySeesPlayer(wE, en, wp)) {
            sum.waitVisible += 1
            break
          }
        }
      }
    }

    const hp = wH.player
    const ep = wE.player
    const hMoved = hp && Math.abs(hp.x - prevH.x) + Math.abs(hp.y - prevH.y) > 0.01 ? 1 : 0
    const eMoved = ep && Math.abs(ep.x - prevE.x) + Math.abs(ep.y - prevE.y) > 0.01 ? 1 : 0
    const hNear = hb.near ?? [-99, -99, -1, -99]
    const eNear = eb.near ?? [-99, -99, -1, -99]
    rows.push({
      t,
      h: [
        hb.cell,
        hb.dir,
        dirIdx(hWant),
        hb.opp,
        hb.cd,
        hb.lane,
        hb.incoming,
        ...hNear,
        hFired,
        hShotDir,
        hHit,
        hTaken,
        hMoved,
        hAimed,
        hCarve,
      ],
      e: [
        eb.cell,
        eb.dir,
        eb.move,
        eb.opp,
        eb.cd,
        eb.lane,
        eb.incoming,
        ...eNear,
        eFired,
        eShotDir,
        eHit,
        eTaken,
        eMoved,
        eAimed,
        eCarve,
      ],
    })
    if (hp) prevH = { x: hp.x, y: hp.y }
    if (ep) prevE = { x: ep.x, y: ep.y }
    done = t

    const hDone = !hp || !hp.alive || wH.state !== 'playing'
    const eDone = !ep || !ep.alive || wE.state !== 'playing'
    const hGone = !wH.powerUps.find((x) => x.id === targetId && x.alive)
    const eGone = !wE.powerUps.find((x) => x.id === targetId && x.alive)
    if (hDone || eDone || hGone || eGone) break
  }

  const rel = sc.meta.id
  return {
    id: rel,
    tier: rel,
    game: meta.game,
    stage: meta.stage,
    startTick: meta.startTick,
    budget: meta.budget,
    ticks: done,
    rows,
    hEnd: endReason(wH, targetId),
    eEnd: endReason(wE, targetId),
    sum,
  }
}

// ------------------------------------------------------------------ 片段打分

interface Segment {
  id: string
  game: number
  stage: number
  start: number
  end: number
  hHits: number
  eHits: number
  hTaken: number
  eTaken: number
  hFired: number
  eFired: number
  hStand: number
  eStand: number
  score: number
  rows: TickRow[]
}

function scoreSegments(pair: PairResult, W: number): Segment[] {
  const out: Segment[] = []
  const rows = pair.rows
  for (let s = 0; s + W <= rows.length; s++) {
    let hHits = 0
    let eHits = 0
    let hTaken = 0
    let eTaken = 0
    let hFired = 0
    let eFired = 0
    let hStand = 0
    let eStand = 0
    for (let i = s; i < s + W; i++) {
      const r = rows[i]!
      hHits += r.h[I_HIT]!
      eHits += r.e[I_HIT]!
      hTaken += r.h[I_TAKEN]!
      eTaken += r.e[I_TAKEN]!
      hFired += r.h[I_FIRED]!
      eFired += r.e[I_FIRED]!
      hStand += r.h[I_MOVED] === 1 ? 0 : 1
      eStand += r.e[I_MOVED] === 1 ? 0 : 1
    }
    const score = 2 * (hHits - eHits) + 2 * (eTaken - hTaken) + 0.3 * (hFired - eFired)
    if (
      Math.abs(hHits - eHits) >= 2 ||
      Math.abs(eTaken - hTaken) >= 1 ||
      Math.abs(hFired - eFired) >= 5
    ) {
      out.push({
        id: pair.id,
        game: pair.game,
        stage: pair.stage,
        start: rows[s]!.t,
        end: rows[s + W - 1]!.t,
        hHits,
        eHits,
        hTaken,
        eTaken,
        hFired,
        eFired,
        hStand,
        eStand,
        score,
        rows: rows.slice(s, s + W),
      })
    }
  }
  return out
}

// ------------------------------------------------------------------ 报表

function dch(i: number): string {
  return i >= 0 && i < 4 ? DIR_CH[i]! : '.'
}

function armCells(a: number[]): string {
  const cell = a[I_CELL]!
  const c = cell >= 0 ? cell % 25 : 0
  const r = cell >= 0 ? (cell / 25) | 0 : 0
  const near = a[I_NDX]!
  const ndx =
    near === -99 ? '' : ` n${near},${a[I_NDY]}${a[I_NDIR]! >= 0 ? DIR_CH[a[I_NDIR]!] : '.'}`
  return `${String(c).padStart(2)},${String(r).padStart(2)} ${dch(a[I_DIR]!)}${a[I_MOVE]! >= 0 ? '>' + dch(a[I_MOVE]!) : '.'}${a[I_MOVED]! ? '' : '_'} o${a[I_OPP]} cd${String(a[I_CD]).padStart(2)}${a[I_LANE]! ? ' L' : ''}${a[I_INC]! ? ' !' : ''}${a[I_FIRED]! ? ' S' + dch(a[I_SDIR]!) : ''}${a[I_HIT]! ? '*' : ''}${a[I_TAKEN]! ? '#' : ''}${ndx}`
}

function segmentTable(seg: Segment): string[] {
  const md: string[] = []
  md.push(
    `### ${seg.id} (game ${seg.game} / stage ${seg.stage}) t=${seg.start}–${seg.end} · 命中 H${seg.hHits}/E${seg.eHits} · 受击 H${seg.hTaken}/E${seg.eTaken} · 开枪 H${seg.hFired}/E${seg.eFired} · 站定 H${seg.hStand}/E${seg.eStand} · score ${seg.score.toFixed(1)}`,
  )
  md.push('')
  md.push('```')
  md.push('  t | human                                                      | exec')
  md.push(
    '----|------------------------------------------------------------|------------------------------------------------------------',
  )
  for (const r of seg.rows)
    md.push(`${String(r.t).padStart(4)} | ${armCells(r.h).padEnd(58)} | ${armCells(r.e)}`)
  md.push('```')
  md.push('')
  return md
}

/** 条件统计：可打机会 → 实际开枪 / 命中；站定拍 → 受击。 */
interface StatAcc {
  ticks: number
  opp1: number
  opp2: number
  opp1Shots: number
  opp2Shots: number
  opp0Shots: number
  opp1Hits: number
  aimedShots: number
  carveShots: number
  shotsStand: number
  shotsMove: number
  hitsStand: number
  hitsMove: number
  /** `opp1 && cd===0` 的拍：枪已就绪且敌在射线上。 */
  ready: number
  /** 其中真的开了枪的拍（转换率分子）。 */
  readyFired: number
  stand: number
  standTaken: number
  move: number
  moveTaken: number
  laneStand: number
  laneStandTaken: number
  laneMove: number
  laneMoveTaken: number
  /** 受击那一拍已有弹在飞向自己（说明躲弹失败，而不是被当场瞄准）。 */
  takenIncoming: number
  moveTakenIncoming: number
  /** laneWait 停拍（仅执行器臂）。 */
  waitTicks: number
  /** 其中「敌车看得见玩家」的拍数。 */
  waitVisible: number
}

function emptyStat(): StatAcc {
  return {
    ticks: 0,
    opp1: 0,
    opp2: 0,
    opp1Shots: 0,
    opp2Shots: 0,
    opp0Shots: 0,
    opp1Hits: 0,
    aimedShots: 0,
    carveShots: 0,
    shotsStand: 0,
    shotsMove: 0,
    hitsStand: 0,
    hitsMove: 0,
    ready: 0,
    readyFired: 0,
    stand: 0,
    standTaken: 0,
    move: 0,
    moveTaken: 0,
    laneStand: 0,
    laneStandTaken: 0,
    laneMove: 0,
    laneMoveTaken: 0,
    takenIncoming: 0,
    moveTakenIncoming: 0,
    waitTicks: 0,
    waitVisible: 0,
  }
}

function opportunityStats(pairs: PairResult[]): Record<string, unknown> {
  const acc = { h: emptyStat(), e: emptyStat() }
  for (const p of pairs) {
    acc.e.waitTicks += p.sum.waitTicks
    acc.e.waitVisible += p.sum.waitVisible
    for (const r of p.rows) {
      for (const side of ['h', 'e'] as const) {
        const a = acc[side]
        const row = side === 'h' ? r.h : r.e
        const opp = row[I_OPP]!
        const stand = row[I_MOVED] === 1 ? 0 : 1
        const fired = row[I_FIRED]!
        const hit = row[I_HIT]!
        a.ticks += 1
        if (opp === 1) a.opp1 += 1
        else if (opp === 2) a.opp2 += 1
        if (fired) {
          if (opp === 1) a.opp1Shots += 1
          else if (opp === 2) a.opp2Shots += 1
          else a.opp0Shots += 1
          if (row[I_AIMED]) a.aimedShots += 1
          if (row[I_CARVE]) a.carveShots += 1
          if (stand) a.shotsStand += 1
          else a.shotsMove += 1
        }
        if (opp === 1 && row[I_CD] === 0) {
          a.ready += 1
          if (fired) a.readyFired += 1
        }
        if (opp === 1) a.opp1Hits += hit
        if (hit && row[I_INC]) {
          a.takenIncoming += 1
          if (!stand) a.moveTakenIncoming += 1
        }
        if (stand) {
          a.stand += 1
          a.standTaken += row[I_TAKEN]!
          a.hitsStand += hit
          if (row[I_LANE]) a.laneStand += 1
          if (row[I_LANE] && row[I_TAKEN]) a.laneStandTaken += 1
        } else {
          a.move += 1
          a.moveTaken += row[I_TAKEN]!
          a.hitsMove += hit
          if (row[I_LANE]) {
            a.laneMove += 1
            if (row[I_TAKEN]) a.laneMoveTaken += 1
          }
        }
      }
    }
  }
  const rate = (k: number, n: number): number => (n > 0 ? k / n : 0)
  const per1k = (k: number, n: number): number => rate(k, n) * 1000
  const view = (a: StatAcc): Record<string, number> =>
    Object.fromEntries(
      Object.entries({
        ...a,
        opp1ShotRate: rate(a.opp1Shots, a.opp1),
        opp2ShotRate: rate(a.opp2Shots, a.opp2),
        opp1HitPerShot: rate(a.opp1Hits, a.opp1Shots),
        /** 枪已就绪且敌在射线：这一拍开了枪的比例（“想打不打”的正面量）。 */
        readyConvert: rate(a.readyFired, a.ready),
        aimedPer1k: per1k(a.aimedShots, a.ticks),
        carvePer1k: per1k(a.carveShots, a.ticks),
        shotsPer1k: per1k(a.aimedShots + a.carveShots, a.ticks),
        hitsPer1k: per1k(a.hitsStand + a.hitsMove, a.ticks),
        hitPerAimedShot: rate(a.hitsStand + a.hitsMove, a.aimedShots),
        takenPer1kStand: per1k(a.standTaken, a.stand),
        takenPer1kMove: per1k(a.moveTaken, a.move),
        takenPer1kLaneStand: per1k(a.laneStandTaken, a.laneStand),
        takenPer1kLaneMove: per1k(a.laneMoveTaken, a.laneMove),
        hitsWithIncoming: a.takenIncoming,
        movingHitsWithIncoming: a.moveTakenIncoming,
      }).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1000) / 1000 : v]),
    )
  return { human: view(acc.h), exec: view(acc.e) }
}

// ------------------------------------------------------------------ worker / parent

function loadReplays(path: string): Map<number, Replay> {
  const raw = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
  const out = new Map<number, Replay>()
  for (let g = 0; g < raw.length; g++) {
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    out.set(g, parsed.replay)
  }
  return out
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  const rec = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) rec(p)
      else if (name.endsWith('.json.gz')) out.push(p)
    }
  }
  rec(root)
  return out.sort()
}

function pickFiles(root: string, args: Args): string[] {
  let files = walkFiles(root).filter(
    (p) => (relative(root, p).split(/[\\/]/)[0] ?? '') === 'pickup',
  )
  if (args.limit > 0) {
    const per = new Map<string, number>()
    files = files.filter((p) => {
      const seg = relative(root, p).split(/[\\/]/)
      const k = `${seg[0]}/${seg[1]}`
      const n = per.get(k) ?? 0
      if (n >= args.limit) return false
      per.set(k, n + 1)
      return true
    })
  }
  return files
}

async function workerMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const lines = (await Bun.stdin.text()).split(/\r?\n/).filter((l) => l.trim().length > 0)
  const replays = loadReplays(args.replays)
  for (const file of lines) {
    try {
      const sc = readScenario(file)
      const replay = replays.get(sc.meta.game)
      if (!replay) continue
      const pair = runPair(sc, args, replay)
      if (pair) process.stdout.write(JSON.stringify(pair) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ id: file, error: err instanceof Error ? err.message : String(err) }) +
          '\n',
      )
    }
  }
}

function splitRoundRobin<T>(items: T[], n: number): T[][] {
  const out: T[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < items.length; i++) out[i % n]!.push(items[i]!)
  return out
}

async function parentMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = pickFiles(args.catalog, args)
  const workers = Math.max(1, Math.min(args.workers, files.length))
  const chunks = splitRoundRobin(files, workers)
  const started = Date.now()
  const procs = chunks.map((chunk) => {
    const cmd = [
      'bun',
      import.meta.path,
      '--worker',
      '--catalog',
      args.catalog,
      '--replays',
      args.replays,
      '--max-ticks',
      String(args.maxTicks),
      '--replan',
      String(args.replanEvery),
    ]
    if (args.dodge) cmd.push('--dodge')
    if (!args.fireStep) cmd.push('--no-fire-step')
    if (!args.holdFire) cmd.push('--no-hold-fire')
    if (!args.turnFire) cmd.push('--no-turn-fire')
    if (args.laneWait) cmd.push('--lane-wait')
    const proc = Bun.spawn({
      cmd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      windowsHide: true,
    })
    proc.stdin.write(chunk.join('\n') + '\n')
    proc.stdin.end()
    return proc
  })
  const texts = await Promise.all(procs.map((p) => new Response(p.stdout).text()))
  await Promise.all(procs.map((p) => p.exited))
  const pairs: PairResult[] = []
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      const o = JSON.parse(line) as PairResult & { error?: string }
      if (!o.error) pairs.push(o)
    }
  }
  const elapsed = (Date.now() - started) / 1000
  pairs.sort((a, b) => a.game - b.game || a.startTick - b.startTick)

  const segments: Segment[] = []
  for (const p of pairs) segments.push(...scoreSegments(p, args.window))
  segments.sort((a, b) => b.score - a.score)
  const seen = new Set<string>()
  const top: Segment[] = []
  for (const s of segments) {
    if (seen.has(s.id)) continue
    seen.add(s.id)
    top.push(s)
    if (top.length >= args.top) break
  }

  const stats = opportunityStats(pairs)
  mkdirSync(args.out, { recursive: true })
  writeFileSync(
    join(args.out, 'pairs.ndjson'),
    pairs.map((p) => JSON.stringify(p)).join('\n') + '\n',
    'utf8',
  )
  writeFileSync(
    join(args.out, 'report.json'),
    JSON.stringify(
      { catalog: args.catalog, scenarios: pairs.length, elapsedSec: elapsed, stats, segments: top },
      null,
      2,
    ),
    'utf8',
  )

  const md: string[] = []
  md.push('# 逐拍对齐 — 执行器 vs 人类（发散片段）')
  md.push('')
  md.push(
    `目录 \`${args.catalog}\` · 场景 ${pairs.length} · 窗口 ${args.window} 拍 · ${workers} workers · ${elapsed.toFixed(1)}s · ` +
      `holdFire=${args.holdFire} fireStep=${args.fireStep} turnFire=${args.turnFire} dodge=${args.dodge}`,
  )
  md.push('')
  md.push('## 条件统计（全部对齐拍）')
  md.push('')
  md.push('| 量 | 人类 | 执行器 |')
  md.push('|---|---:|---:|')
  const h = stats.human as Record<string, number>
  const e = stats.exec as Record<string, number>
  const rowsSpec: [string, string][] = [
    ['对齐拍', 'ticks'],
    ['严格可打拍 opp1', 'opp1'],
    ['放宽可打拍 opp2', 'opp2'],
    ['opp1 开火率', 'opp1ShotRate'],
    ['opp2 开火率', 'opp2ShotRate'],
    ['就绪可打拍 ready', 'ready'],
    ['就绪转换率 readyConvert', 'readyConvert'],
    ['瞄准枪/1k', 'aimedPer1k'],
    ['凿墙枪/1k', 'carvePer1k'],
    ['命中/1k', 'hitsPer1k'],
    ['每瞄准枪命中', 'hitPerAimedShot'],
    ['站定拍', 'stand'],
    ['站定开枪', 'shotsStand'],
    ['移动开枪', 'shotsMove'],
    ['站定命中', 'hitsStand'],
    ['移动命中', 'hitsMove'],
    ['站定受击/1k', 'takenPer1kStand'],
    ['移动受击/1k', 'takenPer1kMove'],
    ['在敌火线且站定拍', 'laneStand'],
    ['在敌火线站定受击/1k', 'takenPer1kLaneStand'],
    ['在敌火线移动拍', 'laneMove'],
    ['在敌火线移动受击/1k', 'takenPer1kLaneMove'],
    ['laneWait 停拍', 'waitTicks'],
    ['其中敌车看得见', 'waitVisible'],
    ['受击时已有弹在飞', 'hitsWithIncoming'],
    ['其中移动受击', 'movingHitsWithIncoming'],
  ]
  for (const [label, key] of rowsSpec) md.push(`| ${label} | ${h[key] ?? '—'} | ${e[key] ?? '—'} |`)
  md.push('')
  for (const s of top) md.push(...segmentTable(s))
  const text = md.join('\n')
  writeFileSync(join(args.out, 'report.md'), text, 'utf8')
  console.log(text)
}

if (parseArgs(process.argv.slice(2)).worker) {
  await workerMain()
} else {
  await parentMain()
}

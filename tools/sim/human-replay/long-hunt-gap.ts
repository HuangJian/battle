/**
 * long-hunt-gap.ts — 「时间上连续的多次换目标 hunt」整合成一段长 hunt（2026-12-11；口径 v3）。
 *
 * 用户口径（2026-12-11 三轮修正）：
 *   ① 段内玩家**必须移动过位置**（站桩开火属于 `shoot`，不是 hunt）；
 *   ② **站桩超过 180 拍**的部分归 `shoot` —— 出现这种长站桩就**断开段**；
 *   ③ 目标按**命中过**算（`enemy_hit` 且弹主 = 玩家），不只看击杀。
 *
 * 段定义：
 *   · 玩家命中事件按「间隔 ≤ `--gap`(180) **且**期间没有 ≥ `--still`(180) 拍长站桩」归段；
 *   · 段内不同目标数 ≥ `--min-targets`(2)、玩家格变化 ≥ `--min-moves`(4)；
 *   · 起点 = 首个命中前 `--lead`(120) 拍，窗口 = 到末次命中 + `--tail`(90)，且 ∈ [900, 2400]；
 *   · 目标集 = 段内被命中过的敌车，按首次命中顺序；跨遍用**生成序号**匹配（`genId()` 跨遍不稳定）。
 *
 * 臂：human（续播）· exec（GoalController，目标按首次命中顺序注入 + 尾部重选）· idle。
 * 主判据（用户口径 ③）：每目标击杀率、命中/开枪、受击/damage、耗拍、移动格数、站桩占比。
 *
 * 用法：bun tools/sim/human-replay/long-hunt-gap.ts --out tmp/long-hunt3.json
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { CELL, DIR_VECTORS, GRID, TICK_MS } from '../../../src/constants'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { GOAL_HUNT, GoalController } from '../../../src/nn/goal-controller'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { Replay } from '../../../src/replay/types'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import type { Tank } from '../../../src/types'
import { setupWorld } from './goal-human-floor'
import { entityGoal } from './goal-human-map'

const cellOf = (x: number, y: number) => ((y / CELL) | 0) * GRID + ((x / CELL) | 0)
const distC = (a: number, b: number) =>
  Math.abs((a % GRID) - (b % GRID)) + Math.abs(((a / GRID) | 0) - ((b / GRID) | 0))

function num(argv: string[], k: string, d: number): number {
  const i = argv.indexOf(k)
  if (i < 0) return d
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : d
}
function str(argv: string[], k: string, d: string): string {
  const i = argv.indexOf(k)
  return i < 0 ? d : argv[i + 1]!
}

const GAP = num(process.argv, '--gap', 180)
const STILL = num(process.argv, '--still', 180)
const MIN_TARGETS = num(process.argv, '--min-targets', 1)
const MIN_MOVES = num(process.argv, '--min-moves', 1)
const LEAD = num(process.argv, '--lead', 120)
const TAIL = num(process.argv, '--tail', 90)
const MIN_BUDGET = num(process.argv, '--min-budget', 900)
const MAX_BUDGET = num(process.argv, '--max-budget', 2400)
const OUT = str(process.argv, '--out', 'tmp/long-hunt3.json')
const REPLAYS = str(process.argv, '--replays', 'nn-demo/human-classic35-hard-x121.ndjson')
const LIMIT = num(process.argv, '--limit', 0)
const TRACE = str(process.argv, '--trace', '')

function worldFromSnap(snap: WorldSnapshot, stage: number): World {
  const w = new World()
  const dkey = snap.difficultyKey || 'classic'
  w.difficultyKey = dkey
  w.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']!
  w.rules = RULES[dkey] ?? DEFAULT_RULES
  w.loadStageData(STAGES[stage] ?? STAGES[0]!, stage)
  restoreWorld(w, snap)
  w.state = 'playing'
  return w
}

class IdleInput {
  getMoveDirection(): null {
    return null
  }
  isFiring(): boolean {
    return false
  }
  wasItemPressed(): boolean {
    return false
  }
  endFrame(): void {}
  reset(): void {}
}

interface HitEv {
  tick: number
  seq: number
  kind: string
  maxHp: number
}

interface Segment {
  id: string
  game: number
  stage: number
  startTick: number
  budget: number
  targets: number[]
  targetKind: string[]
  humanMoves: number
  humanStill: number
}

interface HitDetail {
  /** 窗口内相对拍。 */
  t: number
  /** 射击者种类（'' = 查不到）。 */
  kind: string
  /** 这一枪**开火时**是否就瞄着玩家（炮口线段穿过玩家矩形）。 */
  aimed: number
  /** 受击时玩家是否在移动（速度 > 0.5）。 */
  moving: number
  /** 相对玩家朝向的方位：0 正前 / 1 侧 / 2 后。 */
  bearing: number
  /** 弹飞行拍数。 */
  flight: number
  /** 开火时敌人中心到玩家中心格距。 */
  dist: number
  /** 开火前 8 拍内玩家是否也开过火（对枪）。 */
  traded: number
  /** 这一枪在同一条「玩家-敌人」轴上是竖直还是水平（0 竖 / 1 横）。 */
  axis: number
  /** 射击者开火时的战术目标（attackPlayer / attackBase / ...）。 */
  enemyGoal: string
  /** 开火那一刻玩家是否在动（0 静 / 1 动）。 */
  movingAtFire: number
  /** 开火那一刻玩家是否正朝着射击者（0 背/侧 / 1 面向）。 */
  facingShooter: number
  /** 到被命中为止，玩家在这辆车的炮口轴线上**连续**待了多少拍。 */
  exposure: number
  /**
   * 开火那一刻玩家的移动方向相对射手：1 = **朝射手**走（走进它的枪口）、
   * -1 = 背离、0 = 横向/静止。用上一拍速度与「玩家→射手」单位向量点积判。
   */
  toward: number
}

interface ArmMetric {
  killed: number
  cleared: boolean
  hitTargets: number
  ticks: number
  fired: number
  hits: number
  damage: number
  hitsTaken: number
  moves: number
  movingTicks: number
  still: number
  minDist: number
  endState: string
  waits: number
  shotsStill: number
  hitsStill: number
  /**
   * 「危险暴露」拍数（2026-12-12 归因用）：玩家 2×2 足迹压在**某辆敌车（该车冷却 ≤6 拍，
   * 即马上要开火）**的炮口轴线上。分移动/静止 —— 受击逐弹归因显示 exec 61.6% 的受击发生在
   * 移动中、且 23% 是「进线 ≤2 拍就中弹」，这一项直接量化「我在移动时走进别人的枪口」。
   */
  expMove: number
  expStill: number
  hitsDetail?: HitDetail[]
}

const emptyArm = (): ArmMetric => ({
  killed: 0,
  cleared: false,
  hitTargets: 0,
  ticks: 0,
  fired: 0,
  hits: 0,
  damage: 0,
  hitsTaken: 0,
  moves: 0,
  movingTicks: 0,
  still: 0,
  minDist: 99,
  endState: '',
  waits: 0,
  shotsStill: 0,
  hitsStill: 0,
  expMove: 0,
  expStill: 0,
})

/** 生成序号：本遍内按首次出现顺序编号（跨遍稳定；id 不稳定）。 */
function makeSeqTracker(): { see: (w: World) => void; seqOf: (id: number) => number } {
  const map = new Map<number, number>()
  return {
    see(w: World): void {
      for (const t of w.allTanks) {
        if (t.allegiance !== 'enemy') continue
        if (!map.has(t.id)) map.set(t.id, map.size)
      }
    },
    seqOf: (id: number): number => map.get(id) ?? -1,
  }
}

/** pass 1：玩家命中事件 + 逐拍移动 → 切 hunt 段。 */
function collectSegments(game: number, replay: Replay, stage: number): Segment[] {
  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const track = makeSeqTracker()
  const hits: HitEv[] = []
  const playerBullet = new Map<number, boolean>()
  const movedAt = new Map<number, boolean>()
  const cellMovedAt = new Map<number, boolean>()
  let prevCell = -1
  let lastTick = 0
  for (let t = 0; t < 12000; t++) {
    sim.tick()
    input.advance()
    track.see(world)
    lastTick = t
    const p = world.player
    const c = p && p.alive ? cellOf(p.x, p.y) : -1
    // 站桩 = 速度≈0（不是「本拍没换格」—— 1.5px/拍 时大约 11 拍才换一格）
    const moving = !!p && p.alive && Math.hypot(p.vx ?? 0, p.vy ?? 0) > 0.5
    movedAt.set(t, moving)
    if (c >= 0 && prevCell >= 0 && c !== prevCell) cellMovedAt.set(t, true)
    if (c >= 0) prevCell = c
    const ev = world.consumeEvents()
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i]!
      if (e.type === 'bullet_fired') playerBullet.set(e.bullet.id, !!e.bullet.isPlayer)
      else if (e.type === 'enemy_hit' && e.bulletId !== undefined && playerBullet.get(e.bulletId)) {
        // ⚠ `enemy_hit` 不带 `tank` 对象（死者同拍就被压实），只有 `targetId` + 快照字段。
        const tid = (e as { targetId?: number }).targetId
        if (tid === undefined) continue
        hits.push({
          tick: t,
          seq: track.seqOf(tid),
          kind: String((e as { targetKind?: string }).targetKind ?? '?'),
          maxHp: 0,
        })
      }
    }
    if (world.state !== 'playing' || input.isFinished) break
  }

  // 每拍的「连续站桩拍数」
  const stillRunAt = new Map<number, number>()
  let run = 0
  for (let t = 0; t <= lastTick; t++) {
    run = movedAt.get(t) ? 0 : run + 1
    stillRunAt.set(t, run)
  }

  const segs: Segment[] = []
  let cur: HitEv[] = []
  let curStart = -1
  const flush = (): void => {
    if (cur.length) {
      const distinct = [...new Set(cur.map((h) => h.seq))]
      if (distinct.length >= MIN_TARGETS && curStart >= 0) {
        const last = cur[cur.length - 1]!.tick
        let moves = 0
        let ticks = 0
        let stillTicks = 0
        for (let t = curStart; t <= last; t++) {
          if (!movedAt.has(t)) break
          ticks += 1
          if (cellMovedAt.get(t)) moves += 1
          if (!movedAt.get(t)) stillTicks += 1
        }
        if (moves >= MIN_MOVES) {
          const budget = Math.min(MAX_BUDGET, Math.max(MIN_BUDGET, last - curStart + TAIL))
          const kinds: string[] = []
          for (const s of distinct) {
            const k = cur.find((h) => h.seq === s)!
            kinds.push(k.kind)
          }
          segs.push({
            id: `g${game}-t${curStart}`,
            game,
            stage,
            startTick: curStart,
            budget,
            targets: distinct,
            targetKind: kinds,
            humanMoves: moves,
            humanStill: ticks > 0 ? stillTicks / ticks : 0,
          })
        }
      }
    }
    cur = []
    curStart = -1
  }
  for (const h of hits) {
    if (h.seq < 0) continue
    if (cur.length) {
      const prev = cur[cur.length - 1]!
      const stationary = (stillRunAt.get(h.tick) ?? 0) >= STILL
      if (h.tick - prev.tick > GAP || stationary) flush()
    }
    if (!cur.length) {
      const start = Math.max(0, h.tick - LEAD)
      // 起点整段都在站桩里 ⇒ 这段其实是 shoot，丢弃。
      let anyMove = false
      for (let t = start; t <= h.tick; t++) {
        if (movedAt.get(t)) {
          anyMove = true
          break
        }
      }
      if (!anyMove) continue
      curStart = start
    }
    cur.push(h)
  }
  flush()
  return segs
}

interface TraceRow {
  t: number
  pc: string
  pd: string
  tg: string
  d: number
  goal: string
  mv: string
  fire: number
  blk: number
  fired: number
  hits: number
}

function runArm(
  world: World,
  sim: Simulation,
  targetIds: number[],
  budget: number,
  drive: { post?: () => void; goalsFor?: (w: World) => number[] | null } = {},
  trace = false,
): ArmMetric & { trace?: TraceRow[] } {
  const m = emptyArm()
  const bullets = new Map<
    number,
    {
      id: number
      alleg: string
      x: number
      y: number
      dir: string
      fir: number
      isPlayer: boolean
      goal: string
      mover: number
      facing: number
    }
  >()
  const hitTargets = new Set<number>()
  const traceRows: TraceRow[] = []
  let lastInject = ''
  let prevCell = -1
  const lineRun = new Map<number, number>()
  let prevFire = 0
  let prevBlk = 0
  let firedNow = 0
  let hitsNow = 0
  let lastPlayerShotK = -999
  let prevVx = 0
  let prevVy = 0

  /** 受击逐弹归因：谁打的、开火时是否瞄着我、我在动还是站、从哪个方位来。 */
  const recordHit = (bulletId: number | undefined, now: number): void => {
    if (bulletId === undefined) return
    const rec = bullets.get(bulletId)
    if (!rec || rec.isPlayer) return
    const p2 = world.player
    if (!p2) return
    const px = p2.x + p2.w / 2
    const py = p2.y + p2.h / 2
    // 开火时炮口线段是否穿过玩家矩形（= 那一枪就是瞄着我来的）
    let aimed = 0
    const vx = rec.dir === 'left' ? -1 : rec.dir === 'right' ? 1 : 0
    const vy = rec.dir === 'up' ? -1 : rec.dir === 'down' ? 1 : 0
    if (vx !== 0 || vy !== 0) {
      const perp = vx !== 0 ? Math.abs(rec.y + 2 - py) : Math.abs(rec.x + 2 - px)
      const along = vx !== 0 ? (px - rec.x) * vx : (py - rec.y) * vy
      if (perp <= p2.h / 2 + 2 && along > 0) aimed = 1
    }
    // 方位：相对玩家当前朝向
    const dx = rec.x - px
    const dy = rec.y - py
    let bearing = 1
    const pd = p2.dir
    const front =
      (pd === 'up' && dy < 0) ||
      (pd === 'down' && dy > 0) ||
      (pd === 'left' && dx < 0) ||
      (pd === 'right' && dx > 0)
    const back =
      (pd === 'up' && dy > 0) ||
      (pd === 'down' && dy < 0) ||
      (pd === 'left' && dx > 0) ||
      (pd === 'right' && dx < 0)
    if (front) bearing = 0
    else if (back) bearing = 2
    const shooter = world.allTanks.find((x) => x.id === rec.id)
    // 开火那一刻的移动方向 vs 射手方位（用上一拍速度：本拍已被结算改写过）。
    let toward = 0
    if (prevVx * prevVx + prevVy * prevVy > 0.25) {
      const shx = rec.x + 2
      const shy = rec.y + 2
      const dx = shx - px
      const dy = shy - py
      const len = Math.hypot(dx, dy) || 1
      const dot = (prevVx * dx + prevVy * dy) / len
      const sp = Math.hypot(prevVx, prevVy)
      if (dot > sp * 0.5) toward = 1
      else if (dot < -sp * 0.5) toward = -1
    }
    const moving = Math.hypot(p2.vx ?? 0, p2.vy ?? 0) > 0.5 ? 1 : 0
    const dist =
      Math.abs(Math.floor(rec.x / CELL) - Math.floor(px / CELL)) +
      Math.abs(Math.floor(rec.y / CELL) - Math.floor(py / CELL))
    if (!m.hitsDetail) m.hitsDetail = []
    m.hitsDetail.push({
      t: now,
      kind: shooter ? shooter.kind : '',
      aimed,
      moving,
      bearing,
      flight: now - rec.fir,
      dist,
      traded: now - lastPlayerShotK <= 8 ? 1 : 0,
      axis: vx !== 0 ? 1 : 0,
      enemyGoal: rec.goal,
      movingAtFire: rec.mover,
      facingShooter: rec.facing,
      exposure: lineRun.get(rec.id) ?? 0,
      toward,
    })
  }
  for (let k = 1; k <= budget; k++) {
    if (drive.goalsFor) {
      const ids = drive.goalsFor(world)
      if (ids && ids.length) {
        const key = ids.join(',')
        if (key !== lastInject) {
          const goals = ids
            .map((id) => world.allTanks.find((x) => x.id === id))
            .filter((t): t is Tank => !!t && t.alive)
            .map((t) => entityGoal(world, t, GOAL_HUNT))
          const ctl = sim.input as unknown as GoalController
          if (goals.length) {
            ctl.setGoals(goals)
            lastInject = key
          }
        }
      }
    }
    sim.tick()
    if (drive.post) drive.post()
    const ev = world.consumeEvents()
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i]!
      if (e.type === 'bullet_fired') {
        bullets.set(e.bullet.id, {
          id: e.bullet.ownerId,
          alleg: e.bullet.allegiance,
          x: e.bullet.x,
          y: e.bullet.y,
          dir: String(e.bullet.dir ?? ''),
          fir: k,
          isPlayer: !!e.bullet.isPlayer,
          goal: (() => {
            const sh = world.allTanks.find((x) => x.id === e.bullet.ownerId)
            return String(sh?.aiState?.tacticalGoal ?? '')
          })(),
          mover: (() => {
            const pp = world.player
            return pp && Math.hypot(pp.vx ?? 0, pp.vy ?? 0) > 0.5 ? 1 : 0
          })(),
          facing: (() => {
            const pp = world.player
            const sh = world.allTanks.find((x) => x.id === e.bullet.ownerId)
            if (!pp || !sh) return 0
            const dx = sh.x - pp.x
            const dy = sh.y - pp.y
            return (pp.dir === 'up' && dy < 0) ||
              (pp.dir === 'down' && dy > 0) ||
              (pp.dir === 'left' && dx < 0) ||
              (pp.dir === 'right' && dx > 0)
              ? 1
              : 0
          })(),
        })
        if (e.bullet.isPlayer) {
          m.fired += 1
          firedNow += 1
          lastPlayerShotK = k
          const pp = world.player
          if (pp && Math.hypot(pp.vx ?? 0, pp.vy ?? 0) <= 0.5) m.shotsStill += 1
        }
      } else if (e.type === 'enemy_hit' && e.bulletId !== undefined) {
        const rec = bullets.get(e.bulletId)
        if (rec && rec.alleg === 'player') {
          m.hits += 1
          hitsNow += 1
          const pp2 = world.player
          if (pp2 && Math.hypot(pp2.vx ?? 0, pp2.vy ?? 0) <= 0.5) m.hitsStill += 1
          const tid = (e as { targetId?: number }).targetId
          if (tid !== undefined) hitTargets.add(tid)
        }
      } else if (e.type === 'tank_destroyed') {
        const tk = e.tank as Tank
        if (tk && tk.id !== undefined && targetIds.includes(tk.id)) m.killed += 1
      } else if (e.type === 'player_damage') {
        m.damage += e.damage
        recordHit(e.bulletId, k)
      } else if (e.type === 'player_hit') {
        m.hitsTaken += 1
        recordHit(e.bulletId, k)
      }
    }
    const p = world.player
    if (p && p.alive) {
      const pMoving = Math.hypot(p.vx ?? 0, p.vy ?? 0) > 0.5
      // 每个敌人：玩家 2×2 足迹是否压在它的炮口轴线上（在敌车前方）
      for (const e2 of world.allTanks) {
        if (e2.allegiance !== 'enemy' || !e2.alive) continue
        const vv = DIR_VECTORS[e2.dir]
        const perp =
          vv.dx !== 0
            ? Math.abs(p.y + p.h / 2 - (e2.y + e2.h / 2))
            : Math.abs(p.x + p.w / 2 - (e2.x + e2.w / 2))
        const along = vv.dx !== 0 ? (p.x - e2.x) * vv.dx : (p.y - e2.y) * vv.dy
        const on = perp <= p.h / 2 + 2 && along > 0
        lineRun.set(e2.id, on ? (lineRun.get(e2.id) ?? 0) + 1 : 0)
        // 危险暴露：这辆车马上要开火（冷却 ≤6 拍），而我在它的轴线上。
        if (on) {
          const iv = e2.nextFireInterval ?? 0
          const since = world.frame * TICK_MS - (e2.lastFire ?? -1e9)
          const cd = iv > 0 ? Math.max(0, Math.ceil((iv - since) / TICK_MS)) : 0
          if (cd <= 6) {
            if (pMoving) m.expMove += 1
            else m.expStill += 1
          }
        }
      }
      const c = cellOf(p.x, p.y)
      if (prevCell >= 0 && c !== prevCell) m.moves += 1
      prevCell = c
      if (Math.hypot(p.vx ?? 0, p.vy ?? 0) > 0.5) m.movingTicks += 1
      else m.still += 1
      for (const id of targetIds) {
        const t = world.allTanks.find((x) => x.id === id)
        if (!t || !t.alive) continue
        const d = distC(c, cellOf(t.x, t.y))
        if (d < m.minDist) m.minDist = d
      }
    }
    if (trace && (k % 4 === 0 || firedNow > 0 || hitsNow > 0)) {
      const p2 = world.player
      const ctl2 = sim.input as unknown as GoalController & {
        stats?: { firingTicks: number; blockedShots: number }
      }
      const first = targetIds.find((id) => {
        const t = world.allTanks.find((x) => x.id === id)
        return !!t && t.alive
      })
      const tg = first !== undefined ? world.allTanks.find((x) => x.id === first) : undefined
      const gc = ctl2.activeGoalCell ?? null
      traceRows.push({
        t: k,
        pc: p2 ? `${Math.floor(p2.x / CELL)},${Math.floor(p2.y / CELL)}` : '-',
        pd: p2 ? p2.dir : '-',
        tg: tg ? `${Math.floor(tg.x / CELL)},${Math.floor(tg.y / CELL)}${tg.dir[0]}` : '-',
        d: p2 && tg ? distC(cellOf(p2.x, p2.y), cellOf(tg.x, tg.y)) : -1,
        goal: gc ? `${gc.col},${gc.row}` : '-',
        mv: String((ctl2 as unknown as { moveDir: string | null }).moveDir ?? '-'),
        fire: ctl2.stats ? ctl2.stats.firingTicks - prevFire : 0,
        blk: ctl2.stats ? ctl2.stats.blockedShots - prevBlk : 0,
        fired: firedNow,
        hits: hitsNow,
      })
      prevFire = ctl2.stats ? ctl2.stats.firingTicks : prevFire
      prevBlk = ctl2.stats ? ctl2.stats.blockedShots : prevBlk
      firedNow = 0
      hitsNow = 0
    }
    {
      const pv = world.player
      prevVx = pv && pv.alive ? (pv.vx ?? 0) : 0
      prevVy = pv && pv.alive ? (pv.vy ?? 0) : 0
    }
    m.ticks = k
    m.hitTargets = hitTargets.size
    if (m.killed >= targetIds.length) {
      m.cleared = true
      break
    }
    if (world.state !== 'playing') break
  }
  m.endState = world.state
  {
    const ctlS = sim.input as unknown as { stats?: { crossWaits: number } }
    m.waits = ctlS.stats?.crossWaits ?? 0
  }
  if (m.minDist === 99) m.minDist = 0
  if (trace) (m as unknown as { trace?: unknown[] }).trace = traceRows
  return m
}

// ------------------------------------------------------------------ main

const raw = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim().length > 0)
type Row = Segment & { human?: ArmMetric; exec?: ArmMetric; idle?: ArmMetric }
const rows: Row[] = []
let segCount = 0
const onlyGame = TRACE.includes('-t') ? TRACE.split('-t')[0] : TRACE

for (let g = 0; g < raw.length; g++) {
  if (LIMIT > 0 && segCount >= LIMIT) break
  if (onlyGame.length > 0 && `g${g}` !== onlyGame) continue
  const parsed = parseReplayFile(raw[g]!)
  if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
  const replay = parsed.replay
  const stage = replay.initialSnapshot.stageIndex ?? 0
  const segs = collectSegments(g, replay, stage)
  if (!segs.length) continue
  const byStart = new Map<number, Segment[]>()
  for (const s of segs) {
    const a = byStart.get(s.startTick) ?? []
    a.push(s)
    byStart.set(s.startTick, a)
  }

  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const track = makeSeqTracker()
  for (let t = 0; t < 12000; t++) {
    sim.tick()
    input.advance()
    world.consumeEvents()
    track.see(world)
    const pend = byStart.get(t)
    if (pend) {
      for (const s of pend) {
        if (LIMIT > 0 && segCount >= LIMIT) break
        const resolved: number[] = []
        for (const seq of s.targets) {
          for (const e of world.allTanks) {
            if (e.allegiance !== 'enemy' || !e.alive) continue
            if (track.seqOf(e.id) === seq) {
              resolved.push(e.id)
              break
            }
          }
        }
        if (resolved.length < 1) continue
        const snap = cloneWorld(world)
        const wantTrace = TRACE.length > 0 && s.id.includes(TRACE)
        const row: Row = { ...s }

        const wH = worldFromSnap(snap, s.stage)
        const hIn = new ReplayInput(replay.frames)
        hIn.seekTo(s.startTick + 1)
        const simH = new Simulation(wH, hIn)
        simH.input2 = hIn.input2 ?? null
        row.human = runArm(wH, simH, resolved, s.budget, { post: () => hIn.advance() }, wantTrace)

        const wE = worldFromSnap(snap, s.stage)
        const ctl = new GoalController(wE, {
          unblockStep: !process.argv.includes('--no-unblock'),
          huntWait: process.argv.includes('--hunt-wait'),
          crossWaitMax: num(process.argv, '--cross-wait-max', 12),
          huntFaceWeight: num(process.argv, '--face-weight', 100),
          huntNearStance: process.argv.includes('--near') ? true : undefined,
          huntSafeStance: process.argv.includes('--safe-stance') ? true : undefined,
          threatAvoid: process.argv.includes('--threat-avoid') ? true : undefined,
          threatStep: process.argv.includes('--threat-step') ? true : undefined,
          threatStepHunt: process.argv.includes('--entry-gate')
            ? true
            : process.argv.includes('--threat-step-hunt')
              ? true
              : undefined,
          threatStepWindow:
            num(process.argv, '--gate-window', 0) > 0
              ? num(process.argv, '--gate-window', 0)
              : undefined,
          muzzleGate: process.argv.includes('--muzzle-gate'),
          muzzleGateTicks: num(process.argv, '--muzzle-ticks', 12),
          muzzleGateMinRing: num(process.argv, '--muzzle-min-ring', 6),
          muzzleGateAllowBaseLane: process.argv.includes('--lane-aware'),
          huntLaneGate: process.argv.includes('--hunt-lane-gate'),
          huntStanceLock: process.argv.includes('--stance-lock'),
          huntMultiCover: process.argv.includes('--no-multi-cover')
            ? false
            : process.argv.includes('--multi-cover')
              ? true
              : undefined,
          huntFireWorth: process.argv.includes('--fire-worth'),
          muzzleAim: process.argv.includes('--muzzle-aim'),
          huntMultiCoverW: (() => {
            const i = process.argv.indexOf('--multi-cover-w')
            return i >= 0 ? Number(process.argv[i + 1]) : undefined
          })(),
          huntEvadeMuzzle: process.argv.includes('--no-evade-muzzle')
            ? false
            : process.argv.includes('--evade-muzzle')
              ? true
              : undefined,
          huntEvadeMuzzleToward: process.argv.includes('--evade-toward'),
          huntEvadeMuzzleCd: (() => {
            const i = process.argv.indexOf('--evade-muzzle-cd')
            return i >= 0 ? Number(process.argv[i + 1]) : undefined
          })(),
          huntEvadeMuzzleMode: (() => {
            const i = process.argv.indexOf('--evade-muzzle-mode')
            const v = i >= 0 ? process.argv[i + 1] : undefined
            return v === 'any' || v === 'along' || v === 'stand' ? v : undefined
          })(),
          huntEvadeMuzzleReady: (() => {
            const i = process.argv.indexOf('--evade-muzzle-ready')
            return i >= 0 ? Number(process.argv[i + 1]) : undefined
          })(),
          coverRoute: process.argv.includes('--cover-route') ? true : undefined,
        })
        const goals = resolved
          .map((id) => wE.allTanks.find((x: Tank) => x.id === id))
          .filter((t): t is Tank => !!t)
          .map((t) => entityGoal(wE, t, GOAL_HUNT))
        ctl.setGoals(goals)
        const simE = new Simulation(wE, ctl)
        row.exec = runArm(
          wE,
          simE,
          resolved,
          s.budget,
          {
            post: () => ctl.endFrame(),
            goalsFor: (w) => {
              if (ctl.activeIndex < ctl.goalCount) return null
              const alive = resolved.filter((id) => {
                const t = w.allTanks.find((x: Tank) => x.id === id)
                return !!t && t.alive
              })
              return alive.length ? alive : null
            },
          },
          wantTrace,
        )

        if (!process.argv.includes('--no-idle')) {
          const wI = worldFromSnap(snap, s.stage)
          const simI = new Simulation(wI, new IdleInput() as never)
          simI.input2 = null
          row.idle = runArm(wI, simI, resolved, s.budget, {})
        }

        rows.push(row)
        segCount += 1
      }
    }
    if (world.state !== 'playing' || input.isFinished) break
  }
  process.stderr.write(`  game ${g + 1}/${raw.length} · segs ${rows.length}\n`)
}

writeFileSync(OUT, JSON.stringify(rows, null, 1))

// ------------------------------------------------------------------ 汇总
const n = rows.length
const med = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : 0
}
const arms = ['human', 'exec', 'idle'].filter(
  (a) => rows[0] && (rows[0] as unknown as Record<string, ArmMetric | undefined>)[a],
)
console.log(
  `\n== 长时段多目标 hunt v3（${n} 段 · gap≤${GAP} · 长站桩≥${STILL} 拍断段 · 目标按命中算 · 移动≥${MIN_MOVES} 格）==`,
)
console.log(
  '臂 | 每目标击杀率 | 全清 | 命中目标 | 开枪 | 命中 | 命中率 | damage | 受击 | 等线次数 | 静止开枪% | 耗拍 p50 | 移动格 | 站桩%',
)
for (const a of arms) {
  const ms = rows.map((r) => (r as unknown as Record<string, ArmMetric | undefined>)[a]!)
  const targets = rows.reduce((s, r) => s + r.targets.length, 0)
  const fired = ms.reduce((s, x) => s + x.fired, 0)
  const hits = ms.reduce((s, x) => s + x.hits, 0)
  const killed = ms.reduce((s, x) => s + x.killed, 0)
  const moves = ms.reduce((s, x) => s + x.moves, 0)
  const movingTicks = ms.reduce((s, x) => s + x.movingTicks, 0)
  const still = ms.reduce((s, x) => s + x.still, 0)
  console.log(
    [
      a.padEnd(6),
      `${((100 * killed) / Math.max(1, targets)).toFixed(1)}%`,
      `${((100 * ms.filter((x) => x.cleared).length) / n).toFixed(1)}%`,
      med(ms.map((x) => x.hitTargets)),
      fired,
      hits,
      `${((100 * hits) / Math.max(1, fired)).toFixed(1)}%`,
      ms.reduce((s, x) => s + x.damage, 0),
      ms.reduce((s, x) => s + x.hitsTaken, 0),
      ms.reduce((s, x) => s + x.waits, 0),
      `${((100 * ms.reduce((s, x) => s + x.shotsStill, 0)) / Math.max(1, fired)).toFixed(0)}%`,
      med(ms.map((x) => x.ticks)),
      moves,
      `${((100 * still) / Math.max(1, movingTicks + still)).toFixed(0)}%`,
    ].join(' | '),
  )
}
const pair = (a: string): void => {
  const hs = rows.filter(
    (r) => r.human && (r as unknown as Record<string, ArmMetric | undefined>)[a],
  )
  let win = 0
  let lose = 0
  let firedMore = 0
  let firedLess = 0
  let dmgLess = 0
  for (const r of hs) {
    const x = (r as unknown as Record<string, ArmMetric | undefined>)[a]!
    const h = r.human!
    if (x.killed > h.killed) win += 1
    else if (x.killed < h.killed) lose += 1
    if (x.fired > h.fired) firedMore += 1
    else if (x.fired < h.fired) firedLess += 1
    if (x.damage < h.damage) dmgLess += 1
  }
  console.log(
    `  ${a.padEnd(6)} 击杀更多 ${win} / 更少 ${lose} · 开枪多 ${firedMore} / 少 ${firedLess} · 伤害更低 ${dmgLess}（n=${hs.length}）`,
  )
}
console.log('\n配对（vs human）：')
for (const a of arms) if (a !== 'human') pair(a)
console.log(`\n写出 ${OUT}`)

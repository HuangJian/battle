/**
 * last100-cmp-run.ts — 每局**倒数 100 拍**接管的对照（x202 人类录像）。
 *
 * 口径（用户 2026-12-13）：
 *   · 世界重放到 `frames − tail`（缺省 tail=100，人还在打）；
 *   · 规则臂 = 把**当时的人类目标集**（标签经 `buildGoalsFromLabels` 映射）注入一次，
 *     之后目标层每 `every` 拍自己重算，跑到终局；
 *   · 人类臂 = 同一快照继续播放原始输入到终局；
 *   · 两臂逐拍记「目标集签名」（人类 = v2 标签类型集合，空/FREEZE 沿用上一拍；规则 = 该拍
 *     `inferGoals` 的输出类型集合），签名变化即阶段，记每阶段拍数 / 击杀 / 基地掉血 / 玩家掉血 /
 *     开火（规则臂）/ 玩家离基地距离。
 */
import { readFileSync } from 'node:fs'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import {
  GOAL_DEFEND,
  GOAL_SHOOT,
  type GoalController,
  type GoalTokenLike,
} from '../../../src/ai/rule'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import { HOLD_REINJECT_TICKS } from '../../../src/ai/rule/tuning'
import {
  frontIsBrick,
  isBrick,
  pixelStepBlocked,
  stepStatus,
  tankBlockingStep,
  tankCell,
} from '../../../src/ai/rule/grid'

const DUMP = new Set(
  (process.env.TRACE_DUMP ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n)),
)
import { findPath } from '../../../src/utils/pathfind'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import {
  defaultGameTask,
  goalOptionsOf,
  makeCtl,
  TYPE_NAMES,
  type GameTask,
} from './auto-goal-game-run'
import { buildGoalsFromLabels, V2_TO_GOAL, type GoalLabel } from './goal-human-map'
import { setupWorld } from './goal-human-floor'

export interface Last100Task {
  id: number
  game: number
  line: string
  labelsFile: string
  tail: number
  every?: number
  over?: Record<string, number | boolean>
  /** 只对这一局收逐拍轨迹。 */
  trace?: boolean
}

export interface Phase {
  sig: string
  ticks: number
  kills: number
  baseDmg: number
  hpDmg: number
  shots: number
  /** 本段真正按住开火的拍数（人类 = 输入 fire；规则 = `stats.firingTicks`）。 */
  fticks: number
  /** 本段「想动」的拍数（人类 = 有移动输入；规则 = `player.moving`）。 */
  mticks: number
  /** 本段敌车被命中的次数 / 伤害（`enemy_hit` 事件，两臂同口径）。 */
  hits: number
  hitDmg: number
  /** 本段打砖的**子弹数**（`terrain_destroyed` by player，按 bulletId 去重）。 */
  bshots: number
  /** 本段「有敌但算不出射击解」的拍数（规则 = `blockedNoSolution` 增量；人类无此口径 = 0）。 */
  nst: number
  /** 本段枪口就绪的拍数（规则 = `readyTicks` 增量；人类无此口径 = 0）。 */
  rst: number
  /** 本段离最近活敌的曼哈顿格距（均值）。 */
  near: number
  dBase: number
}

export interface Last100Row {
  game: number
  frames: number
  start: number
  tail: number
  aliveAtStart: number
  enemiesLeftAtStart: number
  baseHpAtStart: number
  playerHpAtStart: number
  playerDBaseAtStart: number
  /** 注入的人类目标集（类型名），以及执行器是否留住了一个目标。 */
  injectedSig: string
  injectedKept: boolean
  injectedActive: string
  hWin: boolean
  hBaseDead: boolean
  hDead: boolean
  hTicks: number
  hKills: number
  hBaseHpEnd: number
  hHpEnd: number
  rWin: boolean
  rBaseDead: boolean
  rDead: boolean
  rEndState: string
  rTicks: number
  rKills: number
  rBaseHp: number
  rHp: number
  rDeaths: number
  /** 同人类拍的规则读数（前 `hTicks` 拍）：结局与阶段都在同一时间窗里比。 */
  rKillsH: number
  rBaseHpAtHumanEnd: number
  rHpAtHumanEnd: number
  rStateAtHumanEnd: string
  rPhasesH: Phase[]
  /** 人类臂终局那一刻规则臂是否已经结束（公平性读数：规则多打了多少拍）。 */
  rEndedAtHumanEnd: boolean
  hPhases: Phase[]
  rPhases: Phase[]
  /** 按敌种：命中次数 / 伤害 / 击杀（`enemy_hit.targetKind` 与 `tank_destroyed.tank.kind`，两臂同口径）。 */
  hKinds: Record<string, { hits: number; dmg: number; kills: number }>
  rKinds: Record<string, { hits: number; dmg: number; kills: number }>
  /** 玩家子弹去向：击敌 / 打砖 / 对消 / 未命中（存活到窗口结束或出界）。 */
  hFate: { fired: number; hit: number; brick: number; cancel: number; expire: number }
  rFate: { fired: number; hit: number; brick: number; cancel: number; expire: number }
  /** 规则臂发射方向计数（诊断：转向拍开火方向）。 */
  rDirs: Record<string, number>
  /** 逐 tick 目标集一致率（只在人类标签有值的拍上比较）。 */
  agreeSet: number
  agreePrimary: number
  cmpTicks: number
  rShots: number
  rShootTicks: number
  rInjects: number
  rReplans: number
  /** 规则臂在注入后第一次自己改目标集的拍（k；-1 = 一直到终局没改）。 */
  firstSwitchK: number
  hDBase: number
  rDBase: number
  hFirstBaseHit: number
  rFirstBaseHit: number
  trace?: string[]
}

export function sigOfTypes(types: number[]): string {
  if (types.length === 0) return 'HOLD'
  const uniq = [...new Set(types)].sort((a, b) => a - b)
  return uniq.map((t) => TYPE_NAMES[t] ?? `T${t}`).join('+')
}

function mappedTypes(labels: readonly GoalLabel[]): number[] {
  const out: number[] = []
  for (const l of labels) {
    const g = V2_TO_GOAL[l.type]
    if (g !== undefined && !out.includes(g)) out.push(g)
  }
  return out.sort((a, b) => a - b)
}

/**
 * 注入前归一：v2 SHOOT 标签是**狙击位置**（用户口径，执行器 SHOOT 也只收位置目标），
 * 但 `buildGoalsFromLabels` 把 SHOOT 当实体目标映射（旧口径）。接管时不改共用映射器，
 * 只在本工具把 SHOOT 改成「玩家当前格」的位置目标；否则执行器当场弹槽（202 局里 2 局）。
 */
function normalizeInjected(
  world: World,
  goals: readonly GoalTokenLike[],
  labels: readonly GoalLabel[],
): GoalTokenLike[] {
  const p = world.player
  const out: GoalTokenLike[] = []
  let hasShoot = false
  for (const g of goals) {
    if (g.type === GOAL_SHOOT) {
      hasShoot = true
      continue
    }
    out.push(g)
  }
  // 原标签里有 SHOOT（含 matchKey=0 的「压走廊」标签，映射器会判 unmappable）
  // ⇒ 注入一个「玩家当前格」的位置目标。
  if (p && (hasShoot || labels.some((l) => V2_TO_GOAL[l.type] === GOAL_SHOOT))) {
    const c = tankCell(p)
    out.unshift({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: c.col + 25 * c.row })
  }
  return out
}

function goalsSig(goals: readonly GoalTokenLike[]): string {
  return sigOfTypes(goals.map((g) => g.type))
}

function primaryOf(sig: string): string {
  const i = sig.indexOf('+')
  return i < 0 ? sig : sig.slice(0, i)
}

interface HumanLabels {
  /** 逐拍签名（已做空标签/FREEZE 沿用）。 */
  sigs: string[]
  /** 逐拍主目标敌 id（HUNT/SHOOT 标签的 targetEnemyId；无则 -1）。 */
  targetIds: Int32Array
  /** 接管拍为止最后一份非 FREEZE 标签（注入用）。 */
  inject: GoalLabel[]
  injectSig: string
}

function loadLabels(path: string, frames: number, start: number): HumanLabels | null {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const sigs = Array.from({ length: frames + 2 }, () => '')
  const targetIds = new Int32Array(frames + 2).fill(-1)
  let prev = 'HOLD'
  let prevTarget = -1
  let inject: GoalLabel[] = []
  let injectSig = 'HOLD'
  for (const line of text.split(/\r?\n/)) {
    if (line.length < 10) continue
    let rec: {
      tick?: number
      labels?: Array<{
        type?: number
        typeName?: string
        targetCol?: number
        targetRow?: number
        meta?: Record<string, number | string | boolean>
      }>
    }
    try {
      rec = JSON.parse(line) as typeof rec
    } catch {
      continue
    }
    if (typeof rec.tick !== 'number' || !Array.isArray(rec.labels)) continue
    const labels: GoalLabel[] = []
    for (const l of rec.labels) {
      if (typeof l.type !== 'number') continue
      labels.push({
        type: l.type,
        typeName: l.typeName,
        targetCol: l.targetCol ?? 0,
        targetRow: l.targetRow ?? 0,
        meta: l.meta,
      })
    }
    const types = mappedTypes(labels)
    if (types.length > 0) {
      prev = sigOfTypes(types)
      for (const l of labels) {
        const raw = l.meta?.targetEnemyId
        const id = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : -1
        if ((l.type === 7 || l.type === 6) && Number.isFinite(id) && id >= 0) {
          prevTarget = id
          break
        }
      }
      if (rec.tick <= start) {
        inject = labels
        injectSig = prev
      }
    }
    if (rec.tick >= 0 && rec.tick < sigs.length) {
      sigs[rec.tick] = prev
      targetIds[rec.tick] = prevTarget
    }
  }
  let last = 'HOLD'
  let lastTarget = -1
  for (let t = 0; t < sigs.length; t++) {
    if (!sigs[t]) sigs[t] = last
    last = sigs[t]!
    if (targetIds[t]! < 0) targetIds[t] = lastTarget
    lastTarget = targetIds[t]!
  }
  return { sigs, targetIds, inject, injectSig }
}

class PhaseRec {
  list: Phase[] = []
  private cur: Phase | null = null
  private dSum = 0
  private nearSum = 0
  private nearN = 0
  add(
    sig: string,
    d: {
      kills: number
      baseDmg: number
      hpDmg: number
      shots: number
      fticks: number
      mticks: number
      hits: number
      hitDmg: number
      bshots: number
      nst: number
      rst: number
      near: number
      dBase: number
    },
  ): void {
    if (!this.cur || this.cur.sig !== sig) {
      this.cur = {
        sig,
        ticks: 0,
        kills: 0,
        baseDmg: 0,
        hpDmg: 0,
        shots: 0,
        fticks: 0,
        mticks: 0,
        hits: 0,
        hitDmg: 0,
        bshots: 0,
        nst: 0,
        rst: 0,
        near: 0,
        dBase: 0,
      }
      this.list.push(this.cur)
      this.dSum = 0
      this.nearSum = 0
      this.nearN = 0
    }
    this.cur.ticks += 1
    this.cur.kills += d.kills
    this.cur.baseDmg += d.baseDmg
    this.cur.hpDmg += d.hpDmg
    this.cur.shots += d.shots
    this.cur.fticks += d.fticks
    this.cur.mticks += d.mticks
    this.cur.hits += d.hits
    this.cur.hitDmg += d.hitDmg
    this.cur.bshots += d.bshots
    this.cur.nst += d.nst
    this.cur.rst += d.rst
    this.dSum += d.dBase
    // 无活敌的拍（near=999）不进均值：否则「等刷新」的段会把平均距离拉到几十格。
    if (d.near < 999) {
      this.nearSum += d.near
      this.nearN += 1
    }
    this.cur.dBase = this.dSum / this.cur.ticks
    this.cur.near = this.nearN > 0 ? this.nearSum / this.nearN : 999
  }
}

function playerDBase(world: World): number {
  const p = world.player
  if (!p) return 0
  return Math.abs(Math.floor((p.x + 16) / 16) - 12) + Math.abs(Math.floor((p.y + 16) / 16) - 24)
}

function cellText(t: { x: number; y: number; w: number; h: number }): string {
  return `${Math.floor((t.x + t.w / 2) / 16)},${Math.floor((t.y + t.h / 2) / 16)}`
}

function aliveEnemies(world: World): number {
  let n = 0
  for (const t of world.allTanks) {
    if (t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0) n += 1
  }
  return n
}

/** 玩家到最近活敌的曼哈顿格距（无活敌 = 999）。 */
function nearestEnemyDist(world: World): number {
  const p = world.player
  if (!p) return 999
  const pc = { col: Math.floor((p.x + p.w / 2) / 16), row: Math.floor((p.y + p.h / 2) / 16) }
  let best = 999
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = Math.floor((t.x + t.w / 2) / 16)
    const r = Math.floor((t.y + t.h / 2) / 16)
    const d = Math.abs(c - pc.col) + Math.abs(r - pc.row)
    if (d < best) best = d
  }
  return best
}

export function runLast100(task: Last100Task): Last100Row | null {
  const parsed = parseReplayFile(task.line)
  if ('error' in parsed) return null
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const tail = Math.max(1, Math.floor(task.tail))
  if (frames <= tail + 2) return null
  const start = frames - tail
  const labels = loadLabels(task.labelsFile, frames, start)
  if (!labels) return null
  const budget = frames + 2400

  // ---- 人类臂：重放到 start 取快照，再继续播到终局（同一条 sim） ----
  const hw = setupWorld(replay)
  const hi = new ReplayInput(replay.frames)
  const hsim = new Simulation(hw, hi)
  hsim.input2 = hi.input2 ?? null
  let snap: ReturnType<typeof cloneWorld> | null = null
  let hDBaseSum = 0
  let hDBaseN = 0
  let hFirstBaseHit = -1
  let hKilled = 0
  let hPrevKilled = 0
  let hPrevBase = 0
  let hPrevHp = 0
  let aliveAtStart = -1
  let enemiesLeftAtStart = -1
  let baseHpAtStart = -1
  let playerHpAtStart = -1
  let playerDBaseAtStart = -1
  let injectGoals: GoalTokenLike[] = []
  let hTicks = 0
  const hPhases = new PhaseRec()
  const hKinds: Record<string, { hits: number; dmg: number; kills: number }> = {}
  const hFate = { fired: 0, hit: 0, brick: 0, cancel: 0, expire: 0 }
  /** 在飞的玩家弹 id（只统计窗口内发射的，用于「未命中」归因）。 */
  const hLive = new Set<number>()
  const bumpKind = (
    m: Record<string, { hits: number; dmg: number; kills: number }>,
    kind: string,
  ): { hits: number; dmg: number; kills: number } => {
    let e = m[kind]
    if (!e) {
      e = { hits: 0, dmg: 0, kills: 0 }
      m[kind] = e
    }
    return e
  }
  const trace: string[] = []
  for (hTicks = 1; hTicks <= budget; hTicks++) {
    const hMove = hi.getMoveDirection()
    const hFire = hi.isFiring()
    hsim.tick()
    let hShotsTick = 0
    let hHitsTick = 0
    let hDmgTick = 0
    const hBrickIds = new Set<number>()
    for (const ev of hw.consumeEvents()) {
      if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        hShotsTick += 1
        if (hTicks >= start) {
          hFate.fired += 1
          hLive.add(ev.bullet.id)
        }
      }
      if (ev.type === 'enemy_hit') {
        hHitsTick += 1
        hDmgTick += ev.damage
        if (hTicks >= start) {
          const k = bumpKind(hKinds, ev.targetKind)
          k.hits += 1
          k.dmg += ev.damage
          if (hLive.delete(ev.bulletId)) hFate.hit += 1
        }
      }
      if (
        hTicks >= start &&
        ev.type === 'tank_destroyed' &&
        ev.by === 'player' &&
        ev.tank.allegiance === 'enemy'
      ) {
        bumpKind(hKinds, ev.tank.kind).kills += 1
      }
      if (ev.type === 'terrain_destroyed' && ev.by === 'player' && ev.bulletId !== undefined) {
        hBrickIds.add(ev.bulletId)
        if (hLive.delete(ev.bulletId)) hFate.brick += 1
      }
      if (ev.type === 'bullet_cancelled') {
        if (hLive.delete(ev.aId)) hFate.cancel += 1
        if (hLive.delete(ev.bId)) hFate.cancel += 1
      }
    }
    hi.advance()
    if (hTicks === start) {
      aliveAtStart = aliveEnemies(hw)
      enemiesLeftAtStart = hw.enemiesRemaining
      baseHpAtStart = hw.baseHp
      playerHpAtStart = hw.player?.hp ?? -1
      playerDBaseAtStart = playerDBase(hw)
      snap = cloneWorld(hw)
      // 当时的人类目标集（用接管世界映射；世界与快照同拍）。
      const mapped = buildGoalsFromLabels(hw, labels.inject)
      injectGoals = normalizeInjected(hw, mapped.goals, labels.inject)
      hKilled = hw.enemiesTotal - hw.enemiesRemaining
      hPrevKilled = hKilled
      hPrevBase = hw.baseHp
      hPrevHp = hw.player?.hp ?? 0
    }
    if (hTicks >= start) {
      const p = hw.player
      const d = playerDBase(hw)
      hDBaseSum += d
      hDBaseN += 1
      if (hFirstBaseHit < 0 && hw.baseHp < baseHpAtStart) hFirstBaseHit = hTicks - start
      const killed = hw.enemiesTotal - hw.enemiesRemaining
      hPhases.add(labels.sigs[hTicks] ?? 'HOLD', {
        kills: killed - hPrevKilled,
        baseDmg: hPrevBase - hw.baseHp,
        hpDmg: hPrevHp - (p?.hp ?? 0),
        shots: hShotsTick,
        fticks: hFire ? 1 : 0,
        mticks: hMove ? 1 : 0,
        hits: hHitsTick,
        hitDmg: hDmgTick,
        bshots: hBrickIds.size,
        nst: 0,
        rst: 0,
        near: nearestEnemyDist(hw),
        dBase: d,
      })
      hPrevKilled = killed
      hPrevBase = hw.baseHp
      hPrevHp = p?.hp ?? 0
    }
    if (task.trace === true && hTicks >= start) {
      const enemies = hw.allTanks
        .filter((t) => t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0)
        .map((t) => `${t.id}@${cellText(t)}`)
        .join(' ')
      trace.push(
        `H k=${hTicks - start} p=${hw.player ? cellText(hw.player) : '-'} dir=${hw.player?.dir ?? '?'} mv=${hMove ?? '-'} fire=${hFire ? 1 : 0} hp=${hw.player?.hp ?? 0} base=${hw.baseHp} kill=${hw.enemiesTotal - hw.enemiesRemaining} goal=${labels.sigs[hTicks] ?? 'HOLD'} tgt=${labels.targetIds[hTicks] ?? -1} E=[${enemies}] q=${hw.enemiesRemaining}`,
      )
    }
    if (hw.state !== 'playing') break
  }
  if (!snap) return null
  const hWin = (hw.state as string) === 'stageclear'
  const hBaseDead = hw.tileMap.isBaseDestroyed()
  const hDead = !hw.player?.alive
  const hEndTicks = hTicks - start
  const hKills = enemiesLeftAtStart - hw.enemiesRemaining
  const hBaseHpEnd = hw.baseHp
  const hHpEnd = hw.player?.hp ?? 0

  // ---- 规则臂：同一快照，注入当时的人类目标集，之后自己重算 ----
  const w = setupWorld(replay)
  restoreWorld(w, snap)
  w.state = 'playing'
  const gameTask: GameTask = defaultGameTask(task.game, task.line)
  gameTask.ticks = budget
  if (task.over) Object.assign(gameTask, task.over)
  if (task.every) gameTask.every = task.every
  const every = gameTask.every
  const ctl: GoalController = makeCtl(w, gameTask)
  // 诊断：记录本拍是谁调了 `setMove`（含行号）；只在 TRACE_DUMP 时启用。
  let lastSetFrom = '-'
  if (DUMP.size > 0) {
    const c = ctl as unknown as { setMove: (d: string | null) => void }
    const orig = c.setMove.bind(ctl)
    c.setMove = (d: string | null) => {
      const st = new Error().stack?.split('\n')[2] ?? ''
      lastSetFrom = `${d ?? 'null'}@${st.trim().replace(/\(.*controller\.ts:/, 'ctl:')}`
      orig(d)
    }
  }
  const sim = new Simulation(w, ctl)
  /** 注入的人类目标集：执行器可能当场弹槽（诊断）。 */
  let injectedKept = false
  let injectedActive = 'HOLD'
  if (injectGoals.length > 0) {
    ctl.setGoals(injectGoals)
    injectedKept = ctl.activeGoal !== null
    injectedActive = ctl.activeGoal ? (TYPE_NAMES[ctl.activeGoal.type] ?? '?') : 'HOLD'
  }
  let ruleSig = injectGoals.length > 0 ? goalsSig(injectGoals) : 'HOLD'
  let lastSig = ''
  let lastDecision = 1
  let firstSwitchK = -1
  // 注入集就是目标层的第一份 `prev`：否则下一拍 `inferGoals` 看不到刚注入的 SHOOT/粘滞状态，
  // 会把它当成「没站过」，**接管 12 拍后即丢**（x202：人类站满 100 拍的 SHOOT 局被切成 HUNT）。
  let prevGoals: GoalTokenLike[] = injectGoals
  let lastDefendFrame = -1
  /** 上一次玩家真的打出子弹的拍（`world.fireDone` 增长时更新）：SHOOT 续约的 stale 门。 */
  let lastShotFrame = w.frame
  let fireDoneSeen = w.fireDone
  let agreeSet = 0
  let agreePrimary = 0
  let cmpTicks = 0
  let rDBaseSum = 0
  let rDBaseN = 0
  let rFirstBaseHit = -1
  let rShootTicks = 0
  let rInjects = injectGoals.length > 0 ? 1 : 0
  let rReplans = 0
  let rDeaths = 0
  let rKilled = w.enemiesTotal - w.enemiesRemaining
  let rPrevKilled = rKilled
  let rPrevBase = w.baseHp
  let rPrevHp = w.player?.hp ?? 0
  let rPrevFireTicks = ctl.stats.firingTicks
  let rEndedAtHumanEnd = false
  const rPhases = new PhaseRec()
  const rKinds: Record<string, { hits: number; dmg: number; kills: number }> = {}
  const rFate = { fired: 0, hit: 0, brick: 0, cancel: 0, expire: 0 }
  const rDirs: Record<string, number> = {}
  const rLive = new Set<number>()
  const rPhasesH = new PhaseRec()
  let rKillsH = 0
  let rBaseHpAtHumanEnd = w.baseHp
  let rHpAtHumanEnd = w.player?.hp ?? 0
  let rStateAtHumanEnd = 'playing'
  const baseHp0 = w.baseHp
  /** 连续「目标层有目标、执行器无目标」拍数：冻结恢复（见 `HOLD_REINJECT_TICKS`）。 */
  let holdRun = 0
  let k = 0
  for (k = 1; k <= budget; k++) {
    const t = start + k
    if (w.fireDone > fireDoneSeen) {
      fireDoneSeen = w.fireDone
      lastShotFrame = w.frame
    }
    const wantReplan = ctl.consumeReplan()
    if (k > 1 && (wantReplan || k - lastDecision >= every)) {
      const goals = inferGoals(w, {
        ...goalOptionsOf(gameTask),
        prev: prevGoals,
        lastDefendFrame,
        lastShotFrame,
      })
      for (let gi = 0; gi < goals.length; gi++) {
        const g = goals[gi]!
        if (g.defend === true || g.type === GOAL_DEFEND) {
          lastDefendFrame = w.frame
          break
        }
      }
      const sig = goals
        .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
        .join('|')
      const frozen = holdRun >= HOLD_REINJECT_TICKS
      if (goals.length > 0 && !ctl.baseFallbackActive && (sig !== lastSig || frozen)) {
        ctl.setGoals(goals)
        rInjects += 1
        lastDecision = k
        lastSig = sig
        holdRun = 0
      } else if (goals.length === 0) {
        lastSig = sig
      }
      if (wantReplan) rReplans += 1
      const types = [...new Set(goals.map((g) => g.type))].sort((a, b) => a - b)
      const newSig = sigOfTypes(types)
      if (firstSwitchK < 0 && newSig !== ruleSig) firstSwitchK = k
      ruleSig = newSig
      prevGoals = goals
    }
    const sPrev = {
      shots: ctl.stats.shots,
      blockedShots: ctl.stats.blockedShots,
      blockedNoSolution: ctl.stats.blockedNoSolution,
      blockedNoLane: ctl.stats.blockedNoLane,
      silentNoGoal: ctl.stats.silentNoGoal,
      readyTicks: ctl.stats.readyTicks,
      shootTicks: ctl.stats.shootTicks,
    }
    sim.tick()
    ctl.endFrame()
    holdRun = ctl.activeGoal === null ? holdRun + 1 : 0
    let rShotsTick = 0
    let rHitsTick = 0
    let rDmgTick = 0
    const rBrickIds = new Set<number>()
    for (const ev of w.consumeEvents()) {
      if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        rShotsTick += 1
        rFate.fired += 1
        rLive.add(ev.bullet.id)
        rDirs[ev.bullet.dir] = (rDirs[ev.bullet.dir] ?? 0) + 1
      }
      if (ev.type === 'enemy_hit') {
        rHitsTick += 1
        rDmgTick += ev.damage
        const k = bumpKind(rKinds, ev.targetKind)
        k.hits += 1
        k.dmg += ev.damage
        if (rLive.delete(ev.bulletId)) rFate.hit += 1
      }
      if (ev.type === 'tank_destroyed' && ev.by === 'player' && ev.tank.allegiance === 'enemy') {
        bumpKind(rKinds, ev.tank.kind).kills += 1
      }
      if (ev.type === 'terrain_destroyed' && ev.by === 'player' && ev.bulletId !== undefined) {
        rBrickIds.add(ev.bulletId)
        if (rLive.delete(ev.bulletId)) rFate.brick += 1
      }
      if (ev.type === 'bullet_cancelled') {
        if (rLive.delete(ev.aId)) rFate.cancel += 1
        if (rLive.delete(ev.bId)) rFate.cancel += 1
      }
      if (ev.type === 'tank_destroyed' && ev.tank.isPlayer && ev.by === 'enemy') rDeaths += 1
    }
    if (ctl.activeGoal?.type === GOAL_SHOOT) rShootTicks += 1
    const p = w.player
    const d = playerDBase(w)
    rDBaseSum += d
    rDBaseN += 1
    if (rFirstBaseHit < 0 && w.baseHp < baseHp0) rFirstBaseHit = k
    const killed = w.enemiesTotal - w.enemiesRemaining
    const hSig = labels.sigs[t]
    if (hSig !== undefined && t <= frames) {
      cmpTicks += 1
      if (hSig === ruleSig) agreeSet += 1
      if (primaryOf(hSig) === primaryOf(ruleSig)) agreePrimary += 1
    }
    const delta = {
      kills: killed - rPrevKilled,
      baseDmg: rPrevBase - w.baseHp,
      hpDmg: rPrevHp - (p?.hp ?? 0),
      shots: rShotsTick,
      fticks: ctl.stats.firingTicks - rPrevFireTicks,
      mticks: p?.moving ? 1 : 0,
      hits: rHitsTick,
      hitDmg: rDmgTick,
      bshots: rBrickIds.size,
      nst: ctl.stats.blockedNoSolution - sPrev.blockedNoSolution > 0 ? 1 : 0,
      rst: ctl.stats.readyTicks - sPrev.readyTicks > 0 ? 1 : 0,
      near: nearestEnemyDist(w),
      dBase: d,
    }
    rPhases.add(ruleSig, delta)
    if (k <= hEndTicks) rPhasesH.add(ruleSig, delta)
    if (k === hEndTicks) {
      rKillsH = enemiesLeftAtStart - w.enemiesRemaining
      rBaseHpAtHumanEnd = w.baseHp
      rHpAtHumanEnd = p?.hp ?? 0
      rStateAtHumanEnd = w.state as string
    }
    rPrevKilled = killed
    rPrevBase = w.baseHp
    rPrevHp = p?.hp ?? 0
    rPrevFireTicks = ctl.stats.firingTicks
    // `TRACE_ALL=1`：把规则臂的逐拍轨迹放到全程（默认只到人类终局 +120 拍）。
    // 末 300 拍的「最后一辆追到超时」类慢局必须看尾巴，默认窗口看不到。
    if (task.trace === true && (k <= hEndTicks + 120 || process.env.TRACE_ALL === '1')) {
      const enemies = w.allTanks
        .filter((t) => t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0)
        .map((t) => `${t.id}@${cellText(t)}[${t.x.toFixed(1)},${t.y.toFixed(1)}]/${t.dir}/${t.hp}`)
        .join(' ')
      const gc = ctl.activeGoalCell
      const s = ctl.stats
      const dbg = ctl as unknown as {
        moveDir: string | null
        carveCell: { col: number; row: number } | null
        detourCell: { col: number; row: number } | null
        path: string[]
        replanTimer: number
        stuck: number
      }
      const md = dbg.moveDir as 'up' | 'down' | 'left' | 'right' | null
      const st3 = p && md ? stepStatus(w, p, md)[0] : '-'
      const fr = p && md && frontIsBrick(w, p, md) ? 1 : 0
      const cv = dbg.carveCell
      const dt = dbg.detourCell
      const extra =
        ` xy=${p ? `${p.x.toFixed(1)},${p.y.toFixed(1)}` : '-'} mv=${md ?? '-'} f=${ctl.firing ? 1 : 0} st3=${st3} fr=${fr}` +
        ` pth=${dbg.path.slice(0, 3).join('')}/${dbg.path.length} pt=${dbg.replanTimer} stk=${dbg.stuck}` +
        ` cv=${cv ? `${cv.col},${cv.row}${isBrick(w, cv.row, cv.col) ? '*' : ''}` : '-'}` +
        ` dt=${dt ? `${dt.col},${dt.row}` : '-'}` +
        ` g=${ctl.goalCount}/${ctl.activeIndex} trk=${ctl.trackedEnemyId ?? '-'}` +
        ` gl=${ctl.goals.map((g) => `${g.type}:${g.targetKind ?? 1}:${g.trackId ?? '-'}:${g.matchKey ?? '-'}`).join(',')}` +
        ` sw=${ctl.stats.switches} inv=${ctl.stats.invalid} tg=${ctl.stats.targetGone} unr=${ctl.stats.unreachable}`
      if (p && DUMP.has(k)) {
        const dirs = ['up', 'down', 'left', 'right'] as const
        const cc = tankCell(p)
        const rows: string[] = []
        const r0 = Math.max(0, cc.row - 2)
        const r1 = Math.min(25, cc.row + 5)
        const q0 = Math.max(0, cc.col - 2)
        const q1 = Math.min(25, cc.col + 5)
        rows.push(
          `D k=${k} xy=${p.x.toFixed(2)},${p.y.toFixed(2)} cell=${cc.col},${cc.row} dir=${p.dir} set=${lastSetFrom}`,
        )
        rows.push(
          '  ' +
            dirs
              .map(
                (d) =>
                  `${d}:${stepStatus(w, p, d).toUpperCase()}${frontIsBrick(w, p, d) ? '+BR' : ''}${pixelStepBlocked(w, p, d) ? '+px' : ''}${tankBlockingStep(w, p, d) ? '+tank' : ''}`,
              )
              .join(' '),
        )
        for (let r = r0; r <= r1; r++) {
          const g = w.tileMap.grid[r]!
          let s = ''
          for (let c = q0; c <= q1; c++) {
            const t = g[c]!
            s +=
              t === 'brick'
                ? '##'
                : t === 'steel'
                  ? 'XX'
                  : t === 'water'
                    ? '~~'
                    : t === 'base'
                      ? 'BB'
                      : '..'
            s += r === cc.row && c === cc.col ? '<' : ' '
          }
          rows.push(`  ${String(r).padStart(2)} ${s}`)
        }
        rows.push(`  cols ${q0}..${q1}`)
        const gc2 = ctl.activeGoalCell
        const fp1 = gc2
          ? findPath(w.tileMap, cc, { col: gc2.col, row: gc2.row }, { breakBrick: true })
          : null
        const fp2 = gc2 ? findPath(w.tileMap, cc, { col: gc2.col, row: gc2.row }, {}) : null
        const st1 = fp1 && fp1.length > 0 ? stepStatus(w, p, fp1[0]!) : '-'
        rows.push(
          `  fp breakBrick=${fp1 ? `${fp1.length}:${fp1.slice(0, 4).join('')} first=${st1}` : 'null'}` +
            ` walk=${fp2 ? `${fp2.length}:${fp2.slice(0, 4).join('')}` : 'null'}`,
        )
        trace.push(...rows)
      }
      trace.push(
        `R k=${k} p=${p ? cellText(p) : '-'} dir=${p?.dir ?? '?'} hp=${p?.hp ?? 0} base=${w.baseHp} kill=${killed} goal=${ruleSig} act=${ctl.activeGoal ? (TYPE_NAMES[ctl.activeGoal.type] ?? '?') : 'HOLD'}:${ctl.activeGoal?.trackId ?? -1} cell=${gc ? `${gc.col},${gc.row}` : '-'}${extra} shots=${s.shots}(+${s.shots - sPrev.shots}) bs=+${s.blockedShots - sPrev.blockedShots} bns=+${s.blockedNoSolution - sPrev.blockedNoSolution} bnl=+${s.blockedNoLane - sPrev.blockedNoLane} sng=+${s.silentNoGoal - sPrev.silentNoGoal} rdy=+${s.readyTicks - sPrev.readyTicks} st=+${s.shootTicks - sPrev.shootTicks} E=[${enemies}] q=${w.enemiesRemaining}`,
      )
    }
    if ((w.state as string) !== 'playing') break
  }
  rEndedAtHumanEnd = (w.state as string) !== 'playing' && k <= hEndTicks
  if (k < hEndTicks) {
    rKillsH = enemiesLeftAtStart - w.enemiesRemaining
    rBaseHpAtHumanEnd = w.baseHp
    rHpAtHumanEnd = w.player?.hp ?? 0
    rStateAtHumanEnd = w.state as string
  }
  return {
    game: task.game,
    frames,
    start,
    tail,
    aliveAtStart,
    enemiesLeftAtStart,
    baseHpAtStart,
    playerHpAtStart,
    playerDBaseAtStart,
    injectedSig: labels.injectSig,
    injectedKept,
    injectedActive,
    hWin,
    hBaseDead,
    hDead,
    hTicks: hEndTicks,
    hKills,
    hBaseHpEnd,
    hHpEnd,
    rWin: (w.state as string) === 'stageclear',
    rBaseDead: w.tileMap.isBaseDestroyed(),
    rDead: !w.player?.alive,
    rEndState: w.state as string,
    rTicks: k,
    rKills: enemiesLeftAtStart - w.enemiesRemaining,
    rBaseHp: w.baseHp,
    rHp: w.player?.hp ?? 0,
    rDeaths,
    rEndedAtHumanEnd,
    rKillsH,
    rBaseHpAtHumanEnd,
    rHpAtHumanEnd,
    rStateAtHumanEnd,
    hPhases: hPhases.list,
    rPhases: rPhases.list,
    hKinds,
    rKinds,
    hFate: { ...hFate, expire: hLive.size },
    rFate: { ...rFate, expire: rLive.size },
    rDirs,
    rPhasesH: rPhasesH.list,
    agreeSet,
    agreePrimary,
    cmpTicks,
    rShots: ctl.stats.shots,
    rShootTicks,
    rInjects,
    rReplans,
    firstSwitchK,
    hDBase: hDBaseSum / Math.max(1, hDBaseN),
    rDBase: rDBaseSum / Math.max(1, rDBaseN),
    hFirstBaseHit,
    rFirstBaseHit,
    trace: task.trace === true ? trace : undefined,
  }
}

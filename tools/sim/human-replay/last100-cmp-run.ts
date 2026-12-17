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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import type { Tank } from '../../../src/types'
import {
  GOAL_DEFEND,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalController,
  type GoalTokenLike,
} from '../../../src/ai/rule'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import { basePressure } from '../../../src/ai/rule/goal-shoot'
import { muzzleOf } from '../../../src/ai/rule/lead'
import { shootClassAt } from '../../../src/ai/rule/lead'
import { laneAhead } from '../../../src/ai/rule/seal'
import { cellShootsBase } from '../../../src/ai/rule/base-threat'
import { HOLD_REINJECT_TICKS } from '../../../src/ai/rule/tuning'
import { interceptTickAt } from '../../../src/ai/rule/aim'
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
import { InputRecorder } from '../../../src/replay/InputRecorder'
import { TICK_MS } from '../../../src/constants'
import { serializeReplayFile } from '../../../src/replay/file'
import type { WorldSnapshot } from '../../../src/snapshot/types'

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex')
}

/**
 * 批量导出录像的筛选口径（按两臂结局）：
 *   worse = 人类赢、规则没赢（接管转负，缺省）；better = 规则赢、人类没赢；all = 全部。
 */
export type ReplayFilter = 'worse' | 'better' | 'all'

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
  /** 把规则臂从接管点起的输入录制成本游戏 .replay 文件（单局模式，精确路径）。 */
  replayOut?: string
  /** 批量模式：命中的局导出到该目录，文件名 `g<game>-t<tail>-rule-takeoff.replay`。 */
  replayDir?: string
  /** 批量模式的结局筛选，缺省 `worse`。 */
  replayFilter?: ReplayFilter
  /** 人类臂产物缓存目录（每局一个 JSON；key = 录像行/标签/tail 的哈希）。 */
  humanCacheDir?: string
}

/**
 * 人类臂产物（一次仿真产出、可按 `tail` 对应窗口复用的全部 h 侧读数）。
 * 录像确定 ⇒ 同一 (line, labels, tail) 下这些值恒定，可整体缓存。
 */
interface HumanArmCache {
  frames: number
  start: number
  snap: WorldSnapshot
  aliveAtStart: number
  enemiesLeftAtStart: number
  baseHpAtStart: number
  playerHpAtStart: number
  playerDBaseAtStart: number
  injectGoals: GoalTokenLike[]
  hWin: boolean
  hBaseDead: boolean
  hDead: boolean
  hTicks: number
  hKills: number
  hBaseHpEnd: number
  hHpEnd: number
  hFirstBaseHit: number
  hPhases: Phase[]
  hRows: number[]
  hKinds: Record<string, { hits: number; dmg: number; kills: number }>
  hFate: { fired: number; hit: number; brick: number; cancel: number; expire: number }
  hPickups: Record<string, number>
  hPickStock: Record<string, number>
  hPickupEnemies: number
  hSpawns: Record<string, number>
  hHitSeq: HitSeqRow
  hEng: EngRow
  hDBase: number
}

/** 缓存文件（含 key，便于失效判定）。 */
interface HumanCacheFile {
  key: { line: string; labels: string; tail: number }
  value: HumanArmCache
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

/** 命中目标序列（「同一辆车连续命中 vs 换车」）：两臂同口径，只统计玩家子弹的 `enemy_hit`。 */
export interface HitSeqRow {
  hits: number
  /** 连续同目标「段」数（一次换车 = 新段）。 */
  runs: number
  /** 长度 1 的段数（打一枪就换车）。 */
  single: number
  /** 命中一辆**之前打过**的车（打散指标：不是新目标，也不是上一发那辆）。 */
  reentry: number
  /** 玩家子弹击杀数（`tank_destroyed(by=player)`，不含炸弹）。 */
  kills: number
  /** 每辆被击杀车在窗口内挨的命中数之和 / 计数（平均要几枪才杀）。 */
  hitsAtKillSum: number
  hitsAtKillN: number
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
  /** 首次清场（敌人归零）的拍；-1 = 没清场。 */
  rClearK: number
  /** 到清场为止的总拍 / 其中 PICKUP 拍（与人类 700 拍窗口同口径）。 */
  rPreClear: number
  rPrePickup: number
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
  /** TEMP(行直方图诊断)：两臂玩家所在行（26 行）× 拍数，接管窗口内。 */
  hRows?: number[]
  rRows?: number[]
  /** 按敌种：命中次数 / 伤害 / 击杀（`enemy_hit.targetKind` 与 `tank_destroyed.tank.kind`，两臂同口径）。 */
  hKinds: Record<string, { hits: number; dmg: number; kills: number }>
  rKinds: Record<string, { hits: number; dmg: number; kills: number }>
  /** 玩家子弹去向：击敌 / 打砖 / 对消 / 未命中（存活到窗口结束或出界）。 */
  hFate: { fired: number; hit: number; brick: number; cancel: number; expire: number }
  rFate: { fired: number; hit: number; brick: number; cancel: number; expire: number }
  /** 窗口内拾取的道具（按类型计数，**含接管时已在场的库存**；两臂同口径）。 */
  hPickups: Record<string, number>
  rPickups: Record<string, number>
  /** 其中「接管时已在场」的库存拾取：`hPickups − hPickStock` = 窗口内掉落且被吃掉。 */
  hPickStock: Record<string, number>
  rPickStock: Record<string, number>
  /** 拾取那一刻的活敌数之和（除以拾取数 = 平均「几个敌人时去拿道具」）。 */
  hPickupEnemies: number
  rPickupEnemies: number
  /** 窗口内**掉落**的道具（按类型；拾取 = 供应 × 选择，用来分离「没得捡」与「不去捡」）。
   *  同拍掉落即被吃的道具用拾取事件补记（扫描时已 `alive=false`，看不到）。 */
  hSpawns: Record<string, number>
  rSpawns: Record<string, number>
  /** 命中目标序列（同目标连击 / 换车），见 `HitSeqRow`。 */
  hHitSeq: HitSeqRow
  rHitSeq: HitSeqRow
  /** 接敌段火线保持率，见 `EngRow`。 */
  hEng: EngRow
  rEng: EngRow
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
  /** 本局规则臂录像的导出路径（单文件模式或批量模式命中时非空）。 */
  replayFile?: string
  /** 人类臂产物是否命中缓存（跳过了人类臂仿真）。 */
  hCached?: boolean
  trace?: string[]
}

/** 「值不值得绕路」诊断用的高价值道具（与 `goal-pickup.ts::HIGH_VALUE_PICKUPS` 同集）。 */
const HV_PICKUPS = new Set(['bomb', 'emp', 'freeze'])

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
  /** 标签文件内容哈希（人类臂缓存 key 的一部分：标签变 ⇒ 产物失效）。 */
  sha: string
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
  return { sigs, targetIds, inject, injectSig, sha: sha256(text) }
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

/** 命中序列的累加器（`HitSeqRow` + 内部游标）。 */
interface HitSeqState extends HitSeqRow {
  last: number
  runLen: number
  hitsOn: Map<number, number>
}

function newHitSeq(): HitSeqState {
  return {
    hits: 0,
    runs: 0,
    single: 0,
    reentry: 0,
    kills: 0,
    hitsAtKillSum: 0,
    hitsAtKillN: 0,
    last: -1,
    runLen: 0,
    hitsOn: new Map(),
  }
}

function hitSeqHit(s: HitSeqState, id: number): void {
  if (id !== s.last) {
    if (s.runLen === 1) s.single += 1
    s.runs += 1
    s.runLen = 0
    // 「打散」：换到的这辆车之前已经被打过（不是新目标、也不是上一发那辆）。
    if ((s.hitsOn.get(id) ?? 0) > 0) s.reentry += 1
  }
  s.last = id
  s.runLen += 1
  s.hits += 1
  s.hitsOn.set(id, (s.hitsOn.get(id) ?? 0) + 1)
}

function hitSeqKill(s: HitSeqState, id: number): void {
  s.kills += 1
  s.hitsAtKillSum += s.hitsOn.get(id) ?? 0
  s.hitsAtKillN += 1
}

/** 收尾：把最后一段也算进 `single`，并去掉内部游标。 */
function hitSeqOut(s: HitSeqState): HitSeqRow {
  if (s.runLen === 1) s.single += 1
  const { last: _l, runLen: _r, hitsOn: _h, ...rest } = s
  return rest
}

/**
 * 接敌段火线保持率：每拍数「4 向里有几个方向**现在**能打中当前目标」（冻结解，与执行器
 * `tryDirectFire` 同口径）。用来区分丢线是**站位抖动**（玩家这一拍挪了格）还是**敌车转向**。
 * 「接敌」= 最近 120 拍还命中过的那辆车（`lastHit`），它死了/超时就结束。
 */
export interface EngRow {
  ticks: number
  /** 有 ≥1 个可打方向的拍数。 */
  line: number
  /** 0 向可打的拍数（丢线）。 */
  zero: number
  /** 丢线且玩家这一拍挪了格。 */
  lostMove: number
  /** 丢线且玩家原地不动。 */
  lostStill: number
  /** 丢线且敌车朝向变了（可与玩家移动重叠）。 */
  enemyTurn: number
  /** 丢线但几何上仍与敌车同行/同列（±2px）⇒ 被地形挡。 */
  alignedBlocked: number
  /** 接敌段里「这一拍在动」且朝向变了的次数（站位抖动指标）。 */
  dirChanges: number
  /** 其中 180° 反向（来回摆）。 */
  dirReversals: number
  /** `dirs=0..4` 的拍数分布。 */
  dirs: [number, number, number, number, number]
}

const OPPOSITE_DIR: Record<string, string> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
}

interface EngState extends EngRow {
  target: number
  lastHit: number
  prevX: number
  prevY: number
  prevEnemyDir: string
  prevPlayerDir: string
}

function newEng(): EngState {
  return {
    ticks: 0,
    line: 0,
    zero: 0,
    lostMove: 0,
    lostStill: 0,
    enemyTurn: 0,
    alignedBlocked: 0,
    dirChanges: 0,
    dirReversals: 0,
    dirs: [0, 0, 0, 0, 0],
    target: -1,
    lastHit: -999,
    prevX: NaN,
    prevY: NaN,
    prevEnemyDir: '',
    prevPlayerDir: '',
  }
}

const ENG_DIRS = ['up', 'down', 'left', 'right'] as const

/** 每拍采样一次（只读）。`tick` 用窗口相对拍（与 `lastHit` 同口径）。 */
function engObserve(s: EngState, world: World, tick: number): void {
  const p = world.player
  if (!p || s.target < 0) return
  let enemy: Tank | null = null
  for (const t of world.allTanks) {
    if (t.id === s.target && t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0) {
      enemy = t
      break
    }
  }
  if (!enemy || tick - s.lastHit > 120) {
    s.target = -1
    // 清基准：旧目标留下的位置/朝向不能带到下一次接敌——否则首拍几乎必然被
    // 误记为「在动」，还可能多计换向与敌转向（换目标越频繁偏差越大）。
    s.prevX = NaN
    s.prevY = NaN
    s.prevEnemyDir = ''
    s.prevPlayerDir = ''
    return
  }
  const pcx = p.x + p.w / 2
  const pcy = p.y + p.h / 2
  let n = 0
  for (const dir of ENG_DIRS) {
    if (interceptTickAt(world, pcx, pcy, p.bulletSpeed, enemy, dir, true) >= 0) n += 1
  }
  if (Number.isNaN(s.prevX)) {
    s.prevX = p.x
    s.prevY = p.y
    s.prevEnemyDir = enemy.dir
    s.prevPlayerDir = p.dir
    return
  }
  // 「这一拍在动」用**像素位移**判定：坦克 1.1px/拍，格坐标 ~15 拍才变一次。
  const moved = Math.abs(p.x - s.prevX) > 0.01 || Math.abs(p.y - s.prevY) > 0.01
  const turned = enemy.dir !== s.prevEnemyDir
  if (moved && s.prevPlayerDir !== '' && p.dir !== s.prevPlayerDir) {
    s.dirChanges += 1
    if (OPPOSITE_DIR[s.prevPlayerDir] === p.dir) s.dirReversals += 1
  }
  s.prevPlayerDir = p.dir
  s.ticks += 1
  s.dirs[n] += 1
  if (n > 0) s.line += 1
  else {
    s.zero += 1
    if (moved) s.lostMove += 1
    else s.lostStill += 1
    if (turned) s.enemyTurn += 1
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    if (Math.abs(pcx - ecx) <= enemy.w / 2 + 2 || Math.abs(pcy - ecy) <= enemy.h / 2 + 2) {
      s.alignedBlocked += 1
    }
  }
  s.prevX = p.x
  s.prevY = p.y
  s.prevEnemyDir = enemy.dir
}

function engOut(s: EngState): EngRow {
  const {
    target: _t,
    lastHit: _l,
    prevX: _x,
    prevY: _y,
    prevEnemyDir: _d,
    prevPlayerDir: _p,
    ...rest
  } = s
  return rest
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

  // ---- 人类臂：重放到 start 取快照，再继续播到终局（同一条 sim）----
  // 录像确定 ⇒ 同一 (line, labels, tail) 的人类臂产物恒定，可缓存整体复用（`--human-cache`）。
  const lineSha = sha256(task.line)
  // 文件名带 tail：不同接管窗口的缓存共存；key 仍全量校验（line/labels/tail）。
  const armCachePath = task.humanCacheDir
    ? join(task.humanCacheDir, `g${task.game}-t${tail}.json`)
    : undefined
  let cachedArm: HumanArmCache | null = null
  if (armCachePath && existsSync(armCachePath)) {
    try {
      const c = JSON.parse(readFileSync(armCachePath, 'utf8')) as HumanCacheFile
      if (
        c.key.line === lineSha &&
        c.key.labels === labels.sha &&
        c.key.tail === tail &&
        c.value.start === start
      ) {
        cachedArm = c.value
      }
    } catch {
      cachedArm = null
    }
  }
  /** 人类臂产物（命中缓存或本次仿真）；行构造统一读这里。 */
  let arm: HumanArmCache
  let hCached = false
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
  let snap: WorldSnapshot | null = null
  let injectGoals: GoalTokenLike[] = []
  let aliveAtStart = -1
  let enemiesLeftAtStart = -1
  let baseHpAtStart = -1
  let playerHpAtStart = -1
  let playerDBaseAtStart = -1
  let hWin = false
  let hBaseDead = false
  let hDead = false
  let hEndTicks = 0
  let hKills = 0
  let hBaseHpEnd = 0
  let hHpEnd = 0
  const trace: string[] = []

  if (cachedArm) {
    hCached = true
    arm = cachedArm
    snap = cachedArm.snap
    injectGoals = cachedArm.injectGoals
    aliveAtStart = cachedArm.aliveAtStart
    enemiesLeftAtStart = cachedArm.enemiesLeftAtStart
    baseHpAtStart = cachedArm.baseHpAtStart
    playerHpAtStart = cachedArm.playerHpAtStart
    playerDBaseAtStart = cachedArm.playerDBaseAtStart
    hWin = cachedArm.hWin
    hBaseDead = cachedArm.hBaseDead
    hDead = cachedArm.hDead
    hEndTicks = cachedArm.hTicks
    hKills = cachedArm.hKills
    hBaseHpEnd = cachedArm.hBaseHpEnd
    hHpEnd = cachedArm.hHpEnd
  } else {
    const hw = setupWorld(replay)
    const hi = new ReplayInput(replay.frames)
    const hsim = new Simulation(hw, hi)
    hsim.input2 = hi.input2 ?? null
    let hDBaseSum = 0
    let hDBaseN = 0
    let hFirstBaseHit = -1
    let hKilled = 0
    let hPrevKilled = 0
    let hPrevBase = 0
    let hPrevHp = 0
    let hTicks = 0
    const hPhases = new PhaseRec()
    const hKinds: Record<string, { hits: number; dmg: number; kills: number }> = {}
    const hFate = { fired: 0, hit: 0, brick: 0, cancel: 0, expire: 0 }
    const hSeq = newHitSeq()
    const hEng = newEng()
    const hPickups: Record<string, number> = {}
    const hPickStock: Record<string, number> = {}
    let hPickupEnemies = 0
    const hSpawns: Record<string, number> = {}
    const hSpawnSeen = new Set<number>()
    /** 接管时已在场的道具 id：拾取时用来拆「库存」与「窗口内掉落」。 */
    const hInitIds = new Set<number>()
    /** 在飞的玩家弹 id（只统计窗口内发射的，用于「未命中」归因）。 */
    const hLive = new Set<number>()
    const hRow: number[] = Array.from({ length: 26 }, () => 0)
    /** 最后一个**真的推进过**的拍：`for` 结束后 `hTicks = budget+1`，不能拿它算窗口。 */
    let hLast = start
    for (hTicks = 1; hTicks <= budget; hTicks++) {
      const hMove = hi.getMoveDirection()
      const hFire = hi.isFiring()
      // 拾取事件在引擎里是「先结算道具、再发事件」（炸弹会先把敌人杀光），
      // 所以「拾取时的活敌数」必须取本拍推进**之前**的值。
      const hAliveBefore = aliveEnemies(hw)
      hsim.tick()
      if (hTicks > start && hw.player?.alive) {
        const hr = tankCell(hw.player).row
        if (hr >= 0 && hr < 26) hRow[hr]! += 1
      }
      let hShotsTick = 0
      let hHitsTick = 0
      let hDmgTick = 0
      const hBrickIds = new Set<number>()
      for (const ev of hw.consumeEvents()) {
        if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
          hShotsTick += 1
          if (hTicks > start) {
            hFate.fired += 1
            hLive.add(ev.bullet.id)
          }
        }
        if (ev.type === 'enemy_hit') {
          hHitsTick += 1
          hDmgTick += ev.damage
          if (hTicks > start) {
            const k = bumpKind(hKinds, ev.targetKind)
            k.hits += 1
            k.dmg += ev.damage
            hitSeqHit(hSeq, ev.targetId)
            hEng.target = ev.targetId
            hEng.lastHit = hTicks - start
            if (hLive.delete(ev.bulletId)) hFate.hit += 1
          }
        }
        if (
          hTicks > start &&
          ev.type === 'tank_destroyed' &&
          ev.by === 'player' &&
          ev.tank.allegiance === 'enemy'
        ) {
          bumpKind(hKinds, ev.tank.kind).kills += 1
          hitSeqKill(hSeq, ev.tank.id)
        }
        if (ev.type === 'terrain_destroyed' && ev.by === 'player' && ev.bulletId !== undefined) {
          hBrickIds.add(ev.bulletId)
          if (hLive.delete(ev.bulletId)) hFate.brick += 1
        }
        if (ev.type === 'bullet_cancelled') {
          if (hLive.delete(ev.aId)) hFate.cancel += 1
          if (hLive.delete(ev.bId)) hFate.cancel += 1
        }
        if (hTicks > start && ev.type === 'powerup_collected') {
          const id = ev.id
          const stock = id !== undefined && hInitIds.has(id)
          // 同拍掉落即被吃：扫描时已 alive=false ⇒ 供应侧漏计。用拾取事件的 id 补记。
          if (id !== undefined && !stock && !hSpawnSeen.has(id)) {
            hSpawnSeen.add(id)
            hSpawns[ev.powerUp] = (hSpawns[ev.powerUp] ?? 0) + 1
          }
          const bucket = stock ? hPickStock : hPickups
          bucket[ev.powerUp] = (bucket[ev.powerUp] ?? 0) + 1
          // 「值不值得绕路」的依据：**高价值道具**（炸弹/EMP/冻结）拾取时的活敌数
          // （取本拍推进前的值：炸弹会先把敌人杀光再发事件）。
          if (HV_PICKUPS.has(ev.powerUp)) hPickupEnemies += hAliveBefore
        }
      }
      hi.advance()
      if (hTicks === start) {
        // 窗口开始时已经在场的道具不算「窗口内掉落」：先登记 id（库存拾取单独计）。
        for (const pu of hw.powerUps) {
          hSpawnSeen.add(pu.id)
          hInitIds.add(pu.id)
        }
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
      // 窗口内新掉落的道具（掉落 = 击杀产物，用来分离「没得捡」与「不去捡」）。
      for (const pu of hw.powerUps) {
        if (!pu.alive || hSpawnSeen.has(pu.id)) continue
        hSpawnSeen.add(pu.id)
        if (hTicks > start) hSpawns[pu.type] = (hSpawns[pu.type] ?? 0) + 1
      }
      if (hTicks > start) {
        engObserve(hEng, hw, hTicks - start)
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
      if (task.trace === true && hTicks > start) {
        const enemies = hw.allTanks
          .filter((t) => t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0)
          .map((t) => `${t.id}@${cellText(t)}`)
          .join(' ')
        trace.push(
          `H k=${hTicks - start} p=${hw.player ? cellText(hw.player) : '-'} dir=${hw.player?.dir ?? '?'} mv=${hMove ?? '-'} fire=${hFire ? 1 : 0} hp=${hw.player?.hp ?? 0} base=${hw.baseHp} kill=${hw.enemiesTotal - hw.enemiesRemaining} goal=${labels.sigs[hTicks] ?? 'HOLD'} tgt=${labels.targetIds[hTicks] ?? -1} E=[${enemies}] q=${hw.enemiesRemaining}`,
        )
        if (process.env.TRACE_BULLETS === '1') {
          const bp = hw.tileMap.getBasePos()
          if (bp) {
            const bc = Math.floor(bp.x / 16)
            const br = Math.floor(bp.y / 16)
            const cellOf = (e: { x: number; y: number }) =>
              `${Math.floor(e.x / 16)},${Math.floor(e.y / 16)}`
            const eb = hw.bullets
              .filter(
                (b) =>
                  b.alive &&
                  !b.isPlayer &&
                  Math.abs(Math.floor(b.x / 16) - bc) <= 2 &&
                  Math.abs(Math.floor(b.y / 16) - br) <= 2,
              )
              .map((b) => `E${b.id}[o${b.ownerId}]@${cellOf(b)}`)
              .join(' ')
            const pb = hw.bullets
              .filter((b) => b.alive && b.isPlayer)
              .map((b) => `P${b.id}@${cellOf(b)}`)
              .join(' ')
            trace.push(`  B k=${hTicks - start} base@${bc},${br} enemy=[${eb}] player=[${pb}]`)
          }
        }
      }
      hLast = hTicks
      if (hw.state !== 'playing') break
    }
    if (!snap) return null
    hWin = (hw.state as string) === 'stageclear'
    hBaseDead = hw.tileMap.isBaseDestroyed()
    hDead = !hw.player?.alive
    // 人类窗口 = **[start+1, hLast]**。`hTicks === start` 那一拍的输入是接管的**上一拍**，
    // 快照已经包含它；把它计入会让人类臂比规则臂多一拍（边界错位）。
    hEndTicks = hLast - start
    hKills = enemiesLeftAtStart - hw.enemiesRemaining
    hBaseHpEnd = hw.baseHp
    hHpEnd = hw.player?.hp ?? 0
    arm = {
      frames,
      start,
      snap,
      aliveAtStart,
      enemiesLeftAtStart,
      baseHpAtStart,
      playerHpAtStart,
      playerDBaseAtStart,
      injectGoals,
      hWin,
      hBaseDead,
      hDead,
      hTicks: hEndTicks,
      hKills,
      hBaseHpEnd,
      hHpEnd,
      hFirstBaseHit,
      hPhases: hPhases.list,
      hRows: hRow,
      hKinds,
      hFate: { ...hFate, expire: hLive.size },
      hPickups,
      hPickStock,
      hPickupEnemies,
      hSpawns,
      hHitSeq: hitSeqOut(hSeq),
      hEng: engOut(hEng),
      hDBase: hDBaseSum / Math.max(1, hDBaseN),
    }
    if (armCachePath) {
      try {
        mkdirSync(dirname(armCachePath), { recursive: true })
        writeFileSync(
          armCachePath,
          JSON.stringify({ key: { line: lineSha, labels: labels.sha, tail }, value: arm }),
          'utf8',
        )
      } catch (err) {
        console.error('human-arm cache write failed', task.game, err)
      }
    }
  }

  // ---- 规则臂：同一快照，注入当时的人类目标集，之后自己重算 ----
  const w = setupWorld(replay)
  restoreWorld(w, snap)
  w.state = 'playing'
  const gameTask: GameTask = defaultGameTask(task.game, task.line)
  gameTask.ticks = budget
  if (task.over) Object.assign(gameTask, task.over)
  // 接管面板：t0 注入了人类目标集 ⇒ 对齐参数（`shootAlignTakeoverOnly`）在此上下文生效。
  gameTask.takeover = true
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
  /** 诊断：最近一次 replan 算出的目标集签名（`!` = 真的 setGoals 了）。 */
  let lastNewSig = ''
  let lastSig = ''
  let lastDecision = 1
  let firstSwitchK = -1
  // 注入集就是目标层的第一份 `prev`：否则下一拍 `inferGoals` 看不到刚注入的 SHOOT/粘滞状态，
  // 会把它当成「没站过」，**接管 12 拍后即丢**（x202：人类站满 100 拍的 SHOOT 局被切成 HUNT）。
  let prevGoals: GoalTokenLike[] = injectGoals
  let lastDefendFrame = -1
  let lastShootFrame = -1
  /** 上一次玩家真的打出子弹的拍（`world.fireDone` 增长时更新）：SHOOT 续约的 stale 门。 */
  let lastShotFrame = w.frame
  /** 上一次玩家命中敌车的拍（`enemy_hit` 事件）：`shootStaleByHit` 的 stale 门。与 auto-goal-game-run 同口径。 */
  let lastHitFrame = w.frame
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
  const rSeq = newHitSeq()
  const rEng = newEng()
  const rPickups: Record<string, number> = {}
  const rPickStock: Record<string, number> = {}
  let rPickupEnemies = 0
  const rSpawns: Record<string, number> = {}
  const rSpawnSeen = new Set<number>()
  /** 接管快照里已在场的道具 id（与人类臂同口径）。 */
  const rInitIds = new Set<number>()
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
  const rRow: number[] = Array.from({ length: 26 }, () => 0)
  // 规则臂预算（用户口径 2026-12-14）：人类**没赢**的局放宽到「剩余敌人数 × 300 拍」；人类赢了的局同预算。
  const recorder = task.replayOut || task.replayDir ? new InputRecorder() : null
  if (recorder) recorder.startNew(w)
  const ruleBudget = hWin ? budget : Math.max(budget, 300 * w.enemiesRemaining)
  // 清场后的 bonus window 不算「战斗预算」：敌人早没了、但要走去捡剩下的道具
  // （g158：20 敌全灭、基地 120，最后 20 步走到 mine 超时）。敌人归零时宽限 900 拍。
  let ruleLimit = ruleBudget
  // 到清场为止的 PICKUP 占比（清场后的 bonus window 不算战斗期，与人类 700 拍窗口同比）。
  let preClearTicks = 0
  let prePickupTicks = 0
  let clearK = -1
  let pickupOn = false
  // 拾取限时（A/B）：同一道具追超过 150 拍就丢 PICKUP token。依据：规则 PICKUP 段均 290 拍、
  // 0 杀；人类同窗 73–124 拍。
  let puCell = -1
  let puSince = 0
  for (k = 1; k <= ruleLimit; k++) {
    if (k === ruleBudget && w.enemiesRemaining <= 0) ruleLimit = ruleBudget + 900
    const t = start + k
    if (k === 1) {
      // 接管时已经在场的道具不算「窗口内掉落」（与人类臂同口径）。
      for (const pu of w.powerUps) {
        rSpawnSeen.add(pu.id)
        rInitIds.add(pu.id)
      }
    }
    if (w.fireDone > fireDoneSeen) {
      fireDoneSeen = w.fireDone
      lastShotFrame = w.frame
    }
    const wantReplan = ctl.consumeReplan()
    if (k > 1 && (wantReplan || k - lastDecision >= every)) {
      const raw = inferGoals(w, {
        ...goalOptionsOf(gameTask),
        prev: prevGoals,
        lastDefendFrame,
        lastShootFrame,
        lastShotFrame,
        lastHitFrame,
      })
      let goals = raw
      {
        const pg = raw.find((g) => g.type === GOAL_PICKUP)
        if (!pg) puCell = -1
        else {
          const cell = pg.cell ?? -1
          if (cell !== puCell) {
            puCell = cell
            puSince = w.frame
          } else if (w.frame - puSince > 150) {
            const cut = raw.filter((g) => g.type !== GOAL_PICKUP)
            if (cut.length > 0) goals = cut
            puCell = -1
          }
        }
      }
      for (let gi = 0; gi < goals.length; gi++) {
        const g = goals[gi]!
        if (g.defend === true || g.type === GOAL_DEFEND) {
          lastDefendFrame = w.frame
          break
        }
      }
      if (goals.some((g) => g.type === GOAL_SHOOT)) lastShootFrame = w.frame
      pickupOn = goals.some((g) => g.type === GOAL_PICKUP)
      const sig = goals
        .map(
          (g) =>
            `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}:${g.defend === true ? 'D' : '-'}`,
        )
        .join('|')
      const frozen = holdRun >= HOLD_REINJECT_TICKS
      // 兜底窗口内也要能恢复：`RULE_FALLBACK_HOLD` 拍无可执行目标 ⇒ 允许注入（A/B 剂量）。
      const frozenLoose = holdRun >= Number(process.env.RULE_FALLBACK_HOLD ?? HOLD_REINJECT_TICKS)
      if (
        goals.length > 0 &&
        (!ctl.baseFallbackActive || frozenLoose) &&
        (sig !== lastSig || frozen)
      ) {
        ctl.setGoals(goals)
        {
          const p0 = w.player
          const pc0 = p0
            ? {
                col: Math.floor((p0.x + p0.w / 2) / 16),
                row: Math.floor((p0.y + p0.h / 2) / 16),
              }
            : null
          const items = w.powerUps
            .filter((pu) => pu.alive)
            .map((pu) => {
              const col = Math.floor((pu.x + pu.w / 2) / 16)
              const row = Math.floor((pu.y + pu.h / 2) / 16)
              const d = pc0 ? Math.abs(col - pc0.col) + Math.abs(row - pc0.row) : -1
              return `${pu.type}@${col},${row}:${d}`
            })
            .join(' ')
          lastNewSig = `${sig} r=${gameTask.pickupRadius} [${items}] !`
        }
        rInjects += 1
        lastDecision = k
        lastSig = sig
        holdRun = 0
      } else if (goals.length === 0) {
        lastSig = sig
      } else {
        lastNewSig = sig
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
    // 同人类臂：拾取事件在道具结算之后，活敌数取推进前的值。
    const rAliveBefore = aliveEnemies(w)
    sim.tick()
    if (w.player?.alive) {
      const rw2 = tankCell(w.player).row
      if (rw2 >= 0 && rw2 < 26) rRow[rw2]! += 1
    }
    // 录制采样点：sim.tick() 之后、endFrame() 之前（与 simulation-runner 同口径）。
    if (recorder) recorder.recordFrame(ctl, null)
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
        lastHitFrame = w.frame
        rHitsTick += 1
        rDmgTick += ev.damage
        // `TRACE_HITS=1`：把每次玩家命中按敌 id 记进轨迹（诊断「打的是不是该打的」）。
        if (process.env.TRACE_HITS === '1' && task.trace) {
          trace.push(
            `HIT k=${k} id=${ev.targetId} kind=${ev.targetKind} dmg=${ev.damage} p=${w.player ? cellText(w.player) : '-'} dir=${w.player?.dir ?? '?'}`,
          )
        }
        const kk = bumpKind(rKinds, ev.targetKind)
        kk.hits += 1
        kk.dmg += ev.damage
        if (k <= hEndTicks) {
          hitSeqHit(rSeq, ev.targetId)
          rEng.target = ev.targetId
          rEng.lastHit = k
        }
        if (rLive.delete(ev.bulletId)) rFate.hit += 1
      }
      if (ev.type === 'tank_destroyed' && ev.by === 'player' && ev.tank.allegiance === 'enemy') {
        bumpKind(rKinds, ev.tank.kind).kills += 1
        if (k <= hEndTicks) hitSeqKill(rSeq, ev.tank.id)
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
      // 拾取只统计到人类窗口结束（同窗口径；之后的收尾阶段不算转化）。
      if (ev.type === 'powerup_collected' && k <= hEndTicks) {
        const id = ev.id
        const stock = id !== undefined && rInitIds.has(id)
        // 同拍掉落即被吃：与人类臂同口径补记供应。
        if (id !== undefined && !stock && !rSpawnSeen.has(id)) {
          rSpawnSeen.add(id)
          rSpawns[ev.powerUp] = (rSpawns[ev.powerUp] ?? 0) + 1
        }
        const bucket = stock ? rPickStock : rPickups
        bucket[ev.powerUp] = (bucket[ev.powerUp] ?? 0) + 1
        if (HV_PICKUPS.has(ev.powerUp)) rPickupEnemies += rAliveBefore
      }
    }
    // 窗口内新掉落的道具：本拍推进**之后**扫描（与人类臂同一位置）。k 对应绝对拍 start+k，
    // 所以 k=1..hEndTicks 与人类臂 [start+1, hLast] 逐拍对齐。
    if (k <= hEndTicks) {
      for (const pu of w.powerUps) {
        if (!pu.alive || rSpawnSeen.has(pu.id)) continue
        rSpawnSeen.add(pu.id)
        rSpawns[pu.type] = (rSpawns[pu.type] ?? 0) + 1
      }
    }
    if (k <= hEndTicks) engObserve(rEng, w, k)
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
    if (clearK < 0) {
      preClearTicks += 1
      if (pickupOn) prePickupTicks += 1
      if (w.enemiesRemaining <= 0) clearK = k
    }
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
        moveSrc: string
        stanceCell: { col: number; row: number } | null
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
        ` xy=${p ? `${p.x.toFixed(1)},${p.y.toFixed(1)}` : '-'} mv=${md ?? '-'} src=${dbg.moveSrc || '-'} stc=${dbg.stanceCell ? `${dbg.stanceCell.col},${dbg.stanceCell.row}` : '-'} f=${ctl.firing ? 1 : 0} st3=${st3} fr=${fr}` +
        ` pth=${dbg.path.slice(0, 3).join('')}/${dbg.path.length} pt=${dbg.replanTimer} stk=${dbg.stuck}` +
        ` cv=${cv ? `${cv.col},${cv.row}${isBrick(w, cv.row, cv.col) ? '*' : ''}` : '-'}` +
        ` dt=${dt ? `${dt.col},${dt.row}` : '-'}` +
        ` g=${ctl.goalCount}/${ctl.activeIndex} trk=${ctl.trackedEnemyId ?? '-'}` +
        ` gl=${ctl.goals.map((g) => `${g.type}:${g.targetKind ?? 1}:${g.trackId ?? g.cell ?? '-'}:${g.matchKey ?? '-'}`).join(',')} new=${lastNewSig}` +
        ` PU=${w.powerUps
          .filter((pu) => pu.alive)
          .map(
            (pu) =>
              `${pu.type}@${Math.floor((pu.x + pu.w / 2) / 16)},${Math.floor((pu.y + pu.h / 2) / 16)}`,
          )
          .join(' ')}` +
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
        {
          const lanes = w.allTanks
            .filter((t) => t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0)
            .map((t) => {
              const tc = cellText(t)
              const [c, r] = tc.split(',').map(Number) as [number, number]
              return `${t.id}@${tc} lane=${laneAhead(w, t)} csb=${cellShootsBase(w, c, r) ? 1 : 0}`
            })
            .join(' | ')
          rows.push(`  lanes ${lanes}`)
        }
        // 开火门诊断：`bulletCap` 模式下「在飞弹」会永久占住弹槽；`fireReady` 只看冷却。
        const live = w.bullets.filter((b) => b.alive)
        rows.push(
          `  fire iv=${p.nextFireInterval ?? 0} last=${p.lastFire ?? 0} level=${p.level ?? 0}` +
            ` model=${w.rules.fireModel} cap=${w.rules.maxBullets[p.kind] ?? 1}` +
            ` live=${live.length} [${live.map((b) => `${b.ownerId === p.id ? 'P' : 'E'}@${b.x.toFixed(0)},${b.y.toFixed(0)}/${b.dir}/${b.speed}`).join(' ')}]`,
        )
        {
          const tr = w.allTanks.find((t) => t.id === ctl.trackedEnemyId)
          const pcx = p.x + p.w / 2
          const pcy = p.y + p.h / 2
          const aim = (['up', 'down', 'left', 'right'] as const)
            .map((d) => {
              if (!tr) return `${d}:-`
              const mz = muzzleOf(p, d)
              const t = interceptTickAt(w, mz.x, mz.y, p.bulletSpeed, tr, d, true)
              const t2 = interceptTickAt(w, pcx, pcy, p.bulletSpeed, tr, d, true)
              return `${d}:${t}/${t2}`
            })
            .join(',')
          const col = Math.floor(pcx / 16)
          const colTiles: string[] = []
          for (let r = Math.floor(pcy / 16); r < 26; r++)
            colTiles.push(`${r}:${w.tileMap.grid[r]![col]}`)
          rows.push(
            `  aim center=${pcx.toFixed(0)},${pcy.toFixed(0)} trk=${tr ? `${Math.floor((tr.x + tr.w / 2) / 16)},${Math.floor((tr.y + tr.h / 2) / 16)}` : '-'} ${aim}` +
              ` col${col}=[${colTiles.join(' ')}]` +
              (tr
                ? ` kind=${tr.kind} hp=${tr.hp} vx=${tr.vx.toFixed(2)} vy=${tr.vy.toFixed(2)} st=${tr.spawnTimer}` +
                  ` clsD=${shootClassAt(w, muzzleOf(p, 'down').x, muzzleOf(p, 'down').y, 'down')}`
                : ''),
          )
        }
        trace.push(...rows)
      }
      trace.push(
        `R k=${k} p=${p ? cellText(p) : '-'} dir=${p?.dir ?? '?'} hp=${p?.hp ?? 0} base=${w.baseHp} bp=${basePressure(w, w.allTanks, 40).toFixed(2)} kill=${killed} goal=${ruleSig} act=${ctl.activeGoal ? (TYPE_NAMES[ctl.activeGoal.type] ?? '?') : 'HOLD'}:${ctl.activeGoal?.trackId ?? -1} cell=${gc ? `${gc.col},${gc.row}` : '-'}${extra} shots=${s.shots}(+${s.shots - sPrev.shots}) bs=+${s.blockedShots - sPrev.blockedShots} bns=+${s.blockedNoSolution - sPrev.blockedNoSolution} bnl=+${s.blockedNoLane - sPrev.blockedNoLane} sng=+${s.silentNoGoal - sPrev.silentNoGoal} rdy=+${s.readyTicks - sPrev.readyTicks} st=+${s.shootTicks - sPrev.shootTicks} E=[${enemies}] q=${w.enemiesRemaining}`,
      )
      // `TRACE_BULLETS=1`：把「在飞子弹」按格打出来（敌弹只打基地带附近），用来回答
      // 「这一口基地血是谁打的」。默认关，只在单局诊断时用。
      if (process.env.TRACE_BULLETS === '1') {
        const bp = w.tileMap.getBasePos()
        if (bp) {
          const bc = Math.floor(bp.x / 16)
          const br = Math.floor(bp.y / 16)
          const cellOf = (e: { x: number; y: number }) =>
            `${Math.floor(e.x / 16)},${Math.floor(e.y / 16)}`
          const eb = w.bullets
            .filter(
              (b) =>
                b.alive &&
                !b.isPlayer &&
                Math.abs(Math.floor(b.x / 16) - bc) <= 2 &&
                Math.abs(Math.floor(b.y / 16) - br) <= 2,
            )
            .map((b) => `E${b.id}[o${b.ownerId}]@${cellOf(b)}`)
            .join(' ')
          const pb = w.bullets
            .filter((b) => b.alive && b.isPlayer)
            .map((b) => `P${b.id}@${cellOf(b)}`)
            .join(' ')
          trace.push(`  B k=${k} base@${bc},${br} enemy=[${eb}] player=[${pb}]`)
        }
      }
    }
    if ((w.state as string) !== 'playing') break
  }
  let replayFile: string | undefined
  const rec = recorder ? recorder.finalize() : null
  if (rec) {
    // 导出目标：单文件模式用精确路径；批量模式按 `replayFilter` 命中后自动命名。
    let target = task.replayOut
    if (!target && task.replayDir) {
      const rWinNow = (w.state as string) === 'stageclear'
      const filter = task.replayFilter ?? 'worse'
      const hit =
        filter === 'all' ||
        (filter === 'worse' && hWin && !rWinNow) ||
        (filter === 'better' && rWinNow && !hWin)
      if (hit) {
        mkdirSync(task.replayDir, { recursive: true })
        target = join(task.replayDir, `g${task.game}-t${tail}-rule-takeoff.replay`)
      }
    }
    if (target) {
      const meta = replay.metadata
      writeFileSync(
        target,
        serializeReplayFile({
          source: 'sim',
          seed: replay.seed,
          sim: {
            seed: replay.seed,
            difficulty: meta?.difficulty ?? 'hard',
            stageIndex: meta?.stage ?? 0,
            stageName: meta?.stageName ?? '',
            outcome: w.state,
            status:
              (w.state as string) === 'stageclear'
                ? 'clear'
                : (w.state as string) === 'gameover'
                  ? w.tileMap.isBaseDestroyed()
                    ? 'base'
                    : 'died'
                  : 'timeout',
            maxTicks: budget,
          },
          finalState: {
            score: w.score,
            lives: w.lives,
            killCount: w.killCount,
            ticks: rec.tickCount,
          },
          initialSnapshot: rec.snapshot,
          frames: rec.frames,
          totalTicks: rec.tickCount,
          metadata: {
            stage: meta?.stage ?? 0,
            stageName: meta?.stageName ?? '',
            difficulty: meta?.difficulty ?? 'hard',
            lives: w.lives,
            playerLevel: w.playerLevel,
            score: w.score,
            killCount: w.killCount,
            enemiesTotal: w.enemiesTotal,
            playTimeMs: rec.tickCount * TICK_MS,
          },
          tickHashes: rec.tickHashes,
        }),
      )
      replayFile = target
    }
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
    rClearK: clearK,
    rPreClear: preClearTicks,
    rPrePickup: prePickupTicks,
    rKills: enemiesLeftAtStart - w.enemiesRemaining,
    rBaseHp: w.baseHp,
    rHp: w.player?.hp ?? 0,
    rDeaths,
    rEndedAtHumanEnd,
    rKillsH,
    rBaseHpAtHumanEnd,
    rHpAtHumanEnd,
    rStateAtHumanEnd,
    hPhases: arm.hPhases,
    rPhases: rPhases.list,
    hRows: arm.hRows,
    rRows: rRow,
    hKinds: arm.hKinds,
    rKinds,
    hFate: arm.hFate,
    rFate: { ...rFate, expire: rLive.size },
    hPickups: arm.hPickups,
    rPickups,
    hPickStock: arm.hPickStock,
    rPickStock,
    hPickupEnemies: arm.hPickupEnemies,
    rPickupEnemies,
    hSpawns: arm.hSpawns,
    rSpawns,
    hHitSeq: arm.hHitSeq,
    rHitSeq: hitSeqOut(rSeq),
    hEng: arm.hEng,
    rEng: engOut(rEng),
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
    hDBase: arm.hDBase,
    rDBase: rDBaseSum / Math.max(1, rDBaseN),
    hFirstBaseHit: arm.hFirstBaseHit,
    rFirstBaseHit,
    replayFile,
    hCached,
    trace: task.trace === true ? trace : undefined,
  }
}

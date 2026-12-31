import { DIR_VECTORS } from '../../../utils/direction'
import { GOAL_NAVIGATE } from '../contracts/types'
import { GOAL_PICKUP } from '../contracts/types'
import { cellShootsBase } from '../core/base-threat'
import { cellShootsBase as cellShootsBaseAt } from '../core/base-threat'
import { GOAL_DEFEND } from '../contracts/types'
import { endgameFlankActive as endgameFlankActiveOf } from '../predict/stance-eval'
import type { GoalController } from './controller'
/**
 * exec/stance-selector.ts — 唯一运行期站位选择入口（plan P4；D12/D31）。
 *
 * 从 controller 迁出 `chooseStance` 策略链、粘滞/锁定门、守位/底行/南下/换侧/边拦截、
 * 冰期炮位、目标覆盖与状态缓存（`StanceState`）。纯读 World，不改 World；只通过 deps
 * 读取 controller 的目标/统计状态与少量共享谓词（goals/goalIdx/trackedId/fenceActive/...）。
 */
import { BASE_POS, BULLET, CELL, GRID, TICK_MS, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { isPassable } from '../../../utils/grid-search'
import { routeCoversBox } from '../../route-predict'
import { isCarveableCell } from '../core/breakable'
import { walkDistField } from '../core/distance-field'
import {
  AIM_DIRS,
  DEFEND_FAR_WALK,
  HUNT_MULTI_COVER_MAX_CELLS,
  HUNT_MULTI_COVER_REFRESH,
  HUNT_STANCE_LOCK_TICKS,
  OPPOSITE,
  STANCE_REFRESH_TICKS,
} from '../contracts/tuning'
import { enemyFacing, pickStance } from '../predict/aim'
import { predictEnemyPath, southLaneInterceptCell, southPathEscortCell } from '../predict/predict'
import { predictHitTick, predictHitTickAt } from '../core/shot-model'
import { bottomRowInterceptCell, defendCell, defendStanceCell } from '../goals/goal-defend'
import {
  SOUTH_WAVE_MIN_ENEMIES,
  atSouthWaveGuardBand,
  dualSouthSidePlan,
  lowerHalfGuardCell,
  southApproachBlockCell,
  southBackstabPlan,
  southColumnChaseCell,
  southLandingDuelCell,
  southReturnBlockCell,
  southRushBlockCell,
  southboundLowerHalfWaveCount,
} from '../goals/south-lane'
import {
  southBottomApproachThreat,
  southCanChaseColumn,
  southDashActive,
  southDashCondition,
  southDeepStrikeThreat,
  southQuickChaseActive,
  southReturnUrgent,
  southReturnWorthy,
  southRowsToBottom,
  southStrikeThreat,
} from '../goals/south-strike'
import {
  edgeGateOpen,
  edgeInterceptThreat,
  hasOtherDefendThreat,
  isNearRetreatingBaseEnemy,
} from '../goals/defend-threat'
import { bottomRowLaneThreat, southLanePriorityThreat } from '../predict/south-strike'
import {
  LOWER_HALF_HUNT_ROW,
  directBaseLaneThreat,
  directLaneGuardCell,
  midLaneBreached,
  midLaneBreachThreat,
  midLaneDirectThreat,
  guardCellStillValid,
  midLaneGuardCell,
  midLaneImminentThreat,
  midLaneNoSteel,
  midLanePostCell,
  midLanePostMapEligible,
} from '../goals/mid-lane'
import { laneAhead, ringBricksLeft, sealPlate, sealsLaneAt } from '../core/seal'
import {
  alignedLaneClear,
  cellWouldBeHit,
  deadEndReverseDir,
  laneAlignDir,
  existingBulletWouldHitStay,
  footprintCells,
  threatAt,
  THREAT_BULLET_PENALTY,
  THREAT_LANE_MAX_CELLS,
} from '../predict/threat'
import { muzzleCoverCountAt } from '../predict/duel-timing'
import { muzzleOf, shootClassAt } from '../predict/lead'
import {
  baseInLine,
  baseOrRingInLine,
  centerCell,
  pixelStepBlocked,
  tankCell,
  tankLaneCoversCell,
} from '../core/grid'
import { cellCanHit, dBaseOf } from '../core/goal-geom'
import { stanceArriveTicks, stanceCellUnsafe } from '../predict/safe-entry'
import {
  baseShooterNow,
  blocksEnemyIntoBaseLine,
  endgameFlankActive,
  findBaseAheadThreat,
  flankBackCrossesFireLane,
  findStanceBaseThreat,
  freezeCarveShotFrom,
  freezeShotDir,
  soloDuelAdvantage,
} from '../predict/stance-eval'
import { GOAL_HUNT, type GoalControllerStats, type GoalTokenLike } from '../contracts/types'

/** 死胡同预测：敌车直行撞墙前多少拍内判定（g36 0:13）。 */
const DEAD_END_REVERSE_TICKS = 6
/** 底行对枪落点：玩家须已在 south-intercept 抖动至少这么多拍才接管（g36 0:08 来回抖动）。 */
const LANDING_DITHER_MIN_TICKS = 24
/** 底行对枪落点：抖动判定 = 观察到的玩家朝向翻转次数下限（原地干站不算抖动）。 */
const LANDING_DITHER_MIN_FLIPS = 1
/** 粘滞位装填期 hazard 的预测窗口上限（拍）；见 trySticky 注释。 */
const STICKY_RELOAD_HAZARD_MAX_TICKS = 20
/** 非 DEFEND 原地安全等线：最长保持拍数、结束后冷却拍数、敌车沿轴向逼近的最大前向间隙（px）。 */
const SAFE_HOLD_MAX_TICKS = 24
const SAFE_HOLD_COOLDOWN_TICKS = 36
const SAFE_HOLD_GAP_MAX_PX = 5 * CELL

/**
 * 敌车正沿其轴向朝玩家所在位置前进（尚未越过、前向间隙 ≤ SAFE_HOLD_GAP_MAX_PX），
 * 玩家站在其行进线侧旁（垂直偏移 16..96px），且从当前格朝敌车一侧的侧击射线畅通可射。
 */
function enemyApproachingSideLine(world: World, player: Tank, enemy: Tank): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0) return false
  const vx = enemy.vx
  const vy = enemy.vy
  if (Math.hypot(vx, vy) < 0.05) return false
  const vertical = Math.abs(vy) >= Math.abs(vx)
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = enemy.x + enemy.w / 2
  const ecy = enemy.y + enemy.h / 2
  let gap: number
  let perp: number
  let dir: Direction
  if (vertical) {
    gap = vy > 0 ? pcy - ecy : ecy - pcy
    perp = ecx - pcx
    dir = perp < 0 ? 'left' : 'right'
  } else {
    gap = vx > 0 ? pcx - ecx : ecx - pcx
    perp = ecy - pcy
    dir = perp < 0 ? 'up' : 'down'
  }
  if (gap < -2 || gap > SAFE_HOLD_GAP_MAX_PX) return false
  if (Math.abs(perp) < 16 || Math.abs(perp) > 6 * CELL) return false
  const m = muzzleOf(player, dir)
  return shootClassAt(world, m.x, m.y, dir, player) === 'shoot'
}

export interface StanceState {
  stanceTick: number
  stanceCell: Cell | null
  stanceFace: number
  lastStrategy: string
  stanceEnemyCol: number
  stanceEnemyRow: number
  stanceEnemyDir: Direction
  stanceLockUntil: number
  stanceLockEnemy: number
  holdStanceCell: Cell | null
  southInterceptFrame: number
  southInterceptEnemy: number
  southInterceptCell: Cell | null
  coverTargets: { tank: Tank; weight: number }[]
  coverFrame: number
  baseThreat: Tank | null
  baseThreatFrame: number
  baseAheadTank: Tank | null
  baseAheadFrame: number
  safeHoldSince: number
  safeHoldCooldownUntil: number
  /** 连续处于 south-intercept 的起始 frame（g36 0:08 抖动判定）。 */
  southInterceptSince: number
  /** south-intercept 期间观察到的玩家朝向（每拍采样）与翻转次数。 */
  southInterceptDir: Direction | ''
  southInterceptFlips: number
  /** 死胡同回头对枪（g36 0:13）：锁定的敌车 id / 有效至 frame / 轴向。 */
  reverseDuelEnemy: number
  reverseDuelUntil: number
  reverseDuelAxis: 'h' | 'v' | ''
  /** 预测回头方向（触发时记录）与是否已观察到敌车回头。 */
  reverseDuelToward: Direction | ''
  reverseDuelReversed: boolean
}

export function emptyStanceState(): StanceState {
  return {
    stanceTick: 0,
    stanceCell: null,
    stanceFace: 0,
    lastStrategy: '',
    stanceEnemyCol: -1,
    stanceEnemyRow: -1,
    stanceEnemyDir: 'up',
    stanceLockUntil: -1,
    stanceLockEnemy: -1,
    holdStanceCell: null,
    southInterceptFrame: -999,
    southInterceptEnemy: -1,
    southInterceptCell: null,
    southInterceptSince: -1,
    southInterceptDir: '',
    southInterceptFlips: 0,
    coverTargets: [],
    coverFrame: -999999,
    baseThreat: null,
    baseThreatFrame: -999999,
    baseAheadTank: null,
    baseAheadFrame: -999999,
    safeHoldSince: -999999,
    safeHoldCooldownUntil: -999999,
    reverseDuelEnemy: -1,
    reverseDuelUntil: -1,
    reverseDuelAxis: '',
    reverseDuelToward: '',
    reverseDuelReversed: false,
  }
}

export interface StanceDecision {
  cell: Cell | null
  face: number
}

export interface StanceOptions {
  huntSafeStance: boolean
  endgameFlank: boolean
  safeEntry: boolean
  defendStanceWalk: number
  huntNearStance: boolean
  huntFaceWeight: number
  huntStanceMax: number
  huntStanceDist: number
  huntStanceLock: boolean
  huntMultiCover: boolean
  huntMultiCoverW: number
  huntBaseAhead: boolean
  huntBaseAheadTicks: number
  huntBaseAheadCells: number
  huntStanceStick: boolean
  huntBaseFallbackMaxGoals: number
  baseAlertOn: boolean
  baseAlertStance: number
  huntWalkCap: number
  huntBlockBase: number
  huntInterceptWait: number
  baseSeal: boolean
  baseSealCells: number
  baseFlatFace: number
  stanceHold: number
  stanceHoldRange: number
}

export interface StanceSelectorDeps {
  world: World
  opts: StanceOptions
  envDefHoldNow: boolean
  goals: () => readonly GoalTokenLike[]
  goalIdx: () => number
  goalCell: () => Cell | null
  trackedId: () => number | null
  baseAlertUntil: () => number
  fenceActive: () => boolean
  shielded: (player: Tank) => boolean
  currentGoalDefend: () => boolean
  inDefendPeriod: () => boolean
  soloHuntActive: () => boolean
  stats: GoalControllerStats
}

interface GeneralPick {
  early?: StanceDecision
  picked?: { cell: Cell | null; face: number }
  plate?: Cell[] | null
}

/** g41 0:04：敌车是否横向朝基地列推进且已进入基地近区（仅这类才触发 pin-wait 预判）。 */
function enemyPinGate(enemy: Tank): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy') return false
  const vx = enemy.vx
  const vy = enemy.vy
  if (Math.abs(vx) <= 0.05 || Math.abs(vx) < Math.abs(vy)) return false
  const ecc = Math.floor((enemy.x + enemy.w / 2) / CELL)
  if (vx > 0 ? ecc >= BASE_POS.col : ecc <= BASE_POS.col + 1) return false
  return dBaseOf(enemy) <= 10
}

/** g41 0:04：横向前行敌车是否正靠近基地列，且玩家在其前方近处可与它的行进线侧击。 */
function canSideShotAdvancing(player: Tank, enemy: Tank): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy') return false
  const vx = enemy.vx
  const vy = enemy.vy
  if (Math.abs(vx) <= 0.05 || Math.abs(vx) < Math.abs(vy)) return false
  const ecc = Math.floor((enemy.x + enemy.w / 2) / CELL)
  if (vx > 0 ? ecc >= BASE_POS.col : ecc <= BASE_POS.col + 1) return false
  const ecx = enemy.x + enemy.w / 2
  const pcx = player.x + player.w / 2
  const gap = vx > 0 ? pcx - ecx : ecx - pcx
  if (gap < -2 || gap > 6 * CELL) return false
  const ecy = enemy.y + enemy.h / 2
  const pcy = player.y + player.h / 2
  return Math.abs(pcy - ecy) <= 3.5 * CELL
}

/** 敌车是否还沿其运动轴向朝玩家前行（尚未越过玩家）；用于 g41 pin-wait 的保持窗口。 */
function enemyStillApproaching(player: Tank, enemy: Tank): boolean {
  const vx = enemy.vx
  const vy = enemy.vy
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  if (Math.abs(vx) > 0.05 && Math.abs(vx) >= Math.abs(vy)) {
    const ecx = enemy.x + enemy.w / 2
    return vx > 0 ? ecx <= pcx : ecx >= pcx
  }
  if (Math.abs(vy) > 0.05) {
    const ecy = enemy.y + enemy.h / 2
    return vy > 0 ? ecy <= pcy : ecy >= pcy
  }
  return false
}

export class StanceSelector {
  readonly state: StanceState = emptyStanceState()
  private readonly world: World
  private readonly opts: StanceOptions
  private readonly deps: StanceSelectorDeps
  private midPostCell: Cell | null = null
  private midPostFrame = -1
  private midPostRevision = -1
  private lowerGuardCell: Cell | null = null
  private lowerGuardFrame = -1
  private lowerGuardRevision = -1

  constructor(deps: StanceSelectorDeps) {
    this.deps = deps
    this.world = deps.world
    this.opts = deps.opts
  }

  /** 与 controller 旧 reset 同步（只清旧 reset 清过的字段，不碰 pathCache/southIntercept 历史口径）。 */
  reset(): void {
    this.midPostCell = null
    this.midPostFrame = -1
    this.midPostRevision = -1
    this.lowerGuardCell = null
    this.lowerGuardFrame = -1
    this.lowerGuardRevision = -1
    this.state.stanceTick = 0
    this.state.stanceCell = null
    this.state.stanceFace = 0
    this.state.lastStrategy = ''
    this.state.stanceEnemyCol = -1
    this.state.stanceEnemyRow = -1
    this.state.stanceEnemyDir = 'up'
    this.state.baseThreat = null
    this.state.baseThreatFrame = -999999
    this.state.baseAheadTank = null
    this.state.baseAheadFrame = -999999
    this.state.coverTargets.length = 0
    this.state.coverFrame = -999999
  }

  /**
   * 基地前瞻威胁缓存（40 拍；与 `maybeBaseFallback` / `tryDirectFire` 共享同一份缓存）。
   * 纯几何扫描在 `predict/stance-eval.ts::findBaseAheadThreat`。
   */
  baseAheadThreat(cells = this.opts.huntBaseAheadCells): Tank | null {
    if (this.world.frame - this.state.baseAheadFrame < HUNT_MULTI_COVER_REFRESH * 2) {
      return this.state.baseAheadTank && this.state.baseAheadTank.alive
        ? this.state.baseAheadTank
        : null
    }
    this.state.baseAheadFrame = this.world.frame
    this.state.baseAheadTank = findBaseAheadThreat(this.world, cells, this.opts.huntBaseAheadTicks)
    return this.state.baseAheadTank
  }

  private stanceBaseThreat(): Tank | null {
    if (this.world.frame - this.state.baseThreatFrame < HUNT_MULTI_COVER_REFRESH * 2) {
      return this.state.baseThreat && this.state.baseThreat.alive ? this.state.baseThreat : null
    }
    this.state.baseThreatFrame = this.world.frame
    this.state.baseThreat = findStanceBaseThreat(this.world, this.deps.trackedId())
    return this.state.baseThreat
  }

  private endgameFlankActive(player: Tank, enemy: Tank | null | undefined): boolean {
    return endgameFlankActive(this.world, player, enemy, this.opts.endgameFlank)
  }

  private stanceCellUnsafe(player: Tank, cell: Cell): boolean {
    return stanceCellUnsafe(this.world, player, cell)
  }

  private done(cell: Cell | null): StanceDecision {
    return { cell, face: this.state.stanceFace }
  }

  private edgeInterceptCell(player: Tank, enemy: Tank): Cell | null {
    // 门与目标层**同一个**（`edgeGateOpen` + `edgeInterceptThreat`）：标记 / 截击位同开同关。
    if (!edgeGateOpen(this.world)) return null
    let target: Tank | null = null
    // 当前 tracked 合格就接它；否则找「全场最贴基地的合格车」。
    if (edgeInterceptThreat(this.world, player, enemy)) target = enemy
    if (!target) {
      // 活跃直击优先（用户口径 2026-12-20 g20 0:39）：tracked 自己正沿底行直射基地/环墙时，
      // 不允许「发现远处预威胁」把站位拉到别的列——那会把玩家从真正拆家的车旁边拽走
      // （g20：edge-intercept 选了 col20 的下行 armor，3489 沿底行打穿环墙拆家）。
      // tracked 自身已是合格截击目标时不在此列（上面已 target=enemy）。
      const lane = enemy.alive ? laneAhead(this.world, enemy) : 'none'
      if (lane === 'base' || lane === 'ring') return null
      // 一手能收的跟踪目标优先于「发现」远处预威胁：g106 k=293 玩家正上方压着底行
      // 残血车 841（35 HP，一发即死），DEFEND 注入后却去截右侧 (25,11) 的下行车，
      // 站位跳到 (24,20)，26 拍后基地被拆（人类先把 841 收掉再转）。
      if (enemy.alive && enemy.hp <= player.damage) return null
      let bestD = Infinity
      const tanks = this.world.allTanks
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (!edgeInterceptThreat(this.world, player, t)) continue
        const d = dBaseOf(t)
        if (d < bestD) {
          bestD = d
          target = t
        }
      }
    }
    if (!target) return null
    const ec = Math.floor(target.x / CELL)
    const er = Math.floor(target.y / CELL)
    const pc = tankCell(player)
    const row = Math.max(pc.row, er + 4)
    if (row < 1 || row > GRID - 2 || ec < 0 || ec >= 25) return null
    if (!isPassable(this.world.tileMap, ec, row, false)) return null
    // walkDistField 是 25×25 顶点格场（步长 25），不能用 26 列瓦片图的 GRID 当步长。
    const walk = walkDistField(this.world.tileMap, pc, 24)
    const dWalk = walk[row * 25 + ec]!
    if (dWalk < 0) return null
    return { col: ec, row }
  }

  private updateCoverTargets(player: Tank): void {
    if (this.world.frame - this.state.coverFrame < HUNT_MULTI_COVER_REFRESH) return
    this.state.coverFrame = this.world.frame
    this.state.coverTargets.length = 0
    const maxPx = HUNT_MULTI_COVER_MAX_CELLS * CELL
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (e.id === this.deps.trackedId()) continue
      if (Math.abs(e.x - player.x) > maxPx || Math.abs(e.y - player.y) > maxPx) continue
      let w = 1
      // ⚠ `laneAhead === 'base'` 只在环墙已破时才成立 —— 那时已经来不及了。
      // 敌车沿基地列/行推进、先啃环墙（`ring`）就是威胁，必须同等对待。
      // 2026-12-12 逐帧 `hunt-g143-t5084`：652 在 (12,0..7) 朝下走向基地 (12,24)，
      // 一路都是 `ring`，旧判据一个威胁都认不出来。
      const lane = laneAhead(this.world, e)
      if (lane === 'base' || lane === 'ring') w += 4
      if (e.hp <= player.damage) w += 2
      this.state.coverTargets.push({ tank: e, weight: w })
    }
  }

  private coverAt(col: number, row: number, player: Tank): number {
    if (this.state.coverTargets.length === 0) return 0
    let score = 0
    const bUp = baseInLine(this.world, player, 'up')
    const bDown = baseInLine(this.world, player, 'down')
    const bLeft = baseInLine(this.world, player, 'left')
    const bRight = baseInLine(this.world, player, 'right')
    for (let i = 0; i < this.state.coverTargets.length; i++) {
      const t = this.state.coverTargets[i]!
      for (let d = 0; d < AIM_DIRS.length; d++) {
        const dir = AIM_DIRS[d]!
        if (dir === 'up' ? bUp : dir === 'down' ? bDown : dir === 'left' ? bLeft : bRight) continue
        if (
          predictHitTickAt(
            this.world,
            col * CELL,
            row * CELL,
            player.w,
            player.h,
            player.bulletSpeed,
            t.tank,
            dir,
            false,
          ) >= 0
        ) {
          score += t.weight * this.opts.huntMultiCoverW
          break
        }
      }
    }
    return score
  }

  private stanceHitFace(cell: Cell, enemy: Tank): number {
    const sx = cell.col * CELL + CELL
    const sy = cell.row * CELL + CELL
    const ex = enemy.x + enemy.w / 2
    const ey = enemy.y + enemy.h / 2
    const dx = ex - sx
    const dy = ey - sy
    const dir: Direction =
      Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
    const eDir = enemyFacing(enemy)
    if (dir === eDir) return 3
    if (dir === OPPOSITE[eDir]) {
      const perp = eDir === 'up' || eDir === 'down' ? Math.abs(sx - ex) : Math.abs(sy - ey)
      return perp >= CELL / 2 ? 1 : 0
    }
    return 2
  }

  private holdDefendShotCell(
    player: Tank,
    enemy: Tank,
  ): { cell: Cell; miss: null } | { cell: null; miss: 'other' | 'nohit' | 'exposed' } {
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || t.id === enemy.id || (t.spawnTimer ?? 0) > 0) {
        continue
      }
      const tc = centerCell(t)
      if (
        laneAhead(this.world, t) === 'base' ||
        laneAhead(this.world, t) === 'ring' ||
        cellShootsBase(this.world, tc.col, tc.row) ||
        bottomRowLaneThreat(this.world.tileMap, t, this.world.frame)
      ) {
        return { cell: null, miss: 'other' }
      }
    }
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    let canHit = false
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseOrRingInLine(this.world, player, dir)) continue
      if (predictHitTick(this.world, player, player.bulletSpeed, enemy, dir, false) < 0) continue
      // 错开半行/半格：弹丸只擦目标边缘（横向/纵向偏移 > 半格）；正中对枪仍走常规站位。
      const lat = dir === 'left' || dir === 'right' ? Math.abs(pcy - ecy) : Math.abs(pcx - ecx)
      if (lat > CELL / 2) {
        canHit = true
        break
      }
    }
    if (!canHit) return { cell: null, miss: 'nohit' }
    // 预测未来 60 拍敌车位置：6px 弹丸带全程被地形挡住才算安全（不是只看此刻）。
    // 足迹锚点必须与下面返回的守位格 `tankCell(player)` 同一 2×2 左上角格：centerCell 恒等于
    // tankCell+(1,1)，旧写法把暴露检查整体右下偏移一格（漏查左列、多查无关右列）。
    const path = predictEnemyPath(enemy, 60, this.world)
    const foot = footprintCells(tankCell(player))
    for (let i = 0; i < path.length; i++) {
      const p = path[i]!
      for (let j = 0; j < foot.length; j++) {
        if (tankLaneCoversCell(this.world, p.x, p.y, enemy.w, enemy.h, enemy.dir, foot[j]!)) {
          return { cell: null, miss: 'exposed' }
        }
      }
    }
    return { cell: tankCell(player), miss: null }
  }

  private freezeStanceCell(player: Tank, enemy: Tank): Cell | null {
    if (freezeShotDir(this.world, player, enemy)) return tankCell(player)
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const shotIntervalTicks = Math.max(
      1,
      Math.ceil((player.nextFireInterval > 0 ? player.nextFireInterval : 800) / TICK_MS),
    )
    if (
      this.state.stanceCell &&
      this.state.stanceLockEnemy === enemy.id &&
      this.state.stanceEnemyCol === ec &&
      this.state.stanceEnemyRow === er &&
      freezeCarveShotFrom(
        this.world,
        this.state.stanceCell.col * CELL,
        this.state.stanceCell.row * CELL,
        player,
        enemy,
        undefined,
        2,
        shotIntervalTicks,
      )
    ) {
      return this.state.stanceCell
    }
    const pc = tankCell(player)
    const walk = walkDistField(this.world.tileMap, pc, 24)
    const ticksPerCell = Math.max(1, CELL / Math.max(0.5, player.speed > 0 ? player.speed : 1))
    const half = BULLET / 2
    let bestCell: Cell | null = null
    let bestScore = Infinity
    const seen = new Uint8Array(25 * 25)
    const consider = (col: number, row: number): void => {
      if (col < 0 || row < 0 || col >= 25 || row >= 25) return
      const idx = row * 25 + col
      if (seen[idx]) return
      seen[idx] = 1
      if (!isPassable(this.world.tileMap, col, row, false)) return
      const d = walk[idx]!
      if (d < 0 || d > 24) return
      const px = col * CELL
      const py = row * CELL
      // 不能选到敌车车身重叠的位置（冻住的车原地占位）。
      if (
        px < enemy.x + enemy.w &&
        px + player.w > enemy.x &&
        py < enemy.y + enemy.h &&
        py + player.h > enemy.y
      ) {
        return
      }
      // 用户口径 s28-t69 0:41：行/列对齐统一比耗时；火线仅隔 1–2 层普通砖墙时
      // 允许先对齐再拆砖清线（拆砖耗时 = 层数 × 射击间隔）。
      const shot = freezeCarveShotFrom(
        this.world,
        px,
        py,
        player,
        enemy,
        undefined,
        2,
        shotIntervalTicks,
      )
      if (!shot) return
      const score = d * ticksPerCell + shot.cost
      if (score < bestScore) {
        bestScore = score
        bestCell = { col, row }
      }
    }
    for (let col = 0; col < 25; col++) {
      const cx = col * CELL + player.w / 2
      if (cx < enemy.x - half || cx > enemy.x + enemy.w + half) continue
      for (let row = 0; row < 25; row++) consider(col, row)
    }
    for (let row = 0; row < 25; row++) {
      const cy = row * CELL + player.h / 2
      if (cy < enemy.y - half || cy > enemy.y + enemy.h + half) continue
      for (let col = 0; col < 25; col++) consider(col, row)
    }
    return bestCell
  }

  private faceScaleFor(player: Tank, enemy: Tank): number {
    Boolean(enemy)
    Boolean(player)
    return this.deps.soloHuntActive() ? 8 : this.opts.huntFaceWeight
  }

  /**
   * 唯一站位选择入口（显式策略链）：
   * 冰期炮位 → 终局侧翼 → DEFEND 守位 → 底行/南下/换侧 → 粘滞/锁 → 路径/ETA/拦截/通用 pickStance
   * → defendStanceCell 兜底 → 边拦截 → 安全切入兜底。命中策略写入 `state.lastStrategy`。
   */
  selectStance(player: Tank, enemy: Tank): StanceDecision {
    // 记录 south-intercept 连续段起点与朝向翻转（g36 0:08）：只有持续抖动才允许 LD 接管。
    if (this.state.lastStrategy === 'south-intercept') {
      if (this.state.southInterceptSince < 0) this.state.southInterceptSince = this.world.frame
      if (this.state.southInterceptDir === '') {
        this.state.southInterceptDir = player.dir
      } else if (this.state.southInterceptDir !== player.dir) {
        this.state.southInterceptFlips += 1
        this.state.southInterceptDir = player.dir
      }
    } else if (this.state.lastStrategy !== 'south-landing-duel') {
      this.state.southInterceptSince = -1
      this.state.southInterceptDir = ''
      this.state.southInterceptFlips = 0
    }
    const freeze = this.tryFreezeStance(player, enemy)
    if (freeze) return freeze
    // 终局侧翼优先（2026-12-18，g35 录像）：清场阶段（剩余敌 ≤3）目标未直射基地、
    // 且非护盾/冰冻期 ⇒ 强制背/侧击站位并启用炮弹安全切入检查，屏蔽 DEFEND 守位覆盖。
    // 终局侧翼优先（2026-12-18，g35 录像）：清场阶段（剩余敌 ≤3）目标未直射基地、
    // 且非护盾/冰冻期 ⇒ 强制背/侧击站位并启用炮弹安全切入检查，屏蔽 DEFEND 守位覆盖。
    const flank = this.endgameFlankActive(player, enemy)
    // 最后一命保守间距（2026-12-23，用户口径：最后一命不打贴身缠斗，改走背/侧击与
    // 中远距离开火，给躲弹留时间）。只在非守家、基地满血、非护盾时启用，守家/纳命优先。
    // 满池消融：仅对「≥10 格的 armor 目标」启用才既不引入 Frozen Field 负翻转又净救局；
    // 对全兵种/近距离放开会因贴身换位在 Frozen Field 新丢局（123/1733/2048）。
    const lastLifeSpacing =
      this.world.lives <= 1 &&
      enemy.kind === 'armor' &&
      Math.abs(((player.x / CELL) | 0) - ((enemy.x / CELL) | 0)) +
        Math.abs(((player.y / CELL) | 0) - ((enemy.y / CELL) | 0)) >=
        10 &&
      !this.deps.inDefendPeriod() &&
      !this.deps.currentGoalDefend() &&
      this.world.baseHp >= this.world.baseMaxHp &&
      !this.deps.shielded(player)
    const safety =
      this.opts.safeEntry &&
      !this.deps.shielded(player) &&
      this.world.freezeTimer <= 0 &&
      (flank || !this.deps.inDefendPeriod())
    const flankStickOk =
      !flank ||
      (this.state.stanceCell
        ? this.stanceHitFace(this.state.stanceCell, enemy) >= 2 &&
          !(
            !this.deps.inDefendPeriod() &&
            this.stanceHitFace(this.state.stanceCell, enemy) === 3 &&
            this.world.isTankOnIce(player) &&
            flankBackCrossesFireLane(player, enemy)
          )
        : false)
    const trackedEnemy = enemy
    enemy = this.resolveStanceTarget(player, enemy)
    // 底行对枪落点（用户口径 2026-12-19 g36 0:08）：有南下转直击敌车 + 玩家已在底行 +
    // 比敌车快进入其底行落点 + 没有其它 defend target ⇒ 去落点向北对枪。
    const landing = this.trySouthLandingDuel(player, trackedEnemy)
    if (landing) return landing
    // 死胡同回头对枪（用户口径 2026-12-19 g36 0:13）：敌车直行至死胡同 ⇒ 预测回头，
    // 对齐它的行/列后对枪压制。
    const reverseDuel = this.tryDeadEndReverseDuel(player, trackedEnemy)
    if (reverseDuel) return reverseDuel
    // g11 0:26：玩家在南下转直击敌车侧后方、能迅速进入其所在列开火，且基地侧封路位不在
    // 该敌车同列（或没有夹缝封路格）⇒ 进入该列一边赶路一边向下打。
    const chase = this.trySouthColumnChase(player, enemy)
    if (chase) return chase
    // 南下转直击/底行直击威胁：玩家尚未到底行 ⇒ 立即去靠近基地一侧的底行封路格（g5 0:15/0:20）。
    const rushBlock = this.trySouthRushBlock(player, enemy)
    if (rushBlock) return rushBlock
    // 南下转直击距底行 ≤4 格（用户口径 2026-12-19 g17）：不选背/侧击，立即去敌人底行
    // 落位列与基地之间的封路格（满血基地也生效）。底行横车仍走后面的底行守位。
    const approach = this.trySouthApproachBlock(
      player,
      enemy,
      tankCell(enemy).col,
      tankCell(enemy).row,
      enemyFacing(enemy),
    )
    if (approach) return approach
    // g151 0:34（用户口径 2026-12-20）：并道背击可在敌车落位底行前击杀 ⇒ 优先于底行中间拦截。
    const backstab = this.trySouthBackstab(player, enemy, trackedEnemy)
    if (backstab) return backstab
    // 用户口径 2026-12-21（g14 0:12）：中路无钢关卡 + 中路环墙已破 + 中路敌车朝下纵向
    // 可直击基地 ⇒ 必须驻扎中路对枪/挡枪（护盾期同样生效，不被通用 pickStance 拉去北侧）。
    const midGuard = this.tryMidLaneGuard(player)
    if (midGuard) return midGuard
    // 用户口径 2026-12-22（s34 Battlement）：中路无钢图、没有 DEFEND/PICKUP 目标 ⇒
    // 驻守中路附近（shoot/hunt），不追到地图边角放空中路。
    const midPost = this.tryMidLanePost(player, enemy)
    if (midPost) return midPost
    // 规则 4（用户口径）：非 DEFEND、非终局侧翼时，对单个非 power 敌车有火力优势 ⇒
    // 对齐行列对枪，不因「怕挨打」缩回基地或错开半格。
    const soloDuel =
      !flank && !this.deps.inDefendPeriod() && soloDuelAdvantage(this.world, player, enemy)
    const hold = this.tryDefendHold(player, enemy, flank)
    if (hold) return hold
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const eDir = enemyFacing(enemy)
    this.state.stanceTick += 1
    const prio = this.tryBottomRowPriority(player, enemy, ec, er, eDir)
    if (prio) return prio
    const south = this.trySouthIntercept(player, enemy, ec, er, eDir)
    if (south) return south
    const retreatBackstab = this.tryRetreatBackstab(player, enemy, flank)
    if (retreatBackstab) return retreatBackstab
    const lane = this.tryBottomRowLane(player, enemy, flank, ec, er, eDir)
    if (lane) return lane
    // 用户口径 2026-12-28（hard-s03 t2155）：≥2 辆敌车朝下且沿当前列可顺畅进入下半区 ⇒
    // 提前回到下半区据守（横向 shoot 南下敌车，或错开半格 + 障碍挡敌火的北向 shoot 位）。
    // 排在 DEFEND 守位/底行优先/南下拦截/底行封路之后：紧急回防策略无解时再由本策略
    // 接管，不抢已有回防动作。
    const lowerGuard = this.tryLowerHalfGuard(player, enemy)
    if (lowerGuard) return lowerGuard
    const safeHold = this.trySafeHold(player, enemy, flank, soloDuel, lastLifeSpacing)
    if (safeHold) return safeHold
    const sticky = this.trySticky(player, enemy, flank, safety, flankStickOk, ec, er, eDir)
    if (sticky) return sticky
    const g = this.pickGeneralStance(player, enemy, flank, safety, soloDuel, lastLifeSpacing)
    if (g.early) return g.early
    return this.finalizeStance(player, enemy, flank, safety, ec, er, eDir, g.picked!)
  }

  // ------------------------------------------------------------------ 策略链（P4）

  /** 0. 冰期炮位（零风险窗口：不换位/最早火线、无背侧优先级）。 */
  private tryFreezeStance(player: Tank, enemy: Tank): StanceDecision | null {
    // 冰冻期：零风险窗口，直接走冰期炮位规则（不换位/最早火线、无背侧优先级）。
    if (this.world.freezeTimer > 0) {
      const fr = this.freezeStanceCell(player, enemy)
      if (fr) {
        const ec = (enemy.x / CELL) | 0
        const er = (enemy.y / CELL) | 0
        this.state.stanceEnemyCol = ec
        this.state.stanceEnemyRow = er
        this.state.stanceEnemyDir = enemyFacing(enemy)
        this.state.stanceTick = 0
        this.state.stanceCell = fr
        this.state.stanceFace = 0
        this.state.stanceLockEnemy = enemy.id
        this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        this.state.lastStrategy = 'freeze'
        return this.done(fr)
      }
    }
    return null
  }

  /** 站位目标覆盖（只换站位、不改 goals/trackedId；baseAhead/stanceBase 纯几何在 predict/stance-eval）。 */
  private resolveStanceTarget(player: Tank, enemy: Tank): Tank {
    // 站位目标可临时换成「正在逼近基地」的敌车（只换站位，不动 goals / trackedId）。
    // `baseFlatFace > 0` 是 defend1 族的工作点信号：那族的目标本身就是基地威胁，换站位等于
    // 放掉正在拆家的车（实测基地被拆 8.8%→11.3%）⇒ 整族关掉。
    // 目标集**内**的威胁用 `goals.length >= 4` 门控（long-hunt 只有 ~13% 是 4+ 目标）；
    // 目标集**外**的威胁无条件救（g125 的 1084 不在 goals [855,604,934] 里，人类走到
    // (16,18) 朝上把它打死，exec 的站位只为 3 个目标服务、在基地旁抖动到被拆）。
    if (this.opts.baseFlatFace <= 0) {
      // 前瞻威胁优先（`huntBaseAhead`）：按敌车速度预测它会不会架到基地射界。
      // 比 `stanceBaseThreat` 的当前朝向判据早，且能抓住「沿基地行横移、炮口不朝基地」的车。
      // **正在打的优先，将要打的让路**：场上已有能直射基地的车时，前瞻威胁不再抢站位目标。
      const candidate =
        this.opts.huntBaseAhead && !baseShooterNow(this.world) && tankCell(player).row >= 18
          ? this.baseAheadThreat()
          : null
      const ahead = candidate
      if (ahead) {
        enemy = ahead
      } else if (this.opts.huntMultiCover && this.deps.goals().length >= 4) {
        const threat = this.stanceBaseThreat()
        if (threat) enemy = threat
      }
    }
    return enemy
  }

  /** 0a. 底行对枪落点（g36 0:08）：进入南下转直击敌车的底行落点，向北对枪。 */
  private trySouthLandingDuel(player: Tank, enemy: Tank | null): StanceDecision | null {
    // 只在「南下截击抖动」（south-intercept）时接管：该策略会在底行来回横移不敢进火线
    // （g36 0:08）。其它策略（bottom-row-priority/sticky 等）本就在推进/守位，强行拉去落点
    // 蹲守只会放空主目标（满池隔离：不加此门 LD-only 净 −5）。
    const prev = this.state.lastStrategy
    if (prev !== 'south-landing-duel') {
      if (prev !== 'south-intercept') return null
      const since = this.state.southInterceptSince
      if (since < 0 || this.world.frame - since < LANDING_DITHER_MIN_TICKS) return null
      if (this.state.southInterceptFlips < LANDING_DITHER_MIN_FLIPS) return null
    }
    const cell = southLandingDuelCell(this.world, player, enemy && enemy.alive ? enemy : null)
    if (cell < 0) return null
    const col = cell % 25
    const row = (cell / 25) | 0
    this.state.stanceEnemyCol = col
    this.state.stanceEnemyRow = row
    this.state.stanceEnemyDir = enemy && enemy.alive ? enemyFacing(enemy) : 'down'
    this.state.stanceTick = 0
    this.state.stanceCell = { col, row }
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy && enemy.alive ? enemy.id : -1
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.southInterceptCell = null
    this.state.southInterceptEnemy = -1
    this.state.lastStrategy = 'south-landing-duel'
    return this.done({ col, row })
  }

  /** 0a2. 死胡同回头对枪（g36 0:13）：预测敌车撞墙立即回头 ⇒ 对齐其行/列对枪压制。 */
  private tryDeadEndReverseDuel(player: Tank, enemy: Tank | null): StanceDecision | null {
    if (!enemy || !enemy.alive || enemy.allegiance !== 'enemy' || (enemy.spawnTimer ?? 0) > 0) {
      if (this.state.reverseDuelEnemy === (enemy ? enemy.id : -1)) {
        this.state.reverseDuelEnemy = -1
        this.state.reverseDuelUntil = -1
        this.state.reverseDuelAxis = ''
        this.state.reverseDuelToward = ''
        this.state.reverseDuelReversed = false
      }
      return null
    }
    const clearLock = (): void => {
      this.state.reverseDuelEnemy = -1
      this.state.reverseDuelUntil = -1
      this.state.reverseDuelAxis = ''
      this.state.reverseDuelToward = ''
      this.state.reverseDuelReversed = false
    }
    // 只在回防/守家语境（DEFEND）触发：普通 HUNT 追击时常规 sticky/站位链本就会
    // 对齐追击并开火，强行锁位反而丢节奏（满池隔离：HUNT 触发是负收益主源）。
    if (!this.deps.inDefendPeriod()) {
      clearLock()
      return null
    }
    // 还有其它 defend target 时不追死胡同回头（基地优先，避免为单车轮战放空守家）。
    if (hasOtherDefendThreat(this.world, enemy.id)) {
      clearLock()
      return null
    }
    const frame = this.world.frame
    const gapOf = (): number => {
      const gapX = Math.max(0, enemy.x - (player.x + player.w), player.x - (enemy.x + enemy.w))
      const gapY = Math.max(0, enemy.y - (player.y + player.h), player.y - (enemy.y + enemy.h))
      return gapX + gapY
    }
    const axisNow: 'h' | 'v' =
      Math.abs(enemy.vx) > Math.abs(enemy.vy)
        ? 'h'
        : Math.abs(enemy.vy) > Math.abs(enemy.vx)
          ? 'v'
          : enemy.dir === 'left' || enemy.dir === 'right'
            ? 'h'
            : 'v'
    if (this.state.reverseDuelEnemy === enemy.id && frame <= this.state.reverseDuelUntil) {
      const perp =
        this.state.reverseDuelAxis === 'h'
          ? Math.abs(player.y + player.h / 2 - (enemy.y + enemy.h / 2))
          : Math.abs(player.x + player.w / 2 - (enemy.x + enemy.w / 2))
      const lockAlign = laneAlignDir(player, enemy)
      // 锁定延续条件：敌车尚未回头时保持；观察到回头后，只要仍沿回头方向开向玩家
      // 就保持，掉头/横转/远离 / 对齐被挡 ⇒ 立即释放，不原地干等。
      const toward = this.state.reverseDuelToward
      if (toward !== '' && enemy.dir === toward) this.state.reverseDuelReversed = true
      const headingBack = toward !== '' && enemy.dir === toward
      const okPhase = this.state.reverseDuelReversed ? headingBack : true
      if (
        okPhase &&
        alignedLaneClear(this.world, player, enemy, this.state.reverseDuelAxis === 'h') &&
        this.state.reverseDuelAxis === axisNow &&
        gapOf() <= 8 * CELL &&
        perp <= 2 * CELL &&
        !(lockAlign && pixelStepBlocked(this.world, player, lockAlign, Math.max(0.5, player.speed)))
      ) {
        return this.setReverseDuelStance(player, enemy, axisNow)
      }
      clearLock()
    }
    const rev = deadEndReverseDir(this.world, enemy, DEAD_END_REVERSE_TICKS)
    if (!rev) return null
    // 判据比开火频率不比 kind（用户口径 2026-12-28）：更快的敌车不做反向对枪伏击。
    if (!(enemy.fireCooldown >= player.fireCooldown)) return null
    if (!soloDuelAdvantage(this.world, player, enemy)) return null
    const horizontal = rev === 'left' || rev === 'right'
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    // 只伏击「迎面回头」的敌车：回头方向必须指向玩家一侧，否则不追。
    if (
      rev === 'left'
        ? !(pcx < ecx)
        : rev === 'right'
          ? !(pcx > ecx)
          : rev === 'up'
            ? !(pcy < ecy)
            : !(pcy > ecy)
    ) {
      return null
    }
    if (gapOf() > 5 * CELL) return null
    // 已贴身（间隙 < 2 格）：常规 sticky/对枪就在打，再横移对齐只会丢节奏（满池隔离 stage23）。
    if (gapOf() < 2 * CELL) return null
    // 只处理守家近区：敌车远在上半场时不为单车轮战放空守家（满池隔离 stage30 顶行触发）。
    if (tankCell(enemy).row < GRID - 10) return null
    // 玩家必须正朝敌车方向（0:13 是「朝它开火后它回头」）：不朝它时常规追击/站位链本就会
    // 转过去打，强行锁位改对齐反而丢节奏（满池隔离 stage16 触发）。
    const dirToEnemy: Direction = horizontal
      ? ecx >= pcx
        ? 'right'
        : 'left'
      : ecy >= pcy
        ? 'down'
        : 'up'
    if (player.dir !== dirToEnemy) return null
    const perp = horizontal ? Math.abs(pcy - ecy) : Math.abs(pcx - ecx)
    if (perp > CELL) return null
    // 对齐所需的那一步被地形挡住 ⇒ 不触发（否则锁定期原地干站 120 拍）。
    const align = laneAlignDir(player, enemy)
    if (align && pixelStepBlocked(this.world, player, align, Math.max(0.5, player.speed))) {
      return null
    }
    // 对齐后线路被砖/钢/基地挡住 ⇒ 触发也开不出枪，只会原地干站。
    if (!alignedLaneClear(this.world, player, enemy, horizontal)) return null
    this.state.reverseDuelEnemy = enemy.id
    this.state.reverseDuelUntil = frame + 120
    this.state.reverseDuelAxis = horizontal ? 'h' : 'v'
    this.state.reverseDuelToward = rev
    this.state.reverseDuelReversed = false
    return this.setReverseDuelStance(player, enemy, horizontal ? 'h' : 'v')
  }

  private setReverseDuelStance(player: Tank, enemy: Tank, axis: 'h' | 'v'): StanceDecision {
    const pc = tankCell(player)
    let col = pc.col
    let row = pc.row
    if (axis === 'h') {
      row = Math.max(0, Math.min(GRID - 2, Math.floor(enemy.y / CELL)))
    } else {
      col = Math.max(0, Math.min(GRID - 2, Math.floor(enemy.x / CELL)))
    }
    const cell = { col, row }
    this.state.stanceEnemyCol = Math.floor(enemy.x / CELL)
    this.state.stanceEnemyRow = Math.floor(enemy.y / CELL)
    this.state.stanceEnemyDir = enemyFacing(enemy)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.lastStrategy = 'dead-end-reverse-duel'
    return this.done(cell)
  }

  /** 0b00. g11 0:26：能迅速进入南下转直击敌车所在列 ⇒ 站到该列敌车上方 2 行，边赶路边向下开火。 */
  private trySouthColumnChase(player: Tank, enemy: Tank): StanceDecision | null {
    if (
      this.world.baseHp <= 0 ||
      this.world.freezeTimer > 0 ||
      this.deps.fenceActive() ||
      southRowsToBottom(player) <= 0
    ) {
      return null
    }
    if (!enemy || !enemy.alive || !southReturnWorthy(this.world, player, enemy)) return null
    if (this.world.baseHp >= this.world.baseMaxHp) return null
    // 敌车已逼近底行（urgent）时入列追击让位底行封路/拦截（与 southQuickChaseActive 同门），
    // 避免 0:37 已来不及背击却把回防玩家拉去 (6,18) 造成北-西-南摇摆。
    if (southReturnUrgent(player, enemy)) return null
    if (!southCanChaseColumn(this.world, player, enemy)) return null
    if (hasOtherDefendThreat(this.world, enemy.id)) return null
    const cell = southColumnChaseCell(this.world, player, enemy)
    if (!cell) return null
    // 封路位已在敌车同列时走 `south-rush-block`（近基地封路格），只有跨列才需专门入列追击。
    const block = southReturnBlockCell(this.world, player, enemy)
    if (block && block.col === tankCell(enemy).col) return null
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    this.state.stanceEnemyCol = ec
    this.state.stanceEnemyRow = er
    this.state.stanceEnemyDir = enemyFacing(enemy)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.southInterceptCell = null
    this.state.southInterceptEnemy = -1
    this.state.lastStrategy = 'south-column-chase'
    return this.done(cell)
  }

  /**
   * g151 0:34：并道到南下转直击敌车所在列，在其落位底行前持续背击击杀。
   * 只有在 `southBackstabPlan` 算出可击杀路线时才接管，优先于底行中间拦截。
   */
  private trySouthBackstab(
    player: Tank,
    enemy: Tank | null,
    tracked: Tank | null,
  ): StanceDecision | null {
    if (
      this.world.baseHp <= 0 ||
      this.world.freezeTimer > 0 ||
      this.deps.fenceActive() ||
      !player.alive ||
      southRowsToBottom(player) <= 0 ||
      // 冰面禁用恒速背击计划：southBackstabPlan 的 tv/th 按普通地面恒速算（16px 横移按 ~14 拍估），
      // 而冰面低牵引 + 轴锁换轴需连续 ~21–33 拍同向输入且期间纵向减速滑行，模型行程与引导格在冰上
      // 物理不可达（s28-t19 在冰面反复东转 x 零位移并被拉到自家环墙北侧禁射走廊）。交回南下回防/常规追击。
      this.world.isTankOnIce(player)
    ) {
      return null
    }
    let target: Tank | null = enemy && enemy.alive && enemy.allegiance === 'enemy' ? enemy : null
    let plan = target ? southBackstabPlan(this.world, player, target) : null
    if (!plan && tracked && tracked !== target && tracked.alive && tracked.allegiance === 'enemy') {
      const alt = southBackstabPlan(this.world, player, tracked)
      if (alt) {
        plan = alt
        target = tracked
      }
    }
    if (!plan || !target) return null
    const cell = { col: plan.guideCol, row: plan.guideRow }
    const ec = (target.x / CELL) | 0
    const er = (target.y / CELL) | 0
    this.state.stanceEnemyCol = ec
    this.state.stanceEnemyRow = er
    this.state.stanceEnemyDir = enemyFacing(target)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = target.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.southInterceptCell = null
    this.state.southInterceptEnemy = -1
    this.state.lastStrategy = 'south-backstab'
    return this.done(cell)
  }

  /** 0b0. 南下转直击立即回防：去全部需回防威胁中靠近基地的底行封路格（g5 0:15 / g11 0:26）。 */
  private trySouthRushBlock(player: Tank, enemy: Tank): StanceDecision | null {
    if (
      this.world.baseHp <= 0 ||
      this.world.freezeTimer > 0 ||
      this.deps.fenceActive() ||
      southRowsToBottom(player) <= 0
    ) {
      return null
    }
    if (!enemy || !enemy.alive) return null
    const returning = this.state.lastStrategy === 'south-rush-block'
    // 2026-12-28（hard-s34 t25）：玩家在上半区、目标为南下直击威胁（southStrikeThreat）⇒
    // 立即回防底行封路格（不等基地掉血/冲刺距离门），避免被 mid-lane-post 拉进中路死胡同；
    // 已进入 south-rush-block 回防途中则持续到抵达底行（不因刚进下半区半途放弃）。
    const upperReturn =
      midLanePostMapEligible(this.world) &&
      southStrikeThreat(this.world, enemy) &&
      (centerCell(player).row < LOWER_HALF_HUNT_ROW || returning) &&
      !hasOtherDefendThreat(this.world, enemy.id)
    if (!upperReturn && !southReturnWorthy(this.world, player, enemy)) return null
    // 保持 g5/g17 既有触发面（冲刺距离比）；基地受损的近身 g11 情形可扫同场威胁取封路格。
    const dashCond = southDashCondition(player, enemy)
    // 敌车已逼近底行（urgent）时由 g17 贴近底行封路格接管，避免与 rush-block 的基地侧候选格来回切换。
    const quick =
      !dashCond &&
      this.world.baseHp < this.world.baseMaxHp &&
      !southReturnUrgent(player, enemy) &&
      southCanChaseColumn(this.world, player, enemy)
    // g5-t2500 0:07（用户口径 2026-12-21）：敌车纵坐标 ≥ 玩家纵坐标 × 2 ⇒ 立即回防，
    // 回防路线优先选南向（去基地侧封路格）。
    const deepDash = southDeepStrikeThreat(this.world, player, enemy)
    if (!dashCond && !quick && !deepDash && !upperReturn) return null
    if (hasOtherDefendThreat(this.world, enemy.id)) return null
    let block = quick
      ? southReturnBlockCell(this.world, player, enemy)
      : southRushBlockCell(this.world, player, enemy)
    let lockEnemy = enemy
    if (!block && upperReturn) {
      // 当前目标是中路直击车（无侧向封路格）：回防承诺仍指向全场最紧迫的
      // southStrikeThreat（距底行最近且有合法封路格者），不被刚出生的中路 ST 拉走。
      const tanks = this.world.allTanks
      let bestRows = 999
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || !southStrikeThreat(this.world, t)) continue
        const rows = southRowsToBottom(t)
        if (rows <= 0 || rows >= bestRows) continue
        if (t.id !== enemy.id && hasOtherDefendThreat(this.world, t.id)) continue
        const b = southRushBlockCell(this.world, player, t)
        if (!b || b.row < GRID - 2) continue
        bestRows = rows
        block = b
        lockEnemy = t
      }
    }
    if (!block || block.row < GRID - 2) return null
    const ec = (lockEnemy.x / CELL) | 0
    const er = (lockEnemy.y / CELL) | 0
    this.state.stanceEnemyCol = ec
    this.state.stanceEnemyRow = er
    this.state.stanceEnemyDir = enemyFacing(lockEnemy)
    this.state.stanceTick = 0
    this.state.stanceCell = block
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = lockEnemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.southInterceptCell = null
    this.state.southInterceptEnemy = -1
    this.state.lastStrategy = 'south-rush-block'
    return this.done(block)
  }

  /** 0b. 南下转直击距底行 ≤4 格 ⇒ 直接守敌人底行列与基地之间的底行封路格（g17）。 */
  private trySouthApproachBlock(
    player: Tank,
    enemy: Tank,
    ec: number,
    er: number,
    eDir: Direction,
  ): StanceDecision | null {
    if (
      this.world.baseHp <= 0 ||
      this.world.freezeTimer > 0 ||
      this.deps.fenceActive() ||
      !southBottomApproachThreat(this.world, enemy) ||
      tankCell(enemy).row >= GRID - 2
    ) {
      return null
    }
    const block = southApproachBlockCell(this.world, player, enemy)
    if (!block || block.row < GRID - 2) return null
    this.state.stanceEnemyCol = ec
    this.state.stanceEnemyRow = er
    this.state.stanceEnemyDir = eDir
    this.state.stanceTick = 0
    this.state.stanceCell = block
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.southInterceptCell = null
    this.state.southInterceptEnemy = -1
    this.state.lastStrategy = 'south-approach-block'
    return this.done(block)
  }

  /** 0c. 中路无钢图、无 DEFEND/PICKUP 目标 ⇒ 驻守中路附近（2026-12-22 s34 用户口径）。
   *  站位结果按 6 拍 / 地形 revision 缓存，避免每拍 walkDistField 分配。 */
  private tryMidLanePost(player: Tank, enemy: Tank): StanceDecision | null {
    if (this.opts.baseFlatFace > 0) return null
    if (!midLaneNoSteel(this.world)) return null
    const midBreached = midLaneBreached(this.world)
    // 中路被凿穿时守中路优先于 DEFEND/PICKUP 标记（hard-s08 问题3）：
    // 否则一个远处 decoy 拾取或预防性 DEFEND 标记就会把玩家拉离中路走廊。
    if (!midBreached) {
      const goals = this.deps.goals()
      for (let i = 0; i < goals.length; i++) {
        const ty = goals[i]!.type
        if (ty === GOAL_DEFEND || ty === GOAL_PICKUP) return null
      }
    }
    // 有敌车进入下半区 ⇒ 交给下半区 hunt（Rule2 走下半区路线/凿墙），不把玩家钉在中路。
    const tanks = this.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy') continue
      if (centerCell(t).row >= LOWER_HALF_HUNT_ROW) return null
    }
    const frame = this.world.frame
    const rev = this.world.tileMap.revision
    if (this.midPostFrame < 0 || frame - this.midPostFrame >= 6 || rev !== this.midPostRevision) {
      this.midPostCell = midLanePostCell(this.world, player)
      this.midPostFrame = frame
      this.midPostRevision = rev
    }
    const cell = this.midPostCell
    if (!cell) return null
    this.state.stanceEnemyCol = (enemy.x / CELL) | 0
    this.state.stanceEnemyRow = (enemy.y / CELL) | 0
    this.state.stanceEnemyDir = enemyFacing(enemy)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.lastStrategy = 'mid-lane-post'
    return this.done(cell)
  }

  /** 0d. 南下波提前回防：≥2 辆敌车可顺畅进入下半区 ⇒ 提前占下半区据守位。
   *  结果按 6 拍 / 地形 revision 缓存（纯几何扫描含步行距离场，避免每拍分配与重算）。 */
  private tryLowerHalfGuard(player: Tank, enemy: Tank): StanceDecision | null {
    if (this.world.baseHp <= 0 || this.world.freezeTimer > 0) return null
    // DEFEND 期不抢已有回防链（满池归因：id=517 守家时被拉去下半区据守格，放空当前 defend 威胁）。
    if (this.deps.inDefendPeriod()) return null
    const active = this.state.lastStrategy === 'lower-half-guard'
    // 只在玩家仍处上半区且临近分界线（中心行 ∈ {下半区起始行-2, 下半区起始行-1}）时发起：
    // 深处上半区不打断当前交战/追击（满池消融：从 row9/10 拉起会丢掉大量已占优局）；
    // 已在下半区的守家/底行策略不被本策略拉走；发起后允许持续据守到下半区据守格。
    if (!active && !atSouthWaveGuardBand(player)) return null
    if (southboundLowerHalfWaveCount(this.world) < SOUTH_WAVE_MIN_ENEMIES) return null
    const frame = this.world.frame
    const rev = this.world.tileMap.revision
    if (
      this.lowerGuardFrame < 0 ||
      frame - this.lowerGuardFrame >= 6 ||
      rev !== this.lowerGuardRevision
    ) {
      this.lowerGuardCell = lowerHalfGuardCell(this.world, player)
      this.lowerGuardFrame = frame
      this.lowerGuardRevision = rev
    }
    const cell = this.lowerGuardCell
    if (!cell) return null
    this.state.stanceEnemyCol = (enemy.x / CELL) | 0
    this.state.stanceEnemyRow = (enemy.y / CELL) | 0
    this.state.stanceEnemyDir = enemyFacing(enemy)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.southInterceptCell = null
    this.state.southInterceptEnemy = -1
    this.state.lastStrategy = 'lower-half-guard'
    return this.done(cell)
  }

  /** 0b. 中路无钢关卡：中路敌车纵向可直击基地 ⇒ 驻扎中路对枪/挡枪（g14 0:12 用户口径）；
   *  2026-12-25（hard-s08 问题3）：直击位敌车按位置口径（中路凿穿、弹带内基地列裸奔）也走同一条
   *  守位——即使环墙顶只破一列（lane='ring'）或敌车转头朝上，也必须在敌车与基地之间对消/挡枪，
   *  不被 sticky/pickStance 拉去北岸（如 (11,4)）或西边捡 repair。 */
  private tryMidLaneGuard(player: Tank): StanceDecision | null {
    // 与 resolveStanceTarget 同门：baseFlatFace>0（defend1 工作点）整族不换站位目标。
    if (this.opts.baseFlatFace > 0) return null
    const midThreat = midLaneDirectThreat(this.world)
    // 位置口径的直击位只在敌车当前朝下（炮口正对基地）时触发中路守位；敌车转头朝上时
    // 交给既有 defend-hold/sticky 保持原位，避免覆盖 g41 pin-wait / §91 侧翼拦截等既有分支。
    // 例外（用户口径 2026-12-29 hard-s08）：无钢关 + 中路每列 ≤1 层砖 + 该车正沿中路纵向
    // 移动 ⇒ 它随时可能撞墙回头继续射击基地，此时即使背朝基地也必须立即回中路据守。
    // 问题 1 的临凿穿形态（每列还剩 1 层砖）三个既有 threat 查询都可能为 null，
    // 此时用 midLaneImminentPick 兜底取最逼近基地的那辆纵向车，而不是直接放行给其它策略。
    let threat: Tank | null = midThreat
    if (!threat) {
      const cand = directBaseLaneThreat(this.world) ?? midLaneBreachThreat(this.world)
      // 背朝基地的「马上撞上边缘回头」例外限定在中路北段（足迹行 ≤6）：
      // 已在南段的中路车背朝基地不急着追，否则会把玩家从中/南段拉去追一个
      // 暂时朝上远离基地的目标（Battlement 1433 t2462 #364 row14 朝上）。
      if (
        cand &&
        (cand.dir === 'down' ||
          (tankCell(cand).row <= 3 && midLaneImminentThreat(this.world, cand)))
      ) {
        threat = cand
      } else {
        threat = null
      }
    }
    if (!threat) return null
    // 守位滞回：锁定窗口内且旧格仍成立（仍挡在敌车与基地之间 / 仍同横带破墙火线）
    // 就继续用旧格，不因敌车上下抖一格而每拍重选、把玩家来回拉扯。
    const prev = this.state.stanceCell
    const fresh = midThreat
      ? midLaneGuardCell(this.world, player, midThreat)
      : directLaneGuardCell(this.world, player, threat)
    const holding =
      midLaneImminentThreat(this.world, threat) &&
      this.state.lastStrategy === 'mid-lane-guard' &&
      prev !== null &&
      (fresh === null || fresh.col !== prev.col || fresh.row >= prev.row) &&
      this.state.stanceLockEnemy === threat.id &&
      this.world.frame < this.state.stanceLockUntil &&
      guardCellStillValid(this.world, player, threat, prev)
    const cell = holding ? prev : fresh
    if (!cell) return null
    this.state.stanceEnemyCol = (threat.x / CELL) | 0
    this.state.stanceEnemyRow = (threat.y / CELL) | 0
    this.state.stanceEnemyDir = enemyFacing(threat)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = threat.id
    if (!holding) this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.lastStrategy = 'mid-lane-guard'
    return this.done(cell)
  }

  /** 1. DEFEND 原地守位（错开半行/半格可安全命中且敌火被地形挡住 ⇒ 不换行；仅其它威胁时清缓存）。 */
  private tryDefendHold(player: Tank, enemy: Tank, flank: boolean): StanceDecision | null {
    // DEFEND HUNT：当前实际站位与目标错开半行/半格能安全命中、且预测敌火被地形挡住
    // ⇒ 对该目标不需要换行（g36 0:01 自毁环墙）。不硬性保持：仅当上一拍正是由本分支
    // 返回的守位格、且本拍出现其它更紧急基地威胁时，才立刻清掉该格的 stance 缓存；
    // 几何/暴露失效沿用 24 拍站位锁，避免条件逐拍抖动（600 局 A/B：全量清 422 /
    // 安全失效也清 421 / 仅 other 清 433）。
    if (!flank && this.deps.currentGoalDefend()) {
      // g24 0:34：基地残血、追踪的正是「南下转直击」威胁、玩家还没到底行时，原地守位
      // （`holdDefendShotCell` 三条件成立会返回玩家自身格 ⇒ standingAtGoal 空路径、
      // 23 拍不动）等于把南下车放到基础行弹道。交回后面的 `tryBottomRowPriority`
      // 封路/对消（用户口径：该时刻应立刻向南直冲底行）。
      const wDef = this.world
      if (
        wDef.baseHp > 0 &&
        southRowsToBottom(player) > 0 &&
        ((wDef.baseHp <= 70 && southLanePriorityThreat(wDef, enemy)) ||
          (southStrikeThreat(wDef, enemy) &&
            (tankCell(player).row < tankCell(enemy).row ||
              bottomRowLaneThreat(wDef.tileMap, enemy, wDef.frame))))
      ) {
        this.state.holdStanceCell = null
        return null
      }
      const hold = this.holdDefendShotCell(player, enemy)
      if (hold.cell) {
        this.state.holdStanceCell = hold.cell
        this.state.stanceEnemyCol = (enemy.x / CELL) | 0
        this.state.stanceEnemyRow = (enemy.y / CELL) | 0
        this.state.stanceEnemyDir = enemyFacing(enemy)
        this.state.stanceTick = 0
        this.state.stanceCell = hold.cell
        this.state.stanceFace = 0
        this.state.stanceLockEnemy = enemy.id
        this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        this.state.lastStrategy = 'defend-hold'
        return this.done(hold.cell)
      }
      if (this.state.holdStanceCell) {
        const h = this.state.holdStanceCell
        // 仅「出现其它更紧急基地威胁」时立刻清掉守位缓存；因几何/暴露失效则沿用 24 拍站位锁，
        // 避免条件逐拍抖动把守位格清空（600 局 A/B：全量清 422 / 安全失效清 421 / 仅 other 433）。
        const stale =
          this.state.stanceCell &&
          this.state.stanceCell.col === h.col &&
          this.state.stanceCell.row === h.row
        if (hold.miss === 'other' && stale) {
          this.state.stanceCell = null
          this.state.stanceTick = 0
          this.state.stanceLockEnemy = -1
          this.state.stanceLockUntil = -1
          this.state.stanceEnemyCol = -1
          this.state.stanceEnemyRow = -1
          this.state.holdStanceCell = null
        } else if (!stale) {
          this.state.holdStanceCell = null
        }
      }
    } else {
      this.state.holdStanceCell = null
    }
    return null
  }

  /** 2a. 基地残血 + 南下转直击：先驻底行封弹道格（g106/g13）。 */
  private tryBottomRowPriority(
    player: Tank,
    enemy: Tank,
    ec: number,
    er: number,
    eDir: Direction,
  ): StanceDecision | null {
    // 基地残血 + 目标正在「南下转直击」（用户口径 2026-12-17 g106 0:05）：优先驻扎底行
    // 封弹道格等它到位（对消/阻挡底行横射炮弹），不北上追远车。`bottomRowInterceptCell`
    // 只在威胁位于基地左侧/右侧时给出最底两行的封路格；退化时交回后续逻辑。
    if (
      this.world.baseHp > 0 &&
      this.world.baseHp <= 70 &&
      this.world.freezeTimer <= 0 &&
      !this.deps.fenceActive() &&
      southLanePriorityThreat(this.world, enemy)
    ) {
      const pcB = tankCell(player)
      const acceptable = (
        b: { col: number; row: number } | null,
        stE: Tank,
        u: boolean,
      ): boolean => {
        if (!b) return false
        const erow = (stE.y / CELL) | 0
        const cov =
          b.col >= pcB.col && b.col <= pcB.col + 1 && b.row >= pcB.row && b.row <= pcB.row + 1
        return (b.row >= GRID - 2 || pcB.row < erow) && (u || !cov)
      }
      // 双侧 ST 且玩家已在二者南侧、能先到底行：优先按一击毙命 / 环墙破损侧算拦截格；
      // 但必须自身通过本策略的接纳条件（否则保留原 tracked enemy 的拦截格，绝不退成 null）。
      const dual = dualSouthSidePlan(this.world, player)
      const dualBlock =
        dual && dual.target.id !== enemy.id
          ? bottomRowInterceptCell(this.world, player, dual.target)
          : null
      const stE =
        dual &&
        dualBlock &&
        acceptable(dualBlock, dual.target, this.bottomBlockUseful(player, dual.target, dualBlock))
          ? dual.target
          : enemy
      const block = stE === enemy ? bottomRowInterceptCell(this.world, player, enemy) : dualBlock
      const useful = this.bottomBlockUseful(player, stE, block)
      if (acceptable(block, stE, useful)) {
        this.state.stanceEnemyCol = ec
        this.state.stanceEnemyRow = er
        this.state.stanceEnemyDir = eDir
        this.state.stanceTick = 0
        this.state.stanceCell = block
        this.state.stanceFace = 0
        this.state.stanceLockEnemy = enemy.id
        this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        this.state.southInterceptCell = null
        this.state.southInterceptEnemy = -1
        this.state.lastStrategy = 'bottom-row-priority'
        return this.done(block)
      }
    }
    return null
  }

  /**
   * 撤退 defend/基地带敌车的后方背击（2026-12-27 hard-s24 t1252 问题3）：
   * 敌车向远离基地的方向（向北）移动时，玩家切入其后方（南侧/基地侧半带）同列背击，
   * 站位行不低于敌车中心行，避免并行北上追击把自己也带离基地；粘滞沿用当前有效格防抖。
   */
  private tryRetreatBackstab(player: Tank, enemy: Tank, flank: boolean): StanceDecision | null {
    if (flank || !isNearRetreatingBaseEnemy(enemy, player)) return null
    if (!this.deps.currentGoalDefend() && dBaseOf(enemy) > 12) return null
    const pc = tankCell(player)
    const minRow = Math.min(GRID - 2, Math.max(0, Math.floor((enemy.y + enemy.h / 2) / CELL)))
    const baseCol = Math.floor((enemy.x + enemy.w / 2) / CELL)
    const pickInPass = (requireSafe: boolean): { cell: Cell; score: number } | null => {
      let best: Cell | null = null
      let bestScore = Infinity
      for (let row = GRID - 2; row >= minRow; row--) {
        for (let col = baseCol - 2; col <= baseCol + 1; col++) {
          if (col < 0 || col >= GRID - 1) continue
          if (!isPassable(this.world.tileMap, col, row, false)) continue
          const score =
            Math.abs(col - pc.col) +
            Math.abs(row - pc.row) +
            (row < pc.row ? (pc.row - row) * 2 : 0)
          if (best !== null && score >= bestScore) continue
          const hit = predictHitTickAt(
            this.world,
            col * CELL,
            row * CELL,
            player.w,
            player.h,
            player.bulletSpeed,
            enemy,
            'up',
            false,
            0,
            enemy.vx,
            enemy.vy,
          )
          if (hit < 0) continue
          if (requireSafe && this.stanceCellUnsafe(player, { col, row })) continue
          bestScore = score
          best = { col, row }
        }
      }
      return best ? { cell: best, score: bestScore } : null
    }
    let chosen = pickInPass(true) ?? pickInPass(false)
    const prev = this.state.stanceCell
    if (prev && this.state.lastStrategy === 'retreat-backstab') {
      let prevValid = -1
      if (prev.row >= minRow && isPassable(this.world.tileMap, prev.col, prev.row, false)) {
        prevValid = predictHitTickAt(
          this.world,
          prev.col * CELL,
          prev.row * CELL,
          player.w,
          player.h,
          player.bulletSpeed,
          enemy,
          'up',
          false,
          0,
          enemy.vx,
          enemy.vy,
        )
      }
      if (prevValid >= 0) {
        const prevScore =
          Math.abs(prev.col - pc.col) +
          Math.abs(prev.row - pc.row) +
          (prev.row < pc.row ? (pc.row - prev.row) * 2 : 0)
        if (!chosen || prevScore <= chosen.score + 2) chosen = { cell: prev, score: prevScore }
      }
    }
    if (!chosen) return null
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    this.state.stanceEnemyCol = ec
    this.state.stanceEnemyRow = er
    this.state.stanceEnemyDir = enemyFacing(enemy)
    this.state.stanceTick = 0
    this.state.stanceCell = chosen.cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.lastStrategy = 'retreat-backstab'
    return this.done(chosen.cell)
  }

  /** 2b. 基地受损 + 南下直射威胁：按预测轨迹取拦截格（g13）。 */
  /**
   * south-intercept 选格：玩家本人对付偏侧远端南下的 ST 敌车（非底行态）时优先用「南下路径近旁」
   * 护送格（先侧击再并道背击），无合适格或其它情形沿用原 southLaneInterceptCell 结果。
   * 只替换格坐标，不改变 trySouthIntercept 的触发条件与策略名，因此不会覆盖 sticky 等其它策略。
   */
  private southInterceptCellFor(player: Tank, enemy: Tank): Cell | null {
    const def = southLaneInterceptCell(this.world, player, enemy)
    if (!player.isPlayer) return def
    if (enemy.dir !== 'down' || (enemy.vy ?? 0) <= 0.05) return def
    if (tankCell(player).row >= GRID - 2) return def
    const cCol = Math.floor((enemy.x + enemy.w / 2) / CELL)
    if (Math.abs(cCol - BASE_POS.col) < 4) return def
    const pcCol = tankCell(player).col
    const eTopCol = Math.floor(enemy.x / CELL)
    if (Math.abs(pcCol - eTopCol) < 7) return def
    const esc = southPathEscortCell(this.world, player, enemy, {
      keep: this.state.southInterceptCell,
    })
    return esc ?? def
  }

  private trySouthIntercept(
    player: Tank,
    enemy: Tank,
    ec: number,
    er: number,
    eDir: Direction,
  ): StanceDecision | null {
    // 基地受损且南下直射威胁是主 HUNT（尚未进 DEFEND）⇒ 按双方位置/速度预测轨迹求
    // 最佳拦截格；前往路径交给 replan（A* + fireRoute 沿途开火收益）走最快且最易
    // 顺手打到敌人的路线，途中由 opportunisticFire 只做前向预判开火。
    if (
      this.world.baseHp <= 70 &&
      this.world.freezeTimer <= 0 &&
      !this.deps.currentGoalDefend() &&
      // 玩家在敌车北侧（上方）时不下静态拦截格（会停在远程等它送进火线）：正常站位逻辑
      // 会追着它南下并在抵近底行前开火击杀（g13 0:06 用户口径「应立即追击」）。
      !(tankCell(player).row < ((enemy.y / CELL) | 0)) &&
      southLanePriorityThreat(this.world, enemy)
    ) {
      if (
        this.state.southInterceptEnemy !== enemy.id ||
        this.world.frame - this.state.southInterceptFrame >= 24
      ) {
        this.state.southInterceptCell = this.southInterceptCellFor(player, enemy)
        this.state.southInterceptEnemy = enemy.id
        this.state.southInterceptFrame = this.world.frame
      }
      const block = this.state.southInterceptCell
      if (block) {
        this.state.stanceEnemyCol = ec
        this.state.stanceEnemyRow = er
        this.state.stanceEnemyDir = eDir
        this.state.stanceTick = 0
        this.state.stanceCell = block
        this.state.stanceFace = 0
        this.state.stanceLockEnemy = enemy.id
        this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        if (this.state.lastStrategy !== 'south-intercept') {
          this.state.southInterceptSince = this.world.frame
          this.state.southInterceptDir = player.dir
          this.state.southInterceptFlips = 0
        }
        this.state.lastStrategy = 'south-intercept'
        return this.done(block)
      }
    } else {
      this.state.southInterceptCell = null
      this.state.southInterceptEnemy = -1
    }
    return null
  }

  /**
   * `bottomRowInterceptCell` 返回格是否真是「威胁侧/可打到/可封路」的底行拦截位：
   * ② 退化分支会返回玩家脚下或基地带内的普通格（walk 半径不够/被墙隔开时），
   * 若直接当站位会 goalCell 落在 2×2 足迹内 ⇒ standingAtGoal=true、drive 空路径无限发呆
   * （hard-s34-l2-t49 t2090 出生后坐等拆家）。仅威胁所在一侧（相对基地）的底行格可豁免即时
   * 可打到/可封路检查（g106 玩家已站在敌车→基地之间的底行格等南下车到位）。
   */
  private bottomBlockUseful(
    player: Tank,
    enemy: Tank,
    block: { col: number; row: number } | null,
  ): boolean {
    if (!block) return false
    if (cellCanHit(this.world, player, block.col, block.row, enemy)) return true
    if (sealsLaneAt(this.world, block.col, block.row, enemy)) return true
    const ecol = tankCell(enemy).col
    if (ecol < BASE_POS.col) return block.col < BASE_POS.col
    if (ecol > BASE_POS.col + 1) return block.col > BASE_POS.col + 1
    return false
  }

  /** 2c. DEFEND + 底行横向车威胁：潜入底行封弹丸行（g19）。 */
  private tryBottomRowLane(
    player: Tank,
    enemy: Tank,
    flank: boolean,
    ec: number,
    er: number,
    eDir: Direction,
  ): StanceDecision | null {
    // 无 fence 且底行横向车威胁基地（含当前朝远离基地一侧、随时可回头）：优先潜入底行，
    // 用 2×2 足迹封住弹丸行（用户口径 2026-12-17 g19；2026-12-19 g5 0:20：护盾期/远距离
    // 同样必须继续赶到敌车与基地之间的封路格，并优先靠近基地一侧）。
    // 必须排在站位粘滞/锁之前：旧守位缓存会把玩家钉在基地上方格，永远下不到底行。
    if (
      !flank &&
      this.deps.currentGoalDefend() &&
      !this.deps.fenceActive() &&
      bottomRowLaneThreat(this.world.tileMap, enemy, this.world.frame)
    ) {
      const block = bottomRowInterceptCell(this.world, player, enemy, 24, true)
      // 只有真拿到「最底两行」的封弹道格才强制潜入；退化到基地带内的普通格时交回原守位逻辑，
      // 避免把原本能直射威胁的守位换成更差的带内格。
      // 走位半径不够/被墙隔开时 bottomRowInterceptCell 的 ② 退化会返回玩家脚下
      // （或同侧带内）普通格：goalCell 被 2×2 足迹覆盖且打不到/封不住任何东西 ⇒
      // standingAtGoal=true、drive 空路径原地发呆（hard-s34-l2-t49 t2090 出生后坐等基地被拆）。
      // 非足迹覆盖的旧 fallback 格保持原契约不动，避免收紧站位面造成满池回归。
      const useful = this.bottomBlockUseful(player, enemy, block)
      const pcB = tankCell(player)
      const covered =
        block !== null &&
        block.col >= pcB.col &&
        block.col <= pcB.col + 1 &&
        block.row >= pcB.row &&
        block.row <= pcB.row + 1
      if (block && block.row >= GRID - 2 && (useful || !covered)) {
        this.state.stanceEnemyCol = ec
        this.state.stanceEnemyRow = er
        this.state.stanceEnemyDir = eDir
        this.state.stanceTick = 0
        this.state.stanceCell = block
        this.state.stanceFace = 0
        this.state.stanceLockEnemy = enemy.id
        this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
        this.state.lastStrategy = 'bottom-row-lane'
        return this.done(block)
      }
    }
    return null
  }

  /**
   * 非 DEFEND HUNT 原地安全等线（2026-12-27 hard-s24 l2 t74 问题1）：
   * 玩家当前格安全（0 炮口覆盖、20 拍内无在飞弹命中）、敌车正沿轴向进入当前格侧击火线时，
   * 留在当前格等敌车自己进线（转身即可击中），不为绕背站位横穿敌车炮口弹带。
   * 带 24 拍最长保持与 36 拍冷却，且敌车当前炮口直击基地/环墙时不启用（防长站放车拆家）。
   */
  private trySafeHold(
    player: Tank,
    enemy: Tank,
    flank: boolean,
    soloDuel: boolean,
    lastLifeSpacing: boolean,
  ): StanceDecision | null {
    if (flank || soloDuel || lastLifeSpacing) return null
    const cur = this.deps.goals()[this.deps.goalIdx()]
    if (!cur || cur.type !== GOAL_HUNT) return null
    if (this.deps.currentGoalDefend() || this.deps.inDefendPeriod()) return null
    if (this.deps.shielded(player)) return null
    const lane = laneAhead(this.world, enemy)
    if (lane === 'base' || lane === 'ring') return null
    const active =
      this.state.lastStrategy === 'safe-hold' && this.state.stanceLockEnemy === enemy.id
    if (active && this.world.frame - this.state.safeHoldSince >= SAFE_HOLD_MAX_TICKS) {
      this.state.safeHoldCooldownUntil = this.world.frame + SAFE_HOLD_COOLDOWN_TICKS
      return null
    }
    if (!active && this.world.frame < this.state.safeHoldCooldownUntil) return null
    const pc = tankCell(player)
    if (!isPassable(this.world.tileMap, pc.col, pc.row, false)) return null
    if (muzzleCoverCountAt(this.world, player, player.x, player.y, THREAT_LANE_MAX_CELLS) > 0)
      return null
    if (existingBulletWouldHitStay(this.world, player, 20)) return null
    if (!enemyApproachingSideLine(this.world, player, enemy)) return null
    const cell = active && this.state.stanceCell ? this.state.stanceCell : pc
    if (!active) this.state.safeHoldSince = this.world.frame
    this.state.stanceEnemyCol = (enemy.x / CELL) | 0
    this.state.stanceEnemyRow = (enemy.y / CELL) | 0
    this.state.stanceEnemyDir = enemyFacing(enemy)
    this.state.stanceTick = 0
    this.state.stanceCell = cell
    this.state.stanceFace = 0
    this.state.stanceLockEnemy = enemy.id
    this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    this.state.lastStrategy = 'safe-hold'
    return this.done(cell)
  }

  /** 3. 粘滞/锁定门（stick → lock → stanceHold 漂移延续）。 */
  private trySticky(
    player: Tank,
    enemy: Tank,
    flank: boolean,
    safety: boolean,
    flankStickOk: boolean,
    ec: number,
    er: number,
    eDir: Direction,
  ): StanceDecision | null {
    // g41 0:04：pin-wait 后放敌车继续前行——只要它还在同一轴向前行且尚未越过玩家，
    // 就继续留在原位等侧击机会（不切去其它会把它顶在直击位的正面站位）。
    if (
      this.state.lastStrategy === 'pin-wait' &&
      this.state.stanceCell &&
      this.state.stanceLockEnemy === enemy.id &&
      dBaseOf(enemy) <= 14 &&
      enemyStillApproaching(player, enemy)
    ) {
      this.state.stanceEnemyCol = ec
      this.state.stanceEnemyRow = er
      this.state.stanceEnemyDir = eDir
      this.state.stanceTick += 1
      return this.done(this.state.stanceCell)
    }
    // 站位粘滞（`huntStanceStick`）：上一拍站位现在仍能打中同一目标 ⇒ 继续用，不因敌人挪一格重选。
    // 每拍验证「还能打」；不能打立即落到下面的正常重选。
    if (
      this.opts.huntStanceStick &&
      this.state.stanceCell &&
      this.state.stanceLockEnemy === enemy.id &&
      flankStickOk
    ) {
      const st = this.state.stanceCell
      // s19 Frozen Field（2026-12-23）：粘滞位安全门只看 arrive+12 拍；玩家刚开过火、
      // 冷却还剩几十拍时，敌车下一发在冷却期内落到该格也判安全 ⇒ 站在炮口线上等枪。
      // 把窗口放宽到「玩家装好下一发之前」，并封顶 STICKY_RELOAD_HAZARD_MAX_TICKS：
      // 不封顶会过早放弃守家/封路粘滞位（满池 baseDead 翻转），20 拍覆盖近距对枪的
      // 实弹到达窗口（诊断 70/73 受击在敌开火后 ≤30 拍、中位 6 拍）而不扰动守位。
      const iv = player.nextFireInterval ?? 0
      const sinceFire = this.world.frame * TICK_MS - (player.lastFire ?? -9999)
      const reloadTicks = iv > 0 && sinceFire < iv ? Math.ceil((iv - sinceFire) / TICK_MS) : 0
      const stHazard =
        safety &&
        (flank || this.state.stanceFace <= 1) &&
        (this.stanceCellUnsafe(player, st) ||
          (reloadTicks > 12 &&
            cellWouldBeHit(
              this.world,
              player,
              st.col,
              st.row,
              Math.max(1, Math.round(stanceArriveTicks(player, st))),
              Math.min(reloadTicks, STICKY_RELOAD_HAZARD_MAX_TICKS),
            )))
      const dEnemy = Math.abs(st.col - ec) + Math.abs(st.row - er)
      // **粘滞位的弹道安全门**：只排「下一拍就会挨实弹」的位（`threatAt`），不排「在敌车火线带里」
      // ——后者几乎对所有守位都成立，会把粘滞变成每拍重选（整局 120→87 的反例）。
      // 护盾期子弹打不穿盾 ⇒ 不需要因实弹重选站位。
      const stUnderFire =
        !this.deps.shielded(player) &&
        threatAt(this.world, st, tankCell(player), undefined, player) >= THREAT_BULLET_PENALTY
      // **只在「贴着位」或「敌车贴身」时粘**（2026-12-14 细化）：远程锁定几拍前选的格会把路径
      // 锁死（整局 W→输 的样本），但贴身火并时来回重选站位就是挨枪的主因（g61 的 460 拍 0 发）。
      const pcNow = tankCell(player)
      const dStance = Math.abs(st.col - pcNow.col) + Math.abs(st.row - pcNow.row)
      const dPlayerEnemy = Math.abs(pcNow.col - ec) + Math.abs(pcNow.row - er)
      // s19（2026-12-23）dPlayerEnemy 的双向最优环境（满池翻转分析拆出 A/B 两向）：
      // A（让位）：非最后一命、低血（≤1/3 血）、非守家、基地满血时，若玩家离旧粘滞位很远
      //   （dStance>2）且旧位贴近敌车（dEnemy<=3），不再坚持旧位——否则玩家会隔着半张图走向
      //   旧射击位，中途被第三方补枪；先重选近位/安全位。dPlayerEnemy>4，或 =4 且侧/背射
      //   （stanceFace>=2）才算真远。
      // B（最后一命）：不再靠粘滞位硬撑，改走 pickGeneralStance 的保守间距模式
      //   （见 selectStance::lastLifeSpacing）：对 ≥10 格的 armor 目标禁贴脸、优先背/侧击与
      //   3..6 格中距位，不因绕背横穿地图（距离权重 8）。
      const dropRemoteLowHp =
        dStance > 2 &&
        (dPlayerEnemy > 4 || (dPlayerEnemy === 4 && this.state.stanceFace >= 2)) &&
        player.hp * 3 <= player.maxHp &&
        this.world.lives > 1 &&
        !this.deps.inDefendPeriod() &&
        this.world.baseHp >= this.world.baseMaxHp
      if (
        dEnemy <= 12 &&
        !stUnderFire &&
        !stHazard &&
        !dropRemoteLowHp &&
        (dStance <= 2 || dEnemy <= 3)
      ) {
        for (let i = 0; i < AIM_DIRS.length; i++) {
          if (
            predictHitTickAt(
              this.world,
              st.col * CELL,
              st.row * CELL,
              player.w,
              player.h,
              player.bulletSpeed,
              enemy,
              AIM_DIRS[i]!,
              false,
            ) >= 0
          ) {
            this.state.stanceEnemyCol = ec
            this.state.stanceEnemyRow = er
            this.state.stanceEnemyDir = eDir
            this.state.stanceTick = 0
            this.state.lastStrategy = 'sticky'
            return this.done(st)
          }
        }
      }
    }
    // 站位时间锁（`huntStanceLock`）：选定后 `HUNT_STANCE_LOCK_TICKS` 拍内不重选，除非目标换了
    // 或连续 `HUNT_STANCE_LOCK_UNLOCK_NOSOL` 拍无射击解（站位真的废了）。
    if (
      this.opts.huntStanceLock &&
      this.state.stanceCell &&
      this.state.stanceLockEnemy === enemy.id &&
      this.world.frame < this.state.stanceLockUntil &&
      flankStickOk &&
      !(
        safety &&
        (flank || this.state.stanceFace <= 1) &&
        this.stanceCellUnsafe(player, this.state.stanceCell)
      )
    ) {
      this.deps.stats.stanceLocks += 1
      this.state.lastStrategy = 'lock'
      return this.done(this.state.stanceCell)
    }
    // 站位滞后（`stanceHold`，缺省 0 = 旧行为：敌车换格就重选）：
    // 敌车在移动 ⇒ `ec/er` 每拍都变 ⇒ 旧判据等于**每拍重选站位**，目标格跟着敌人滑，
    // 路径每拍重启；配合「同方向至少握 TURN_HOLD_TICKS 拍」的转向闸，坦克会在 2×2 区域里
    // 绕圈而不是推进（实测 g17-991：68 拍内只换 4 步、0 开枪、基地被拆）。
    // 这里改成「敌车漂移 ≤ stanceHold 格就沿用旧站位」，给路径一个能走完的窗口。
    const drift =
      Math.abs(ec - this.state.stanceEnemyCol) + Math.abs(er - this.state.stanceEnemyRow)
    if (
      this.state.stanceCell &&
      flankStickOk &&
      !(
        safety &&
        (flank || this.state.stanceFace <= 1) &&
        this.stanceCellUnsafe(player, this.state.stanceCell)
      ) &&
      eDir === this.state.stanceEnemyDir &&
      (this.opts.stanceHold > 0 &&
      (this.opts.stanceHoldRange <= 0 ||
        Math.abs(ec - Math.floor(player.x / CELL)) + Math.abs(er - Math.floor(player.y / CELL)) <=
          this.opts.stanceHoldRange)
        ? drift <= this.opts.stanceHold && this.state.stanceTick < STANCE_REFRESH_TICKS * 3
        : ec === this.state.stanceEnemyCol &&
          er === this.state.stanceEnemyRow &&
          this.state.stanceTick < STANCE_REFRESH_TICKS)
    ) {
      return this.done(this.state.stanceCell)
    }
    return null
  }

  /** 4. 路径/ETA/拦截选位 + 通用 pickStance（含安全切入重选与封路统计）。 */
  private pickGeneralStance(
    player: Tank,
    enemy: Tank,
    flank: boolean,
    safety: boolean,
    soloDuel = false,
    spacingSafe = false,
  ): GeneralPick {
    // 「近开火位」只用于**单目标猎杀**（solo）：多目标清场贴脸=暴露，保持 3..5 格纪律。
    // 护盾期（用户口径 2026-12-17）：不需要 dodge/躲火线，主动贴近到错开一格的近位交换伤害。
    let soloHunt = false
    if (this.opts.huntNearStance) {
      let huntGoals = 0
      for (const g of this.deps.goals()) if (g.type === GOAL_HUNT) huntGoals += 1
      soloHunt = huntGoals <= 1
    }
    if (this.deps.shielded(player)) soloHunt = true
    // 终局侧翼：保持 3..5 格（不取贴脸 1 格，否则背击格会与敌车车身重叠）。
    // 最后一命保守间距：同样禁贴脸，改用 3..6 格候选 + 强背/侧 + 距离权重 8。
    const nearPick = spacingSafe ? false : flank ? false : soloHunt || soloDuel
    const skipBack =
      flank &&
      !this.deps.inDefendPeriod() &&
      this.world.isTankOnIce(player) &&
      flankBackCrossesFireLane(player, enemy)
    const avoidThreat =
      !this.deps.shielded(player) &&
      (spacingSafe ||
        this.opts.huntSafeStance ||
        flank ||
        (!this.deps.currentGoalDefend() && !soloDuel))
    // 基地裸奔（敌车弹道上没有任何环墙砖）⇒ 把封路格并进候选：用车身挡那一发。
    let plate: Cell[] | null = null
    if (this.opts.baseSeal && !this.deps.fenceActive()) {
      const p2 = sealPlate(this.world, enemy, this.opts.baseSealCells)
      if (p2.length) plate = p2
    }
    // 基地吃紧（环墙 ≤ baseFlatFace 格）⇒ 命中面权重清零：优先「马上能打的那一枪」。
    // 依据（`tools/sim/human-replay/defend-gap.ts --trace`，g69-69-t3082）：人类在敌车正列 5 格外一发击杀，
    // 执行器去抢「背后命中面 +300」的站位，走过去的路正好把基地让开 ⇒ 61 拍被拆。
    const flatFace = spacingSafe
      ? false
      : flank
        ? false
        : soloDuel
          ? false
          : (this.opts.baseFlatFace > 0 && ringBricksLeft(this.world) <= this.opts.baseFlatFace) ||
            this.deps.currentGoalDefend() ||
            this.deps.shielded(player)
    const faceScale = spacingSafe
      ? Math.max(this.opts.huntFaceWeight, 20)
      : flank
        ? Math.max(this.opts.huntFaceWeight, 100)
        : this.faceScaleFor(player, enemy)
    const stanceMaxDist = spacingSafe ? 6 : this.opts.huntStanceMax
    const stanceMinDist = spacingSafe ? 3 : 0
    const stanceDistWeight = spacingSafe ? 8 : this.opts.huntStanceDist
    const stanceDuelAlign = soloDuel && !spacingSafe
    // 通用站位评分（`pickStance`）：返 null 时由 finalizeStance 兜底。
    const coverFn = this.opts.huntMultiCover
      ? (col: number, row: number) => {
          this.updateCoverTargets(player)
          return this.coverAt(col, row, player)
        }
      : null
    const blockBase = this.deps.currentGoalDefend() ? this.opts.huntBlockBase : 0
    let picked = pickStance(
      this.world,
      player,
      enemy,
      avoidThreat,
      nearPick,
      plate,
      flatFace,
      faceScale,
      stanceMaxDist,
      stanceDistWeight,
      null,
      coverFn,
      false,
      this.opts.huntWalkCap,
      // 「拦在敌人与基地之间」只在 DEFEND 段生效（2026-12-16）：非 DEFEND 的 HUNT 追车
      // 需要绕侧/背命中面，全局加分整局（block12 −5 胜、block4 同分不同翻转）；
      // DEFEND 的兜底站位（defendStanceCell 无解时）若选到敌车背侧/远侧，玩家会越过基地被拆
      // （g5/g24/g61/g117/g146/g148/g160/g194 等 11 局翻转）。
      blockBase,
      null,
      stanceDuelAlign,
      skipBack,
      stanceMinDist,
    )
    this.state.lastStrategy = 'pick-stance'
    // 安全切入：按地图上炮弹方向/速度检查站位格，会被打中就重选避弹格。
    // 非终局只在「选了正面位」时启用（侧/背位不因路过炮弹改选）。
    if (
      safety &&
      picked.cell &&
      (spacingSafe || flank || picked.face <= 1) &&
      this.stanceCellUnsafe(player, picked.cell)
    ) {
      const safePick = pickStance(
        this.world,
        player,
        enemy,
        avoidThreat,
        nearPick,
        plate,
        flatFace,
        faceScale,
        stanceMaxDist,
        stanceDistWeight,
        null,
        coverFn,
        false,
        this.opts.huntWalkCap,
        blockBase,
        (col: number, row: number) => this.stanceCellUnsafe(player, { col, row }),
        stanceDuelAlign,
        skipBack,
        stanceMinDist,
      )
      if (safePick.cell) {
        picked = safePick
        this.state.lastStrategy = 'safe-entry'
      }
    }
    // g41 0:04：玩家对齐目标前，先预判敌车被自己卡住的位置能否直击基地/环墙；
    // 是直击位则不站这个位——留在原位等侧击机会；若原位本身也在直击位，
    // 再找其它不会把敌车顶在直击位的位置对枪。
    // 只在玩家与敌车已接近到能侧击（横向间距 ≤6 格、纵向重叠 ≤3.5 格）时介入：
    // 距离尚远时「被顶到直击位」只是假想，强改站位反而拆掉正常对枪位。
    if (
      picked.cell &&
      enemyPinGate(enemy) &&
      canSideShotAdvancing(player, enemy) &&
      blocksEnemyIntoBaseLine(this.world, enemy, picked.cell.col, picked.cell.row)
    ) {
      const pc = tankCell(player)
      const curSafe =
        isPassable(this.world.tileMap, pc.col, pc.row, false) &&
        !blocksEnemyIntoBaseLine(this.world, enemy, pc.col, pc.row)
      if (curSafe) {
        // 已在可侧击的格位上：放敌车继续前行，原位等侧击机会。
        picked = { cell: pc, face: 0 }
        this.state.lastStrategy = 'pin-wait'
      } else {
        // 原位不能侧击：绕到其它不会把敌车顶在直击位的位置对枪。
        const altPick = pickStance(
          this.world,
          player,
          enemy,
          avoidThreat,
          nearPick,
          plate,
          flatFace,
          faceScale,
          stanceMaxDist,
          stanceDistWeight,
          null,
          coverFn,
          false,
          this.opts.huntWalkCap,
          blockBase,
          (col: number, row: number) => blocksEnemyIntoBaseLine(this.world, enemy, col, row),
          stanceDuelAlign,
          skipBack,
          stanceMinDist,
        )
        if (altPick.cell) {
          picked = { cell: altPick.cell, face: altPick.face }
        }
      }
    }
    if (plate && picked.cell) {
      for (let i = 0; i < plate.length; i++) {
        if (plate[i]!.col === picked.cell.col && plate[i]!.row === picked.cell.row) {
          this.deps.stats.seals += 1
          break
        }
      }
    }
    // 自由 HUNT：正常选位落在敌车预测前进/转弯火线上时，改去其行进线侧翼的等待格
    // （2026-12-29 hard-s34-l2-t67 t514：东侧开砖等 #21 南下后侧击，不迎头进入敌车包围圈）。
    if (picked.cell && !spacingSafe && !flank) {
      const sideWait = this.advanceSideWaitCell(player, enemy, picked.cell)
      if (sideWait) {
        picked = { cell: sideWait, face: 0 }
        this.state.lastStrategy = 'advance-side-wait'
      }
    }
    return { picked, plate }
  }

  /**
   * 敌车前进/转弯预测火线覆盖正常站位格 ⇒ 在敌车行进线侧翼（横向相邻 2 格）
   * 找一个不在任何敌车预测火线/前进路径、且最多只隔 1 块可拆砖的等待格。
   * 只在自由 HUNT（非防守/非护盾/非冰期）且正常站位格受威胁时启用。
   */
  private advanceSideWaitCell(player: Tank, enemy: Tank, pickedCell: Cell): Cell | null {
    const g = this.deps.goals()[this.deps.goalIdx()]
    if (!g || g.type !== GOAL_HUNT || g.defend === true) return null
    if (this.deps.shielded(player)) return null
    if (this.deps.inDefendPeriod() || this.deps.currentGoalDefend()) return null
    if (this.world.freezeTimer > 0) return null
    if (!enemy.alive || enemy.allegiance !== 'enemy') return null
    if (!(enemy.moving || Math.abs(enemy.vx) > 0.05 || Math.abs(enemy.vy) > 0.05)) return null
    // 只针对中路（基地两列）纵向推进的敌车：t514 是中路 #21 南下；
    // 边路/横向目标的通用选位保持既有 pickStance 语义（避免宽门满池回退）。
    const preFace = enemyFacing(enemy)
    if (preFace !== 'down') return null
    const midCol = Math.floor((enemy.x + enemy.w / 2) / CELL)
    if (midCol !== BASE_POS.col && midCol !== BASE_POS.col + 1) return null
    // 收窄到 t514 形态：中路南下车还在上端，正常站位又被选进它的正面弹带
    // （后续中路已下压/边路目标仍走原 pickStance 语义，避免满池宽门回退）。
    if (Math.floor(enemy.y / CELL) > 3) return null
    if (pickedCell.col !== BASE_POS.col && pickedCell.col !== BASE_POS.col + 1) return null
    const boxW = CELL * 2
    const px = pickedCell.col * CELL
    const py = pickedCell.row * CELL
    // 只有正常站位格真的落入当前追踪敌车近期前进/转弯火线才改选侧翼；
    // 时间窗收窄（~1.5 格）避免对远处贪心路线预测过度保守。
    if (!routeCoversBox(this.world, enemy, px, py, boxW, boxW, 24)) return null
    const eDir = enemyFacing(enemy)
    const eCol = Math.floor(enemy.x / CELL)
    const eRow = Math.floor(enemy.y / CELL)
    const vertical = eDir === 'up' || eDir === 'down'
    const pc = tankCell(player)
    const tanks = this.world.allTanks
    const grid = this.world.tileMap.grid
    let best: Cell | null = null
    let bestScore = Infinity
    const consider = (col: number, row: number): void => {
      if (col < 0 || col > GRID - 2 || row < 0 || row > GRID - 2) return
      // 侧翼等待必须位于敌车行进方向前方/同排附近（8 格内，才等得到它过来）。
      if (vertical) {
        if (eDir === 'down') {
          if (row < eRow - 1 || row - eRow > 8) return
        } else if (row > eRow + 1 || eRow - row > 8) return
      } else if (eDir === 'right') {
        if (col < eCol - 1 || col - eCol > 8) return
      } else if (col > eCol + 1 || eCol - col > 8) return
      // 不与任何敌车当前车身重叠。
      const x = col * CELL
      const y = row * CELL
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy') continue
        if (x < t.x + t.w && x + boxW > t.x && y < t.y + t.h && y + boxW > t.y) return
      }
      let bricks = 0
      for (let dr = 0; dr < 2; dr++) {
        for (let dc = 0; dc < 2; dc++) {
          const c = col + dc
          const r = row + dr
          const tile = grid[r]![c]!
          if (tile === 'brick') {
            if (!isCarveableCell(this.world, player, c, r)) return
            bricks += 1
            if (bricks > 1) return
          } else if (tile !== 'empty' && tile !== 'forest' && tile !== 'ice') {
            return
          }
        }
      }
      // 不能落在任何活敌车的火线上：目标敌车按完整预测路线（前进+转弯），
      // 其它敌车只看当前前向火线（避免多车贪心转弯预测过度保守把唯一侧翼等待格排除）。
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        const horizon = t.id === enemy.id ? 120 : 0
        if (routeCoversBox(this.world, t, x, y, boxW, boxW, horizon)) return
      }
      const score = (Math.abs(col - pc.col) + Math.abs(row - pc.row)) * 10 + bricks
      if (score < bestScore) {
        bestScore = score
        best = { col, row }
      }
    }
    if (vertical) {
      const c1 = eCol - 2
      const c2 = eCol + 2
      for (let row = 0; row <= GRID - 2; row++) {
        consider(c1, row)
        consider(c2, row)
      }
    } else {
      const r1 = eRow - 2
      const r2 = eRow + 2
      for (let col = 0; col <= GRID - 2; col++) {
        consider(col, r1)
        consider(col, r2)
      }
    }
    return best
  }

  /** 5. defendStanceCell 兜底 → 边拦截 → 安全切入兜底 → 提交 StanceState。 */
  private finalizeStance(
    player: Tank,
    enemy: Tank,
    flank: boolean,
    safety: boolean,
    ec: number,
    er: number,
    eDir: Direction,
    picked: { cell: Cell | null; face: number },
  ): StanceDecision {
    // DEFEND 模式的 HUNT（用户口径 2026-12-13）：站位改成「能打到它、且不比它更远离基地」的
    // 基地带格（`defendStanceCell`）。找不到就保留原站位，不强行换。
    let finalCell = picked.cell
    // 护盾期不走被动封路/守位格（g3 0:47：持盾却缩在基地左侧封路格、被逼近拆家）：
    // 用上面的激进站位（贴近到错开一格、能打到敌人的格）交换伤害。
    if (!flank && this.deps.currentGoalDefend() && !this.deps.shielded(player)) {
      // 告急窗口内放宽守位半径（见 `BASE_ALERT_STANCE`）：底行游走的敌车，能封/能打的位常在第 5–7 格。
      const alertNow = this.opts.baseAlertOn && this.world.frame < this.deps.baseAlertUntil()
      let post = player
        ? defendStanceCell(
            this.world,
            player,
            enemy,
            alertNow ? this.opts.baseAlertStance : this.opts.defendStanceWalk,
            this.deps.envDefHoldNow,
          )
        : null
      // 旧口径兜底（`defendCell`：封裸奔弹道，否则威胁同侧、基地上方 2–4 行）：`defendStanceCell`
      // 的「不比威胁更远离基地」门在威胁已贴家（td ≤ 4）时几乎无解，返回 null ⇒ 落到通用追车
      // 站位（站到敌车北侧，基地在它炮口下）。只在 8 格内可用时兜底，不做长转场。
      if (!post && player) {
        const alt = defendCell(this.world, enemy)
        if (alt) {
          // walkDistField 是 25×25（步长 25）；兜底格还须能打到威胁或封住其基地弹道，
          // 否则不应覆盖 pickStance 已验证有射线的射击格。
          const wf = walkDistField(this.world.tileMap, tankCell(player), DEFEND_FAR_WALK)
          if (
            alt.col >= 0 &&
            alt.col < 25 &&
            alt.row >= 0 &&
            alt.row < 25 &&
            wf[alt.row * 25 + alt.col]! >= 0 &&
            (cellCanHit(this.world, player, alt.col, alt.row, enemy) ||
              sealsLaneAt(this.world, alt.col, alt.row, enemy))
          ) {
            post = alt
          }
        }
      }
      if (post) {
        finalCell = post
        this.state.lastStrategy = 'defend-fallback'
      }
    }
    const edge = flank ? null : this.edgeInterceptCell(player, enemy)
    if (edge) {
      finalCell = edge
      this.state.lastStrategy = 'edge-intercept'
    }
    // 安全切入兜底（非 flank 时守位/边拦截覆盖后的最终格也检查一次）。
    if (
      safety &&
      finalCell &&
      (flank || this.state.stanceFace <= 1) &&
      this.stanceCellUnsafe(player, finalCell)
    ) {
      if (picked.cell && !this.stanceCellUnsafe(player, picked.cell)) {
        finalCell = picked.cell
        this.state.lastStrategy = 'safe-entry'
      }
    }
    this.state.stanceEnemyCol = ec
    this.state.stanceEnemyRow = er
    this.state.stanceEnemyDir = eDir
    this.state.stanceTick = 0
    this.state.stanceCell = finalCell
    this.state.stanceFace = picked.face
    if (finalCell) {
      this.state.stanceLockEnemy = enemy.id
      this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
    }
    return this.done(finalCell)
  }
}

export function currentGoalDefend(ctl: GoalController): boolean {
  const g = ctl.goals[ctl.goalIdx]
  return g !== undefined && g.type === GOAL_HUNT && g.defend === true
}

/**
 * 终局侧翼优先（2026-12-18 g35 录像）：清场阶段（剩余敌 ≤ ENDGAME_ENEMIES）且目标
 * 未直射基地、非护盾/冰冻期 ⇒ 返回 true。
 */
export function controllerEndgameFlankActive(
  ctl: GoalController,
  player: Tank,
  enemy: Tank | null | undefined,
): boolean {
  return endgameFlankActiveOf(ctl.world, player, enemy, ctl.endgameFlank)
}

export function inDefendPeriod(ctl: GoalController): boolean {
  if (ctl.currentGoalDefend()) return true
  for (let i = 0; i < ctl.goals.length; i++) {
    if (ctl.goals[i]!.type === GOAL_DEFEND) return true
  }
  return false
}

export function defendingOnTheWay(ctl: GoalController, player: Tank): boolean {
  return ctl.inDefendPeriod() && !ctl.standingAtGoal(player)
}

/**
 * DEFEND 南下回防底行威胁（g19 场景）：当前守家 HUNT、尚未到位、玩家在守位北侧、
 * 跟踪目标是底行横向威胁（底行弹道能直达基地/环墙）。
 */
export function defendingBottomRowTravel(
  ctl: GoalController,
  player: Tank,
  tracked: Tank | undefined,
): boolean {
  if (!ctl.currentGoalDefend() || ctl.standingAtGoal(player)) return false
  const goal = ctl.goalCell
  if (!goal) return false
  if (centerCell(player).row >= goal.row) return false
  return (
    tracked !== undefined &&
    tracked.alive &&
    bottomRowLaneThreat(ctl.world.tileMap, tracked, ctl.world.frame)
  )
}

/** 南下回防「一路直行」模式（g5 0:15）：只按路径跑底行封路位，不为路过的敌人转头/停步开火。 */
export function southDashTravel(ctl: GoalController, player: Tank): boolean {
  let tracked: Tank | null = null
  if (ctl.trackedId !== null) {
    const tanks = ctl.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (t.id === ctl.trackedId && t.alive) {
        tracked = t
        break
      }
    }
  }
  return southDashActive(ctl.world, player, tracked)
}

/** g11 0:26 入列追击模式（基地受损 + 多辆南下威胁 + 可快速入列开火）：只打目标前向枪。 */
export function southQuickChaseTravel(ctl: GoalController, player: Tank): boolean {
  let tracked: Tank | null = null
  if (ctl.trackedId !== null) {
    const tanks = ctl.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (t.id === ctl.trackedId && t.alive) {
        tracked = t
        break
      }
    }
  }
  return southQuickChaseActive(ctl.world, player, tracked)
}

export function travelDirOf(ctl: GoalController, player: Tank): Direction | null {
  if (ctl.path.length > 0) return ctl.path[0]!
  const goal = ctl.goalCell
  if (!goal) return null
  const pc = centerCell(player)
  const dx = goal.col - pc.col
  const dy = goal.row - pc.row
  if (dx === 0 && dy === 0) return null
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left'
  return dy > 0 ? 'down' : 'up'
}

export function playerEnemyDist(_ctl: GoalController, player: Tank, enemy: Tank): number {
  const pc = centerCell(player)
  const ec = centerCell(enemy)
  return Math.abs(pc.col - ec.col) + Math.abs(pc.row - ec.row)
}

/**
 * 基地前瞻威胁（`huntBaseAhead`）：按敌车当前速度再走 `huntBaseAheadTicks` 拍（撞墙即停，
 * `predictEnemyPath`），任一时刻站上「直射基地」的格、且离基地 ≤ `HUNT_BASE_THREAT_MAX_CELLS`
 * ⇒ 判为威胁，取离基地最近的一辆。
 *
 * 与 `stanceBaseThreat`（`laneAhead ∈ {base,ring}`）的关系：那条看**当前朝向**，会被
 * 「沿基地行横移 / 转身」绕过；这条看**未来射界**。每 20 拍重建一次（与覆盖缓存同频）。
 */
export function baseAheadThreat(ctl: GoalController, cells = ctl.huntBaseAheadCells): Tank | null {
  return ctl.stanceSelector.baseAheadThreat(cells)
}

export function controllerCellShootsBase(ctl: GoalController, col: number, row: number): boolean {
  return cellShootsBaseAt(ctl.world, col, row)
}

export function soloHuntActive(ctl: GoalController): boolean {
  if (!ctl.huntSoloTune) return false
  if (ctl.soloHuntFrame === ctl.world.frame) return ctl.soloHuntCached
  let hunt = 0
  for (let i = 0; i < ctl.goals.length; i++) if (ctl.goals[i]!.type === GOAL_HUNT) hunt += 1
  ctl.soloHuntFrame = ctl.world.frame
  ctl.soloHuntCached = hunt <= 1
  return ctl.soloHuntCached
}

export function spatialGoal(_ctl: GoalController, type: number): boolean {
  return type === GOAL_PICKUP || type === GOAL_NAVIGATE || type === GOAL_DEFEND
}

/**
 * HUNT「平行伴行」判定（A/B，见 `types.GoalControllerOptions.huntEscort`）：
 * 玩家处于目标行进方向的**旁侧走廊**（横向 ≤2 格、纵向 −6..+2）⇒ 停走伴行，
 * 由 `tryDirectFire` 按冷却节奏打侧击/背击。走廊外（被甩开/超前太多）才回追击。
 */
export function escortHold(_ctl: GoalController, player: Tank, enemy: Tank): boolean {
  const ec = centerCell(enemy)
  const pc = centerCell(player)
  const u = DIR_VECTORS[enemy.dir]
  const dx = pc.col - ec.col
  const dy = pc.row - ec.row
  const along = dx * u.dx + dy * u.dy
  const perp = Math.abs(dx * u.dy - dy * u.dx)
  return perp <= 2 && along >= -6 && along <= 2
}

export function liveEnemies(ctl: GoalController): Tank[] {
  const out: Tank[] = []
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) out.push(t)
  }
  return out
}

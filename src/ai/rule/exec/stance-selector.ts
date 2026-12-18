import { cellShootsBase } from '../base-threat'
import { shotSolutionAt } from '../aim'
import { turnWillCommit } from '../../../utils/turn-gate'
import { stepStatus } from '../grid'
import { DIR_VECTORS } from '../../../utils/direction'
import { GOAL_NAVIGATE } from '../types'
import { GOAL_PICKUP } from '../types'
import { cellShootsBase as cellShootsBaseAt } from '../base-threat'
import { GOAL_DEFEND } from '../types'
import { endgameFlankActive as endgameFlankActiveOf } from '../predict/stance-eval'
import type { GoalController } from './controller'
/**
 * exec/stance-selector.ts — 唯一运行期站位选择入口（plan P4；D12/D31）。
 *
 * 从 controller 迁出 `chooseStance` 策略链、粘滞/锁定门、守位/底行/南下/换侧/边拦截、
 * 冰期炮位、目标覆盖与状态缓存（`StanceState`）。纯读 World，不改 World；只通过 deps
 * 读取 controller 的目标/统计状态与少量共享谓词（goals/goalIdx/trackedId/fenceActive/...）。
 */
import { BULLET, CELL, GRID, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import {
  AIM_DIRS,
  DEFEND_FAR_WALK,
  HUNT_MULTI_COVER_MAX_CELLS,
  HUNT_MULTI_COVER_REFRESH,
  HUNT_STANCE_LOCK_TICKS,
  OPPOSITE,
  STANCE_REFRESH_TICKS,
} from '../tuning'
import { enemyFacing, hasShotSolution, pickStance, pickStanceEta } from '../aim'
import {
  pickStanceByPath,
  predictEnemyPath,
  southLaneInterceptCell,
  type PathPoint,
} from '../predict'
import { predictHitTick, predictHitTickAt } from '../shot-model'
import { bottomRowInterceptCell, defendCell, defendStanceCell } from '../goal-defend'
import {
  bottomRowLaneThreat,
  edgeGateOpen,
  edgeInterceptThreat,
  southLanePriorityThreat,
} from '../defend-threat'
import { laneAhead, ringBricksLeft, sealPlate } from '../seal'
import { footprintCells, threatAt, THREAT_BULLET_PENALTY } from '../threat'
import { baseInLine, baseOrRingInLine, centerCell, tankCell, tankLaneCoversCell } from '../grid'
import { dBaseOf } from '../goal-geom'
import { stanceCellUnsafe } from '../predict/safe-entry'
import {
  baseShooterNow,
  endgameFlankActive,
  findBaseAheadThreat,
  findStanceBaseThreat,
  freezeShotDir,
  freezeShotFrom,
} from '../predict/stance-eval'
import { GOAL_HUNT, type GoalControllerStats, type GoalTokenLike } from '../types'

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
  sideSwitchCell: Cell | null
  pathCache: PathPoint[] | null
  pathCacheFrame: number
  pathCacheEnemy: number
  coverTargets: { tank: Tank; weight: number }[]
  coverFrame: number
  baseThreat: Tank | null
  baseThreatFrame: number
  baseAheadTank: Tank | null
  baseAheadFrame: number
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
    sideSwitchCell: null,
    pathCache: null,
    pathCacheFrame: -999,
    pathCacheEnemy: -1,
    coverTargets: [],
    coverFrame: -999999,
    baseThreat: null,
    baseThreatFrame: -999999,
    baseAheadTank: null,
    baseAheadFrame: -999999,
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
  defendStanceStick: boolean
  defendStanceLock: boolean
  defendStanceWalk: number
  defendFarFallback: boolean
  huntNearStance: boolean
  huntFaceWeight: number
  huntStanceMax: number
  huntStanceDist: number
  huntHoldCell: boolean
  huntStanceLock: boolean
  huntStanceEta: boolean
  huntStancePath: boolean
  huntMultiCover: boolean
  huntMultiCoverW: number
  huntBaseAhead: boolean
  huntBaseAheadTicks: number
  huntBaseAheadCells: number
  huntStanceStick: boolean
  huntBaseFallbackMaxGoals: number
  baseAlertOn: boolean
  baseAlertStance: number
  huntSideSwitch: boolean
  huntWalkStance: boolean
  huntWalkCap: number
  huntBlockBase: number
  huntIntercept: boolean
  huntInterceptWait: number
  baseSeal: boolean
  baseSealStance: boolean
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

export class StanceSelector {
  readonly state: StanceState = emptyStanceState()
  private readonly world: World
  private readonly opts: StanceOptions
  private readonly deps: StanceSelectorDeps

  constructor(deps: StanceSelectorDeps) {
    this.deps = deps
    this.world = deps.world
    this.opts = deps.opts
  }

  /** 与 controller 旧 reset 同步（只清旧 reset 清过的字段，不碰 pathCache/southIntercept 历史口径）。 */
  reset(): void {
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
    this.state.sideSwitchCell = null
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

  private cellShootsBase(col: number, row: number): boolean {
    return cellShootsBase(this.world, col, row)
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

  private holdCandidate(
    player: Tank,
    enemy: Tank,
    faceScale: number,
  ): { cell: { col: number; row: number }; score: number } | null {
    const full = 3 * faceScale
    if (hasShotSolution(this.world, player, enemy)) {
      return { cell: tankCell(player), score: full }
    }
    // 「目标 d 拍后会与我同列/同行」——**只判车体几何，不做弹道预测**。
    // 弹道模型（`crossWaitFor`）在 15 格外的横向目标上会判「不可能」（子弹飞 60 拍、
    // 目标 28 拍后就出线），但人类照样站住打，因为敌人进列之后是可以打中的
    // （`hunt1-g58-t854`：人类在 col 2 等 120 拍，目标走到 col 1 时一枪）。判据错在
    // 「要求提前量正好」，人类要的只是「它进我的列」。
    // ⚠ 只有「很快会进列」才值得守：判据放宽到 140 拍时，全量 hunt1 完成率从 95.0% 崩到
    // **59.5%**（大量场景站住等一个 100 拍后才经过的目标，而那时也未必打得到）。
    const HOLD_WAIT_TICKS = 24
    const d = this.holdIncomingTicks(player, enemy)
    if (d <= 0 || d > HOLD_WAIT_TICKS) return null
    const score = full * 0.6 * (1 - d / HOLD_WAIT_TICKS)
    if (score <= 0) return null
    return { cell: tankCell(player), score }
  }

  private holdIncomingTicks(player: Tank, enemy: Tank): number {
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    const halfX = (player.w + enemy.w) / 2
    const halfY = (player.h + enemy.h) / 2
    const enter = (c: number, v: number, target: number, half: number): number => {
      if (Math.abs(v) < 0.05) return Math.abs(c - target) <= half ? 1 : 0
      // |c + v·t − target| ≤ half ⇒ t ∈ [(target−half−c)/v, (target+half−c)/v]
      const t1 = (target - half - c) / v
      const t2 = (target + half - c) / v
      const lo = Math.min(t1, t2)
      const hi = Math.max(t1, t2)
      if (hi < 0) return 0
      return lo <= 0 ? 1 : lo
    }
    const tx = enter(ecx, enemy.vx, pcx, halfX)
    const ty = enter(ecy, enemy.vy, pcy, halfY)
    const vals = [tx, ty].filter((v) => v > 0)
    if (vals.length === 0) return 0
    return Math.min(...vals)
  }

  private edgeInterceptCell(player: Tank, enemy: Tank): Cell | null {
    // 门与目标层**同一个**（`edgeGateOpen` + `edgeInterceptThreat`）：标记 / 截击位同开同关。
    if (!edgeGateOpen(this.world)) return null
    let target: Tank | null = null
    // 当前 tracked 合格就接它；否则找「全场最贴基地的合格车」。
    if (edgeInterceptThreat(this.world, player, enemy)) target = enemy
    if (!target) {
      // 一手能收的跟踪目标优先于「发现」远处预威胁：g106 k=293 玩家正上方压着底行
      // 残血车 841（35 HP，一发即死），DEFEND 注入后却去截右侧 (25,11) 的下行车，
      // 站位跳到 (24,20)，26 拍后基地被拆（人类先把 841 收掉再转）。
      if (enemy.alive && enemy.hp <= player.damage) return null
      let bestD = Infinity
      for (let i = 0; i < this.world.allTanks.length; i++) {
        const t = this.world.allTanks[i]!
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
    if (row < 1 || row > GRID - 2) return null
    if (!isPassable(this.world.tileMap, ec, row, false)) return null
    const walk = walkDistField(this.world.tileMap, pc, 24)
    const dWalk = walk[row * GRID + ec]!
    if (dWalk < 0) return null
    return { col: ec, row }
  }

  private updateCoverTargets(player: Tank): void {
    if (this.world.frame - this.state.coverFrame < HUNT_MULTI_COVER_REFRESH) return
    this.state.coverFrame = this.world.frame
    this.state.coverTargets.length = 0
    const maxPx = HUNT_MULTI_COVER_MAX_CELLS * CELL
    for (let i = 0; i < this.world.allTanks.length; i++) {
      const e = this.world.allTanks[i]!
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
    for (let i = 0; i < this.state.coverTargets.length; i++) {
      const t = this.state.coverTargets[i]!
      for (let d = 0; d < AIM_DIRS.length; d++) {
        const dir = AIM_DIRS[d]!
        if (baseInLine(this.world, player, dir)) continue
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

  private sideSwitchTarget(player: Tank, enemy: Tank): Cell | null {
    if (!this.opts.huntSideSwitch) return null
    if (this.deps.goals().length > this.opts.huntBaseFallbackMaxGoals) return null
    const bp = this.world.tileMap.getBasePos()
    if (!bp) return null
    const bc = (bp.x / CELL) | 0
    const br = (bp.y / CELL) | 0
    const ec = (enemy.x / CELL) | 0
    const er = (enemy.y / CELL) | 0
    const dBase = Math.abs(ec - bc) + Math.abs(er - br)
    if (dBase > 18) return null
    const lane = laneAhead(this.world, enemy)
    if (lane !== 'base' && lane !== 'ring' && !this.cellShootsBase(ec, er) && dBase > 8) return null
    const pc = tankCell(player)
    const side = (c: number): number => (c < bc ? -1 : c > bc + 1 ? 1 : 0)
    const ps = side(pc.col)
    const es = side(ec)
    if (ps === 0 || es === 0 || ps === es) return null
    for (let dr = 3; dr <= 6; dr++) {
      const row = br - dr
      if (row < 1) continue
      for (let dc = 0; dc <= 2; dc++) {
        const cols = dc === 0 ? [ec] : [ec - dc, ec + dc]
        for (const col of cols) {
          if (col < 1 || col > 23) continue
          if (side(col) !== es) continue
          if (!isPassable(this.world.tileMap, col, row, false)) continue
          if (
            !this.state.sideSwitchCell ||
            this.state.sideSwitchCell.col !== col ||
            this.state.sideSwitchCell.row !== row
          ) {
            this.state.sideSwitchCell = { col, row }
          }
          return this.state.sideSwitchCell
        }
      }
    }
    return null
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
    const path = predictEnemyPath(enemy, 60, this.world)
    const foot = footprintCells(centerCell(player))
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
    if (
      this.state.stanceCell &&
      this.state.stanceLockEnemy === enemy.id &&
      this.state.stanceEnemyCol === ec &&
      this.state.stanceEnemyRow === er &&
      freezeShotFrom(
        this.world,
        this.state.stanceCell.col * CELL,
        this.state.stanceCell.row * CELL,
        player,
        enemy,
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
      const shot = freezeShotFrom(this.world, col * CELL, row * CELL, player, enemy)
      if (!shot) return
      const score = d * ticksPerCell + shot.tick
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
    void enemy
    void player
    return this.deps.soloHuntActive() ? 8 : this.opts.huntFaceWeight
  }

  /**
   * 唯一站位选择入口（显式策略链）：
   * 冰期炮位 → 终局侧翼 → DEFEND 守位 → 底行/南下/换侧 → 粘滞/锁 → 路径/ETA/拦截/通用 pickStance
   * → defendStanceCell 兜底 → 边拦截 → 安全切入兜底。命中策略写入 `state.lastStrategy`。
   */
  selectStance(player: Tank, enemy: Tank): StanceDecision {
    const freeze = this.tryFreezeStance(player, enemy)
    if (freeze) return freeze
    // 终局侧翼优先（2026-12-18，g35 录像）：清场阶段（剩余敌 ≤3）目标未直射基地、
    // 且非护盾/冰冻期 ⇒ 强制背/侧击站位并启用炮弹安全切入检查，屏蔽 DEFEND 守位覆盖。
    // 终局侧翼优先（2026-12-18，g35 录像）：清场阶段（剩余敌 ≤3）目标未直射基地、
    // 且非护盾/冰冻期 ⇒ 强制背/侧击站位并启用炮弹安全切入检查，屏蔽 DEFEND 守位覆盖。
    const flank = this.endgameFlankActive(player, enemy)
    const safety =
      this.opts.safeEntry &&
      !this.deps.shielded(player) &&
      this.world.freezeTimer <= 0 &&
      (flank || !this.deps.inDefendPeriod())
    const flankStickOk =
      !flank ||
      (this.state.stanceCell ? this.stanceHitFace(this.state.stanceCell, enemy) >= 2 : false)
    enemy = this.resolveStanceTarget(player, enemy)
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
    const lane = this.tryBottomRowLane(player, enemy, flank, ec, er, eDir)
    if (lane) return lane
    const side = this.trySideSwitch(player, enemy, flank, ec, er, eDir)
    if (side) return side
    const sticky = this.trySticky(player, enemy, flank, safety, flankStickOk, ec, er, eDir)
    if (sticky) return sticky
    const g = this.pickGeneralStance(player, enemy, flank, safety, ec, er, eDir)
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

  /** 1. DEFEND 原地守位（错开半行/半格可安全命中且敌火被地形挡住 ⇒ 不换行；仅其它威胁时清缓存）。 */
  private tryDefendHold(player: Tank, enemy: Tank, flank: boolean): StanceDecision | null {
    // DEFEND HUNT：当前实际站位与目标错开半行/半格能安全命中、且预测敌火被地形挡住
    // ⇒ 对该目标不需要换行（g36 0:01 自毁环墙）。不硬性保持：仅当上一拍正是由本分支
    // 返回的守位格、且本拍出现其它更紧急基地威胁时，才立刻清掉该格的 stance 缓存；
    // 几何/暴露失效沿用 24 拍站位锁，避免条件逐拍抖动（600 局 A/B：全量清 422 /
    // 安全失效也清 421 / 仅 other 清 433）。
    if (!flank && this.deps.currentGoalDefend()) {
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
      const block = bottomRowInterceptCell(this.world, player, enemy)
      const enemyRow = (enemy.y / CELL) | 0
      // 底行封弹道格（g106）或玩家在敌车北侧时取其追击/基地带截击格（g13 立即追击）；
      // 其它情形不抢原 southLaneInterceptCell 的预测拦截逻辑。
      if (block && (block.row >= GRID - 2 || tankCell(player).row < enemyRow)) {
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

  /** 2b. 基地受损 + 南下直射威胁：按预测轨迹取拦截格（g13）。 */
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
        this.state.southInterceptCell = southLaneInterceptCell(this.world, player, enemy)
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
        this.state.lastStrategy = 'south-intercept'
        return this.done(block)
      }
    } else {
      this.state.southInterceptCell = null
      this.state.southInterceptEnemy = -1
    }
    return null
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
    // 用 2×2 足迹封住弹丸行（用户口径 2026-12-17，g19 k=1320）。必须排在站位粘滞/锁之前：
    // 旧守位缓存会把玩家钉在基地上方格，永远下不到底行。
    if (
      !flank &&
      this.deps.currentGoalDefend() &&
      !this.deps.shielded(player) &&
      !this.deps.fenceActive() &&
      bottomRowLaneThreat(this.world.tileMap, enemy, this.world.frame)
    ) {
      const block = bottomRowInterceptCell(this.world, player, enemy)
      // 只有真拿到「最底两行」的封弹道格才强制潜入；退化到基地带内的普通格时交回原守位逻辑，
      // 避免把原本能直射威胁的守位换成更差的带内格。
      if (block && block.row >= GRID - 2) {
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

  /** 2d. 绕基地换侧：威胁在基地另一侧时先到同侧上方布位（g129）。 */
  private trySideSwitch(
    player: Tank,
    enemy: Tank,
    flank: boolean,
    ec: number,
    er: number,
    eDir: Direction,
  ): StanceDecision | null {
    // 绕基地换侧（`huntSideSwitch`）：威胁在基地另一侧 ⇒ 先到威胁同侧的上方布位，不追尾巴。
    const sideCell = flank ? null : this.sideSwitchTarget(player, enemy)
    // 换侧不适用时清掉缓存：`huntIceCommit` 用它当门（只在「需要横穿基地换侧」时才提交冰面横走）。
    if (!sideCell) this.state.sideSwitchCell = null
    if (sideCell) {
      this.state.stanceEnemyCol = ec
      this.state.stanceEnemyRow = er
      this.state.stanceEnemyDir = eDir
      this.state.stanceTick = 0
      this.state.stanceCell = sideCell
      this.state.stanceFace = 0
      this.state.stanceLockEnemy = enemy.id
      this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
      this.state.lastStrategy = 'side-switch'
      return this.done(sideCell)
    }
    return null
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
    // 站位粘滞（`huntStanceStick`）：上一拍站位现在仍能打中同一目标 ⇒ 继续用，不因敌人挪一格重选。
    // 每拍验证「还能打」；不能打立即落到下面的正常重选。
    // `defendStanceStick`（A/B）：只对 DEFEND 段开（HUNT 段实测大盘负）。
    if (
      (this.opts.huntStanceStick ||
        (this.opts.defendStanceStick && this.deps.currentGoalDefend())) &&
      this.state.stanceCell &&
      this.state.stanceLockEnemy === enemy.id &&
      flankStickOk
    ) {
      const st = this.state.stanceCell
      const stHazard =
        safety && (flank || this.state.stanceFace <= 1) && this.stanceCellUnsafe(player, st)
      const dEnemy = Math.abs(st.col - ec) + Math.abs(st.row - er)
      // **粘滞位的弹道安全门**：只排「下一拍就会挨实弹」的位（`threatAt`），不排「在敌车火线带里」
      // ——后者几乎对所有守位都成立，会把粘滞变成每拍重选（整局 120→87 的反例）。
      // 护盾期子弹打不穿盾 ⇒ 不需要因实弹重选站位。
      const stUnderFire =
        !this.deps.shielded(player) &&
        threatAt(this.world, st, tankCell(player)) >= THREAT_BULLET_PENALTY
      // **只在「贴着位」或「敌车贴身」时粘**（2026-12-14 细化）：远程锁定几拍前选的格会把路径
      // 锁死（整局 W→输 的样本），但贴身火并时来回重选站位就是挨枪的主因（g61 的 460 拍 0 发）。
      const pcNow = tankCell(player)
      const dStance = Math.abs(st.col - pcNow.col) + Math.abs(st.row - pcNow.row)
      if (dEnemy <= 12 && !stUnderFire && !stHazard && (dStance <= 2 || dEnemy <= 3)) {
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
      (this.opts.huntStanceLock || (this.opts.defendStanceLock && this.deps.currentGoalDefend())) &&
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
    ec: number,
    er: number,
    eDir: Direction,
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
    const nearPick = flank ? false : soloHunt
    const avoidThreat = (this.opts.huntSafeStance || flank) && !this.deps.shielded(player)
    // 基地裸奔（敌车弹道上没有任何环墙砖）⇒ 把封路格并进候选：用车身挡那一发。
    let plate: Cell[] | null = null
    if ((this.opts.baseSeal || this.opts.baseSealStance) && !this.deps.fenceActive()) {
      const p2 = sealPlate(this.world, enemy, this.opts.baseSealCells)
      if (p2.length) plate = p2
    }
    // 基地吃紧（环墙 ≤ baseFlatFace 格）⇒ 命中面权重清零：优先「马上能打的那一枪」。
    // 依据（`tools/sim/human-replay/defend-gap.ts --trace`，g69-69-t3082）：人类在敌车正列 5 格外一发击杀，
    // 执行器去抢「背后命中面 +300」的站位，走过去的路正好把基地让开 ⇒ 61 拍被拆。
    const flatFace = flank
      ? false
      : (this.opts.baseFlatFace > 0 && ringBricksLeft(this.world) <= this.opts.baseFlatFace) ||
        this.deps.currentGoalDefend() ||
        this.deps.shielded(player)
    const faceScale = flank
      ? Math.max(this.opts.huntFaceWeight, 100)
      : this.faceScaleFor(player, enemy)
    // ⚠ 试过「守家半径」在**站位层**限制候选：无效 —— `pickStance` 返回 null 时会回退成
    // 「直接追敌人格」，比任何站位都离家更远（5/6/8 格三档读数逐字节相同）。真要守家只能在
    // **目标选择层**（少追/不追远处目标），那是 Stage 2 的语义，不是站位旋钮。
    // ETA 优先；没有任何 ETA 候选（远距/全被挡）就回退旧评分——不能返回 null，
    // 那会让 `resolveGoal` 退回「追敌人格」（比任何站位都更远）。
    // 「预测轨迹 + 最早命中」优先（用户 2026-12-12 口径）：停 vs 移动一格，比谁更早能真打中，
    // 并避开敌方炮口轴线；没有任何时机就回退旧评分（继续追）。
    // 预测轨迹锁定 20 拍：敌车会追玩家，「我一动它就转向」⇒ 每拍重算会让预测与决策自激抖动。
    const PATH_CACHE_TICKS = 20
    if (
      !this.state.pathCache ||
      this.state.pathCacheEnemy !== enemy.id ||
      this.world.frame - this.state.pathCacheFrame >= PATH_CACHE_TICKS
    ) {
      this.state.pathCache = predictEnemyPath(enemy, 175, this.world)
      this.state.pathCacheFrame = this.world.frame
      this.state.pathCacheEnemy = enemy.id
    }
    // 「追」的候选格也用同一把 ETA 尺子：否则 9 邻域无解就回退旧评分 ⇒ 一停一追抖动。
    let oldPick: { cell: { col: number; row: number } | null } | null = null
    if (this.opts.huntStancePath && !flank) {
      oldPick = pickStance(
        this.world,
        player,
        enemy,
        avoidThreat,
        nearPick,
        plate,
        flatFace,
        faceScale,
        this.opts.huntStanceMax,
        this.opts.huntStanceDist,
        null,
      )
    }
    const interceptPick =
      this.opts.huntIntercept && !this.opts.huntStancePath && !flank
        ? pickStanceByPath(this.world, player, enemy, {
            path: this.state.pathCache,
            radius: 1,
            waitAtDest: this.opts.huntInterceptWait,
            pathAt: 24,
            horizon: 90,
            maxArrive: 60,
            etaCap: 80,
          })
        : null
    if (interceptPick) {
      this.state.lastStrategy = 'intercept-path'
      this.state.stanceEnemyCol = ec
      this.state.stanceEnemyRow = er
      this.state.stanceEnemyDir = eDir
      this.state.stanceTick = 0
      this.state.stanceCell = interceptPick.cell
      this.state.stanceFace = 0
      this.state.stanceLockEnemy = enemy.id
      this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
      return { early: this.done(interceptPick.cell) }
    }
    const pathPick =
      this.opts.huntStancePath && !flank
        ? pickStanceByPath(this.world, player, enemy, {
            path: this.state.pathCache,
            extra: oldPick?.cell ?? null,
          })
        : null
    if (pathPick) {
      this.state.lastStrategy = 'path-pick'
      this.state.stanceEnemyCol = ec
      this.state.stanceEnemyRow = er
      this.state.stanceEnemyDir = eDir
      this.state.stanceTick = 0
      this.state.stanceCell = pathPick.cell
      this.state.stanceFace = 0
      this.state.stanceLockEnemy = enemy.id
      this.state.stanceLockUntil = this.world.frame + HUNT_STANCE_LOCK_TICKS
      return { early: this.done(pathPick.cell) }
    }
    const etaPick =
      this.opts.huntStanceEta && !flank
        ? pickStanceEta(this.world, player, enemy, {
            // 用户口径：只比「停 vs 移动一两格」——**不选目标周围环**（那是「追」）。
            // 候选 = 原地 + 8 邻域。
            radius: 0,
            localRadius: 1,
            faceWeight: 0.5,
            keep: this.state.stanceCell,
          })
        : null
    const coverFn = this.opts.huntMultiCover
      ? (col: number, row: number) => {
          this.updateCoverTargets(player)
          return this.coverAt(col, row, player)
        }
      : null
    const holdCand =
      this.opts.huntHoldCell && !flank ? this.holdCandidate(player, enemy, faceScale) : null
    const blockBase = this.deps.currentGoalDefend() ? this.opts.huntBlockBase : 0
    let picked =
      etaPick && etaPick.cell
        ? etaPick
        : pickStance(
            this.world,
            player,
            enemy,
            avoidThreat,
            nearPick,
            plate,
            flatFace,
            faceScale,
            this.opts.huntStanceMax,
            this.opts.huntStanceDist,
            holdCand,
            coverFn,
            this.opts.huntWalkStance,
            this.opts.huntWalkCap,
            // 「拦在敌人与基地之间」只在 DEFEND 段生效（2026-12-16）：非 DEFEND 的 HUNT 追车
            // 需要绕侧/背命中面，全局加分整局（block12 −5 胜、block4 同分不同翻转）；
            // DEFEND 的兜底站位（defendStanceCell 无解时）若选到敌车背侧/远侧，玩家会越过基地被拆
            // （g5/g24/g61/g117/g146/g148/g160/g194 等 11 局翻转）。
            blockBase,
          )
    this.state.lastStrategy = etaPick && etaPick.cell ? 'eta-pick' : 'pick-stance'
    // 安全切入：按地图上炮弹方向/速度检查站位格，会被打中就重选避弹格。
    // 非终局只在「选了正面位」时启用（侧/背位不因路过炮弹改选）。
    if (
      safety &&
      picked.cell &&
      (flank || picked.face <= 1) &&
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
        this.opts.huntStanceMax,
        this.opts.huntStanceDist,
        null,
        coverFn,
        this.opts.huntWalkStance,
        this.opts.huntWalkCap,
        blockBase,
        (col: number, row: number) => this.stanceCellUnsafe(player, { col, row }),
      )
      if (safePick.cell) {
        picked = safePick
        this.state.lastStrategy = 'safe-entry'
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
    return { picked, plate }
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
      // 近半径找不到守位 ⇒ 远半径再找一次（`defendFarFallback`，A/B，缺省关）。
      if (!post && this.opts.defendFarFallback && player) {
        post = defendStanceCell(this.world, player, enemy, DEFEND_FAR_WALK, this.deps.envDefHoldNow)
      }
      // 旧口径兜底（`defendCell`：封裸奔弹道，否则威胁同侧、基地上方 2–4 行）：`defendStanceCell`
      // 的「不比威胁更远离基地」门在威胁已贴家（td ≤ 4）时几乎无解，返回 null ⇒ 落到通用追车
      // 站位（站到敌车北侧，基地在它炮口下）。只在 8 格内可用时兜底，不做长转场。
      if (!post && player) {
        const alt = defendCell(this.world, enemy)
        if (alt) {
          const wf = walkDistField(this.world.tileMap, tankCell(player), DEFEND_FAR_WALK)
          if (wf[alt.row * GRID + alt.col]! >= 0) post = alt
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

/**
 * 危险门控（窄门控版）：环墙剩余砖 ≤ `huntDangerRing` 且目标离基地 ≤ `huntDangerDist`
 * 才启用 `huntTurnGate` / `huntNoLosStep`。目的：只在「基地马上要没」的最后时刻改行为，
 * 避免全局换批（实测无限门控时 8 段里修 1 段、新增 3–7 段）。
 */
export function baseCritical(ctl: GoalController, tracked: Tank | undefined): boolean {
  if (!tracked) return false
  const bp = ctl.world.tileMap.getBasePos()
  if (!bp) return false
  const bc = (bp.x / CELL) | 0
  const br = (bp.y / CELL) | 0
  const ec = (tracked.x / CELL) | 0
  const er = (tracked.y / CELL) | 0
  if (Math.abs(ec - bc) + Math.abs(er - br) > ctl.huntDangerDist) return false
  return ringBricksLeft(ctl.world) <= ctl.huntDangerRing
}

export function noLosStepTowardThreat(ctl: GoalController, player: Tank): boolean {
  const tracked =
    ctl.trackedId === null ? undefined : ctl.world.allTanks.find((t) => t.id === ctl.trackedId)
  if (!tracked || !tracked.alive) return false
  if (!ctl.baseCritical(tracked)) return false
  const pc = tankCell(player)
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (stepStatus(ctl.world, player, dir) !== 'free') continue
    if (!turnWillCommit(ctl.world, player, dir)) continue
    const v = DIR_VECTORS[dir]
    const nx = (pc.col + v.dx) * CELL
    const ny = (pc.row + v.dy) * CELL
    for (let j = 0; j < AIM_DIRS.length; j++) {
      const sol = shotSolutionAt(
        ctl.world,
        nx,
        ny,
        player.w,
        player.h,
        player.bulletSpeed,
        tracked,
        AIM_DIRS[j]!,
      )
      if (sol && sol.tick <= 20) {
        ctl.setMove(dir)
        ctl.replanTimer = 0
        return true
      }
    }
  }
  return false
}

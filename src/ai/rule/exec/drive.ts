import { frontIsBrick } from '../core/grid'
import { iceCorridorStep } from '../nav/ice-corridor'
import { carvePlan } from '../nav/motion'
import { slideAlongWall } from '../nav/motion'
import { hasShotSolution } from '../predict/aim'
import { THREAT_STEP_LANE_CELLS } from '../predict/threat'
import { inEnemyLane } from '../predict/threat'
import { THREAT_BULLET_PENALTY } from '../predict/threat'
import { threatAt } from '../predict/threat'
import { N } from '../contracts/tuning'
import { THREAT_STEP_MAX_HOLDS } from '../predict/threat'
import {
  OPPOSITE,
  TANK_PIN_ESCAPE_TICKS,
  TANK_PIN_STALL_TICKS,
  TURN_HOLD_TICKS,
} from '../contracts/tuning'
import { fireReady } from '../predict/aim'
import { STOP_FIRE_MAX_RUN } from '../contracts/tuning'
import { HOLD_FIRE_MIN_PATH_CELLS } from '../contracts/tuning'
import { HOLD_FIRE_MAX_TICKS } from '../contracts/tuning'
import { SLACK_COMBAT_TICKS } from '../contracts/tuning'
import { stepEntersEnemyFireLane, stepWouldBeHit } from '../predict/threat'
import { basePressure } from '../goals/goal-shoot'
import { ALIGN_MAX_TICKS } from '../contracts/tuning'
import { isDefendThreat } from '../goals/defend-threat'
import { southStrikeThreat } from '../goals/south-strike'
import { landingCellDist, southLandingDuelCell } from '../goals/south-lane'
import { southLanePriorityThreat } from '../predict/south-strike'
import { boxHitWithin, landingEntrySafeDelay, laneAlignDir } from '../predict/threat'
import { turnWillCommit } from '../../../utils/turn-gate'
import { SHOOT_NEXT_LEAD_TAKE } from '../contracts/tuning'
import { SHOOT_NEXT_LEAD_KEEP } from '../contracts/tuning'
import { SHOOT_TURN_ADVANTAGE } from '../contracts/tuning'
import { TICK_MS } from '../../../constants'
import { AIM_DIRS } from '../contracts/tuning'
import { shootClassAt } from '../predict/lead'
import { baseInLine, baseOrRingInLine } from '../core/grid'
import { GOAL_SHOOT } from '../contracts/types'
import { midLaneLowerHalfHunt, midLaneNoSteel } from '../goals/mid-lane'
import { northLaneKind } from '../core/goal-geom'
import { completeGoal } from './tracking'
import { isCarveableCell } from '../core/breakable'
import { GOAL_CARVE } from '../contracts/types'
import { tankCell } from '../core/grid'
import { type BaseMove } from '../survival/survival'
import { advanceGoal } from './tracking'
import { GOAL_NONE } from '../contracts/types'
import { nextShotSpeed, predictHitTick, predictHitTickAt } from '../core/shot-model'
import { stepStatus } from '../core/grid'
import { muzzleOf } from '../predict/lead'
import { GOAL_PICKUP } from '../contracts/types'
import { GOAL_ATTACK } from '../contracts/types'
import { GOAL_HUNT } from '../contracts/types'
import { GOAL_NAVIGATE } from '../contracts/types'
import type { Cell } from '../../../utils/pathfind'
import { GRID } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import { centerCell } from '../core/grid'
import { type Direction } from '../../../constants'
import { CELL } from '../../../constants'
import { tankBlockingStep } from '../core/grid'
import { allyBlockingStep } from '../core/grid'
import { pixelMoveBlocked, pixelStepBlocked, snappedDirX, snappedDirY } from '../core/grid'
import { freezeCarveShotFrom, freezeShotDir, soloDuelAdvantage } from '../predict/stance-eval'
import type { Tank } from '../../../types'
import type { World } from '../../../game/World'
import type { GoalController, GoalTokenLike } from './controller'
/** V3 hop 在途开火原地截停上限（拍）：超过则交回路径跟随把 hop 走完（破原地死锁）。 */
const HOP_FIRE_STALL_MAX_TICKS = 40
/**
 * 冰期 HUNT 驾驶：能打到目标就不换位；例外 = 沿炮口方向（始终朝向目标）前进一格且
 * 距离目标/下一目标/道具缩短。返回 true = 已决定本拍动作（含原地不动）。
 */
export function freezeDrive(ctl: GoalController, player: Tank, enemy: Tank): boolean {
  const shot = freezeShotDir(ctl.world, player, enemy)
  if (shot) {
    const dir = shot.dir
    const stepOk =
      !pixelStepBlocked(ctl.world, player, dir, Math.max(0.5, player.speed)) &&
      !tankBlockingStep(ctl.world, player, dir)
    if (stepOk && ctl.freezeStepShrinks(player, dir, enemy)) {
      ctl.forceMove(dir)
      return true
    }
    if (player.dir !== dir) {
      ctl.forceMove(dir)
      return true
    }
    // 对齐即停时把这一枪打出去（用户口径 2026-12-20 g20 0:05）：旧版只 `setMove(null)`，
    // 整个冰期一枪不发，玩家站在目标列里原地发呆。`freezeShotDir` 已排除朝基地弹道。
    if (fireReady(ctl.world, player)) {
      ctl.firing = true
      ctl.fireAimDir = dir
    }
    ctl.setMove(null)
    return true
  }
  // 路径到格但像素未对齐站位（转向 snap 会把炮口压到砖）：继续对齐到站位左上角。
  const stance = ctl.stanceCell
  if (!stance) return false
  const dx = stance.col * CELL - player.x
  const dy = stance.row * CELL - player.y
  if (Math.abs(dx) >= CELL || Math.abs(dy) >= CELL) return false
  if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) {
    // 已对齐站位但火线只隔 1–2 层普通砖墙（用户口径 s28-t69 0:41）：
    // 原位朝墙开火拆砖，清出火线后再打冻住的目标。
    const shotIntervalTicks = Math.max(
      1,
      Math.ceil((player.nextFireInterval > 0 ? player.nextFireInterval : 800) / TICK_MS),
    )
    const carve = freezeCarveShotFrom(
      ctl.world,
      player.x,
      player.y,
      player,
      enemy,
      undefined,
      2,
      shotIntervalTicks,
    )
    if (!carve) return false
    if (player.dir !== carve.dir) {
      // 转向同拍开火（引擎接受转向时会沿新朝向开火）；不转向就永远打不出拆砖枪。
      ctl.forceMove(carve.dir)
      if (fireReady(ctl.world, player)) {
        ctl.firing = true
        ctl.fireAimDir = carve.dir
      }
      return true
    }
    if (fireReady(ctl.world, player)) {
      ctl.firing = true
      ctl.fireAimDir = carve.dir
    }
    ctl.setMove(null)
    return true
  }
  let dir: Direction
  if (Math.abs(dx) >= Math.abs(dy)) dir = dx < 0 ? 'left' : 'right'
  else dir = dy < 0 ? 'up' : 'down'
  const blocked = (d: Direction): boolean =>
    pixelStepBlocked(ctl.world, player, d, Math.max(0.5, player.speed)) ||
    tankBlockingStep(ctl.world, player, d) !== null ||
    allyBlockingStep(ctl.world, player, d) !== null
  if (blocked(dir)) {
    const alt: Direction | null =
      Math.abs(dx) >= Math.abs(dy)
        ? dy < -0.5
          ? 'up'
          : dy > 0.5
            ? 'down'
            : null
        : dx < -0.5
          ? 'left'
          : dx > 0.5
            ? 'right'
            : null
    if (!alt || blocked(alt)) return false
    dir = alt
  }
  ctl.setMove(dir)
  return true
}

export function freezeStepShrinks(
  ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemy: Tank,
): boolean {
  const pc = centerCell(player)
  const v = DIR_VECTORS[dir]
  const nx = pc.col + v.dx
  const ny = pc.row + v.dy
  if (nx < 0 || ny < 0 || nx >= GRID || ny >= GRID) return false
  const shrinks = (c: Cell): boolean =>
    Math.abs(c.col - nx) + Math.abs(c.row - ny) <
    Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
  if (shrinks(centerCell(enemy))) return true
  for (let i = ctl.goalIdx + 1; i < ctl.goals.length; i++) {
    const g = ctl.goals[i]!
    if (g.type === GOAL_HUNT || g.type === GOAL_ATTACK) {
      const id = g.trackId
      if (id !== undefined) {
        const t = ctl.world.allTanks.find((x) => x.id === id && x.alive)
        if (t && shrinks(centerCell(t))) return true
      }
    } else if (g.type === GOAL_PICKUP && g.cell !== undefined && g.cell >= 0) {
      const c = { col: g.cell % 25, row: Math.floor(g.cell / 25) }
      if (shrinks(c)) return true
    }
  }
  return false
}

export function muzzleClipDir(ctl: GoalController, player: Tank, dir: Direction): boolean {
  const m = muzzleOf(player, dir)
  const xs = [m.x, m.x + 5]
  const ys = [m.y, m.y + 5]
  for (let a = 0; a < 2; a++) {
    for (let b = 0; b < 2; b++) {
      const c = Math.floor(xs[a]! / CELL)
      const r = Math.floor(ys[b]! / CELL)
      if (c < 0 || c >= GRID || r < 0 || r >= GRID) return true
      const t = ctl.world.tileMap.grid[r]![c]!
      if (t === 'brick' || t === 'steel') return true
    }
  }
  return false
}

export function unlockStep(
  ctl: GoalController,
  player: Tank,
  tracked: Tank | undefined,
): Direction | null {
  if (!tracked || !tracked.alive) return null
  const tc = centerCell(tracked)
  const pc = centerCell(player)
  const dc = tc.col - pc.col
  const dr = tc.row - pc.row
  if (Math.abs(dc) + Math.abs(dr) > 6) return null
  // **只修「同列/同行差 1px」**（g111）：目标在正下/正上方（列差 ≤1）⇒ 只横挪 1px、只认上/下解；
  // 目标在正左/右（行差 ≤1）⇒ 只纵挪、只认左/右解。斜向/追击不碰（全向版 35 局翻转、净 −7）。
  let steps: readonly Direction[]
  let aims: readonly Direction[]
  if (Math.abs(dc) <= 1) {
    steps = ['left', 'right']
    aims = ['up', 'down']
  } else if (Math.abs(dr) <= 1) {
    steps = ['up', 'down']
    aims = ['left', 'right']
  } else {
    return null
  }
  for (let i = 0; i < steps.length; i++) {
    const d = steps[i]!
    if (pixelStepBlocked(ctl.world, player, d)) continue
    // 只走**整格判定也 free** 的那 1px：整格是 hard 的「解锁」会把车塞进墙边（g176 k=169 起分叉）。
    if (stepStatus(ctl.world, player, d) !== 'free') continue
    const v = DIR_VECTORS[d]
    const ghost = { x: player.x + v.dx, y: player.y + v.dy, w: player.w, h: player.h } as Tank
    for (let a = 0; a < aims.length; a++) {
      const ad = aims[a]!
      // **必须是「炮口 6px 弹丸擦砖」这一种**：远处有墙/无射界不该靠挪 1px 解决。
      if (!ctl.muzzleClipDir(player, ad)) continue
      if (predictHitTick(ctl.world, ghost, player.bulletSpeed, tracked, ad, true) >= 0) return d
    }
  }
  return null
}

export function replan(ctl: GoalController, from: Cell, to: Cell, detour = false): boolean {
  ctl.stats.replans += 1
  const curToken = ctl.goals[ctl.goalIdx]
  const tracked =
    ctl.trackedId === null
      ? undefined
      : ctl.world.allTanks.find((t) => t.id === ctl.trackedId && t.alive)
  // 中路无钢图 hunt 下半区敌人：路线强制走下半区（s34 用户口径 2026-12-22）——
  // 无现成通路时按 A* 凿砖开路，击杀后能沿下半区短路线回防中路。
  // 例外（2026-12-28 hard-s34 t25）：玩家从上半区走 `south-rush-block` 回防底行封路格时，
  // 不能为了「少走上半区格」强穿砖墙；交回普通 A* 成本（砖代价 5），优先已打通的南向走廊。
  const southReturnRush =
    ctl.stanceSelector.state.lastStrategy === 'south-rush-block' &&
    tracked !== undefined &&
    southStrikeThreat(ctl.world, tracked)
  const lowerHalfRoute =
    !detour &&
    !southReturnRush &&
    (curToken?.type === GOAL_HUNT || curToken?.type === GOAL_ATTACK) &&
    midLaneLowerHalfHunt(ctl.world, tracked)
  const outcome = ctl.navigation.replan(ctl.world, {
    from,
    to,
    detour,
    cellGoal: (curToken?.targetKind ?? 1) === 1,
    goalType: curToken?.type ?? GOAL_NONE,
    shielded: ctl.shielded(ctl.selfTank()),
    exactCell: curToken?.exactCell === true,
    lowerHalfRoute,
  })
  ctl.carveCell = outcome.isBrick ? to : null
  const plan = outcome.path
  if (!plan) {
    // 顺路拾取失败：不弹槽、不计 unreachable（它只是「顺手」），交给调用方清掉 detour。
    if (detour) return false
    ctl.stats.unreachable += 1
    ctl.stats.switches += 1
    ctl.path = []
    advanceGoal(ctl)
    return true
  }
  ctl.path = plan
  return true
}

/**
 * `exactCell` 精确站位的像素对齐（北向火线只依赖 x：把 x 对到 `goal.col * CELL`）：
 * 只动 x 不动 y——同格内 y 不影响北向弹带，白挪 12px 会扰动轨迹（g9 满池翻转）；
 * 路径已空（已在本格但停在格内偏移像素）时也调用，否则 goal-planner 的弹带口径不认到位会活锁
 * （g25 k1427~1463：NAVIGATE 精确同格 ↔ HUNT 12 拍循环）。
 */
function exactPosShootAlignDir(
  ctl: GoalController,
  player: Tank,
  goal: { col: number; row: number },
): Direction | null {
  const lx = goal.col * CELL - player.x
  const ly = goal.row * CELL - player.y
  const xDir: Direction = lx > 0 ? 'right' : 'left'
  const yDir: Direction = ly > 0 ? 'down' : 'up'
  const cands: Array<[number, Direction]> =
    Math.abs(lx) >= Math.abs(ly)
      ? [
          [lx, xDir],
          [ly, yDir],
        ]
      : [
          [ly, yDir],
          [lx, xDir],
        ]
  for (const [delta, ad] of cands) {
    if (Math.abs(delta) <= 2) continue
    if (pixelStepBlocked(ctl.world, player, ad, Math.max(0.5, player.speed))) continue
    if (turnWillCommit(ctl.world, player, ad)) return ad
  }
  return null
}

function exactStanceAlignDir(
  ctl: GoalController,
  player: Tank,
  goal: { col: number; row: number } | null,
  exact: boolean,
): Direction | null {
  if (!exact || !goal || goal.col < 0) return null
  // 北向弹带覆盖的列必须正好是 goal.col / goal.col+1；δ∈[-2,2] 的像素误差等价。
  const bandLo = Math.floor((player.x + 13) / CELL)
  const bandHi = Math.floor((player.x + 19 - 0.001) / CELL)
  if (bandLo === goal.col && bandHi === goal.col + 1) return null
  const lx = goal.col * CELL - player.x
  const ad: Direction = lx > 0 ? 'right' : 'left'
  if (!pixelStepBlocked(ctl.world, player, ad, Math.max(0.5, player.speed))) {
    if (turnWillCommit(ctl.world, player, ad)) return ad
  }
  return null
}

export function drive(ctl: GoalController, player: Tank): BaseMove {
  if (!ctl.driving) {
    ctl.driving = true
    ctl.draftDir = null
    ctl.draftPreview = null
    ctl.draftMoveSrc = 'drive'
    ctl.draftApplyHoldGate = false
    ctl.draftGateActive = false
    ctl.draftGateDir = null
    ctl.draftOverridden = false
  }
  ctl.driveImpl(player)
  return ctl.currentBaseMove()
}

/**
 * 路径消费与重规划账本（进新格 shift / stuck / replanTimer / mustReplan）。
 * 返回 false 表示顺路目的地重规划失败、本拍已清路径需直接 return。
 * 任何 `driveImpl` 早退分支（含非开火的 tryDirectFire 截停）都不得跳过这段，否则路径账本停在旧格上。
 */
function runPathLedger(ctl: GoalController, cell: Cell, goal: Cell): boolean {
  // 路径消费口径：**进新格才 shift 一步**。
  const enteredNewCell =
    !ctl.lastCell || ctl.lastCell.col !== cell.col || ctl.lastCell.row !== cell.row
  if (enteredNewCell) {
    const prev = ctl.lastCell
    const stepDir = ctl.path[0]
    // G1 bug 修（gemini P0-3）：只有「新格 == 上一格 + path[0]」才是沿路走了一步。
    // dodge 横移 / 滑墙的格变化不能消耗路径首步，否则未走的那一步被静默丢掉，
    // 之后沿错位路径顶墙（配 replanEvery=30 时 30 拍才自愈）。偏离 ⇒ 立即重规划。
    const followedPath =
      prev !== null &&
      stepDir !== undefined &&
      cell.col === prev.col + DIR_VECTORS[stepDir].dx &&
      cell.row === prev.row + DIR_VECTORS[stepDir].dy
    if (followedPath) ctl.path.shift()
    else if (prev !== null) ctl.replanTimer = 0
    ctl.lastCell = cell
    ctl.stuck = 0
  } else if (ctl.moveDir !== null) {
    ctl.stuck += 1
    // 出口被堵（贴墙/贴角/被地形卡住）：先重规划；长时间没进展就判不可达、弹槽。
    if (ctl.stuck === 40) ctl.replanTimer = 0 // 触发 mustReplan
    if (ctl.stuck >= 120) {
      ctl.stats.unreachable += 1
      ctl.stats.switches += 1
      ctl.stuck = 0
      advanceGoal(ctl)
      return false
    }
  }
  ctl.replanTimer -= 1
  const revision = ctl.world.tileMap.revision
  const mustReplan =
    ctl.path.length === 0 ||
    ctl.plannedGoalSeq !== ctl.goalSeq ||
    ctl.plannedRevision !== revision ||
    ctl.replanTimer <= 0
  if (mustReplan) {
    const detour = ctl.detourCell
    const ok = ctl.replan(cell, detour ?? goal, detour !== null)
    if (!ok) {
      // 顺路目的地不可达：丢掉这次顺路，本拍不走（下一拍按主线重规划），不动主线目标。
      ctl.setDetour(null)
      ctl.path = []
      return false
    }
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = revision
    ctl.replanTimer = ctl.replanEvery
    ctl.lastCell = cell
  }
  return true
}

/**
 * 路径转向门：即将换轴转弯时，先按**转向后 snap 位置**检查对目标的火线和前方障碍。
 * 若转向后无真实命中解、但沿当前方向走到下一个 snap 位有解 ⇒ 本拍不转，继续沿旧方向
 * 补齐半格（hard-s34-base-l3-t76 t4446：x157→snap 160 转南被 col10 砖挡死；继续东到
 * x168→snap 176 背击 col12 敌车）。下一 snap 也无解时不拦，避免无解时把路径拖死。
 * 只在目标为基地威胁（isDefendThreat）且处于核心守家策略时启用；目标须在火线前方
 * 36..60px 的临近区（80px 内）：排除点对点/远距目标，避免延迟半格拖慢防守。
 */
function shouldWaitForTurnLane(
  ctl: GoalController,
  player: Tank,
  dir: Direction,
  goalType: number,
  tracked: Tank | undefined,
): boolean {
  if (goalType !== GOAL_HUNT && goalType !== GOAL_ATTACK) return false
  if (!tracked || !tracked.alive || (tracked.spawnTimer ?? 0) > 0) return false
  const world = ctl.world
  // 只在目标已是基地威胁且处于核心守家策略时启用：普通追击/游走策略的路径转向
  // 不能被额外拉长（满池负翻转显示 pick-stance / bottom-row-lane 等触发多为拖慢防守）。
  if (!isDefendThreat(world, tracked)) return false
  const lastStrat = ctl.stanceSelector.state.lastStrategy
  if (lastStrat !== 'sticky' && lastStrat !== 'mid-lane-guard') return false
  if (dir === player.dir) return false
  if (ctl.carveCell || ctl.turnFireDir !== null) return false
  if (world.freezeTimer > 0 || world.isTankOnIce(player)) return false
  const curVertical = player.dir === 'up' || player.dir === 'down'
  const newVertical = dir === 'up' || dir === 'down'
  if (curVertical === newVertical) return false
  // 目标须沿新火线轴向运动（或静止）：排除横向穿越目标在走到下一 snap 时
  // 反复制造/丢失提前量解而把玩家一路拖走（负翻转中多数触发为横向目标）。
  const trackedMoving = Math.hypot(tracked.vx, tracked.vy) >= 0.05 || tracked.moving
  if (trackedMoving) {
    const trackedVertical = tracked.dir === 'up' || tracked.dir === 'down'
    if (trackedVertical !== newVertical) return false
  }
  const v = DIR_VECTORS[dir]
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const dxT = tracked.x + tracked.w / 2 - pcx
  const dyT = tracked.y + tracked.h / 2 - pcy
  const alongT = dxT * v.dx + dyT * v.dy
  if (alongT < 36 || alongT > 60) return false
  // 只处理近身目标（≤5 格）：远距目标冻结解不稳定，延迟半格反而拖慢防守。
  if (dxT * dxT + dyT * dyT > 80 * 80) return false
  const bv = nextShotSpeed(world, player)
  // 只按静态火线几何判断（冻结解）：转向后 snap 位被砖/钢挡住则不算可打，
  // 不用移动目标的远距提前量解，避免追逐交叉目标反复延迟。
  const sx = snappedDirX(player, dir)
  const sy = snappedDirY(player, dir)
  if (predictHitTickAt(world, sx, sy, player.w, player.h, bv, tracked, dir, true) >= 0) return false
  // 沿当前方向走到下一 snap 位：那里若有静态火线解，就再走半格再转。
  let nx = player.x
  let ny = player.y
  if (player.dir === 'right') nx = Math.round(player.x / CELL) * CELL + CELL
  else if (player.dir === 'left') nx = Math.round(player.x / CELL) * CELL - CELL
  else if (player.dir === 'down') ny = Math.round(player.y / CELL) * CELL + CELL
  else ny = Math.round(player.y / CELL) * CELL - CELL
  if (predictHitTickAt(world, nx, ny, player.w, player.h, bv, tracked, dir, true) < 0) return false
  // 旧方向必须真的能走到「下一次 snap 生效点」（下一格中线，CELL/2）：
  // 用 pixelMoveBlocked（把砖也算阻挡）扫完整段，防止顶砖原地死锁。
  const dist = Math.max(0, Math.abs(nx - player.x) + Math.abs(ny - player.y) - CELL / 2)
  for (let d = 1; d < dist; d += 1) {
    if (pixelMoveBlocked(world, player, player.dir, d)) return false
  }
  if (pixelMoveBlocked(world, player, player.dir, Math.max(0.5, dist))) return false
  if (tankBlockingStep(world, player, player.dir) !== null) return false
  if (allyBlockingStep(world, player, player.dir) !== null) return false
  return true
}

function completeGoalAndRedrive(ctl: GoalController, player: Tank): void {
  completeGoal(ctl)
  if (ctl.goalCell) {
    ctl.depth += 1
    try {
      ctl.drive(player)
    } finally {
      ctl.depth -= 1
    }
  }
}

function driveArrivalAlign(
  ctl: GoalController,
  player: Tank,
  goal: Cell,
  cell: Cell,
  goalType: number,
  curToken: GoalTokenLike | undefined,
  posShoot: boolean,
  posShootTransit: boolean,
): boolean {
  // 精确落位 NAVIGATE（`exactCell`）：2×2 覆盖目标格≠到位；先按北向弹带把 x 像素对齐，
  // 对齐后才允许完成弹槽（否则停在格内偏移像素 → 下个 replan 再发同格 NAVIGATE → 12 拍振荡）。
  if (goalType === GOAL_NAVIGATE && curToken?.exactCell === true) {
    if (
      goal.col >= cell.col &&
      goal.col <= cell.col + 1 &&
      goal.row >= cell.row &&
      goal.row <= cell.row + 1
    ) {
      // V3 hop（`alignV3`）：planner 要求 x/y 都在目标格 ±4px 内才算到位；`exactStanceAlignDir`
      // 只对 x 弹带列，y 被外力（受击/冰滑）推走 >4px 时永远修不回来 ⇒ 卡 hop 状态。
      const ad =
        curToken?.alignV3 === true
          ? exactPosShootAlignDir(ctl, player, goal)
          : exactStanceAlignDir(ctl, player, goal, true)
      if (ad) {
        ctl.setMove(ad)
        return true
      }
    }
  }
  // SHOOT 人类对齐 V3（令牌带 `alignV3`）：位置 SHOOT 已在目标里但像素刚漂出 ±3px（站定转向/
  // 火力调整带来 ~1px 漂移）⇒ 先像素回正（而不是落回 A* 在途模式），避免 SHOOT↔NAVIGATE 小挪互踢。
  if (
    curToken?.alignV3 === true &&
    posShoot &&
    posShootTransit &&
    curToken?.exactCell === true &&
    goal.col >= cell.col &&
    goal.col <= cell.col + 1 &&
    goal.row >= cell.row &&
    goal.row <= cell.row + 1
  ) {
    const ad =
      curToken?.posHoldAlign === 1
        ? exactStanceAlignDir(ctl, player, goal, true)
        : exactPosShootAlignDir(ctl, player, goal)
    if (ad) {
      ctl.setMove(ad)
      return true
    }
  }
  // 目标已进入 2×2 足迹 ⇒ 完成，弹槽（弹槽后立刻用新目标重算）。
  // SHOOT/HUNT/ATTACK 是实体攻击目标：到达站位/敌人格不算完成，击杀才算（SHOOT 2026-12-12 起）。
  if (
    goalType !== GOAL_SHOOT &&
    goalType !== GOAL_HUNT &&
    goalType !== GOAL_ATTACK &&
    goal.col >= cell.col &&
    goal.col <= cell.col + 1 &&
    goal.row >= cell.row &&
    goal.row <= cell.row + 1
  ) {
    completeGoalAndRedrive(ctl, player)
    return true
  }
  return false
}

function driveDeadEndDuel(
  ctl: GoalController,
  world: World,
  player: Tank,
  goalType: number,
  posShoot: boolean,
  trackedTank: Tank | undefined,
): boolean {
  // 死胡同回头对枪（用户口径 2026-12-19 g36 0:13）：预测敌车撞墙立即回头 ⇒ 先像素对齐
  // 它的行/列（对齐前不开火、不跟随路径），对齐后原地对枪压制。
  if (
    !posShoot &&
    ctl.stanceSelector.state.lastStrategy === 'dead-end-reverse-duel' &&
    trackedTank
  ) {
    const ad = laneAlignDir(player, trackedTank)
    if (ad) {
      if (
        turnWillCommit(world, player, ad) &&
        !pixelStepBlocked(world, player, ad, Math.max(0.5, player.speed))
      ) {
        ctl.setMove(ad)
        return true
      }
      ctl.setMove(null)
      return true
    }
    if (ctl.tryDirectFire(player, goalType)) return true
    // 已对齐但当前无开火解 ⇒ 不原地干站，落回常规驾驶（追击/找角度/生存层照常）。
  }
  return false
}

interface LandingDuelState {
  handled: boolean
  col: number
  row: number
  duelMove: boolean
}

function resolveLandingDuel(
  ctl: GoalController,
  world: World,
  player: Tank,
  goalType: number,
  posShoot: boolean,
  trackedTank: Tank | undefined,
): LandingDuelState {
  // 底行对枪落点（用户口径 2026-12-19 g36 0:08）：未到落点前不提前开火/不横向脱离；
  // 到位后正常 tryDirectFire 向北对枪。
  const landingCell =
    ctl.stanceSelector.state.lastStrategy === 'south-landing-duel' &&
    trackedTank &&
    (goalType === GOAL_HUNT || goalType === GOAL_ATTACK || (goalType === GOAL_SHOOT && !posShoot))
      ? southLandingDuelCell(world, player, trackedTank)
      : -1
  const landingCol = landingCell >= 0 ? landingCell % 25 : -1
  const landingRow = landingCell >= 0 ? (landingCell / 25) | 0 : -1
  const landingActive = landingCell >= 0
  const landingDist = landingActive ? landingCellDist(player, landingCell) : 99
  // 像素对齐落点格（2026-12-19）：`floor(x/16)` 判到位在从右向左进入时会在格右缘
  // （差 ~14px）就停住，炮口与敌车列错位 ⇒ 对枪打空。到位后先贴齐格坐标再对枪。
  if (landingActive && landingDist === 0) {
    const lx = landingCol * CELL - player.x
    const ly = landingRow * CELL - player.y
    const ad: Direction | null =
      Math.abs(lx) > 1
        ? lx > 0
          ? 'right'
          : 'left'
        : Math.abs(ly) > 1
          ? ly > 0
            ? 'down'
            : 'up'
          : null
    if (
      ad &&
      turnWillCommit(world, player, ad) &&
      !pixelStepBlocked(world, player, ad, Math.max(0.5, player.speed))
    ) {
      ctl.setMove(ad)
      return { handled: true, col: landingCol, row: landingRow, duelMove: false }
    }
  }
  const atLanding = landingActive && landingDist === 0
  // LD 策略只在玩家已在底行且距落点 ≤3 格时才选中（`southLandingDuelCell`），
  // 整个短距离切入过程都不提前开火/不横向脱离，到位后再向北对枪。
  const landingDuelMove = landingActive && !atLanding
  return { handled: false, col: landingCol, row: landingRow, duelMove: landingDuelMove }
}

function driveDirectFireEarly(
  ctl: GoalController,
  player: Tank,
  goal: Cell,
  cell: Cell,
  goalType: number,
  curToken: GoalTokenLike | undefined,
  posShootTransit: boolean,
  landingDuelMove: boolean,
  southDash: boolean,
  southChase: boolean,
): boolean {
  const world = ctl.world
  // SHOOT/HUNT 在射线上时直接开火；两者都打到击杀才算完成（SHOOT 是持续射击，不是单发）。
  // 位置据守在途（posShootTransit）：有实弹射击解（firing=true）就顺手打这一枪，不闭眼走到位；
  // 若只是 crossWait 预瞄持火（返回 true 但 firing=false）则不截停赶路，继续走 A* 去据守位。
  const posShootTransitFree = posShootTransit && curToken?.posHoldTransitFire === 1
  // SHOOT 人类对齐 V3：在途小挪（`NAVIGATE`+`stanceHop`+`exactCell`）沿用位置 SHOOT 在途的
  // 「有实弹射击解就顺手打」口径（N11 的 SHOOT token 在途就是这样开火的）。
  const hopShootFire =
    goalType === GOAL_NAVIGATE && curToken?.stanceHop === true && curToken?.exactCell === true
  if (hopShootFire) {
    const hopFired = ctl.tryDirectFire(player, GOAL_SHOOT)
    if (hopFired && ctl.firing) {
      // 本拍已拿到移动提交（转向/追击）⇒ 正常截停开火。
      if (ctl.moveDir !== null) {
        ctl.hopFireStall = 0
        return true
      }
      // V3 hop 死锁修（2026-12-26，loss 44）：`tryDirectFire` 在已面向目标时会把 moveDir 清空，
      // 若这里每拍都早返回，路径消费与 `replanTimer -= 1` 永不执行 ⇒ 车钉在脏路径上原地开火
      // 160+ 拍（基地被打到 0）。保留站定对枪（人类也这样），但累计到上限后不再截停，
      // 交回路径跟随把 hop 走完（firing 已置，本拍边走边打）。
      if (ctl.hopFireStall < HOP_FIRE_STALL_MAX_TICKS) {
        ctl.hopFireStall += 1
        if (ctl.replanTimer > 0) ctl.replanTimer -= 1
        return true
      }
      ctl.hopFireStall = 0
    } else if (hopFired && ctl.moveDir !== null && ctl.draftMoveSrc === 'force') {
      // 近距对枪前的弹道对齐步（tryDirectFire 未开火、给出横移）：保留该步，不让 A* 覆盖。
      ctl.hopFireStall = 0
      return true
    } else {
      ctl.hopFireStall = 0
    }
  } else if (posShootTransit && !posShootTransitFree) {
    if (ctl.tryDirectFire(player, goalType) && ctl.firing) return true
  } else if (
    goalType === GOAL_HUNT &&
    ctl.stanceSelector.state.lastStrategy === 'advance-side-wait' &&
    goal.col >= cell.col &&
    goal.col <= cell.col + 1 &&
    goal.row >= cell.row &&
    goal.row <= cell.row + 1
  ) {
    // 侧翼等待（t514）：已靠到等待格就原地等目标进入侧射行，不为了提前对枪
    // 朝北/朝敌车方向预对齐移动；能直接开火时就开火。
    const fired = ctl.tryDirectFire(player, goalType)
    if (fired && ctl.firing) return true
    ctl.pendingLaneAlignDir = null
    ctl.setMove(null)
    return true
  } else if (!posShootTransitFree && !landingDuelMove && !southDash && !southChase) {
    // 中路守位「同一行横向火线」（用户口径 2026-12-29 hard-s08 问题 2 修正）：下方守位格
    // 被河流封死时，站位层先在与敌车**同一行**找横向火线格；站定后沿这条横线尽快击杀
    // （隔砖就凿开弹带，已通就直接打），而不是干站或绕到敌车上方。
    // 必须排在 `tryDirectFire` 之前：它的 crossWait 预瞄会返回 true 但不开火并截停驾驶，
    // 车就被钉在横向弹带前干等（实测 t=58 起 mv=up、f=0，砖墙始终没凿开）。
    if (goalType === GOAL_HUNT) {
      const cd = ctl.midLaneSameRowFireDir(player)
      if (cd !== null) {
        if (cd === player.dir) {
          ctl.setMove(null)
          ctl.firing = true
          ctl.fireAimDir = cd
          return true
        }
        // 转向未提交时引擎会取消开火：先只请求转向（deferTurn），下一拍朝向对了再打。
        ctl.setMove(cd)
        return true
      }
    }
    if (ctl.tryDirectFire(player, goalType)) {
      if (!ctl.firing) {
        // 非开火截停（如 !turnWillCommit 的 setMove 转向 defer）：先推进路径账本并释放旧横向冰面锁存。
        if (!runPathLedger(ctl, cell, goal)) return true
        if (world.isTankOnIce(player)) {
          // 冰面上 deferTurn 回退 prevMoveDir 不是「免费滑行」，而是 wantX=speed 持续给旧轴加速、
          // 后续还要 ~20 拍把这段横向惯性衰减完才能换轴（s28-t19 用户窗口 f900–f909 连续 10 拍输出 right）。
          // 直接请求路径方向：冷却内引擎 moving=false 只滑行残余速度不泵横速，冷却一到立即向南。
          ctl.iceLaneCommitDir = null
          const iceWant = ctl.path[0] ?? ctl.draftDir
          // path 在账本重规划后可能为空（已到位）⇒ iceWant 为 undefined，!= null 同时挡 null/undefined。
          if (iceWant != null) ctl.forceMove(iceWant)
        }
      }
      return true
    }
  }
  return false
}

function driveShootBranch(
  ctl: GoalController,
  player: Tank,
  goal: Cell,
  curToken: GoalTokenLike | undefined,
  posShoot: boolean,
  posShootTactical: boolean,
): void {
  const world = ctl.world
  // 精确站位（`exactCell`）：先像素对齐到 top-left = cell*16 再据守开火。
  // 北向弹带横跨 col/col+1；落位停在格右缘 15px（从右进入）会让弹带偏到 col+1/col+2。
  {
    const ad = posShootTactical
      ? curToken?.posHoldAlign === 1
        ? exactStanceAlignDir(ctl, player, goal, true)
        : exactPosShootAlignDir(ctl, player, goal)
      : exactStanceAlignDir(ctl, player, goal, curToken?.exactCell === true)
    if (ad) {
      ctl.setMove(ad)
      return
    }
  }
  ctl.stats.shootTicks += 1
  // 位置据守（planner 自产 `exactCell` 位置 SHOOT）在 `tryDirectFire` 无精确射击解后的安静持火分支：
  // 对齐走廊主向（优先北向非钢挡）后停稳持火，不跑 `blindScoreFor` 四向低门槛盲射泼水/乱转头；
  // 北向隔砖且非基地/环墙方向先凿砖打开走廊（人类 72% 开局站位北向隔砖先凿后守）。开火交给 tryDirectFire。
  if (posShootTactical) {
    const holdDir = tacticalCorridorDir(ctl, player)
    const curDir = player.dir
    if (holdDir !== null && holdDir !== curDir) {
      ctl.setMove(holdDir)
      ctl.stats.shootIdleTicks += 1
      return
    }
    if (frontIsBrick(world, player, curDir) && !baseOrRingInLine(world, player, curDir)) {
      ctl.setMove(null)
      ctl.firing = true
      ctl.fireAimDir = curDir
      ctl.stats.carves += 1
      return
    }
    ctl.setMove(null)
    ctl.firing = false
    ctl.shootIdleRun = 0
    ctl.stats.shootIdleTicks += 1
    return
  }
  const enemies = ctl.world.allTanks.filter(
    (t) => t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0,
  )
  const facing = player.dir
  const fm = muzzleOf(player, facing)
  const canFireFacing =
    !baseInLine(ctl.world, player, facing) &&
    shootClassAt(ctl.world, fm.x, fm.y, facing, player) === 'shoot'
  const facingScore = canFireFacing ? ctl.blindScoreFor(player, enemies, facing) : -1
  // 先把四向都评出来：当前朝向能打不代表它是最值得打的方向。人类会为明显更好的
  // 火线先转（64 个转向片段里执行器 42 个一次没转）。
  let bestDir: Direction | null = null
  let bestScore = -1
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (baseInLine(ctl.world, player, dir)) continue
    const m = muzzleOf(player, dir)
    if (shootClassAt(ctl.world, m.x, m.y, dir, player) !== 'shoot') continue
    const score = ctl.blindScoreFor(player, enemies, dir)
    if (ctl.shootMinScore > 0 && score < ctl.shootMinScore) continue
    if (score > bestScore) {
      bestScore = score
      bestDir = dir
    }
  }
  const facingEligible =
    canFireFacing && (ctl.shootMinScore <= 0 || facingScore >= ctl.shootMinScore)
  // 两发视野：冷却后另一方向还有预判解 ⇒ 下一发还能打它，当前不必为小优势转头；
  // 没有 ⇒ 下一发可能只剩盲射，更愿意现在把这一发用在更优方向。
  let nextLeadElsewhere = 0
  if (facingEligible) {
    const cooldownTicks = Math.max(1, Math.round((player.nextFireInterval ?? 0) / TICK_MS))
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (dir === facing) continue
      const v = ctl.futureLeadScore(player, enemies, dir, cooldownTicks)
      if (v > nextLeadElsewhere) nextLeadElsewhere = v
    }
  }
  const turnAdvantage =
    SHOOT_TURN_ADVANTAGE * (nextLeadElsewhere > 0 ? SHOOT_NEXT_LEAD_KEEP : SHOOT_NEXT_LEAD_TAKE)
  const betterElsewhere =
    !!bestDir && bestDir !== facing && facingScore > 0 && bestScore >= facingScore * turnAdvantage
  if (facingEligible && !betterElsewhere) {
    ctl.setMove(null)
    ctl.shootIdleRun = 0
    ctl.firing = true
    ctl.fireAimDir = facing
    return
  }
  if (bestDir && bestDir !== facing) {
    ctl.setMove(bestDir)
    return
  }
  // SHOOT 清火线（用户口径 2026-12-13）：四向都没有射击解、但某一向只隔砖、砖后这条
  // 车道里有敌车 ⇒ 先凿开。人类首个 SHOOT 段 68.9 拍照样带 CARVE 标签。
  if (ctl.shootCarve) {
    const cd = posShoot ? posShootCarveDir(ctl, player, enemies) : ctl.carveLaneDir(player, enemies)
    if (cd) {
      if (cd === facing) {
        ctl.setMove(null)
        ctl.firing = true
        ctl.fireAimDir = facing
        return
      }
      ctl.setMove(cd)
      return
    }
  }
  // 空闲转向开放走廊（A/B 2026-12-13）：没有射击解、朝向还被砖挡着 ⇒ 转到一条通的车道。
  if (ctl.shootIdleFace) {
    let idleDir = ctl.openLaneDir(player, enemies)
    // 位置据守 SHOOT：北向走廊畅通时优先朝北压走廊（人类段内 ~89% 朝北）。
    if (posShoot && !baseInLine(world, player, 'up')) {
      const mUp = muzzleOf(player, 'up')
      if (shootClassAt(world, mUp.x, mUp.y, 'up', player) === 'shoot') idleDir = 'up'
    }
    if (idleDir && idleDir !== facing) {
      ctl.stats.idleFaces += 1
      ctl.setMove(idleDir)
      return
    }
  }
  ctl.stats.silentNoLane += 1
  ctl.stats.shootIdleTicks += 1
  // 空转 N 拍后靠拢（2026-12-12 A/B，缺省关）：站死等敌人进线 = 把基地让出去。
  if (ctl.shootIdleClose > 0 && enemies.length > 0) {
    ctl.shootIdleRun += 1
    if (ctl.shootIdleRun >= ctl.shootIdleClose) {
      let near = enemies[0]!
      let nd = Infinity
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i]!
        const d = Math.abs(e.x - player.x) + Math.abs(e.y - player.y)
        if (d < nd) {
          nd = d
          near = e
        }
      }
      const dx = near.x + near.w / 2 - (player.x + player.w / 2)
      const dy = near.y + near.h / 2 - (player.y + player.h / 2)
      const pref: Direction =
        Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
      ctl.setMove(ctl.safeStep(player, pref))
      return
    }
  }
  // 2026-12-10 站位 A/B：窗口内换位持续负收益（无预算 1,677 / 24 拍 1,614 / 延迟 1,643
  // vs 原地 1,724），故恢复原地 HOLD。四向转向仍保留（上面 AIM_DIRS 循环）。
  ctl.setMove(null)
  return
}

function driveHuntPixelAlign(ctl: GoalController, player: Tank, goalType: number): boolean {
  // HUNT 像素对齐（`huntPixelAlign`）：连续无射击解时，把炮口挪到「能打通的那一列/行」。
  // 两种目标：① 站位格已被 2×2 覆盖但像素偏差 > 4px（`hunt-g7-t4624`：覆盖 (0,5)、
  // 停在 x=29.8px、炮口落进 col 1 的墙里）；② `pickStance` 全线无解（stanceCell 为空或
  // 退化成敌人格）⇒ 直接按**目标的列/行**对齐（人类贴左墙 x=0 向上打）。
  // 上限 `ALIGN_MAX_TICKS` 拍，避免贴墙后仍无解时无限顶墙。
  // 只对「基本静止」的目标对齐：移动目标要的是追击，钉住对齐会让它跑掉
  // （2026-12-12 实测：hunt1 有 4 段从 114 拍完成变成 480 拍超时，目标全是快车）。
  const alignTarget =
    ctl.trackedId !== null ? ctl.world.allTanks.find((t) => t.id === ctl.trackedId) : undefined
  const alignTargetStill =
    !alignTarget ||
    Math.hypot(alignTarget.vx, alignTarget.vy) <= 0.3 ||
    // 基地残血 + 南下直击威胁：即使敌车在动，也要把炮口对齐到能开火的那一列/行（g13 0:06：
    // 停在格右边 1px、弹带压着钢墙打不到，只能看着它南下拆家）。
    (ctl.world.baseHp > 0 &&
      ctl.world.baseHp <= 70 &&
      alignTarget.alive &&
      southLanePriorityThreat(ctl.world, alignTarget))
  const c0a = Math.floor(player.x / CELL)
  const c1a = Math.floor((player.x + player.w - 1) / CELL)
  const r0a = Math.floor(player.y / CELL)
  const r1a = Math.floor((player.y + player.h - 1) / CELL)
  const stA = ctl.stanceCell
  const coversStanceA =
    !!stA && stA.col >= c0a && stA.col <= c1a && stA.row >= r0a && stA.row <= r1a
  // 移动目标放宽只给「长期无解（noSolRun≥20）且足迹已压在站位格上」的僵局
  // （g196 0:02：玩家贴底边站在站位格里 43 拍打不出去，只因目标在动就拒绝像素对齐）；
  // 普通追击（noSolRun<20）仍不对移动目标对齐，避免钉住目标/打断追击。
  if (
    ctl.huntPixelAlign &&
    (alignTargetStill || (coversStanceA && ctl.noSolRun >= 20)) &&
    goalType === GOAL_HUNT &&
    ctl.noSolRun >= 6
  ) {
    if (ctl.alignRun < ALIGN_MAX_TICKS) {
      const st = ctl.stanceCell
      const covered = coversStanceA
      const tracked =
        ctl.trackedId !== null ? ctl.world.allTanks.find((t) => t.id === ctl.trackedId) : undefined
      const aimCell = covered
        ? st
        : st === null && tracked && tracked.alive
          ? centerCell(tracked)
          : null
      if (aimCell) {
        const dx = aimCell.col * CELL - player.x
        const dy = aimCell.row * CELL - player.y
        const dir: Direction | null =
          Math.abs(dx) > 4
            ? dx > 0
              ? 'right'
              : 'left'
            : Math.abs(dy) > 4
              ? dy > 0
                ? 'down'
                : 'up'
              : null
        // 「按目标列/行对齐」这条必须先证明「对齐之后真能打通」——否则它会把正常绕路的车
        // 拽去顶墙（首版实测：hunt1 有 4 段从「114 拍完成」变成「480 拍超时」，damage 全是 0）。
        // 两条分支都要求「对齐后真能打通」：只按「已覆盖」就强制对齐会把正常追击的车钉住
        // （2026-12-12 实测：hunt1 有 4 段从 114 拍完成变成 480 拍超时）。
        const verify =
          !tracked || !dir || ctl.alignedShotExists(player, tracked, dir, !alignTargetStill)
        // 移动目标的放宽只给「对齐后能让某方向脱离自家基地/环墙弹道」这一种僵局
        // （g196 0:02：玩家贴底边 y=367.2 朝上，right 弹带压着 row 24 自家基地；上移 1-2px
        // 后弹带离开基地行才打得通。其它移动目标场景仍按旧口径追击，不钉住对齐）。
        let clearsOwnBaseLine = false
        if (dir && coversStanceA) {
          const ax =
            dir === 'left'
              ? Math.floor(player.x / CELL) * CELL
              : dir === 'right'
                ? (Math.floor(player.x / CELL) + 1) * CELL
                : player.x
          const ay =
            dir === 'up'
              ? Math.floor(player.y / CELL) * CELL
              : dir === 'down'
                ? (Math.floor(player.y / CELL) + 1) * CELL
                : player.y
          const ghost = { x: ax, y: ay, w: player.w, h: player.h, id: player.id } as Tank
          for (let k = 0; k < AIM_DIRS.length; k++) {
            const ad = AIM_DIRS[k]!
            if (baseInLine(ctl.world, player, ad) && !baseInLine(ctl.world, ghost, ad)) {
              clearsOwnBaseLine = true
              break
            }
          }
        }
        const sameLaneCell =
          !!st &&
          !!tracked &&
          (tracked.moving || Math.abs(tracked.vx) > 0.05 || Math.abs(tracked.vy) > 0.05) &&
          (tankCell(tracked).row === st.row || tankCell(tracked).col === st.col)
        // 中路守位（g14/s34-t87 t4839）：`midLaneGuardCell` 按整格选位，玩家从右侧
        // 横移进 col12 时 floor 判到位就停（x=207.3，2×2 足迹仍占 cols 12..14），
        // 向上炮口压到 col14 砖上打不出去 ⇒ 站定发呆。这里允许把车对齐到守位格左上角。
        const guardStance = ctl.stanceSelector.state.lastStrategy === 'mid-lane-guard'
        const allowAlign =
          alignTargetStill ||
          (coversStanceA &&
            ctl.noSolRun >= 20 &&
            sameLaneCell &&
            (clearsOwnBaseLine || guardStance || sameLaneCell))
        // ⚠ 这里必须用**像素级**判定：`stepStatus` 是整格（32px）探测，
        // x=28.8 向左一步会被判 hard（整格到 −3.2 越界），而引擎实际是 1px/拍移动，
        // 那一小段完全合法 —— 这正是 `hunt-g7-t4624` 里「对齐被自己的整格探测挡掉」的死因。
        if (dir && verify && allowAlign && !pixelStepBlocked(ctl.world, player, dir)) {
          ctl.setMove(dir)
          ctl.stats.alignSteps += 1
          ctl.alignRun += 1
          return true
        }
      }
    }
    ctl.alignRun = 0
  } else if (ctl.noSolRun === 0) {
    ctl.alignRun = 0
  }
  return false
}

function drivePathStep(
  ctl: GoalController,
  player: Tank,
  goal: Cell,
  cell: Cell,
  goalType: number,
  curToken: GoalTokenLike | undefined,
  posShootTactical: boolean,
): boolean {
  // 路径消费与重规划账本（进新格才 shift 一步；偏离即重规划）。
  if (!runPathLedger(ctl, cell, goal)) return true
  // 火力优势对枪预对齐步（tryDirectFire 写入 pendingLaneAlignDir 并返回 false）：路径 shift/replan
  // 簿记已在上面正常完成，这里提交对齐方向并截停后续威胁/凿砖微调；外部生存仲裁照常覆盖本拍 baseMove。
  if (ctl.pendingLaneAlignDir !== null) {
    const ad = ctl.pendingLaneAlignDir
    ctl.pendingLaneAlignDir = null
    // 侧翼等待（t514）：已到等待格后不为了提前对枪向上/向敌车方向预对齐，原地等它进入侧射行。
    if (
      ctl.stanceSelector.state.lastStrategy === 'advance-side-wait' &&
      goal.col >= cell.col &&
      goal.col <= cell.col + 1 &&
      goal.row >= cell.row &&
      goal.row <= cell.row + 1
    ) {
      ctl.setMove(null)
      return true
    }
    ctl.forceMove(ad)
    ctl.laneDuelAlignStep = true
    ctl.firing = false
    ctl.fireAimDir = null
    return true
  }
  if (ctl.path.length === 0) {
    if (posShootTactical) {
      const ad = exactPosShootAlignDir(ctl, player, goal)
      if (ad) {
        ctl.setMove(ad)
        return true
      }
    } else if (curToken?.exactCell === true) {
      const ad = exactStanceAlignDir(ctl, player, goal, true)
      if (ad) {
        ctl.setMove(ad)
        return true
      }
    }
    const tr =
      ctl.trackedId === null ? undefined : ctl.world.allTanks.find((t) => t.id === ctl.trackedId)
    if (
      (goalType === GOAL_HUNT || goalType === GOAL_SHOOT) &&
      ctl.noSolRun >= 6 &&
      ctl.unlockEnabled
    ) {
      const calm = basePressure(ctl.world, ctl.world.allTanks, 40) < 1
      const step = calm ? ctl.unlockStep(player, tr) : null
      if (step) {
        ctl.setMove(step)
        return true
      }
    }
    return true
  }
  return false
}

function driveIceLaneCommit(
  ctl: GoalController,
  world: World,
  player: Tank,
  goal: Cell,
  goalType: number,
  curToken: GoalTokenLike | undefined,
  landingDuelMove: boolean,
): boolean {
  // 冰面横向走廊换轴提交（hard-s28-t106 问题1）：冰面轴锁下横向起步需连续 ~21 拍按住横向才能让
  // vx 压过 vy，而保持闸 13 拍与 row20/row22 的 A* 首步 down/up 每十余拍把方向切回纵向，反复给 vy
  // 重新加速 ⇒ x 钉死原地几百拍。只在 A* 路径首步本身为横向且受阻时启动一次换轴锁存（不抢垂直选位或
  // 健康横移），锁存期内按引擎同构物理把 y 预对齐进净空横向带并连续提交横向；到目标列、离冰、目标/槽位
  // 变更、超时、无可行净空跑道或拟提交方向会滑入火线/命中轨迹立即释放交回原 A*/安全避火线逻辑
  // （g174 ②/⑤ 冰面避火线契约不绕过；返回 baseMove 后外部生存仲裁也照常运行）。
  if (!world.isTankOnIce(player) && ctl.iceLaneCommitDir !== null) {
    ctl.iceLaneCommitDir = null
  }
  if (
    world.isTankOnIce(player) &&
    !ctl.carveCell &&
    goalType !== GOAL_CARVE &&
    goalType !== GOAL_SHOOT &&
    curToken?.exactCell !== true &&
    ctl.turnFireDir === null &&
    !landingDuelMove
  ) {
    const goalX = goal.col * CELL
    let wantH: Direction | null = null
    // 自身契约（见上方 doc「只在 A* 路径首步本身为横向……不抢垂直选位」）：锁存期内若 A* 路径首步
    // 已变回纵向（横向对齐完成或绕路改纵向），立即释放横向锁存交回原 A*，不再继续横推锁满 80 拍
    // （s28 seed43895720：锁存 right 在 path 首步已变 down 后仍每拍 forceMove('right') 21 拍横推）。
    const p0ForLock = ctl.path[0]
    if (
      ctl.iceLaneCommitDir !== null &&
      ctl.iceLaneCommitGoalSeq === ctl.goalSeq &&
      ctl.iceLaneCommitGoalIdx === ctl.goalIdx &&
      world.frame <= ctl.iceLaneCommitUntil &&
      p0ForLock !== 'up' &&
      p0ForLock !== 'down'
    ) {
      wantH = ctl.iceLaneCommitDir
    } else {
      ctl.iceLaneCommitDir = null
      const p0 = ctl.path[0]
      if (p0 === 'left' || p0 === 'right') {
        const dGoal = p0 === 'left' ? player.x - goalX : goalX - player.x
        // 只在横向推进确实受阻时介入：轴锁残余 vy 压着 vx、保持闸扣垂直 heldDir、或 snapPerp 步判非 free。
        const hd = ctl.survivalState.heldDir
        const heldPerp =
          hd !== null &&
          (hd === 'up' || hd === 'down') &&
          ctl.survivalState.heldTicks < TURN_HOLD_TICKS
        const contested =
          Math.abs(player.vy) > Math.abs(player.vx) ||
          heldPerp ||
          stepStatus(world, player, p0) !== 'free'
        if (dGoal >= 6 && contested) wantH = p0
      }
    }
    if (wantH !== null) {
      const dAlong = wantH === 'left' ? player.x - goalX : goalX - player.x
      const rawIceDir = dAlong > 8 ? iceCorridorStep(world, player, wantH, goal) : null
      const iceLaneGuardNow = world.freezeTimer <= 0
      const iceDir =
        rawIceDir !== null &&
        !(iceLaneGuardNow && stepEntersEnemyFireLane(world, player, rawIceDir)) &&
        !stepWouldBeHit(world, player, rawIceDir)
          ? rawIceDir
          : null
      if (iceDir !== null) {
        if (ctl.iceLaneCommitDir === null) {
          ctl.iceLaneCommitDir = wantH
          ctl.iceLaneCommitUntil = world.frame + 80
          ctl.iceLaneCommitGoalSeq = ctl.goalSeq
          ctl.iceLaneCommitGoalIdx = ctl.goalIdx
        }
        ctl.forceMove(iceDir)
        // 顺路开火口径与下方路径段一致：只在提交方向与当前朝向一致时顺手开火，不朝错向放空枪。
        if (
          iceDir === player.dir &&
          goalType !== GOAL_ATTACK &&
          (goalType !== GOAL_HUNT || ctl.opfireHunt) &&
          !baseInLine(world, player, iceDir) &&
          ctl.opportunisticFire(player)
        ) {
          ctl.firing = true
          ctl.fireAimDir = iceDir
        }
        return true
      }
      ctl.iceLaneCommitDir = null
    }
  }
  return false
}

function driveSnapAlign(
  ctl: GoalController,
  player: Tank,
  cell: Cell,
  goalType: number,
  dir: Direction,
): boolean {
  // 冰冻期转向 snap 对齐（用户口径 2026-12-17 g20 0:05）：A* 的格坐标是 floor(x/CELL)，
  // 但引擎在转向拍把垂直轴 snap 到 16 倍数。刚进新格不足半格就拐弯会被 snap 回上一列/行
  // （g20 k=312：左行 0.6px 就转南 → snap 回砖列、朝砖开火浪费冷却）。先沿旧轴多走半格对齐。
  const southSnapAlign = ctl.stanceSelector.state.lastStrategy === 'south-rush-block'
  if (
    (ctl.world.freezeTimer > 0 || southSnapAlign) &&
    (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)
  ) {
    if (dir === 'up' || dir === 'down') {
      const snapCol = Math.floor((Math.round(player.x / CELL) * CELL) / CELL)
      if (snapCol !== cell.col) {
        const ad: Direction = snapCol > cell.col ? 'left' : 'right'
        // 只在 snap 会把车拽回「刚离开的那格」（逆着当前行进方向）时继续多走半格对齐。
        if (
          ad === player.dir &&
          !pixelStepBlocked(ctl.world, player, ad, Math.max(0.5, player.speed))
        ) {
          ctl.setMove(ad)
          return true
        }
      }
    } else {
      const snapRow = Math.floor((Math.round(player.y / CELL) * CELL) / CELL)
      if (snapRow !== cell.row) {
        const ad: Direction = snapRow > cell.row ? 'up' : 'down'
        if (
          ad === player.dir &&
          !pixelStepBlocked(ctl.world, player, ad, Math.max(0.5, player.speed))
        ) {
          ctl.setMove(ad)
          return true
        }
      }
    }
  }
  return false
}

function driveBlockedByTank(
  ctl: GoalController,
  world: World,
  player: Tank,
  goalType: number,
  dir: Direction,
  cell: Cell,
): boolean {
  // ⓪ 下一步被敌车占住：先开火清路，**继续**走原来的摆位/滑墙逻辑（不要站定等死）。
  //    CARVE 实测旧行为白等 30+ 拍；站定又会让 PICKUP 丢掉绕行机会。
  //
  //    例外：挡路的是**生成动画中的敌人**（`spawnTimer > 0`）—— 子弹穿过去（无敌）、身体照样
  //    阻挡移动 ⇒ 开火和顶进都是白费。此时原地等它落地（最长 ~60 拍），落地后按活敌处理
  //    （开火 + 继续顶/滑）。旧版把它当「没有阻挡」（`tankBlocksStep` 跳过 spawnTimer>0），
  //    于是顶着空转整段预算（g67-k05：304/304 拍卡死，113 拍是生成中）。
  // 底行封路下潜段（bottom-row-lane）：挡路探针用本拍真实位移（speed 与冰面残余 vy 较大者），
  // 不用整格 CELL——否则玩家车底离底行敌车还有 ~15px（物理可自由下走 ~14 拍）时就被判「挡路」，
  // 提前触发 setMove(null)/横移对齐/sidestep，反复打断冰面换轴所需的连续 ~21 拍 down 输入，
  // 把车钉死在 y=336（y+16+32=384）极限环上看底行敌车拆家（s28-t19 实测）。仅本分支显式传 px，
  // 不改 tankBlockingStep 缺省 CELL 语义（其它调用点逐字节不变）。
  const bottomLaneDescent =
    dir === 'down' &&
    ctl.stanceSelector.state.lastStrategy === 'bottom-row-lane' &&
    cell.row < GRID - 2
  const blocker = bottomLaneDescent
    ? tankBlockingStep(world, player, dir, Math.max(player.speed, Math.abs(player.vy)))
    : tankBlockingStep(world, player, dir)
  if (blocker) {
    if (blocker.spawnTimer > 0) {
      ctl.setMove(null)
      return true
    }
    // 所有 Rule AI 坦克沿底行横车下方直落底行：车身挡路时原地等它开过去，不侧移。
    // s34-base-l3-t84 t4893：guard 在 y=351.5 两格上方被底行 armor 挡住，旧逻辑无射击解就
    // sidestep 追着移动 stance 换列，永远进不了底行。等待期间 tryDirectFire 仍会在炮口对准
    // 经过车体时向下开火（对枪）；车过去后直下进入底行同一弹丸行（挡枪/对枪）。
    if (
      dir === 'down' &&
      ctl.stanceSelector.state.lastStrategy === 'bottom-row-lane' &&
      ctl.trackedEnemyId === blocker.id &&
      ctl.stanceCell !== null &&
      ctl.stanceCell.row >= GRID - 2 &&
      cell.row < ctl.stanceCell.row &&
      tankCell(blocker).row >= GRID - 2
    ) {
      // 先在当前高度横向对齐守卫的目标列（等车时完成对列），再原地等它开过去。
      const targetX = ctl.stanceCell.col * CELL
      if (Math.abs(player.x - targetX) > 0.5) {
        const hdir: Direction = player.x < targetX ? 'right' : 'left'
        if (
          stepStatus(world, player, hdir) === 'free' &&
          !tankBlockingStep(world, player, hdir) &&
          !allyBlockingStep(world, player, hdir) &&
          turnWillCommit(world, player, hdir)
        ) {
          ctl.setMove(hdir)
          ctl.replanTimer = 0
          return true
        }
        // 无法横向对齐时不硬等（会停在敌车上方看它打基地）→ 交回旧逻辑绕行/侧击。
      } else {
        ctl.setMove(null)
        return true
      }
    }
    // 空间目标与攻击目标都**顶住打**：实测「绕行」在 550 个 pickup 场景里掉 1.5pp
    // （99.1%→97.6%，振荡 0→6）—— 绕行改变格位、触发重规划，得不偿失。
    // g67 类「350HP 装甲车打不完预算」是代价问题，不是走位问题。
    //
    // A/B（`blockAim`，缺省关）：挡路的是**已落地敌车且存在射击解**时不开火——
    // 盲射当前朝向会空放（hunt1-g111：正确解在上方，执行器朝右连射 5 枪零命中、
    // 240 拍原地卡死）。原地待命，交给 `tryDirectFire` 按冷却/站位正确开火。
    if (ctl.blockAim && hasShotSolution(ctl.world, player, blocker)) {
      ctl.setMove(null)
      return true
    }
    // 死锁分支（2026-12-11）：挡路车**四向都没有射击解**（典型：中间隔着钢墙，子弹打不到它）
    // ⇒ 朝它开火只是把子弹打进墙里。实测 g68-t3852：900 拍 19 发全打钢墙、命中 0、原地不动，
    // 而人类同段 6 发 6 中 268 拍收工。这里改成侧移绕开（只选「能立刻走、且不拉远目标」的一步）。
    if (ctl.unblockStep && !hasShotSolution(ctl.world, player, blocker)) {
      // 被敌车顶死/卡角（点模型差 1–2px 判无解）⇒ 用引擎 AABB 弹丸框补一枪，打掉挡路车。
      if (goalType === GOAL_HUNT && blocker.id === ctl.trackedId && ctl.motionStall >= 120) {
        // 仅「真的已经 AABB 相交且连续多拍有移动请求却像素未动」才补枪，
        // 普通被挡（差一格）保持原逻辑。
        const ov =
          player.x < blocker.x + blocker.w - 0.5 &&
          player.x + player.w > blocker.x + 0.5 &&
          player.y < blocker.y + blocker.h - 0.5 &&
          player.y + player.h > blocker.y + 0.5
        if (ov) {
          for (let ai = 0; ai < AIM_DIRS.length; ai++) {
            const d = AIM_DIRS[ai]!
            if (baseInLine(ctl.world, player, d)) continue
            if (
              predictHitTick(ctl.world, player, player.bulletSpeed, blocker, d, true) >= 0 &&
              !ctl.dodgedShotHitsBase(player, d, blocker)
            ) {
              ctl.forceMove(d)
              ctl.firing = true
              ctl.fireAimDir = d
              return true
            }
          }
        }
      }
      const side = ctl.sidestepAround(player, dir)
      if (side) {
        ctl.setMove(side)
        ctl.replanTimer = 0
        return true
      }
      // 顶死脱困（用户口径 2026-12-21 g183 0:36）：侧移也不可用 + 持续零进展 ⇒
      // 朝反方向后撤脱困；反方向同样走不了且侧向紧邻砖 ⇒ 开火开墙腾出侧移空间。
      if (ctl.motionStall >= TANK_PIN_STALL_TICKS && ctl.tankPinRun <= 0) {
        const back = OPPOSITE[dir]
        const backOk =
          stepStatus(world, player, back) === 'free' &&
          !tankBlockingStep(world, player, back) &&
          !allyBlockingStep(world, player, back) &&
          turnWillCommit(world, player, back)
        if (backOk) {
          ctl.tankPinDir = back
          ctl.tankPinRun = TANK_PIN_ESCAPE_TICKS
          ctl.forceMove(back)
          return true
        }
        const perp: [Direction, Direction] =
          dir === 'up' || dir === 'down' ? ['left', 'right'] : ['up', 'down']
        for (let pi = 0; pi < perp.length; pi++) {
          const pd = perp[pi]!
          if (
            frontIsBrick(world, player, pd) &&
            !baseInLine(world, player, pd) &&
            !ctl.dodgedShotHitsBase(player, pd) &&
            turnWillCommit(world, player, pd) &&
            fireReady(world, player)
          ) {
            ctl.forceMove(pd)
            ctl.firing = true
            ctl.fireAimDir = pd
            ctl.motionStall = 0
            return true
          }
        }
      }
    }
    // 挡路开火方向 = 路径步方向 `dir`（本拍要转向/前进的方向，挡路车就在那一侧）：
    // g3 0:41 玩家朝左（紧邻基地），路径首步 up 被挡车触发这一枪，但 `dir` 是 up、
    // 旧朝向是 left ⇒ 必须按 dir 判基地弹道并按 dir 开火，不能沿旧朝向 left 打出打自家基地。
    const fireDir = dir
    if (!baseInLine(world, player, fireDir) && !ctl.dodgedShotHitsBase(player, fireDir)) {
      ctl.firing = true
      ctl.fireAimDir = fireDir
    }
  }
  return false
}

function driveStepExecute(
  ctl: GoalController,
  world: World,
  player: Tank,
  goal: Cell,
  cell: Cell,
  goalType: number,
  dir: Direction,
  posShootTransit: boolean,
): void {
  // ① 摆位 / 贴墙：先问「这一步的新足迹全空吗」，而不是「格中心可通行吗」。
  //    2×2 坦克摆不下时会一直顶着墙（A* 认为可达），必须显式处理。
  const step = stepStatus(world, player, dir)
  if (step === 'hard') {
    // 优先沿路径方向微移：整格探测的 16px 会提前看到 3 列/行外的障碍，但下一个像素是空的
    // （g46-k05：x=111 向左整格碰 col5，向左 2px 仍 free；旧逻辑按「目标在右」反向右移 ⇒
    // 在 x=111..124 之间永久振荡）。脏路走到墙/对齐后自然停，下一拍重规划。
    //
    // 2026-12-10（pickup 配对差距）：探针距离必须等于**本拍真实位移** `player.speed`。
    // 旧值固定 2px 在「差 0.3px 就换格」的 2 格走廊里会探过界（223.67 → 225.67 压到第 3 列），
    // 误判为堵 ⇒ 原地冻结；实测 550 个 pickup 场景完成率 97.5%→98.4%（k10 +5 局），
    // shoot 逐位不变（`DECISIONS §2026-12-10-pixel-probe-equals-step`）。
    if (!pixelStepBlocked(world, player, dir, Math.max(0.5, player.speed))) {
      ctl.setMove(dir)
      ctl.replanTimer = 0
      return
    }
    if (slideAlongWall(ctl, player, cell, dir, goal)) return
    ctl.stuck += 20 // 四周都摆不下 ⇒ 加速升级到「判不可达、弹槽」
    ctl.replanTimer = 0
    return
  }

  // ② 砖块连通：要清的是**整条 2 格宽的前缘**，而子弹只走中线那一列 ⇒
  //    「先打中线，再横移一格打另一列，然后进格」（2026-12-08 实测：不清另一列会永远顶着）。
  if (step === 'brick') {
    // `bandFire`：空间目标 + HUNT 的**路径砖步**用 6px 子弹带清前缘；
    // 只有 `step === 'brick'` 才会走到这里（不是正常交火中乱凿），HUNT 学人类用拆墙开道。
    // hard-s08 问题2 t798 根因：`stepStatus` 用 snapPerp（换轴时垂直坐标先 snap 到 16 倍数），
    // 但旧代码把未 snap 的 `cell` 传给 carvePlan——y=175.8→row10 漏看 row11 前缘砖 (6,12)，
    // 于是顶着墙不开火。这里按 dir 传入与 stepStatus 同一 snap 口径的格。
    const verticalStep = dir === 'up' || dir === 'down'
    const carveCell = verticalStep
      ? { col: Math.round(player.x / CELL), row: cell.row }
      : { col: cell.col, row: Math.round(player.y / CELL) }
    // 转向冷却/保持闸不让本拍转向时，carvePlan 的 `firing=true` 会沿旧朝向打出打空
    // （g19 k=1831：路径步 down 被砖挡、朝左冷却中 ⇒ 不能对着左墙开枪）。
    if (
      turnWillCommit(world, player, dir) &&
      carvePlan(
        ctl,
        player,
        carveCell,
        dir,
        ctl.spatialGoal(goalType) || goalType === GOAL_HUNT || posShootTransit,
      )
    )
      return
  }

  ctl.setMove(dir)
  // path 的 dir 与 setMove 实际提交方向不一致（转向冷却/方向保持闸退回旧朝向）时，
  // 不能按 dir 的 frontIsBrick 开火：子弹会沿旧朝向飞出（g19 k=1831 左向打钢墙）。
  // 旧朝向自己前缘也有砖（且不在基地弹道）时才允许顺手凿砖。
  // 中路无钢图（S34 等）关闭这段尾部顺手凿砖：走到这里多半 step 已 free 或沿未提交的旧朝向打非路径砖，
  // 白耗约 50 拍冷却（S34 W1 实测 11 发全撞墙、0 中敌）；凿砖交给上面 step==='brick' 的 carvePlan，
  // 冷却留给 tryDirectFire 与对消。非中路无钢图保持原行为逐字节不变。
  const committed = ctl.moveDir
  if (
    !midLaneNoSteel(world) &&
    frontIsBrick(world, player, dir) &&
    !baseInLine(world, player, dir) &&
    (committed === dir ||
      (committed !== null &&
        !baseInLine(world, player, committed) &&
        // 契约是「旧朝向自己前缘也有砖」：shootClassAt 只要射线上任意远处（如 9 格外）
        // 有砖就返回 carve，导致 committed 与路径首步反向、正前无砖时朝空地盲凿空枪。
        (ctl.shotAlongHasEnemy(player, committed) || frontIsBrick(world, player, committed))))
  ) {
    ctl.firing = true
    ctl.fireAimDir = committed
    ctl.stats.carves += 1
  }
}

interface DriveMoveResult {
  dir: Direction
  handled: boolean
}

function driveTurnFireAndCarve(
  ctl: GoalController,
  world: World,
  player: Tank,
  cell: Cell,
): boolean {
  // 转向开火（用户 2026-12-10「pickup 路上顺手开火」②）：空间目标行进途中，
  // 侧面/背面火线出现大概率命中的敌人 ⇒ 转头开枪；保持到转向冷却结束再转回原方向。
  // 只对 PICKUP/NAVIGATE/DEFEND 生效（SHOOT/HUNT/CARVE 各有自己的开火与走位逻辑）。
  if (ctl.turnFireDir) {
    if (!ctl.spatialGoal(ctl.goals[ctl.goalIdx]?.type ?? GOAL_NONE) || ctl.carveCell) {
      // 目标换了/进拆墙：立即作废，且不进冷却（不是「打了一发」）。
      ctl.turnFireDir = null
      ctl.turnFireTicks = 0
      ctl.turnFireFired = false
    } else {
      ctl.holdTurnFire(player)
      return true
    }
  }

  // CARVE 语义：目标格是砖 ⇒ A* 只能导到它旁边；到位后对着砖开火，砖破了自然进得去。
  if (ctl.carveCell) {
    const c = ctl.carveCell
    const dr = c.row - cell.row
    const dc = c.col - cell.col
    // 拆墙**不看距离**（用户 2026-12-10）：砖只要在 2×2 车身正前方的火线带里就开火，
    // 子弹会一直飞到第一个障碍。旧版「2 格内才开火」把远处同线的砖留到走到跟前才打，
    // 多面墙的预算全花在接近上。
    const inColBand = c.col >= cell.col && c.col <= cell.col + 1
    const inRowBand = c.row >= cell.row && c.row <= cell.row + 1
    const alignedDir: Direction | null = inColBand
      ? dr < 0
        ? 'up'
        : dr > 1
          ? 'down'
          : null
      : inRowBand
        ? dc < 0
          ? 'left'
          : dc > 1
            ? 'right'
            : null
        : null
    if (alignedDir) {
      ctl.setDraftMoveDir(alignedDir)
      ctl.moveSrc = 'align'
      if (isCarveableCell(world, player, c.col, c.row) && !baseInLine(world, player, alignedDir)) {
        ctl.firing = true
        ctl.fireAimDir = alignedDir
        ctl.stats.carves += 1
      }
      return true
    }
  }
  return false
}

function driveSafeEntryAndLaneGuard(
  ctl: GoalController,
  world: World,
  player: Tank,
  goal: Cell,
  goalType: number,
  dir: Direction,
  landingDuelMove: boolean,
  southDash: boolean,
  southChase: boolean,
  southBackstab: boolean,
): DriveMoveResult {
  // 安全切入（2026-12-18 g35 录像）：非 DEFEND 阶段（含终局侧翼）按地图上炮弹方向/速度
  // 检查这一步的轨迹；会被击中就不进火线，改走安全方向，无安全方向则短暂停住。
  let tracked: Tank | undefined
  if (ctl.trackedId !== null) {
    const ts = world.allTanks
    for (let i = 0; i < ts.length; i++) {
      if (ts[i]!.id === ctl.trackedId) {
        tracked = ts[i]
        break
      }
    }
  }
  const onIce = world.isTankOnIce(player)
  const safetyMove =
    ctl.safeEntry &&
    !landingDuelMove &&
    goalType === GOAL_HUNT &&
    !ctl.carveCell &&
    !ctl.turnFireDir &&
    !ctl.shielded(player) &&
    world.freezeTimer <= 0 &&
    (ctl.endgameFlankActive(player, tracked) ||
      (!ctl.inDefendPeriod() &&
        tracked !== undefined &&
        ctl.stanceFace <= 1 &&
        !soloDuelAdvantage(world, player, tracked)) ||
      // 非清场期（含 DEFEND / 多敌）的冰面移动同样考虑滑动惯性，按真实轨迹避弹/避火线；
      // 非 DEFEND 单非 power 敌车沿用规则 4 的火力优势豁免（soloDuelAdvantage），不因冰面
      // 跨拍绕行放弃对枪。
      // 非清场 DEFEND（含多敌/强敌）冰面移动同样按真实轨迹避弹/避火线；非 DEFEND
      // 侧/背站位保持既有战术路径（前方切入已由上一项覆盖），不因冰面推测火线打断追击。
      (onIce &&
        tracked !== undefined &&
        ctl.inDefendPeriod() &&
        !soloDuelAdvantage(world, player, tracked)))
  // 冰面（清场与非清场一视同仁）：敌车装填冷却中也别让滑行轨迹滑进它当前的前进火线
  // （普通地面一步即可停/转，只有冰面惯性会让下一拍意外进入弹带）。
  const iceLaneGuard = onIce && world.freezeTimer <= 0
  const laneUnsafe = (d: Direction): boolean =>
    iceLaneGuard && stepEntersEnemyFireLane(world, player, d)
  if (safetyMove) {
    if (stepWouldBeHit(world, player, dir) || laneUnsafe(dir)) {
      ctl.safeEntryHoldRun += 1
      const alt = ctl.pickSafeEntryDir(player, dir, goal, laneUnsafe)
      if (alt !== null) {
        dir = alt
        // 仅冰面避险改向需要绕开反步护栏（旧轴惯性刹车/侧移）；非冰保持原反步护栏。
        ctl.safeEntryStep = onIce ? alt : null
        ctl.replanTimer = 0
        ctl.safeEntryHoldRun = 0
      } else if (ctl.safeEntryHoldRun <= 24) {
        ctl.setMove(null)
        if (ctl.opportunisticFire(player)) {
          ctl.firing = true
          ctl.fireAimDir = player.dir
        }
        return { dir, handled: true }
      } else {
        ctl.safeEntryHoldRun = 0
      }
    } else {
      ctl.safeEntryHoldRun = 0
    }
  }

  // SHOOT / 自由 HUNT 移动期间不进入敌车当前炮口火线（用户口径 2026-12-27，hard-s20 t2114；
  // 2026-12-28 hard-s03 t2170/t2230 收紧）：玩家据守的安全格未被覆盖、但路径下一步会进入
  // 某辆敌车的前向弹带时，改走不进火线的方向（再绕到侧击位等敌人经过），无安全方向则
  // 短暂原地等待（上限 24 拍）。
  // 旧实现对 tracking 目标本身为 southStrikeThreat 的自由 HUNT 整段豁免 ⇒ 追 ST 时
  // 横向切入邻列南下敌车弹带交换伤害。现在只有专门回防/拦截策略豁免，自由 HUNT
  // （含 tracking=ST）一律守门。
  const laneStrat = ctl.stanceSelector.state.lastStrategy
  const southDefenseLaneExempt =
    laneStrat === 'south-rush-block' ||
    laneStrat === 'south-approach-block' ||
    laneStrat === 'south-column-chase' ||
    laneStrat === 'south-backstab' ||
    laneStrat === 'south-intercept' ||
    laneStrat === 'bottom-row-priority' ||
    laneStrat === 'bottom-row-lane'
  const laneEntryGuard =
    ctl.safeEntry &&
    !landingDuelMove &&
    !southDash &&
    !southChase &&
    !southBackstab &&
    !southDefenseLaneExempt &&
    !ctl.carveCell &&
    !ctl.turnFireDir &&
    !ctl.shielded(player) &&
    world.freezeTimer <= 0 &&
    (goalType === GOAL_SHOOT ||
      (goalType === GOAL_HUNT &&
        !(
          tracked !== undefined &&
          southStrikeThreat(world, tracked) &&
          (ctl.inDefendPeriod() || ctl.defendingBottomRowTravel(player, tracked))
        )))
  const stTrackedFree =
    goalType === GOAL_HUNT &&
    tracked !== undefined &&
    southStrikeThreat(world, tracked) &&
    !(ctl.inDefendPeriod() || ctl.defendingBottomRowTravel(player, tracked))
  // 自由 HUNT tracking southStrikeThreat 的修正口径（用户口径 2026-12-28，同日修正为比开火频率）：
  // 目标开火频率不高于玩家（基础射击间隔 `fireCooldown` 不短于玩家）且能安全切入（本步不被在飞弹/
  // 下一发命中）时，允许沿对齐弹道方向进入目标火线；错开半格/不安全的切入仍拦截，其它敌车火线
  // 照常拦截。相同基础间隔视为不慢于玩家（对齐对枪时玩家先手可取消敌弹）。
  const stDuelTarget =
    stTrackedFree &&
    tracked !== undefined &&
    tracked.alive &&
    tracked.fireCooldown >= player.fireCooldown &&
    Math.abs(goal.col - Math.floor(tracked.x / CELL)) <= 1
      ? tracked
      : null
  if (laneEntryGuard) {
    const curVertical = player.dir === 'up' || player.dir === 'down'
    const laneEntryUnsafe = (d: Direction): boolean => {
      const allow =
        stDuelTarget !== null && !stepWouldBeHit(world, player, d, 40) ? stDuelTarget : null
      const dVertical = d === 'up' || d === 'down'
      // 只在换轴转向拍按引擎 snap 判火线（同轴直行时垂直轴早已 snap）。
      return stepEntersEnemyFireLane(
        world,
        player,
        d,
        28,
        allow,
        stTrackedFree && curVertical !== dVertical,
      )
    }
    if (laneEntryUnsafe(dir)) {
      ctl.laneEntryHoldRun += 1
      const alt = ctl.pickSafeEntryDir(player, dir, goal, laneEntryUnsafe)
      if (alt !== null) {
        dir = alt
        ctl.laneEntryHoldRun = 0
        ctl.replanTimer = 0
      } else if (ctl.laneEntryHoldRun <= 24) {
        ctl.setMove(null)
        if (ctl.opportunisticFire(player)) {
          ctl.firing = true
          ctl.fireAimDir = player.dir
        }
        return { dir, handled: true }
      } else {
        ctl.laneEntryHoldRun = 0
      }
    } else {
      ctl.laneEntryHoldRun = 0
    }
  }
  return { dir, handled: false }
}

function driveHoldGates(
  ctl: GoalController,
  player: Tank,
  goalType: number,
  dirIn: Direction,
): DriveMoveResult {
  let dir = dirIn
  // 选位开火（fireStep）：当前朝向打不到、邻格能打到 ⇒ 先走那一格（1 步微调，不停车）。
  if (
    ctl.fireStep &&
    ctl.spatialGoal(goalType) &&
    !ctl.carveCell &&
    !ctl.turnFireDir &&
    ctl.itemSlackTicks() > SLACK_COMBAT_TICKS
  ) {
    const alt = ctl.fireStepDir(player, dir)
    if (alt !== null) dir = alt
  }

  // 交火站定（holdFire）：人类看到正前方敌人会停下来把这一段打完（550 片段实测
  // `aim_stand` 段平均 32.2 拍、段后 60 拍命中密度是移动拍的 4.5×），我们此前只在
  // **被挡**时被动开火。
  //
  // 第一版要求「触发时就绪」，结果 550 场景零触发 —— hard 玩家冷却 810ms ≈ 49 拍，
  // 而执行器整段平均只有 90 拍，`fireReady` 在前 49 拍恒 false（`tmp/probe-holdfire.ts`：
  // lane 7.7% 拍、ready 0/653）。人类 `aim_stand` 平均 32 拍 < 冷却 49 拍，
  // 说明**一段站定就是等这一枪**。所以触发用「再等 ≤HOLD_FIRE_MAX_TICKS 拍就能打」
  // （`cdLeft`），不看当前是否已就绪；打出这一枪即收，不长站。
  if (ctl.holdFire && ctl.spatialGoal(goalType) && !ctl.carveCell && !ctl.turnFireDir) {
    const lane = ctl.forwardEnemyLane(player)
    const cdLeft = ctl.fireCooldownLeftTicks(player)
    const hfOpen = ctl.holdFireOpen
    const unsafe = ctl.holdFireSafe && ctl.holdFireUnsafe(player)
    const lowSlack = ctl.holdFireSlackExit && ctl.itemSlackTicks() <= SLACK_COMBAT_TICKS
    // 只剩两个条件：不朝基地（见 `forwardEnemyLane`）与「还在冷却」。
    // `cdLeft === 0` 不进站定：那一枪交给 `opportunisticFire` 边走边打（停住反而白丢一拍）。
    // `HOLD_FIRE_MAX_TICKS` 仅作安全阀（最多停这么久），不再参与触发门槛。
    const waitOk = cdLeft <= HOLD_FIRE_MAX_TICKS
    const roomOk = hfOpen ? true : ctl.holdFireRun < HOLD_FIRE_MAX_TICKS
    const wouldHold =
      lane !== null &&
      cdLeft > 0 &&
      !unsafe &&
      !lowSlack &&
      (ctl.holdFireRun > 0
        ? waitOk && roomOk
        : cdLeft <= HOLD_FIRE_MAX_TICKS &&
          (hfOpen ||
            (ctl.path.length >= HOLD_FIRE_MIN_PATH_CELLS &&
              ctl.itemSlackTicks() > SLACK_COMBAT_TICKS)))
    // 掩体停顿（R13）：要站定时，若自己正站在敌人视线里，先走一步到掩体再站
    // （找不到掩体就照旧站定）。只改本拍的一步，下一拍照常重新判断。
    const cover = wouldHold && ctl.coverStop ? ctl.coverStepDir(player) : null
    if (cover !== null) {
      ctl.holdFireRun = 0
      dir = cover
    } else if (wouldHold) {
      ctl.holdFireRun = ctl.holdFireRun > 0 ? ctl.holdFireRun + 1 : 1
      ctl.setMove(null)
      return { dir, handled: true }
    } else {
      ctl.holdFireRun = 0
    }
  } else {
    ctl.holdFireRun = 0
  }

  // 进火线前等安全窗口（laneWait）：下一步要跨进近处敌方枪口射线、而那辆车**马上要开枪**
  // （cd ≤ LANE_WAIT_CD_MAX）⇒ 先在原地等它把这一枪打出去，再跨（人类在路口等一拍）。
  // 等不到窗口就照原路跨（`LANE_WAIT_MAX_TICKS` 安全阀），不把预算耗在路口。
  if (
    ctl.laneWait &&
    ctl.spatialGoal(goalType) &&
    !ctl.carveCell &&
    !ctl.turnFireDir &&
    ctl.laneGate(player, dir)
  ) {
    ctl.laneWaitRun += 1
    ctl.stats.laneWaits += 1
    ctl.setMove(null)
    if (ctl.opportunisticFire(player)) {
      ctl.firing = true
      ctl.fireAimDir = player.dir
    }
    return { dir, handled: true }
  }
  ctl.laneWaitRun = 0

  // 站定射击（A/B 臂）：就绪且朝向射线可打 ⇒ 停一拍开火，把「移动中一闪而过的对齐」
  // 变成稳定窗口（人类约 30% 拍在站立射击）。连续停有上限，避免被当成新的「等火线」。
  if (
    ctl.stopFire &&
    ctl.spatialGoal(goalType) &&
    !ctl.carveCell &&
    ctl.stopRun < STOP_FIRE_MAX_RUN
  ) {
    if (fireReady(ctl.world, player) && ctl.opportunisticFire(player)) {
      ctl.setMove(null)
      ctl.firing = true
      ctl.fireAimDir = player.dir
      ctl.stopRun += 1
      return { dir, handled: true }
    }
  }
  ctl.stopRun = 0

  // 动态威胁门（threat.ts）：这一步**目的地**若与敌弹时间对齐就停一拍 —— 人类在
  // 火线上是「等一下再走」，不是走出去再闪。连续停有上限，超了就强制走。
  if (ctl.threatHold && ctl.stepHoldRun < THREAT_STEP_MAX_HOLDS) {
    const cur = tankCell(player)
    const v = DIR_VECTORS[dir]
    const dc = cur.col + v.dx
    const dr = cur.row + v.dy
    if (
      dc >= 0 &&
      dc < N &&
      dr >= 0 &&
      dr < N &&
      (threatAt(ctl.world, { col: dc, row: dr }, cur, undefined, player) >= THREAT_BULLET_PENALTY ||
        inEnemyLane(ctl.world, { col: dc, row: dr }, THREAT_STEP_LANE_CELLS))
    ) {
      ctl.stats.stepHolds += 1
      ctl.stepHoldRun += 1
      ctl.setMove(null)
      return { dir, handled: true }
    }
  }
  ctl.stepHoldRun = 0

  // 转向开火触发（侧/背面）：只在空间目标跟随路径时评估；进入状态后本拍立即保持朝向。
  if (ctl.turnFire && ctl.spatialGoal(goalType) && !ctl.carveCell) {
    if (ctl.beginTurnFire(player, dir)) {
      ctl.holdTurnFire(player)
      return { dir, handled: true }
    }
  }
  return { dir, handled: false }
}

interface DriveIntent {
  cell: Cell
  goalType: number
  curToken: GoalTokenLike | undefined
  posShoot: boolean
  posShootTactical: boolean
  posShootTransit: boolean
  southDash: boolean
  southChase: boolean
  southBackstab: boolean
}

function resolveDriveIntent(ctl: GoalController, player: Tank, goal: Cell): DriveIntent {
  const cell = tankCell(player)
  const goalType = ctl.goals[ctl.goalIdx]?.type ?? GOAL_NONE
  const curToken = ctl.goals[ctl.goalIdx]
  // 位置据守型 SHOOT（`targetKind:1`）：2×2 覆盖据守格即进入站定据守（与 planner `atStanceCell` 严格同一 `coversCell`），
  // 覆盖前走 A* 路径前往（途中顺路前向开火）；旧实体 SHOOT（`targetKind:2`）保持原分支不变。
  const posShoot = goalType === GOAL_SHOOT && (curToken?.targetKind ?? 1) === 1
  const posShootTactical = posShoot && curToken?.exactCell === true
  const posShootCovers =
    posShoot &&
    (posShootTactical
      ? Math.abs(player.x - goal.col * CELL) <= 3 && Math.abs(player.y - goal.row * CELL) <= 3
      : goal.col >= cell.col &&
        goal.col <= cell.col + 1 &&
        goal.row >= cell.row &&
        goal.row <= cell.row + 1)
  const posShootTransit = posShoot && !posShootCovers
  // 南下回防「一路直行」（用户口径 2026-12-19 g5 0:15）：距底行 ≥ 敌车两倍时只跑底行封路位，
  // 不为路过的敌人转头/停步开火（开火/转向交给到位后的正常守位逻辑）。只作用于追击目标。
  const southDash = (goalType === GOAL_HUNT || goalType === GOAL_ATTACK) && ctl.southDash(player)
  // g11 0:26 入列追击：只打当前目标的前向枪，不转头打其它无威胁敌车（只在本策略下生效）。
  const southChase =
    (goalType === GOAL_HUNT || goalType === GOAL_ATTACK) &&
    (ctl.stanceSelector.state.lastStrategy === 'south-column-chase' || ctl.southQuickChase(player))
  const southBackstab =
    (goalType === GOAL_HUNT || goalType === GOAL_ATTACK) &&
    ctl.stanceSelector.state.lastStrategy === 'south-backstab'
  return {
    cell,
    goalType,
    curToken,
    posShoot,
    posShootTactical,
    posShootTransit,
    southDash,
    southChase,
    southBackstab,
  }
}

function driveOpfireAndAlly(
  ctl: GoalController,
  world: World,
  player: Tank,
  goalType: number,
  dir: Direction,
  landingDuelMove: boolean,
  southDash: boolean,
  southChase: boolean,
  southBackstab: boolean,
  posShootTransit: boolean,
): boolean {
  // 顺路开火：空间目标（PICKUP / NAVIGATE / DEFEND）在走向目标的路上，朝向线上有敌就顺手打。
  // 只置 `firing`，**不碰 moveDir** —— 走位逻辑一行不变，所以不会引入振荡。
  // HUNT 顺路开火（缺省开）：见 `types.GoalControllerOptions.opfireHunt`。
  // 一路直行回防期（g5 0:15）：只允许沿当前行进方向顺路开火（不转头、不停步）；转向/站定开火
  // 交给到位后的正常守位逻辑。这里用完整弹道模型补前向枪（比 opportunisticFire 覆盖面大），
  // 避免「R 值满足就整段哑火」把池胜率打坏。
  const opfireOk = posShootTransit
    ? true
    : goalType !== GOAL_SHOOT &&
      goalType !== GOAL_ATTACK &&
      (goalType !== GOAL_HUNT || ctl.opfireHunt)
  if (!landingDuelMove && !ctl.carveCell && !southBackstab) {
    if (southDash || southChase) {
      // 用户口径 2026-12-22：赶往目标途中，当前朝向前方**任何敌车**都可顺手开火；
      // 不转头、不停步、不换目标。g11 的「只打目标前向枪」收窄为「只限当前行进方向」。
      const canForward =
        !baseInLine(world, player, dir) &&
        ctl.committedShotCanHit(player, dir) &&
        !ctl.dodgedShotHitsBase(player, dir)
      if (player.dir === dir && canForward) {
        ctl.firing = true
        ctl.fireAimDir = player.dir
      }
    } else if (opfireOk && ctl.opportunisticFire(player)) {
      ctl.firing = true
      ctl.fireAimDir = player.dir
    }
  }

  // ⓪-a 下一步被己方守卫（ally）占住：不能开火、也不能顶 —— 引擎转向 snap 会把贴着的守卫
  //     吸进玩家车身，双方再也动不了（g62 0:29）。提前一格侧移绕开；无侧路就原地等。
  if (allyBlockingStep(world, player, dir)) {
    const side = ctl.sidestepAround(player, dir)
    if (side) {
      ctl.setMove(side)
      ctl.replanTimer = 0
      return true
    }
    ctl.setMove(null)
    return true
  }
  return false
}

export function driveImpl(ctl: GoalController, player: Tank): void {
  ctl.moveSrc = 'drive'
  const world = ctl.world
  const goal = ctl.goalCell
  if (!goal) return
  // 顶死脱困（g183 0:36）：后撤锁定期内只朝反方向走，期满强制重规划（新对齐/新路线）。
  // 仍受生存层逐拍仲裁（在飞弹/威胁可覆盖它），不绕过物理安全门。
  if (ctl.tankPinRun > 0 && ctl.tankPinDir !== null) {
    ctl.tankPinRun -= 1
    ctl.forceMove(ctl.tankPinDir)
    if (ctl.tankPinRun === 0) ctl.replanTimer = 0
    return
  }
  const {
    cell,
    goalType,
    curToken,
    posShoot,
    posShootTactical,
    posShootTransit,
    southDash,
    southChase,
    southBackstab,
  } = resolveDriveIntent(ctl, player, goal)

  // CARVE：砖破了就算完成，不必再把车开进洞里（3 面墙的预算里这步每面浪费 ~10–20 拍）。
  if (goalType === GOAL_CARVE && !isCarveableCell(world, player, goal.col, goal.row)) {
    completeGoalAndRedrive(ctl, player)
    return
  }

  if (driveArrivalAlign(ctl, player, goal, cell, goalType, curToken, posShoot, posShootTransit))
    return

  // 死胡同回头对枪（用户口径 2026-12-19 g36 0:13）：预测敌车撞墙立即回头 ⇒ 先像素对齐
  const trackedTank =
    ctl.trackedId !== null
      ? world.allTanks.find((t) => t.id === ctl.trackedId && t.alive)
      : undefined
  if (driveDeadEndDuel(ctl, world, player, goalType, posShoot, trackedTank)) return
  const landing = resolveLandingDuel(ctl, world, player, goalType, posShoot, trackedTank)
  if (landing.handled) return
  const landingCol = landing.col
  const landingRow = landing.row
  const landingDuelMove = landing.duelMove

  if (
    driveDirectFireEarly(
      ctl,
      player,
      goal,
      cell,
      goalType,
      curToken,
      posShootTransit,
      landingDuelMove,
      southDash,
      southChase,
    )
  )
    return
  // 冰冻期 HUNT（用户口径 2026-12-17 g20 二次回放）：当前能打到目标就不换位；
  // 例外 = 沿炮口方向（始终朝向目标）前进一格且距离目标/下一目标/道具缩短。
  if (ctl.world.freezeTimer > 0 && (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)) {
    const tr =
      ctl.trackedId === null
        ? undefined
        : ctl.world.allTanks.find((t) => t.id === ctl.trackedId && t.alive)
    if (tr && ctl.freezeDrive(player, tr)) return
  }

  // SHOOT：**人类能开的枪，执行器也开**（2026-12-10 用户裁定）。
  // 关键约束来自引擎：`SimulationCombat` 在「本拍请求的转向被拒」时会
  // **直接取消玩家的这一次开火**（`!turnAccepted && isPlayer ⇒ return`）。
  // 所以只有「朝向已经对」的那一发能真正打出去；朝向不对的拍只转向、不开火。
  // 诊断：就绪+firing 却没发出子弹 ~1,012 拍，全部是这类被取消的枪。
  if (goalType === GOAL_SHOOT && !posShootTransit) {
    driveShootBranch(ctl, player, goal, curToken, posShoot, posShootTactical)
    return
  }

  if (driveHuntPixelAlign(ctl, player, goalType)) return

  if (driveTurnFireAndCarve(ctl, world, player, cell)) return

  // HUNT「平行伴行」（A/B，缺省关）：已在目标旁侧走廊 ⇒ 停走伴行，
  // 开火交给上面的 `tryDirectFire`（冷却好、射线够到就打；人类连招的「并行→侧击/背击」）。
  if (ctl.huntEscort && goalType === GOAL_HUNT) {
    const tracked = ctl.world.allTanks.find((t) => t.id === ctl.trackedId)
    if (tracked && tracked.alive && ctl.escortHold(player, tracked)) {
      ctl.setMove(null)
      return
    }
  }

  if (drivePathStep(ctl, player, goal, cell, goalType, curToken, posShootTactical)) return
  let dir = ctl.path[0]!
  if (
    !landingDuelMove &&
    !southDash &&
    !southChase &&
    shouldWaitForTurnLane(ctl, player, dir, goalType, trackedTank)
  ) {
    dir = player.dir
  }

  // 底行对枪落点切入时机（g36 0:08 用户口径）：下一步就要进入落点前，若未来 10 拍内存在
  // 不会挨敌车击中的切入拍，就原地等到该拍再切入；10 拍内没有安全拍 ⇒ 立即切入对枪。
  if (landingDuelMove) {
    const lv = DIR_VECTORS[dir]
    if (cell.col + lv.dx === landingCol && cell.row + lv.dy === landingRow) {
      const safeDelay = landingEntrySafeDelay(world, player, landingCol, landingRow, 10)
      // 只有当前站位在等待窗口内也安全时才延迟切入；原地会挨打 ⇒ 立即切入对枪。
      if (
        safeDelay > 0 &&
        !boxHitWithin(world, player.x, player.y, player.w, player.h, safeDelay)
      ) {
        ctl.setMove(null)
        return
      }
    }
  }

  if (driveIceLaneCommit(ctl, world, player, goal, goalType, curToken, landingDuelMove)) return
  if (driveSnapAlign(ctl, player, cell, goalType, dir)) return

  // 提前规避（threat.ts）：先算出本拍真正要迈的方向 —— 路径首步的落点若与敌弹时间
  // 对齐，就换成「仍朝目标、落点安全」的可行方向；**不停步**（停步会被子弹追上来，
  // 也把预算烧光）。用户口径：看到炮弹会落在前进位置就要提前绕开。
  // 只对空间目标（PICKUP/NAVIGATE/DEFEND）生效：HUNT/CARVE 的走位是它们各自的
  // 战术逻辑（拦截/凿墙），临时换步会打断节奏、烧完成率。
  if (
    ctl.threatStep &&
    (ctl.spatialGoal(goalType) || posShootTransit || (ctl.threatStepHunt && goalType === GOAL_HUNT))
  )
    dir = ctl.safeStep(player, dir)

  // 一步横向脱离火线（laneStep）：本拍要迈进的新格在近处敌方枪口射线上 ⇒ 改走一个
  // 垂直方向（新格不在火线、不远离目标、落点安全）。只改一步，路径下一拍重规划接管。
  if (ctl.laneStep && ctl.spatialGoal(goalType) && !ctl.carveCell && !ctl.turnFireDir) {
    const alt = ctl.laneStepDir(player, dir)
    if (alt !== null) dir = alt
  }

  const safeStepRes = driveSafeEntryAndLaneGuard(
    ctl,
    world,
    player,
    goal,
    goalType,
    dir,
    landingDuelMove,
    southDash,
    southChase,
    southBackstab,
  )
  if (safeStepRes.handled) return
  dir = safeStepRes.dir

  const gateRes = driveHoldGates(ctl, player, goalType, dir)
  if (gateRes.handled) return
  dir = gateRes.dir

  if (
    driveOpfireAndAlly(
      ctl,
      world,
      player,
      goalType,
      dir,
      landingDuelMove,
      southDash,
      southChase,
      southBackstab,
      posShootTransit,
    )
  )
    return

  if (driveBlockedByTank(ctl, world, player, goalType, dir, cell)) return

  driveStepExecute(ctl, world, player, goal, cell, goalType, dir, posShootTransit)
}

/**
 * 位置据守 SHOOT 的安全清火线方向：只朝「不先打自家基地/环墙砖」的隔砖走廊开火。
 * 优先复用 `carveLaneDir`（车道里有敌车），否则朝「隔砖但未钢挡的北向走廊」凿开挡路砖压来路。
 */
function posShootCarveDir(
  ctl: GoalController,
  player: Tank,
  enemies: readonly Tank[],
): Direction | null {
  const cd = ctl.carveLaneDir(player, enemies)
  if (cd && !baseOrRingInLine(ctl.world, player, cd)) return cd
  const c0 = tankCell(player)
  if (
    northLaneKind(ctl.world, c0.col, c0.row) === 'brick' &&
    !baseOrRingInLine(ctl.world, player, 'up') &&
    frontIsBrick(ctl.world, player, 'up')
  ) {
    return 'up'
  }
  return null
}

function tacticalCorridorDir(ctl: GoalController, player: Tank): Direction | null {
  const w = ctl.world
  const c0 = tankCell(player)
  if (northLaneKind(w, c0.col, c0.row) !== 'steel' && !baseOrRingInLine(w, player, 'up')) {
    return 'up'
  }
  const dirs: readonly Direction[] = ['right', 'left', 'down', 'up']
  let best: Direction | null = null
  let bestRun = -1
  for (const d of dirs) {
    if (baseOrRingInLine(w, player, d)) continue
    const m = muzzleOf(player, d)
    if (shootClassAt(w, m.x, m.y, d, player) !== 'shoot') continue
    const run = ctl.clearRun(player, d)
    if (run > bestRun) {
      bestRun = run
      best = d
    }
  }
  return best
}

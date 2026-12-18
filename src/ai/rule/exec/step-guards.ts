import { type Direction } from '../../../constants'
import { turnWillCommit } from '../../../utils/turn-gate'
import { tankBlockingStep } from '../grid'
import { safeStep as safeStepOf } from '../predict/safe-entry'
import { pickSafeEntryDir as pickSafeEntryDirOf } from '../predict/safe-entry'
import { THREAT_STEP_LANE_CELLS } from '../threat'
import { OPPOSITE } from '../tuning'
import { LANE_STEP_CELLS } from '../tuning'
import { inEnemyLane } from '../threat'
import { LANE_STEP_COOLDOWN_TICKS } from '../tuning'
import { anyEnemySeesCell } from '../threat'
import { THREAT_BULLET_PENALTY } from '../threat'
import { threatAt } from '../threat'
import { CELL } from '../../../constants'
import { COVER_MAX_STEPS } from '../tuning'
import { stepStatus } from '../grid'
import { AIM_DIRS } from '../tuning'
import { anyEnemySeesPlayer } from '../threat'
import { LANE_WAIT_CD_MAX } from '../tuning'
import { LANE_WAIT_CELLS } from '../tuning'
import { LANE_WAIT_MAX_TICKS } from '../tuning'
import { enemyLaneCovers } from '../threat'
import { N } from '../tuning'
import { TICK_MS } from '../../../constants'
import { footprintCells } from '../threat'
import { HUNT_LANE_GATE_CELLS } from '../tuning'
import { HUNT_LANE_GATE_READY } from '../tuning'
import type { Cell } from '../../../utils/pathfind'
import { DIR_VECTORS } from '../../../utils/direction'
import { tankCell } from '../grid'
import { HUNT_LANE_GATE_MAX } from '../tuning'
import type { Tank } from '../../../types'
import type { GoalController } from '../exec/controller'
/**
 * HUNT 进线时机门（`huntLaneGate`，A/B 臂，缺省 false）：本拍要跨进的**新前缘**落在某辆
 * 「马上要开火」的敌车炮口轴线上，而**我当前足迹不在任何这种轴线上**时，先停一拍。
 *
 * 与 `laneGate`（spatialGoal 专用）的区别：① 判的是「新进入的两格」而不是整个落点足迹
 * （2 格宽的坦克在 1 格走廊里横移仍压原列，按足迹判永远拦）；② 要求「原地安全」——
 * 已经站在火线上时停下来只会白挨一发；③ 只停一拍不改方向，所以不会像 `safeStep` 那样
 * 把路径拽偏（`--muzzle-gate` 清场 −0.8pp / 振荡 21→30 就是改方向改出来的）。
 */
export function huntLaneHold(ctl: GoalController, player: Tank, dir: Direction): boolean {
  if (ctl.huntLaneHoldRun >= HUNT_LANE_GATE_MAX) return false
  const cur = tankCell(player)
  const v = DIR_VECTORS[dir]
  const vertical = dir === 'up' || dir === 'down'
  // 2×2 足迹朝 `dir` 迈一格后**新进入**的两格。
  const edge: Cell[] = vertical
    ? [
        { col: cur.col, row: cur.row + (v.dy > 0 ? 2 : -1) },
        { col: cur.col + 1, row: cur.row + (v.dy > 0 ? 2 : -1) },
      ]
    : [
        { col: cur.col + (v.dx > 0 ? 2 : -1), row: cur.row },
        { col: cur.col + (v.dx > 0 ? 2 : -1), row: cur.row + 1 },
      ]
  // 判据是**暴露车辆数增加**，不是「当前是否暴露」：沿一条已有的火线往前走时前缘与足迹
  // 同时暴露（同一辆车），停下来毫无收益（逐拍实测 hunt1-g94：edge 暴露 7 拍 = 足迹暴露 7 拍，
  // 按「原地安全」判据一次都不触发）。真正要拦的是**横穿进另一辆车的火线**。
  const edgeN = ctl.imminentLaneCount(edge, HUNT_LANE_GATE_READY, HUNT_LANE_GATE_CELLS)
  if (edgeN === 0) return false
  const curN = ctl.imminentLaneCount(
    footprintCells(cur),
    HUNT_LANE_GATE_READY,
    HUNT_LANE_GATE_CELLS,
  )
  return edgeN > curN
}

export function imminentLaneCount(
  ctl: GoalController,
  cells: Cell[],
  readyTicks: number,
  maxCells: number,
): number {
  const now = ctl.world.frame * TICK_MS
  const tanks = ctl.world.allTanks
  let n = 0
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const iv = e.nextFireInterval ?? 0
    const cd = iv > 0 ? Math.max(0, Math.ceil((iv - (now - (e.lastFire ?? -1e9))) / TICK_MS)) : 0
    if (cd > readyTicks) continue
    let hit = false
    for (let k = 0; k < cells.length; k++) {
      const c = cells[k]!
      if (c.col < 0 || c.row < 0 || c.col >= N || c.row >= N) continue
      if (enemyLaneCovers(ctl.world, e, c, maxCells)) {
        hit = true
        break
      }
    }
    if (hit) n += 1
  }
  return n
}

export function laneGate(ctl: GoalController, player: Tank, dir: Direction): boolean {
  if (ctl.laneWaitRun >= LANE_WAIT_MAX_TICKS) return false
  const cur = tankCell(player)
  const v = DIR_VECTORS[dir]
  const dest = { col: cur.col + v.dx, row: cur.row + v.dy }
  if (dest.col < 0 || dest.row < 0 || dest.col >= N || dest.row >= N) return false
  const vertical = dir === 'up' || dir === 'down'
  const a = dest
  const b = vertical ? { col: dest.col + 1, row: dest.row } : { col: dest.col, row: dest.row + 1 }
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (
      !enemyLaneCovers(ctl.world, e, a, LANE_WAIT_CELLS) &&
      !enemyLaneCovers(ctl.world, e, b, LANE_WAIT_CELLS)
    ) {
      continue
    }
    if (ctl.fireCooldownLeftTicks(e) > LANE_WAIT_CD_MAX) continue
    // 只在**没有任何敌车看得见我**时等：看得见时停下来 = 送它 10+ 拍转身瞄准。
    // 只检查挡路那辆不够（逐拍实测 171 个等待拍全在另一辆车的视线里）。
    if (!anyEnemySeesPlayer(ctl.world, player)) return true
  }
  return false
}

/**
 * 掩体停顿（R13）：站定之前先问「有没有敌人的枪口正对着我」。
 *
 * 「看不见」= **不在任何敌方枪口射线上**（引擎口径：敌人只会沿炮口轴开火，
 * 砖/钢/基地挡住就结束）。LOS 模型（`anyEnemySeesCell`）不是硬门，而是**偏好项**：
 * 同样跑出火线的邻格里，优先选连视线都不通的（墙角 = 敌人转过来也要先挪）。
 * 实测依据（`tmp/cover-probe{2}.ts`，550 pickup）：按 LOS 定义「看不见」是**不可达**的 ——
 * 站定拍（正前敌 ≤5 格 + 冷却中）里一步内有掩体 0 拍、两步内全语料只 5 拍；
 * 而「不在任何枪口射线上」的邻格有 6,054 拍 ⇒ 动作只能用引擎口径才可用。
 *
 * 找到就走**这一步**（最多 `COVER_MAX_STEPS` 步，下一步再判），从掩体里重新判断；
 * 找不到返回 null ⇒ 照原样站定，不白绕路。
 */
export function coverStepDir(ctl: GoalController, player: Tank): Direction | null {
  const cur = tankCell(player)
  if (!ctl.laneCoversFootprint(cur)) return null
  const goal = ctl.goalCell
  const curDist = goal ? Math.abs(cur.col - goal.col) + Math.abs(cur.row - goal.row) : 0
  let best: Direction | null = null
  let bestScore = Infinity
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const d = AIM_DIRS[i]!
    // 允许「倒退」：墙角/凹槽常在身后，且只在「已在火线上」时才调用。
    if (stepStatus(ctl.world, player, d) !== 'free') continue
    const v = DIR_VECTORS[d]
    for (let k = 1; k <= COVER_MAX_STEPS; k++) {
      const cell = { col: cur.col + v.dx * k, row: cur.row + v.dy * k }
      if (cell.col < 0 || cell.row < 0 || cell.col >= N || cell.row >= N) break
      // 第 2 步的可走性：按同样 2×2 矩形在目标位置判地形（第 1 步已由 stepStatus 判过）。
      if (k > 1) {
        const boat = (player.boatTimer ?? 0) > 0
        const rx = player.x + v.dx * (k - 1) * CELL
        const ry = player.y + v.dy * (k - 1) * CELL
        if (ctl.world.rectHitsTerrain(rx + v.dx * CELL, ry + v.dy * CELL, player.w, player.h, boat))
          break
      }
      const dist = goal ? Math.abs(cell.col - goal.col) + Math.abs(cell.row - goal.row) : 0
      if (goal && dist > curDist + k) continue
      // 硬门：落点足迹不在任何敌方枪口射线上（否则站定 = 送命中）。
      if (ctl.laneCoversFootprint(cell)) continue
      if (threatAt(ctl.world, cell, cur) >= THREAT_BULLET_PENALTY) continue
      // 偏好：连视线都不通的位置（+1000），其次才看远近。
      const score = (anyEnemySeesCell(ctl.world, cell) ? 1000 : 0) + dist
      if (score < bestScore) {
        bestScore = score
        best = d
      }
      break
    }
  }
  if (best !== null) ctl.stats.coverSteps += 1
  return best
}

/**
 * 一步横向脱离火线：`pref` 这一步**新进入的两格**（坦克 2×2 的前缘）落在近处敌方枪口
 * 射线上时，返回一个垂直方向 —— 新进入格不在任何火线、落点不被敌弹覆盖、且不比当前格
 * 离目标更远。没有合格方向就返回 null（照原路走，不硬绕）。
 *
 * 只认「新进入的前缘」而不是整个 2×2 足迹：坦克宽 2 格，在 1 格宽的走廊里横移一步
 * 仍会压住原列，按足迹判会永远不合格（等于关掉机制）。
 */
export function laneStepDir(ctl: GoalController, player: Tank, pref: Direction): Direction | null {
  if (ctl.laneStepCd > 0) return null
  const cur = tankCell(player)
  const v = DIR_VECTORS[pref]
  const dest = { col: cur.col + v.dx, row: cur.row + v.dy }
  // 只做「脱离」：当前 2×2 足迹已经压在火线上才触发。只是「要迈进去」时不改步 ——
  // 实测那会把坦克横移到相邻列（足迹仍压着原火线），受击反而 +10%。
  if (!ctl.laneCoversFootprint(cur)) return null
  if (!ctl.laneCoversLeading(dest, pref)) return null
  const goal = ctl.goalCell
  const curDist = goal ? Math.abs(cur.col - goal.col) + Math.abs(cur.row - goal.row) : 0
  const limit = curDist + 1
  const perp: Direction[] = pref === 'up' || pref === 'down' ? ['left', 'right'] : ['up', 'down']
  let best: Direction | null = null
  let bestDist = Infinity
  for (let i = 0; i < perp.length; i++) {
    const d = perp[i]!
    if (stepStatus(ctl.world, player, d) !== 'free') continue
    const w = DIR_VECTORS[d]
    const cell = { col: cur.col + w.dx, row: cur.row + w.dy }
    if (cell.col < 0 || cell.row < 0 || cell.col >= N || cell.row >= N) continue
    if (ctl.laneCoversLeading(cell, d)) continue
    if (threatAt(ctl.world, cell, cur) >= THREAT_BULLET_PENALTY) continue
    const dist = goal ? Math.abs(cell.col - goal.col) + Math.abs(cell.row - goal.row) : 0
    if (goal && dist > limit) continue
    if (dist < bestDist) {
      bestDist = dist
      best = d
    }
  }
  if (best !== null) {
    ctl.laneStepCd = LANE_STEP_COOLDOWN_TICKS
    ctl.stats.laneSteps += 1
  }
  return best
}

export function laneCoversFootprint(ctl: GoalController, cell: Cell): boolean {
  return (
    inEnemyLane(ctl.world, cell, LANE_STEP_CELLS) ||
    inEnemyLane(ctl.world, { col: cell.col + 1, row: cell.row }, LANE_STEP_CELLS) ||
    inEnemyLane(ctl.world, { col: cell.col, row: cell.row + 1 }, LANE_STEP_CELLS) ||
    inEnemyLane(ctl.world, { col: cell.col + 1, row: cell.row + 1 }, LANE_STEP_CELLS)
  )
}

/**
 * 从 `cell`（目的地左上角）朝 `dir` 迈进时**新进入的两格**是否在近处敌方枪口射线上。
 * 竖走新进入的是目的地那一行（两列），横走是新进入的那一列（两行）。
 */
export function laneCoversLeading(ctl: GoalController, cell: Cell, dir: Direction): boolean {
  const vertical = dir === 'up' || dir === 'down'
  const a = { col: cell.col, row: cell.row }
  const b = vertical ? { col: cell.col + 1, row: cell.row } : { col: cell.col, row: cell.row + 1 }
  return inEnemyLane(ctl.world, a, LANE_STEP_CELLS) || inEnemyLane(ctl.world, b, LANE_STEP_CELLS)
}

/**
 * 选位开火：当前朝向打不到、邻格能打到 ⇒ 返回该方向。
 * 只走**一步**，且要求该步可走、落点安全（`threatAt` + `inEnemyLane`）。
 *
 * **路线保护（`fireStepToward`，缺省开）**：旧版四方向任选，包括「倒退」「横向远离目标」，
 * 实测这是 pickup 完成率 −4 局 / 全类面板 −27 的主因（逐拍对齐 2026-12-11）。
 * 现在只接受「不倒退 + 曼哈顿距离不增加」的邻格；有目标格才判距离。
 */
export function fireStepDir(ctl: GoalController, player: Tank, pref: Direction): Direction | null {
  if (ctl.forwardEnemyLane(player) !== null) return null
  const cur = tankCell(player)
  const goal = ctl.goalCell
  const curDist = goal ? Math.abs(cur.col - goal.col) + Math.abs(cur.row - goal.row) : 0
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const d = AIM_DIRS[i]!
    if (d === pref) continue
    if (ctl.fireStepToward && d === OPPOSITE[pref]) continue
    if (stepStatus(ctl.world, player, d) !== 'free') continue
    const v = DIR_VECTORS[d]
    const cell = { col: cur.col + v.dx, row: cur.row + v.dy }
    if (cell.col < 0 || cell.row < 0 || cell.col >= N || cell.row >= N) continue
    if (ctl.fireStepToward && goal) {
      const newDist = Math.abs(cell.col - goal.col) + Math.abs(cell.row - goal.row)
      if (newDist > curDist) continue
    }
    if (threatAt(ctl.world, cell, cur) >= THREAT_BULLET_PENALTY) continue
    if (inEnemyLane(ctl.world, cell, THREAT_STEP_LANE_CELLS)) continue
    if (ctl.cellCanShoot(cell, d)) return d
  }
  return null
}

/**
 * 站定位置是否已经在挨打的位置：① 有敌弹会在同一拍到达当前 2x2 足迹；
 * ② 敌方枪口射线正覆盖当前格。两者都复用 threat.ts 的既有口径，不新增建模。
 */
export function holdFireUnsafe(ctl: GoalController, player: Tank): boolean {
  const cur = tankCell(player)
  if (threatAt(ctl.world, cur, cur) >= THREAT_BULLET_PENALTY) return true
  return inEnemyLane(ctl.world, cur, THREAT_STEP_LANE_CELLS)
}

/**
 * 距离下一发可开火还有几拍（0 = 现在就能打）。`fireReady` 是二值门，而站定需要
 * 「还要等多久」这个连续量才决定停不停（hard 玩家冷却 ≈ 49 拍，一段站定 32 拍 < 49）。
 */
export function fireCooldownLeftTicks(ctl: GoalController, player: Tank): number {
  const iv = player.nextFireInterval ?? 0
  if (!(iv > 0)) return 0
  const since = ctl.world.frame * TICK_MS - (player.lastFire ?? -9999)
  if (since >= iv) return 0
  return Math.ceil((iv - since) / TICK_MS)
}

/**
 * 安全切入的替代方向（2026-12-18 g35 录像）：优先侧移，其次后撤；要求本拍可转向、
 * 新格可走、且沿该方向迈一步不被炮弹击中。无安全方向返回 null（由调用方短暂停住）。
 */
export function pickSafeEntryDir(
  ctl: GoalController,
  player: Tank,
  pref: Direction,
  goal: Cell,
): Direction | null {
  return pickSafeEntryDirOf(ctl.world, player, pref, goal)
}

export function safeStep(ctl: GoalController, player: Tank, pref: Direction): Direction {
  return safeStepOf(ctl.world, player, pref, {
    goalCell: ctl.goalCell,
    threatStepWindow: ctl.threatStepWindow,
    muzzleGate: ctl.muzzleGate,
    muzzleGateMinRing: ctl.muzzleGateMinRing,
    muzzleGateTicks: ctl.muzzleGateTicks,
    muzzleGateAllowBaseLane: ctl.muzzleGateAllowBaseLane,
    shielded: ctl.shielded(player),
  })
}

/**
 * 被敌车顶住又打不到它时的侧移：取「垂直于当前期望方向」的两侧，
 * 优先**离目标更近**的那一侧；要求能立刻走（地形自由 + 没车 + 转向冷却允许）。
 */
export function sidestepAround(
  ctl: GoalController,
  player: Tank,
  dir: Direction,
): Direction | null {
  const perp: [Direction, Direction] =
    dir === 'up' || dir === 'down' ? ['left', 'right'] : ['up', 'down']
  const goal = ctl.goalCell
  const here = tankCell(player)
  const distTo = (d: Direction): number => {
    if (!goal) return 0
    const v = DIR_VECTORS[d]
    return Math.abs(here.col + v.dx - goal.col) + Math.abs(here.row + v.dy - goal.row)
  }
  const ok = (d: Direction): boolean =>
    stepStatus(ctl.world, player, d) === 'free' &&
    !tankBlockingStep(ctl.world, player, d) &&
    turnWillCommit(ctl.world, player, d)
  const a = ok(perp[0]) ? perp[0] : null
  const b = ok(perp[1]) ? perp[1] : null
  if (!a && !b) return null
  if (a && b) return distTo(a) <= distTo(b) ? a : b
  return a ?? b
}

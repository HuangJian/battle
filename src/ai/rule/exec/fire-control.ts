import { type Direction } from '../../../constants'
import { GRID } from '../../../constants'
import { FACE_WAIT_BREAK_TICKS } from '../contracts/tuning'
import { STANCE_HOLD_NEAR } from '../contracts/tuning'
import { looseShotDir } from '../predict/lead'
import { hitFaceScore } from '../predict/aim'
import { centerCell } from '../core/grid'
import { hitAfterSpawnInvuln } from '../predict/aim'
import { FROZEN_SAFE_PX } from '../contracts/tuning'
import {
  predictHitTickAt,
  shotReachPossible,
  shotSpawnAtX,
  shotSpawnAtY,
  shotSpawnXAtDir,
  shotSpawnYAtDir,
} from '../core/shot-model'
import { SOUTH_CHASE_MIN_DIST } from '../goals/defend-threat'
import { southLanePriorityThreat } from '../goals/defend-threat'
import { GOAL_ATTACK } from '../contracts/types'
import { GOAL_NAVIGATE, GOAL_SHOOT } from '../contracts/types'
import { baseOrRingInLine } from '../core/grid'
import { canBreakSteel, isProtectedBrickCell, isProtectedSteelCell } from '../core/breakable'
import { bottomLaneAlignPending, bottomRowLaneThreat } from '../goals/defend-threat'
import { closeDuelAlignDir, enemyLaneCoversBox, laneAlignDir } from '../predict/threat'
import { enemyNextFireTicks, planLaneDuelAlign } from '../predict/duel-timing'
import { southBrickBreachStrike, southRowsToBottom, southStrikeThreat } from '../goals/south-lane'
import { laneAhead } from '../core/seal'
import { leadProbability } from '../predict/lead'
import { AIM_PREDICT_MAX_TICKS } from '../contracts/tuning'
import { AIM_HORIZON_TICKS } from '../contracts/tuning'
import { TURNFIRE_COOLDOWN_TICKS } from '../contracts/tuning'
import { TURNFIRE_HOLD_TICKS } from '../contracts/tuning'
import { SLACK_COMBAT_TICKS } from '../contracts/tuning'
import { turnWillCommit } from '../../../utils/turn-gate'
import { AIM_DIRS } from '../contracts/tuning'
import { isDefendThreat } from '../goals/defend-threat'
import {
  baseColumnGuardPick,
  directBaseLaneThreat,
  midLaneBreachThreat,
  midLaneDirectThreat,
} from '../goals/mid-lane'
import { tankBlockingStep } from '../core/grid'
import { stepStatus } from '../core/grid'
import { TURNFIRE_MIN_PATH_CELLS } from '../contracts/tuning'
import { ROUTE_CLEAR_BONUS } from '../contracts/tuning'
import { shotSolution } from '../predict/aim'
import { TURNFIRE_LATERAL_CELLS } from '../contracts/tuning'
import { nextShotSpeed } from '../core/shot-model'
import { ROUTE_CLEAR_CELLS } from '../contracts/tuning'
import { DIR_DX, DIR_DY, DIR_VECTORS } from '../../../utils/direction'
import { tankCell } from '../core/grid'
import { predictHitTick } from '../core/shot-model'
import { OPFIRE_LATERAL_CELLS } from '../contracts/tuning'
import { OPFIRE_MAX_CELLS } from '../contracts/tuning'
import type { Cell } from '../../../utils/pathfind'
import { GOAL_HUNT } from '../contracts/types'
import { fireReady } from '../predict/aim'
import { blindShotScore } from '../predict/lead'
import { CELL } from '../../../constants'
import { shootClassAt } from '../predict/lead'
import { muzzleOf } from '../predict/lead'
import { baseInLine } from '../core/grid'
import type { Tank } from '../../../types'
import type { GoalController } from './controller'
/**
 * 顺路开火（2026-12-10 用户口径「人类在捡道具路上会顺手打敌人」）：
 * **不改向、不停步**，只要当前朝向的射线上有敌车就顺手开一枪。
 *
 * 实测（`tools/sim/human-replay/pickup-gap.ts`，550 个 pickup 场景，配对双臂）：人类 396 发瞄敌枪里
 * 229 发（58%）开火方向 == 移动方向（顺路打的），执行器只有 85 发且全部来自「被挡才打」，
 * 命中 103 vs 人类 477。空间目标（PICKUP/NAVIGATE/DEFEND）此前**没有任何主动开火**。
 *
 * 判据用 `blindShotScore`（砖挡则 0、敌必须在射线前方、距离衰减），门槛与 SHOOT 的空放门同源。
 */
export function opportunisticFire(ctl: GoalController, player: Tank): boolean {
  const dir = player.dir
  if (baseInLine(ctl.world, player, dir)) return false
  const m = muzzleOf(player, dir)
  const lane = shootClassAt(ctl.world, m.x, m.y, dir, player)
  if (lane !== 'shoot') {
    // 射线被砖挡住但砖后有敌人 ⇒ 先崩砖开线（人类「顺路拆墙」）。钢墙/基地不打。
    return ctl.breachFire && ctl.breachWorthwhile(player, dir)
  }
  const min = Math.max(0.02, ctl.shootMinScore)
  const vertical = dir === 'up' || dir === 'down'
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    // 必须**真的在射线上**：`blindShotScore` 是盲射分，横向偏 5 格也给正分
    // （SHOOT 用它是有意为之）。顺路开火只补「擦着中线」的那一枪 —— 偏 >0.75 格打不中，
    // 实测放宽到盲射口径会多打 276 发空枪（瞄敌 197 发 / 总 608 发）。
    const off = vertical ? Math.abs(pcx - (e.x + e.w / 2)) : Math.abs(pcy - (e.y + e.h / 2))
    if (off > CELL * ctl.opfireLateral) continue
    // 纵向也必须有上限：`blindShotScore` 只看横向偏移，正前方 20 格的敌人也是满分，
    // 顺路去打等于白送（还会加速敌人刷新队列）。只打**近处**的。
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const fwd = vertical
      ? dir === 'down'
        ? ecy - pcy
        : pcy - ecy
      : dir === 'right'
        ? ecx - pcx
        : pcx - ecx
    if (fwd <= 0 || fwd > ctl.opfireMaxCells * CELL) continue
    // 正的横/纵衰减分：远距离靠分数自然淘汰，`min` 是唯一门槛（无硬距离上限）。
    if (blindShotScore(ctl.world, player, e, dir) >= min) {
      if (ctl.dodgedShotHitsBase(player, dir, e)) continue
      ctl.opfireFired = true
      return true
    }
  }
  // 火线上没有敌人时：预判 —— 敌人正朝射线移动、子弹飞行时间内会 crossed 进来就提前开一枪。
  // 复用 shoot 的 `futureLeadScore`（`shot-model` + leadProbability + 转向墙检查），
  // 只作用于当前朝向、不改 `moveDir`；门槛同 shoot 的 `leadMinProb`。
  if (
    ctl.futureLeadScore(player, ctl.world.allTanks, dir, 0) > 0 &&
    !ctl.dodgedShotHitsBase(player, dir)
  ) {
    ctl.opfireFired = true
    return true
  }
  // 冰期顺路开火（s36 规则 6/7）：敌人冻住不动，当前朝向有精确命中解即可开一枪
  // （不要求拦截提前量/近距；不改变走位与朝向，仍是顺路枪）。
  if (ctl.world.freezeTimer > 0 && player.bulletSpeed > 0) {
    const tanks = ctl.world.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
      if (predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, true) >= 0) {
        ctl.opfireFired = true
        return true
      }
    }
  }
  return false
}

/**
 * 从 `cell`（左上角顶点）出发，当前朝向四方向中有没有敌人落在能打的位置。
 * 与 `opportunisticFire` 同口径：≤`OPFIRE_MAX_CELLS` 格、横向 ≤`OPFIRE_LATERAL_CELLS`、
 * 射线不被砖挡、不朝基地。
 */
export function cellCanShoot(ctl: GoalController, cell: Cell, from: Direction | null): boolean {
  const hfOpen = ctl.holdFireOpen
  const world = ctl.world
  const px = (cell.col + 0.5) * CELL
  const py = (cell.row + 0.5) * CELL
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const dx = ecx - px
    const dy = ecy - py
    const vertical = Math.abs(dy) >= Math.abs(dx)
    const dir: Direction = vertical ? (dy > 0 ? 'down' : 'up') : dx > 0 ? 'right' : 'left'
    if (from !== null && dir !== from) continue
    const fwd = Math.abs(vertical ? dy : dx)
    const off = Math.abs(vertical ? dx : dy)
    if (fwd <= 0) continue
    if (!hfOpen && fwd > OPFIRE_MAX_CELLS * CELL) continue
    if (!hfOpen && off > CELL * OPFIRE_LATERAL_CELLS) continue
    if (baseInLine(world, { x: px - 16, y: py - 16 } as Tank, dir)) continue
    const mz = muzzleOf({ x: px - 16, y: py - 16, w: 32, h: 32 } as Tank, dir)
    if (shootClassAt(world, mz.x, mz.y, dir, ctl.selfTank() ?? world.player) !== 'shoot') continue
    return true
  }
  return false
}

export function shotAlongHasEnemy(ctl: GoalController, player: Tank, dir: Direction): boolean {
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, false) >= 0) return true
  }
  return false
}

export function forwardEnemyLane(ctl: GoalController, player: Tank): Tank | null {
  const dir = player.dir
  if (baseInLine(ctl.world, player, dir)) return null
  const hfOpen = ctl.holdFireOpen
  if (!hfOpen) {
    const mz = muzzleOf(player, dir)
    if (shootClassAt(ctl.world, mz.x, mz.y, dir, player) !== 'shoot') return null
  }
  const vertical = dir === 'up' || dir === 'down'
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  let best: Tank | null = null
  let bestFwd = Infinity
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (!hfOpen) {
      const off = vertical ? Math.abs(pcx - (e.x + e.w / 2)) : Math.abs(pcy - (e.y + e.h / 2))
      if (off > CELL * OPFIRE_LATERAL_CELLS) continue
    }
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const fwd = vertical
      ? dir === 'down'
        ? ecy - pcy
        : pcy - ecy
      : dir === 'right'
        ? ecx - pcx
        : pcx - ecx
    if (fwd <= 0) continue
    if (!hfOpen && fwd > OPFIRE_MAX_CELLS * CELL) continue
    if (fwd < bestFwd) {
      bestFwd = fwd
      best = e
    }
  }
  return best
}

/**
 * 侧/背方向的最佳命中概率（`aim.shotSolution` 口径，与 SHOOT 的选解一致）。
 * 距离/横向门与顺路开火同口径：≤ `OPFIRE_MAX_CELLS` 格、横向 ≤0.75 格 —— 这是
 * 「值得为它偏离路线」的代价上限。
 */
export function sideShotProb(
  ctl: GoalController,
  player: Tank,
  enemies: Tank[],
  dir: Direction,
): number {
  return ctl.sideShotBest(player, enemies, dir).prob
}

export function onRoute(ctl: GoalController, player: Tank, e: Tank): boolean {
  const ec = tankCell(e)
  let col = Math.floor(player.x / CELL)
  let row = Math.floor(player.y / CELL)
  const path = ctl.path
  for (let i = 0; i < path.length; i++) {
    const v = DIR_VECTORS[path[i]!]
    col += v.dx
    row += v.dy
    if (Math.abs(col - ec.col) + Math.abs(row - ec.row) <= ROUTE_CLEAR_CELLS) return true
  }
  return false
}

export function sideShotBest(
  ctl: GoalController,
  player: Tank,
  enemies: Tank[],
  dir: Direction,
): { prob: number; dist: number; score: number } {
  const bv = nextShotSpeed(ctl.world, player)
  if (!(bv > 0)) return { prob: 0, dist: Infinity, score: 0 }
  const vertical = dir === 'up' || dir === 'down'
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  let best = 0
  let bestDist = Infinity
  let bestScore = 0
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const fwd = vertical
      ? dir === 'down'
        ? ecy - pcy
        : pcy - ecy
      : dir === 'right'
        ? ecx - pcx
        : pcx - ecx
    if (fwd <= 0 || fwd > OPFIRE_MAX_CELLS * CELL) continue
    const off = vertical ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
    if (off > CELL * TURNFIRE_LATERAL_CELLS) continue
    const s = shotSolution(ctl.world, player, bv, e, dir)
    if (!s || !(s.prob > 0)) continue
    const score = ctl.routeClear && ctl.onRoute(player, e) ? s.prob * ROUTE_CLEAR_BONUS : s.prob
    if (score > bestScore) {
      best = s.prob
      bestDist = fwd
      bestScore = score
    }
  }
  return { prob: best, dist: bestDist, score: bestScore }
}

/**
 * 触发转向开火：**本拍开火就绪** + 侧/背最佳概率过门 + 这一转会被引擎接受
 * （`turnWillCommit`；冷却内的转头会被回退并 halt，只会白耗一拍）。
 * 前向不在内 —— 那是 `opportunisticFire` 的事。
 */
export function beginTurnFire(ctl: GoalController, player: Tank, pathDir: Direction): boolean {
  if (ctl.turnFireCooldown > 0) return false
  if (!fireReady(ctl.world, player)) return false
  // 收尾段不回头：剩几格时 13 拍的代价占比最大（1× 预算下直接 timeout）。
  if (ctl.path.length < TURNFIRE_MIN_PATH_CELLS) return false
  // 正前方不是「自由通行」时（贴墙/拆砖/被敌车堵住）更不需要回头：此时每一拍前进都金贵，
  // 而且阻挡逻辑本身就会沿路径方向开火。g96 类长走廊堵车就是被这一发拖掉的。
  if (stepStatus(ctl.world, player, pathDir) !== 'free') return false
  if (tankBlockingStep(ctl.world, player, pathDir)) return false
  const facing = player.dir
  const live = ctl.liveEnemies()
  // DEFEND 赶路期间不为无基地威胁的敌人转头（与 tryDirectFire 同口径）。
  const enemies = ctl.defendingOnTheWay(player)
    ? live.filter((e) => isDefendThreat(ctl.world, e))
    : live
  let bestDir: Direction | null = null
  let bestProb = 0
  let bestScore = 0
  let bestDist = Infinity
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (dir === facing) continue
    if (baseInLine(ctl.world, player, dir)) continue
    const m = muzzleOf(player, dir)
    if (shootClassAt(ctl.world, m.x, m.y, dir, player) !== 'shoot') continue
    if (!turnWillCommit(ctl.world, player, dir)) continue
    const s = ctl.sideShotBest(player, enemies, dir)
    // 比分数（挡路目标有倍率），门槛仍用真实命中概率。
    if (s.score > bestScore) {
      bestScore = s.score
      bestProb = s.prob
      bestDist = s.dist
      bestDir = dir
    }
  }
  if (!bestDir || bestProb < ctl.turnFireMinProb) return false
  // 「结合道具倒计时」（用户 2026-12-10）：道具快消失（余量 ≤ 阈值）时**全速赶路**，
  // 不回头、不站定；道具还早时这里不干预（不急捡 ≠ 必须赶路）。
  if (ctl.slackCombat) {
    const slack = ctl.itemSlackTicks()
    if (Number.isFinite(slack) && slack <= SLACK_COMBAT_TICKS) return false
  }
  // 收尾段不回头，除非是贴身威胁（≤2 格）：13 拍的代价在路短时占比最大。
  // （`TURNFIRE_MIN_PATH_RELAXED` 实测无收益，不用；宽松只用于「不着急」的余量判定。）
  const minPath = bestDist <= 2 * CELL ? 0 : TURNFIRE_MIN_PATH_CELLS
  if (ctl.path.length < minPath) return false
  ctl.turnFireDir = bestDir
  ctl.turnFireTicks = TURNFIRE_HOLD_TICKS
  ctl.turnFireFired = false
  ctl.stats.turnFires += 1
  return true
}

/**
 * 转头状态：保持侧/背朝向；射线仍过门才开火（敌人可能已溜走）。
 * 期满（≥ 转向冷却）后清空并强制重规划 —— 下一拍 `drive()` 会请求原路径方向，
 * 若引擎冷却还没完就 halt 到冷却结束，等于「等 cooldown 结束后再转回」。
 */
export function holdTurnFire(ctl: GoalController, player: Tank): void {
  const dir = ctl.turnFireDir!
  ctl.forceMove(dir)
  const live = ctl.liveEnemies()
  const enemies = ctl.defendingOnTheWay(player)
    ? live.filter((e) => isDefendThreat(ctl.world, e))
    : live
  if (
    !baseInLine(ctl.world, player, dir) &&
    shootClassAt(ctl.world, muzzleOf(player, dir).x, muzzleOf(player, dir).y, dir, player) ===
      'shoot' &&
    ctl.sideShotProb(player, enemies, dir) >= ctl.turnFireMinProb &&
    !ctl.dodgedShotHitsBase(player, dir)
  ) {
    ctl.firing = true
    ctl.fireAimDir = dir
    ctl.turnFireFired = true
  }
  // 打完即收：立刻回到路径方向。引擎在转向冷却内会拒绝这次换向并把坦克 halt
  // （`SimulationCombat.applyTurnCooldown`），直到冷却结束才真的转回 —— 正好是
  // 「等转向 cooldown 结束后再转回」，而侧移只剩这一两拍的几像素。
  if (ctl.turnFireRelease && ctl.turnFireFired) {
    ctl.endTurnFire()
    return
  }
  ctl.turnFireTicks -= 1
  if (ctl.turnFireTicks <= 0) ctl.endTurnFire()
}

export function endTurnFire(ctl: GoalController): void {
  ctl.turnFireDir = null
  ctl.turnFireTicks = 0
  ctl.turnFireFired = false
  ctl.turnFireCooldown = TURNFIRE_COOLDOWN_TICKS
  ctl.replanTimer = 0
}

export function blindScoreFor(
  ctl: GoalController,
  player: Tank,
  enemies: Tank[],
  dir: Direction,
): number {
  let score = 0
  for (const enemy of enemies) {
    const s = blindShotScore(ctl.world, player, enemy, dir)
    if (s > score) score = s
  }
  return score
}

/**
 * 冷却 `delay` 拍后，这一方向还有没有**预判解**（敌人按当前速度先走 delay 拍再开火）。
 * 用于转向的两发视野：下一发仍能在另一方向打预判枪时，不必现在为小优势转头。
 */
export function futureLeadScore(
  ctl: GoalController,
  player: Tank,
  enemies: Tank[],
  dir: Direction,
  delay: number,
): number {
  const m = muzzleOf(player, dir)
  if (shootClassAt(ctl.world, m.x, m.y, dir, player) !== 'shoot') return 0
  const bv = player.bulletSpeed
  if (!(bv > 0)) return 0
  let best = 0
  for (const enemy of enemies) {
    if (!enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0) continue
    const speed = Math.hypot(enemy.vx, enemy.vy)
    if (speed <= 0.05) {
      // 静止目标：delay 后位置不变，只验证冻结解。
      if (predictHitTick(ctl.world, player, bv, enemy, dir, true, delay) >= 0)
        best = Math.max(best, 0.5)
      continue
    }
    const hit = predictHitTick(ctl.world, player, bv, enemy, dir, false, delay)
    if (hit < 0) continue
    const total = delay + hit
    if (total > AIM_HORIZON_TICKS) continue
    const prob = hit <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(ctl.world, enemy, total)
    if (hit > AIM_PREDICT_MAX_TICKS && prob < ctl.leadMinProb) continue
    if (prob > best) best = prob
  }
  return best
}

export function crossWaitBest(
  ctl: GoalController,
  player: Tank,
  enemies: Tank[],
  onlyId = -1,
): { dir: Direction; d: number } | null {
  let best: { dir: Direction; d: number } | null = null
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    const d = ctl.crossWaitFor(player, enemies, dir, -1, onlyId)
    if (d > 0 && (!best || d < best.d)) best = { dir, d }
  }
  return best
}

/**
 * 横穿时机（2026-12-10）：敌人矩形近边横穿当前射线时，子弹刚好飞到的「应开火拍」。
 *
 * 解析算 `tEnter`（近边到射线的垂直距离 / 横向速度），减去子弹从炮口飞到近边的 `tFly`；
 * 若 `0.75 ≤ tEnter−tFly ≤ CROSS_WAIT_MAX_TICKS`，就返回应等的拍数。用一次
 * `shot-model`（delay）验证「等 d 拍再打」真有解，再用 `leadProbability`
 * 排除「敌人先撞墙」的假交会点。**不推进 World、不模拟 AI**，只读当前位置/速度/地形。
 */
export function crossWaitFor(
  ctl: GoalController,
  player: Tank,
  enemies: Tank[],
  dir: Direction,
  limit = -1,
  onlyId = -1,
): number {
  const m = muzzleOf(player, dir)
  if (shootClassAt(ctl.world, m.x, m.y, dir, player) !== 'shoot') return 0
  const bv = player.bulletSpeed
  if (!(bv > 0)) return 0
  const vertical = dir === 'up' || dir === 'down'
  const sign = dir === 'up' || dir === 'left' ? -1 : 1
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const rayPerp = vertical ? pcx : pcy
  const muzzleAlong = vertical ? m.y : m.x
  const trk =
    ctl.trackedId === null ? undefined : ctl.world.allTanks.find((t) => t.id === ctl.trackedId)
  // 底行/基地区廊的横向威胁：防御期禁 solo 长等（80 拍 crossWait），但**一枪可收的残血目标**
  // 保留长等（等它横穿射线那一发）。依据：x202 尾 1500 g170/g159 等；g91 尾 1000 等。
  const laneSuppress =
    trk !== undefined &&
    trk.alive &&
    ctl.currentGoalDefend() &&
    (trk.dir === 'left' || trk.dir === 'right') &&
    (() => {
      const lane = laneAhead(ctl.world, trk)
      return (
        lane === 'base' ||
        lane === 'ring' ||
        bottomRowLaneThreat(ctl.world.tileMap, trk, ctl.world.frame)
      )
    })()
  const keepWound = trk !== undefined && trk.alive && trk.hp <= player.damage
  const soloLong = ctl.soloHuntActive() && (!laneSuppress || keepWound)
  let best = 0
  for (const enemy of enemies) {
    if (onlyId >= 0 && enemy.id !== onlyId) continue
    if (!enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0) continue
    const perpV = vertical ? enemy.vx : enemy.vy
    if (Math.abs(perpV) < 0.05) continue
    const enemyPerp = vertical ? enemy.x + enemy.w / 2 : enemy.y + enemy.h / 2
    // 车宽不是零：敌人矩形**近边**进入射线就算交会开始。用两个边求进入拍，
    // 只取中心穿过会漏掉「先进入、后过中心」的大半窗口（初版 6,803 次调用仅 5 个候选）。
    const halfPerp = (vertical ? enemy.w : enemy.h) / 2 + 2
    const tA = (rayPerp - (enemyPerp - halfPerp)) / perpV
    const tB = (rayPerp - (enemyPerp + halfPerp)) / perpV
    const tEnter = Math.min(tA, tB)
    // 进入拍可以很远：真正要等的是 `d = tEnter − 弹飞行`，只要等待 ≤ MAX 就值得。
    const soloMax = 80
    const waitSpan =
      limit > 0 ? limit : soloLong ? Math.max(ctl.crossWaitMax, soloMax) : ctl.crossWaitMax
    if (!(tEnter > 0 && tEnter <= waitSpan + soloMax)) continue
    const enemyAlong = vertical ? enemy.y + enemy.h / 2 : enemy.x + enemy.w / 2
    const halfAlong = (vertical ? enemy.h : enemy.w) / 2
    // 子弹到达的是矩形近边，不是中心。
    const nearAlong = enemyAlong - sign * halfAlong
    const dist = (nearAlong - muzzleAlong) * sign
    if (!(dist > 0)) continue
    const d = tEnter - dist / bv
    // 不到一拍就正常开火；太远不值得站住等。
    const waitMax =
      limit > 0 ? limit : soloLong ? Math.max(ctl.crossWaitMax, soloMax) : ctl.crossWaitMax
    if (!(d >= 0.75 && d <= waitMax)) continue
    const dd = Math.max(1, Math.round(d))
    if (best > 0 && dd >= best) continue
    const hit = predictHitTick(ctl.world, player, bv, enemy, dir, false, dd)
    if (hit < 0) continue
    const total = dd + hit
    if (total > AIM_HORIZON_TICKS) continue
    if (leadProbability(ctl.world, enemy, total) < ctl.leadMinProb) continue
    best = dd
  }
  return best
}

/**
 * 目标会闪避这一枪，且炮弹继续沿 dir 会击中基地/环墙 ⇒ 严禁开火（2026-12-18 g87 0:17）。
 * 先按目标当前朝向/速度（`moving` 且 vx/vy≈0 时用 dir×speed 兜底）与我方炮弹速度模拟
 * 匀速拦截：有解 ⇒ 能击中。无解（目标按当前速度会走离弹道）且 `baseOrRingInLine` 显示
 * 炮弹继续飞会先撞基地/环墙 ⇒ true。`enemy` 省略时检查所有存活敌车：任一能击中即 false。
 */
export function dodgedShotHitsBase(
  ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemy?: Tank,
): boolean {
  if (!baseOrRingInLine(ctl.world, player, dir)) return false
  const bv = nextShotSpeed(ctl.world, player)
  const misses = (e: Tank): boolean => {
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) return true
    let evx = e.vx
    let evy = e.vy
    if (Math.hypot(evx, evy) < 0.05) {
      if (e.moving) {
        const v = DIR_VECTORS[e.dir]
        evx = v.dx * e.speed
        evy = v.dy * e.speed
      } else {
        // 静止目标：静止解存在即能命中。
        return predictHitTick(ctl.world, player, bv, e, dir, true) < 0
      }
    }
    return predictHitTick(ctl.world, player, bv, e, dir, false, 0, evx, evy) < 0
  }
  if (enemy) return misses(enemy)
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    if (!misses(tanks[i]!)) return false
  }
  return true
}

/** 按 id 找坦克（免 `.find` 闭包分配；找不到 = undefined）。 */
function findTankById(tanks: readonly Tank[], id: number): Tank | undefined {
  for (let i = 0; i < tanks.length; i++) {
    if (tanks[i]!.id === id) return tanks[i]
  }
  return undefined
}

export function tryDirectFire(ctl: GoalController, player: Tank, goalType: number): boolean {
  ctl.pendingLaneAlignDir = null
  if (goalType !== GOAL_SHOOT && goalType !== GOAL_HUNT && goalType !== GOAL_ATTACK) return false
  const tracked =
    ctl.trackedId === null ? undefined : findTankById(ctl.world.allTanks, ctl.trackedId)
  // 用户口径 2026-12-22（hard-s19 0:32）：紧急回防 = 回防底行 defend target，
  // 或跟踪目标为距底行 ≤3 行的 southStrikeThreat。
  const defendTravel =
    ctl.world.freezeTimer <= 0 &&
    ctl.defendingBottomRowTravel(player, tracked?.alive ? tracked : undefined)
  const trackedNearSouth =
    ctl.world.freezeTimer <= 0 &&
    goalType === GOAL_HUNT &&
    tracked !== undefined &&
    tracked.alive &&
    southStrikeThreat(ctl.world, tracked) &&
    southRowsToBottom(tracked) <= 3 &&
    // 必须确实在"回防赶路"（守位在玩家南侧且尚未到站）；已在家门/底行防守时
    // 不算紧急回防，否则会误禁家门口对枪（#566）。
    ctl.goalCell !== null &&
    !ctl.standingAtGoal(player) &&
    centerCell(player).row < ctl.goalCell.row
  const urgentReturn = defendTravel || trackedNearSouth
  // 「赶路途中」转弯开火命中门（2026-12-22）：仅对赶路/守家/空间目标生效；
  // 普通 HUNT/SHOOT 对枪保留既有 frozen 兜底与 loose 口径（全局收紧满池 −36）。
  const strictTurnFire = urgentReturn || ctl.spatialGoal(goalType) || ctl.inDefendPeriod()
  const travelDir = urgentReturn ? ctl.travelDirOf(player) : null
  const urgentAllowedTurn = (enemy: Tank): boolean =>
    isDefendThreat(ctl.world, enemy) ||
    (southStrikeThreat(ctl.world, enemy) && southRowsToBottom(enemy) <= 3)
  // 赶路途中向非捷径方向转弯开火后停住（用户口径 2026-12-22）：保持朝向原地停住，
  // 等转弯冷却结束再转回原路径方向（不再继续向东/侧向前进）。
  if (ctl.travelTurnFireDir !== null) {
    const backDir = ctl.travelTurnFireReturnDir
    if (!urgentReturn || backDir === null) {
      ctl.travelTurnFireDir = null
      ctl.travelTurnFireReturnDir = null
      ctl.travelTurnFireTicks = 0
    } else if (!turnWillCommit(ctl.world, player, backDir)) {
      // 转向冷却未结束：原地停住（不前进），等引擎允许转回原方向。
      ctl.travelTurnFireTicks += 1
      // 冰面：停住期间清掉横向提交，避免 ice-commit 继续把车往转弯方向送。
      ctl.survivalState.iceCommitDir = null
      ctl.survivalState.iceCommitUntil = -1
      ctl.setMove(null)
      ctl.firing = false
      ctl.fireAimDir = null
      return true
    } else {
      // 冷却结束：交还 drive 转回原方向（不在这里继续原地锁死）。
      ctl.travelTurnFireDir = null
      ctl.travelTurnFireReturnDir = null
      ctl.travelTurnFireTicks = 0
      ctl.travelTurnFireCd = TURNFIRE_COOLDOWN_TICKS
      ctl.replanTimer = 0
      ctl.survivalState.heldDir = null
      ctl.survivalState.heldTicks = 0
      return false
    }
  }

  const bv = nextShotSpeed(ctl.world, player)
  let bestDir: Direction | null = null
  let bestEnemy: Tank | null = null
  let bestScore = -1
  let bestTick = Infinity
  let bestProb = 0
  let bestRank = 0
  let bestStraight = false
  // SHOOT 是「见到谁打谁」：站定对枪时人类会朝任何进入火线的敌车开火，不局限于当前跟踪的那辆
  // （2026-12-10 长片段实测：只打跟踪目标时一段只发 1.4 枪，人类 6 枪）。HUNT 仍只打跟踪目标。
  const targets: Tank[] = []
  // 出生闪烁期也可锁定：DEFEND/HUNT 在出生位威胁基地时立即指向它；开火时刻由下面的
  // `hitAfterSpawnInvuln` 门控制（子弹到达时必须已落地，否则被无敌吞掉）。
  if (tracked && tracked.alive) targets.push(tracked)
  // 追击南下直射威胁期间「绝不转头开火」：非跟踪/非基地威胁车只允许沿当前炮口朝向
  // 前向开火（预判解仍走完整误差/提前量模型），禁止为它转向。
  const southReturnStrat =
    ctl.stanceSelector.state.lastStrategy === 'bottom-row-priority' ||
    ctl.stanceSelector.state.lastStrategy === 'south-approach-block' ||
    ctl.stanceSelector.state.lastStrategy === 'south-rush-block' ||
    ctl.stanceSelector.state.lastStrategy === 'south-column-chase' ||
    ctl.stanceSelector.state.lastStrategy === 'south-backstab'
  const southThreatBase =
    goalType === GOAL_HUNT &&
    // 冰冻期敌人不动、无时间压力：赶路去高优先级目标期间允许转头顺手击杀其它冻住的车。
    ctl.world.freezeTimer <= 0 &&
    tracked !== undefined &&
    tracked.alive &&
    southLanePriorityThreat(ctl.world, tracked)
  // 远距追击（≥ SOUTH_CHASE_MIN_DIST）：任何方向都不为其它无基地威胁的车转头（g0 契约）。
  const lowerHalfGuardStrat = ctl.stanceSelector.state.lastStrategy === 'lower-half-guard'
  const southChaseNoTurn =
    !lowerHalfGuardStrat &&
    southThreatBase &&
    ctl.playerEnemyDist(player, tracked) >= SOUTH_CHASE_MIN_DIST
  // 近距回防（回防策略生效 + 基地已受损 ≤70）：只禁「frozen 兜底枪」转头，真实提前量/当面解
  // 仍可顺手开火（基地满血时不禁，满池验证：不限基地血量会多出 5 个翻负）。
  const southReturnNoTurn =
    southThreatBase && southReturnStrat && ctl.world.baseHp > 0 && ctl.world.baseHp <= 70
  // g165 0:36：赶往最南端南下转直击目标途中，另一辆南下转直击敌车也是真威胁——
  // 有真实命中解时允许顺手转头打它（不打断主目标走位；0.3 的冻结兜底枪仍受下面 noTurn 门）。
  const otherEnemy = (enemy: Tank): boolean =>
    (tracked === undefined || enemy.id !== tracked.id) &&
    !isDefendThreat(ctl.world, enemy) &&
    !southStrikeThreat(ctl.world, enemy)
  const noTurnEnemy = (enemy: Tank): boolean =>
    (southChaseNoTurn || southReturnNoTurn) && otherEnemy(enemy)
  // DEFEND 南下回防底行威胁期间不为无基地威胁的敌人转头（用户 2026-12-17，g19 回放）：
  // 回防路上 `huntAnyTarget` 会把北/侧方无威胁敌车也塞进 targets，玩家于是掉头停步打它
  // （k=190/239/287 三次回头），回防被拖慢、基地/环墙接连挨打。
  // 只禁“转头”且只限底行威胁的南下赶路：全 DEFEND 范围全禁 -54 胜、仅禁转头 -22 胜。
  // SHOOT「见到谁打谁」；HUNT 由 `huntAnyTarget` 开关控制（A/B，缺省只打跟踪目标）。
  if (goalType === GOAL_SHOOT || (goalType === GOAL_HUNT && ctl.huntAnyTarget)) {
    const all = ctl.world.tanks
    for (let i = 0; i < all.length; i++) {
      const t = all[i]!
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      if (tracked && t.id === tracked.id) continue
      targets.push(t)
    }
  }
  if (targets.length === 0) return false
  const onIce = ctl.world.isTankOnIce(player)
  // baseInLine 只依赖 (player, dir)：每个方向只判一次，目标循环内复用（结果等价）。
  const bUp = baseInLine(ctl.world, player, 'up')
  const bDown = baseInLine(ctl.world, player, 'down')
  const bLeft = baseInLine(ctl.world, player, 'left')
  const bRight = baseInLine(ctl.world, player, 'right')
  for (const enemy of targets) {
    // 目标速度：优先 vx/vy；引擎未写速度但 moving 时用朝向×速度兜底（g87 口径）。
    let evx = enemy.vx
    let evy = enemy.vy
    if (Math.hypot(evx, evy) < 0.05 && enemy.moving) {
      const ev = DIR_VECTORS[enemy.dir]
      evx = ev.dx * enemy.speed
      evy = ev.dy * enemy.speed
    }
    const eSpeed = Math.hypot(evx, evy)
    const enemyX0 = enemy.x
    const enemyY0 = enemy.y
    const enemyW = enemy.w
    const enemyH = enemy.h
    // 赶路途中（2026-12-22）：紧急回防时非 defend / 非近底 southStrikeThreat 只走
    // 当前行进方向的前向枪；其它允许的目标在转弯时也必须按弹速+敌速能命中才开火。
    const forwardOnly = urgentReturn && !urgentAllowedTurn(enemy)
    const noTurn = noTurnEnemy(enemy)
    // 底行直击（s34-t58 t2161）：bottom-row-lane 下玩家与底行横车错开行时，先沿
    // laneAlignDir 对齐到敌车同行的弹带，禁止转向侧射（只留当前直行方向与对齐方向）；
    // 否则会在错位行转向开火并把 hold 方向拉偏，下一拍敌弹穿过打掉环墙/基地。
    const bottomLaneAlign =
      goalType === GOAL_HUNT &&
      tracked?.id === enemy.id &&
      ctl.stanceSelector.state.lastStrategy === 'bottom-row-lane' &&
      bottomLaneAlignPending(ctl.world, player, enemy)
        ? laneAlignDir(player, enemy)
        : null
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (dir === 'up' ? bUp : dir === 'down' ? bDown : dir === 'left' ? bLeft : bRight) continue
      if (bottomLaneAlign !== null && dir !== player.dir && dir !== bottomLaneAlign) continue
      if (forwardOnly && dir !== travelDir) continue
      // 转弯停住结束后回到原方向赶路：冷却期内不再向任何目标转弯开火
      //（包括刚才允许的目标，避免回到原方向后立刻再次停住循环）。
      if (urgentReturn && travelDir !== null && dir !== travelDir && ctl.travelTurnFireCd > 0)
        continue
      if (southChaseNoTurn && otherEnemy(enemy) && dir !== player.dir) continue
      // 冰期转向拍引擎会把垂直轴 snap 到 16 倍数（SimulationCombat.updateMovement）：
      // 用 snap 后的假想车体位置判命中，避免「原地算有解、一转向被 snap 进砖列」浪费冷却。
      // g185 0:13（用户口径）：冰面上旧轴惯性仍在时，转向拍不会立刻 snap 垂直轴，且引擎
      // 先开火（SimulationPlayer）再移动（updateMovement）——炮弹从当前实际像素位置射出；
      // 必须按实际滑行位置判命中，否则会按 snap 假想位开出必空的幻影枪。
      let sx = player.x
      let sy = player.y
      if (ctl.world.freezeTimer > 0 && !onIce) {
        if (dir === 'up' || dir === 'down') sx = Math.round(player.x / CELL) * CELL
        else sy = Math.round(player.y / CELL) * CELL
      }
      // 统一弹道模型（`shot-model`）：真实炮口出生点 + 6px 弹丸 AABB + 先地形后坦克。
      // 冻结解（把敌人当静止目标）优先；否则匀速外推解。
      const diR = dir === 'up' ? 0 : dir === 'down' ? 1 : dir === 'left' ? 2 : 3
      const rdx = DIR_DX[diR]!
      const rdy = DIR_DY[diR]!
      const bxShot = shotSpawnXAtDir(sx, player.w, rdx)
      const byShot = shotSpawnYAtDir(sy, player.h, rdy)
      const frozenPossible = shotReachPossible(
        bxShot,
        byShot,
        dir,
        enemyX0,
        enemyY0,
        0,
        0,
        enemyW,
        enemyH,
      )
      const frozen = frozenPossible
        ? predictHitTickAt(ctl.world, sx, sy, player.w, player.h, bv, enemy, dir, true)
        : -1
      // 「当面命中」只有敌人位移 ≤ FROZEN_SAFE_PX 时才安全：子弹飞到前敌人已走出命中框时，
      // 冻结解会打空（人类 80.1% 的瞄准命中率靠的是提前量）。
      const speed = eSpeed
      const frozenSafe = frozen >= 0 && speed * frozen <= FROZEN_SAFE_PX
      // frozenSafe 分支只用冻结解，live 解纯计算无副作用 ⇒ 跳过这次预测。
      let live = -1
      if (
        !frozenSafe &&
        speed > 0 &&
        shotReachPossible(bxShot, byShot, dir, enemyX0, enemyY0, evx, evy, enemyW, enemyH)
      ) {
        live = predictHitTickAt(
          ctl.world,
          sx,
          sy,
          player.w,
          player.h,
          bv,
          enemy,
          dir,
          false,
          0,
          evx,
          evy,
        )
      }
      let tick
      let straight = false
      let prob
      if (frozenSafe) {
        tick = frozen
        straight = true
        prob = 1
      } else if (live >= 0) {
        // **预测位置必须真站得住**（2026-12-13，x202 末 300 拍 g46）：敌人被顶行边界/墙顶住、
        // 匀速外推会给出一个「穿过墙」的未来位置；模型据此开火 ⇒ 176 发全空、9432 拍超时。
        // 命中时刻的 2×2 足迹落在砖/钢/水/基地上 ⇒ 这个提前量解不成立。
        if (ctl.leadReachCheck && ctl.footprintBlocked(enemy, live)) continue
        tick = live
        // 短提前量（≤ `AIM_PREDICT_MAX_TICKS`）一律放行；长提前量用敌人转向设置估概率。
        prob = live <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(ctl.world, enemy, live)
        if (live > AIM_PREDICT_MAX_TICKS && prob < ctl.leadMinProb) continue
      } else if (frozen >= 0) {
        // 用户口径 2026-12-22：转弯开火必须按弹速+敌速能命中；frozen 兜底（0.3）只许
        // 沿当前朝向补枪（静止/慢速目标走上面的 frozenSafe 分支不受影响）。
        if (strictTurnFire && dir !== player.dir) continue
        // s34-t87（t2298 转东 / t2476 转北）：frozen 兜底转向这一枪会被 refresh 的
        // `committedShotCanHit` 取消，只剩“转过去预瞄”的作用；引擎转向/移动时会把
        // 垂直轴 snap 到 16 倍数（SimulationCombat.integrateVelocity）。若 snap 后炮口
        // 带连 frozen 解都没有（T2298 y307→304 被 row19 砖挡；T2476 x339→336 被
        // col21 砖挡），这一转只会白耗 13 拍方向保持，跳过。
        // 收窄口径：只拦 HUNT 的 sticky / mid-lane-post 追远距离（frozen≥20 拍）fast 的
        // 兜底预瞄，且 snap 后确实被地形挡死 —— 保留其它 frozen 预瞄转向（池子实测它们
        // 常是后续走位的起点）。
        const holdStrategy = ctl.stanceSelector.state.lastStrategy
        if (
          goalType === GOAL_HUNT &&
          (holdStrategy === 'sticky' || holdStrategy === 'mid-lane-post') &&
          enemy.kind === 'fast' &&
          frozen >= 20 &&
          dir !== player.dir &&
          !ctl.committedShotCanHit(player, dir)
        ) {
          const snappedX =
            dir === 'up' || dir === 'down' ? Math.round(player.x / CELL) * CELL : player.x
          const snappedY =
            dir === 'left' || dir === 'right' ? Math.round(player.y / CELL) * CELL : player.y
          if (
            predictHitTickAt(
              ctl.world,
              snappedX,
              snappedY,
              player.w,
              player.h,
              bv,
              enemy,
              dir,
              true,
            ) < 0
          ) {
            const bx = shotSpawnAtX(snappedX, player.w, dir)
            const by = shotSpawnAtY(snappedY, player.h, dir)
            if (shootClassAt(ctl.world, bx, by, dir, player) !== 'shoot') continue
          }
        }
        if (ctl.dodgedShotHitsBase(player, dir, enemy)) continue
        if (noTurn && dir !== player.dir) continue
        // P2′：追击 southStrikeThreat 途中，只有 frozen 兜底解（目标在弹飞行时间内已走出弹带、
        // 且无匀速拦截解）⇒ 这一枪必空，不为它耗弹耗冷却浪费追击时间。含冰面转向后 dir===player.dir
        // 但车体仍在原向滑行的情况。
        if (
          goalType === GOAL_HUNT &&
          dir === player.dir &&
          tracked !== undefined &&
          tracked.id === enemy.id &&
          southStrikeThreat(ctl.world, enemy) &&
          !frozenSafe &&
          live < 0
        ) {
          continue
        }
        // 敌人会走出冻结框、又没有匀速解：仍按当面打（低概率），不白丢这一拍。
        tick = frozen
        prob = 0.3
      } else {
        continue
      }
      // 出生无敌门：命中时刻必须落在 spawnTimer 结束之后（太早开火 = 子弹在无敌期穿过）。
      // `tick` 从真实炮口出生点起算，直接与无敌剩余拍数比较。
      if (!hitAfterSpawnInvuln(enemy, tick)) continue
      // 转向稳定门：距离 ≥5 格且它刚转过向 ⇒ 匀速外推不可信，跳过（等它走稳）。
      if (ctl.shootFireStable > 0 && !frozenSafe && goalType === GOAL_SHOOT) {
        const vS = DIR_VECTORS[dir]
        const ecS = centerCell(enemy)
        const pcS = centerCell(player)
        const alongS = Math.abs(vS.dx !== 0 ? ecS.col - pcS.col : ecS.row - pcS.row)
        const rec = ctl.enemyDirSince.get(enemy.id)
        const stable = rec ? ctl.world.frame - rec.since : 999
        if (alongS >= 5 && stable < ctl.shootFireStable) continue
      }
      const face = hitFaceScore(player, enemy, dir)
      // 用户 2026-12-12 口径「残血一发就死 / 正威胁基地优先级更高」：目标价值乘进命中概率。
      // 旧口径只按 prob/face/tick 排序 ⇒ 在同一段里把三辆厚血车各打掉 105 血、一辆都没杀死
      // （`hunt-g143-t5084` exec hits 5 kills 0，人类 hits 4 kills 1）。
      const worth = ctl.huntFinishW > 1 && enemy.hp <= player.damage ? ctl.huntFinishW : 1
      // 残血收口（A/B `huntWoundW`，缺省 0 = 关）：**≤2 发即死**的车加权 —— 同一段里
      // 我们 bang-bang 换车的证据（末 500 拍 x202，同窗）：命中段均长 1.88 vs 人类 2.23、
      // 单发段 48.3% vs 32.7%、回打旧目标 6.0% vs 2.5%、命中/杀 2.77 vs 2.50。
      // 与 `huntFinishW`（只加「一发即死」）不同：这里把「还差两发」的车也优先，避免半途跳车。
      const hitsLeft = Math.ceil(enemy.hp / Math.max(1, player.damage))
      const wound =
        ctl.huntWoundW > 0
          ? hitsLeft <= 1
            ? 1 + ctl.huntWoundW
            : hitsLeft <= 2
              ? 1 + ctl.huntWoundW / 2
              : 1
          : 1
      const rank = prob * worth * wound * (enemy.id === ctl.trackedId ? 1 + ctl.huntFocusBias : 1)
      // 主键：估算命中概率 × 目标价值；次键：命中面；三键：更早命中。
      if (
        rank > bestRank ||
        (rank === bestRank && face > bestScore) ||
        (rank === bestRank && face === bestScore && tick < bestTick)
      ) {
        bestRank = rank
        bestStraight = straight
        bestProb = prob
        bestScore = face
        bestTick = tick
        bestDir = dir
        bestEnemy = enemy
      }
    }
  }
  if (bestDir && goalType === GOAL_SHOOT && ctl.shootFireMaxCells > 0) {
    const cells = (bestTick * player.bulletSpeed) / CELL
    if (cells > ctl.shootFireMaxCells) bestDir = null
  }
  // 非盾自由 HUNT 半格错位对枪（通用 bestEnemy 口径）：非 DEFEND/回防、目标开火频率不高于玩家、
  // 玩家已在其实际要射击目标 `bestEnemy` 的火线内但弹道错开、且即将对枪（本拍可开火 + 目标下一发≤12 拍）时，
  // 先做垂直于射击轴的横向弹带对齐再对枪，避免错开半格互相交换伤害。
  // 横向对齐步被地形/转向冷却挡住时不能因此取消手里已就绪的一发，落回下方正常射击流程。
  if (
    bestDir &&
    bestDir === player.dir &&
    bestEnemy !== null &&
    goalType === GOAL_HUNT &&
    tracked !== undefined &&
    (player.shieldTimer ?? 0) <= 0 &&
    bestEnemy.alive &&
    bestEnemy.fireCooldown >= player.fireCooldown &&
    !ctl.inDefendPeriod() &&
    !ctl.defendingBottomRowTravel(player, bestEnemy) &&
    ctl.world.freezeTimer <= 0 &&
    ctl.world.empTimer <= 0 &&
    fireReady(ctl.world, player) &&
    enemyNextFireTicks(ctl.world, bestEnemy) <= 12 &&
    enemyLaneCoversBox(ctl.world, bestEnemy, player.x, player.y, player.w, player.h)
  ) {
    const align = laneAlignDir(player, bestEnemy)
    // 只对「垂直于当前射击轴的横移对齐」做先对齐再射：沿射击轴的前进/后退不拿对齐当理由停枪。
    const perpAlign =
      align !== null &&
      (bestDir === 'up' || bestDir === 'down'
        ? align === 'left' || align === 'right'
        : align === 'up' || align === 'down')
    if (align !== null && perpAlign) {
      if (
        stepStatus(ctl.world, player, align) === 'free' &&
        turnWillCommit(ctl.world, player, align)
      ) {
        ctl.pendingLaneAlignDir = align
        ctl.firing = false
        ctl.fireAimDir = null
        return false
      }
      // 横移对齐步被地形/转向冷却挡住：不取消已就绪的一发，落回下方正常射击流程。
    }
  }
  if (!bestDir) {
    // 横穿时机：现在无解，但敌人 d 拍后会横穿当前射线，且 d 拍后这一枪真有解
    // ⇒ 主动持火，不把这一发换成低概率盲射。
    // SHOOT 与单目标 HUNT（`soloHuntActive`）走这条：若敌人再走几拍就会横穿**我已有射击解的
    // 那条射线**，就站住等它进线，而不是推进贴身。与 `laneWait` 区别：判据要求
    // `shootClassAt(muzzle) === 'shoot'`（线已经通），且 `shot-model`（delay=d）证明「等 d 拍再打真有解」。
    const waitOk = goalType === GOAL_SHOOT || (goalType === GOAL_HUNT && ctl.soloHuntActive())
    if (waitOk && ctl.crossWait && fireReady(ctl.world, player)) {
      const waitTargets = defendTravel
        ? targets.filter(
            (t) => (tracked !== undefined && t.id === tracked.id) || isDefendThreat(ctl.world, t),
          )
        : targets
      // 自由 HUNT 跟踪 southStrikeThreat 时只为该目标持火：不能因未跟踪的路人
      // （t3753 #524）横穿当前射线就原地冻结、放走南下拆家的 ST。
      // 非 ST 的自由 HUNT 与防御赶路保持旧口径（避免满池宽门回退）。
      const onlyId =
        goalType === GOAL_HUNT &&
        !defendTravel &&
        tracked !== undefined &&
        southBrickBreachStrike(ctl.world, tracked)
          ? tracked.id
          : -1
      const best = ctl.crossWaitBest(player, waitTargets, onlyId)
      if (best) {
        ctl.stats.crossWaits += 1
        if (best.dir !== player.dir) {
          ctl.setMove(best.dir)
          return true
        }
        ctl.setDraftMoveDir(null)
        ctl.survivalState.heldDir = null
        ctl.survivalState.heldTicks = 0
        ctl.firing = false
        return true
      }
    }
    // 没有精确拦截解，但「差半格 + 射线通」⇒ 按人类对枪的方式先打一发（保守 p=0.3）。
    // 这条是 2026-12-10 shoot 长片段（站定到离开位置）暴露的：人类一段打 6 发，执行器只打 1.4 发，
    // 命中数被开枪数卡死。SHOOT 缺省开；HUNT 由 `huntLoose` 开关控制（A/B，缺省关）。
    const bottomLaneLooseBlocked = (enemy: Tank): boolean =>
      goalType === GOAL_HUNT &&
      tracked?.id === enemy.id &&
      ctl.stanceSelector.state.lastStrategy === 'bottom-row-lane' &&
      bottomLaneAlignPending(ctl.world, player, enemy) &&
      laneAlignDir(player, enemy) !== null
    if (
      (goalType === GOAL_SHOOT && ctl.shootLoose) ||
      (goalType === GOAL_HUNT && (ctl.huntLoose || ctl.shielded(player)))
    ) {
      for (const enemy of targets) {
        // 出生无敌期不打「差半格」的松枪：没有精确命中拍可校验，等落地后再打。
        if ((enemy.spawnTimer ?? 0) > 0) continue
        const forwardOnly = urgentReturn && !urgentAllowedTurn(enemy)
        const loose = looseShotDir(ctl.world, player, enemy, ctl.shootLooseCells)
        let turnLiveOk = true
        if (strictTurnFire && loose && loose.dir !== player.dir) {
          let evx = enemy.vx
          let evy = enemy.vy
          if (Math.hypot(evx, evy) < 0.05 && enemy.moving) {
            const ev = DIR_VECTORS[enemy.dir]
            evx = ev.dx * enemy.speed
            evy = ev.dy * enemy.speed
          }
          turnLiveOk =
            predictHitTickAt(
              ctl.world,
              player.x,
              player.y,
              player.w,
              player.h,
              bv,
              enemy,
              loose.dir,
              false,
              0,
              evx,
              evy,
            ) >= 0
        }
        if (
          loose &&
          !bottomLaneLooseBlocked(enemy) &&
          (!forwardOnly || loose.dir === travelDir) &&
          turnLiveOk &&
          !(noTurnEnemy(enemy) && loose.dir !== player.dir) &&
          !(loose.dir === 'up'
            ? bUp
            : loose.dir === 'down'
              ? bDown
              : loose.dir === 'left'
                ? bLeft
                : bRight) &&
          !ctl.dodgedShotHitsBase(player, loose.dir, enemy)
        ) {
          bestDir = loose.dir
          bestStraight = false
          bestProb = loose.prob
          bestScore = 0
          break
        }
      }
    }
    if (!bestDir) {
      ctl.stats.blockedShots += 1
      ctl.classifyBlocked(player, targets)
      ctl.noSolRun += 1
      return false
    }
  }
  // HUNT 站位面门（2026-12-08 调优）：
  //   · 当前只能正面（0/1）而站位能给背/侧（2/3）⇒ 先去站位；
  //   · 侧击（2）→ 背击（3）只在站位很近时等；远了就打侧击，不白等。
  if (goalType === GOAL_HUNT && ctl.stanceCell) {
    const pc = tankCell(player)
    const stanceDist = Math.abs(ctl.stanceCell.col - pc.col) + Math.abs(ctl.stanceCell.row - pc.row)
    // 2026-12-10（人类完成片段回放）：只在「更好的命中面就在脚边」时才为站位放弃这一枪。
    // 旧口径对远距离也等站位（`bestScore<=1 && stanceFace>=2` 不看距离），实测 HUNT
    // 整段预算都在走位、一枪不发；站位远时先打当前面，走到位再补背/侧击。
    const waitForBetterFace =
      stanceDist > 0 && stanceDist <= STANCE_HOLD_NEAR && ctl.stanceFace > bestScore
    if (waitForBetterFace) {
      // 「等更好面」死锁防护（A/B）：站位明明在脚边却到不了（被目标车身堵死）时，
      // 连续 FACE_WAIT_BREAK_TICKS 拍无位移就不再等，就地打当前解。
      if (ctl.faceWaitBreak) {
        const movedPx = Math.abs(player.x - ctl.faceWaitX) + Math.abs(player.y - ctl.faceWaitY)
        if (movedPx >= 1) ctl.faceWaitRun = 0
        ctl.faceWaitX = player.x
        ctl.faceWaitY = player.y
        if (ctl.faceWaitRun < FACE_WAIT_BREAK_TICKS) {
          ctl.faceWaitRun += 1
          return false
        }
        ctl.stats.stepHolds += 1
        // 落下去开火（不再 return）。
      } else {
        return false
      }
    } else {
      ctl.faceWaitRun = 0
    }
  }

  // 火力优势下的对枪预对齐与转向时机（hard-s28-t106 问题2 用户口径）：
  // 即将转向开火、当前弹带与敌车炮口弹带错开无法对消，且立即开枪会被敌方回弹命中时，
  // 先沿车道垂直向对齐弹道（本拍只走位不开火）；一旦对齐重叠达标，planLaneDuelAlign 返回 null，
  // 由下方原开火段在当前拍立即转向开火对消。近距 ≤5 格限制不适用本场景（W2 双方相距约 144px），
  // 也不把守家期排除在外——守家底行对枪恰恰是最需要弹道抵消而不是交换伤害的场景。
  if (
    bestEnemy &&
    bestDir &&
    bestDir !== player.dir &&
    goalType !== GOAL_SHOOT &&
    !ctl.carveCell &&
    ctl.turnFireDir === null &&
    ctl.goals[ctl.goalIdx]?.exactCell !== true &&
    fireReady(ctl.world, player)
  ) {
    const laneAlign = planLaneDuelAlign(ctl.world, player, bestEnemy, bestDir)
    if (laneAlign !== null) {
      // 不在此直接 forceMove/return true：返回 false 让 driveImpl 先照常跑完进格 shift 与周期
      // 重规划簿记（否则对齐几拍期间路径账本停更、之后沿脏路径走），再由 driveImpl 在簿记后统一提交本方向。
      ctl.pendingLaneAlignDir = laneAlign.dir
      ctl.firing = false
      ctl.fireAimDir = null
      return false
    }
  }

  // 近距对峙错开半格（hard-s34-base-l2-t47 问题1）：即将转向朝近距（≤5 格）非 power 目标
  // 开火、而敌车炮口弹带正压着玩家且两车垂直轴错开 >2px ⇒ 先沿垂直轴对齐弹道（对齐后
  // 双方弹带重合可对枪对消），不转过去从半格错位交换伤害。
  // 只对「近距对峙且敌方下一发在 12 拍内开火」生效（读真实 aiState.fireTimer），
  // 不打断守家期、不走位赶路（只在已站定对峙时触发；行进中强停会把顺手枪变成
  // 长横移），也不抢 SHOOT V3 在途 hop 的节奏；敌车冷却还长时直接开枪即可
  // （满池 A/B：无此门 −10，旧 lastFire 口径 + ≤24 拍 −7；12 拍门 + 非 hop 见同日记录）。
  const inHopTransit = ctl.goals[ctl.goalIdx]?.type === GOAL_NAVIGATE
  if (
    bestEnemy &&
    bestDir &&
    bestDir !== player.dir &&
    !inHopTransit &&
    ctl.standingAtGoal(player) &&
    !ctl.inDefendPeriod() &&
    enemyNextFireTicks(ctl.world, bestEnemy) <= 12
  ) {
    const align = closeDuelAlignDir(ctl.world, player, bestEnemy)
    if (
      align !== null &&
      turnWillCommit(ctl.world, player, align) &&
      stepStatus(ctl.world, player, align) === 'free'
    ) {
      ctl.forceMove(align)
      ctl.firing = false
      ctl.fireAimDir = null
      return true
    }
  }
  ctl.noSolRun = 0
  // 引擎在「本拍请求的转向被拒」时会回退朝向并**取消玩家的开火**
  // （`SimulationCombat.applyTurnCooldown`：`!turnAccepted && isPlayer ⇒ return`）。
  // HUNT 的 `forceMove(bestDir)` 绕过了方向保持闸 ⇒ 23 拍里 9 拍 `firing=1` 却零子弹
  // （2026-12-12 g125 逐拍；g97 1 拍）。这里先确认转向能提交：不能提交就只请求转向
  // （走 `setMove` 的 deferTurn），把这一枪留到下一拍，不白吞。
  const ready = fireReady(ctl.world, player)
  if (goalType === GOAL_HUNT && !ready) {
    return false
  }
  const stopForTravelTurn = urgentReturn && travelDir !== null && bestDir !== travelDir
  if (player.dir === bestDir) {
    if (stopForTravelTurn) ctl.setMove(null)
    else ctl.setDraftMoveDir(null)
    ctl.survivalState.heldDir = null
    ctl.survivalState.heldTicks = 0
  } else if (
    (goalType === GOAL_HUNT || goalType === GOAL_ATTACK) &&
    !turnWillCommit(ctl.world, player, bestDir)
  ) {
    // 转向冷却未过（本拍转向必被引擎回退、清 moving 并 fireBlockedTurn）：按上方契约走 setMove
    // 的 deferTurn 沿当前可提交朝向继续走、不置 firing 把这一枪留到可提交拍，不再 forceMove
    // 让车在原地僵住不转不射（s24 t1520–1528 连续 9 拍零动作）。
    ctl.setMove(bestDir)
    ctl.firing = false
    ctl.fireAimDir = null
    return true
  } else {
    ctl.forceMove(bestDir)
  }
  ctl.firing = true
  ctl.fireAimDir = bestDir
  if (stopForTravelTurn) {
    ctl.travelTurnFireDir = bestDir
    ctl.travelTurnFireReturnDir = travelDir
    ctl.travelTurnFireTicks = 0
  }
  if (ready) {
    ctl.stats.shots += 1
    // 标定：任何「非当面命中（frozen 解）」都是提前量射击，记录其估算概率。
    if (!bestStraight) {
      ctl.stats.leadShots += 1
      ctl.stats.leadProbSum += bestProb
      ctl.leadPending = true
    }
  }
  return true
}

export function laneHasEnemy(
  _ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemies: readonly Tank[],
  maxAlong = 16,
): boolean {
  const pc = centerCell(player)
  const v = DIR_VECTORS[dir]
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const ec = centerCell(e)
    const dc = ec.col - pc.col
    const dr = ec.row - pc.row
    const along = v.dx !== 0 ? dc * v.dx : dr * v.dy
    const across = v.dx !== 0 ? dr : dc
    if (along < 1 || along > maxAlong) continue
    if (across < -1 || across > 1) continue
    return true
  }
  return false
}

/**
 * `blockedShots` 归因（2026-12-13）：这一拍为什么没有射击解。
 * 五桶口径见 `GoalControllerStats.blockedNoLane` 注释；只做统计，不影响行为。
 */
export function classifyBlocked(ctl: GoalController, player: Tank, enemies: readonly Tank[]): void {
  let clear = 0
  let carve = 0
  let enemyInClear = false
  let enemyInCarve = false
  let baseBound = 0
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (baseInLine(ctl.world, player, dir)) {
      baseBound += 1
      continue
    }
    const m = muzzleOf(player, dir)
    const cls = shootClassAt(ctl.world, m.x, m.y, dir, player)
    if (cls === 'shoot') {
      clear += 1
      if (!enemyInClear && ctl.laneHasEnemy(player, dir, enemies)) enemyInClear = true
    } else if (cls === 'carve') {
      carve += 1
      if (!enemyInCarve && ctl.laneHasEnemy(player, dir, enemies)) enemyInCarve = true
    }
  }
  if (clear > 0) {
    if (enemyInClear) ctl.stats.blockedNoSolution += 1
    else {
      ctl.stats.blockedNoTarget += 1
      const fm = muzzleOf(player, player.dir)
      if (shootClassAt(ctl.world, fm.x, fm.y, player.dir, player) !== 'shoot')
        ctl.stats.blockedNoTargetFacingBlocked += 1
    }
    return
  }
  if (baseBound === AIM_DIRS.length) {
    ctl.stats.blockedBaseBound += 1
    return
  }
  if (carve > 0 && enemyInCarve) ctl.stats.blockedCarve += 1
  else ctl.stats.blockedNoLane += 1
}

/**
 * 敌人在 `t` 拍后的 2×2 足迹是否压在**不可站**地形上（砖/钢/水/基地，与 `TileMap.blocksTank`
 * 同口径；越界按钢算）。纯读、零 RNG。用于否证「穿过墙的提前量」：外推位置站不住 ⇒ 那一枪
 * 在物理上不可能成立（g46：顶行被边界顶住的最后一辆，177 发 1 中）。
 */
export function footprintBlocked(ctl: GoalController, enemy: Tank, t: number): boolean {
  const nx = enemy.x + enemy.vx * t
  const ny = enemy.y + enemy.vy * t
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + enemy.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + enemy.h - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const tile = ctl.world.tileMap.get(c, r)
      if (tile === 'brick' || tile === 'steel' || tile === 'water' || tile === 'base') return true
    }
  }
  return false
}

/**
 * 空闲时该朝哪条通行车道：优先「通的车道 + 带里有敌车」，否则通路最长的那一向；
 * 并列按 `AIM_DIRS` 顺序（朝北优先——人类 SHOOT 段 80.5% 朝北）。
 */
export function openLaneDir(
  ctl: GoalController,
  player: Tank,
  enemies: readonly Tank[],
): Direction | null {
  let best: Direction | null = null
  let bestScore = -1
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (baseInLine(ctl.world, player, dir)) continue
    const m = muzzleOf(player, dir)
    if (shootClassAt(ctl.world, m.x, m.y, dir, player) !== 'shoot') continue
    const score = (ctl.laneHasEnemy(player, dir, enemies) ? 1000 : 0) + ctl.clearRun(player, dir)
    if (score > bestScore) {
      bestScore = score
      best = dir
    }
  }
  return best
}

export function clearRun(ctl: GoalController, player: Tank, dir: Direction): number {
  const v = DIR_VECTORS[dir]
  const tc = tankCell(player)
  let n = 0
  for (let k = 2; k <= 24; k++) {
    const c = tc.col + v.dx * k
    const r = tc.row + v.dy * k
    if (c < 0 || r < 0 || c >= GRID || r >= GRID) break
    const t = ctl.world.tileMap.grid[r]![c]!
    if (t === 'brick' || t === 'steel' || t === 'base') break
    n += 1
  }
  return n
}

export function carveLaneDir(
  ctl: GoalController,
  player: Tank,
  enemies: readonly Tank[],
): Direction | null {
  const pc = centerCell(player)
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (baseInLine(ctl.world, player, dir)) continue
    const m = muzzleOf(player, dir)
    if (shootClassAt(ctl.world, m.x, m.y, dir, player) !== 'carve') continue
    const v = DIR_VECTORS[dir]
    for (let j = 0; j < enemies.length; j++) {
      const e = enemies[j]!
      const ec = centerCell(e)
      const dc = ec.col - pc.col
      const dr = ec.row - pc.row
      const along = v.dx !== 0 ? dc * v.dx : dr * v.dy
      const across = v.dx !== 0 ? dr : dc
      if (along < 2 || along > 14) continue
      if (across < -1 || across > 1) continue
      return dir
    }
  }
  return null
}

/**
 * 隔砖开火（人类「顺路拆墙开火线」）：朝向前方有敌人，但射线先撞砖 —— 崩掉那块砖
 * 就能打通射线。只认「整条走廊最多全是砖/空、且至少有一块砖」的情形；
 * 钢墙/基地挡住的不打（浪费弹槽）。
 */
export function breachWorthwhile(ctl: GoalController, player: Tank, dir: Direction): boolean {
  const w = ctl.world
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const v = DIR_VECTORS[dir]
  const vertical = dir === 'up' || dir === 'down'
  const maxPx = (OPFIRE_MAX_CELLS + 1) * CELL
  const enemies = ctl.liveEnemies()
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const fwd = vertical
      ? dir === 'down'
        ? ecy - pcy
        : pcy - ecy
      : dir === 'right'
        ? ecx - pcx
        : pcx - ecx
    const off = vertical ? Math.abs(ecx - pcx) : Math.abs(ecy - pcy)
    // 崩砖开线容许更宽的横向（砖墙有厚度，子弹擦着墙角也能穿）
    if (fwd <= 0 || fwd > maxPx || off > CELL * TURNFIRE_LATERAL_CELLS) continue
    // 沿射线每 4px 采样一次（子弹口径量级），统计遮挡
    let bricks = 0
    let bad = false
    const steps = Math.max(1, Math.ceil(fwd / 4))
    for (let s = 1; s <= steps; s++) {
      const t = (s / steps) * fwd
      const px = pcx + v.dx * t
      const py = pcy + v.dy * t
      if (px < 0 || px >= GRID * CELL || py < 0 || py >= GRID * CELL) {
        bad = true
        break
      }
      const tc = Math.floor(px / CELL)
      const tr = Math.floor(py / CELL)
      const ter = w.tileMap.get(tc, tr)
      if (ter === 'brick') {
        if (isProtectedBrickCell(w, tc, tr, player)) {
          bad = true
          break
        }
        bricks += 1
      } else if (ter === 'steel') {
        if (canBreakSteel(player) && !isProtectedSteelCell(w, tc, tr)) bricks += 1
        else {
          bad = true
          break
        }
      } else if (ter === 'base') {
        bad = true
        break
      }
    }
    if (!bad && bricks > 0) return true
  }
  return false
}

/**
 * 中路守位的「同一行横向火线」方向（用户口径 2026-12-29 hard-s08 问题 2 修正）：
 * 下方守位格被河流封死时，站位层（`baseColumnGuardCell`）先在与敌车**同一行**找横向
 * 火线格；玩家要尽快沿这条横线击杀该敌车，而不是干站或绕到敌车上方。这里给出开火方向：
 *  · 仅 `mid-lane-guard` 策略、且站位层确实走了 same-row 分支（`baseColumnGuardPick`
 *    的下方纵带扫描全不可达才会落到该分支）才生效；下方守位格可达时玩家该去敌车正下方
 *    纵向对枪，半路横着凿墙既挡不住纵向弹带又白耗冷却；
 *  · 目标取与 `tryMidLaneGuard` 同一口径（`midLaneDirectThreat → directBaseLaneThreat
 *    → midLaneBreachThreat`）；
 *  · 目标与玩家基本同一条横带（中心 y 差 ≤1 格），方向水平指向它；
 *  · 弹带要么已通（`shootClassAt === 'shoot'` 且这一发确实能命中该敌车），要么只隔可穿砖
 *    （`'carve'`，与 shootClassAt 同一 6px 弹带口径：首撞是可破砖且未碰基地/钢/保护砖）；
 *    不先打自家基地环墙。
 */
export function midLaneSameRowFireDir(ctl: GoalController, player: Tank): Direction | null {
  if (ctl.stanceSelector.state.lastStrategy !== 'mid-lane-guard') return null
  const threat =
    midLaneDirectThreat(ctl.world) ??
    directBaseLaneThreat(ctl.world) ??
    midLaneBreachThreat(ctl.world)
  if (!threat || !threat.alive || (threat.spawnTimer ?? 0) > 0) return null
  // 只认「同一行横向火线」这一守位分支（与站位层同一个纯函数判定，避免各判一套口径）。
  const pick = baseColumnGuardPick(ctl.world, player, threat)
  if (pick.tier !== 'same-row' || !pick.cell) return null
  // 只有已经走到同行站位所在行才横着开火；否则玩家在半路（如 row4 → 目标 row3）会被
  // 这个 hook 截停，站在错的弹带行上反复打砖/等冷却，永远上不到目标行（id=427 t1232）。
  if (((player.y / CELL) | 0) !== pick.cell.row) return null
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = threat.x + threat.w / 2
  const ecy = threat.y + threat.h / 2
  // 同一横带：横向距离要明显大于纵向偏差，且纵向偏差不超过 1 格（子弹带宽 6px + 车身 32px）。
  if (Math.abs(ecx - pcx) <= Math.abs(ecy - pcy) || Math.abs(ecy - pcy) > CELL) return null
  // 横向距离上限与 carveLaneDir 同口径（14 格）：隔着整张图凿墙不是清火线。
  if (Math.abs(ecx - pcx) > 14 * CELL) return null
  const dir: Direction = ecx >= pcx ? 'right' : 'left'
  if (baseInLine(ctl.world, player, dir)) return null
  const m = muzzleOf(player, dir)
  const cls = shootClassAt(ctl.world, m.x, m.y, dir, player)
  if (cls === 'carve') {
    // 口径必须与 shootClassAt 相同（6px 弹带）：旧实现在此处调 breachWorthwhile 的
    // 1px 中心射线，玩家中心压在格边界时中心射线落入空行、弹带却压在砖上 ⇒ 永不
    // 开火（hard-s08 Riverbed id=427 t1244 y=64）。'carve' 已保证首撞是可破砖且
    // 未碰基地/钢/保护砖，敌车又在这条横带上，直接凿穿即可。
    return dir
  }
  // 已凿通/本就通的横线：这一发必须真能命中该敌车（冻结或匀速解），否则不放空枪。
  if (cls === 'shoot') {
    if (!(player.bulletSpeed > 0)) return null
    if (
      predictHitTick(ctl.world, player, player.bulletSpeed, threat, dir, true) < 0 &&
      predictHitTick(ctl.world, player, player.bulletSpeed, threat, dir, false) < 0
    ) {
      return null
    }
    return dir
  }
  return null
}

export function committedShotCanHit(ctl: GoalController, player: Tank, dir: Direction): boolean {
  if (!(player.bulletSpeed > 0)) return false
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
    // 直行顺路枪保持旧口径（g165 赶路前向枪）；只有转弯开火受 2026-12-22 口径收紧。
    if (
      dir === player.dir &&
      (predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, true) >= 0 ||
        predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, false) >= 0)
    ) {
      return true
    }
    // 用户口径 2026-12-22：转弯开火要按弹速+敌速能命中；frozen 只放行敌人位移≤8px，
    // 不再放行 0.3 概率的 frozen 兜底枪。
    const frozen = predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, true)
    if (frozen >= 0) {
      let evx = e.vx
      let evy = e.vy
      if (Math.hypot(evx, evy) < 0.05 && e.moving) {
        const ev = DIR_VECTORS[e.dir]
        evx = ev.dx * e.speed
        evy = ev.dy * e.speed
      }
      if (Math.hypot(evx, evy) * frozen <= FROZEN_SAFE_PX) return true
    }
    let evx = e.vx
    let evy = e.vy
    if (Math.hypot(evx, evy) < 0.05 && e.moving) {
      const ev = DIR_VECTORS[e.dir]
      evx = ev.dx * e.speed
      evy = ev.dy * e.speed
    }
    if (predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, false, 0, evx, evy) >= 0) {
      return true
    }
  }
  return false
}

/**
 * 一路直行/入列追击期的前向枪：只对**指定目标**验证沿 `dir` 是否有射击解（不转头、不停步，
 * 也不允许把这一发打给途中其它无威胁敌车 —— g11 0:26）。
 */
export function forwardShotHitsTarget(
  ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemy: Tank,
): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy' || (enemy.spawnTimer ?? 0) > 0) return false
  if (!(player.bulletSpeed > 0)) return false
  if (baseInLine(ctl.world, player, dir)) return false
  return (
    predictHitTick(ctl.world, player, player.bulletSpeed, enemy, dir, true) >= 0 ||
    predictHitTick(ctl.world, player, player.bulletSpeed, enemy, dir, false) >= 0
  )
}

/**
 * 对齐验证：把「沿 dir 对齐到列/行边界」之后的虚拟位置，对 4 个方向试一次拦截解。
 * 只服务「按目标列/行对齐」这条激进分支（站位格分支已由 `pickStance` 保证能打）。
 */
export function alignedShotExists(
  ctl: GoalController,
  player: Tank,
  target: Tank,
  dir: Direction,
  alignedGhost = false,
): boolean {
  const col = Math.floor(player.x / CELL)
  const row = Math.floor(player.y / CELL)
  const nx = dir === 'left' ? col * CELL : dir === 'right' ? (col + 1) * CELL : player.x
  const ny = dir === 'up' ? row * CELL : dir === 'down' ? (row + 1) * CELL : player.y
  // 对齐后的假想车体：自伤基地判定必须用对齐后的像素位置（旧版用对齐前位置，玩家贴在
  // 底边/环墙附近时 right 会被误判成打自家基地 ⇒ 对齐验证恒 false ⇒ 原地发呆，g196 0:02）。
  // 只在「移动目标放宽对齐」路径启用（`alignedGhost`）：静止目标路径保持旧口径，
  // 避免改变既有对齐判定（满池 2100 验证：全量启用会与南下回防门组合出 1 局翻负）。
  const ghost = { x: nx, y: ny, w: player.w, h: player.h, id: player.id } as Tank
  const probe = alignedGhost ? ghost : player
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const d = AIM_DIRS[i]!
    if (baseInLine(ctl.world, probe, d)) continue
    if (
      predictHitTickAt(
        ctl.world,
        nx,
        ny,
        player.w,
        player.h,
        player.bulletSpeed,
        target,
        d,
        false,
      ) >= 0
    )
      return true
  }
  return false
}

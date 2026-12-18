import { type Direction } from '../../../constants'
import { type RoutePoint } from '../../route-predict'
import { BASE_POS } from '../../../constants'
import { shotSolutionAt } from '../aim'
import { GRID } from '../../../constants'
import { routePosAt } from '../../route-predict'
import { shotSpawnAtY } from '../shot-model'
import { BULLET } from '../../../constants'
import { shotSpawnAtX } from '../shot-model'
import { ROUTE_PREDICT_STEPS } from '../tuning'
import { predictRoute } from '../../route-predict'
import { FACE_WAIT_BREAK_TICKS } from '../tuning'
import { STANCE_HOLD_NEAR } from '../tuning'
import { looseShotDir } from '../lead'
import { hitFaceScore } from '../aim'
import { centerCell } from '../grid'
import { hitAfterSpawnInvuln } from '../aim'
import { ROUTE_SHOT_PROB } from '../tuning'
import { FROZEN_SAFE_PX } from '../tuning'
import { predictHitTickAt } from '../shot-model'
import { SOUTH_CHASE_MIN_DIST } from '../defend-threat'
import { southLanePriorityThreat } from '../defend-threat'
import { GOAL_ATTACK } from '../types'
import { GOAL_SHOOT } from '../types'
import { baseOrRingInLine } from '../grid'
import { bottomRowLaneThreat } from '../defend-threat'
import { laneAhead } from '../seal'
import { leadProbability } from '../lead'
import { AIM_PREDICT_MAX_TICKS } from '../tuning'
import { AIM_HORIZON_TICKS } from '../tuning'
import { TURNFIRE_COOLDOWN_TICKS } from '../tuning'
import { TURNFIRE_HOLD_TICKS } from '../tuning'
import { SLACK_COMBAT_TICKS } from '../tuning'
import { turnWillCommit } from '../../../utils/turn-gate'
import { AIM_DIRS } from '../tuning'
import { isDefendThreat } from '../defend-threat'
import { tankBlockingStep } from '../grid'
import { stepStatus } from '../grid'
import { TURNFIRE_MIN_PATH_CELLS } from '../tuning'
import { ROUTE_CLEAR_BONUS } from '../tuning'
import { shotSolution } from '../aim'
import { TURNFIRE_LATERAL_CELLS } from '../tuning'
import { nextShotSpeed } from '../shot-model'
import { ROUTE_CLEAR_CELLS } from '../tuning'
import { DIR_VECTORS } from '../../../utils/direction'
import { tankCell } from '../grid'
import { predictHitTick } from '../shot-model'
import { OPFIRE_LATERAL_CELLS } from '../tuning'
import { OPFIRE_MAX_CELLS } from '../tuning'
import type { Cell } from '../../../utils/pathfind'
import { GOAL_HUNT } from '../types'
import { fireReady } from '../aim'
import { blindShotScore } from '../lead'
import { CELL } from '../../../constants'
import { shootClassAt } from '../lead'
import { muzzleOf } from '../lead'
import { baseInLine } from '../grid'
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
  const lane = shootClassAt(ctl.world, m.x, m.y, dir)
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
  // HUNT 压走廊（`huntSpray`，A/B，缺省关 —— **实测否决**）：朝向车道通、枪已就绪 ⇒
  // 带内没有敌车也扣扳机。提出时以为「人类开火拍 42.9% = 就绪即打」，A/B 否证：
  // 开火拍只 24.9%→27.5%，子弹 +54%、空枪（未命中）174→950、击敌率 74.5%→45.9%、
  // 胜 194→192 —— 那个 42.9% 是**按住扳机**的电平读数（见 `types.ts` 注释）。
  if (ctl.huntSpray && ctl.world.state === 'playing' && fireReady(ctl.world, player)) {
    const g = ctl.goals[ctl.goalIdx]
    if (g && g.type === GOAL_HUNT) {
      ctl.opfireFired = true
      return true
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
    if (shootClassAt(world, mz.x, mz.y, dir) !== 'shoot') continue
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
    if (shootClassAt(ctl.world, mz.x, mz.y, dir) !== 'shoot') return null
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
    if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') continue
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
    shootClassAt(ctl.world, muzzleOf(player, dir).x, muzzleOf(player, dir).y, dir) === 'shoot' &&
    ctl.sideShotProb(player, enemies, dir) >= ctl.turnFireMinProb &&
    !ctl.dodgedShotHitsBase(player, dir)
  ) {
    ctl.firing = true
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
  if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') return 0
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
): { dir: Direction; d: number } | null {
  let best: { dir: Direction; d: number } | null = null
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    const d = ctl.crossWaitFor(player, enemies, dir)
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
): number {
  const m = muzzleOf(player, dir)
  if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') return 0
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

export function tryDirectFire(ctl: GoalController, player: Tank, goalType: number): boolean {
  if (goalType !== GOAL_SHOOT && goalType !== GOAL_HUNT && goalType !== GOAL_ATTACK) return false
  const tracked =
    ctl.trackedId === null ? undefined : ctl.world.allTanks.find((t) => t.id === ctl.trackedId)

  const bv = nextShotSpeed(ctl.world, player)
  let bestDir: Direction | null = null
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
  // 用户 13:37 口径：tracked 是基地威胁 ⇒ 一直朝它开火直到死，不切去打别的车
  // （`hunt-g125` 里 855 残血 45 后 97 拍里 exec 朝别处开了 2 枪，就是被别的车抢走了解）。
  const lockedBaseThreat =
    ctl.baseThreatLock && goalType === GOAL_HUNT && tracked && isDefendThreat(ctl.world, tracked)
  // 追击南下直射威胁期间「绝不转头开火」：非跟踪/非基地威胁车只允许沿当前炮口朝向
  // 前向开火（预判解仍走完整误差/提前量模型），禁止为它转向。
  const southNoTurn =
    goalType === GOAL_HUNT &&
    // 冰冻期敌人不动、无时间压力：赶路去高优先级目标期间允许转头顺手击杀其它冻住的车。
    ctl.world.freezeTimer <= 0 &&
    tracked !== undefined &&
    tracked.alive &&
    southLanePriorityThreat(ctl.world, tracked) &&
    ctl.playerEnemyDist(player, tracked) >= SOUTH_CHASE_MIN_DIST
  const noTurnEnemy = (enemy: Tank): boolean =>
    southNoTurn &&
    (tracked === undefined || enemy.id !== tracked.id) &&
    !isDefendThreat(ctl.world, enemy)
  // 基地前瞻威胁锁定（`huntBaseAheadLock`）：有车快架到基地射界 ⇒ 这一枪只考虑它。
  // 不然还会按 face/tick 挑别的车（g125 里 855 残血 45 时 exec 转头去打下降中的 1084）。
  const aheadThreat = ctl.huntBaseAheadLock && goalType === GOAL_HUNT ? ctl.baseAheadThreat() : null
  if (aheadThreat) {
    targets.length = 0
    targets.push(aheadThreat)
  }
  // DEFEND 南下回防底行威胁期间不为无基地威胁的敌人转头（用户 2026-12-17，g19 回放）：
  // 回防路上 `huntAnyTarget` 会把北/侧方无威胁敌车也塞进 targets，玩家于是掉头停步打它
  // （k=190/239/287 三次回头），回防被拖慢、基地/环墙接连挨打。
  // 只禁“转头”且只限底行威胁的南下赶路：全 DEFEND 范围全禁 -54 胜、仅禁转头 -22 胜。
  const defendTravel =
    ctl.world.freezeTimer <= 0 &&
    ctl.defendingBottomRowTravel(player, tracked?.alive ? tracked : undefined)
  const travelDir = defendTravel ? ctl.travelDirOf(player) : null
  // SHOOT「见到谁打谁」；HUNT 由 `huntAnyTarget` 开关控制（A/B，缺省只打跟踪目标）。
  if (
    !aheadThreat &&
    !lockedBaseThreat &&
    (goalType === GOAL_SHOOT || (goalType === GOAL_HUNT && ctl.huntAnyTarget))
  ) {
    for (const t of ctl.world.allTanks) {
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      if (tracked && t.id === tracked.id) continue
      targets.push(t)
    }
  }
  if (targets.length === 0) return false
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
    const forwardOnly =
      defendTravel && (!tracked || enemy.id !== tracked.id) && !isDefendThreat(ctl.world, enemy)
    const noTurn = noTurnEnemy(enemy)
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(ctl.world, player, dir)) continue
      if (forwardOnly && dir !== travelDir) continue
      if (noTurn && dir !== player.dir) continue
      // 冰期转向拍引擎会把垂直轴 snap 到 16 倍数（SimulationCombat.updateMovement）：
      // 用 snap 后的假想车体位置判命中，避免「原地算有解、一转向被 snap 进砖列」浪费冷却。
      let sx = player.x
      let sy = player.y
      if (ctl.world.freezeTimer > 0) {
        if (dir === 'up' || dir === 'down') sx = Math.round(player.x / CELL) * CELL
        else sy = Math.round(player.y / CELL) * CELL
      }
      // 统一弹道模型（`shot-model`）：真实炮口出生点 + 6px 弹丸 AABB + 先地形后坦克。
      // 冻结解（把敌人当静止目标）优先；否则匀速外推解。
      const frozen = predictHitTickAt(ctl.world, sx, sy, player.w, player.h, bv, enemy, dir, true)
      const live = predictHitTickAt(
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
      // 「当面命中」只有敌人位移 ≤ FROZEN_SAFE_PX 时才安全：子弹飞到前敌人已走出命中框时，
      // 冻结解会打空（人类 80.1% 的瞄准命中率靠的是提前量）。
      const speed = eSpeed
      const frozenSafe = frozen >= 0 && speed * frozen <= FROZEN_SAFE_PX
      let tick = -1
      let straight = false
      let prob = 0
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
        if (ctl.dodgedShotHitsBase(player, dir, enemy)) continue
        // 敌人会走出冻结框、又没有匀速解：仍按当面打（低概率），不白丢这一拍。
        tick = frozen
        prob = 0.3
      } else if (ctl.shootRoutePredict) {
        if (ctl.dodgedShotHitsBase(player, dir, enemy)) continue
        // **寻路预射**：匀速直线完全无解时，按敌方自己的贪心路线算「它拐进我火线那一拍」。
        // 这是 x202 里「模型无解」那 3,867 发（命中 13.9%，人类同几何 30.2%）的补丁：
        // 人类打的是「这辆车会拐进来」，不是「它现在在哪」。
        const pt = ctl.routeShotTick(player, enemy, dir)
        if (pt < 0 || pt > ctl.routeMaxFlight) continue
        tick = pt
        prob = ROUTE_SHOT_PROB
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
      // 开火时机门（A/B）：远距离 + 主要横向移动 + 不是当面必中 ⇒ 这一枪不打（等它转成沿线走）。
      if (ctl.shootFireTiming && !frozenSafe) {
        const v = DIR_VECTORS[dir]
        const ec2 = centerCell(enemy)
        const pc2 = centerCell(player)
        const alongCells = Math.abs(v.dx !== 0 ? ec2.col - pc2.col : ec2.row - pc2.row)
        // 要求「朝我这边走」（沿向速度指向我），不只是「不横穿」：远距离外推对
        // 转身/背离的目标误差最大，5–8 格实测 53% vs 人类 70%+。
        const alongVel = v.dx !== 0 ? enemy.vx * v.dx : enemy.vy * v.dy
        if (alongCells > 4 && alongVel > -speed * 0.7) continue
      }
      const face = hitFaceScore(player, enemy, dir)
      // 用户 2026-12-12 口径「残血一发就死 / 正威胁基地优先级更高」：目标价值乘进命中概率。
      // 旧口径只按 prob/face/tick 排序 ⇒ 在同一段里把三辆厚血车各打掉 105 血、一辆都没杀死
      // （`hunt-g143-t5084` exec hits 5 kills 0，人类 hits 4 kills 1）。
      const worth = ctl.huntFireWorth
        ? (enemy.hp <= player.damage ? 2 : 1) +
          (() => {
            const lane = laneAhead(ctl.world, enemy)
            return lane === 'base' || lane === 'ring' ? 2 : 0
          })()
        : ctl.huntFinishW > 1 && enemy.hp <= player.damage
          ? ctl.huntFinishW
          : 1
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
      }
    }
  }
  if (bestDir && goalType === GOAL_SHOOT && ctl.shootFireMaxCells > 0) {
    const cells = (bestTick * player.bulletSpeed) / CELL
    if (cells > ctl.shootFireMaxCells) bestDir = null
  }
  if (!bestDir) {
    // 横穿时机：现在无解，但敌人 d 拍后会横穿当前射线，且 d 拍后这一枪真有解
    // ⇒ 主动持火，不把这一发换成低概率盲射。
    // `huntWait`（2026-12-11）：把 SHOOT 的「横穿时机」借给 HUNT —— 此刻无解时，
    // 若敌人再走几拍就会横穿**我已有射击解的那条射线**，就站住等它进线，而不是推进贴身。
    // 与已被否决的 `laneWait` 区别：判据要求 `shootClassAt(muzzle) === 'shoot'`（线已经通），
    // 且 `shot-model`（delay=d）证明「等 d 拍再打真有解」，不是笼统的「在开阔地等」。
    const waitOk =
      goalType === GOAL_SHOOT || (goalType === GOAL_HUNT && (ctl.huntWait || ctl.soloHuntActive()))
    if (waitOk && ctl.crossWait && fireReady(ctl.world, player)) {
      const waitTargets = defendTravel
        ? targets.filter(
            (t) => (tracked !== undefined && t.id === tracked.id) || isDefendThreat(ctl.world, t),
          )
        : targets
      const best = ctl.crossWaitBest(player, waitTargets)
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
    if (
      (goalType === GOAL_SHOOT && ctl.shootLoose) ||
      (goalType === GOAL_HUNT && (ctl.huntLoose || ctl.shielded(player)))
    ) {
      for (const enemy of targets) {
        // 出生无敌期不打「差半格」的松枪：没有精确命中拍可校验，等落地后再打。
        if ((enemy.spawnTimer ?? 0) > 0) continue
        const forwardOnly =
          defendTravel && (!tracked || enemy.id !== tracked.id) && !isDefendThreat(ctl.world, enemy)
        const loose = looseShotDir(ctl.world, player, enemy, ctl.shootLooseCells)
        if (
          loose &&
          (!forwardOnly || loose.dir === travelDir) &&
          !(noTurnEnemy(enemy) && loose.dir !== player.dir) &&
          !baseInLine(ctl.world, player, loose.dir) &&
          !ctl.dodgedShotHitsBase(player, loose.dir, enemy)
        ) {
          bestDir = loose.dir
          bestStraight = false
          bestProb = loose.prob
          bestScore = 0
          bestTick = Infinity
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
    const walkTicks = stanceDist * (CELL / Math.max(0.5, player.speed))
    const waitForBetterFace =
      stanceDist > 0 &&
      stanceDist <= STANCE_HOLD_NEAR &&
      ctl.stanceFace > bestScore &&
      // `huntFaceEta`（A/B）：现在这一枪是**短枪**（≤12 拍）而走位更慢时，先打这一枪。
      // 只放行短枪 —— 裸版「有解就打」会把 26 拍追尾枪也放出去，实测基地被拆 9→12。
      (!ctl.huntFaceEta ||
        !Number.isFinite(bestTick) ||
        !(bestTick <= 12 && walkTicks > bestTick + 4))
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

  ctl.noSolRun = 0
  // 引擎在「本拍请求的转向被拒」时会回退朝向并**取消玩家的开火**
  // （`SimulationCombat.applyTurnCooldown`：`!turnAccepted && isPlayer ⇒ return`）。
  // HUNT 的 `forceMove(bestDir)` 绕过了方向保持闸 ⇒ 23 拍里 9 拍 `firing=1` 却零子弹
  // （2026-12-12 g125 逐拍；g97 1 拍）。这里先确认转向能提交：不能提交就只请求转向
  // （走 `setMove` 的 deferTurn），把这一枪留到下一拍，不白吞。
  if (
    ctl.huntTurnGate &&
    ctl.baseCritical(tracked) &&
    player.dir !== bestDir &&
    !turnWillCommit(ctl.world, player, bestDir)
  ) {
    // 当前朝向有解 ⇒ 打当前朝向（不转），把这一枪用掉；没解才只转向。
    // `g125` t=326–331 正是这样：855 在右侧 5 格有 22 拍解，但 bestDir 是上方另一辆车，
    // 转向冷却未过 ⇒ 旧口径 `firing=1` 零子弹，855 溜过去拆家。
    let altTick = -1
    let altProb = 0
    if (!baseInLine(ctl.world, player, player.dir)) {
      for (let ti = 0; ti < targets.length; ti++) {
        const sol = shotSolution(
          ctl.world,
          player,
          nextShotSpeed(ctl.world, player),
          targets[ti]!,
          player.dir,
        )
        if (
          !sol ||
          ctl.dodgedShotHitsBase(player, player.dir, targets[ti]!) ||
          !hitAfterSpawnInvuln(targets[ti]!, sol.tick)
        )
          continue
        if (altTick < 0 || sol.tick < altTick) {
          altTick = sol.tick
          altProb = sol.prob
        }
      }
    }
    if (altTick >= 0 && altProb > 0) {
      bestDir = player.dir
      bestTick = altTick
      bestProb = altProb
      bestStraight = false
      bestScore = 0
    } else {
      ctl.setMove(bestDir)
      return true
    }
  }
  const ready = fireReady(ctl.world, player)
  if (goalType === GOAL_HUNT && !ready) {
    // 冷却期「已对准就站定等这一枪」（`huntHoldAim`，A/B 缺省关）：`bestDir` 已通过命中概率/
    // 站位筛选 ⇒ 这一枪迟早打得出；当前朝向也已对准 ⇒ 站定，比继续跑位少挨打
    // （x185 hunt1 逐拍：两臂距离分布相同，差异全在移动占比 78% vs 50%）。
    if (ctl.huntHoldAim && bestDir && player.dir === bestDir) {
      ctl.setDraftMoveDir(null)
      ctl.survivalState.heldDir = null
      ctl.survivalState.heldTicks = 0
      return true
    }
    return false
  }
  if (player.dir === bestDir) {
    // 沿火线推进（`fireAdvance`，A/B 缺省关）：这一枪的朝向就是路径首步 ⇒ 边走边打，
    // 不原地停车（用户 2026-12-12：开火时沿火线向下一个敌人/道具靠近）。
    if (
      ctl.fireAdvance &&
      goalType === GOAL_HUNT &&
      ctl.path.length > 0 &&
      ctl.path[0] === bestDir &&
      stepStatus(ctl.world, player, bestDir) === 'free' &&
      !tankBlockingStep(ctl.world, player, bestDir)
    ) {
      ctl.setMove(bestDir)
    } else {
      ctl.setDraftMoveDir(null)
      ctl.survivalState.heldDir = null
      ctl.survivalState.heldTicks = 0
    }
  } else {
    ctl.forceMove(bestDir)
  }
  ctl.firing = true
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

/**
 * **入口预射**：敌车横向距离 2–5 格、正朝我车道走，且「进带拍 d」与
 * 「弹飞到该列拍 t」相差 ≤2 —— 子弹正好在它进口的瞬间到达。
 */
export function preFireEntry(
  _ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemies: readonly Tank[],
): boolean {
  const tc = tankCell(player)
  const v = DIR_VECTORS[dir]
  const bv = Math.max(0.5, player.bulletSpeed)
  for (const e of enemies) {
    const ec = Math.floor((e.x + e.w / 2) / 16)
    const er = Math.floor((e.y + e.h / 2) / 16)
    const along = v.dx !== 0 ? (ec - tc.col) * v.dx : (er - tc.row) * v.dy
    const across = v.dx !== 0 ? er - tc.row : ec - tc.col
    if (along < 3 || along > 16) continue
    const av = Math.abs(v.dx !== 0 ? (e.vy ?? 0) : (e.vx ?? 0))
    if (av < 0.2) continue
    const dist = Math.abs(across) - 1
    if (dist < 1 || dist > 5) continue
    const toward = across * (v.dx !== 0 ? (e.vy ?? 0) : (e.vx ?? 0))
    if (toward >= 0) continue
    const enterTicks = (dist * CELL) / av
    const travelTicks = (along * CELL) / bv
    if (Math.abs(enterTicks - travelTicks) <= 2) return true
  }
  return false
}

/**
 * 敌车是否会在 `lead` 拍内**进入**我这条车道带（现在还不在带里，但正朝带里走）。
 * 用速度外推：沿向距离 `along` 是负的（在身后/侧后）或大于 1（在前面），
 * 逐拍推进 `lead` 次看它会不会落进 [-1, 1] 的横向带里。
 */
export function enemyEnteringSoon(
  _ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemies: readonly Tank[],
  lead: number,
): boolean {
  if (lead <= 0) return false
  const tc = tankCell(player)
  const v = DIR_VECTORS[dir]
  const bv = Math.max(0.5, player.bulletSpeed)
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const ec0 = centerCell(e)
    const along0 = v.dx !== 0 ? (ec0.col - tc.col) * v.dx : (ec0.row - tc.row) * v.dy
    const across0 = v.dx !== 0 ? ec0.row - tc.row : ec0.col - tc.col
    if (along0 < 1 || along0 > 16) continue
    // 精确对位：找「它第一次进入我车道带」的拍 d，以及子弹飞到那一刻位置的拍 t，
    // 只有 |d − t| ≤ 2 才开火（进带后 ≤2 拍内弹到）——「进带即开」会把枪全废在带口。
    if (Math.abs(across0) > 3) continue
    for (let d = 1; d <= lead; d++) {
      const xx = e.x + (e.vx ?? 0) * d
      const yy = e.y + (e.vy ?? 0) * d
      const c2 = Math.floor((xx + e.w / 2) / CELL)
      const r2 = Math.floor((yy + e.h / 2) / CELL)
      const a2 = v.dx !== 0 ? (c2 - tc.col) * v.dx : (r2 - tc.row) * v.dy
      const cr2 = v.dx !== 0 ? r2 - tc.row : c2 - tc.col
      if (a2 < 1 || a2 > 16 || cr2 < -1 || cr2 > 1) continue
      const travel = (a2 * CELL) / bv
      if (Math.abs(d - travel) <= 2) return true
      break
    }
  }
  return false
}

/**
 * 四个方向里，「最近敌车横向最贴」且车道通（不先撞砖、不朝基地）的那个方向。
 * 只返回横向 ≤ 3 格（半个车宽 + 1 格）的方向；都够不着 ⇒ null。
 */
export function nearestLaneDir(
  ctl: GoalController,
  player: Tank,
  enemies: readonly Tank[],
): Direction | null {
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  let bestDir: Direction | null = null
  let bestLat = 3.5 * CELL
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (baseInLine(ctl.world, player, dir)) continue
    const m = muzzleOf(player, dir)
    if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') continue
    const v = DIR_VECTORS[dir]
    for (let j = 0; j < enemies.length; j++) {
      const e = enemies[j]!
      const ecx = e.x + e.w / 2
      const ecy = e.y + e.h / 2
      const along = v.dx !== 0 ? (ecx - pcx) * v.dx : (ecy - pcy) * v.dy
      if (along < 1 || along > 20 * CELL) continue
      const lat = Math.abs(v.dx !== 0 ? ecy - pcy : ecx - pcx) - (v.dx !== 0 ? e.h : e.w) / 2
      if (lat < bestLat) {
        bestLat = lat
        bestDir = dir
      }
    }
  }
  return bestDir
}

export function routeOf(ctl: GoalController, enemy: Tank): RoutePoint[] {
  const cell = tankCell(enemy).col + 25 * tankCell(enemy).row
  const tx = enemy.aiState ? enemy.aiState.targetX : -1
  const ty = enemy.aiState ? enemy.aiState.targetY : -1
  const hit = ctl.routeCache.get(enemy.id)
  if (hit && hit.cell === cell && hit.tx === tx && hit.ty === ty) return hit.path
  const path = predictRoute(ctl.world, enemy, ROUTE_PREDICT_STEPS)
  ctl.routeCache.set(enemy.id, { cell, tx, ty, path })
  return path
}

/**
 * **寻路预射**（`shootRoutePredict`）：匀速直线无解时，按敌方自己的路线（`route-predict`）
 * 算「这一枪能不能在它拐进我火线的那一拍到达」。
 *
 * 做法：先用「到它当前中心」的直线飞行拍取路线上的位置，再拿这个位置当合成目标交给
 * `shot-model`（地形/弹速口径完全复用），用返回的拍迭代两次（不动点）。
 * 迭代不收敛 / 路线出界 ⇒ -1（不猜）。
 */
export function routeShotTick(
  ctl: GoalController,
  player: Tank,
  enemy: Tank,
  dir: Direction,
): number {
  const path = ctl.routeOf(enemy)
  if (path.length === 0) return -1
  const sx = shotSpawnAtX(player.x, player.w, dir) + BULLET / 2
  const sy = shotSpawnAtY(player.y, player.h, dir) + BULLET / 2
  const bv = player.bulletSpeed
  if (!(bv > 0)) return -1
  if (!ctl.ghost) ctl.ghost = { ...enemy }
  const g = ctl.ghost
  g.w = enemy.w
  g.h = enemy.h
  let t = Math.hypot(enemy.x + enemy.w / 2 - sx, enemy.y + enemy.h / 2 - sy) / bv
  for (let i = 0; i < 3; i++) {
    const p = routePosAt(path, t)
    if (!p) return -1
    g.x = p.x - enemy.w / 2
    g.y = p.y - enemy.h / 2
    g.vx = p.vx
    g.vy = p.vy
    const hit = predictHitTick(ctl.world, player, bv, g, dir, false)
    if (hit < 0) return -1
    if (Math.abs(hit - t) <= 1.5) return hit
    t = hit
  }
  return -1
}

/**
 * **预测车道**（`shootRouteFace`）：按敌方路线算「哪条车道最先会进车」，用来在没有射击解时
 * 把炮口提前摆过去，而不是朝墙站着等。
 *
 * 与 `routeShotTick` 的分工：那个是「赌一枪」（要花冷却、命中率低，实测不划算），
 * 这个是**不花冷却的朝向选择**——车真进车道时直线解就成立，再按正常路径开火。
 */
export function routeLaneDir(
  ctl: GoalController,
  player: Tank,
  enemies: readonly Tank[],
): Direction | null {
  const tc = tankCell(player)
  let best: Direction | null = null
  let bestTick = Infinity
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const path = ctl.routeOf(e)
    if (path.length === 0) continue
    for (let k = 0; k < path.length; k++) {
      const p = path[k]!
      const col = Math.floor(p.x / CELL)
      const row = Math.floor(p.y / CELL)
      // 这一格落在我哪条火线带里（±1 格 = 2×2 车身）
      let dir: Direction | null = null
      let dist = 0
      if (Math.abs(row - tc.row) <= 1 && Math.abs(col - tc.col) > 1) {
        dir = col > tc.col ? 'right' : 'left'
        dist = Math.abs(col - tc.col)
      } else if (Math.abs(col - tc.col) <= 1 && Math.abs(row - tc.row) > 1) {
        dir = row > tc.row ? 'down' : 'up'
        dist = Math.abs(row - tc.row)
      }
      if (!dir || dist < 2 || dist > 16) continue
      if (baseInLine(ctl.world, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') continue
      if (p.tick < bestTick) {
        bestTick = p.tick
        best = dir
      }
      break // 这辆车的第一个交会点就是它
    }
  }
  return best
}

/**
 * 前方车道的**横向** `cells` 格内有没有敌车（`shootSprayNear` 的判据）。
 * 与 `laneTargetAlong` 同口径：沿向 1–20 格、横向按车身半宽 + `cells` 格算。
 */
export function nearLaneEnemy(
  _ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemies: readonly Tank[],
  cells: number,
): boolean {
  const v = DIR_VECTORS[dir]
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const lim = cells * CELL
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const along = v.dx !== 0 ? (ecx - pcx) * v.dx : (ecy - pcy) * v.dy
    if (along < 1 || along > 20 * CELL) continue
    const perp = Math.abs(v.dx !== 0 ? ecy - pcy : ecx - pcx)
    const halfBody = (v.dx !== 0 ? e.h : e.w) / 2
    if (perp - halfBody <= lim) return true
  }
  return false
}

/**
 * **开火唯一出口门**：① 敌车此刻就在带内、≤`shootFireGateCells` 格、射线通（不外推）；
 * 或 ② 飞行 ≤`shootFireGateTicks` 拍的解。阈值由人类录像定（开火距离 p90 15 / p95 17）。
 * 目的是掐掉「预测它会横穿、它转走了」那一类空枪（实测占空枪 78%）。
 */
export function fireGate(
  ctl: GoalController,
  player: Tank,
  dir: Direction,
  enemies: readonly Tank[],
): boolean {
  if (baseInLine(ctl.world, player, dir)) return false
  // 人类口径（x202）：1286 发里 **0 发** 打横穿 / 背离的车。所以带内的车也只在「迎面或静止」时开火。
  const approaching = (e: Tank, v: { dx: number; dy: number }): boolean => {
    const alongV = v.dx !== 0 ? (e.vx ?? 0) * v.dx : (e.vy ?? 0) * v.dy
    const acrossV = v.dx !== 0 ? (e.vy ?? 0) : (e.vx ?? 0)
    if (Math.hypot(e.vx ?? 0, e.vy ?? 0) < 0.1) return true
    return alongV <= 0 && Math.abs(acrossV) <= Math.abs(alongV) * 1.5
  }
  const tc = tankCell(player)
  const v = DIR_VECTORS[dir]
  const m = muzzleOf(player, dir)
  const clear = shootClassAt(ctl.world, m.x, m.y, dir) === 'shoot'
  if (clear) {
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ec = centerCell(e)
      const along = v.dx !== 0 ? (ec.col - tc.col) * v.dx : (ec.row - tc.row) * v.dy
      const across = v.dx !== 0 ? ec.row - tc.row : ec.col - tc.col
      const maxC = ctl.shootFireGateCells > 0 ? ctl.shootFireGateCells : 99
      if (along >= 1 && along <= maxC && across >= -1 && across <= 1 && approaching(e, v))
        return true
    }
  }
  // ② 短飞行精确解（敌人 10 拍内来不及转向）
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    if (!approaching(e, DIR_VECTORS[dir])) continue
    const tick = predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, false)
    if (tick >= 0 && (ctl.shootFireGateTicks <= 0 || tick <= ctl.shootFireGateTicks)) return true
  }
  return false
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
    const cls = shootClassAt(ctl.world, m.x, m.y, dir)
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
      if (shootClassAt(ctl.world, fm.x, fm.y, player.dir) !== 'shoot')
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
    if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') continue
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
    if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'carve') continue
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
      const ter = w.tileMap.get(Math.floor(px / CELL), Math.floor(py / CELL))
      if (ter === 'brick') bricks += 1
      else if (ter === 'steel' || ter === 'base') {
        bad = true
        break
      }
    }
    if (!bad && bricks > 0) return true
  }
  return false
}

export function committedShotCanHit(ctl: GoalController, player: Tank, dir: Direction): boolean {
  if (!(player.bulletSpeed > 0)) return false
  const tanks = ctl.world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
    if (
      predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, true) >= 0 ||
      predictHitTick(ctl.world, player, player.bulletSpeed, e, dir, false) >= 0
    ) {
      return true
    }
  }
  return false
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
): boolean {
  const col = Math.floor(player.x / CELL)
  const row = Math.floor(player.y / CELL)
  const nx = dir === 'left' ? col * CELL : dir === 'right' ? (col + 1) * CELL : player.x
  const ny = dir === 'up' ? row * CELL : dir === 'down' ? (row + 1) * CELL : player.y
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const d = AIM_DIRS[i]!
    if (baseInLine(ctl.world, player, d)) continue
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

/**
 * 「这条火线还能维持几拍」：目标沿当前横向速度走出我射线（±半车宽 + 2px）需要多久。
 * 超过 `cap` 一律按 cap 记（目标静止/朝轴线走 ⇒ 长期可用）。
 */
export function coverHoldTicks(
  ctl: GoalController,
  px: number,
  py: number,
  enemy: Tank,
  dir: Direction,
): number {
  const cap = 40
  const vertical = dir === 'up' || dir === 'down'
  const myPerp = vertical ? px + ctl.world.player!.w / 2 : py + ctl.world.player!.h / 2
  const ePerp = vertical ? enemy.x + enemy.w / 2 : enemy.y + enemy.h / 2
  const perpV = vertical ? enemy.vx : enemy.vy
  const half = (vertical ? enemy.w : enemy.h) / 2 + 2
  const off = ePerp - myPerp
  if (Math.abs(off) >= half) return 0
  // 只有「正在往离开射线的方向走」才有时限；朝轴线走/静止 ⇒ 按 cap。
  if (perpV === 0 || Math.sign(perpV) === -Math.sign(off)) return cap
  const ticks = (half - Math.abs(off)) / Math.abs(perpV)
  return Math.max(1, Math.min(cap, ticks))
}

/**
 * HUNT「火线覆盖」局部搜索（`huntLocalCover`）：在「停 / 四向 1 格」里挑火线价值最高的动作。
 *
 * 评分（用户 2026-12-12 口径）：
 *   每覆盖一辆敌车 +COVER_W；残血（一发就死）再 +LOW_HP_W；正威胁基地再 +BASE_THREAT_W；
 *   最早命中拍扣 tick*TICK_W（打得更快更好）；离基地每格扣 BASE_DIST_W（保持覆盖时向基地靠）；
 *   迈一步扣 STEP_W（能停就停，抑制机动）。
 *
 * 返回 'stay'（停最好）· 方向（迈一格最好）· null（五向都覆盖不到 ⇒ 交回原逻辑追）。
 */
export function localCoverAction(ctl: GoalController, player: Tank): Direction | 'stay' | null {
  const COVER_W = 100
  const LOW_HP_W = 60
  const BASE_THREAT_W = 80
  const TICK_W = 2
  const BASE_DIST_W = 2
  const STEP_W = 8
  const LOCAL_COVER_MIN_PROB = 0.55
  const HOLD_W = 60
  const HOLD_CAP = 40
  // 只有「这一拍真能开火」时，翻盖/微移才决定产出；冷却期停住等于白站
  // （`huntHoldAim` 实测：受击只 −4%，拍 +2.3%、≤1× −9pp）。
  if (!fireReady(ctl.world, player)) return null
  const world = ctl.world
  const enemies: Tank[] = []
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) enemies.push(t)
  }
  if (enemies.length === 0) return null
  const shotDamage = player.damage > 0 ? player.damage : 1
  const evalAt = (px: number, py: number): { cover: number; score: number } => {
    let cover = 0
    let bestTick = Infinity
    let score = 0
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      const ec = Math.floor((e.x + e.w / 2) / CELL)
      const er = Math.floor((e.y + e.h / 2) / CELL)
      let hitTick = -1
      let hitProb = 0
      let holdTicks = 0
      for (let d = 0; d < AIM_DIRS.length; d++) {
        const dir = AIM_DIRS[d]!
        if (baseInLine(world, player, dir)) continue
        // 与 `tryDirectFire` 同口径：`shotSolution` 自带「冻结解安全距离 / 提前量概率」门。
        // 只按 `shot-model` 判会让「低概率盲射」也算覆盖 ⇒ 站在那儿不开枪（首版实测
        // 清场 −3.9pp、受击 +5.6%）。
        const sol = shotSolutionAt(world, px, py, player.w, player.h, player.bulletSpeed, e, dir)
        if (!sol || sol.prob < LOCAL_COVER_MIN_PROB) continue
        if (hitTick < 0 || sol.tick < hitTick) {
          hitTick = sol.tick
          hitProb = sol.prob
          holdTicks = ctl.coverHoldTicks(px, py, e, dir)
        }
      }
      if (hitTick < 0) continue
      cover += 1
      // 「这条火线还能维持几拍」：目标沿当前横向速度走出我射线所需拍数。
      // 没有它，「有解」就等于「值得停」——首三版实测停下来白站（命中 −15%）。
      score += COVER_W * hitProb + HOLD_W * (Math.min(holdTicks, HOLD_CAP) / HOLD_CAP) * hitProb
      if (e.hp <= shotDamage) score += LOW_HP_W
      const bd = Math.abs(ec - BASE_POS.col) + Math.abs(er - BASE_POS.row)
      if (bd <= 5) score += BASE_THREAT_W
      if (hitTick < bestTick) bestTick = hitTick
    }
    if (cover === 0) return { cover: 0, score: -Infinity }
    score -= Math.max(0, bestTick) * TICK_W
    const pc = Math.floor((px + player.w / 2) / CELL)
    const pr = Math.floor((py + player.h / 2) / CELL)
    score -= (Math.abs(pc - BASE_POS.col) + Math.abs(pr - BASE_POS.row)) * BASE_DIST_W
    return { cover, score }
  }

  const here = evalAt(player.x, player.y)
  let bestAct: Direction | 'stay' | null = here.cover > 0 ? 'stay' : null
  let bestScore = here.score
  for (let d = 0; d < AIM_DIRS.length; d++) {
    const dir = AIM_DIRS[d]!
    if (stepStatus(world, player, dir) !== 'free') continue
    const v = DIR_VECTORS[dir]
    const vertical = dir === 'up' || dir === 'down'
    // 引擎在迈步前把垂直轴 snap 到 16 的倍数（与 stepStatus 同口径）。
    const nx = vertical ? Math.round(player.x / CELL) * CELL : player.x + v.dx * CELL
    const ny = vertical ? player.y + v.dy * CELL : Math.round(player.y / CELL) * CELL
    const r = evalAt(nx, ny)
    if (r.cover === 0) continue
    const sc = r.score - STEP_W
    if (sc > bestScore) {
      bestScore = sc
      bestAct = dir
    }
  }
  if (bestAct === null) return null
  ctl.stats.localCoverPicks += 1
  if (bestAct === 'stay') ctl.stats.localCoverStill += 1
  return bestAct
}

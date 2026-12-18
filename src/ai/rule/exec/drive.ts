import { frontIsBrick } from '../grid'
import { carvePlan } from '../motion'
import { slideAlongWall } from '../motion'
import { hasShotSolution } from '../aim'
import { THREAT_STEP_LANE_CELLS } from '../threat'
import { inEnemyLane } from '../threat'
import { THREAT_BULLET_PENALTY } from '../threat'
import { threatAt } from '../threat'
import { N } from '../tuning'
import { THREAT_STEP_MAX_HOLDS } from '../threat'
import { fireReady } from '../aim'
import { STOP_FIRE_MAX_RUN } from '../tuning'
import { HOLD_FIRE_MIN_PATH_CELLS } from '../tuning'
import { HOLD_FIRE_MAX_TICKS } from '../tuning'
import { SLACK_COMBAT_TICKS } from '../tuning'
import { stepWouldBeHit } from '../threat'
import { basePressure } from '../goal-shoot'
import { ALIGN_MAX_TICKS } from '../tuning'
import { southLanePriorityThreat } from '../defend-threat'
import { SHOOT_NEXT_LEAD_TAKE } from '../tuning'
import { SHOOT_NEXT_LEAD_KEEP } from '../tuning'
import { SHOOT_TURN_ADVANTAGE } from '../tuning'
import { TICK_MS } from '../../../constants'
import { AIM_DIRS } from '../tuning'
import { shootClassAt } from '../lead'
import { baseInLine } from '../grid'
import { GOAL_SHOOT } from '../types'
import { completeGoal } from '../tracking'
import { isBrick } from '../grid'
import { GOAL_CARVE } from '../types'
import { tankCell } from '../grid'
import { type BaseMove } from '../survival/survival'
import { advanceGoal } from '../tracking'
import { GOAL_NONE } from '../types'
import { predictHitTick } from '../shot-model'
import { stepStatus } from '../grid'
import { muzzleOf } from '../lead'
import { GOAL_PICKUP } from '../types'
import { GOAL_ATTACK } from '../types'
import { GOAL_HUNT } from '../types'
import type { Cell } from '../../../utils/pathfind'
import { GRID } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import { centerCell } from '../grid'
import { type Direction } from '../../../constants'
import { CELL } from '../../../constants'
import { tankBlockingStep } from '../grid'
import { pixelStepBlocked } from '../grid'
import { freezeShotDir } from '../predict/stance-eval'
import type { Tank } from '../../../types'
import type { GoalController } from './controller'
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
    ctl.setMove(null)
    return true
  }
  // 路径到格但像素未对齐站位（转向 snap 会把炮口压到砖）：继续对齐到站位左上角。
  const stance = ctl.stanceCell
  if (!stance) return false
  const dx = stance.col * CELL - player.x
  const dy = stance.row * CELL - player.y
  if (Math.abs(dx) >= CELL || Math.abs(dy) >= CELL) return false
  if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return false
  let dir: Direction
  if (Math.abs(dx) >= Math.abs(dy)) dir = dx < 0 ? 'left' : 'right'
  else dir = dy < 0 ? 'up' : 'down'
  const blocked = (d: Direction): boolean =>
    pixelStepBlocked(ctl.world, player, d, Math.max(0.5, player.speed)) ||
    tankBlockingStep(ctl.world, player, d) !== null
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
      const t = ctl.world.tileMap.grid[r]![c]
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
  let steps: readonly Direction[] = []
  let aims: readonly Direction[] = []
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
  const outcome = ctl.navigation.replan(ctl.world, {
    from,
    to,
    detour,
    cellGoal: (ctl.goals[ctl.goalIdx]?.targetKind ?? 1) === 1,
    goalType: ctl.goals[ctl.goalIdx]?.type ?? GOAL_NONE,
    shielded: ctl.shielded(ctl.world.player),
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

export function driveImpl(ctl: GoalController, player: Tank): void {
  ctl.moveSrc = 'drive'
  const world = ctl.world
  const goal = ctl.goalCell
  if (!goal) return
  const cell = tankCell(player)
  const goalType = ctl.goals[ctl.goalIdx]?.type ?? GOAL_NONE

  // CARVE：砖破了就算完成，不必再把车开进洞里（3 面墙的预算里这步每面浪费 ~10–20 拍）。
  if (goalType === GOAL_CARVE && !isBrick(world, goal.row, goal.col)) {
    completeGoal(ctl)
    if (ctl.goalCell) {
      ctl.depth += 1
      try {
        ctl.drive(player)
      } finally {
        ctl.depth -= 1
      }
    }
    return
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
    completeGoal(ctl)
    if (ctl.goalCell) {
      ctl.depth += 1
      try {
        ctl.drive(player)
      } finally {
        ctl.depth -= 1
      }
    }
    return
  }

  // SHOOT/HUNT 在射线上时直接开火；两者都打到击杀才算完成（SHOOT 是持续射击，不是单发）。
  if (ctl.tryDirectFire(player, goalType)) return
  // 冰冻期 HUNT（用户口径 2026-12-17 g20 二次回放）：当前能打到目标就不换位；
  // 例外 = 沿炮口方向（始终朝向目标）前进一格且距离目标/下一目标/道具缩短。
  if (ctl.world.freezeTimer > 0 && (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)) {
    const tr =
      ctl.trackedId === null
        ? undefined
        : ctl.world.allTanks.find((t) => t.id === ctl.trackedId && t.alive)
    if (tr && ctl.freezeDrive(player, tr)) return
  }
  // 贴脸无射界（`huntNoLosStep`）：连续无解且目标是近家威胁 ⇒ 找相邻一格有射界就挪。
  if (goalType === GOAL_HUNT && ctl.huntNoLosStep && ctl.noSolRun >= 8) {
    if (ctl.noLosStepTowardThreat(player)) return
  }

  // SHOOT：**人类能开的枪，执行器也开**（2026-12-10 用户裁定）。
  // 关键约束来自引擎：`SimulationCombat` 在「本拍请求的转向被拒」时会
  // **直接取消玩家的这一次开火**（`!turnAccepted && isPlayer ⇒ return`）。
  // 所以只有「朝向已经对」的那一发能真正打出去；朝向不对的拍只转向、不开火。
  // 诊断：就绪+firing 却没发出子弹 ~1,012 拍，全部是这类被取消的枪。
  if (goalType === GOAL_SHOOT) {
    ctl.stats.shootTicks += 1
    const enemies = ctl.world.allTanks.filter(
      (t) => t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0,
    )
    const facing = player.dir
    const fm = muzzleOf(player, facing)
    const canFireFacing =
      !baseInLine(ctl.world, player, facing) &&
      shootClassAt(ctl.world, fm.x, fm.y, facing) === 'shoot'
    const facingScore = canFireFacing ? ctl.blindScoreFor(player, enemies, facing) : -1
    // 先把四向都评出来：当前朝向能打不代表它是最值得打的方向。人类会为明显更好的
    // 火线先转（64 个转向片段里执行器 42 个一次没转）。
    let bestDir: Direction | null = null
    let bestScore = -1
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(ctl.world, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(ctl.world, m.x, m.y, dir) !== 'shoot') continue
      const score = ctl.blindScoreFor(player, enemies, dir)
      if (ctl.shootMinScore > 0 && score < ctl.shootMinScore) continue
      if (score > bestScore) {
        bestScore = score
        bestDir = dir
      }
    }
    const facingEligible =
      !ctl.shootSolutionOnly &&
      canFireFacing &&
      (ctl.shootMinScore <= 0 || facingScore >= ctl.shootMinScore)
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
      ctl.firing = !ctl.shootFireGate || ctl.fireGate(player, facing, enemies)
      return
    }
    // **预测车道**（`shootRouteFace`）：没有射击解时，把炮口摆到「敌方路线最先拐进来」的那条道。
    // 放在 blind 转向之前——否则「随便哪个方向有车」会先把炮口拽走，预测永远轮不到。
    if (ctl.shootRouteFace) {
      const rd = ctl.routeLaneDir(player, enemies)
      if (rd && rd !== facing) {
        ctl.setMove(rd)
        return
      }
    }
    if (bestDir && bestDir !== facing) {
      ctl.setMove(bestDir)
      return
    }
    // 只从「有解」路径开火：转向/清火线/空闲转向仍然做，但**不再盲射兜底**。
    // 例外：**入口预射**（`shootSprayAim + shootPreFireEntry`）是「有时机的枪」——
    // 敌车 2–5 格横向、正朝我这条道拐，且它进带的拍 ≈ 弹飞到那一列的拍（±2），
    // 人类空带枪 62% 就是这一类（命中 27%）。它与盲射的区别是**有交会拍验证**。
    if (ctl.shootSolutionOnly) {
      if (ctl.shootSprayAim && ctl.shootPreFireEntry && !baseInLine(ctl.world, player, facing)) {
        const m0 = muzzleOf(player, facing)
        if (
          shootClassAt(ctl.world, m0.x, m0.y, facing) === 'shoot' &&
          ctl.preFireEntry(player, facing, enemies)
        ) {
          ctl.setMove(null)
          ctl.firing = !ctl.shootFireGate || ctl.fireGate(player, facing, enemies)
          return
        }
      }
      if (ctl.shootCarve) {
        const cd0 = ctl.carveLaneDir(player, enemies)
        if (cd0 && cd0 !== facing) {
          ctl.setMove(cd0)
          return
        }
      }
      if (ctl.shootIdleFace) {
        const idle0 = ctl.openLaneDir(player, enemies)
        if (idle0 && idle0 !== facing) {
          ctl.stats.idleFaces += 1
          ctl.setMove(idle0)
          return
        }
      }
      ctl.stats.silentNoLane += 1
      ctl.stats.shootIdleTicks += 1
      ctl.setMove(null)
      return
    }
    // **朝最近威胁压枪**（`shootAimNearest`）：没有精确解时，转到「最近敌车横向最贴」的
    // 通车车道再放，而不是朝当前朝向的空走廊放。人类空带枪 62% 打的是横向 2–3 格的车。
    if (ctl.shootAimNearest) {
      const pick = ctl.nearestLaneDir(player, enemies)
      if (pick) {
        if (pick !== facing) {
          ctl.setMove(pick)
          return
        }
        ctl.setMove(null)
        ctl.firing = !ctl.shootFireGate || ctl.fireGate(player, facing, enemies)
        return
      }
    }
    // SHOOT 压制射击（A/B 2026-12-13）：车道通、车在车道带里 ⇒ 不等精确解，按冷却开火。
    if (
      (ctl.shootSpray || ctl.shootSprayAim) &&
      (!ctl.shootSprayNorthOnly || facing === 'up') &&
      !baseInLine(ctl.world, player, facing)
    ) {
      const fm2 = muzzleOf(player, facing)
      const clear = shootClassAt(ctl.world, fm2.x, fm2.y, facing) === 'shoot'
      // `shootSprayAim`：空走廊只在「敌车 ≤ lead 拍内进我这条车道」时才放（打入口）。
      const nearOk =
        ctl.shootSprayNear <= 0 || ctl.nearLaneEnemy(player, facing, enemies, ctl.shootSprayNear)
      const ready = ctl.shootSprayAim
        ? clear &&
          nearOk &&
          (ctl.shootPreFireEntry
            ? ctl.preFireEntry(player, facing, enemies)
            : ctl.enemyEnteringSoon(player, facing, enemies, ctl.shootSprayLead))
        : clear && nearOk
      if (ready) {
        ctl.setMove(null)
        ctl.firing = !ctl.shootFireGate || ctl.fireGate(player, facing, enemies)
        return
      }
    }
    // SHOOT 清火线（用户口径 2026-12-13）：四向都没有射击解、但某一向只隔砖、砖后这条
    // 车道里有敌车 ⇒ 先凿开。人类首个 SHOOT 段 68.9 拍照样带 CARVE 标签。
    if (ctl.shootCarve) {
      const cd = ctl.carveLaneDir(player, enemies)
      if (cd) {
        if (cd === facing) {
          ctl.setMove(null)
          ctl.firing = !ctl.shootFireGate || ctl.fireGate(player, facing, enemies)
          return
        }
        ctl.setMove(cd)
        return
      }
    }
    // 空闲转向开放走廊（A/B 2026-12-13）：没有射击解、朝向还被砖挡着 ⇒ 转到一条通的车道。
    if (ctl.shootIdleFace) {
      const idleDir = ctl.openLaneDir(player, enemies)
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
    // **像素级对齐站位格**（`shootAlignPx`，A/B）：SHOOT 的「站位格」现在只当评分参考——
    // 车停在「第一次能开火」的地方，`drive()` 从不走到格上。实测（x202 · 1798 段 · 段首
    // 注入人类站位）规则与人类的像素位置中位差 **30.7px**、行/列中位错 **1 格**；把车摆到
    // 人类那一格后，同一段命中 1.34 → **1.80**/段（击杀 0.46 → 0.59）。所以「站到位」本身
    // 就是射击效率的一部分。这里只在**这一拍没有射击解**时挪（有解先打，不误战机）。
    if (ctl.shootAlignPx && goal && !player.moving) {
      const dx = goal.col * CELL - player.x
      const dy = goal.row * CELL - player.y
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
      if (dir && !pixelStepBlocked(ctl.world, player, dir)) {
        ctl.stats.alignSteps += 1
        ctl.setMove(dir)
        return
      }
    }
    // 2026-12-10 站位 A/B：窗口内换位持续负收益（无预算 1,677 / 24 拍 1,614 / 延迟 1,643
    // vs 原地 1,724），故恢复原地 HOLD。四向转向仍保留（上面 AIM_DIRS 循环）。
    ctl.setMove(null)
    return
  }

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
  if (ctl.huntPixelAlign && alignTargetStill && goalType === GOAL_HUNT && ctl.noSolRun >= 6) {
    if (ctl.alignRun < ALIGN_MAX_TICKS) {
      const st = ctl.stanceCell
      const c0 = Math.floor(player.x / CELL)
      const c1 = Math.floor((player.x + player.w - 1) / CELL)
      const r0 = Math.floor(player.y / CELL)
      const r1 = Math.floor((player.y + player.h - 1) / CELL)
      const covered = !!st && st.col >= c0 && st.col <= c1 && st.row >= r0 && st.row <= r1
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
        const verify = !tracked || !dir || ctl.alignedShotExists(player, tracked, dir)
        // ⚠ 这里必须用**像素级**判定：`stepStatus` 是整格（32px）探测，
        // x=28.8 向左一步会被判 hard（整格到 −3.2 越界），而引擎实际是 1px/拍移动，
        // 那一小段完全合法 —— 这正是 `hunt-g7-t4624` 里「对齐被自己的整格探测挡掉」的死因。
        if (dir && verify && !pixelStepBlocked(ctl.world, player, dir)) {
          ctl.setMove(dir)
          ctl.stats.alignSteps += 1
          ctl.alignRun += 1
          return
        }
      }
    }
    ctl.alignRun = 0
  } else if (ctl.noSolRun === 0) {
    ctl.alignRun = 0
  }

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
      return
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
      if (isBrick(world, c.row, c.col) && !baseInLine(world, player, alignedDir)) {
        ctl.firing = true
        ctl.stats.carves += 1
      }
      return
    }
  }

  // HUNT「火线覆盖」局部搜索（`huntLocalCover`，A/B 缺省关）：只在「停 / 四向 1 格」里
  // 挑「下一发更有价值」的动作，不向目标/站位长距离移动。五向都覆盖不到才回退原逻辑。
  if (ctl.huntLocalCover && goalType === GOAL_HUNT && !ctl.carveCell && !ctl.turnFireDir) {
    const act = ctl.localCoverAction(player)
    if (act === 'stay') {
      ctl.setMove(null)
      return
    }
    if (act) {
      ctl.setMove(act)
      return
    }
  }

  // HUNT「平行伴行」（A/B，缺省关）：已在目标旁侧走廊 ⇒ 停走伴行，
  // 开火交给上面的 `tryDirectFire`（冷却好、射线够到就打；人类连招的「并行→侧击/背击」）。
  if (ctl.huntEscort && goalType === GOAL_HUNT) {
    const tracked = ctl.world.allTanks.find((t) => t.id === ctl.trackedId)
    if (tracked && tracked.alive && ctl.escortHold(player, tracked)) {
      ctl.setMove(null)
      return
    }
  }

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
    // 没有这条，路径永不变短 ⇒ 停在原地直到超时（2026-12-08 实测：3000 拍也不动）。
    if (ctl.stuck === 40) ctl.replanTimer = 0 // 触发 mustReplan
    if (ctl.stuck >= 120) {
      ctl.stats.unreachable += 1
      ctl.stats.switches += 1
      ctl.stuck = 0
      advanceGoal(ctl)
      return
    }
  }
  ctl.replanTimer -= 1
  const revision = world.tileMap.revision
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
      return
    }
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = revision
    ctl.replanTimer = ctl.replanEvery
    ctl.lastCell = cell
  }
  if (ctl.path.length === 0) {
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
        return
      }
    }
    return
  }

  let dir = ctl.path[0]!

  // 冰冻期转向 snap 对齐（用户口径 2026-12-17 g20 0:05）：A* 的格坐标是 floor(x/CELL)，
  // 但引擎在转向拍把垂直轴 snap 到 16 倍数。刚进新格不足半格就拐弯会被 snap 回上一列/行
  // （g20 k=312：左行 0.6px 就转南 → snap 回砖列、朝砖开火浪费冷却）。先沿旧轴多走半格对齐。
  if (ctl.world.freezeTimer > 0 && (goalType === GOAL_HUNT || goalType === GOAL_ATTACK)) {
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
          return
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
          return
        }
      }
    }
  }

  // HUNT 进线时机门（`huntLaneGate`）：下一步的新前缘在「马上要开火」的敌车轴线上、而原地
  // 安全 ⇒ 停一拍等它把这一枪打出去。只停不改向（改向会把路径拽偏，见 `huntLaneHold`）。
  if (ctl.huntLaneGate && goalType === GOAL_HUNT && !ctl.carveCell && !ctl.turnFireDir) {
    if (ctl.huntLaneHold(player, dir)) {
      ctl.huntLaneHoldRun += 1
      ctl.stats.huntLaneHolds += 1
      ctl.setMove(null)
      if (ctl.opportunisticFire(player)) ctl.firing = true
      return
    }
  }
  ctl.huntLaneHoldRun = 0

  // 提前规避（threat.ts）：先算出本拍真正要迈的方向 —— 路径首步的落点若与敌弹时间
  // 对齐，就换成「仍朝目标、落点安全」的可行方向；**不停步**（停步会被子弹追上来，
  // 也把预算烧光）。用户口径：看到炮弹会落在前进位置就要提前绕开。
  // 只对空间目标（PICKUP/NAVIGATE/DEFEND）生效：HUNT/CARVE 的走位是它们各自的
  // 战术逻辑（拦截/凿墙），临时换步会打断节奏、烧完成率。
  if (
    ctl.threatStep &&
    (ctl.spatialGoal(goalType) || (ctl.threatStepHunt && goalType === GOAL_HUNT))
  )
    dir = ctl.safeStep(player, dir)

  // 一步横向脱离火线（laneStep）：本拍要迈进的新格在近处敌方枪口射线上 ⇒ 改走一个
  // 垂直方向（新格不在火线、不远离目标、落点安全）。只改一步，路径下一拍重规划接管。
  if (ctl.laneStep && ctl.spatialGoal(goalType) && !ctl.carveCell && !ctl.turnFireDir) {
    const alt = ctl.laneStepDir(player, dir)
    if (alt !== null) dir = alt
  }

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
  const safetyMove =
    ctl.safeEntry &&
    goalType === GOAL_HUNT &&
    !ctl.carveCell &&
    !ctl.turnFireDir &&
    !ctl.shielded(player) &&
    world.freezeTimer <= 0 &&
    (ctl.endgameFlankActive(player, tracked) ||
      (!ctl.inDefendPeriod() && tracked !== undefined && ctl.stanceFace <= 1))
  if (safetyMove) {
    if (stepWouldBeHit(world, player, dir)) {
      ctl.safeEntryHoldRun += 1
      const alt = ctl.pickSafeEntryDir(player, dir, goal)
      if (alt !== null) {
        dir = alt
        ctl.replanTimer = 0
        ctl.safeEntryHoldRun = 0
      } else if (ctl.safeEntryHoldRun <= 24) {
        ctl.setMove(null)
        if (ctl.opportunisticFire(player)) ctl.firing = true
        return
      } else {
        ctl.safeEntryHoldRun = 0
      }
    } else {
      ctl.safeEntryHoldRun = 0
    }
  }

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
      return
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
    if (ctl.opportunisticFire(player)) ctl.firing = true
    return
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
      ctl.stopRun += 1
      return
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
      (threatAt(ctl.world, { col: dc, row: dr }, cur) >= THREAT_BULLET_PENALTY ||
        inEnemyLane(ctl.world, { col: dc, row: dr }, THREAT_STEP_LANE_CELLS))
    ) {
      ctl.stats.stepHolds += 1
      ctl.stepHoldRun += 1
      ctl.setMove(null)
      return
    }
  }
  ctl.stepHoldRun = 0

  // 转向开火触发（侧/背面）：只在空间目标跟随路径时评估；进入状态后本拍立即保持朝向。
  if (ctl.turnFire && ctl.spatialGoal(goalType) && !ctl.carveCell) {
    if (ctl.beginTurnFire(player, dir)) {
      ctl.holdTurnFire(player)
      return
    }
  }

  // 顺路开火：空间目标（PICKUP / NAVIGATE / DEFEND）在走向目标的路上，朝向线上有敌就顺手打。
  // 只置 `firing`，**不碰 moveDir** —— 走位逻辑一行不变，所以不会引入振荡。
  // HUNT 顺路开火（缺省开）：见 `types.GoalControllerOptions.opfireHunt`。
  const opfireOk =
    goalType !== GOAL_SHOOT &&
    goalType !== GOAL_ATTACK &&
    (goalType !== GOAL_HUNT || ctl.opfireHunt)
  if (!ctl.carveCell && opfireOk && ctl.opportunisticFire(player)) {
    ctl.firing = true
  }

  // ⓪ 下一步被敌车占住：先开火清路，**继续**走原来的摆位/滑墙逻辑（不要站定等死）。
  //    CARVE 实测旧行为白等 30+ 拍；站定又会让 PICKUP 丢掉绕行机会。
  //
  //    例外：挡路的是**生成动画中的敌人**（`spawnTimer > 0`）—— 子弹穿过去（无敌）、身体照样
  //    阻挡移动 ⇒ 开火和顶进都是白费。此时原地等它落地（最长 ~60 拍），落地后按活敌处理
  //    （开火 + 继续顶/滑）。旧版把它当「没有阻挡」（`tankBlocksStep` 跳过 spawnTimer>0），
  //    于是顶着空转整段预算（g67-k05：304/304 拍卡死，113 拍是生成中）。
  const blocker = tankBlockingStep(world, player, dir)
  if (blocker) {
    if (blocker.spawnTimer > 0) {
      ctl.setMove(null)
      return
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
      return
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
              return
            }
          }
        }
      }
      const side = ctl.sidestepAround(player, dir)
      if (side) {
        ctl.setMove(side)
        ctl.replanTimer = 0
        return
      }
    }
    // 开火方向是**本拍实际提交的方向**（`setMove` 的转向延迟会把 dir 退回旧朝向）：
    // g3 0:41 玩家朝左（紧邻基地），路径首步 up 被挡车触发这一枪，但 `dir` 是 up、
    // `moveDir` 仍是 left ⇒ 子弹沿 left 打出、自己把基地打掉 50 血。
    const fireDir = ctl.moveDir ?? player.dir
    if (!baseInLine(world, player, fireDir) && !ctl.dodgedShotHitsBase(player, fireDir))
      ctl.firing = true
  }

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
    if (carvePlan(ctl, player, cell, dir, ctl.spatialGoal(goalType) || goalType === GOAL_HUNT))
      return
  }

  ctl.setMove(dir)
  // path 的 dir 与 setMove 实际提交方向不一致（转向冷却/方向保持闸退回旧朝向）时，
  // 不能按 dir 的 frontIsBrick 开火：子弹会沿旧朝向飞出（g19 k=1831 左向打钢墙）。
  // 旧朝向自己前缘也有砖（且不在基地弹道）时才允许顺手凿砖。
  const committed = ctl.moveDir
  if (
    frontIsBrick(world, player, dir) &&
    !baseInLine(world, player, dir) &&
    (committed === dir ||
      (committed !== null &&
        !baseInLine(world, player, committed) &&
        (ctl.shotAlongHasEnemy(player, committed) ||
          shootClassAt(
            world,
            muzzleOf(player, committed).x,
            muzzleOf(player, committed).y,
            committed,
          ) === 'carve')))
  ) {
    ctl.firing = true
    ctl.stats.carves += 1
  }
}

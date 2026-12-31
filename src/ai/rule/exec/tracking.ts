/**
 * tracking.ts — 目标生命周期与实体跟踪：解析当前槽、弹槽、A1 重锚、命中结算。
 *
 * 这些函数共同维护 `GoalController` 的那一组「当前目标」状态（goals / goalIdx / goalCell /
 * tracked* / stance*），所以放在一个文件里；它们通过 `TrackingIO` 读写状态，而不是各写一份。
 * 不变量：每次弹槽（`switches += 1`）只记一个原因（completed / expired / unreachable /
 * invalid / targetGone），单测按这条钉死。
 */
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Direction } from '../../../constants'
import type { Cell } from '../../../utils/pathfind'
import { unpackMatchKey } from '../contracts/goal-set'
import { A1_MISMATCH_PATIENCE, FREEZE_AIM_MISS_LIMIT } from '../contracts/tuning'
import { centerCell, decodeCell26, tankCell } from '../core/grid'
import {
  cellOf,
  matchEntity,
  nearestEnemy,
  pickEntityAtSlot,
  driftBudget,
} from '../goals/goal-identity'
import {
  GOAL_ATTACK,
  GOAL_DEFEND,
  GOAL_HOLD,
  GOAL_HUNT,
  GOAL_NONE,
  type GoalControllerStats,
  type GoalTokenLike,
} from '../contracts/types'

/** `tracking.ts` 读写的那一组状态（`GoalController` 直接当 io 传进来）。 */
export interface TrackingIO {
  readonly world: World
  /** 本控制器控制的坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  selfTank(): Tank | null
  /** A1 重锚开关（`GoalControllerOptions.a1`）。 */
  readonly a1: boolean
  /** HUNT 宽松匹配（A/B，缺省关）：身份失配时退化为最近存活敌车，见 `pathing.nearestEnemy`。 */
  readonly relaxMatch: boolean
  readonly stats: GoalControllerStats

  goals: GoalTokenLike[]
  goalIdx: number
  goalCell: Cell | null
  path: Direction[]
  goalSeq: number
  /** 目标集/槽位切换纪元：进展看门狗按它重新计时（跨目标窗口不得沿用旧采样）。 */
  watchEpoch: number
  /** 目标格是砖时的凿墙指针（弹槽时清空）。 */
  carveCell: Cell | null
  /** 重规划倒计时：重锚/弹槽都要立刻失效。 */
  replanTimer: number
  /**
   * 立刻重规划请求（用户口径 2026-12-13：HUNT 目标被击杀 / 不再有威胁基地的敌人 ⇒ 当场重规划，
   * 不等 12 拍决策周期）。`advanceGoal`（击杀 / targetGone / invalid / unreachable）置位，
   * 注入方用 `consumeReplan()` 取走并立刻重跑 `inferGoals`。
   */
  replanPending: boolean
  /** 上一拍所在格（路径消费口径）；弹槽时清空。 */
  lastCell: Cell | null

  /** 最近一发是「提前量射击」（非当面命中）；命中时计入 `leadHits` 做标定。 */
  leadPending: boolean
  /** 「瞄敌连续未中」计数（用户口径 g183：两发不中 ⇒ 换对齐站位/目标）。 */
  aimMisses: number
  aimShotPending: boolean
  aimShotSnapshot: number
  lastFireDoneSeen: number
  trackedId: number | null
  trackedHp: number
  trackedHitCount: number
  lastKnownCell: Cell | null
  mismatchStreak: number
  goalsFrame: number
  lastMatchFrame: number

  stanceTick: number
  stanceCell: Cell | null
  stanceFace: number
  stanceEnemyCol: number
  stanceEnemyRow: number
  stanceEnemyDir: Direction

  /** HUNT/ATTACK 站位（带缓存，实现在 controller）。 */
  chooseStance(player: Tank, enemy: Tank): Cell | null
}

/** 本任务目标集的 trackId（`huntRelaxMatch` 只允许退化到这些车，单目标场景不抓错人）。 */
function goalTrackIds(goals: readonly GoalTokenLike[]): Set<number> {
  const s = new Set<number>()
  for (const g of goals) if (g.trackId !== undefined) s.add(g.trackId)
  return s
}

/**
 * 解析当前槽：把 `goals[goalIdx]` 变成可驾驶的格（实体目标走 matchKey 重锚）。
 * 解析不出格 ⇒ 记 unreachable 并跳到下一个槽；全部弹完 ⇒ `goalCell = null`（HOLD）。
 */
export function resolveGoal(io: TrackingIO): void {
  io.goalCell = null
  io.path = []
  while (io.goalIdx < io.goals.length) {
    const g = io.goals[io.goalIdx]
    if (!g || g.type === GOAL_NONE || g.type === GOAL_HOLD) break
    // DEFEND 是无目标格的**状态标记**（基地受威胁）：不驱动，直接跳到同集的 HUNT。
    if (g.type === GOAL_DEFEND && (g.targetKind ?? 1) !== 1) {
      io.goalIdx += 1
      continue
    }
    // A1：实体目标初始化跟踪。
    // **有 matchKey 就以它为身份锚，不信槽序** —— 槽序只是「模型输出 → 执行器」的约定点，
    // 两者之间隔了一拍，相邻敌人的排序可能已翻转（实测失配就是这么来的，不是敌人换了 tier）。
    // 无 matchKey（旧调用方）退化成槽。拿不到格时用 matchKey 的 cell26 当驾驶格。
    const entity = (g.targetKind ?? 1) === 2
    const key = unpackMatchKey(g.matchKey ?? 0)
    const seed = decodeCell26(key.cell26)
    let pick = !entity
      ? null
      : g.matchKey === undefined
        ? pickEntityAtSlot(io.world, g.slot ?? 1, io.selfTank())
        : matchEntity(
            io.world,
            key,
            seed,
            driftBudget(io.world.frame, io.goalsFrame, io.lastMatchFrame),
            g.trackId,
          )
    // HUNT/ATTACK 宽松匹配（A/B）：身份失配（漂移超预算 / tier 变化）时退化为最近存活敌车。
    // 「清场」语义下具体身份不重要；不兜底就会把排队目标判 invalid 弹槽、原地打转。
    if (
      !pick &&
      entity &&
      io.relaxMatch &&
      (g.type === GOAL_HUNT || g.type === GOAL_ATTACK) &&
      seed.col >= 0
    ) {
      const allowed = goalTrackIds(io.goals)
      if (allowed.size > 0) pick = nearestEnemy(io.world, seed, allowed)
    }
    const cell = entity
      ? pick
        ? tankCell(pick)
        : g.matchKey === undefined
          ? null
          : seed
      : cellOf(io.world, g, io.selfTank())
    if (!cell) {
      io.stats.unreachable += 1
      io.stats.switches += 1
      io.goalIdx += 1
      continue
    }
    io.goalCell = cell
    io.goalSeq += 1
    if (pick) io.lastMatchFrame = io.world.frame
    io.trackedId = pick ? pick.id : null
    io.trackedHp = pick ? pick.hp : 0
    io.trackedHitCount = pick ? (pick.hitCount ?? 0) : 0
    io.lastKnownCell = pick ? centerCell(pick) : entity ? seed : null
    io.mismatchStreak = 0
    io.stanceTick = 0
    io.stanceEnemyCol = -1
    io.stanceEnemyRow = -1
    io.stanceEnemyDir = 'up'
    // HUNT/ATTACK 不是开到敌人格，而是先占一个「背击>侧击>正面错开>正面对齐」的站位。
    if (pick && (g.type === GOAL_HUNT || g.type === GOAL_ATTACK)) {
      const player = io.selfTank()
      const stance = player ? io.chooseStance(player, pick) : null
      if (stance) io.goalCell = stance
    }
    return
  }
  io.goalCell = null
}

/** 弹槽：清空一切「当前目标」状态，再解析下一个槽。 */
export function advanceGoal(io: TrackingIO): void {
  // 只有**实体目标**（HUNT/SHOOT/ATTACK，`targetKind=2`）弹槽才要求立刻重规划：
  // 击杀 / 目标消失 / 失配 / 不可达都是「这辆车没了」；空间目标（NAVIGATE/CARVE/PICKUP 到达）
  // 弹槽不改变战场态势，重规划只会白白清路径。
  const done = io.goals[io.goalIdx]
  io.goalIdx += 1
  io.watchEpoch += 1
  if (done && done.targetKind === 2) io.replanPending = true
  io.carveCell = null
  io.path = []
  io.replanTimer = 0
  io.lastCell = null
  io.trackedId = null
  io.lastKnownCell = null
  io.mismatchStreak = 0
  io.lastMatchFrame = -1
  io.trackedHp = 0
  io.trackedHitCount = 0
  io.stanceTick = 0
  io.stanceCell = null
  io.stanceFace = 0
  io.stanceEnemyCol = -1
  io.stanceEnemyRow = -1
  io.stanceEnemyDir = 'up'
  resolveGoal(io)
}

/** 目标完成 ⇒ 弹槽（`switches` 不变式：每次弹槽只记一个原因）。 */
export function completeGoal(io: TrackingIO): void {
  io.stats.switches += 1
  io.stats.completed += 1
  advanceGoal(io)
}

/**
 * **A1 实体重锚**（每拍）：matchKey 的 tier/bonus 必须相等、中心格漂移 ≤ `driftBudget()`，
 * 在存活敌人里取最近者；命中即更新驾驶目标格（敌人移动 ⇒ 重规划），连续
 * `A1_MISMATCH_PATIENCE` 拍失配 ⇒ `valid=0` 弹槽。返回 false = 已弹槽。
 */
export function reanchor(io: TrackingIO): boolean {
  const g = io.goals[io.goalIdx]
  if (!g || (g.targetKind ?? 1) !== 2 || !io.goalCell) return true
  const key = unpackMatchKey(g.matchKey ?? 0)
  const last = io.lastKnownCell ?? decodeCell26(key.cell26)
  let best = matchEntity(
    io.world,
    key,
    last,
    driftBudget(io.world.frame, io.goalsFrame, io.lastMatchFrame),
    g.trackId,
  )
  // HUNT/ATTACK 宽松匹配（A/B）：身份失配时退化为最近存活敌车（清场语义，身份不重要）。
  if (!best && io.relaxMatch && (g.type === GOAL_HUNT || g.type === GOAL_ATTACK) && last.col >= 0) {
    const allowed = goalTrackIds(io.goals)
    if (allowed.size > 0) best = nearestEnemy(io.world, last, allowed)
  }
  if (!best) {
    io.stats.mismatches += 1
    io.mismatchStreak += 1
    if (io.mismatchStreak >= A1_MISMATCH_PATIENCE) {
      // 区分「敌人没了」与「敌人在但认不出」：活敌人一拍的位移不可能超出漂移窗口，
      // 所以「无候选 + 跟踪对象已不在场上/已死」= 目标已消灭，不是匹配失败。
      const tracked =
        io.trackedId === null ? undefined : io.world.allTanks.find((t) => t.id === io.trackedId)
      if (io.trackedId !== null && (!tracked || !tracked.alive)) io.stats.targetGone += 1
      else io.stats.invalid += 1
      io.stats.switches += 1
      io.mismatchStreak = 0
      advanceGoal(io)
      return false
    }
    return true // 窗口内允许短暂丢失：本拍继续朝最后确认的格走
  }
  io.mismatchStreak = 0
  io.stats.reanchors += 1
  io.lastMatchFrame = io.world.frame
  if (io.trackedId !== null && io.trackedId !== best.id) io.stats.idSwitches += 1
  if (io.trackedId !== best.id) {
    io.trackedHp = best.hp
    io.trackedHitCount = best.hitCount ?? 0
  }
  io.trackedId = best.id
  io.lastKnownCell = centerCell(best)
  let cell = tankCell(best)
  if (g.type === GOAL_HUNT || g.type === GOAL_ATTACK) {
    const player = io.selfTank()
    const stance = player ? io.chooseStance(player, best) : null
    if (stance) cell = stance
  }
  if (!io.goalCell || io.goalCell.col !== cell.col || io.goalCell.row !== cell.row) {
    io.goalCell = cell
    io.goalSeq += 1 // 目标动了 ⇒ 下一次 drive 必须重规划
    io.replanTimer = 0
  }
  return true
}

/**
 * 命中判定：跟踪目标 hp 下降 / 非致命命中计数上升 ⇒ `stats.hits++`。
 *
 * **完成判据（2026-12-13 用户口径）**：
 *   · `SHOOT` = **狙击位置**，不是打击目标 ⇒ **命中不完成、击杀也不完成**。结束只由目标层决定
 *     （`auto-goal.ts` 的四种变化：基地威胁 / 被炮口覆盖 / 高价值道具 / 长时间没有目标）。
 *   · `HUNT`/`ATTACK` = **击杀才完成**（2026-12-10 修正：旧版按命中弹槽 ⇒ 清不了场）。
 *   目标被消灭（不再在场上/`alive=false`）由 `targetGone` 兜底计数（实体 SHOOT 的旧臂仍走这里）。
 */
export function checkHit(io: TrackingIO): void {
  if (io.trackedId === null) return
  const g = io.goals[io.goalIdx]
  const type = g?.type ?? GOAL_NONE
  const enemy = io.world.allTanks.find((t) => t.id === io.trackedId)
  if (!enemy || !enemy.alive) {
    if (type === GOAL_HUNT || type === GOAL_ATTACK) completeGoal(io)
    return
  }
  const hits = enemy.hitCount ?? 0
  const damaged = enemy.hp < io.trackedHp || hits > io.trackedHitCount
  io.trackedHp = enemy.hp
  io.trackedHitCount = hits
  // 瞄敌连续未中账本（用户口径 2026-12-21 g183）：**冰冻期**连续两发射向敌人却没命中
  // ⇒ 清空当前对齐站位并强制重规划；不弹槽换目标。
  // 非冰冻期只在「站定空放」时同样处理（移动中未中多为提前量/目标移动，不该频繁换站位）。
  const playerMoving = io.selfTank()?.moving ?? false
  const armed = io.world.freezeTimer > 0 || !playerMoving
  if (!armed) {
    io.aimMisses = 0
    io.aimShotPending = false
  } else {
    const trigger = trackAimMisses(
      io,
      io.world.fireDone > io.lastFireDoneSeen,
      enemyHitTotal(io.world),
      damaged,
      FREEZE_AIM_MISS_LIMIT,
    )
    io.lastFireDoneSeen = io.world.fireDone
    if (trigger) {
      // 更改对齐站位：清掉站位/路径缓存并强制重规划（不弹槽换目标）。
      io.stanceCell = null
      io.path = []
      io.replanTimer = 0
    }
  }
  if (!damaged) return
  io.stats.hits += 1
  if (io.leadPending) {
    io.stats.leadHits += 1
    io.leadPending = false
  }
  if ((type === GOAL_HUNT || type === GOAL_ATTACK) && enemy.hp <= 0) completeGoal(io)
}

/** 「瞄敌连续未中」账本（纯状态，便于单测）。 */
export interface AimMissState {
  aimMisses: number
  aimShotPending: boolean
  aimShotSnapshot: number
}

/**
 * 连续未中记账（用户口径 2026-12-21 g183）：本拍真的开火（`world.fireDone` 增长）后，
 * 若全场敌车命中计数没有上涨，这一发记为未中；连续 `limit` 发未中返回 true（应更改对齐站位）。
 * 命中/击杀会清零；纯函数、只读传入计数。
 */
export function trackAimMisses(
  s: AimMissState,
  firedNow: boolean,
  totalHits: number,
  damaged: boolean,
  limit: number,
): boolean {
  if (firedNow) {
    if (s.aimShotPending) s.aimMisses += 1
    s.aimShotPending = true
    s.aimShotSnapshot = totalHits
  } else if (s.aimShotPending && totalHits > s.aimShotSnapshot) {
    s.aimShotPending = false
    s.aimMisses = 0
  }
  if (damaged) {
    s.aimShotPending = false
    s.aimMisses = 0
    return false
  }
  if (s.aimMisses >= limit) {
    s.aimMisses = 0
    s.aimShotPending = false
    return true
  }
  return false
}

/** 全场敌车命中计数总和（「这一发有没有打中任何敌人」的口径，零分配）。 */
export function enemyHitTotal(world: World): number {
  let sum = 0
  // 只统计敌车：直接读 `world.tanks`（敌车数组），免 `allTanks` 视图校验与遍历玩家/友军。
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.alive && t.allegiance === 'enemy') sum += t.hitCount ?? 0
  }
  return sum
}

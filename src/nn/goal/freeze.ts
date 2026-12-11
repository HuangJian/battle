/**
 * freeze.ts — 冰冻期（`world.freezeTimer > 0`）的目标编排（Stage 1.2，规则；`tests/nn/goal-freeze.test.ts`）。
 *
 * FREEZE 是**阶段**不是目标（G-5）。冰期敌人不动、不开枪，是零风险窗口：
 *   · 消除隐患 = 把「冰后会打基地 / 会贴脸」的敌车先清掉（defend 的冰期形态）；
 *   · 扩大战果 = 追着冻住的敌车打（hunt/shoot）；
 *   · 拾取道具 = 道具在冰期不会消失（`POWERUP_TIMEOUT_MS` 与冻结无关），但冰后就没这么安全。
 *
 * 优先级来自人类录像普查（`tools/sim/freeze-census.ts`，x121 · 83 段 · 97,063 冻结拍）：
 *   | 条件 | 人类行为 |
 *   |---|---|
 *   | 最近敌 ≤6 格 | 交战 86–94% 拍（与道具远近基本无关） |
 *   | 最近敌 7–10 格 | 交战 75–86% 拍（早期更偏交战，后期略降） |
 *   | 最近敌 ≥11 格 | 交战 50–66%，拾取 10–20%，两者兼有 5–7% |
 *   | 敌距 ≤2 + 道具 ≤2 | 先捡（3–4 格敌距时拾取 94%，n=50） |
 *   | 冰期受击 | 0.0–2.2 / 千拍（平静期 34.6）⇒ 激进不挨打 |
 *   | 冰期产出 | 5.23 击杀 / 2.23 拾取 每段（占全剧 18% 击杀、26% 拾取） |
 *
 * ⇒ 默认策略（2026-12-11 配对 A/B `tools/sim/freeze-gap.ts` 定值，83 段 / 105k 拍）：
 *   · **基地威胁 P0**（冰后一发拆家的车）；
 *   · **冻结道具 P1**（捡到 = `freezeTimer += 20s`；人类冰期段长 p90 1,720 拍）；
 *   · **near 3**：敌在 10 格内先打，但脚边 ≤3 格道具有优先权（普查：敌 5–6 + 道具 ≤2 时人类 73% 先捡）；
 *   · **后期（剩余 ≤25%）拾取优先**（交战半径 0、拾取半径 14）：人类晚期拾取 2.60/千拍 vs 交战 3.90/千拍。
 *   配对读数（对同一批片段的人类续播，含调度器的 `stallAbandonTicks=120`）：击杀 452 vs 426、
 *   命中 1,241 vs 1,137、拾取 179 vs 191、耗时 103.6k vs 105.8k 拍、冰期受击 0.08 vs 0.01 /千拍。
 *   三项残余复查（冻结道具刷出数 / mid 半径 / 顶车死锁）见 `reports/freeze-executor-20261211.md §5.1`。
 */
import {
  BASE_POS,
  CELL,
  GRID,
  POWERUP_DURATION_MS,
  POWERUP_TIMEOUT_MS,
  TICK_MS,
} from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { isPassable } from '../../utils/grid-search'
import { GOAL_HUNT, GOAL_NAVIGATE, GOAL_PICKUP, type GoalTokenLike } from './types'
import { centerCell, enemiesByDistance } from './grid'
import { laneAhead } from './seal'
import { ROUTE_TICKS_PER_CELL } from './tuning'
import { matchKeyOf } from '../goal-set'

export type FreezePhase = 'early' | 'mid' | 'late'
export type FreezeReason = 'base' | 'engage' | 'pickup' | 'reposition' | 'none'

export interface FreezePolicyOptions {
  /** 基地威胁半径（格）：`laneAhead ∈ {base, ring}` 且敌车离基地 ≤ 它 ⇒ P0。缺省 12（defend 族同口径）。 */
  baseThreatCells?: number
  /** 交战半径：最近敌 ≤ 它 ⇒ 交战优先。缺省 10。 */
  engageCells?: number
  /** 后期交战半径。缺省 **0**（普查：人类晚期只在 ≤6 格仍交战，且整体转向拾取/回位）。 */
  lateEngageCells?: number
  /** 拾取半径（格）。缺省 **14**（后期拾取优先；早期/中期只在没有 10 格内敌人时用作兜底）。 */
  pickupCells?: number
  /**
   * 优先级模式（A/B 用）：
   *   · `near`（缺省）：敌在交战半径内先打，但脚边 ≤`pickupNearCells` 格道具有优先权；
   *   · `combat`：敌方优先（旧缺省臂）；
   *   · `underfoot`：道具 ≤2 格先捡（脚边），其余同 combat；
   *   · `item`：道具 ≤ 拾取半径就先捡（拾取优先臂）。
   */
  mode?: 'combat' | 'underfoot' | 'item' | 'near'
  /** `near` 模式的拾取半径（格）。缺省 3。 */
  pickupNearCells?: number
  /** 中期（25–66%）专用的脚边拾取半径（格）；缺省 = `pickupNearCells`（3）。 */
  midPickupNearCells?: number
  /** 后期阈值（归一化剩余）。缺省 0.25（plan §4.2 用户先验）。 */
  lateRem?: number
  /** 早期阈值。缺省 0.66。 */
  earlyRem?: number
  /** 副目标：主目标为 HUNT 时，脚边道具（≤ 该格数）挂第二槽。缺省 2，0 = 关。 */
  secondaryPickupCells?: number
  /** 副目标：主目标为 PICKUP 时，近敌（≤ 该格数）挂第二槽。缺省 6，0 = 关。 */
  secondaryHuntCells?: number
  /**
   * **冻结道具优先**（2026-12-11 普查追加）：冰期捡到 `freeze` 道具 = `freezeTimer += 20s`，
   * 是人类冰期比执行器长的唯一来源（人类冻结段 p90 1,720 拍 vs 执行器 1,199 拍）。
   * 缺省 **true**（配对 A/B：击杀 433→449、命中 1,175→1,249、拾取 127→151、冰拍 +2.4k）。
   */
  freezeItemFirst?: boolean
  /**
   * 道具到期紧急度（拍）：`剩余寿命 − 路线耗时 ≤ 该值` 的道具插队拾取（不止冻结道具）。
   * 缺省 0 = 关。`ROUTE_TICKS_PER_CELL` 与控制器 `itemSlackTicks()` 同口径。
   */
  itemUrgencyTicks?: number
  /**
   * **顺路拾取**（并行载体，0 = 关）：主目标是 HUNT 时，若某道具满足
   * `(玩家→道具)+(道具→目标) − (玩家→目标) ≤ N`，把它并进目标集。控制器按 canonical 序
   * 把 PICKUP 排在 HUNT 前 ⇒ 先顺手捡、再回到目标，不打断主线（副槽完成率单独报）。
   */
  onRoutePickupCells?: number
  /** 跳过这些敌车 id（调度器用来跳过已判不可达的目标；只影响实体目标的候选）。 */
  skipEnemyIds?: ReadonlySet<number>
}

export interface FreezePlan {
  phase: FreezePhase
  reason: FreezeReason
  /** 1–2 个目标（主槽在前；控制器按 canonical 序执行，副槽在弹空后接手）。 */
  goals: GoalTokenLike[]
  /**
   * 顺路拾取（并行，不走 canonical 序）：主目标 HUNT 时顺路去踩一脚的道具格。
   * 由 `GoalController.setDetour()` 执行，捡到/消失后自动回主线，不打断主目标。
   */
  detour?: { cell: number; itemId: number }
  /** 集合签名（类型 + 身份/格），用于「计划没变就不重注入」。 */
  signature: string
}

const DEFAULTS = {
  baseThreatCells: 12,
  engageCells: 10,
  /** 后期（剩余 ≤25%）交战半径：普查晚期人类交战率降到 44–58%（≤6 格才打），
   *  后半段以「捡道具 / 回位」为主。0 = 只有敌车与我同格才交战（后期拾取优先臂）。 */
  lateEngageCells: 0,
  pickupCells: 14,
  pickupNearCells: 3,
  midPickupNearCells: 3,
  mode: 'near' as const,
  lateRem: 0.25,
  earlyRem: 0.66,
  secondaryPickupCells: 2,
  secondaryHuntCells: 6,
  freezeItemFirst: true,
  itemUrgencyTicks: 0,
  onRoutePickupCells: 0,
}

/** 归一化剩余（>1 表示叠加，按 1 处理；阶段只看剩余比例）。 */
export function freezeRemaining(world: World): number {
  if (world.freezeTimer <= 0) return 0
  return Math.min(1, world.freezeTimer / POWERUP_DURATION_MS)
}

export function freezePhaseOf(rem: number, opts: FreezePolicyOptions = {}): FreezePhase {
  const earlyRem = opts.earlyRem ?? DEFAULTS.earlyRem
  const lateRem = opts.lateRem ?? DEFAULTS.lateRem
  if (rem > earlyRem) return 'early'
  if (rem > lateRem) return 'mid'
  return 'late'
}

const cellDist = (a: { col: number; row: number }, b: { col: number; row: number }): number =>
  Math.abs(a.col - b.col) + Math.abs(a.row - b.row)

/** 26 网格中心格 → 25×25 顶点（2×2 左上角）；砖可凿（`breakBrick`），钢/水/基地不可站。 */
export function vertexForCell(world: World, col: number, row: number): number {
  const cands: ReadonlyArray<readonly [number, number]> = [
    [col, row],
    [col - 1, row],
    [col, row - 1],
    [col - 1, row - 1],
  ]
  for (let i = 0; i < cands.length; i++) {
    const [c, r] = cands[i]!
    if (c < 0 || r < 0 || c >= GRID - 1 || r >= GRID - 1) continue
    if (isPassable(world.tileMap, c, r, false, true)) return r * (GRID - 1) + c
  }
  return -1
}

function huntGoal(world: World, enemy: Tank): GoalTokenLike {
  const c = centerCell(enemy)
  const v = vertexForCell(world, c.col, c.row)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    cell: v >= 0 ? v : 0,
    matchKey: matchKeyOf(enemy.aiState?.level, !!enemy.bonus, c.col, c.row),
    trackId: enemy.id,
  }
}

function pickupGoal(
  world: World,
  pu: { x: number; y: number; w: number; h: number },
): GoalTokenLike | null {
  const col = Math.floor((pu.x + pu.w / 2) / CELL)
  const row = Math.floor((pu.y + pu.h / 2) / CELL)
  const v = vertexForCell(world, col, row)
  if (v < 0) return null
  return { type: GOAL_PICKUP, targetKind: 1, cell: v }
}

/**
 * 冰期目标编排（纯函数，只读世界）。
 *
 * 输出顺序 = 主槽在前。`signature` 只含「类型 + 身份/格」，目标移动（matchKey 的 cell26 变）
 * 不改变签名 ⇒ 调用方可以「签名没变就不重注入」，避免 `setGoals` 每拍清零追击状态
 * （defend1 的 dispatch(all) 教训：中途换人 85.4% vs 不换 91.2%）。
 */
export function planFreezeGoals(world: World, opts: FreezePolicyOptions = {}): FreezePlan {
  const o = { ...DEFAULTS, ...opts }
  const rem = freezeRemaining(world)
  const phase = freezePhaseOf(rem, o)
  const player = world.player
  const empty: FreezePlan = { phase, reason: 'none', goals: [], signature: '' }
  if (!player || !player.alive) return empty

  const enemies = enemiesByDistance(world, player).filter(
    (e) => !opts.skipEnemyIds || !opts.skipEnemyIds.has(e.id),
  )
  const pc = centerCell(player)
  const baseCell = { col: BASE_POS.col, row: BASE_POS.row }
  const dists = enemies.map((e) => cellDist(pc, centerCell(e)))

  // 道具（存活、未过期由世界自己管；按到玩家中心格距离升序）
  const items: Array<{
    pu: (typeof world.powerUps)[number]
    d: number
    type: string
    c: { col: number; row: number }
    /** 剩余寿命 − 路线耗时（拍）；<0 = 按最慢速度已赶不上（与控制器 `itemSlackTicks()` 同口径）。 */
    slack: number
  }> = []
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const c = {
      col: Math.floor((pu.x + pu.w / 2) / CELL),
      row: Math.floor((pu.y + pu.h / 2) / CELL),
    }
    const d = cellDist(pc, c)
    const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS)
    items.push({ pu, d, type: pu.type, c, slack: lifeTicks - d * ROUTE_TICKS_PER_CELL })
  }
  items.sort((a, b) => a.d - b.d || a.pu.id - b.pu.id)

  const engageCells = phase === 'late' ? o.lateEngageCells : o.engageCells
  const dE = dists.length > 0 ? dists[0]! : -1
  const dI = items.length > 0 ? items[0]!.d : -1

  const goals: GoalTokenLike[] = []
  let reason: FreezeReason = 'none'
  let detour: FreezePlan['detour']

  // P0：基地威胁 —— 冰期零风险，先把「冰后一发拆家」的车清掉（人类 DEFEND 标签 11–22% 拍）。
  let threat: Tank | null = null
  let threatD = Infinity
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const lane = laneAhead(world, e)
    if (lane !== 'base' && lane !== 'ring') continue
    const db = cellDist(centerCell(e), baseCell)
    if (db > o.baseThreatCells) continue
    if (db < threatD) {
      threat = e
      threatD = db
    }
  }
  if (threat) {
    goals.push(huntGoal(world, threat))
    reason = 'base'
  } else {
    const nearItem = items[0] ? pickupGoal(world, items[0].pu) : null
    const huntFirst = enemies[0] ? huntGoal(world, enemies[0]) : null
    // 冻结道具（最近、且按最慢路线也赶得上）：捡到 = +20s 零风险窗口。
    let freezeItem: (typeof items)[number] | null = null
    // 到期紧急道具：所有存活道具里 slack 最小的那个（不止冻结道具）。
    let urgentItem: (typeof items)[number] | null = null
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!
      if (it.type === 'freeze' && it.slack > 0 && !freezeItem) freezeItem = it
      if (!urgentItem || it.slack < urgentItem.slack) urgentItem = it
    }
    const nearCells =
      phase === 'mid' ? (o.midPickupNearCells ?? o.pickupNearCells) : o.pickupNearCells
    const wantItemFirst =
      o.mode === 'item'
        ? dI >= 0 && dI <= o.pickupCells
        : o.mode === 'underfoot'
          ? dI >= 0 && dI <= 2
          : o.mode === 'near'
            ? dI >= 0 && dI <= nearCells
            : false
    const freezeGoal =
      o.freezeItemFirst && freezeItem && freezeItem.slack > 0
        ? pickupGoal(world, freezeItem.pu)
        : null
    const urgentGoal =
      o.itemUrgencyTicks > 0 && urgentItem && urgentItem.slack <= o.itemUrgencyTicks
        ? pickupGoal(world, urgentItem.pu)
        : null
    if (freezeGoal) {
      goals.push(freezeGoal)
      reason = 'pickup'
    } else if (urgentGoal) {
      goals.push(urgentGoal)
      reason = 'pickup'
    } else if (wantItemFirst && nearItem) {
      goals.push(nearItem)
      reason = 'pickup'
    } else if (huntFirst && dE >= 0 && dE <= engageCells) {
      goals.push(huntFirst)
      reason = 'engage'
    } else if (nearItem && dI >= 0 && dI <= o.pickupCells) {
      goals.push(nearItem)
      reason = 'pickup'
    } else if (huntFirst) {
      goals.push(huntFirst)
      reason = 'engage'
    } else if (nearItem) {
      goals.push(nearItem)
      reason = 'pickup'
    } else {
      // 无敌人无道具：回基地（后期「回安全位」的规则形态；不站开阔地）。
      const v = vertexForCell(world, BASE_POS.col, BASE_POS.row)
      if (v >= 0) {
        goals.push({ type: GOAL_NAVIGATE, targetKind: 1, cell: v })
        reason = 'reposition'
      }
    }
    // 副目标（并发载体）：主目标打人时脚边道具顺路；主目标捡东西时近敌顺手打。
    if (
      reason === 'engage' &&
      o.secondaryPickupCells > 0 &&
      nearItem &&
      dI <= o.secondaryPickupCells
    ) {
      goals.push(nearItem)
    } else if (
      reason === 'pickup' &&
      o.secondaryHuntCells > 0 &&
      huntFirst &&
      dE >= 0 &&
      dE <= o.secondaryHuntCells
    ) {
      goals.push(huntFirst)
    }
    // 顺路拾取（并行，2026-12-11）：主目标是 HUNT 时，绕行 ≤ N 格的道具挂 `detour`。
    // 与「副槽」不同：它由控制器直接把 A* 目的地换成道具格，捡到即回主线，不重置追击状态。
    if (o.onRoutePickupCells > 0 && reason === 'engage' && enemies[0]) {
      const ec = centerCell(enemies[0])
      const direct = cellDist(pc, ec)
      let best: (typeof items)[number] | null = null
      let bestExtra = Infinity
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!
        if (it.slack <= 0) continue
        const extra = cellDist(pc, it.c) + cellDist(it.c, ec) - direct
        if (extra >= 0 && extra <= o.onRoutePickupCells && extra < bestExtra) {
          best = it
          bestExtra = extra
        }
      }
      if (best) {
        const g = pickupGoal(world, best.pu)
        if (g && g.cell !== undefined) detour = { cell: g.cell, itemId: best.pu.id }
      }
    }
  }

  let signature = ''
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (i > 0) signature += '|'
    signature += g.trackId !== undefined ? `${g.type}:e${g.trackId}` : `${g.type}:c${g.cell ?? -1}`
  }
  return { phase, reason, goals, detour, signature }
}

/**
 * freeze.ts — 冰冻期（`world.freezeTimer > 0`）的目标编排（Stage 1.2，规则；`tests/nn/goal-freeze.test.ts`）。
 *
 * FREEZE 是**阶段**不是目标（G-5）。冰期敌人不动、不开枪，是零风险窗口：
 *   · 消除隐患 = 把「冰后会打基地 / 会贴脸」的敌车先清掉（defend 的冰期形态）；
 *   · 扩大战果 = 追着冻住的敌车打（hunt/shoot）；
 *   · 拾取道具 = 道具在冰期不会消失（`POWERUP_TIMEOUT_MS` 与冻结无关），但冰后就没这么安全。
 *
 * 优先级来自人类录像普查（`tools/sim/human-replay/freeze-census.ts`，x121 · 83 段 · 97,063 冻结拍）：
 *   | 条件 | 人类行为 |
 *   |---|---|
 *   | 最近敌 ≤6 格 | 交战 86–94% 拍（与道具远近基本无关） |
 *   | 最近敌 7–10 格 | 交战 75–86% 拍（早期更偏交战，后期略降） |
 *   | 最近敌 ≥11 格 | 交战 50–66%，拾取 10–20%，两者兼有 5–7% |
 *   | 敌距 ≤2 + 道具 ≤2 | 先捡（3–4 格敌距时拾取 94%，n=50） |
 *   | 冰期受击 | 0.0–2.2 / 千拍（平静期 34.6）⇒ 激进不挨打 |
 *   | 冰期产出 | 5.23 击杀 / 2.23 拾取 每段（占全剧 18% 击杀、26% 拾取） |
 *
 * ⇒ 默认策略（2026-12-11 配对 A/B `tools/sim/human-replay/freeze-gap.ts` 定值，83 段 / 105k 拍）：
 *   · **基地威胁 P0**（冰后一发拆家的车）；
 *   · **冻结道具 P1**（捡到 = `freezeTimer += 20s`；人类冰期段长 p90 1,720 拍）；
 *   · **near 3**：敌在 10 格内先打，但脚边 ≤3 格道具有优先权（普查：敌 5–6 + 道具 ≤2 时人类 73% 先捡）；
 *   · **后期（剩余 ≤25%）拾取优先**（交战半径 0、拾取半径 14）：人类晚期拾取 2.60/千拍 vs 交战 3.90/千拍。
 *   配对读数（含调度器的 `stallAbandonTicks=120`）：
 *   x121 83 段 击杀 456 vs 426 / 命中 1,254 vs 1,137 / 拾取 181 vs 191 / 103.4k vs 105.8k 拍；
 *   x185 127 段 击杀 697 vs 696 / 命中 1,940 vs 1,894 / 拾取 282 vs 289 / 166.9k vs 169.1k 拍。
 *   `mode:'score'`（纯 A* 距离打分 + 密度/火线/boom 折扣）是对照臂：两套语料上都低于本缺省
 *   （x185：659/1,839/240），**不作缺省**；依据见 `DECISIONS §2026-12-12-freeze-score-vs-fixed`。
 */
import {
  BASE_POS,
  CELL,
  DIR_VECTORS,
  GRID,
  POWERUP_DURATION_MS,
  POWERUP_TIMEOUT_MS,
  TICK_MS,
  type Direction,
} from '../../../constants'
import type { World } from '../../../game/World'
import type { PowerUp, Tank } from '../../../types'
import { isPassable } from '../../../utils/grid-search'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  type GoalTokenLike,
} from '../contracts/types'
import { centerCell, enemiesByDistance, tankCell } from '../core/grid'
import { pickStance } from '../predict/aim'
import { freezePath, routeLen, ROUTE_UNREACHABLE } from '../nav/navigation'
import { laneAhead } from '../core/seal'
import { ROUTE_TICKS_PER_CELL } from '../contracts/tuning'
import { matchKeyOf } from '../contracts/goal-set'
import { cellShootsBase } from '../core/base-threat'
import { defendThreats } from './defend-threat'
import { southLanePriorityThreat } from '../predict/south-strike'
import { dBaseOf } from '../core/goal-geom'
import { threatScore } from './goal-threat-score'
import type { FreezePhase, FreezeReason } from '../contracts/goal'
import { DEFAULT_FREEZE_POLICY_OPTIONS, DEFAULT_GOAL_OPTIONS } from '../contracts/options'
import type { FreezePolicyOptions, AutoGoalOptions } from '../contracts/options'
import {
  bonusPickupRank,
  enemyBaseKillTicks,
  isMediumOrLowValuePickup,
  pickupAllowedForTank,
} from './pickup-policy'

export type { FreezePhase, FreezeReason } from '../contracts/goal'

/** 合并缺省后的选项（除 `skipEnemyIds` 外全部必填）。 */
type FreezeOpts = Required<Omit<FreezePolicyOptions, 'skipEnemyIds'>> &
  Pick<FreezePolicyOptions, 'skipEnemyIds'>

export type { FreezePolicyOptions } from '../contracts/options'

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

const DEFAULTS = DEFAULT_FREEZE_POLICY_OPTIONS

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

/**
 * 冰期必捡：freeze（任意地点）+ 最后 3 秒列表内道具。
 * 2026-12-25 用户口径修订（hard-s08）：「freeze 期间 hunt 优先级高于中低价值 pickup；
 * freeze 快结束时才去捡中价值 pickup」⇒ 撤销 s36 的「非冰末 10 格内 tank/star 立即必捡」，
 * tank/star 等中价值由下方 FREEZE_LAST3_TYPES 在最后 3 秒统一必捡。
 */
export const FREEZE_LAST3_MS = 3000
export const FREEZE_LAST3_TYPES: ReadonlySet<string> = new Set([
  'bomb',
  'fence',
  'emp',
  'shield',
  'tank',
  'star',
  'guard',
  'frenzy',
  'rewind',
  'sacrifice',
])

/** 该道具在冰期是否属于「必须立即捡」：freeze 本身，或最后 3 秒的 `FREEZE_LAST3_TYPES`。 */
export function isFreezeMandatoryPickup(
  world: World,
  _player: Tank,
  type: string,
  _col: number,
  _row: number,
): boolean {
  if (world.freezeTimer <= 0) return false
  if (type === 'freeze') return true
  if (world.freezeTimer <= FREEZE_LAST3_MS && FREEZE_LAST3_TYPES.has(type)) return true
  return false
}

/** 冰期候选道具（含剩余寿命与路线余量）。 */
interface FreezeItem {
  pu: PowerUp
  d: number
  type: string
  c: { col: number; row: number }
  /** 剩余寿命 − 路线耗时（拍）；<0 = 按最慢速度已赶不上（与控制器 `itemSlackTicks()` 同口径）。 */
  slack: number
}

/** 候选格周围的「敌人 + 道具」密度（曼哈顿半径内计数；候选自身计 1）。 */
function densityAt(
  c: { col: number; row: number },
  enemies: readonly Tank[],
  items: readonly FreezeItem[],
  radius: number,
): number {
  let n = 0
  for (let i = 0; i < enemies.length; i++) {
    if (cellDist(c, centerCell(enemies[i]!)) <= radius) n += 1
  }
  for (let i = 0; i < items.length; i++) {
    if (cellDist(c, items[i]!.c) <= radius) n += 1
  }
  return n
}

/** 击杀该敌人还需要几发（`ceil(hp / 玩家每发伤害)`；满血 armor 4 发就是这么来的）。 */
function shotsToKill(player: Tank, e: Tank): number {
  return Math.max(1, Math.ceil(e.hp / Math.max(1, player.damage)))
}

/** 击杀耗时折算成「格」（拍 / `ROUTE_TICKS_PER_CELL`），与绕路代价相加。 */
function killCostCells(player: Tank, e: Tank): number {
  const cd = Math.max(1, Math.round((player.nextFireInterval ?? 0) / TICK_MS))
  return (shotsToKill(player, e) * cd) / ROUTE_TICKS_PER_CELL
}

/**
 * 走到「能火线覆盖该敌人」的站位的 A* 距离（用户 2026-12-12：不是走到敌人格的 A* 距离）。
 * `pickStance` 的 1..5 格站位就是「有射击面」的位置；找不到/不可达才退到敌人格。
 * **坐标口径**：`findPath` 是 2×2 坦克的**左上角**格（`tankCell`），不是中心格；
 * 用中心格会整体偏一格，窄处大量误判不可达（2026-12-12 修）。
 */
function coverLen(world: World, player: Tank, from: { col: number; row: number }, e: Tank): number {
  const st = pickStance(world, player, e, false, true, null, false)
  if (st.cell) {
    const l = routeLen(world, from, st.cell, player)
    if (l < ROUTE_UNREACHABLE) return l
  }
  return routeLen(world, from, tankCell(e), player)
}

/** 固定优先级的 HUNT 选靶：最近邻 ±2 格内，优先「在火线走廊上 → 还需几发最少 → 最近」。 */
function pickHuntTarget(
  player: Tank,
  pc: { col: number; row: number },
  enemies: readonly Tank[],
): Tank | null {
  if (enemies.length === 0) return null
  let nearest = Infinity
  for (let i = 0; i < enemies.length; i++) {
    const d = cellDist(pc, centerCell(enemies[i]!))
    if (d < nearest) nearest = d
  }
  let best: Tank | null = null
  let bestLine = false
  let bestShots = Infinity
  let bestD = Infinity
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const c = centerCell(e)
    const d = cellDist(pc, c)
    if (d > nearest + 2) continue
    const line = onFacingLine(player, pc, c)
    const s = shotsToKill(player, e)
    const better =
      !best || (line !== bestLine ? line : s < bestShots || (s === bestShots && d < bestD))
    if (better) {
      best = e
      bestLine = line
      bestShots = s
      bestD = d
    }
  }
  return best ?? enemies[0]!
}

/** 固定优先级的道具选靶：最近 ±2 格内优先「在火线走廊上」的那个（开火后沿火线顺路捡）。 */
function pickItemTarget(
  player: Tank,
  pc: { col: number; row: number },
  items: readonly FreezeItem[],
): FreezeItem | null {
  if (items.length === 0) return null
  let nearest = Infinity
  for (let i = 0; i < items.length; i++) {
    const d = items[i]!.d
    if (d < nearest) nearest = d
  }
  let best: FreezeItem | null = null
  let bestLine = false
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.d > nearest + 2) continue
    const line = onFacingLine(player, pc, it.c)
    if (!best || (line && !bestLine) || (line === bestLine && it.d < best.d)) {
      best = it
      bestLine = line
    }
  }
  return best ?? items[0]!
}

/**
 * 冰期「冷却期顺路」：返回玩家**朝向上**（横向 ≤1 格）且 A* 可达的最近道具（≤ `maxCells` 格，缺省 4）。
 * 调度器在 HUNT 开火冷却时用它 `setDetour`：保持火线覆盖的同时向下一件道具移动
 * （用户 2026-12-12）。没有合格道具 ⇒ null（不改变主线）。
 */
export function freezeCooldownItem(
  world: World,
  maxCells = 4,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): { cell: number; itemId: number } | null {
  const p = player !== undefined ? player : world.player
  if (!p || !p.alive || world.freezeTimer <= 0) return null
  const pc = centerCell(p)
  const from = tankCell(p)
  let best: { cell: number; itemId: number; len: number } | null = null
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(p, pu.type)) continue
    const c = {
      col: Math.floor((pu.x + pu.w / 2) / CELL),
      row: Math.floor((pu.y + pu.h / 2) / CELL),
    }
    if (!onFacingLine(p, pc, c)) continue
    const g = pickupGoal(world, pu)
    if (!g || g.cell === undefined) continue
    const vc = { col: g.cell % (GRID - 1), row: Math.floor(g.cell / (GRID - 1)) }
    const len = routeLen(world, from, vc, p)
    if (len >= ROUTE_UNREACHABLE || len > maxCells) continue
    if (!best || len < best.len) best = { cell: g.cell, itemId: pu.id, len }
  }
  return best ? { cell: best.cell, itemId: best.itemId } : null
}

/** 候选是否落在玩家当前朝向的射线走廊里（横向 ≤1 格，且在前方）。 */
function onFacingLine(
  player: Tank,
  pc: { col: number; row: number },
  c: { col: number; row: number },
): boolean {
  const dx = c.col - pc.col
  const dy = c.row - pc.row
  if (player.dir === 'up') return dy < 0 && Math.abs(dx) <= 1
  if (player.dir === 'down') return dy > 0 && Math.abs(dx) <= 1
  if (player.dir === 'left') return dx < 0 && Math.abs(dy) <= 1
  return dx > 0 && Math.abs(dy) <= 1
}

function goalSig(goal: GoalTokenLike): string {
  return goal.trackId !== undefined
    ? `${goal.type}:e${goal.trackId}`
    : `${goal.type}:c${goal.cell ?? -1}`
}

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

interface ScoreCand {
  kind: 'enemy' | 'item'
  /** A* 路线长度（格）。 */
  len: number
  /** 排序分 = 路线长度 − 折扣项。 */
  score: number
  dense: number
  id: number
  goal: GoalTokenLike
  enemy?: Tank
  item?: FreezeItem
  baseThreat: boolean
}

/**
 * `score` 模式（用户 2026-12-12 口径）：**不设固定优先级**，敌人/道具一起按 A* 路线长度打分：
 *   · 距离接近（≤ `densityToleranceCells`）时选「周围敌人+道具更密集」的方向；
 *   · 中/后期给「威胁基地的敌人」与 freeze/fence/bomb 道具加路线折扣；
 *   · boom 击杀不掉道具 ⇒ 最近 bonus 车只比 boom 多绕 ≤ `boomEliteMarginCells` 格时先点杀它。
 */
function planScoreGoals(
  world: World,
  o: FreezeOpts,
  phase: FreezePhase,
  player: Tank,
  pc: { col: number; row: number },
  enemies: readonly Tank[],
  items: readonly FreezeItem[],
): FreezePlan {
  const baseCell = { col: BASE_POS.col, row: BASE_POS.row }
  const midLate = phase !== 'early'
  const from = tankCell(player) // findPath 口径：2×2 坦克左上角
  const cands: ScoreCand[] = []
  for (let i = 0; i < enemies.length; i++) {
    const e = enemies[i]!
    const ec = centerCell(e)
    const lane = laneAhead(world, e)
    const baseThreat =
      (lane === 'base' || lane === 'ring') && cellDist(ec, baseCell) <= o.baseThreatCells
    // 后期硬闸（A/B）：远离玩家且不威胁基地的敌人不进候选 ⇒ 晚期专心扫道具（同缺省臂
    // `lateEngageCells=0` 的效果；基地威胁照旧优先）。
    if (
      phase === 'late' &&
      o.lateEnemyMaxCells > 0 &&
      !baseThreat &&
      cellDist(pc, ec) > o.lateEnemyMaxCells
    )
      continue
    // 打击成本 = 走到「能火线覆盖它」的站位 + 击杀耗时（剩余 HP / 每发伤害 × 冷却）。
    const len = coverLen(world, player, from, e) + killCostCells(player, e)
    // 火线站位与敌人格都不可达 ⇒ 不参与打分（同道具：防「选中 → 失败 → 再选中」热循环）。
    if (len >= ROUTE_UNREACHABLE) continue
    let score = len
    if (baseThreat && midLate) score -= o.baseThreatBonusCells
    if (o.lineBonusCells > 0 && onFacingLine(player, pc, ec)) score -= o.lineBonusCells
    if (o.enemyLenDiscountCells > 0) score -= o.enemyLenDiscountCells
    cands.push({
      kind: 'enemy',
      len,
      score,
      dense: 0,
      id: e.id,
      goal: huntGoal(world, e),
      enemy: e,
      baseThreat,
    })
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.slack <= 0) continue
    const g = pickupGoal(world, it.pu)
    if (!g) continue
    // 路线长度按**可站的拾取顶点**算（`pickupGoal` 可能把中心格挪到左上/上方一格；
    // 按中心格算会在贴墙/边角处把可达道具误判为不可达）。
    const vc = { col: (g.cell ?? 0) % (GRID - 1), row: Math.floor((g.cell ?? 0) / (GRID - 1)) }
    const len = routeLen(world, from, vc, player)
    // 走不到的道具不参与打分：否则会「选中 → A* 失败 → 弹槽 → 下一拍又选中」死循环
    // （2026-12-12 实测 score 臂注入次数是缺省的 1.2–4 倍，最差片段 65 次注入 / 0 开枪）。
    if (len >= ROUTE_UNREACHABLE) continue
    let score = len
    if (it.type === 'freeze') score -= o.freezeItemBonusCells
    if (midLate && (it.type === 'freeze' || it.type === 'fence' || it.type === 'bomb')) {
      score -= o.specialItemBonusCells
    }
    if (phase === 'late') score -= o.lateItemBonusCells
    if (o.lineBonusCells > 0 && onFacingLine(player, pc, it.c)) score -= o.lineBonusCells
    cands.push({
      kind: 'item',
      len,
      score,
      dense: 0,
      id: it.pu.id,
      goal: g,
      item: it,
      baseThreat: false,
    })
  }

  if (cands.length === 0) {
    const v = vertexForCell(world, BASE_POS.col, BASE_POS.row)
    const goals: GoalTokenLike[] = v >= 0 ? [{ type: GOAL_NAVIGATE, targetKind: 1, cell: v }] : []
    return {
      phase,
      reason: goals.length > 0 ? 'reposition' : 'none',
      goals,
      signature: goals.map(goalSig).join('|'),
    }
  }

  for (let i = 0; i < cands.length; i++) {
    const c = cands[i]!
    const cell = c.kind === 'enemy' ? centerCell(c.enemy!) : c.item!.c
    c.dense = densityAt(cell, enemies, items, o.densityRadiusCells)
  }
  cands.sort((a, b) => a.score - b.score || b.dense - a.dense || a.id - b.id)
  // 密度只在「距离接近」的候选之间作裁决（用户：多个目标 A* 距离差不多时，朝更密集的方向走）。
  const ref = cands[0]!.score
  let best = cands[0]!
  for (let i = 1; i < cands.length; i++) {
    const c = cands[i]!
    if (c.score > ref + o.densityToleranceCells) break
    if (c.dense > best.dense) best = c
  }

  // 冻结道具硬优先（与固定优先级 P1 同口径）：捡到 = +20s，允许它压过普通交战（基地威胁除外）。
  // 2026-12-12 实测：score 臂不给硬优先时每窗口漏 2–4 个冻结道具（过期）。
  if (!(best.kind === 'enemy' && best.baseThreat && midLate)) {
    let freezeCand: ScoreCand | null = null
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i]!
      if (c.kind !== 'item' || c.item!.type !== 'freeze') continue
      if (!freezeCand || c.len < freezeCand.len) freezeCand = c
    }
    if (freezeCand) best = freezeCand
  }

  // boom 权衡：boom 击杀不掉道具 ⇒ 最近 bonus 车只比 boom 多绕 ≤N 格就先点杀它拿掉落。
  if (best.kind === 'item' && best.item!.type === 'bomb') {
    let carrier: ScoreCand | null = null
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i]!
      if (c.kind !== 'enemy' || !c.enemy!.bonus) continue
      if (!carrier || c.len < carrier.len) carrier = c
    }
    if (carrier && carrier.len <= best.len + o.boomEliteMarginCells) best = carrier
  }

  const reason: FreezeReason =
    best.kind === 'enemy' ? (best.baseThreat && midLate ? 'base' : 'engage') : 'pickup'
  return { phase, reason, goals: [best.goal], signature: goalSig(best.goal) }
}

/**
 * 冰期目标编排（纯函数，只读世界）。
 *
 * 输出顺序 = 主槽在前。`signature` 只含「类型 + 身份/格」，目标移动（matchKey 的 cell26 变）
 * 不改变签名 ⇒ 调用方可以「签名没变就不重注入」，避免 `setGoals` 每拍清零追击状态
 * （defend1 的 dispatch(all) 教训：中途换人 85.4% vs 不换 91.2%）。
 */
export function planFreezeGoals(
  world: World,
  opts: FreezePolicyOptions = {},
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  tank?: Tank | null,
): FreezePlan {
  const o: FreezeOpts = { ...DEFAULTS, ...opts }
  const rem = freezeRemaining(world)
  const phase = freezePhaseOf(rem, o)
  const player = tank !== undefined ? tank : world.player
  const empty: FreezePlan = { phase, reason: 'none', goals: [], signature: '' }
  if (!player || !player.alive) return empty

  const enemies = enemiesByDistance(world, player).filter(
    (e) => !opts.skipEnemyIds || !opts.skipEnemyIds.has(e.id),
  )
  const pc = centerCell(player)
  const baseCell = { col: BASE_POS.col, row: BASE_POS.row }
  const dists = enemies.map((e) => cellDist(pc, centerCell(e)))

  // 道具（存活、未过期由世界自己管；按到玩家中心格距离升序）
  const items: FreezeItem[] = []
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const c = {
      col: Math.floor((pu.x + pu.w / 2) / CELL),
      row: Math.floor((pu.y + pu.h / 2) / CELL),
    }
    const d = cellDist(pc, c)
    const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS)
    items.push({ pu, d, type: pu.type, c, slack: lifeTicks - d * ROUTE_TICKS_PER_CELL })
  }
  items.sort((a, b) => a.d - b.d || a.pu.id - b.pu.id)

  // 冰期必捡（s36 规则 2026-12-22）：freeze（任意地点）/ 10 格内 tank+star /
  // 最后 3 秒列表内道具。清场 bonus time 优先按 bonus 档位（规则 9）挑。
  {
    const from = tankCell(player)
    const bonusWindow = world.enemiesRemaining <= 0 && world.pickupWindowEntered
    const baseKill = enemyBaseKillTicks(world, null, true)
    let bestMandatory: { it: FreezeItem; route: number; bonusRank: number } | null = null
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!
      const mandatory = isFreezeMandatoryPickup(world, player, it.type, it.c.col, it.c.row)
      if (!bonusWindow && !mandatory) continue
      if (bonusWindow && !pickupAllowedForTank(player, it.type)) continue
      const g = pickupGoal(world, it.pu)
      if (!g || g.cell === undefined) continue
      const vc = { col: (g.cell % (GRID - 1)) | 0, row: Math.floor(g.cell / (GRID - 1)) }
      const route = routeLen(world, from, vc, player)
      if (route >= ROUTE_UNREACHABLE) continue
      const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - it.pu.lifeTimer) / TICK_MS)
      if (route * ROUTE_TICKS_PER_CELL > lifeTicks) continue
      // 规则 7/8 必捡沿用 s34-t98 的基地竞速安全门：基地会先被拆则让位守家。
      if (
        !bonusWindow &&
        it.type !== 'freeze' &&
        Number.isFinite(baseKill) &&
        route * ROUTE_TICKS_PER_CELL >= baseKill
      )
        continue
      const bonusRank = bonusWindow ? bonusPickupRank(it.type) : 0
      let better: boolean
      if (!bestMandatory) {
        better = true
      } else if (bonusWindow) {
        better =
          bonusRank < bestMandatory.bonusRank ||
          (bonusRank === bestMandatory.bonusRank &&
            (route < bestMandatory.route ||
              (route === bestMandatory.route && it.pu.id < bestMandatory.it.pu.id)))
      } else {
        const thisFreeze = it.type === 'freeze'
        const curFreeze = bestMandatory.it.type === 'freeze'
        better =
          thisFreeze !== curFreeze
            ? thisFreeze
            : route < bestMandatory.route ||
              (route === bestMandatory.route && it.pu.id < bestMandatory.it.pu.id)
      }
      if (better) bestMandatory = { it, route, bonusRank }
    }
    if (bestMandatory) {
      const g = pickupGoal(world, bestMandatory.it.pu)
      if (g) {
        const goals: GoalTokenLike[] = [g]
        const huntFirst = pickHuntTarget(player, pc, enemies)
        const dE = enemies.length > 0 ? dists[0]! : -1
        if (o.secondaryHuntCells > 0 && huntFirst && dE >= 0 && dE <= o.secondaryHuntCells) {
          goals.push(huntGoal(world, huntFirst))
        }
        return {
          phase,
          reason: 'pickup',
          goals,
          signature: goals.map(goalSig).join('|'),
        }
      }
    }
  }

  // score 模式：敌人/道具统一按 A* 距离打分（用户 2026-12-12 口径），下面固定优先级只服务旧 A/B 臂。
  if (o.mode === 'score') return planScoreGoals(world, o, phase, player, pc, enemies, items)

  const engageCells = phase === 'late' ? o.lateEngageCells : o.engageCells
  const dE = dists.length > 0 ? dists[0]! : -1
  // 固定优先级的选靶（2026-12-12）：最近邻 ±2 格内优先「火线走廊上 → 还需几发最少」。
  const huntTarget = pickHuntTarget(player, pc, enemies)
  const dHunt = huntTarget ? cellDist(pc, centerCell(huntTarget)) : -1
  const itemTarget = pickItemTarget(player, pc, items)
  const dI = itemTarget ? itemTarget.d : -1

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
    const nearItem = itemTarget ? pickupGoal(world, itemTarget.pu) : null
    const huntFirst = huntTarget ? huntGoal(world, huntTarget) : null
    // boom × 精英怪（用户 2026-12-12）：boom 击杀**不掉道具** ⇒ 若最近 bonus 车只比 boom
    // 多绕 ≤ `boomEliteMarginCells` 格，先点杀它拿掉落；否则按原链去捡 boom 清场。
    let bombCarrier: GoalTokenLike | null = null
    if (itemTarget?.type === 'bomb') {
      const from = tankCell(player)
      const bombGoal = pickupGoal(world, itemTarget.pu)
      const bombLen = bombGoal
        ? routeLen(
            world,
            from,
            {
              col: (bombGoal.cell ?? 0) % (GRID - 1),
              row: Math.floor((bombGoal.cell ?? 0) / (GRID - 1)),
            },
            player,
          )
        : ROUTE_UNREACHABLE
      let carrier: Tank | null = null
      let carrierLen = ROUTE_UNREACHABLE
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i]!
        if (!e.bonus) continue
        const l = routeLen(world, from, tankCell(e), player)
        if (l < carrierLen) {
          carrierLen = l
          carrier = e
        }
      }
      if (carrier && carrierLen <= bombLen + o.boomEliteMarginCells)
        bombCarrier = huntGoal(world, carrier)
    }
    const itemChoice = bombCarrier ?? nearItem
    const itemReason: FreezeReason = bombCarrier ? 'engage' : 'pickup'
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
    } else if (wantItemFirst && itemChoice) {
      goals.push(itemChoice)
      reason = itemReason
    } else if (huntFirst && dHunt >= 0 && dHunt <= engageCells) {
      goals.push(huntFirst)
      reason = 'engage'
    } else if (itemChoice && dI >= 0 && dI <= o.pickupCells) {
      goals.push(itemChoice)
      reason = itemReason
    } else if (huntFirst) {
      goals.push(huntFirst)
      reason = 'engage'
    } else if (itemChoice) {
      goals.push(itemChoice)
      reason = itemReason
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

// ------------------------------------------------------------------ allHunt 冰期编排（auto-goal / inferGoals 冻结分支）

const FREEZE_LOWER_HALF_ROW = Math.ceil(GRID / 2)
const FREEZE_ROUTE_TIE_CELLS = 2
const FREEZE_ONWAY_DETOUR_CELLS = 2
const FREEZE_ROUTE_UNREACHABLE = 999

interface FreezeItemInfo {
  pu: PowerUp
  col: number
  row: number
  cell: number
  vcol: number
  vrow: number
  route: number
  path: Direction[] | null
  lifeTicks: number
}

interface FreezeEnemyRank {
  tank: Tank
  tier: number
  route: number
  itemsAlong: number
  threat: number
  id: number
}

function freezeItemsOnPath(
  from: { col: number; row: number },
  path: readonly Direction[],
  items: readonly FreezeItemInfo[],
  excludeId: number,
): number {
  let col = Math.max(0, Math.min(GRID - 2, from.col))
  let row = Math.max(0, Math.min(GRID - 2, from.row))
  const seen = new Set<number>()
  const visit = (): void => {
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!
      if (it.pu.id === excludeId || seen.has(it.pu.id)) continue
      if ((it.col === col || it.col === col + 1) && (it.row === row || it.row === row + 1)) {
        seen.add(it.pu.id)
      }
    }
  }
  visit()
  for (let i = 0; i < path.length; i++) {
    const v = DIR_VECTORS[path[i]!]
    col += v.dx
    row += v.dy
    visit()
  }
  return seen.size
}

function collectFreezeItems(world: World, player: Tank): FreezeItemInfo[] {
  const from = tankCell(player)
  const out: FreezeItemInfo[] = []
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const cell = vertexForCell(world, col, row)
    if (cell < 0) continue
    const vcol = cell % 25
    const vrow = Math.floor(cell / 25)
    const path = freezePath(world, from, { col: vcol, row: vrow }, player)
    out.push({
      pu,
      col,
      row,
      cell,
      vcol,
      vrow,
      route: path ? path.length : FREEZE_ROUTE_UNREACHABLE,
      path,
      lifeTicks: Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS),
    })
  }
  return out
}

function pickFreezeItem(
  from: { col: number; row: number },
  items: readonly FreezeItemInfo[],
): FreezeItemInfo | null {
  const cands: Array<{ it: FreezeItemInfo; along: number }> = []
  let minRoute = Infinity
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.pu.type !== 'freeze' || !it.path) continue
    if (it.route * ROUTE_TICKS_PER_CELL > it.lifeTicks) continue
    cands.push({ it, along: freezeItemsOnPath(from, it.path, items, it.pu.id) })
    if (it.route < minRoute) minRoute = it.route
  }
  let best: FreezeItemInfo | null = null
  let bestAlong = -1
  for (let i = 0; i < cands.length; i++) {
    const { it, along } = cands[i]!
    if (it.route > minRoute + FREEZE_ROUTE_TIE_CELLS) continue
    if (
      !best ||
      along > bestAlong ||
      (along === bestAlong &&
        (it.route < best.route || (it.route === best.route && it.pu.id < best.pu.id)))
    ) {
      best = it
      bestAlong = along
    }
  }
  return best
}

function pickOnWayItem(
  world: World,
  from: { col: number; row: number },
  items: readonly FreezeItemInfo[],
  dest: { col: number; row: number },
  excludeId: number,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
  /** 只考虑该类型道具（2026-12-25：冰期顺路插前只保留 freeze 延长冰窗，中低价值不压 HUNT）。 */
  onlyType?: string,
): FreezeItemInfo | null {
  if (items.length === 0) return null
  const directPath = freezePath(world, from, dest, player)
  if (!directPath) return null
  const direct = directPath.length
  let best: FreezeItemInfo | null = null
  let bestExtra = Infinity
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.pu.id === excludeId || !it.path) continue
    if (onlyType !== undefined && it.pu.type !== onlyType) continue
    if (it.route * ROUTE_TICKS_PER_CELL > it.lifeTicks) continue
    const rest = freezePath(world, { col: it.vcol, row: it.vrow }, dest, player)
    if (!rest) continue
    const extra = it.route + rest.length - direct
    if (extra > FREEZE_ONWAY_DETOUR_CELLS) continue
    if (
      !best ||
      extra < bestExtra ||
      (extra === bestExtra &&
        (it.route < best.route || (it.route === best.route && it.pu.id < best.pu.id)))
    ) {
      best = it
      bestExtra = extra
    }
  }
  return best
}

function freezeEnemyTier(world: World, t: Tank, defendIds: ReadonlySet<number>): number {
  if (defendIds.has(t.id)) return 0
  const c = centerCell(t)
  if (dBaseOf(t) <= 6) return 0
  if (laneAhead(world, t) === 'base') return 0
  if (cellShootsBase(world, c.col, c.row)) return 0
  if (southLanePriorityThreat(world, t)) return 0
  if (c.row >= FREEZE_LOWER_HALF_ROW) return 1
  return 2
}

function orderedFreezeEnemies(
  world: World,
  opts: AutoGoalOptions,
  player: Tank,
  defendingNow: Tank[],
  items: readonly FreezeItemInfo[],
): Tank[] {
  const from = tankCell(player)
  const defendIds = new Set<number>()
  for (let i = 0; i < defendingNow.length; i++) defendIds.add(defendingNow[i]!.id)
  const closeBonus = opts.closeBonus ?? DEFAULT_GOAL_OPTIONS.closeBonus
  const ranks: FreezeEnemyRank[] = []
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const path = freezePath(world, from, tankCell(t), player)
    ranks.push({
      tank: t,
      tier: freezeEnemyTier(world, t, defendIds),
      route: path ? path.length : FREEZE_ROUTE_UNREACHABLE,
      itemsAlong: path ? freezeItemsOnPath(from, path, items, -1) : 0,
      threat: threatScore(world, t, player, closeBonus),
      id: t.id,
    })
  }
  const out: Tank[] = []
  for (let tier = 0; tier <= 2; tier++) {
    const pool: FreezeEnemyRank[] = []
    for (let i = 0; i < ranks.length; i++) if (ranks[i]!.tier === tier) pool.push(ranks[i]!)
    while (pool.length > 0) {
      let minRoute = Infinity
      for (let i = 0; i < pool.length; i++) {
        if (pool[i]!.route < minRoute) minRoute = pool[i]!.route
      }
      let best = 0
      for (let i = 1; i < pool.length; i++) {
        const a = pool[i]!
        if (a.route > minRoute + FREEZE_ROUTE_TIE_CELLS) continue
        const b = pool[best]!
        if (b.route > minRoute + FREEZE_ROUTE_TIE_CELLS) {
          best = i
          continue
        }
        if (a.itemsAlong !== b.itemsAlong) {
          if (a.itemsAlong > b.itemsAlong) best = i
          continue
        }
        if (a.route !== b.route) {
          if (a.route < b.route) best = i
          continue
        }
        if (a.threat !== b.threat) {
          if (a.threat < b.threat) best = i
          continue
        }
        if (a.id < b.id) best = i
      }
      out.push(pool[best]!.tank)
      pool.splice(best, 1)
    }
  }
  return out
}

function freezeHuntAllGoals(
  defendingNow: Tank[],
  ordered: Tank[],
  keep: GoalTokenLike[],
): GoalTokenLike[] {
  const out: GoalTokenLike[] = []
  if (defendingNow.length > 0) {
    out.push({ type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 })
  }
  for (let i = 0; i < keep.length; i++) out.push(keep[i]!)
  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!
    const tc = centerCell(t)
    const isDef = defendingNow.some((e) => e.id === t.id)
    out.push({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
      matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
      trackId: t.id,
      ...(isDef ? { defend: true } : {}),
    })
  }
  return out
}

/** 按 25×25 顶点格反查 `collectFreezeItems` 里对应道具的类型（与道具 2×2 中心格重叠即匹配）。 */
function freezePickupTypeAt(items: readonly FreezeItemInfo[], cell: number): string | null {
  const vc = cell % (GRID - 1)
  const vr = Math.floor(cell / (GRID - 1))
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.cell === cell) return it.pu.type
    if ((it.col === vc || it.col === vc + 1) && (it.row === vr || it.row === vr + 1)) {
      return it.pu.type
    }
  }
  return null
}

/** 冰期（`world.freezeTimer > 0`）全敌 HUNT 编排（`inferGoals` freeze 分支）。 */
export function freezeAllHuntGoals(
  world: World,
  opts: AutoGoalOptions,
  normal: GoalTokenLike[],
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  tank?: Tank | null,
): GoalTokenLike[] {
  const player = tank !== undefined ? tank : world.player
  if (!player || !player.alive) {
    const keep: GoalTokenLike[] = []
    for (let i = 0; i < normal.length; i++) {
      const g = normal[i]!
      if (g.type === GOAL_PICKUP) keep.push(g)
    }
    return keep
  }
  const defendingNow = defendThreats(world)
  const from = tankCell(player)
  const items = collectFreezeItems(world, player)
  const ordered = orderedFreezeEnemies(world, opts, player, defendingNow, items)
  const freezeItem = pickFreezeItem(from, items)
  const pc = centerCell(player)
  const reachable = (it: FreezeItemInfo): boolean =>
    !!it.path &&
    it.route < FREEZE_ROUTE_UNREACHABLE &&
    it.route * ROUTE_TICKS_PER_CELL <= it.lifeTicks
  const bonusWindow = world.enemiesRemaining <= 0 && world.pickupWindowEntered
  // 清场 bonus time（规则 9）：按 tank ≥ star > guard ≥ frenzy > rewind > sacrifice > others 排序。
  const bonusItems: FreezeItemInfo[] = []
  if (bonusWindow) {
    for (let i = 0; i < items.length; i++) if (reachable(items[i]!)) bonusItems.push(items[i]!)
    bonusItems.sort((a, b) => {
      const ra = bonusPickupRank(a.pu.type)
      const rb = bonusPickupRank(b.pu.type)
      if (ra !== rb) return ra - rb
      const da = Math.abs(a.col - pc.col) + Math.abs(a.row - pc.row)
      const db = Math.abs(b.col - pc.col) + Math.abs(b.row - pc.row)
      if (da !== db) return da - db
      return a.pu.id - b.pu.id
    })
  }
  // 冰期必捡（规则 7/8）：10 格内 tank/star、最后 3 秒列表内道具（freeze 由 pickFreezeItem 处理）。
  // 沿用 s34-t98 基地竞速安全门：若敌方拆基地耗时 ≤ 拾取耗时，则让位守家。
  const mandatoryExtras: FreezeItemInfo[] = []
  if (!bonusWindow) {
    const baseKill = enemyBaseKillTicks(world, null, true)
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!
      if (it.pu.type === 'freeze') continue
      if (!reachable(it)) continue
      if (!isFreezeMandatoryPickup(world, player, it.pu.type, it.col, it.row)) continue
      if (Number.isFinite(baseKill) && it.route * ROUTE_TICKS_PER_CELL >= baseKill) continue
      mandatoryExtras.push(it)
    }
    mandatoryExtras.sort((a, b) => {
      if (a.route !== b.route) return a.route - b.route
      const da = Math.abs(a.col - pc.col) + Math.abs(a.row - pc.row)
      const db = Math.abs(b.col - pc.col) + Math.abs(b.row - pc.row)
      if (da !== db) return da - db
      return a.pu.id - b.pu.id
    })
  }
  let dest: { col: number; row: number } | null = null
  let primaryItemId = -1
  const primaryItem = bonusWindow
    ? (bonusItems[0] ?? null)
    : (freezeItem ?? mandatoryExtras[0] ?? null)
  if (primaryItem) {
    dest = { col: primaryItem.vcol, row: primaryItem.vrow }
    primaryItemId = primaryItem.pu.id
  } else if (ordered.length > 0) {
    const ec = tankCell(ordered[0]!)
    dest = {
      col: Math.max(0, Math.min(GRID - 2, ec.col)),
      row: Math.max(0, Math.min(GRID - 2, ec.row)),
    }
  }
  const onWay = dest
    ? pickOnWayItem(world, from, items, dest, primaryItemId, player, 'freeze')
    : null
  const keep: GoalTokenLike[] = []
  const seen = new Set<number>()
  const pushPickup = (g: GoalTokenLike): void => {
    if (g.type !== GOAL_PICKUP || g.cell === undefined || seen.has(g.cell)) return
    seen.add(g.cell)
    keep.push(g)
  }
  if (bonusWindow) {
    for (let i = 0; i < bonusItems.length && i < 4; i++) {
      pushPickup({
        type: GOAL_PICKUP,
        targetKind: 1,
        slot: 0,
        cell: bonusItems[i]!.cell,
        priority: 1,
      })
    }
  } else {
    if (onWay)
      pushPickup({ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: onWay.cell, priority: 1 })
    if (freezeItem) {
      pushPickup({ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: freezeItem.cell, priority: 1 })
    }
    for (let i = 0; i < mandatoryExtras.length && i < 1; i++) {
      pushPickup({
        type: GOAL_PICKUP,
        targetKind: 1,
        slot: 0,
        cell: mandatoryExtras[i]!.cell,
        priority: 1,
      })
    }
  }
  // 2026-12-25 用户口径（hard-s08）：「freeze 期间，hunt 优先级高于中低价值 pickup；
  // freeze 快结束时才去捡中价值 pickup（最后 3 秒必捡已由上方 mandatoryExtras 覆盖）」。
  // 普通 PICKUP 槽里的中低价值道具不进 HUNT 前面的槽：
  //   · 有 HUNT 目标（ordered 非空）时直接不注入——既保证 HUNT 主槽执行，又避免这些道具
  //     随距离/路径阈值逐拍进出目标集触发 `setGoals` 清路径（正是问题2 左右拉锯的引擎）。
  //   · 无敌可 hunt 时兜底保留原槽，避免冰期无事可做。
  // freeze / bomb / fence / emp 等非中低价值道具保持原口径。
  for (let i = 0; i < normal.length; i++) {
    const g = normal[i]!
    if (g.type !== GOAL_PICKUP) continue
    const itemType = g.cell !== undefined ? freezePickupTypeAt(items, g.cell) : null
    if (itemType !== null && isMediumOrLowValuePickup(itemType)) {
      const last3Mandatory =
        world.freezeTimer <= FREEZE_LAST3_MS && FREEZE_LAST3_TYPES.has(itemType)
      if (last3Mandatory) pushPickup({ ...g, priority: 1 })
      else if (ordered.length === 0) pushPickup(g)
      continue
    }
    pushPickup(g)
  }
  return freezeHuntAllGoals(defendingNow, ordered, keep)
}

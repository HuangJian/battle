/**
 * intent/options.ts — P′-4a option 槽位契约（3 option × pathMode 联合槽）。
 *
 * 预注册（plan/hier-options-prereg.v1.json `p4` / plan/nn-hierarchical-options.plan.md
 * §4.1）：选择层动作 = `HUNT / INTERCEPT_BASE / HOLD`，pathMode 为嵌套修饰维度；
 * 第一版只保留 `pathMode ∈ {direct, break}`（P′-2a2 实测 break 独活，
 * targetKind/target/param 回到执行器规则）。联合槽 = 6：
 *
 *   0 HUNT_direct          1 HUNT_break
 *   2 INTERCEPT_BASE_direct 3 INTERCEPT_BASE_break
 *   4 HOLD_direct          5 HOLD_break（mask=0：L0 禁止为拆墙走向基地锚点）
 *
 * 8 意图标签 → 槽（预注册 p4 映射 + pathMode）：CLEAR 是唯一 break 标签源
 * （清障 = 拆砖），其余按 option3 映射走 direct。HOLD_break 恒无标签。
 *
 * target 规则（P′-4a 不学 target 头，计划 §9.7「target 头删除/辅助」）：
 *   HUNT            最近敌（NNOption 逐 tick 解析）→ 无敌则最近道具 → 都无则纯委托
 *   INTERCEPT_BASE  基地受威胁且有敌 → 最近敌；否则基地锚点（环外最近可站格）
 *   HOLD            基地锚点；无锚点则纯委托
 * pathMode=break 只对 **enemy** 目标生效（与 P′-2a2 L3 同规则）；anchor/powerup 目标
 * 一律 direct，HOLD_break 因此天然退化为 direct（仍整槽掩码，防策略浪费探索）。
 *
 * targetMode（2026-11-29 intent_target=defense 实验；默认 nearest = 上面规则逐字节不变）：
 *   INTERCEPT_BASE  受威胁且有 threatEnemyId → 该敌（`targetId` 逐 tick 追踪）；其他情况仍 nearest anchor
 *   HOLD            threatAnchor ?? 玩家最近 anchor（锚点仍是基地环外格，只换朝向哪一侧）
 *   HUNT            不变
 * `baseThreatInfo` 的「威胁」= 离基地曼哈顿最近的活敌（不是弹道/开火威胁模型）；
 * 它只是 target 规则输入，不改 World、不消费 RNG。defense 仅服务 6 维 option 线。
 *
 * 本文件是槽位/映射/掩码的唯一实现：executor、rollout 导出、m1-eval 与测试都从这里取，
 * 禁止第二份表（与 vocab.ts 同一纪律）。
 */
import { BASE_POS, CELL } from '../../constants'
import type { World } from '../../game/World'
import type { NNOptionCommand, NNOptionTarget } from '../god/NNOption'
import { INTENT_IDS, type IntentId } from './vocab'

export const OPTION_IDS = ['HUNT', 'INTERCEPT_BASE', 'HOLD'] as const
export type OptionId = (typeof OPTION_IDS)[number]

export type OptionPathMode = 'direct' | 'break'
export type OptionTargetMode = 'nearest' | 'defense'

/**
 * 窗口级 `targetMode` 规则（P′-6.0，2026-12-03）。
 *
 * `always` = 沿用构造期常量（缺省，逐字节不变）；其余把二值选择交给局面：
 *   · `defense-iff-threatened`  —— 受压时打威胁者，其余打最近敌（HOLD 锚点也回到默认）
 *   · `nearest-iff-threatened`  —— 反向（对照组：验证"是不是反过来更好"）
 *   · `defense-iff-ring`        —— 只在敌人已进基地环时才打威胁者（更窄）
 *
 * 杠杆依据：`nearest`(507) ∪ `defense`(528) 逐局并集 589 = 84.14%（+8.71pp）。
 */
export type OptionTargetModeRule =
  'always' | 'defense-iff-threatened' | 'nearest-iff-threatened' | 'defense-iff-ring'

export interface OptionSlot {
  id: string
  option: OptionId
  pathMode: OptionPathMode
}

/** 联合槽表（顺序 = 训练/推理/日志的动作 id，禁止重排）。 */
export const OPTION_SLOTS: readonly OptionSlot[] = [
  { id: 'HUNT_direct', option: 'HUNT', pathMode: 'direct' },
  // P-E（2026-12-03）：旧的 HUNT_break 与 HUNT_direct 逐字节等价，原地改成真 BREAK。
  { id: 'BREAK', option: 'INTERCEPT_BASE', pathMode: 'break' },
  { id: 'INTERCEPT_BASE_direct', option: 'INTERCEPT_BASE', pathMode: 'direct' },
  { id: 'INTERCEPT_BASE_break', option: 'INTERCEPT_BASE', pathMode: 'break' },
  { id: 'HOLD_direct', option: 'HOLD', pathMode: 'direct' },
  { id: 'HOLD_break', option: 'HOLD', pathMode: 'break' },
]

export const OPTION_DIM = OPTION_SLOTS.length // 6（契约不变，槽 1 改语义）
/** 注入维 = 上一槽 one-hot(6) + 槽龄(1)。 */
export const OPTION_INJECT_DIM = OPTION_DIM + 1 // 7
export const OPTION_SLOT_IDS = OPTION_SLOTS.map((s) => s.id)
/** P-E 真 BREAK 槽（原 HUNT_break 等价槽原地复用；INTENT_TO_OPTION_SLOT.CLEAR 已指向 1）。 */
export const BREAK_SLOT = 1
/** 采样/训练掩码（1 = 合法；HOLD_break 整槽禁用，合法槽仍是 5 个）。 */
export const OPTION_SLOT_MASK: readonly number[] = [1, 1, 1, 1, 1, 0]

export function isOptionSlotValid(slot: number): boolean {
  return slot >= 0 && slot < OPTION_DIM && OPTION_SLOT_MASK[slot] === 1
}

/** 槽的 option 展开到 God-AI 意图子链（纯委托 / 目标不可达时的回退链）。 */
export const OPTION_EXEC_INTENT: Record<OptionId, IntentId> = {
  HUNT: 'HUNT',
  INTERCEPT_BASE: 'INTERCEPT',
  HOLD: 'HOLD_LANE',
}

/**
 * 8 意图 → 联合槽（顺序 = vocab.INTENT_IDS：INTERCEPT / RETURN_DEFENSE / HUNT /
 * HOLD_LANE / CLEAR / PICKUP / CRUISE / ESCAPE）。与预注册 option3 映射一致：
 *   HUNT 0；CLEAR 1（break）；INTERCEPT/RETURN_DEFENSE 2；HOLD_LANE/ESCAPE 4。
 */
export const INTENT_TO_OPTION_SLOT: Record<IntentId, number> = {
  INTERCEPT: 2,
  RETURN_DEFENSE: 2,
  HUNT: 0,
  HOLD_LANE: 4,
  CLEAR: 1,
  PICKUP: 0,
  CRUISE: 0,
  ESCAPE: 4,
}

export function intentToOptionSlot(intent: IntentId): number {
  return INTENT_TO_OPTION_SLOT[intent]
}

/**
 * potential shaping 的槽级权重（镜像 intent-rl-reward 的 INTENT_SHAPING_MULT：
 * 防守类放大，反制 HUNT 单点坍缩）。槽 1 已改为 BREAK（源自 CLEAR），权重仍保持 1.0
 * ——P-E 只改动作语义，不动奖励塑形。
 */
export const OPTION_SLOT_SHAPING_MULT: readonly number[] = [1.0, 1.0, 1.2, 1.2, 1.6, 1.0]

export function optionSlotShapingMult(slot: number): number {
  return OPTION_SLOT_SHAPING_MULT[slot] ?? 1.0
}

/** 基地 2×2 外侧的 6 个候选锚点（环外一格；上/左/右顺序 = tie-break）。 */
export function baseAnchorCells(): NNOptionTarget[] {
  const bc = BASE_POS.col
  const br = BASE_POS.row
  return [
    { col: bc, row: br - 2 },
    { col: bc + 1, row: br - 2 },
    { col: bc - 2, row: br },
    { col: bc - 2, row: br + 1 },
    { col: bc + 3, row: br },
    { col: bc + 3, row: br + 1 },
  ]
}

/** 坦克可站立格（与 God-AI StrategyPlanner 同口径：brick/steel/water/base 不可站）。 */
function standable(world: World, col: number, row: number): boolean {
  const t = world.tileMap.get(col, row)
  return t !== 'brick' && t !== 'steel' && t !== 'water' && t !== 'base'
}

/** 玩家中心格（与 NNOption.resolveTarget 的目标格口径一致）。 */
export function playerCellOf(world: World): NNOptionTarget {
  const p = world.player
  if (!p) return { col: BASE_POS.col, row: BASE_POS.row - 2 }
  return {
    col: Math.floor((p.x + p.w / 2) / CELL),
    row: Math.floor((p.y + p.h / 2) / CELL),
  }
}

/** 离指定格最近的基地锚点（环外一格、可站立）；全被占/不可站 ⇒ null。 */
export function nearestAnchorTo(world: World, cell: NNOptionTarget): NNOptionTarget | null {
  let best: NNOptionTarget | null = null
  let bestD = Infinity
  for (const c of baseAnchorCells()) {
    if (!standable(world, c.col, c.row)) continue
    const d = Math.abs(c.col - cell.col) + Math.abs(c.row - cell.row)
    if (d < bestD) {
      bestD = d
      best = c
    }
  }
  return best
}

/** 最近的基地锚点（环外一格、可站立）；全被占/不可站 ⇒ null。 */
export function nearestBaseAnchor(world: World): NNOptionTarget | null {
  return nearestAnchorTo(world, playerCellOf(world))
}

export function hasLiveEnemy(world: World): boolean {
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]
    if (t.alive && !t.isPlayer && t.spawnTimer <= 0) return true
  }
  return false
}

export function hasLivePowerUp(world: World): boolean {
  const pus = world.powerUps
  for (let i = 0; i < pus.length; i++) if (pus[i].alive) return true
  return false
}

/**
 * defense target 规则的「威胁」输入：**离基地最近的活敌**（曼哈顿距离，tie 取小 id）。
 * 不是弹道威胁评估——`enemyCanShootBase` 需要 GodAIInput，本规则刻意不引入那层依赖。
 * 纯 World 读，不消费 RNG。
 */
export interface BaseThreatInfo {
  enemyId: number
  enemyCell: NNOptionTarget
  /** 离该敌最近的基地锚点（全被占/不可站 ⇒ null）。 */
  anchor: NNOptionTarget | null
}

export function baseThreatInfo(world: World): BaseThreatInfo | null {
  let best: { id: number; cell: NNOptionTarget; d: number } | null = null
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]
    if (!t.alive || t.isPlayer || t.spawnTimer > 0) continue
    const cell = { col: Math.round(t.x / CELL), row: Math.round(t.y / CELL) }
    const d = Math.abs(cell.col - BASE_POS.col) + Math.abs(cell.row - BASE_POS.row)
    if (!best || d < best.d || (d === best.d && t.id < best.id)) {
      best = { id: t.id, cell, d }
    }
  }
  if (!best) return null
  return { enemyId: best.id, enemyCell: best.cell, anchor: nearestAnchorTo(world, best.cell) }
}

/** `buildOptionCommand` 的纯输入（测试可脱离 World 构造）。 */
export interface OptionCommandContext {
  hasEnemy: boolean
  hasPowerUp: boolean
  threatened: boolean
  anchor: NNOptionTarget | null
  /** defense：基地最近活敌 id（缺省 = 走 nearest 规则）。 */
  threatEnemyId?: number | null
  /** defense：该敌方向最近的基地锚点（缺省 = 回落 anchor）。 */
  threatAnchor?: NNOptionTarget | null
}

/**
 * 槽 → E2′ `nn-option` 注入命令（纯函数，决策时调用一次，非热路径）。
 * 未知/掩码槽回退到槽 0（HUNT_direct）：调用方的 mask 已经保证不会发生，
 * 这里只保证行为有定义、不抛错打断 rollout。
 */
export function buildOptionCommandFromContext(
  slot: number,
  ctx: OptionCommandContext,
  targetMode: OptionTargetMode = 'nearest',
  /**
   * 强制守位（2026-12-04，提前回防臂）：INTERCEPT_BASE 即使 `threatened` 也不追敌，
   * 直接走基地锚点。缺省 false = 旧行为逐字节不变。
   */
  forceAnchor = false,
): NNOptionCommand {
  const def = OPTION_SLOTS[slot] ?? OPTION_SLOTS[0]
  const base: NNOptionCommand = {
    option: OPTION_EXEC_INTENT[def.option],
    targetKind: 'none',
    target: null,
    pathMode: 'direct',
    param: 0,
  }
  let targetKind: NNOptionCommand['targetKind'] = 'none'
  let target: NNOptionTarget | null = null
  let targetId: number | null = null
  if (slot === BREAK_SLOT) {
    // P-E 真 BREAK：有敌就打「离基地最近的活敌」并沿砖价路径开过去。
    // 不依赖 threatened（早期封锁时基地还没被弹幕威胁）；L0 仍禁止 anchor/powerup 拆墙。
    if (ctx.hasEnemy) {
      targetKind = 'enemy'
      if (ctx.threatEnemyId != null) targetId = ctx.threatEnemyId
    }
  } else if (def.option === 'HUNT') {
    // ── HUNT 是**纯委托**：不填 targetKind，target 交给 God 候选链自己解析 ──────
    // 2026-12-03（§199）：这里原来在有敌时填 `targetKind='enemy'`、有道具填 `'powerup'`，
    // 而 `NNOption` 对非 none 的 targetKind 走「目标执行」分支（自己 navigateTowards +
    // 自己开火），**绕过 God 的 7 候选链**（清场/切角/追击/废射门判断全丢）。
    // 700 局配对实测：54.29% → 76.43%（只把 targetKind 强制 none，+22.14pp，
    // LCB +18.18，p<10⁻⁴），且与 E1 74.00 / 固定 HUNT 75.14 / God 79.00 两两不显著。
    // HUNT 白名单本来就含 hunt/engage/aggro/firingLane/unifiedCandidates/pickup/dodge，
    // 「追谁 / 捡哪个道具」由候选链按局面仲裁，不需要注入。
    // 旧 HUNT_break 等价槽已在 P-E 原地改为上面的真 BREAK；HUNT 仍保持纯委托。
  } else if (def.option === 'INTERCEPT_BASE') {
    if (!forceAnchor && ctx.threatened && ctx.hasEnemy) {
      targetKind = 'enemy'
      // defense：只换「受威胁时打谁」；空闲 IB 仍守玩家侧 anchor（收窄语义）。
      if (targetMode === 'defense' && ctx.threatEnemyId != null) targetId = ctx.threatEnemyId
    } else if (ctx.anchor) {
      targetKind = 'anchor'
      target = ctx.anchor
    }
  } else if (ctx.anchor) {
    // HOLD：守基地锚点（break 在掩码里，且非 enemy 目标强制 direct）。
    // defense 只换锚点朝向：离基地最近敌那一侧的环外格；无 threatAnchor 回落原锚点。
    targetKind = 'anchor'
    target = targetMode === 'defense' ? (ctx.threatAnchor ?? ctx.anchor) : ctx.anchor
  }
  // break 只对 enemy 目标生效（L0：不为 anchor/powerup 拆墙）。
  const pathMode = def.pathMode === 'break' && targetKind === 'enemy' ? 'break' : 'direct'
  return {
    ...base,
    targetKind,
    target,
    ...(targetId != null ? { targetId } : {}),
    pathMode,
  }
}

/** World + 威胁标志 → 注入命令（executor 每 replan 调用一次）。 */
export function buildOptionCommand(
  slot: number,
  world: World,
  threatened: boolean,
  targetMode: OptionTargetMode = 'nearest',
  forceAnchor = false,
): NNOptionCommand {
  // BREAK 无论 targetMode 都要「离基地最近的活敌」作目标；defense 仍复用同一规则。
  const threat = targetMode === 'defense' || slot === BREAK_SLOT ? baseThreatInfo(world) : null
  return buildOptionCommandFromContext(
    slot,
    {
      hasEnemy: hasLiveEnemy(world),
      hasPowerUp: hasLivePowerUp(world),
      threatened,
      anchor: nearestBaseAnchor(world),
      ...(threat ? { threatEnemyId: threat.enemyId, threatAnchor: threat.anchor } : {}),
    },
    targetMode,
    forceAnchor,
  )
}

/** 调试/日志用：槽 id（越界返回 '?'）。 */
export function optionSlotId(slot: number): string {
  return OPTION_SLOT_IDS[slot] ?? '?'
}

/** 8 意图下标 → 槽（导出器/测试用；越界返回 0）。 */
export function intentIndexToOptionSlot(idx: number): number {
  const id = INTENT_IDS[idx]
  return id ? INTENT_TO_OPTION_SLOT[id] : 0
}

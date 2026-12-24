/**
 * auto-goal.ts — **Rule AI 的上层目标层（人类对齐的最小版）**。读 `World`，输出 `GoalTokenLike[]`。
 *
 * 本文件是编排器：选主威胁 → 守位 → 顺路拾取 → 多目标槽 → SHOOT。具体规则拆到同目录模块：
 *   · `goal-threat-score.ts` 主威胁打分（离基地近 / 裸奔 / 能直射 / 贴身）
 *   · `goal-defend.ts`       守位的三种口径（能打到威胁 / 覆盖多威胁 / 旧口径兜底）
 *   · `goal-pickup.ts`       顺路拾取（freeze/bomb/fence 近处优先）
 *   · `goal-shoot.ts`        站定狙击与狙击位（`shootMode` 两臂）
 *   · `goal-opening.ts`      开局哨位（`opening` 臂）
 *   · `goal-base-alert.ts`   基地威胁识别与「能拆家的车提前」
 *   · `goal-geom.ts`         共用几何（基地距离 / 朝北长射界 / 从某格能否命中）
 *
 * 规则来源（`tmp/analyze-goals.log`，9 段人类标签时间线）：
 *   · 人类的主目标永远是**最逼近基地的那辆车**（不是离玩家最近的）：g138 先打 (8,24) 的贴家车；
 *     g129 NAV 向西 4 格后打 (6,14)；g97 打 (9,1)；g125 打 (15,22)；
 *   · 基地有压力时并行给一个 **DEFEND 守位**（g138 `DEF@6..11,25`、g125 `DEF@16,23`、
 *     g143 `DEF@13,12..17`），目标格在基地/威胁之间；守位是「空间目标」，到达即完成，
 *     然后自动落到 HUNT；
 *   · 车贴到裸奔弹道上（`laneAhead==='base'`）时，守位取 `sealPlate` 的第一格（车身压弹道）。
 *
 * 契约：零 RNG、只读 `World`、不改任何状态；调用方按决策节拍（缺省 12 拍）重新注入。
 * 目标数 ≤3（主 HUNT + 守位 DEFEND + 顺路 PICKUP），与执行器的稀疏目标集工作点一致。
 *
 * v16（2026-12-12，**整局面板** `tools/sim/human-replay/auto-goal-game.ts`）：从人类录像的
 * 开局世界起跑 185 局，旧缺省 84 胜（45.4%）/ 66 拆家；三条规则改动后 **122 胜（65.9%）/ 45 拆**：
 *   · `nearBaseDist` 12→**16**（「先打眼前这辆」只在 16 格内没有敌车时生效）：107 胜 / 44 拆。
 *   · `ringDanger` 6→**2**（环墙门只留急救）：低档 0–2 都在 115–117 胜的平台，8 档崩到 13 胜。
 *   · `defendLos` 缺省**开**（守位必须能打到威胁）：单开 97 胜；与上两条合并 122 胜 / 45 拆。
 * 对照臂（同面板 185 局）：`--open` 109、`--stick 1` 110、`--every 8` 92、`--shoot` 19、
 * `--no-pickup` 72、`--defend-dist 10` 114 / 6 117、`--pickup-radius 6` 113 / 10 90。
 * 全部选项的逐条实测见 `DECISIONS.md §2026-12-12-auto-goal-*`。
 */
import { BASE_POS, CELL } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import {
  freezeAllHuntGoals,
  freezePhaseOf,
  freezeRemaining,
  planFreezeGoals,
  vertexForCell,
} from './freeze-goals'
import {
  APPROACH_MIN_PLAYER_ROW,
  approachColumnTank,
  approachingBaseColumn,
  bottomRowLaneThreat,
  bottomRowPrecursor,
  defendThreats,
  downLaneFiringThreat,
  isHorizontalBaseColumnPasser,
  southLanePriorityThreat,
} from './defend-threat'
import { baseThreatTank } from './goal-base-alert'
import { bottomRowInterceptCell, defendCell, defendCellLos, nearbyShootCell } from './goal-defend'
import {
  southDashActive,
  southDeepStrikeThreat,
  southQuickColumnEnemy,
  southReturnWorthy,
  southRowsToBottom,
  southUrgentStrikeTarget,
} from './south-lane'
import { dBaseOf, northLaneClear, northLaneKind } from '../core/goal-geom'
import { pickOpeningCell } from './goal-opening'
import {
  DEFEND_VALUE_PICKUPS,
  HIGH_VALUE_PICKUPS,
  HIGH_VALUE_PICKUPS_ALERT,
  LOWER_HALF_ROW,
  LOW_VALUE_PICKUPS,
  MEDIUM_VALUE_PICKUPS,
  NO_PICKUPS,
  PICKUP_FIRST_TYPES,
  bestPickup,
  bonusPickup,
  enemyBaseKillTicks,
  highPriorityPickupBeforeBaseBreak,
  nearestLowerHalfPickup,
  nearestPickup,
  nearestPickupOnWay,
  pickupReachTicks,
  southHalfPickupWindow,
  isCriticalBaseDuel,
  mandatoryFreezePickup,
  safeDefendPickup,
  safeShootPickup,
  safeValuePickup,
  type PickupTarget,
} from './goal-pickup'
import { pickupAllowedForTank } from './pickup-policy'
import { matchKeyOf } from '../contracts/goal-set'
import {
  anyInLine,
  basePressure,
  duelAdvantage,
  duelBlocked,
  enemiesMostlyUpperHalf,
  expectAtCell,
  pcCell,
  pickHopCellEV,
  pickStanceCell,
  pickShootTarget,
  pickSnipeSpot,
  shootTickAt,
  uncoveredMuzzles,
} from './goal-shoot'
import { threatScore } from './goal-threat-score'
import { centerCell, centerCol, centerRow, isShielded, tankCell } from '../core/grid'
import { laneAhead } from '../core/seal'
import type { AutoGoalOptions } from '../contracts/options'
import type { GoalPlan, GoalPlanInput } from '../contracts/goal'
import { normalizeGoals } from './goal-normalize'
import { rankTargets, type TargetCandidate } from './target-priority'
import { DEFAULT_GOAL_OPTIONS, resolveRuleEnv } from '../contracts/options'
import { enemyLaneCoversBox } from '../predict/threat'
import { soloDuelAdvantage, spawnTopReachCols } from '../predict/stance-eval'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../contracts/types'

/** 终局期门槛：剩余敌车数（含正在出生的，`world.enemiesRemaining`）≤ 该值即进入终局收尾。 */
const ENDGAME_ENEMIES = 3
/**
 * 终局期也不绕路捡的道具（用户口径 2026-12-17）：`boat` / `decoy` / `mine` / `repair` / `shield`。
 * 只有严格顺路（去主 HUNT 目标的路上经过，绕路 = 0 格）才捡；其余道具照常。
 */
const ENDGAME_ONWAY_PICKUPS: ReadonlySet<string> = new Set([
  'boat',
  'decoy',
  'mine',
  'repair',
  'shield',
])

/**
 * 价值优先拾取的高价值集 + `tank`（2026-12-24）：tank 提供持续 ally 火力，
 * 人类对 tank 的拾取率 95%（本规则臂仅 70–73%），按高价值计分/放宽半径。
 */
const HIGH_VALUE_PICKUPS_TANK: ReadonlySet<string> = new Set([...HIGH_VALUE_PICKUPS, 'tank'])
const HIGH_VALUE_PICKUPS_ALERT_TANK: ReadonlySet<string> = new Set([
  ...HIGH_VALUE_PICKUPS_ALERT,
  'tank',
])

/**
 * 25×25 顶点格是否落在玩家 2×2 足迹（左上角 `col,row`）里——与执行器的到达判据同口径。
 */
function coversCell(cell: number, col: number, row: number): boolean {
  if (cell < 0) return false
  const c = cell % 25
  const r = (cell / 25) | 0
  return c >= col && c <= col + 1 && r >= row && r <= row + 1
}

/**
 * 是否已站到位：`exact` 时要求「朝北 6px 弹带实际覆盖 col c/c+1」且左上角行 == 目标行
 * （`exactCell`，见 goal.ts）。允许停在 c*16 边界右侧/左侧 1–2px：例如 x=c*16-1 时
 * 弹带仍是 c/c+1 两列，物理几何等价；但 x=c*16-15（在左一格内）弹带落在 c-1/c，不算到位。
 */
function atStanceCell(cell: number, col: number, row: number, exact: boolean, px: number): boolean {
  if (cell < 0) return false
  if (!exact) return coversCell(cell, col, row)
  const c = cell % 25
  const r = (cell / 25) | 0
  if (row !== r) return false
  const bandLo = Math.floor((px + 13) / CELL)
  const bandHi = Math.floor((px + 19 - 0.001) / CELL)
  return bandLo === c && bandHi === c + 1
}

/** 玩家到最近活敌的曼哈顿**格距**（无活敌 = 999）。 */
function nearestEnemyDist(world: World, player: Tank): number {
  const pc = centerCell(player)
  let best = 999
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < best) best = d
  }
  return best
}

/**
 * `woundedTargetW` 的折扣量（0 = 不调）。**选目标与粘滞比较必须共用它**：粘滞块用原始
 * `threatScore` 时，加权刚选出的残血车会被立刻拉回上一份目标（旋钮失效）。
 */
function woundDiscount(t: Tank, player: Tank | null, on: boolean, w: number): number {
  if (!on || !player) return 0
  const hitsLeft = Math.ceil(t.hp / Math.max(1, player.damage))
  if (hitsLeft > 2) return 0
  return w * (hitsLeft <= 1 ? 2 : 1)
}

export type { AutoGoalOptions } from '../contracts/options'

function planSignature(goals: readonly GoalTokenLike[]): string {
  let sig = ''
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (i > 0) sig += '|'
    if (g.trackId !== undefined) sig += `${g.type}:e${g.trackId}`
    else sig += `${g.type}:c${g.cell ?? -1}`
  }
  return sig
}

/**
 * 统一目标计划入口（plan §3.2 / P2）：normal / freeze / endgame 唯一编排入口。
 * 输出已规范化：priority 降序 → canonicalRank 升序；SHOOT/HUNT 互斥；DEFEND/SHOOT 互斥；去重。
 */
export function planGoals(
  world: World,
  opts: AutoGoalOptions = {},
  input: GoalPlanInput = {},
): GoalPlan {
  const planner = input.planner ?? 'auto'
  // self：目标层的「玩家」引用。缺省 world.player（既有调用逐字节不变）。
  const tank = input.tank !== undefined ? input.tank : world.player
  if (planner === 'singlePrimary') {
    const plan = planFreezeGoals(world, input.freezePolicy ?? {}, tank)
    const goals = normalizeGoals(plan.goals)
    return {
      mode: 'freeze',
      goals,
      signature: plan.signature,
      reason: plan.reason,
      phase: plan.phase,
      detour: plan.detour,
    }
  }
  const normal = normalizeGoals(inferGoalsInner(world, opts, tank))
  if (planner === 'allHunt' || (planner === 'auto' && world.freezeTimer > 0)) {
    const goals = normalizeGoals(freezeAllHuntGoals(world, opts, normal, tank))
    const phase = freezePhaseOf(freezeRemaining(world), input.freezePolicy ?? {})
    return {
      mode: 'freeze',
      goals,
      signature: planSignature(goals),
      reason: goals.some((g) => g.type === GOAL_DEFEND)
        ? 'base'
        : goals.length > 0
          ? 'engage'
          : 'none',
      phase,
    }
  }
  if (
    planner === 'auto' &&
    world.enemiesRemaining > 0 &&
    world.enemiesRemaining <= ENDGAME_ENEMIES
  ) {
    const goals = normalizeGoals(endgameGoals(world, opts, normal, tank))
    return {
      mode: 'endgame',
      goals,
      signature: planSignature(goals),
      reason: goals.some((g) => g.type === GOAL_DEFEND)
        ? 'base'
        : goals.length > 0
          ? 'engage'
          : 'none',
    }
  }
  return {
    mode: 'normal',
    goals: normal,
    signature: planSignature(normal),
    reason: normal.some((g) => g.type === GOAL_DEFEND)
      ? 'base'
      : normal.length > 0
        ? 'engage'
        : 'none',
  }
}

/**
 * 兼容适配器：旧调用方拿目标数组，内部走 planGoals（planner='auto'）。
 */
export function inferGoals(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  // 等价于 planGoals(..., {planner:'auto'}).goals，但跳过 signature/reason 元数据计算
  // （eval 热路径每 12 拍调用一次，只消费 goals；signature 分支由 planGoals 仍保留）。
  const tank = world.player
  const normal = normalizeGoals(inferGoalsInner(world, opts, tank))
  if (world.freezeTimer > 0) return normalizeGoals(freezeAllHuntGoals(world, opts, normal, tank))
  if (world.enemiesRemaining > 0 && world.enemiesRemaining <= ENDGAME_ENEMIES) {
    return normalizeGoals(endgameGoals(world, opts, normal, tank))
  }
  return normal
}

/** 终局期：全敌 HUNT，只保留严格顺路的指定道具拾取。 */
function endgameGoals(
  world: World,
  opts: AutoGoalOptions,
  normal: GoalTokenLike[],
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
  const ordered = orderedEnemies(world, opts, player, defendingNow)
  const primary = ordered.length > 0 ? ordered[0]! : null
  const keep: GoalTokenLike[] = []
  // 上一目标集里已锁存的 PICKUP（人类 PICKUP latch 口径）：终局主 HUNT 目标移动时
  // 不再按「此刻是否严格顺路」把它剥掉→下一拍再放回（g94 shield 483 拍振荡）。
  const prevPick = opts.prev?.some(
    (g) => g.type === GOAL_PICKUP && g.cell !== undefined && g.cell >= 0,
  )
    ? opts.prev?.find((g) => g.type === GOAL_PICKUP && g.cell !== undefined && g.cell >= 0)
    : undefined
  for (let i = 0; i < normal.length; i++) {
    const g = normal[i]!
    if (g.type !== GOAL_PICKUP) continue
    const latched = prevPick !== undefined && prevPick.cell === g.cell
    // priority=1 的拾取（安全近价值/下半区/竞速）本身已压过普通 HUNT；终局径路门
    // 不再把它剥掉→下一拍叉放回（g94 shield 逐拍振荡 473 拍）。
    if (g.priority === 1 || latched || pickupStrictlyOnWay(world, player, g, primary)) keep.push(g)
  }
  return huntAllGoals(defendingNow, ordered, keep)
}

/**
 * 终局期道具门：`ENDGAME_ONWAY_PICKUPS` 里的道具只有在**严格顺路**（玩家→道具→主 HUNT 目标
 * 的曼哈顿距离等于玩家→主目标的直达距离）时才保留；其余类型照常保留。
 */
function pickupStrictlyOnWay(
  world: World,
  player: Tank,
  pickup: GoalTokenLike,
  primary: Tank | null,
): boolean {
  let type: string | null = null
  let col = 0
  let row = 0
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const pc0 = Math.floor((pu.x + pu.w / 2) / CELL)
    const pr0 = Math.floor((pu.y + pu.h / 2) / CELL)
    if (vertexForCell(world, pc0, pr0) !== pickup.cell) continue
    type = pu.type
    col = pc0
    row = pr0
    break
  }
  if (type === null || !ENDGAME_ONWAY_PICKUPS.has(type)) return true
  if (!primary) return false
  const pc = centerCell(player)
  const tc = centerCell(primary)
  const direct = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
  const via =
    Math.abs(col - pc.col) +
    Math.abs(row - pc.row) +
    Math.abs(tc.col - col) +
    Math.abs(tc.row - row)
  return via <= direct
}

/** 终局期全敌排序：走 rankTargets 同一 tier 总排序（allHunt 路径）。 */
function orderedEnemies(
  world: World,
  opts: AutoGoalOptions,
  player: Tank,
  defendingNow: Tank[],
): Tank[] {
  const defendIds = new Set<number>()
  for (let i = 0; i < defendingNow.length; i++) defendIds.add(defendingNow[i]!.id)
  const closeRadius = opts.closeRadius ?? DEFAULT_GOAL_OPTIONS.closeRadius
  const nearBaseDist = opts.nearBaseDist ?? DEFAULT_GOAL_OPTIONS.nearBaseDist
  let nearBase = false
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (dBaseOf(t) <= nearBaseDist) {
      nearBase = true
      break
    }
  }
  const cands: TargetCandidate[] = []
  rankTargets(
    world,
    player,
    {
      defendIds,
      nearBase,
      closeRadius,
      closeBonus: 0,
      huntRadius: 40,
      includeSpawning: true,
      baseNow: false,
      nearLead: false,
    },
    cands,
  )
  const out: Tank[] = []
  for (let i = 0; i < cands.length; i++) out.push(cands[i]!.tank)
  return out
}

/** 全敌 HUNT 目标集：DEFEND 状态标记 + 保留项（PICKUP）+ 每辆敌车一个 HUNT token。 */
function huntAllGoals(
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

function inferGoalsInner(
  world: World,
  opts: AutoGoalOptions = {},
  tank?: Tank | null,
): GoalTokenLike[] {
  const huntRadius = opts.huntRadius ?? DEFAULT_GOAL_OPTIONS.huntRadius
  const nearBaseDist = opts.nearBaseDist ?? DEFAULT_GOAL_OPTIONS.nearBaseDist
  const closeRadius = opts.closeRadius ?? DEFAULT_GOAL_OPTIONS.closeRadius
  const closeBonus = opts.closeBonus ?? DEFAULT_GOAL_OPTIONS.closeBonus
  const lowHpRetreat = opts.lowHpRetreat ?? DEFAULT_GOAL_OPTIONS.lowHpRetreat
  const stick = opts.stick ?? DEFAULT_GOAL_OPTIONS.stick
  const multiHunt = Math.max(0, opts.multiHunt ?? DEFAULT_GOAL_OPTIONS.multiHunt)
  const multiHuntBand = opts.multiHuntBand ?? DEFAULT_GOAL_OPTIONS.multiHuntBand
  const baseLeashOn = opts.baseLeash ?? DEFAULT_GOAL_OPTIONS.baseLeash
  const pickupRadius = opts.pickupRadius ?? DEFAULT_GOAL_OPTIONS.pickupRadius
  // `pickupRadius: 0` = 拾取全关（含顺路）；否则宽半径缺省 16。
  const pickupWide = pickupRadius <= 0 ? 0 : (opts.pickupWide ?? DEFAULT_GOAL_OPTIONS.pickupWide)
  const pickupDetour = opts.pickupDetour ?? DEFAULT_GOAL_OPTIONS.pickupDetour
  const pickupFirstRadius = opts.pickupFirstRadius ?? DEFAULT_GOAL_OPTIONS.pickupFirstRadius
  const pickupQuietBase = opts.pickupQuietBase ?? DEFAULT_GOAL_OPTIONS.pickupQuietBase
  const pickupValueBonus = Math.max(
    0,
    opts.pickupValueBonus ?? DEFAULT_GOAL_OPTIONS.pickupValueBonus,
  )
  let shoot = opts.shoot ?? DEFAULT_GOAL_OPTIONS.shoot
  // 对齐臂参数仅在接管上下文（t0 注入人类目标集，runner 置 `takeover:true`）生效；
  // 非接管（从开局自跑）整体回落旧面板默认口径（pressure 0.2 / after 600 / stand 16 / picker 关等）。
  const alignFallback =
    (opts.shootAlignTakeoverOnly ?? DEFAULT_GOAL_OPTIONS.shootAlignTakeoverOnly) &&
    opts.takeover !== true
  const pressureMax = alignFallback
    ? 0.2
    : (opts.shootPressureMax ?? DEFAULT_GOAL_OPTIONS.shootPressureMax)
  const shootAfterTick = alignFallback
    ? 600
    : (opts.shootAfterTick ?? DEFAULT_GOAL_OPTIONS.shootAfterTick)
  const shootEndgameOff = alignFallback
    ? 0
    : (opts.shootEndgameOff ?? DEFAULT_GOAL_OPTIONS.shootEndgameOff)
  const shootStaleTicks = alignFallback
    ? 0
    : (opts.shootStaleTicks ?? DEFAULT_GOAL_OPTIONS.shootStaleTicks)
  const pressureBand = opts.shootPressureBand ?? DEFAULT_GOAL_OPTIONS.shootPressureBand
  const shootMode = opts.shootMode ?? DEFAULT_GOAL_OPTIONS.shootMode
  const shootHold = opts.shootHold ?? DEFAULT_GOAL_OPTIONS.shootHold
  const shootStand = opts.shootStand ?? DEFAULT_GOAL_OPTIONS.shootStand
  const shootHorizon = Math.max(4, opts.shootHorizon ?? DEFAULT_GOAL_OPTIONS.shootHorizon)
  const shootExpectMin = Math.max(0, opts.shootExpectMin ?? DEFAULT_GOAL_OPTIONS.shootExpectMin)
  const shootHoldMin = Math.max(0, opts.shootHoldMin ?? DEFAULT_GOAL_OPTIONS.shootHoldMin)
  const shootHoldHorizon = Math.max(
    4,
    opts.shootHoldHorizon ?? DEFAULT_GOAL_OPTIONS.shootHoldHorizon,
  )
  const shootCooldown = Math.max(0, opts.shootCooldown ?? DEFAULT_GOAL_OPTIONS.shootCooldown)
  const shootStandMaxBase = Math.max(
    0,
    alignFallback ? 16 : (opts.shootStandMaxBase ?? DEFAULT_GOAL_OPTIONS.shootStandMaxBase),
  )
  const shootQuietBase = Math.max(0, opts.shootQuietBase ?? DEFAULT_GOAL_OPTIONS.shootQuietBase)
  const shootEntryClearBase = Math.max(
    0,
    Math.floor(opts.shootEntryClearBase ?? DEFAULT_GOAL_OPTIONS.shootEntryClearBase),
  )
  const shootEntryDefendHold = Math.max(
    0,
    Math.floor(opts.shootEntryDefendHold ?? DEFAULT_GOAL_OPTIONS.shootEntryDefendHold),
  )
  const shootEntryEndgameOff = Math.max(
    0,
    Math.floor(opts.shootEntryEndgameOff ?? DEFAULT_GOAL_OPTIONS.shootEntryEndgameOff),
  )
  const shootEntryMinHp = Math.max(
    0,
    alignFallback ? 0 : (opts.shootEntryMinHp ?? DEFAULT_GOAL_OPTIONS.shootEntryMinHp),
  )
  const shootPostDefMinHp = Math.max(
    0,
    alignFallback ? 0 : (opts.shootPostDefMinHp ?? DEFAULT_GOAL_OPTIONS.shootPostDefMinHp),
  )
  const shootNearGuard = Math.max(
    0,
    Math.floor(opts.shootNearGuard ?? DEFAULT_GOAL_OPTIONS.shootNearGuard),
  )
  /** 提前拦截门的「玩家已在基地带」行下限（剂量扫描用；缺省 `APPROACH_MIN_PLAYER_ROW`）。 */
  const approachRow = opts.approachMinRow ?? APPROACH_MIN_PLAYER_ROW
  const shootDuel = opts.shootDuel ?? DEFAULT_GOAL_OPTIONS.shootDuel
  const shootReentry = opts.shootReentry ?? DEFAULT_GOAL_OPTIONS.shootReentry
  const shootEntryNoLine = opts.shootEntryNoLine ?? DEFAULT_GOAL_OPTIONS.shootEntryNoLine
  const shootEntryHorizon = Math.max(4, opts.shootEntryHorizon ?? shootHorizon)
  const shootEntryNearMax = Math.max(
    0,
    Math.floor(opts.shootEntryNearMax ?? DEFAULT_GOAL_OPTIONS.shootEntryNearMax),
  )
  const shootMaxTicks = Math.max(
    0,
    Math.floor(opts.shootMaxTicks ?? DEFAULT_GOAL_OPTIONS.shootMaxTicks),
  )
  const shootExitDrainHorizon = Math.max(
    0,
    Math.floor(opts.shootExitDrainHorizon ?? DEFAULT_GOAL_OPTIONS.shootExitDrainHorizon),
  )
  const shootExitDrainMin = opts.shootExitDrainMin ?? DEFAULT_GOAL_OPTIONS.shootExitDrainMin
  const shootExitPreBase = Math.max(
    0,
    Math.floor(
      alignFallback ? 0 : (opts.shootExitPreBase ?? DEFAULT_GOAL_OPTIONS.shootExitPreBase),
    ),
  )
  const shootEntryMaxRow = Math.max(
    0,
    Math.min(
      24,
      Math.floor(
        alignFallback ? 24 : (opts.shootEntryMaxRow ?? DEFAULT_GOAL_OPTIONS.shootEntryMaxRow),
      ),
    ),
  )
  const shootEntryPick =
    !alignFallback && (opts.shootEntryPick ?? DEFAULT_GOAL_OPTIONS.shootEntryPick)
  const shootPickNeedLine = opts.shootPickNeedLine ?? DEFAULT_GOAL_OPTIONS.shootPickNeedLine
  const shootPickMinExpect = Math.max(
    0,
    opts.shootPickMinExpect ?? DEFAULT_GOAL_OPTIONS.shootPickMinExpect,
  )
  const shootPickMinScore = opts.shootPickMinScore ?? DEFAULT_GOAL_OPTIONS.shootPickMinScore
  const shootPickStepW = alignFallback
    ? 1.6
    : (opts.shootPickStepW ?? DEFAULT_GOAL_OPTIONS.shootPickStepW)
  const shootPickNorthW = opts.shootPickNorthW ?? DEFAULT_GOAL_OPTIONS.shootPickNorthW
  const shootPickBaseW = alignFallback
    ? 0.8
    : (opts.shootPickBaseW ?? DEFAULT_GOAL_OPTIONS.shootPickBaseW)
  const shootPickForwardW = opts.shootPickForwardW ?? DEFAULT_GOAL_OPTIONS.shootPickForwardW
  const shootPickNearW = alignFallback
    ? 1.2
    : (opts.shootPickNearW ?? DEFAULT_GOAL_OPTIONS.shootPickNearW)
  const shootPickNowW = opts.shootPickNowW ?? DEFAULT_GOAL_OPTIONS.shootPickNowW
  const shootPickLaneW = opts.shootPickLaneW ?? DEFAULT_GOAL_OPTIONS.shootPickLaneW
  const shootPickNorthLaneW = opts.shootPickNorthLaneW ?? DEFAULT_GOAL_OPTIONS.shootPickNorthLaneW
  const shootPickSpawnCoverW =
    opts.shootPickSpawnCoverW ?? DEFAULT_GOAL_OPTIONS.shootPickSpawnCoverW
  const shootPickUpperWalk = Math.max(
    0,
    Math.floor(opts.shootPickUpperWalk ?? DEFAULT_GOAL_OPTIONS.shootPickUpperWalk),
  )
  const shootPickGateW = alignFallback
    ? 0.5
    : (opts.shootPickGateW ?? DEFAULT_GOAL_OPTIONS.shootPickGateW)
  const shootPickFutureW = opts.shootPickFutureW ?? DEFAULT_GOAL_OPTIONS.shootPickFutureW
  const shootPickMuzzleAllow = Math.max(
    0,
    Math.floor(opts.shootPickMuzzleAllow ?? DEFAULT_GOAL_OPTIONS.shootPickMuzzleAllow),
  )
  const shootEntryWalk = Math.max(
    1,
    Math.floor(opts.shootEntryWalk ?? DEFAULT_GOAL_OPTIONS.shootEntryWalk),
  )
  const shootHop = Math.max(0, Math.floor(opts.shootHop ?? DEFAULT_GOAL_OPTIONS.shootHop))
  const shootHopTicks = Math.max(
    60,
    Math.floor(opts.shootHopTicks ?? DEFAULT_GOAL_OPTIONS.shootHopTicks),
  )
  const shootHopMargin = Math.max(0, opts.shootHopMargin ?? DEFAULT_GOAL_OPTIONS.shootHopMargin)
  const shootHopMinShootTicks = Math.max(
    0,
    Math.floor(opts.shootHopMinShootTicks ?? DEFAULT_GOAL_OPTIONS.shootHopMinShootTicks),
  )
  const shootOpening = opts.shootOpening ?? DEFAULT_GOAL_OPTIONS.shootOpening
  const tanks = world.allTanks
  /** 上一份目标集里的「小挪」NAVIGATE（`stanceHop`）：正在走向/已到达备用狙击位。 */
  const prevHopGoal = opts.prev?.find((g) => g.type === GOAL_NAVIGATE && g.stanceHop === true)

  const selfTank = tank !== undefined ? tank : world.player
  const player = selfTank && selfTank.alive ? selfTank : null
  // **基地压力门**：用户口径「SHOOT 的前提是基地无威胁」。判据是基地受压程度，不是剩余敌人数。
  // **只拦「开新段」**：已经在位上（prev 的 SHOOT 覆盖玩家）时不看这一门——SHOOT 的结束条件
  // 已有四条（`defendThreats` / `baseThreatTank` / 炮口 / 基地安静门），压力计分带内的远车
  // （x202 g19：两辆在 dBase 22–23、无人压家，压力 0.87）不该把人类站满 100 拍的段掐断。
  if (shoot && pressureMax > 0 && basePressure(world, world.allTanks, pressureBand) > pressureMax) {
    const prevShootGate = opts.prev?.find((g) => g.type === GOAL_SHOOT)
    let holding = false
    if (shootStand && player && prevShootGate) {
      const pc0 = tankCell(player)
      const gateCell =
        (prevShootGate.targetKind ?? 1) === 1 && (prevShootGate.cell ?? -1) >= 0
          ? prevShootGate.cell!
          : pc0.col + 25 * pc0.row
      holding = coversCell(gateCell, pc0.col, pc0.row)
    }
    if (!holding) shoot = false
  }
  // DEFEND（用户口径 2026-12-13）：基地处于威胁中的片段 ⇒ **所有**威胁车按威胁分排队。
  // 集合判据与语料标签同源（`defend-threat.ts` 四条规则的并集），执行由 HUNT 承担。
  const allDefendList: Tank[] = defendThreats(world)
  // g100 0:27：基地列附近无障碍横穿的「路过车」不进入 DEFEND 目标队列（优先级降到 passer 层），
  // 但只要场上仍有任何 DEFEND 威胁（含该车本身），DEFEND 状态标记/守家态保持成立。
  // 被排除的车仍保留为普通 HUNT 副目标（无 defend 标记），只是排在真 DEFEND 副槽之后。
  const passerList: Tank[] = []
  const defendList: Tank[] = []
  for (let i = 0; i < allDefendList.length; i++) {
    const t = allDefendList[i]!
    if (isHorizontalBaseColumnPasser(world, t)) passerList.push(t)
    else defendList.push(t)
  }
  // 底行横车 / 南下直射前驱 leash 的剂量门（用户口径 2026-12-16，目标层实现）：
  // 只在基地已受损（≤60% 上限）且玩家在基地带附近时启用。基地满血时主动出击把南下车杀在
  // 半路是赢局（x202 g14：base120 追到 row7 杀掉 1428 获胜）；受损后（g0/g36/g106/g194 都从
  // base70 起）才需要守基地带。
  const baseLeashReady =
    baseLeashOn &&
    world.baseHp > 0 &&
    world.baseHp * 100 <= world.baseMaxHp * 60 &&
    player !== null &&
    dBaseOf(player) <= 10
  let bottomPrecursor = false
  if (baseLeashReady) {
    for (let i = 0; i < tanks.length; i++) {
      if (bottomRowPrecursor(world, tanks[i]!)) {
        bottomPrecursor = true
        break
      }
    }
  }
  // 提前拦截（用户纪律 2026-12-14）：**当前没有任何 DEFEND 威胁、且玩家已在基地带**时，
  // 把「正朝基地列横移」的车提前当成威胁。依据 x202 g154：人类在 row 18–20 中就把它打死
  // （k=380 kill 13→14），而规则等它下到底行（row 23+）才认，接触时只剩 ~2 个开火槽。
  // 三道门同时成立才生效（c6 全开时整局 126）：① 无现有 DEFEND ② 玩家 row ≥ 18
  // ③ 车在基地带的同一行车道上朝基地列开。
  if (!shoot && allDefendList.length === 0 && player && ((player.y / CELL) | 0) >= approachRow) {
    const early = approachColumnTank(world)
    if (early) defendList.push(early)
  }
  if (defendList.length > 1) {
    const defScore = new Map<Tank, number>()
    for (let i = 0; i < defendList.length; i++) {
      const d = defendList[i]!
      defScore.set(d, threatScore(world, d, player, closeBonus))
    }
    defendList.sort((a, b) => defScore.get(a)! - defScore.get(b)!)
  } else if (defendList.length === 1) {
    // 单元素无需排序（behavior 等同）。
  }
  const defending = allDefendList.length > 0 || defendList.length > 0
  // 用户口径 2026-12-17（g36 0:15）：场上有「南下转直击」敌车（任意列，含出生闪烁期）时
  // 视为紧迫防守：不开 SHOOT 站定、不捡非高防守价值道具，转 HUNT 提前移动拦截。
  // 紧迫南下威胁：downLaneFiringThreat 且（southLanePriorityThreat 或 基地列走廊 ±5/±6）。
  // 只按任意列 downLaneFiringThreat 会把「地图最北端任意一辆朝下车」都当紧迫威胁（600 局 −17）。
  const southUrgent = (t: Tank): boolean => {
    if (player && southDeepStrikeThreat(world, player, t)) return true
    if (!downLaneFiringThreat(world, t)) return false
    if (southLanePriorityThreat(world, t)) return true
    const cc = Math.floor((t.x + t.w / 2) / CELL)
    return cc >= BASE_POS.col - 5 && cc <= BASE_POS.col + 6
  }
  // 只在基地已受损（未满血且 ≤70）时启用：无门槛会把满血基地局的南下威胁也一律拉去拦截/禁 SHOOT，
  // 600 局 A/B 实测 433→415（−18）；与 g36 接管点（baseHp=70/120）一致。
  // `baseHp < baseMaxHp` 同时排除测试/经典模式里 1/1 的满血基底。
  let southDirectThreat = false
  if (world.baseHp <= 70 && world.baseHp < world.baseMaxHp) {
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy') continue
      if (southUrgent(t)) {
        southDirectThreat = true
        break
      }
    }
  }
  // 用户口径 2026-12-19（g5 0:15/0:20）：有南下转直击 / 底行直击位敌车时立即回防 ——
  // 满血基地也禁非防守向拾取与 SHOOT；玩家距底行 ≥ 敌车两倍时还必须一路直行（禁拾取绕路）。
  const rushThreat = player ? southUrgentStrikeTarget(world, player, null) : null
  const rushActive =
    rushThreat !== null && player !== null && !defending && southRowsToBottom(player) > 0
  const rushDash =
    rushActive &&
    player !== null &&
    rushThreat !== null &&
    southDashActive(world, player, rushThreat)
  if (rushActive) southDirectThreat = true
  // g11 0:26（基地受损 + 同场两辆南下转直击、玩家可迅速进入敌车所在列开火）：立即回防，不进 SHOOT/捡拾。
  const quickTarget =
    player !== null && !defending && world.baseHp < world.baseMaxHp
      ? southQuickColumnEnemy(world, player, null)
      : null
  const quickReturn =
    player !== null && quickTarget !== null && southReturnWorthy(world, player, quickTarget)
  /** 底行横车/南下前驱 leash（目标层）：基地受损 + 玩家在基地带附近 + 前驱出现时，
   * 不追 dBase≥18 的远车（改为基地带守位 NAVIGATE）。 */
  const baseLeash = baseLeashReady && bottomPrecursor
  // 基地附近有没有车：有 ⇒ 按「离基地」排；没有 ⇒ 允许「先清身边 3 格内的车」
  // （g143：三辆车 dBase 24/36/30，人类先打 (6,0) 的 720）。
  let nearBase = false
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) <= nearBaseDist) {
      nearBase = true
      break
    }
  }
  // 步骤 3：rankTargets 单一 tier 总排序（base_now > defend > base_ahead(gated) > south_lane > close > general）。
  const woundedTargetW = Math.max(0, opts.woundedTargetW ?? DEFAULT_GOAL_OPTIONS.woundedTargetW)
  const woundedOk = woundedTargetW > 0 && !defending && baseThreatTank(world) === null
  const defendIds = new Set<number>()
  for (let i = 0; i < defendList.length; i++) defendIds.add(defendList[i]!.id)
  // close 候选仅服务 closeBaseSlack>0 的旧兼容门；默认 0 由 rankTargets 的 close tier 承担。
  let close: Tank | null = null
  if (!nearBase && player) {
    const pcCol = centerCol(player)
    const pcRow = centerRow(player)
    let closeD = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) > huntRadius) continue
      const d = Math.abs(centerCol(t) - pcCol) + Math.abs(centerRow(t) - pcRow)
      if (d <= closeRadius && d < closeD) {
        closeD = d
        close = t
      }
    }
  }
  const closeSlack = opts.closeBaseSlack ?? DEFAULT_GOAL_OPTIONS.closeBaseSlack
  const aligned = opts as { huntBaseAhead?: boolean; baseFlatFace?: number; row?: number }
  // nearLead 滞回（g24 0:34）：把上一份计划里的主 HUNT 目标 trackId 传下去，
  // 让它在 dBase 跨阈值回落时保持第一（资格不符时 rankTargets 会自动忽略）。
  let nearLeadStickyId: number | undefined
  if (opts.prev) {
    for (let i = 0; i < opts.prev.length; i++) {
      const g = opts.prev[i]!
      if (g.type === GOAL_HUNT && g.trackId !== undefined && g.trackId > 0) {
        nearLeadStickyId = g.trackId
        break
      }
    }
  }
  const candidates: TargetCandidate[] = []
  rankTargets(
    world,
    player,
    {
      defendIds,
      defending,
      nearBase,
      closeRadius: closeSlack > 0 ? 0 : closeRadius,
      closeBonus,
      huntRadius,
      woundedTargetW,
      woundedOk,
      huntBaseAhead: aligned.huntBaseAhead === true,
      baseFlatFace: aligned.baseFlatFace,
      southUrgent,
      nearLeadStickyId,
    },
    candidates,
  )
  let best: Tank | null = candidates.length > 0 ? candidates[0]!.tank : null
  if (close && closeSlack > 0 && (!best || dBaseOf(close) <= dBaseOf(best) + closeSlack))
    best = close
  // 目标粘滞（`stick`，默认 0）：上一份主 HUNT 目标还能打就继续打（只在基地安全时生效）。
  if (best && stick > 0 && opts.prev && !nearBase) {
    const prevHunt = opts.prev.find(
      (g) => g.type === GOAL_HUNT && g.trackId !== undefined && g.trackId !== best!.id,
    )
    const prevTank =
      prevHunt?.trackId === undefined
        ? null
        : (tanks.find((t) => t.id === prevHunt.trackId && t.alive && t.spawnTimer <= 0) ?? null)
    if (prevTank && prevTank.allegiance === 'enemy' && dBaseOf(prevTank) <= huntRadius) {
      const prevScore =
        threatScore(world, prevTank, player, closeBonus) -
        woundDiscount(prevTank, player, woundedOk, woundedTargetW)
      const bestScore =
        threatScore(world, best, player, closeBonus) -
        woundDiscount(best, player, woundedOk, woundedTargetW)
      if (prevScore <= bestScore + stick) best = prevTank
    }
  }
  // 基地带 leash（目标层，用户口径 2026-12-16）：前驱出现 + 基地受损 + 玩家在基地带附近时，
  // 目标离基地太远（dBase≥18）就不再追出去（g0 追 965 横跨全图 / g194 追 636、874 北上），
  // 改为 NAVIGATE 到带内守位/拦截格（同拍仍保留 PICKUP/DEFEND，不吞掉高价值道具）。
  let leashHold = -1
  if (baseLeash && player && best && bottomRowPrecursor(world, best) && dBaseOf(best) >= 18) {
    const hold = bottomRowInterceptCell(world, player, best)
    // 若守位格已被玩家 2×2 足迹覆盖，执行器会在注入当拍 completeGoal 弹空槽 ⇒
    // 每次 replan 都重发同一个已覆盖 NAVIGATE = 整段 12–24 拍 HOLD 无限循环（g165 站桩 1200 拍）。
    // 非冰冻期同理（S34 取证 id=1258 连续 117 拍、id=2098 连续 132 拍 goalCell=null 只跑 runDodgeOnly）：
    // leashHold NAVIGATE 常是最后一个可执行槽（[DEFEND, NAVIGATE] 中 DEFEND 被 resolveGoal 跳过），
    // 弹空即 goalIdx 越过队尾、签名不变，只能等 ruleHoldRun>=24 重注入再当拍弹空。
    // 跳过已覆盖的 leashHold 落回常规 HUNT；玩家一旦被带离守位覆盖（!holdCovered），下轮 replan 即恢复 leash。
    const holdCovered =
      hold !== null &&
      coversCell(hold.col + 25 * hold.row, tankCell(player).col, tankCell(player).row)
    if (hold && !holdCovered) {
      leashHold = hold.col + 25 * hold.row
    }
  }
  if (!best) {
    // **清场后的 bonus window**（`pickupWindowEntered`）：场上还有道具时游戏保持 `playing`，
    // 人类会把剩下的道具捡完 —— 全部捡完立刻 `stageclear`；目标层返回 [] 只能原地等满
    // 601 拍窗口。x202 倒数 100 拍（202 局）：规则臂 HOLD 占 27.9% 的拍、61 局；同窗胜场
    // 91 vs 人类 191，慢的局几乎全是这段等待。bonus 期没有敌人，拾取不看「顺路」半径。
    // s36（规则 9）：bonus time 按 tank ≥ star > guard ≥ frenzy > rewind > sacrifice > others
    // 选，优先于 freeze 强制拾取（freeze 属于 others）。
    if (player && world.enemiesRemaining <= 0 && world.pickupWindowEntered) {
      const pu = bonusPickup(world, player, 999)
      if (pu) return [{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: pu.cell }]
    }
    // 用户口径 2026-12-22（hard-s34 0:33）：无 DEFEND 目标时 freeze 必须要捡（不受拾取半径限制）。
    if (player && pickupRadius > 0) {
      const freeze = mandatoryFreezePickup(world, player, null, false)
      if (freeze) {
        return [{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: freeze.cell, priority: 1 }]
      }
    }
    // 开局 / 等刷新：没有活敌。人类不会站在出生点——立刻北上到基地带（见 `opening` 的读数）。
    if (
      (opts.opening ?? DEFAULT_GOAL_OPTIONS.opening) &&
      player &&
      world.frame <= (opts.openingWindow ?? DEFAULT_GOAL_OPTIONS.openingWindow)
    ) {
      const cell = pickOpeningCell(world, player)
      if (cell >= 0) return [{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell }]
    }
    return []
  }
  const c = centerCell(best)
  const goals: GoalTokenLike[] = []
  // DEFEND 是**状态标记**（无目标格）：只表示基地受威胁，执行交给同集的 HUNT。
  const defend: GoalTokenLike | null = defending
    ? { type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 }
    : null
  let pickup: GoalTokenLike | null = null
  // 用户口径 2026-12-19（g13 0:07）：DEFEND 期 ≤4 格内的 freeze/bomb/fence/EMP 安全可达时先拾取；
  // **唯一例外** = 基地残血一发即死 + 敌车直击基地 + 玩家挡在敌车与基地之间对枪/挡枪。
  // 例外成立时本拍不产生 PICKUP，让目标层继续守基地/对枪。
  const criticalBaseDuel = player !== null && isCriticalBaseDuel(world, player)
  // `pickupRadius: 0` = 战斗期拾取全关：所有分支（近半径 / 高价值 / 顺路）都不进候选。
  // 旧实现只把 `near` / `far` 置 0，`highRadius` 在基地不安静时仍回退到 `pickupFirstRadius`，
  // 于是 `pickupValueBonus > 0` 时「关闭拾取」的 A/B 仍会返回 PICKUP。
  // 用户口径 2026-12-20（g101 0:02）：基地受威胁（DEFEND / 南下转直击等）时，
  // 地图上有高优先级道具时，只要赶路捡道具时间 < 敌人可能击毁基地时间，都应优先捡该道具
  // （不受 rushDash / 半径 / 火线路径安全拦下）。基地安静时仍按既有拾取口径。
  const baseUnderPressure =
    defending || southDirectThreat || quickReturn || rushDash || baseThreatTank(world) !== null
  const racePickup =
    player && pickupRadius > 0 && !criticalBaseDuel && baseUnderPressure
      ? highPriorityPickupBeforeBaseBreak(world, player)
      : null
  // 用户口径 2026-12-22（hard-s34 0:33）：无 DEFEND 目标时 freeze 必捡；有 DEFEND 目标时
  // 拾取耗时 < DEFEND 目标拆基地耗时也必捡（严格竞速，不受 rushDash / 半径 / 火线门限制）。
  const freezeDefendTanks = defending ? (defendList.length > 0 ? defendList : allDefendList) : null
  const freezeOverride =
    player && pickupRadius > 0
      ? mandatoryFreezePickup(world, player, freezeDefendTanks, defending)
      : null
  let racePick = false
  if (
    player &&
    pickupRadius > 0 &&
    (!criticalBaseDuel || freezeOverride) &&
    (!rushDash || racePickup || freezeOverride)
  ) {
    // 基地安静（「高价值道具优先 / 放宽半径」的前提）：
    // 没有车进到 `pickupQuietBase` 以内，且 `baseThreatTank === null`。
    let baseSafe = baseThreatTank(world) === null
    if (baseSafe) {
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) <= pickupQuietBase) {
          baseSafe = false
          break
        }
      }
    }
    // 基地受威胁时高价值半径收回 `pickupFirstRadius`（6 格）：4–6 格内的高价值道具
    // 仍可先于 DEFEND（PICKUP priority=1），更远的不值得离开守位。
    const highRadiusNow = baseSafe ? pickupWide : pickupFirstRadius
    // 用户口径 2026-12-21（g24-t2500 0:15/0:34）：低价值也是有用道具，基地无威胁时
    // 不算太远就捡（不再要求去 HUNT 目标顺路）；全敌北半区 + 中路未打穿时，下半区
    // 道具都应捡掉且 PICKUP priority=1（压过 SHOOT/HUNT）。
    // 正在 SHOOT 段时保持旧口径（g17：当前拍必中不被打断；非必中由 SHOOT 分支的
    // safeShootPickup 处理），避免低价值拾取抢走 SHOOT。
    const prevShoot = opts.prev?.some((g) => g.type === GOAL_SHOOT) === true
    const lowFree =
      baseSafe && !defending && !southDirectThreat && !quickReturn && !rushDash && !prevShoot
    // 只在玩家自己也已在下半区时启用：玩家在北部前线时不为下半区道具南下拉扯。
    const southWindow =
      baseSafe &&
      !southDirectThreat &&
      !quickReturn &&
      !rushDash &&
      // 基地基本完好（≥70%）：基地残血时优先守家，不为下半区道具离开/中断防守。
      world.baseHp > 0 &&
      world.baseHp * 100 >= world.baseMaxHp * 70 &&
      southHalfPickupWindow(world) &&
      player !== null &&
      centerCell(player).row >= LOWER_HALF_ROW
    // 用户口径 2026-12-22（hard-s19 0:23）：敌人全在北半区、基地无威胁时，
    // 下半区高价值道具（freeze/bomb/fence/emp）放宽到宽半径 pickupWide（16 格，
    // 覆盖回放 13 格外的 fence）；其余道具仍保持 6 格门。全类型无上限横穿半图
    // 实测满池 −15（2093：22 格外 fence 拖走 30+ 秒），16 格门同样覆盖回放。
    const southPick =
      player && southWindow
        ? (nearestLowerHalfPickup(world, player, pickupWide, HIGH_VALUE_PICKUPS_ALERT) ??
          nearestLowerHalfPickup(world, player, Math.min(pickupRadius, 6)))
        : null
    // 先看半径内的；没有则看「去目标路上顺手」的（宽半径 + 绕路上限）。
    // 价值优先（`pickupValueBonus`）：炸弹/EMP/冻结折算掉 `valueBonus` 格距离，
    // 「近处一颗星 vs 6 格外一个炸弹」会去拿炸弹（人类同窗炸弹拾取 37 vs 规则 20）。
    // 剂量饱和（2026-12-14）：折扣 4/8/12/16 与高价值半径 16/24 扫下来，炸弹拾取恒为 24 ——
    // 剩余缺口是**掉落供应**（掉落 = 击杀产物：人类同窗 24 个炸弹掉落 vs 规则 15），不是选择。
    const ruleEnv = resolveRuleEnv()
    let target: PickupTarget | null = freezeOverride
    let safeValue = false
    const defendPick =
      (defending && world.baseHp < world.baseMaxHp) || southDirectThreat || quickReturn
    // DEFEND 期（即使基地满血、旧分支不接管）：≤4 格内的安全高防守价值道具先拾取。
    // 旧分支（基地受损/南下直击）保持 ≤12 格口径；满血仅对 ≤4 格新口径给出 priority=1，
    // 找不到时继续走旧拾取分支，避免改变满血守家的既有行为。
    const nearDefendPick =
      defending && !defendPick && !freezeOverride ? safeDefendPickup(world, player, 4, 4) : null
    if (freezeOverride) {
      // 强制 freeze 目标已选定；跳过常规半径/守家/价值分支。
    } else if (nearDefendPick) {
      target = nearDefendPick
    } else if (defendPick) {
      // 用户口径 2026-12-17（g36 0:04）：DEFEND（及有南下转直击敌车的紧迫防守）期只捡
      // 安全可达且 ≤12 格的高防守价值道具（freeze / bomb / fence / emp）；星/盾/坦克等
      // 中价值与非高价值一律不捡，避免离开守位去捡 star、放走压家/南下敌车。
      target = safeDefendPickup(world, player, 12, 12)
    } else {
      // 拾取锁存（2026-12-24，人类 PICKUP latch 口径）：上一目标集里的 PICKUP 仍在、
      // 道具仍存活且允许拾取 ⇒ 继续执行它；不再随 HUNT 目标移动在「顺路/不顺路」间
      // 逐拍重算而丢掉（x222 g94 在 shield 6 格外来回折返 483 拍直到过期）。
      let latchedPickup: PickupTarget | null = null
      const prevPickup = opts.prev?.find(
        (g) => g.type === GOAL_PICKUP && g.cell !== undefined && g.cell >= 0,
      )
      if (prevPickup && prevPickup.cell !== undefined) {
        const pcell = prevPickup.cell
        for (let i = 0; i < world.powerUps.length; i++) {
          const pu = world.powerUps[i]!
          if (!pu.alive) continue
          const col = Math.floor((pu.x + pu.w / 2) / CELL)
          const row = Math.floor((pu.y + pu.h / 2) / CELL)
          if (vertexForCell(world, col, row) !== pcell) continue
          if (!pickupAllowedForTank(player, pu.type)) continue
          const pcc = centerCell(player)
          const ld = Math.abs(col - pcc.col) + Math.abs(row - pcc.row)
          // 基地变危险时只保留 8 格内或高防守价值目标；守家期不锁存远处中/低价值。
          if (!baseSafe && ld > pickupRadius) continue
          if (defending && ld > pickupRadius && !DEFEND_VALUE_PICKUPS.has(pu.type)) continue
          latchedPickup = { cell: pcell, type: pu.type, d: ld }
          break
        }
      }
      target = latchedPickup
        ? latchedPickup
        : pickupValueBonus > 0
          ? bestPickup(world, player, {
              near: pickupRadius,
              far: pickupWide,
              dest: { col: c.col, row: c.row },
              maxDetour: pickupDetour,
              valueBonus: pickupValueBonus,
              highRadius: highRadiusNow,
              // 基地受威胁 ⇒ fence 也算高价值（用户口径 2026-12-14）。
              highTypes: baseSafe ? HIGH_VALUE_PICKUPS_TANK : HIGH_VALUE_PICKUPS_ALERT_TANK,
              // 低价值（boat/repair/mine）：基地无威胁时 5 格内捡（不要求顺路）；受威胁不捡。
              lowTypes: baseSafe ? LOW_VALUE_PICKUPS : NO_PICKUPS,
              lowRadius: lowFree ? 8 : 4,
              lowNoDetour: lowFree,
              // 中价值（frenzy/star/tank 等）：非 DEFEND 时 10 格内、绕路 ≤3 才捡（用户口径 2026-12-14）。
              mediumTypes: baseSafe && !defending ? MEDIUM_VALUE_PICKUPS : NO_PICKUPS,
              // DEFEND 期连「近半径顺捡」也关掉（见 goal-pickup 的门控说明，g178）。
              defending,
              mediumRadius: 12,
              mediumDetour: 3,
              // 可走距离上限（A/B：12 格只拦非高价值 → PICKUP 23%→22.2%，但胜 194→193，收益不抵；保持关）。
              maxWalk: 0,
              tierGate: ruleEnv.pickupTierGate,
              critBase: ruleEnv.pickupCritBase,
            })
          : (nearestPickup(world, player, pickupRadius) ??
            (pickupWide > pickupRadius
              ? nearestPickupOnWay(
                  world,
                  player,
                  pickupWide,
                  { col: c.col, row: c.row },
                  pickupDetour,
                )
              : null))
      // 用户口径 2026-12-17（g13 0:04，player 有 shield、基地无威胁、star 在左边却不捡）：
      // 无 DEFEND 时，距离不远（≤10 格，沿用中价值半径）且安全可达的高/中价值道具应捡尽捡，
      // 不被「去 HUNT 目标顺路」的绕路门挡住，也不被 SHOOT 站定忽略（priority=1 让 SHOOT 退出）。
      if (!defending) {
        const safe = safeValuePickup(world, player, 10, 12)
        if (safe) {
          const targetIsValue =
            target !== null &&
            (HIGH_VALUE_PICKUPS.has(target.type) || MEDIUM_VALUE_PICKUPS.has(target.type))
          if (!target || !targetIsValue) {
            target = safe
            safeValue = true
          }
        }
      }
    }
    // 下半区全拾取窗口：常规口径（含守家分支）没选到道具时，用下半区最近道具兜底，
    // 并置 priority=1 压过 SHOOT/HUNT/保守 DEFEND；已有拾取目标时不改它的优先级，
    // 避免把原本与 HUNT 并存的顺路道具升级成打断 SHOOT 的高优先目标。
    let southPriority = false
    if (southPick && !target) {
      target = southPick
      southPriority = true
    }
    // g101 0:02：高优先级道具的赶路时间 < 敌方拆家时间 ⇒ 直接胜出（priority=1）。
    if (racePickup && !freezeOverride) {
      target = racePickup
      racePick = true
    }
    // 用户口径 2026-12-22：DEFEND 期 8 格内高价值道具优先级高于 defend，
    // **除非** defend 目标拆毁基地的耗时 < 玩家拣到该道具耗时。
    // 竞速对象 = 真正的 defend 目标（defendList；否则 rush/quick 目标；再否则主目标）；
    // 拆家耗时含冰冻期（敌人被冻住不能推进）；拾取耗时按允许拆砖的路径估算。
    let defendValueNoRace = false
    let defendValueRaceWin = false
    if (
      target !== null &&
      !freezeOverride &&
      target.d <= 8 &&
      (defending || southDirectThreat || quickReturn) &&
      !racePickup &&
      DEFEND_VALUE_PICKUPS.has(target.type) &&
      // 只在基地已实际受损时覆盖既有优先级（满血 DEFEND 多属预防性标记，旧口径
      // baseSafe/pickupWide 已能处理；实测满血时强推/强降 G2 净 −6，#81/#44 均满血）。
      world.baseHp < world.baseMaxHp &&
      player
    ) {
      let tcol = target.cell % 25
      let trow = (target.cell / 25) | 0
      // target.cell 是 25×25 顶点：反查属于哪个道具的 2×2 顶点集（(tcol,trow) 是该道具
      // 4 个顶点之一 ⇔ 道具中心格在 (tcol|tcol+1, trow|trow+1)）。
      for (let i = 0; i < world.powerUps.length; i++) {
        const pu = world.powerUps[i]!
        if (!pu.alive) continue
        const col = Math.floor((pu.x + pu.w / 2) / CELL)
        const row = Math.floor((pu.y + pu.h / 2) / CELL)
        if ((col === tcol || col === tcol + 1) && (row === trow || row === trow + 1)) {
          tcol = col
          trow = row
          break
        }
      }
      let raceTanks: readonly Tank[] = []
      if (defending) {
        if (defendList.length > 0) raceTanks = defendList
        else if (allDefendList.length > 0) raceTanks = allDefendList
      }
      if (raceTanks.length === 0) {
        const one = rushThreat ?? quickTarget ?? best
        if (one) raceTanks = [one]
      }
      const kill = enemyBaseKillTicks(world, raceTanks, true)
      const pickTicks = pickupReachTicks(world, player, tcol, trow)
      // 迟滞门（2026-12-22）：两个估算都只是数量级近似，差值 ≤16 拍（~0.27s）时判为
      // 势均力敌，保持既有优先级口径；否则在边界上逐拍 p1 ↔ p-1 抖动（#509 f1875：
      // kill=111 vs pick=112 一拍翻一次，玩家在守位与炸弹之间来回折返）。
      // 迟滞门（2026-12-22）：两个估算都只是数量级近似，差值很小（≤ max(4, 5%) 拍）时
      // 判为势均力敌，保持既有优先级口径；否则在边界上逐拍 p1 ↔ p-1 抖动（#509 f1875：
      // kill=111 vs pick=112 一拍翻一次，玩家在守位与炸弹之间来回折返）。
      const margin = Math.max(4, Math.ceil(pickTicks * 0.05))
      if (kill + margin < pickTicks) defendValueNoRace = true
      else if (kill > pickTicks + margin) defendValueRaceWin = true
    }
    if (target) {
      pickup = { type: GOAL_PICKUP, targetKind: 1, cell: target.cell, slot: 0 }
      if (freezeOverride) {
        pickup.priority = 1
      } else if (defendValueNoRace) {
        pickup.priority = -1
      } else {
        // 用户口径（2026-12-13，HUNT 切换规则 4 / 5）：
        //   · freeze / bomb / fence = 极高价值：近处（≤`pickupFirstRadius`）照旧先拿；**基地撑得住**
        //     时放宽到 `pickupWide`；
        //   · 其它道具：不置 1 ⇒ 与 HUNT 并存（执行器先顺路拿，再回 HUNT）。
        if (PICKUP_FIRST_TYPES.has(target.type)) {
          if (target.d <= pickupFirstRadius || (baseSafe && target.d <= pickupWide))
            pickup.priority = 1
        }
        if (
          safeValue ||
          defendPick ||
          nearDefendPick ||
          racePick ||
          southPriority ||
          defendValueRaceWin
        )
          pickup.priority = 1
      }
    }
  }
  // 残血不贴脸：先退到「能打到威胁的基地侧格」，下一份目标集会自然回到 HUNT。
  // 护盾期子弹打不穿盾 ⇒ 不需要残血后撤。
  if (
    lowHpRetreat > 0 &&
    player &&
    player.hp <= lowHpRetreat &&
    !isShielded(player) &&
    // 规则 4：对非 power 单个敌车有火力优势时留在前线对枪，不缩回基地。
    !soloDuelAdvantage(world, player, best)
  ) {
    const pc = centerCell(player)
    let near = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      const tc = centerCell(t)
      const d = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
      if (d < near) near = d
    }
    if (near <= 5) {
      const cell = defendCellLos(world, player, best) ?? defendCell(world, best)
      if (cell) {
        goals.unshift({
          type: GOAL_NAVIGATE,
          targetKind: 1,
          slot: 0,
          cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
        })
      }
    }
  }
  if (pickup && pickup.priority === 1) goals.push(pickup)
  if (defend) goals.push(defend)
  if (pickup && pickup.priority !== 1) goals.push(pickup)
  // leash 生效：用基地带守位 NAVIGATE 取代远目标 HUNT（保留同拍 PICKUP/DEFEND 槽）。
  if (leashHold >= 0) {
    goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 1, cell: leashHold })
    return goals
  }
  const hunt: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(best.aiState?.level, !!best.bonus, c.col, c.row),
    trackId: best.id,
  }
  if (defending) hunt.defend = true
  // **防守刚结束的 SHOOT vs HUNT**（用户口径 2026-12-13）：用显式 `lastDefendFrame` 开 180 拍（±3s）窗口，
  // 不靠 `prev`（只活一次重规划）。先找附近 ≤4 格「现在就有直线」的格，再比收益（站位 vs 原地追）。
  const lastDef = opts.lastDefendFrame ?? DEFAULT_GOAL_OPTIONS.lastDefendFrame
  let postDefBaseQuiet = true
  if (player) {
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) <= shootQuietBase) {
        postDefBaseQuiet = false
        break
      }
    }
  }
  if (
    lastDef >= 0 &&
    world.frame - lastDef <= 180 &&
    shoot &&
    shootStand &&
    player &&
    !defending &&
    !(shootPostDefMinHp > 0 && player.hp < shootPostDefMinHp) &&
    baseThreatTank(world) === null &&
    !southDirectThreat &&
    !quickReturn &&
    postDefBaseQuiet &&
    shootTickAt(world, player, best) >= 0
  ) {
    const spot = nearbyShootCell(world, player, best, 4)
    const upperNorthWanted =
      world.baseHp >= world.baseMaxHp &&
      enemiesMostlyUpperHalf(tanks) &&
      (shootPickNorthLaneW > 0 || shootPickSpawnCoverW > 0)
    if (
      spot &&
      !(
        upperNorthWanted &&
        northLaneKind(world, Math.max(0, spot.col), Math.max(0, spot.row)) === 'steel'
      )
    ) {
      const here0 = tankCell(player)
      const expectSpot = expectAtCell(world, player, tanks, spot.col, spot.row, shootHorizon)
      const expectHere = expectAtCell(world, player, tanks, here0.col, here0.row, shootHorizon)
      if (expectSpot >= expectHere) {
        goals.push({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: spot.col + 25 * spot.row })
        return goals
      }
    }
  }
  // SHOOT = 狙击位置（用户口径 2026-12-13）：状态只写在目标 token 的 `untilFrame` 上，由调用方回传。
  //   · SHOOT 的 `cell` = 正在据守的位；换位判据不是「发呆多少拍」，而是 `expectAtCell`
  //     （未来 `shootHorizon` 拍会有多少敌车进这条行/列）。
  let spotCell = -1
  let spotExact = false
  let spotMuzzled = false
  let cooldownUntil = 0
  if (shootStand && shoot && player) {
    const tc0 = tankCell(player)
    // `prev` 里的 SHOOT 可以是**实体目标**（接管时原样注入人类目标集、或旧 enemy 口径）：
    // 只要它还在，就说明「此刻正在据守」，位 = 玩家脚下这一格（SHOOT 是位置，不是敌人）。
    const prevShoot = opts.prev?.find((g) => g.type === GOAL_SHOOT)
    if (prevHopGoal && (prevHopGoal.cell ?? -1) >= 0 && !prevShoot) {
      spotCell = prevHopGoal.cell!
      spotExact = prevHopGoal.exactCell === true
    } else if (prevShoot) {
      spotCell =
        (prevShoot.targetKind ?? 1) === 1 && (prevShoot.cell ?? -1) >= 0
          ? prevShoot.cell!
          : tc0.col + 25 * tc0.row
      spotExact = prevShoot.exactCell === true
    }
    // 对枪优势检查**每拍都做**（进入时也要查：进入时不查 = 对着敌车炮口站定，实测阵亡翻倍）。
    // 用户口径（2026-12-13）：「被敌人火线覆盖、**无对枪优势**」才撤。人类 SHOOT 拍 88.3% 不在
    // 任何敌车炮口射线上（只有 11.7% 在）——放行「1 个炮口互射」实测整局面板掉胜率（60 局：
    // 36 → 29），站定挨打的代价 > 多打一枪，所以仍按「有任何炮口压着就撤」。
    if (shootDuel) {
      spotMuzzled = isShielded(player) ? false : uncoveredMuzzles(world, player, tanks, false) > 0
    } else {
      spotMuzzled = false
      // 护盾期子弹打不穿盾 ⇒ 不需要因炮口覆盖撤出 SHOOT（用户口径 2026-12-17：不需要 dodge）。
      if (!isShielded(player)) {
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (enemyLaneCoversBox(world, t, player.x, player.y, player.w, player.h)) {
            spotMuzzled = true
            break
          }
        }
      }
    }
    // 变化 ①/② 或「离开了位」⇒ 这一段结束：记冷却（冷却只写在 HUNT 的 `untilFrame` 上）。
    if (
      prevShoot &&
      (spotMuzzled || !atStanceCell(spotCell, tc0.col, tc0.row, spotExact, player.x))
    ) {
      cooldownUntil = world.frame + shootCooldown
    }
    // 转场会被 `prevNav` 覆盖；冷却由 HUNT token 跨决策携带。
    for (let i = 0; opts.prev && i < opts.prev.length; i++) {
      const g = opts.prev[i]!
      if (g.type === GOAL_HUNT && (g.untilFrame ?? 0) > cooldownUntil) {
        cooldownUntil = g.untilFrame ?? 0
      }
    }
    if (cooldownUntil > world.frame) hunt.untilFrame = cooldownUntil
  }
  // 多目标 HUNT（用户 2026-12-12：「多辆敌车同时压家」的目标排序）：主目标死后执行器直接弹到
  // 下一辆，不用等 12 拍的下一份目标集。候选按威胁分（离基地近 / 裸奔 / 能直射 / 贴身）排，
  // 只在 `multiHuntBand` 门内（0 = 不限）追加。
  const extraHunts: GoalTokenLike[] = []
  if (defending) {
    // 所有威胁都排队（执行器 4 槽上限）：主目标 + 最多 3 个副目标，顺序 = 威胁分。
    const cap = Math.min(3, defendList.length - 1)
    for (let i = 0; i < cap; i++) {
      const t = defendList[i + 1]!
      const tc = centerCell(t)
      const tok: GoalTokenLike = {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 2 + i,
        cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
        matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
        trackId: t.id,
        defend: true,
      }
      extraHunts.push(tok)
    }
    // g100 0:27：横穿车不占 DEFEND 副槽，但仍作为低优先级普通 HUNT 副目标排队。
    if (passerList.length > 0) {
      passerList.sort(
        (a, b) =>
          threatScore(world, a, player, closeBonus) - threatScore(world, b, player, closeBonus),
      )
      for (let i = 0; i < passerList.length && extraHunts.length < 3; i++) {
        const t = passerList[i]!
        if (t === best) continue
        const tc = centerCell(t)
        extraHunts.push({
          type: GOAL_HUNT,
          targetKind: 2,
          slot: 2 + extraHunts.length,
          cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
          matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
          trackId: t.id,
        })
      }
    }
  } else if (multiHunt > 0) {
    let inBand = 0
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (multiHuntBand > 0 && dBaseOf(t) <= multiHuntBand) inBand += 1
    }
    if (multiHuntBand <= 0 || inBand >= 2) {
      // 手工取前 multiHunt 个最小分（不 sort 整个数组）。
      const picked: Tank[] = []
      for (let n = 0; n < multiHunt; n++) {
        let pick: Tank | null = null
        let pickScore = Infinity
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (t === best) continue
          if (dBaseOf(t) > huntRadius) continue
          // 带门同时是**过滤**门：只把真正压向基地的车放进追加槽。
          if (multiHuntBand > 0 && dBaseOf(t) > multiHuntBand) continue
          let dup = false
          for (let k = 0; k < picked.length; k++) if (picked[k] === t) dup = true
          if (dup) continue
          const s = threatScore(world, t, player, closeBonus)
          if (s < pickScore) {
            pickScore = s
            pick = t
          }
        }
        if (!pick) break
        picked.push(pick)
      }
      for (let i = 0; i < picked.length; i++) {
        const t = picked[i]!
        const tc = centerCell(t)
        extraHunts.push({
          type: GOAL_HUNT,
          targetKind: 2,
          slot: 2 + i,
          cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
          matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
          trackId: t.id,
        })
      }
    }
  }
  // SHOOT 站定（用户口径 2026-12-12）：**无距离限制**，目标随时切换——
  // 「开火冷却就绪后第一个进入火线的敌人」；多个敌人在不同方向**近乎同时**进入火线时，
  // 按价值选：最可能威胁基地 > 能掉落道具 > 残血 > 其它。
  // 只在非 defend 场景站定（站定会放弃追击；基地有车能拆家必须继续 HUNT）。
  let shootBaseOk = true
  if (player && (opts.shootPlayerMaxBase ?? DEFAULT_GOAL_OPTIONS.shootPlayerMaxBase) > 0) {
    const pc0 = centerCell(player)
    shootBaseOk =
      Math.abs(pc0.col - 12) + Math.abs(pc0.row - 24) <=
      (opts.shootPlayerMaxBase ?? DEFAULT_GOAL_OPTIONS.shootPlayerMaxBase)
  }
  if (
    shoot &&
    player &&
    !defend &&
    shootBaseOk &&
    world.frame >= shootAfterTick &&
    world.enemiesRemaining > shootEndgameOff &&
    ((opts.shootEntryMaxRemaining ?? DEFAULT_GOAL_OPTIONS.shootEntryMaxRemaining) <= 0 ||
      world.enemiesRemaining <=
        (opts.shootEntryMaxRemaining ?? DEFAULT_GOAL_OPTIONS.shootEntryMaxRemaining)) &&
    ((opts.shootEntryMinKills ?? DEFAULT_GOAL_OPTIONS.shootEntryMinKills) <= 0 ||
      world.enemiesTotal - world.enemiesRemaining >=
        (opts.shootEntryMinKills ?? DEFAULT_GOAL_OPTIONS.shootEntryMinKills)) &&
    baseThreatTank(world) === null &&
    !southDirectThreat &&
    !quickReturn
  ) {
    if (shootStand) {
      // SHOOT = 狙击位置（用户口径 2026-12-13，见 `docs/rule-ai.md §SHOOT 定位`）。
      // 目标 = 一个**格**（基地带内、长射界、对枪安全、真能打中一枪），站住不动由执行器 SHOOT
      // 分支扫四向开火；**没有特定打击目标**，谁进火线打谁，**命中/击杀都不结束它**。
      // 结束只有四种变化：① 基地威胁（外层 `!defend && baseThreatTank===null` 门）
      // ② 被炮口覆盖 ③ 高价值道具 ④ 长时间没有开火机会（承诺期不续约 ⇒ 换位）。
      // ③：高价值道具（freeze/bomb/fence）在安全前提下可达 ⇒ 这一段先让 PICKUP 走。
      let pickupSafe = false
      if (pickup && pickup.priority === 1 && pickup.cell !== undefined) {
        const pcol = pickup.cell % 25
        const prow = (pickup.cell / 25) | 0
        pickupSafe = true
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (enemyLaneCoversBox(world, t, pcol * CELL, prow * CELL, CELL * 2, CELL * 2)) {
            pickupSafe = false
            break
          }
        }
      }
      // **退出一段 SHOOT 的任何路径都进冷却**：此前 `cooldownUntil` 只在「被炮口压着 / 离开位」时写，
      // 预期低 / 时间门 stale / 基地安静等退出不写 ⇒ 下一拍 `prev` 里没有冷却，reentry 立刻重开同一段。
      // 整局实测：g61 退出后 30–60 拍又钉回同一格，退化成功率被这个抖动吃掉。
      const exitShoot = (): void => {
        if (opts.prev?.some((g) => g.type === GOAL_SHOOT) && shootCooldown > 0) {
          const until = world.frame + shootCooldown
          if ((hunt.untilFrame ?? 0) < until) hunt.untilFrame = until
        }
      }
      const nearBlock = shootNearGuard > 0 && nearestEnemyDist(world, player) <= shootNearGuard
      // 护盾期且当前火线无人 ⇒ 不新起/不续「站桩狙击」（g62 0:15：复活后顶着盾在
      // 原位 SHOOT 站了 3 秒，盾一消就立刻转 HUNT）。盾是有限的，没靶时应用于推进，
      // 不是用来发呆；有当前火线（hasLine）时照旧站定射击。
      const shieldCamp = player !== null && isShielded(player) && !anyInLine(world, player, tanks)
      if (nearBlock || spotMuzzled || pickupSafe || shieldCamp || freezeOverride !== null) {
        // 贴身敌车 / 被敌人火线覆盖（无对枪优势）/ 高价值道具 / 护盾空站 ⇒ 撤出狙击位
        exitShoot()
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      // SHOOT = 狙击位（用户口径 2026-12-13）：站住，由执行器 SHOOT 分支扫四向开火。
      //   · 继续据守的条件 = **这一格未来还有敌车会走进火线**（`expectAtCell`），不是「站了多少拍」；
      //     掉到 `shootHoldMin` 以下立刻转场（变化 ④）。
      //   · **基地安静**门：有任何敌车进到基地 `shootQuietBase` 格内 ⇒ 不站定（去 HUNT/DEFEND）。
      //     整局面板实测：没有这条门时 SHOOT 占 25%、基地被拆 99（无 shoot 46）——站定会放敌人过去。
      let baseQuiet = true
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > shootQuietBase) continue
        const db = dBaseOf(t)
        const ec = centerCell(t)
        // 只把「真的在/即将打基地（或已贴到家）」的车当威胁；单纯路过基地 12 格内的车
        // （g115：764 沿 row13 向左横穿，dBase=12）不该把 SHOOT 段掐掉（人类同拍仍站定射击）。
        if (
          db <= 6 ||
          laneAhead(world, t) === 'base' ||
          laneAhead(world, t) === 'ring' ||
          cellShootsBase(world, ec.col, ec.row) ||
          downLaneFiringThreat(world, t) ||
          approachingBaseColumn(world.tileMap, t) ||
          bottomRowLaneThreat(world.tileMap, t, world.frame)
        ) {
          baseQuiet = false
          break
        }
      }
      // 基地受压（敌车进入基地 `shootQuietBase` 格内）⇒ 立即退出 SHOOT 段并交回 DEFEND/HUNT；
      // 外层的 `!defend` / `baseThreatTank` 门同样在 DEFEND 段一出现就拦住 SHOOT，不设豁免。
      if (!baseQuiet) {
        exitShoot()
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      const tc = tankCell(player)
      const pcIdx = tc.col + 25 * tc.row
      const covered = spotCell >= 0 && atStanceCell(spotCell, tc.col, tc.row, spotExact, player.x)
      let staleExit = false
      // **两档判据**（用户口径「低于一定值就转场」；阈值由人类录像标定）：
      //   · 据守中（covered）= 这个位**接下来 4 秒**还有没有车会进火线（`shootHoldHorizon` / `shootHoldMin`）；
      //   · 新开一段 = 短窗口 `shootHorizon` 内真的够热闹（`shootExpectMin`）+ 现在就能打到一辆 + 在基地带内。
      // 只用一个窗口会让「短暂的 2 秒低谷」被误判成转场（接管首段 p50 36 vs 人类 300）。
      const prevShootTok = opts.prev?.find((g) => g.type === GOAL_SHOOT)
      // 当前火线上有可命中敌车：交火中不因 max/stale 计时误伤本段（用户口径 2026-12-15）。
      const hasLine = anyInLine(world, player, tanks)
      const holdCol = spotCell >= 0 ? spotCell % 25 : tc.col
      const holdRow = spotCell >= 0 ? (spotCell / 25) | 0 : tc.row
      const onLine = hasLine
      // 非防御主动出场①：基地前置预警（dBase≤N + 有进攻几何）⇒ 提前交回 HUNT，不等 defendThreats。
      if (shootExitPreBase > 0) {
        let preThreat = false
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (dBaseOf(t) > shootExitPreBase) continue
          const ec = centerCell(t)
          const lane = laneAhead(world, t)
          if (
            downLaneFiringThreat(world, t) ||
            lane === 'base' ||
            lane === 'ring' ||
            cellShootsBase(world, ec.col, ec.row) ||
            approachingBaseColumn(world.tileMap, t) ||
            bottomRowLaneThreat(world.tileMap, t, world.frame)
          ) {
            preThreat = true
            break
          }
        }
        if (preThreat) {
          exitShoot()
          goals.push(hunt)
          for (const g of extraHunts) goals.push(g)
          return goals
        }
      }
      // 非防御主动出场②：短窗预期枯竭且当前无火线 ⇒ 主动退 SHOOT 去 HUNT（不等 expect240 枯竭）。
      if (
        shootExitDrainHorizon > 0 &&
        !onLine &&
        expectAtCell(world, player, tanks, holdCol, holdRow, shootExitDrainHorizon) <
          shootExitDrainMin
      ) {
        exitShoot()
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      const capHit =
        !onLine &&
        shootMaxTicks > 0 &&
        prevShootTok !== undefined &&
        (prevShootTok.untilFrame ?? Infinity) <= world.frame
      const recentDefend =
        shootEntryDefendHold > 0 && lastDef >= 0 && world.frame - lastDef <= shootEntryDefendHold
      const endgameEntryBlocked =
        shootEntryEndgameOff > 0 && world.enemiesRemaining <= shootEntryEndgameOff
      const lowHpEntryBlocked =
        shootEntryMinHp > 0 && player !== null && player.hp < shootEntryMinHp
      if (covered) {
        const expectOk =
          expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon) >= shootHoldMin
        // 选位器发来 stanceHop 且已到位（prev 是 NAVIGATE 不是 SHOOT）也算「据守中」，
        // 否则「picker 选未来格 → 到位后 hasLine=false → keepWhy 失效 → 退 HUNT → 下拍再
        // NAVIGATE」会永远进不了 SHOOT（x202 last1000 g61/g121：HUNT:12/NAVIGATE:12 无限交替）。
        const fromStanceHop =
          prevShootTok !== undefined || (prevHopGoal !== undefined && prevHopGoal.cell === spotCell)
        const keepWhy = onLine || (fromStanceHop && expectOk)
        const keep =
          !capHit && (prevShootTok !== undefined || cooldownUntil <= world.frame) && keepWhy
        if (keep) {
          // 「长时间没有开火机会 ⇒ 换位」：只有预期不够才算结束是不够的，还要看这一段**有没有
          // 真的开出枪**（`shootStaleTicks`，缺省 0 = 关；见 `AutoGoalOptions`）。
          const stale = shootStaleTicks
          const lastShot =
            (opts.shootStaleByHit ?? DEFAULT_GOAL_OPTIONS.shootStaleByHit)
              ? (opts.lastHitFrame ?? DEFAULT_GOAL_OPTIONS.lastHitFrame)
              : (opts.lastShotFrame ?? DEFAULT_GOAL_OPTIONS.lastShotFrame)
          // 时间门缺省全局启用（999）；人类长 SHOOT 拍 gap>180 仅 0.9%（见选项注释）。
          const staleActive =
            world.enemiesRemaining <=
            (opts.shootStaleMaxEnemies ?? DEFAULT_GOAL_OPTIONS.shootStaleMaxEnemies)
          const fired =
            onLine || !staleActive || stale <= 0 || lastShot < 0 || world.frame - lastShot <= stale
          if (fired) {
            // SHOOT 期间当前拍开火不是必中 ⇒ 优先捡 ≤4 格安全可达道具（含低价值），
            // 保留原 SHOOT 位：PICKUP 完成后执行器回到原位/就近继续 SHOOT。
            const shootPickup = !hasLine ? safeShootPickup(world, player, 4, 4) : null
            if (shootPickup) {
              goals.push({
                type: GOAL_PICKUP,
                targetKind: 1,
                slot: 0,
                cell: shootPickup.cell,
                priority: 1,
              })
            }
            const shootTok: GoalTokenLike = {
              type: GOAL_SHOOT,
              targetKind: 1,
              slot: 0,
              cell: spotCell,
              untilFrame:
                prevShootTok?.untilFrame ??
                world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHorizon),
            }
            if (spotExact) shootTok.exactCell = true
            goals.push(shootTok)
            return goals
          }
          staleExit = true
        }
      } else if (
        !recentDefend &&
        !endgameEntryBlocked &&
        !lowHpEntryBlocked &&
        shootEntryPick &&
        (!shootPickNeedLine || anyInLine(world, player, tanks)) &&
        tc.row <= shootEntryMaxRow &&
        cooldownUntil <= world.frame
      ) {
        // 几何选位器：按出生点/敌分布重心/火线覆盖/安全性与步数挑最佳据守格。
        let baseBusyEntry = false
        const entryClearBase = Math.max(shootQuietBase, shootEntryClearBase)
        if (entryClearBase > 0) {
          for (let i = 0; i < tanks.length; i++) {
            const e = tanks[i]!
            if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
            if (dBaseOf(e) <= entryClearBase) {
              baseBusyEntry = true
              break
            }
          }
        }
        let upperBaseClear = true
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy') continue
          if (dBaseOf(t) <= 16) {
            upperBaseClear = false
            break
          }
        }
        const upperShootMode =
          world.baseHp >= world.baseMaxHp &&
          upperBaseClear &&
          enemiesMostlyUpperHalf(tanks) &&
          (shootPickNorthLaneW > 0 || shootPickSpawnCoverW > 0)
        let spot0 = baseBusyEntry
          ? -1
          : pickStanceCell(
              world,
              player,
              tanks,
              shootEntryWalk,
              shootStandMaxBase,
              shootHoldHorizon,
              shootPickMinScore,
              shootPickStepW,
              shootPickNorthW,
              shootPickBaseW,
              shootPickForwardW,
              shootPickNearW,
              false,
              shootPickNowW,
              shootPickLaneW,
              shootPickGateW,
              shootPickFutureW,
              shootPickMuzzleAllow,
            )
        let spotExactOut = false
        if (
          upperShootMode &&
          spot0 >= 0 &&
          northLaneKind(world, spot0 % 25, (spot0 / 25) | 0) === 'steel'
        ) {
          // 收紧触发（用户 2026-12-21）：普通选位器挑了北向被钢/基地挡死的格（打不到上半区）
          // 才启用北向修复选位；普通选位若已给出可用北向位则保持原轨迹，避免满池翻转。
          const pickWalk =
            shootPickUpperWalk > 0 ? Math.max(shootEntryWalk, shootPickUpperWalk) : shootEntryWalk
          const alt = pickStanceCell(
            world,
            player,
            tanks,
            pickWalk,
            shootStandMaxBase,
            shootHoldHorizon,
            shootPickMinScore,
            shootPickStepW,
            shootPickNorthW,
            shootPickBaseW,
            shootPickForwardW,
            shootPickNearW,
            false,
            shootPickNowW,
            shootPickLaneW,
            shootPickGateW,
            shootPickFutureW,
            shootPickMuzzleAllow,
            shootPickNorthLaneW,
            shootPickSpawnCoverW,
          )
          if (alt >= 0) {
            // 只接受「北向火线落在出生点顶部横向走廊内」的修复位（用户口径：该火线应覆盖至少一个
            // 敌人出生点，或出生后横移会进入火线）；不满足就保持原选位（不触发行为翻转）。
            const ac = alt % 25
            const ar = (alt / 25) | 0
            const reach = spawnTopReachCols(world)
            const coversSpawn =
              (ac > 0 && reach[ac - 1] === 1) ||
              reach[ac] === 1 ||
              (ac + 1 < reach.length && reach[ac + 1] === 1)
            if (coversSpawn && northLaneKind(world, ac, ar) !== 'steel') {
              spot0 = alt
              spotExactOut = true
            }
          }
        }
        const spot =
          spot0 >= 0 &&
          shootPickMinExpect > 0 &&
          expectAtCell(world, player, tanks, spot0 % 25, (spot0 / 25) | 0, shootHorizon) <
            shootPickMinExpect
            ? -1
            : spot0
        if (spot >= 0) {
          // 先走到位，由下一次 replan 的 covered 分支确认站定格后再开 SHOOT
          // （对齐人类先站位后切入的切换节奏，避免接管后 1 拍早切）。
          goals.push({
            type: GOAL_NAVIGATE,
            targetKind: 1,
            slot: 0,
            cell: spot,
            stanceHop: true,
            exactCell: spotExactOut,
          })
          return goals
        }
      } else if (
        !recentDefend &&
        !endgameEntryBlocked &&
        !lowHpEntryBlocked &&
        shootReentry &&
        cooldownUntil <= world.frame
      ) {
        const expectHere = expectAtCell(world, player, tanks, tc.col, tc.row, shootEntryHorizon)
        // 开新的一段 SHOOT 额外要求「现在就能打到一辆」+ 在基地带内：只在预期上站住（还没人进火线）
        // 实测会被游荡敌车绕过去拆家（185 局：基地被拆 99 vs 48）。
        if (
          expectHere >= shootExpectMin &&
          (shootEntryNoLine || anyInLine(world, player, tanks)) &&
          ((opts.shootEntryNorthClear ?? DEFAULT_GOAL_OPTIONS.shootEntryNorthClear) ||
            northLaneClear(world, tc.col, tc.row)) &&
          (shootEntryNearMax <= 0 || nearestEnemyDist(world, player) <= shootEntryNearMax) &&
          dBaseOf(player) <= shootStandMaxBase
        ) {
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 1,
            slot: 0,
            cell: pcIdx,
            untilFrame: world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHorizon),
          })
          return goals
        }
      }
      // ④' **段尾小挪**（人类那一档）：按「收益率」比较原地站 T 拍 vs 走 t1 拍再打 T−t1 拍。
      //     人类实测：段尾 99.5% 会换格、位移 p50 3 格 / p90 9 / p95 13、**走动期间射速 1.84/百拍
      //     ≈ 站定 1.88**（边走边打）。所以小挪发的是 **SHOOT(新位)** 而不是 NAVIGATE：
      //     `shootTravel` 让执行器走过去，`turnFire` 保证路上照样开火。
      //     还在路上（prev SHOOT 的位 ≠ 我脚下）⇒ 原样续发，不每 12 拍重挑。
      if (shootHop > 0 && spotCell >= 0) {
        if (prevHopGoal && !covered) {
          goals.push({
            type: GOAL_NAVIGATE,
            targetKind: 1,
            slot: 0,
            cell: spotCell,
            stanceHop: true,
          })
          return goals
        }
        const stayYield = expectAtCell(
          world,
          player,
          tanks,
          spotCell % 25,
          (spotCell / 25) | 0,
          shootHopTicks,
        )
        const hop = pickHopCellEV(
          world,
          player,
          tanks,
          spotCell,
          shootHop,
          shootStandMaxBase,
          shootHopTicks,
          stayYield,
          shootHopMargin,
          shootHopMinShootTicks,
        )
        if (hop >= 0 && hop !== spotCell) {
          goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: hop, stanceHop: true })
          return goals
        }
      }
      // 预期不够 ⇒ **转场交给 HUNT**：它朝「最逼近基地的那辆」走，天然就是往敌人聚集处去；
      // 到了新位置只要有人进火线（`anyInLine`）就自动开新的一段 SHOOT。
      // （不要在这里自己挑「远处狙击位」：整局面板实测站到自选位 = 击杀 p50 掉到 10、基地被拆翻倍。）
      if (staleExit || capHit) exitShoot()
      goals.push(hunt)
      for (const g of extraHunts) goals.push(g)
      return goals
    }
    if (shootMode === 'enemy') {
      // SHOOT 粘滞：上一份目标集里的 SHOOT 目标还能打、还对枪有优势 ⇒ 继续打它，
      // 不因「站定条件」每拍重算而反复进出集合（每次进出都会 `setGoals` 清路径：
      // 整局面板 shoot 臂注入 15k→23k，胜率 125→106）。
      const prevShoot = opts.prev?.find((g) => g.type === GOAL_SHOOT && g.trackId !== undefined)
      if (prevShoot) {
        const t = tanks.find(
          (x) => x.id === prevShoot.trackId && x.alive && (x.spawnTimer ?? 0) <= 0,
        )
        if (
          t &&
          t.allegiance === 'enemy' &&
          shootTickAt(world, player, t) >= 0 &&
          duelAdvantage(world, player, t, tanks) &&
          t.id === best.id
        ) {
          const sc = centerCell(t)
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 2,
            slot: 1,
            cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
            matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, sc.col, sc.row),
            trackId: t.id,
          })
          if (opts.shootWithHunt ?? DEFAULT_GOAL_OPTIONS.shootWithHunt) {
            goals.push({
              type: GOAL_HUNT,
              targetKind: 2,
              slot: 2,
              cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
              matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, sc.col, sc.row),
              trackId: t.id,
            })
          }
          return goals
        }
      }
      // A/B 臂（v11）：目标 = 火线上第一个进入的敌人。
      const pick0 = pickShootTarget(world, player, tanks)
      const maxD = opts.shootMaxDist ?? DEFAULT_GOAL_OPTIONS.shootMaxDist
      let pick = pick0
      if (pick && maxD > 0) {
        const pc0 = centerCell(player)
        const tc0 = centerCell(pick)
        if (Math.abs(tc0.col - pc0.col) + Math.abs(tc0.row - pc0.row) > maxD) pick = null
      }
      const maxHit = opts.shootMaxHitTicks ?? DEFAULT_GOAL_OPTIONS.shootMaxHitTicks
      if (pick && maxHit > 0) {
        const hit = shootTickAt(world, player, pick)
        if (hit < 0 || hit > maxHit) pick = null
      }
      if (pick) {
        const sc = centerCell(pick)
        goals.push({
          type: GOAL_SHOOT,
          targetKind: 2,
          slot: 1,
          cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
          matchKey: matchKeyOf(pick.aiState?.level, !!pick.bonus, sc.col, sc.row),
          trackId: pick.id,
        })
        // 副槽 HUNT（`shootWithHunt`）：SHOOT 击杀后弹槽，由它接着追下一辆（不必等下一次注入）。
        if (opts.shootWithHunt ?? DEFAULT_GOAL_OPTIONS.shootWithHunt) {
          goals.push({
            type: GOAL_HUNT,
            targetKind: 2,
            slot: 2,
            cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
            matchKey: matchKeyOf(pick.aiState?.level, !!pick.bonus, sc.col, sc.row),
            trackId: pick.id,
          })
        }
        return goals
      }
      // 火线上有车、但对枪无优势（power / 被反压 / 多炮口）⇒ 切 HUNT（用户口径）；
      // 缺省（`shootHold` 关）没目标也退回 HUNT —— 终局里「不追」就是放基地被打（实测 −31 清场）。
      if (!shootHold || anyInLine(world, player, tanks)) {
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      // 有高价值道具顺路可拿（PICKUP 已在 goals 队首）⇒ 先拿，不急着找狙击位。
      if (pickup) return goals
      const spot = pickSnipeSpot(world, player, tanks, world.frame <= shootOpening)
      const pc = centerCell(player)
      goals.push({
        type: GOAL_NAVIGATE,
        targetKind: 1,
        slot: 0,
        cell: spot ? spot.cell : pc.row * 25 + pc.col,
      })
      return goals
    }
    // 缺省（用户 2026-12-12 口径）：**SHOOT 的目标是狙击位，不是具体敌人**——远距离安全狙击，
    // 观察哪辆车会进/停在火线上，预判开火，打到就是赚到。开火由执行器的 SHOOT 分支负责
    // （它自己扫四个方向、按盲射得分挑方向），规则层只管「站哪里、什么时候不站」。
    //
    // 对枪优势（用户 2026-12-12 补充）：敌人进火线时，自己也可能同时在它的火线上。
    // 有优势才继续站定；没优势（power / 被反压 / 多炮口）则走开——优先换一个安全狙击位开新
    // 一段 SHOOT，找不到安全位才切 HUNT。`pickSnipeSpot` 的候选本就不在任何炮口射线上。
    const spot = pickSnipeSpot(world, player, tanks, world.frame <= shootOpening)
    if (spot && (!duelBlocked(world, player, tanks) || spot.cell !== pcCell(player))) {
      if (!anyInLine(world, player, tanks)) {
        const shootPickup = safeShootPickup(world, player, 4, 4)
        if (shootPickup) {
          goals.push({
            type: GOAL_PICKUP,
            targetKind: 1,
            slot: 0,
            cell: shootPickup.cell,
            priority: 1,
          })
        }
      }
      goals.push({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: spot.cell })
      return goals
    }
    // 没有（安全的）狙击位：缺省退回 HUNT（穷追）；`shootHold` 则原地观察等敌人进线。
    if (shootHold) {
      const pc = centerCell(player)
      goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: pc.row * 25 + pc.col })
      return goals
    }
    goals.push(hunt)
    for (const g of extraHunts) goals.push(g)
    return goals
  }
  goals.push(hunt)
  for (const g of extraHunts) goals.push(g)
  return goals
}

export { baseThreatTank, mergeBaseThreat, type BaseThreatOptions } from './goal-base-alert'

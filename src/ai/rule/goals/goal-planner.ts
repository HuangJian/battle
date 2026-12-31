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
import { CELL, RESPAWN_SHIELD_MS, TICK_MS } from '../../../constants'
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
  defendThreats,
  isHorizontalBaseColumnPasser,
} from './defend-threat'
import { baseThreatTank } from './goal-base-alert'
import { bottomRowInterceptCell, defendCell, defendCellLos, nearbyShootCell } from './goal-defend'
import {
  SOUTH_WAVE_MIN_ENEMIES,
  atSouthWaveGuardBand,
  southboundLowerHalfWaveCount,
} from './south-lane'
import {
  southDashActive,
  southQuickColumnEnemy,
  southReturnWorthy,
  southRowsToBottom,
  southStrikeThreat,
  southUrgentStrikeTarget,
  southUrgentThreat,
} from './south-strike'
import {
  bottomRowLaneThreat,
  bottomRowPrecursor,
  downLaneFiringThreat,
} from '../predict/south-strike'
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
  selectDefendHighValueRace,
  safeDefendPickup,
  safeShootPickup,
  safeValuePickup,
  type PickupTarget,
  bottomWaitRacePickup,
} from './goal-pickup'
import { isMediumOrLowValuePickup, pickupAllowedForTank } from './pickup-policy'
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
  pickShootTarget,
  pickSnipeSpot,
  pickSnipeStance,
  shootTickAt,
  uncoveredMuzzles,
} from './goal-shoot'
import { evalStanceLosAt, pickLosStance } from './shoot-stance'
import { threatScore } from './goal-threat-score'
import { centerCell, centerCol, centerRow, isShielded, tankCell } from '../core/grid'
import { laneAhead } from '../core/seal'
import {
  directBaseLaneThreat as findDirectBaseLaneThreat,
  midLaneBreachThreat as findMidLaneBreachThreat,
  midLaneImminentThreat,
} from './mid-lane'
import type { AutoGoalOptions } from '../contracts/options'
import type { GoalPlan, GoalPlanInput } from '../contracts/goal'
import { normalizeGoals } from './goal-normalize'
import { rankTargets, type TargetCandidate } from './target-priority'
import { DEFAULT_GOAL_OPTIONS, resolveGoalOptions, resolveRuleEnv } from '../contracts/options'
import { enemyLaneCoversBox } from '../predict/threat'
import { soloDuelAdvantage } from '../predict/stance-eval'
import { isPassable } from '../../../utils/grid-search'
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
 * 是否已站到位：与执行器 `drive.ts` 的 `posShootCovers` 严格同一判据（N11 锚点口径）。
 */
function atStanceCell(
  cell: number,
  col: number,
  row: number,
  exact: boolean,
  px: number,
  py: number,
): boolean {
  if (cell < 0) return false
  if (exact) {
    return Math.abs(px - (cell % 25) * CELL) <= 3 && Math.abs(py - ((cell / 25) | 0) * CELL) <= 3
  }
  return coversCell(cell, col, row)
}

/** `bestPickup` 选中的顶点格是否为 freeze/bomb/fence（用于 SHOOT 切出契约③：只让首抢高价值道具打断）。 */
function isFirstTypePickupAtCell(world: World, cell: number): boolean {
  return pickupTypeAtCellIn(world, cell, PICKUP_FIRST_TYPES)
}

/** 中高价值切出集（用户口径 2026-12-24/25）：star/tank/frenzy 等中价值值得切出 SHOOT 去捡；低价值（boat/repair/mine/decoy）不打断。 */
const CUT_SHOOT_PICKUPS: ReadonlySet<string> = new Set([
  ...HIGH_VALUE_PICKUPS,
  ...MEDIUM_VALUE_PICKUPS,
  ...PICKUP_FIRST_TYPES,
])

function pickupTypeAtCellIn(world: World, cell: number, types: ReadonlySet<string>): boolean {
  if (cell < 0) return false
  const pcol = cell % 25
  const prow = (cell / 25) | 0
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    if (vertexForCell(world, col, row) !== cell && !(col === pcol && row === prow)) continue
    return types.has(pu.type)
  }
  return false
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
  planCache?: PlanOptionsCache,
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
  // 把竞速承诺窗口元数据从对外 `goals` 剥离到 `GoalPlan.racePickup`，避免非 SHOOT token 携带 `untilFrame`
  // 被 `pickShootPrev` 当成 SHOOT 退出冷却期禁射（负翻转 id=1475 t1826 放弃 SHOOT 去追 HUNT 根因）。
  const rawInner = inferGoalsInner(world, opts, tank, planCache)
  let racePickupMeta: GoalTokenLike | undefined
  const cleanInner: GoalTokenLike[] = []
  for (let i = 0; i < rawInner.length; i++) {
    const g = rawInner[i]!
    if (g.type === GOAL_PICKUP && g.untilFrame !== undefined) {
      racePickupMeta = { ...g }
      const { untilFrame: _drop, ...rest } = g
      cleanInner.push(rest)
    } else {
      cleanInner.push(g)
    }
  }
  const normal = normalizeGoals(cleanInner)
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
    ...(racePickupMeta !== undefined ? { racePickup: racePickupMeta } : {}),
  }
}

/**
 * 兼容适配器：旧调用方拿目标数组，内部走 planGoals（planner='auto'）。
 */
export function inferGoals(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  // 等价于 planGoals(..., {planner:'auto'}).goals，但跳过 signature/reason 元数据计算
  // （eval 热路径每 12 拍调用一次，只消费 goals；signature 分支由 planGoals 仍保留）。
  const tank = world.player
  const normal = normalizeGoals(
    inferGoalsInner(world, opts, tank).map((g) =>
      g.type === GOAL_PICKUP && g.untilFrame !== undefined ? { ...g, untilFrame: undefined } : g,
    ),
  )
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
  const ro = resolveGoalOptions(opts)
  const closeRadius = ro.closeRadius
  const nearBaseDist = ro.nearBaseDist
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

interface DefendContext {
  shoot: boolean
  allDefendList: Tank[]
  passerList: Tank[]
  defendList: Tank[]
  midImminentIds: Set<number>
  defending: boolean
  southUrgent: (t: Tank) => boolean
  southDirectThreat: boolean
  rushThreat: Tank | null
  rushDash: boolean
  quickTarget: Tank | null
  quickReturn: boolean
  baseLeash: boolean
}

function buildDefendContext(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank | null,
  tanks: Tank[],
  shootIn: boolean,
): DefendContext {
  let shoot = shootIn
  const {
    shootStand,
    shootLosPick,
    pressureMax,
    pressureBand,
    baseLeashOn,
    closeBonus,
    approachRow,
  } = o
  // **基地压力门**：用户口径「SHOOT 的前提是基地无威胁」。判据是基地受压程度，不是剩余敌人数。
  // **只拦「开新段」**：已经在位上（prev 的 SHOOT 覆盖玩家）时不看这一门——SHOOT 的结束条件
  // 已有四条（`defendThreats` / `baseThreatTank` / 炮口 / 基地安静门），压力计分带内的远车
  // （x202 g19：两辆在 dBase 22–23、无人压家，压力 0.87）不该把人类站满 100 拍的段掐断。
  if (shoot && pressureMax > 0 && basePressure(world, world.allTanks, pressureBand) > pressureMax) {
    const prevShootGate = (opts.shootPrev ?? opts.prev)?.find((g) => g.type === GOAL_SHOOT)
    let holding = false
    if (shootStand && player && prevShootGate) {
      const pc0 = tankCell(player)
      const gateCell =
        (prevShootGate.targetKind ?? 1) === 1 && (prevShootGate.cell ?? -1) >= 0
          ? prevShootGate.cell!
          : pc0.col + 25 * pc0.row
      holding =
        coversCell(gateCell, pc0.col, pc0.row) ||
        (shootLosPick && (prevShootGate.targetKind ?? 1) === 1)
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
  // 用户口径 2026-12-29（hard-s08 base 回放问题 1）：中路无钢关 + 基地两列环墙上方
  // 每列最多 1 层非环墙砖（临凿穿）+ 有敌车正沿中路纵向移动 ⇒ 把该车提升为
  // defend 优先级的 HUNT 主目标，player 立即回中路据守——即使玩家远在西路边。
  // 既覆盖问题 1 的「每列还剩 1 层砖」临凿穿形态，也覆盖问题 3 的「已凿穿/已占直击位」
  // 形态——后两者不能排除，否则中路纵向车在最危险时反而拿不到 defend 优先级。
  // 这里只把 id 并入 defendIds（rankTargets 的 defend 优先级），**不**置全局 DEFEND 状态：
  // 避免压掉 SHOOT/拾取等既有节奏（满池实测全量 DEFEND 标记净 −3，见 docs）。
  const midImminentIds = new Set<number>()
  {
    const already = new Set<number>()
    for (let i = 0; i < allDefendList.length; i++) already.add(allDefendList[i]!.id)
    for (let i = 0; i < defendList.length; i++) already.add(defendList[i]!.id)
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (already.has(t.id)) continue
      if (midLaneImminentThreat(world, t)) midImminentIds.add(t.id)
    }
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
  const southUrgent = (t: Tank): boolean => southUrgentThreat(world, player, t)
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
  return {
    shoot,
    allDefendList,
    passerList,
    defendList,
    midImminentIds,
    defending,
    southUrgent,
    southDirectThreat,
    rushThreat,
    rushDash,
    quickTarget,
    quickReturn,
    baseLeash,
  }
}

function selectPrimaryTarget(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank | null,
  tanks: Tank[],
  dc: DefendContext,
): { best: Tank | null; leashHold: number } {
  const { nearBaseDist, huntRadius, closeRadius, closeBonus, stick, ro } = o
  const { defendList, midImminentIds, defending, southUrgent, baseLeash } = dc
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
  const woundedTargetW = Math.max(0, ro.woundedTargetW)
  const woundedOk = woundedTargetW > 0 && !defending && baseThreatTank(world) === null
  const defendIds = new Set<number>()
  for (let i = 0; i < defendList.length; i++) defendIds.add(defendList[i]!.id)
  // 临凿穿中路纵向敌车：并入 defend 优先级（不置全局 DEFEND 状态，见上方注释）。
  midImminentIds.forEach((id) => defendIds.add(id))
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
  const closeSlack = ro.closeBaseSlack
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
      prevHuntId: nearLeadStickyId,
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
  return { best, leashHold }
}

function planWithoutTarget(
  world: World,
  o: ResolvedPlanOptions,
  player: Tank | null,
): GoalTokenLike[] {
  const { pickupRadius, ro } = o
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
  if (ro.opening && player && world.frame <= ro.openingWindow) {
    const cell = pickOpeningCell(world, player)
    if (cell >= 0) return [{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell }]
  }
  return []
}

function latchedPickupTarget(
  world: World,
  opts: AutoGoalOptions,
  player: Tank,
  baseSafe: boolean,
  defending: boolean,
  pickupRadius: number,
): PickupTarget | null {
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
  return latchedPickup
}

interface PickupChoice {
  target: PickupTarget | null
  baseSafe: boolean
  defendPick: boolean
  nearDefendPick: boolean
  safeValue: boolean
  southPriority: boolean
}

interface PickupRaceContext {
  midLaneGuardActive: boolean
  southStrikeGuardActive: boolean
  defendValueUrgent: boolean
  racePickup: PickupTarget | null
  highRace: ReturnType<typeof selectDefendHighValueRace>
}

function choosePickupTarget(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank,
  best: Tank,
  dc: DefendContext,
  freezeOverride: PickupTarget | null,
): PickupChoice {
  const {
    pickupRadius,
    pickupWide,
    pickupFirstRadius,
    pickupQuietBase,
    pickupDetour,
    pickupValueBonus,
  } = o
  const { defending, southDirectThreat, quickReturn, rushDash } = dc
  const tanks = world.allTanks
  const c = centerCell(best)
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
    const latchedPickup = latchedPickupTarget(
      world,
      opts,
      player,
      baseSafe,
      defending,
      pickupRadius,
    )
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
  // DEFEND 期统一高价值竞速出口（`defendHighRace` 开启且 `defending` 时）：高价值道具只由「物理竞速赢 /
  // 承诺窗口锁存」给 priority=1；竞速未赢时不再让旧 defendPick / racePickup 另起半截高价值行程
  // （否则稍后旧 `d<=8` 锯齿 kill 翻 p-1/p0 照样掉头——用户口径「只有耗时 < 击毁耗时才去捡」）。
  // 非 `defending` 或开关关闭时保持纯叠加，完全不改基线出口。
  // 用户口径 2026-12-22：DEFEND 期 8 格内高价值道具优先级高于 defend，
  // **除非** defend 目标拆毁基地的耗时 < 玩家拣到该道具耗时。
  // 用户口径 2026-12-27（t4334 追问）：紧急局面（下半区 ≥2 敌车或 southStrikeThreat ≥1）
  // 与 DEFEND 阶段一样先做耗时竞速——只有能赶在敌车拆家前拿到才值得拿；竞速未赢不捡。
  // 竞速对象 = 真正的 defend 目标（defendList；否则 rush/quick 目标；再否则主目标）；
  // 拆家耗时含冰冻期与真实砖层数；拾取耗时按允许拆砖的路径估算。
  return {
    target,
    baseSafe,
    defendPick,
    nearDefendPick: nearDefendPick !== null,
    safeValue,
    southPriority,
  }
}

function buildPickupToken(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank,
  best: Tank,
  dc: DefendContext,
  freezeOverride: PickupTarget | null,
  ctx: PickupRaceContext,
  choice: PickupChoice,
): GoalTokenLike | null {
  const { pickupFirstRadius, pickupWide } = o
  const {
    defendList,
    allDefendList,
    defending,
    southDirectThreat,
    quickReturn,
    rushThreat,
    quickTarget,
  } = dc
  const { midLaneGuardActive, southStrikeGuardActive, defendValueUrgent, racePickup, highRace } =
    ctx
  const {
    target: targetIn,
    baseSafe,
    defendPick,
    nearDefendPick,
    safeValue,
    southPriority,
  } = choice
  let target = targetIn
  let pickup: GoalTokenLike | null = null
  let racePick = false
  let defendValueNoRace = false
  let defendValueRaceWin = false
  const urgentValueCandidate =
    defendValueUrgent && target !== null && DEFEND_VALUE_PICKUPS.has(target.type)
  if (
    target !== null &&
    !freezeOverride &&
    !highRace &&
    (urgentValueCandidate ||
      (target.d <= 8 &&
        (defending || southDirectThreat || quickReturn) &&
        !racePickup &&
        DEFEND_VALUE_PICKUPS.has(target.type) &&
        // 只在基地已实际受损时覆盖既有优先级（满血 DEFEND 多属预防性标记，旧口径
        // baseSafe/pickupWide 已能处理；实测满血时强推/强降 G2 净 −6，#81/#44 均满血）。
        world.baseHp < world.baseMaxHp)) &&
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
    // 迟滞门（2026-12-22）：两个估算都只是数量级近似，差值很小（≤ max(4, 5%) 拍）时
    // 判为势均力敌，保持既有优先级口径；否则在边界上逐拍 p1 ↔ p-1 抖动（#509 f1875：
    // kill=111 vs pick=112 一拍翻一次，玩家在守位与炸弹之间来回折返）。
    const margin = Math.max(4, Math.ceil(pickTicks * 0.05))
    if (kill + margin < pickTicks) defendValueNoRace = true
    else if (kill > pickTicks + margin) defendValueRaceWin = true
  }
  if (urgentValueCandidate && !highRace && !freezeOverride && !defendValueRaceWin) {
    // 紧急局面但拿不到：不抢高价值道具（留给守家）。
    target = null
  }
  if (opts.defendHighRace && defending) {
    if (highRace) {
      target = highRace.target
    } else if (target !== null && DEFEND_VALUE_PICKUPS.has(target.type)) {
      // 紧急局面已由上面的竞速门筛选；非紧急保持旧 DEFEND 口径清空。
      if (!defendValueUrgent) target = null
    } else if (racePickup !== null && DEFEND_VALUE_PICKUPS.has(racePickup.type)) {
      target = null
    }
    racePick = false
  } else if (highRace) {
    target = highRace.target
    racePick = false
  } else if (racePickup && !freezeOverride && !(defendValueUrgent && !defendValueRaceWin)) {
    target = racePickup
    racePick = true
  }
  const urgentDefendPickup =
    defendValueUrgent && target !== null && DEFEND_VALUE_PICKUPS.has(target.type)
  if (target && midLaneGuardActive && isMediumOrLowValuePickup(target.type)) {
    // 直击位敌车在场：repair 等中低价值道具不得把玩家从「敌车—基地之间」守位拉走
    // （hard-s08 问题3：t2060 repair@9,3 把玩家从中路 #162 面前拉向西边，基地随后被 #162 拆毁）。
    target = null
  }
  const southStrikeDemote =
    target !== null && southStrikeGuardActive && isMediumOrLowValuePickup(target.type)
  if (target) {
    pickup = { type: GOAL_PICKUP, targetKind: 1, cell: target.cell, slot: 0 }
    if (highRace) {
      pickup.priority = 1
      pickup.untilFrame = highRace.untilFrame
    } else if (freezeOverride) {
      pickup.priority = 1
    } else if (urgentDefendPickup) {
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
    // 直击位敌车在场时，未获 priority=1 提权的拾取（priority=0）会因 canonicalRank(PICKUP) <
    // canonicalRank(HUNT) 排到 defend HUNT 之前当主槽执行；显式压到 HUNT 之后（-1）。
    if (midLaneGuardActive && pickup.priority === undefined) pickup.priority = -1
    if (southStrikeDemote) pickup.priority = -1
  }
  return pickup
}

function planPickupGoal(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank | null,
  best: Tank,
  dc: DefendContext,
  freezeOverride: PickupTarget | null,
): GoalTokenLike | null {
  const { pickupRadius } = o
  const { defendList, allDefendList, defending, southDirectThreat, quickReturn, rushDash } = dc
  const tanks = world.allTanks
  // 用户口径 2026-12-19（g13 0:07）：DEFEND 期 ≤4 格内的 freeze/bomb/fence/EMP 安全可达时先拾取；
  // **唯一例外** = 基地残血一发即死 + 敌车直击基地 + 玩家挡在敌车与基地之间对枪/挡枪。
  // 例外成立时本拍不产生 PICKUP，让目标层继续守基地/对枪。
  const criticalBaseDuel = player !== null && isCriticalBaseDuel(world, player)
  // 中路直击位/凿穿后压中路的敌车在场时（`mid-lane.ts::directBaseLaneThreat` /
  // `midLaneBreachThreat`），玩家必须据守中路挡在敌车与基地之间对消/挡枪
  // （用户口径 2026-12-25 hard-s08）：中低价值拾取不得拉走守位；未提权（priority=0）
  // 的拾取也压到 HUNT 之后。按位置判定（不随敌车转头 down↔up 闪烁）；环墙完好但中路
  // 已凿穿（环墙顶砖可能仍在）同样算，普通砖墙未凿穿的预防性 DEFEND 不在此列。
  const midLaneGuardActive =
    findDirectBaseLaneThreat(world) !== null || findMidLaneBreachThreat(world) !== null
  // 用户口径 2026-12-25（hard-s28）：场上有 southStrikeThreat 时，中低价值拾取不得压过 HUNT；
  // 仅降为 priority=-1（HUNT 之后仍可顺路/清敌后执行），不改高价值拾取与无南下车局。
  // 用户口径 2026-12-27（hard-s34 t4334）：下半区 ≥2 辆敌车，或 southStrikeThreat ≥1 时，
  // 高价值防守道具（freeze/bomb/fence/emp）优先拾取，不被 DEFEND 竞速未赢清空。
  let southStrikeGuardActive = false
  let lowerHalfEnemyCount = 0
  if (player) {
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy') continue
      if (centerRow(t) >= LOWER_HALF_ROW) lowerHalfEnemyCount += 1
      if (!southStrikeGuardActive && southStrikeThreat(world, t)) southStrikeGuardActive = true
    }
  }
  const defendValueUrgent = southStrikeGuardActive || lowerHalfEnemyCount >= 2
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
  // DEFEND 期全高防守价值道具竞速 + 承诺窗口锁存（用户口径：耗时 < 击毁基地耗时则义无反顾去捡）。
  const highRace =
    opts.defendHighRace && player && pickupRadius > 0
      ? selectDefendHighValueRace(
          world,
          player,
          freezeDefendTanks ?? [],
          opts.prevRacePickup ?? null,
        )
      : null
  if (
    player &&
    pickupRadius > 0 &&
    (!criticalBaseDuel || freezeOverride) &&
    (!rushDash || racePickup || freezeOverride)
  ) {
    const choice = choosePickupTarget(world, opts, o, player, best, dc, freezeOverride)
    const ctx: PickupRaceContext = {
      midLaneGuardActive,
      southStrikeGuardActive,
      defendValueUrgent,
      racePickup,
      highRace,
    }
    let pickup = buildPickupToken(world, opts, o, player, best, dc, freezeOverride, ctx, choice)
    if (pickup === null) {
      const bottomRacePick = bottomWaitRacePickup(world, player, best)
      if (bottomRacePick) {
        pickup = {
          type: GOAL_PICKUP,
          targetKind: 1,
          cell: bottomRacePick.cell,
          slot: 0,
          priority: 1,
        }
      }
    }
    return pickup
  }
  return null
}

function lowHpRetreatGoal(
  world: World,
  o: ResolvedPlanOptions,
  player: Tank | null,
  best: Tank,
  tanks: Tank[],
): GoalTokenLike | null {
  const lowHpRetreat = o.lowHpRetreat
  if (
    lowHpRetreat <= 0 ||
    !player ||
    player.hp > lowHpRetreat ||
    isShielded(player) ||
    soloDuelAdvantage(world, player, best)
  )
    return null
  const pc = centerCell(player)
  let near = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const tc = centerCell(t)
    const d = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
    if (d < near) near = d
  }
  if (near > 5) return null
  const cell = defendCellLos(world, player, best) ?? defendCell(world, best)
  if (!cell) return null
  return {
    type: GOAL_NAVIGATE,
    targetKind: 1,
    slot: 0,
    cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
  }
}

function planPostDefendShoot(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank | null,
  tanks: Tank[],
  best: Tank,
  dc: DefendContext,
  shootIn: boolean,
  goals: GoalTokenLike[],
): { early: GoalTokenLike[] | null; hasSouthStrikeThreat: boolean; southWaveReturn: boolean } {
  const {
    shootStand,
    shootQuietBase,
    shootPostDefMinHp,
    shootPickNorthLaneW,
    shootPickSpawnCoverW,
    shootHorizon,
    shootHoldHorizon,
    alignV3,
    ro,
  } = o
  const { defending, southDirectThreat, quickReturn } = dc
  const shoot = shootIn
  // **防守刚结束的 SHOOT vs HUNT**（用户口径 2026-12-13）：用显式 `lastDefendFrame` 开 180 拍（±3s）窗口，
  // 不靠 `prev`（只活一次重规划）。先找附近 ≤4 格「现在就有直线」的格，再比收益（站位 vs 原地追）。
  const lastDef = ro.lastDefendFrame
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
  // 用户口径 2026-12-27（hard-s28 seed43895720 t589）：场上有 southStrikeThreat（南下/底行直击威胁）时
  // 立即中止 SHOOT 且不新入 SHOOT（无 defend 目标时由既有 rankTargets 排序把 south_lane 层顶到最高 HUNT）。
  // 只门 SHOOT 两处入口，不改 southDirectThreat（它另管拾取/冲刺门，且满血基地受 southReturnUrgent 限制）。
  let hasSouthStrikeThreat = false
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.alive && t.allegiance === 'enemy' && southStrikeThreat(world, t)) {
      hasSouthStrikeThreat = true
      break
    }
  }
  // 用户口径 2026-12-28（hard-s03 t2155）：≥2 辆敌车朝下且可顺畅进入下半区、玩家处于
  // 分界线上 0..2 行临近带 ⇒ 中止/不进 SHOOT，交给下半区据守（stance `lower-half-guard`）。
  const southWaveReturn =
    !hasSouthStrikeThreat &&
    player !== null &&
    world.baseHp > 0 &&
    atSouthWaveGuardBand(player) &&
    southboundLowerHalfWaveCount(world) >= SOUTH_WAVE_MIN_ENEMIES
  if (
    lastDef >= 0 &&
    world.frame - lastDef <= 180 &&
    !(opts.shootPrev ?? opts.prev)?.some((g) => g.type === GOAL_SHOOT) &&
    shoot &&
    shootStand &&
    player &&
    !defending &&
    !(shootPostDefMinHp > 0 && player.hp < shootPostDefMinHp) &&
    baseThreatTank(world) === null &&
    !southDirectThreat &&
    !hasSouthStrikeThreat &&
    !southWaveReturn &&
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
        const sIdx = spot.col + 25 * spot.row
        const psPrev = (opts.shootPrev ?? opts.prev)?.find((g) => g.type === GOAL_SHOOT)
        const psSince = psPrev?.cell === sIdx ? psPrev.stanceSince : undefined
        const sTok: GoalTokenLike = {
          type: GOAL_SHOOT,
          targetKind: 1,
          slot: 0,
          cell: sIdx,
          exactCell: true,
          untilFrame: world.frame + shootHoldHorizon,
          ...(psSince !== undefined
            ? { stanceSince: psSince }
            : coversCell(sIdx, here0.col, here0.row)
              ? { stanceSince: world.frame }
              : {}),
        }
        goals.push(
          alignV3 && !atStanceCell(sIdx, here0.col, here0.row, true, player.x, player.y)
            ? {
                type: GOAL_NAVIGATE,
                targetKind: 1,
                slot: 0,
                cell: sIdx,
                stanceHop: true,
                exactCell: true,
                alignV3: true,
              }
            : sTok,
        )
        return { early: goals, hasSouthStrikeThreat, southWaveReturn }
      }
    }
  }
  return { early: null, hasSouthStrikeThreat, southWaveReturn }
}

function buildExtraHunts(
  world: World,
  player: Tank | null,
  dc: DefendContext,
  best: Tank,
  o: ResolvedPlanOptions,
  tanks: Tank[],
): GoalTokenLike[] {
  const { closeBonus, multiHunt, multiHuntBand, huntRadius } = o
  const { defending, defendList, passerList } = dc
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
  return extraHunts
}

function planShootGoals(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank | null,
  tanks: Tank[],
  goals: GoalTokenLike[],
  hunt: GoalTokenLike,
  extraHunts: GoalTokenLike[],
  best: Tank,
  dc: DefendContext,
  shoot: boolean,
  defend: GoalTokenLike | null,
  pickup: GoalTokenLike | null,
  freezeOverride: PickupTarget | null,
  hasSouthStrikeThreat: boolean,
  southWaveReturn: boolean,
  prevHopGoal: GoalTokenLike | undefined,
): GoalTokenLike[] | null {
  const { ro, shootAfterTick, shootEndgameOff, shootStand, shootDuel } = o
  const { southDirectThreat, quickReturn } = dc
  // SHOOT = 狙击位置（用户口径 2026-12-13）：状态只写在目标 token 的 `untilFrame` 上，由调用方回传。
  //   · SHOOT 的 `cell` = 正在据守的位；换位判据不是「发呆多少拍」，而是 `expectAtCell`
  //     （未来 `shootHorizon` 拍会有多少敌车进这条行/列）。
  let spotCell = -1
  let prevShoot: GoalTokenLike | undefined
  let spotExact = false
  let spotMuzzled = false
  let cooldownUntil = 0
  let cooldownCell = -1
  let prevHomeCell = -1
  if (shootStand && shoot && player) {
    const shootPrev = opts.shootPrev ?? opts.prev
    const tc0 = tankCell(player)
    // `prev` 里的 SHOOT 可以是**实体目标**（接管时原样注入人类目标集、或旧 enemy 口径）：
    // 只要它还在，就说明「此刻正在据守」，位 = 玩家脚下这一格（SHOOT 是位置，不是敌人）。
    prevShoot = shootPrev?.find((g) => g.type === GOAL_SHOOT)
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
    // 冷却只绑定「刚被迫退出的那个格」（`coolCell`），不再因「偏离原位」（去捡道具/躲弹挪了格）罚全图禁 SHOOT。
    // 偏离原位时保留 `spotCell`，由后面的在途锁存分支把玩家送回 `spotCell` 继续 SHOOT。
    // 炮口退出冷却只在真正退出（`muzzleExitNow` → `exitShoot()`）时由 `exitShoot` 统一写入；
    // 此前在这里对 `spotMuzzled` 预写 `cooldownUntil` 会让 `shootMuzzleExitTicks` 宽限期内的在途锁被冷却立即打断。
    // 冷却由非 SHOOT token 的 `untilFrame` 跨决策携带；PICKUP 上的 `coolCell` 只是「原 SHOOT 位记忆」。
    for (let i = 0; shootPrev && i < shootPrev.length; i++) {
      const g = shootPrev[i]!
      if (g.type === GOAL_PICKUP && (g.coolCell ?? -1) >= 0) prevHomeCell = g.coolCell!
      if (g.type === GOAL_HUNT && (g.untilFrame ?? 0) > cooldownUntil) {
        cooldownUntil = g.untilFrame ?? 0
        cooldownCell = g.coolCell ?? -1
      }
    }
    if (cooldownUntil > world.frame) {
      hunt.untilFrame = cooldownUntil
      if (cooldownCell >= 0) hunt.coolCell = cooldownCell
    }
  }
  // SHOOT 站定（用户口径 2026-12-12）：**无距离限制**，目标随时切换——
  // 「开火冷却就绪后第一个进入火线的敌人」；多个敌人在不同方向**近乎同时**进入火线时，
  // 按价值选：最可能威胁基地 > 能掉落道具 > 残血 > 其它。
  // 只在非 defend 场景站定（站定会放弃追击；基地有车能拆家必须继续 HUNT）。
  let shootBaseOk = true
  if (player && ro.shootPlayerMaxBase > 0) {
    const pc0 = centerCell(player)
    shootBaseOk = Math.abs(pc0.col - 12) + Math.abs(pc0.row - 24) <= ro.shootPlayerMaxBase
  }
  if (
    shoot &&
    player &&
    !defend &&
    shootBaseOk &&
    world.frame >= shootAfterTick &&
    world.enemiesRemaining > shootEndgameOff &&
    (ro.shootEntryMaxRemaining <= 0 || world.enemiesRemaining <= ro.shootEntryMaxRemaining) &&
    (ro.shootEntryMinKills <= 0 ||
      world.enemiesTotal - world.enemiesRemaining >= ro.shootEntryMinKills) &&
    baseThreatTank(world) === null &&
    !southDirectThreat &&
    !hasSouthStrikeThreat &&
    !southWaveReturn &&
    !quickReturn
  ) {
    if (shootStand)
      return planShootStand(
        world,
        opts,
        o,
        player,
        tanks,
        goals,
        hunt,
        extraHunts,
        pickup,
        freezeOverride,
        prevHopGoal,
        spotCell,
        prevShoot,
        spotExact,
        spotMuzzled,
        cooldownUntil,
        cooldownCell,
        prevHomeCell,
      )
    return planShootModeGoals(world, opts, o, player, tanks, goals, hunt, extraHunts, best, pickup)
  }
  return null
}

function standPickupCut(
  world: World,
  o: ResolvedPlanOptions,
  player: Tank,
  tanks: Tank[],
  pickup: GoalTokenLike | null,
): { pickupFirstSafe: boolean } {
  const { shootPickCutMode, shootPickCutRadius } = o
  let pickupCutNear = false
  if (shootPickCutMode === 1 && pickup && pickup.cell !== undefined) {
    const pcCol = pickup.cell % 25
    const pcRow = (pickup.cell / 25) | 0
    const tc0 = tankCell(player)
    pickupCutNear =
      pickupTypeAtCellIn(world, pickup.cell, CUT_SHOOT_PICKUPS) &&
      Math.abs(pcCol - tc0.col) + Math.abs(pcRow - tc0.row) <= shootPickCutRadius
  }
  let pickupFirstSafe = false
  if (
    pickup &&
    pickup.cell !== undefined &&
    (shootPickCutMode === 1
      ? pickupCutNear
      : pickup.priority === 1 && isFirstTypePickupAtCell(world, pickup.cell))
  ) {
    const pcol = pickup.cell % 25
    const prow = (pickup.cell / 25) | 0
    pickupFirstSafe = true
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (enemyLaneCoversBox(world, t, pcol * CELL, prow * CELL, CELL * 2, CELL * 2)) {
        pickupFirstSafe = false
        break
      }
    }
  }
  return { pickupFirstSafe }
}

function standPickupCutGoals(
  goals: GoalTokenLike[],
  pickupFirstSafe: boolean,
  pickup: GoalTokenLike | null,
  freezeOverride: PickupTarget | null,
  shootPickCut: boolean,
  spotCell: number,
  pcIdx: number,
  spotExact: boolean,
  shootOrHopTok: (cellIdx: number, exact: boolean) => GoalTokenLike,
): boolean {
  if ((pickupFirstSafe && pickup) || freezeOverride !== null) {
    // 切出契约③修复（2026-12-24）：高价值安全道具（freeze/bomb/fence 或强制 freeze 门）切去 PICKUP，
    // 不推纯 HUNT 把道具放跑；原 SHOOT 位放 SHOOT 副槽（捡完弹槽/在途锁存直接回原位）并记在 PICKUP.coolCell；
    // 不写 SHOOT 退出冷却（正常切出不是死位，罚冷却会导致捡完回不来）。
    const homeCell = spotCell >= 0 ? spotCell : pcIdx
    const pkCell = freezeOverride !== null ? freezeOverride.cell : pickup!.cell!
    if (shootPickCut) {
      // 清掉上游其余 PICKUP，保证切出只有这一个干净 PICKUP 主槽 + 原 SHOOT 位副槽
      for (let i = goals.length - 1; i >= 0; i--) {
        if (goals[i]!.type === GOAL_PICKUP) goals.splice(i, 1)
      }
      goals.unshift({
        type: GOAL_PICKUP,
        targetKind: 1,
        slot: 0,
        cell: pkCell,
        priority: 1,
        coolCell: homeCell,
      })
    } else {
      let pkTok = goals.find((g) => g.type === GOAL_PICKUP && (g.priority ?? 0) === 1)
      if (!pkTok) {
        pkTok = { type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: pkCell, priority: 1 }
        goals.unshift(pkTok)
      }
      pkTok.priority = 1
      pkTok.coolCell = homeCell
    }
    if (
      !goals.some(
        (g) =>
          g.type === GOAL_SHOOT ||
          (g.type === GOAL_NAVIGATE && g.stanceHop === true && g.exactCell === true),
      )
    ) {
      goals.push(shootOrHopTok(homeCell, spotExact))
    }
    return true
  }
  return false
}

function standEarlyExit(
  world: World,
  o: ResolvedPlanOptions,
  player: Tank,
  tanks: Tank[],
  spotMuzzled: boolean,
  prevShootTok: GoalTokenLike | undefined,
  nearBlock: boolean,
  shieldCamp: boolean,
): boolean {
  const { shootMuzzleExitTicks } = o
  // 炮口连续确认（shootMuzzleExitTicks）：0 = 旧单拍即退；>0 时连续被炮口覆盖满阈值才退，未满保持据守回枪。
  const muzzleExitNow =
    spotMuzzled &&
    (shootMuzzleExitTicks <= 0 ||
      world.frame - (prevShootTok?.muzzleSince ?? world.frame) >= shootMuzzleExitTicks)
  // 用户口径 2026-12-29（hard-s03 t3097 护盾远角空站）：道具护盾期 SHOOT 空站游猎退出双门（转 HUNT）：
  // 1) shieldDwellBase 慢门：干站 ≥120 拍 + 当前无火线 + 敌距 ≥5 格 + ≥1.5s 未真实开火（保护正在按冷却射击的位）；
  // 2) farVacDwell 远角真空快线：当前无火线 + 干站 ≥60 拍 + 敌距 ≥18 格（周边 18 格内无敌车，
  //    专切东南角这类远角死角，不碰中场狙击位）+ ≥0.9s 未真实开火。
  const sinceLastShotMs = world.frame * TICK_MS - (player?.lastFire ?? -1_000_000)
  const shieldDwellBase =
    player !== null &&
    player.isPlayer &&
    (player.shieldTimer ?? 0) > RESPAWN_SHIELD_MS &&
    prevShootTok !== undefined &&
    prevShootTok.stanceSince !== undefined &&
    world.frame - prevShootTok.stanceSince >= 120 &&
    !anyInLine(world, player, tanks) &&
    nearestEnemyDist(world, player) >= 5 &&
    sinceLastShotMs >= 1500
  const farVacDwell =
    player !== null &&
    player.isPlayer &&
    (player.shieldTimer ?? 0) > RESPAWN_SHIELD_MS &&
    prevShootTok !== undefined &&
    prevShootTok.stanceSince !== undefined &&
    !anyInLine(world, player, tanks) &&
    world.frame - prevShootTok.stanceSince >= 60 &&
    nearestEnemyDist(world, player) >= 18 &&
    sinceLastShotMs >= 900
  const shieldDwellExit = shieldDwellBase || farVacDwell
  return Boolean(nearBlock || muzzleExitNow || shieldCamp || shieldDwellExit)
}

function standBaseQuiet(world: World, tanks: Tank[], shootQuietBase: number): boolean {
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
  return baseQuiet
}

function standPreExit(
  world: World,
  o: ResolvedPlanOptions,
  player: Tank,
  tanks: Tank[],
  holdCol: number,
  holdRow: number,
  onLine: boolean,
): boolean {
  const { shootExitPreBase, shootExitDrainHorizon, shootExitDrainMin } = o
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
    if (preThreat) return true
  }
  // 非防御主动出场②：短窗预期枯竭且当前无火线 ⇒ 主动退 SHOOT 去 HUNT（不等 expect240 枯竭）。
  if (
    shootExitDrainHorizon > 0 &&
    !onLine &&
    expectAtCell(world, player, tanks, holdCol, holdRow, shootExitDrainHorizon) < shootExitDrainMin
  ) {
    return true
  }
  return false
}

function standEmitShootHold(
  world: World,
  player: Tank,
  goals: GoalTokenLike[],
  o: ResolvedPlanOptions,
  hasLine: boolean,
  cellIdx: number,
  exact: boolean,
  shootOrHopTok: (cellIdx: number, exact: boolean) => GoalTokenLike,
): void {
  const { shootPickCut } = o
  if (shootPickCut) {
    // 低价值（及非安全切出的上游）PICKUP 一律不压 SHOOT 主槽：位置 SHOOT 保持/在途时执行器就跑 SHOOT
    for (let i = goals.length - 1; i >= 0; i--) {
      if (goals[i]!.type === GOAL_PICKUP) goals.splice(i, 1)
    }
    goals.push(shootOrHopTok(cellIdx, exact))
    return
  }
  // 非当前火线且附近有 ≤4 格安全道具 ⇒ 先顺路捡（priority=1），SHOOT 位保留在副槽，捡完自动回原位。
  // 注意：上游 `priority=1` 的中价值道具（star/tank 等）也允许切出 SHOOT 去捡（用户口径 2026-12-24），
  // 不在此剥除上游 PICKUP；高价值道具相对 DEFEND 的优先关系由上游 `baseSafe` 口径决定。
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
  goals.push(shootOrHopTok(cellIdx, exact))
}

function findStandRelocateSpot(
  world: World,
  player: Tank,
  tanks: Tank[],
  o: ResolvedPlanOptions,
  spotCell: number,
  prevShootTok: GoalTokenLike | undefined,
  coolExcludeCells: number[],
  cooldownCell: number,
  curExpect: number,
  minExpect: number,
): { cell: number; expect: number } | null {
  const {
    shootCooldown,
    shootLosPick,
    shootRelocateWalk,
    shootStandMaxBase,
    shootEntryMinBase,
    shootLosMinCross,
    shootLosLeadTicks,
    shootLosLeadW,
    shootSnipeStepW,
    shootSnipeNorthW,
    shootSnipeCorridorW,
    shootNoSouthPull,
    losPickDirExtra,
    shootLosShortlistN,
    shootHoldHorizon,
    shootPickMinScore,
    shootBrickNorthVal,
    shootRelocateMargin,
  } = o
  const sinceHere =
    prevShootTok?.cell === spotCell ? (prevShootTok.stanceSince ?? world.frame) : world.frame
  const prevDead =
    prevShootTok?.coolCell !== undefined &&
    prevShootTok.coolCell >= 0 &&
    world.frame - sinceHere < shootCooldown
      ? prevShootTok.coolCell
      : -1
  const alt = shootLosPick
    ? pickLosStance(world, player, tanks, {
        maxWalk: shootRelocateWalk,
        maxBase: shootStandMaxBase,
        minBase: shootEntryMinBase,
        minValue: minExpect,
        minCross: shootLosMinCross,
        leadTicks: shootLosLeadTicks,
        leadW: shootLosLeadW,
        stepW: shootSnipeStepW,
        northW: shootSnipeNorthW,
        corridorW: shootSnipeCorridorW,
        noSouthPull: shootNoSouthPull,
        ...losPickDirExtra,
        shortlistN: shootLosShortlistN,
        preferCell: -1,
        excludeCell: cooldownCell >= 0 ? cooldownCell : spotCell >= 0 ? spotCell : undefined,
        excludeCells: [
          ...coolExcludeCells,
          ...(prevDead >= 0 && prevDead !== spotCell ? [prevDead] : []),
        ],
        excludeCoveredByPlayer: true,
      })
    : pickSnipeStance(world, player, tanks, {
        maxWalk: shootRelocateWalk,
        maxBase: shootStandMaxBase,
        minBase: shootEntryMinBase,
        horizon: shootHoldHorizon,
        minExpect,
        minScore: shootPickMinScore,
        stepW: shootSnipeStepW,
        northW: shootSnipeNorthW,
        corridorW: shootSnipeCorridorW,
        brickNorthVal: shootBrickNorthVal,
        preferCell: -1,
        excludeCell: cooldownCell >= 0 ? cooldownCell : spotCell >= 0 ? spotCell : undefined,
        excludeCells: [
          ...coolExcludeCells,
          ...(prevDead >= 0 && prevDead !== spotCell ? [prevDead] : []),
        ],
        excludeCoveredByPlayer: true,
      })
  if (!alt) return null
  if (curExpect > 0 && alt.expect < curExpect + shootRelocateMargin) return null
  return { cell: alt.cell, expect: alt.expect }
}

interface StandCoveredArgs {
  world: World
  o: ResolvedPlanOptions
  opts: AutoGoalOptions
  ro: ResolvedPlanOptions['ro']
  player: Tank
  tanks: Tank[]
  goals: GoalTokenLike[]
  hunt: GoalTokenLike
  extraHunts: GoalTokenLike[]
  spotCell: number
  spotExact: boolean
  prevShootTok: GoalTokenLike | undefined
  prevHopGoal: GoalTokenLike | undefined
  cooldownUntil: number
  holdCol: number
  holdRow: number
  onLine: boolean
  capHit: boolean
  tokLow: { since: number | undefined }
  findRelocateSpot: (
    curExpect: number,
    minExpect: number,
  ) => { cell: number; expect: number } | null
  emitShootHold: (cellIdx: number, exact: boolean) => void
  exitShoot: () => void
}

function standCoveredBranch(a: StandCoveredArgs): GoalTokenLike[] | null {
  const {
    world,
    o,
    opts,
    ro,
    player,
    tanks,
    goals,
    hunt,
    extraHunts,
    spotCell,
    spotExact,
    prevShootTok,
    prevHopGoal,
    cooldownUntil,
    holdCol,
    holdRow,
    onLine,
    capHit,
    tokLow,
    findRelocateSpot,
    emitShootHold,
    exitShoot,
  } = a
  const {
    shootLosPick,
    shootLosLeadTicks,
    shootLosLeadW,
    shootHoldHorizon,
    shootHoldExpectMode,
    alignV3,
    shootHoldMin,
    shootLowConfirmTicks,
    shootGraceTicks,
    shootStaleTicks,
    shootEntryPick,
    shootRelocateWalk,
    shootExpectMin,
    shootPickMinExpect,
  } = o
  let staleExit = false
  const losHere = shootLosPick
    ? evalStanceLosAt(world, player, tanks, player.x, player.y, shootLosLeadTicks, shootLosLeadW)
        .value
    : expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon)
  const expectHere = alignV3
    ? Math.max(losHere, expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon))
    : shootHoldExpectMode > 0
      ? shootHoldExpectMode === 1
        ? expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon)
        : Math.max(losHere, expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon))
      : losHere
  const expectOk = expectHere >= shootHoldMin
  tokLow.since = !expectOk
    ? ((prevShootTok?.cell === spotCell ? prevShootTok.lowSince : undefined) ?? world.frame)
    : undefined
  const lowConfirmed =
    !expectOk &&
    (shootLowConfirmTicks <= 0 ||
      world.frame - (tokLow.since ?? world.frame) >= shootLowConfirmTicks)
  const fromStanceHop =
    prevShootTok !== undefined || (prevHopGoal !== undefined && prevHopGoal.cell === spotCell)
  // 纯到位宽限期（shootGraceTicks）：从到位拍起算，独立于无开火 stale 阈值（不再一身二职）。
  const sinceStance0 =
    prevShootTok?.cell === spotCell && prevShootTok.stanceSince !== undefined
      ? prevShootTok.stanceSince
      : world.frame
  const inGrace =
    shootGraceTicks > 0 && !prevHopGoal && world.frame - sinceStance0 <= shootGraceTicks
  // 未确认的短暂预期低谷（!lowConfirmed）与 inGrace 同样不触发换位/退出。
  const keepWhy = onLine || (fromStanceHop && (expectOk || inGrace || !lowConfirmed))
  const keep = !capHit && (prevShootTok !== undefined || cooldownUntil <= world.frame) && keepWhy
  if (keep) {
    const stale = shootStaleTicks
    // 本位局部「上次命中/开火」基准：max(全局帧号, 本位开始据守帧 stanceSince)。
    // 既继承真实命中/开火记录，又数学保证新位前 stale 拍内不会因全局旧账「到位即超时」。
    const sinceStance =
      prevShootTok?.cell === spotCell ? (prevShootTok.stanceSince ?? world.frame) : world.frame
    const lastShotBase = ro.shootStaleByHit ? ro.lastHitFrame : ro.lastShotFrame
    const localTracked =
      (prevShootTok?.cell === spotCell && prevShootTok.stanceSince !== undefined) ||
      opts.shootPrev !== undefined
    const posLastHit = localTracked ? Math.max(lastShotBase, sinceStance) : lastShotBase
    const staleActive = world.enemiesRemaining <= ro.shootStaleMaxEnemies
    // inGrace 内同样豁免无开火 stale（此前 inGrace 只放松 expect、没放松 stale ⇒ 到点必被踢的假宽限）。
    const staleFired =
      inGrace || onLine || !staleActive || stale <= 0 || world.frame - posLastHit <= stale
    const fired = staleFired
    if (fired) {
      emitShootHold(spotCell, spotExact)
      return goals
    }
    staleExit = true
  }
  // 问题③（敌重心移走 / 原位无预期 / 空站超时）：先尝试换位到附近更有仗打的 SHOOT 位继续据守，
  // 只有附近也找不到合格位才退 HUNT。显式 `shootMaxTicks` 到期（capHit）仍尊重原时间上限语义。
  if (shootEntryPick && shootRelocateWalk > 0 && !capHit && (!keep || staleExit)) {
    const minExp = Math.max(
      shootExpectMin,
      shootHoldMin,
      shootPickMinExpect > 0 ? shootPickMinExpect : 0,
    )
    const alt = findRelocateSpot(staleExit ? -1 : expectHere, minExp)
    if (alt && alt.cell !== spotCell) {
      tokLow.since = undefined // 旧位低谷计时不得跨格带给新位
      emitShootHold(alt.cell, true)
      // 把刚放弃的dead位记入新 SHOOT token 的 coolCell（冷却 shootCooldown 拍内不再选它）。
      const pushed = goals[goals.length - 1]!
      if (
        (pushed.type === GOAL_SHOOT ||
          (pushed.type === GOAL_NAVIGATE && pushed.stanceHop === true)) &&
        spotCell >= 0
      ) {
        pushed.coolCell = spotCell
      }
      return goals
    }
    // 真无新位可换且无火线：交回 HUNT，并给当前死位写 coolCell 冷却（不马上弹回同格）。
    if (!onLine && (staleExit || !expectOk)) {
      exitShoot()
      goals.push(hunt)
      for (const g of extraHunts) goals.push(g)
      return goals
    }
  }
  // 不内部换位模式（`shootRelocateWalk:0`）或换位条件不满足：「什么时候撤」交给 HUNT 追敌重新落位，
  // 不在 SHOOT 内自行远征/微跳（`docs/rule-ai.md` §SHOOT 定位「站位由 HUNT 决定」原则）。
  if (!capHit && (!keep || staleExit)) {
    exitShoot()
    goals.push(hunt)
    for (const g of extraHunts) goals.push(g)
    return goals
  }
  return null
}

interface StandNonCoveredArgs {
  world: World
  o: ResolvedPlanOptions
  player: Tank
  tanks: Tank[]
  goals: GoalTokenLike[]
  prevHopGoal: GoalTokenLike | undefined
  spotCell: number
  spotExact: boolean
  prevShoot: GoalTokenLike | undefined
  cooldownUntil: number
  cooldownCell: number
  holdCol: number
  holdRow: number
  nearBlock: boolean
  shieldCamp: boolean
  prevHomeCell: number
  tc: ReturnType<typeof tankCell>
  pcIdx: number
  recentDefend: boolean
  endgameEntryBlocked: boolean
  lowHpEntryBlocked: boolean
  coolExcludeCells: number[]
  nearCool: (cell: number, cool: number) => boolean
  emitShootHold: (cellIdx: number, exact: boolean) => void
}

function standNonCoveredBranches(a: StandNonCoveredArgs): GoalTokenLike[] | null {
  const {
    world,
    o,
    player,
    tanks,
    goals,
    prevHopGoal,
    spotCell,
    spotExact,
    prevShoot,
    cooldownUntil,
    cooldownCell,
    holdCol,
    holdRow,
    nearBlock,
    shieldCamp,
    prevHomeCell,
    tc,
    pcIdx,
    recentDefend,
    endgameEntryBlocked,
    lowHpEntryBlocked,
    coolExcludeCells,
    nearCool,
    emitShootHold,
  } = a
  const {
    shootTransitMinValue,
    shootLosPick,
    shootEntryWalk,
    shootStandMaxBase,
    shootEntryMinBase,
    shootPickMinExpect,
    shootExpectMin,
    shootLosMinCross,
    shootLosLeadTicks,
    shootLosLeadW,
    shootSnipeStepW,
    shootSnipeNorthW,
    shootSnipeCorridorW,
    shootNoSouthPull,
    losPickDirExtra,
    shootLosShortlistN,
    shootEntryPick,
    shootPickNeedLine,
    shootEntryMaxRow,
    shootHoldHorizon,
    shootPickMinScore,
    shootBrickNorthVal,
    shootStancePreferW,
  } = o
  if (prevHopGoal && (prevHopGoal.cell ?? -1) >= 0) {
    // 外部注入/旧 NAVIGATE 小挪在途：锁存原目标位，不重挑（避免 12 拍换格永远走不到）。
    const tok: GoalTokenLike = {
      type: GOAL_NAVIGATE,
      targetKind: 1,
      slot: 0,
      cell: prevHopGoal.cell!,
      stanceHop: true,
    }
    if (prevHopGoal.exactCell) tok.exactCell = true
    if (prevHopGoal.alignV3 === true) tok.alignV3 = true
    goals.push(tok)
    return goals
  } else if (
    prevShoot &&
    spotCell >= 0 &&
    isPassable(world.tileMap, holdCol, holdRow, false) &&
    !(cooldownUntil > world.frame && (cooldownCell < 0 || nearCool(spotCell, cooldownCell))) &&
    !nearBlock &&
    !shieldCamp
  ) {
    // 在途 SHOOT 目标位锁存：只要目标位仍安全且预期达标，继续朝同一个 `spotCell` 走，
    // 不每 12 拍被邻格 0.1 分重选拉回，也不因偏离原位（捡道具/躲弹）丢掉原目标位。
    if (shootTransitMinValue > 0 && shootLosPick) {
      const cellLos = evalStanceLosAt(
        world,
        player,
        tanks,
        holdCol * CELL,
        holdRow * CELL,
        shootLosLeadTicks,
        shootLosLeadW,
      ).value
      if (cellLos < shootTransitMinValue && !anyInLine(world, player, tanks)) {
        const altBetter = pickLosStance(world, player, tanks, {
          maxWalk: shootEntryWalk,
          maxBase: shootStandMaxBase,
          minBase: shootEntryMinBase,
          minValue: Math.max(shootPickMinExpect, shootExpectMin, shootTransitMinValue),
          minCross: shootLosMinCross,
          leadTicks: shootLosLeadTicks,
          leadW: shootLosLeadW,
          stepW: shootSnipeStepW,
          northW: shootSnipeNorthW,
          corridorW: shootSnipeCorridorW,
          noSouthPull: shootNoSouthPull,
          ...losPickDirExtra,
          shortlistN: shootLosShortlistN,
          preferCell: -1,
          excludeCell: spotCell,
          excludeCells: coolExcludeCells,
        })
        if (altBetter && altBetter.cell !== spotCell) {
          emitShootHold(altBetter.cell, true)
          return goals
        }
      }
    }
    emitShootHold(spotCell, spotExact)
    return goals
  } else if (
    !recentDefend &&
    !endgameEntryBlocked &&
    !lowHpEntryBlocked &&
    shootEntryPick &&
    (!shootPickNeedLine || anyInLine(world, player, tanks)) &&
    tc.row <= shootEntryMaxRow
  ) {
    // 走廊预占选位器（问题①②）：按 BFS 可达步数 + 预期进火线车数 + 北向走廊 + 出生顶部走廊选位，
    // 直接发位置型 `GOAL_SHOOT`（执行器自行走过去、途中顺路开火、到位像素对齐并站定扫射）。
    const entryCoolSame =
      cooldownUntil > world.frame && (cooldownCell < 0 || nearCool(pcIdx, cooldownCell))
    const preferHome = prevHomeCell >= 0 ? prevHomeCell : pcIdx
    const minExp = shootPickMinExpect > 0 ? shootPickMinExpect : shootExpectMin
    const alt = entryCoolSame
      ? null
      : shootLosPick
        ? pickLosStance(world, player, tanks, {
            maxWalk: shootEntryWalk,
            maxBase: shootStandMaxBase,
            minBase: shootEntryMinBase,
            minValue: minExp,
            minCross: shootLosMinCross,
            leadTicks: shootLosLeadTicks,
            leadW: shootLosLeadW,
            stepW: shootSnipeStepW,
            northW: shootSnipeNorthW,
            corridorW: shootSnipeCorridorW,
            noSouthPull: shootNoSouthPull,
            ...losPickDirExtra,
            shortlistN: shootLosShortlistN,
            preferCell: preferHome,
            preferBonus: shootStancePreferW,
            excludeCell:
              cooldownCell >= 0 && cooldownUntil > world.frame ? cooldownCell : undefined,
            ...(coolExcludeCells.length > 0 ? { excludeCells: coolExcludeCells } : {}),
          })
        : pickSnipeStance(world, player, tanks, {
            maxWalk: shootEntryWalk,
            maxBase: shootStandMaxBase,
            minBase: shootEntryMinBase,
            horizon: shootHoldHorizon,
            minExpect: minExp,
            minScore: shootPickMinScore,
            stepW: shootSnipeStepW,
            northW: shootSnipeNorthW,
            corridorW: shootSnipeCorridorW,
            brickNorthVal: shootBrickNorthVal,
            preferCell: preferHome,
            preferBonus: shootStancePreferW,
            excludeCell:
              cooldownCell >= 0 && cooldownUntil > world.frame ? cooldownCell : undefined,
            ...(coolExcludeCells.length > 0 ? { excludeCells: coolExcludeCells } : {}),
          })
    if (alt) {
      emitShootHold(alt.cell, true)
      return goals
    }
    // 选位器暂无合格位 ⇒ 落到下面的 shootReentry / HUNT 兜底（不在此处写冷却）。
  }
  return null
}

interface StandTools {
  exitShoot: () => void
  nearBlock: boolean
  shieldCamp: boolean
  tc: ReturnType<typeof tankCell>
  pcIdx: number
  prevShootTok: GoalTokenLike | undefined
  nearCool: (cell: number, cool: number) => boolean
  tokLow: { since: number | undefined }
  shootOrHopTok: (cellIdx: number, exact: boolean) => GoalTokenLike
  coolExcludeCells: number[]
}

function createStandTools(
  world: World,
  o: ResolvedPlanOptions,
  player: Tank,
  tanks: Tank[],
  hunt: GoalTokenLike,
  spotCell: number,
  shootPrev: readonly GoalTokenLike[] | undefined,
  spotMuzzled: boolean,
  cooldownUntil: number,
  cooldownCell: number,
): StandTools {
  const {
    shootCooldown,
    shootNearGuard,
    shootShieldCampExit,
    shootCooldownRadius,
    shootMaxTicks,
    shootHoldHorizon,
    shootPosHoldAlign,
    shootPosHoldTransitFire,
    alignV3,
  } = o
  const exitShoot = (): void => {
    if (shootPrev?.some((g) => g.type === GOAL_SHOOT) && shootCooldown > 0) {
      const until = world.frame + shootCooldown
      if ((hunt.untilFrame ?? 0) < until) hunt.untilFrame = until
      if (spotCell >= 0) hunt.coolCell = spotCell
    }
  }
  const nearBlock = shootNearGuard > 0 && nearestEnemyDist(world, player) <= shootNearGuard
  const shieldCamp =
    shootShieldCampExit && player !== null && isShielded(player) && !anyInLine(world, player, tanks)
  const tc = tankCell(player)
  const pcIdx = tc.col + 25 * tc.row
  const prevShootTok = shootPrev?.find((g) => g.type === GOAL_SHOOT)
  const nearCool = (cell: number, cool: number): boolean => {
    if (cell < 0 || cool < 0) return false
    return (
      Math.max(
        Math.abs((cell % 25) - (cool % 25)),
        Math.abs(((cell / 25) | 0) - ((cool / 25) | 0)),
      ) <= shootCooldownRadius
    )
  }
  const tokMuzzleSince: number | undefined = spotMuzzled
    ? (prevShootTok?.muzzleSince ?? world.frame)
    : undefined
  const tokLow: { since: number | undefined } = { since: undefined }
  const makeShootTok = (cellIdx: number, exact: boolean): GoalTokenLike => {
    const sameCell = prevShootTok?.cell === cellIdx
    const priorSince = sameCell ? prevShootTok?.stanceSince : undefined
    const since =
      priorSince ??
      (atStanceCell(cellIdx, tc.col, tc.row, exact, player.x, player.y) ? world.frame : undefined)
    const tok: GoalTokenLike = {
      type: GOAL_SHOOT,
      targetKind: 1,
      slot: 0,
      cell: cellIdx,
      untilFrame:
        prevShootTok?.untilFrame ??
        world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHoldHorizon),
    }
    if (since !== undefined) tok.stanceSince = since
    if (exact) tok.exactCell = true
    if (shootPosHoldAlign > 0) tok.posHoldAlign = 1
    if (shootPosHoldTransitFire > 0) tok.posHoldTransitFire = 1
    if (alignV3) tok.alignV3 = true
    if (sameCell && prevShootTok.coolCell !== undefined) tok.coolCell = prevShootTok.coolCell
    if (tokMuzzleSince !== undefined) tok.muzzleSince = tokMuzzleSince
    if (tokLow.since !== undefined) tok.lowSince = tokLow.since
    return tok
  }
  // v3 SHOOT 人类对齐（`shootAlignV3`）：未覆盖目标位（±3px）只发 `NAVIGATE`+`stanceHop`+`exactCell`
  // 在途小挪（执行器走精确落位像素对齐），到位后才发位置 `GOAL_SHOOT` ——
  // 位置 SHOOT 的每一拍 = 站定拍（对齐人类 up%/move%/段长结构）。
  const shootOrHopTok = (cellIdx: number, exact: boolean): GoalTokenLike => {
    // V3 到位判据用 ±4px（比「站定 ±3px」宽 1px）：站定转向在引擎里会带 ~1px 位移，
    // 执行器像素回正受转向冷却限制（~12 拍）——若按 ±3 判会把刚站定的位每 12 拍掐成
    // 在途小挪（SHOOT↔NAVIGATE 互踢）。执行器侧仍按 `alignV3` 做像素回正。
    if (
      alignV3 &&
      !(
        cellIdx >= 0 &&
        Math.abs(player.x - (cellIdx % 25) * CELL) <= 4 &&
        Math.abs(player.y - ((cellIdx / 25) | 0) * CELL) <= 4
      )
    ) {
      return {
        type: GOAL_NAVIGATE,
        targetKind: 1,
        slot: 0,
        cell: cellIdx,
        stanceHop: true,
        exactCell: true,
        alignV3: true,
      }
    }
    return makeShootTok(cellIdx, exact)
  }
  // 冷却邻域格集合（仅 cooldownUntil 生效时非空）：供选位器排除，防挪一格绕过冷却重开死位。
  const coolExcludeCells: number[] = []
  if (cooldownUntil > world.frame && cooldownCell >= 0) {
    const cc = cooldownCell % 25
    const cr = (cooldownCell / 25) | 0
    for (
      let r = Math.max(0, cr - shootCooldownRadius);
      r <= Math.min(24, cr + shootCooldownRadius);
      r++
    ) {
      for (
        let c = Math.max(0, cc - shootCooldownRadius);
        c <= Math.min(24, cc + shootCooldownRadius);
        c++
      ) {
        coolExcludeCells.push(c + 25 * r)
      }
    }
  }
  return {
    exitShoot,
    nearBlock,
    shieldCamp,
    tc,
    pcIdx,
    prevShootTok,
    nearCool,
    tokLow,
    shootOrHopTok,
    coolExcludeCells,
  }
}

interface StandFinishArgs {
  world: World
  o: ResolvedPlanOptions
  ro: ResolvedPlanOptions['ro']
  player: Tank
  tanks: Tank[]
  goals: GoalTokenLike[]
  hunt: GoalTokenLike
  extraHunts: GoalTokenLike[]
  covered: boolean
  spotCell: number
  tc: ReturnType<typeof tankCell>
  pcIdx: number
  cooldownUntil: number
  cooldownCell: number
  nearCool: (cell: number, cool: number) => boolean
  shootOrHopTok: (cellIdx: number, exact: boolean) => GoalTokenLike
  exitShoot: () => void
  capHit: boolean
  recentDefend: boolean
  endgameEntryBlocked: boolean
  lowHpEntryBlocked: boolean
}

function standFinish(a: StandFinishArgs): GoalTokenLike[] {
  const { world, o, ro, player, tanks, goals, hunt, extraHunts } = a
  const {
    shootReentry,
    shootEntryHorizon,
    shootExpectMin,
    shootEntryNoLine,
    shootEntryNearMax,
    shootStandMaxBase,
    shootHop,
    shootHopTicks,
    shootHopMargin,
    shootHopMinShootTicks,
  } = o
  const {
    covered,
    spotCell,
    tc,
    pcIdx,
    cooldownUntil,
    cooldownCell,
    nearCool,
    shootOrHopTok,
    exitShoot,
    capHit,
    recentDefend,
    endgameEntryBlocked,
    lowHpEntryBlocked,
  } = a
  if (!covered && shootReentry && !recentDefend && !endgameEntryBlocked && !lowHpEntryBlocked) {
    const expectHere = expectAtCell(world, player, tanks, tc.col, tc.row, shootEntryHorizon)
    const coolHere =
      cooldownUntil > world.frame && (cooldownCell < 0 || nearCool(pcIdx, cooldownCell))
    if (
      !coolHere &&
      expectHere >= shootExpectMin &&
      (shootEntryNoLine || anyInLine(world, player, tanks)) &&
      (ro.shootEntryNorthClear || northLaneClear(world, tc.col, tc.row)) &&
      (shootEntryNearMax <= 0 || nearestEnemyDist(world, player) <= shootEntryNearMax) &&
      dBaseOf(player) <= shootStandMaxBase
    ) {
      goals.push(shootOrHopTok(pcIdx, true))
      return goals
    }
  }
  if (shootHop > 0 && spotCell >= 0 && covered) {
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
  if (capHit) exitShoot()
  goals.push(hunt)
  for (const g of extraHunts) goals.push(g)
  return goals
}

function planShootStand(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank,
  tanks: Tank[],
  goals: GoalTokenLike[],
  hunt: GoalTokenLike,
  extraHunts: GoalTokenLike[],
  pickup: GoalTokenLike | null,
  freezeOverride: PickupTarget | null,
  prevHopGoal: GoalTokenLike | undefined,
  spotCellIn: number,
  prevShootIn: GoalTokenLike | undefined,
  spotExactIn: boolean,
  spotMuzzledIn: boolean,
  cooldownUntilIn: number,
  cooldownCellIn: number,
  prevHomeCellIn: number,
): GoalTokenLike[] {
  const {
    ro,
    shootPickCut,
    shootQuietBase,
    shootEntryDefendHold,
    shootEntryEndgameOff,
    shootEntryMinHp,
    shootMaxTicks,
  } = o
  const lastDef = ro.lastDefendFrame
  const spotCell = spotCellIn
  const prevShoot = prevShootIn
  const spotExact = spotExactIn
  const spotMuzzled = spotMuzzledIn
  const cooldownUntil = cooldownUntilIn
  const cooldownCell = cooldownCellIn
  const prevHomeCell = prevHomeCellIn
  const shootPrev = opts.shootPrev ?? opts.prev
  // SHOOT = 狙击位置（用户口径 2026-12-13，见 `docs/rule-ai.md §SHOOT 定位`）。
  // 目标 = 一个**格**（基地带内、长射界、对枪安全、真能打中一枪），站住不动由执行器 SHOOT
  // 分支扫四向开火；**没有特定打击目标**，谁进火线打谁，**命中/击杀都不结束它**。
  // 结束只有四种变化：① 基地威胁（外层 `!defend && baseThreatTank===null` 门）
  // ② 被炮口覆盖 ③ 高价值道具 ④ 长时间没有开火机会（承诺期不续约 ⇒ 换位）。
  // ③：高价值道具（freeze/bomb/fence）在安全前提下可达 ⇒ 这一段先让 PICKUP 走。
  // 切出契约③：只有首抢高价值道具（freeze/bomb/fence）才打断 SHOOT 切 PICKUP；
  // 普通 priority=1 的低价值/下半区道具不打断（无火线时由 safeShootPickup 顺路捡并保留 SHOOT 位）。
  const { pickupFirstSafe } = standPickupCut(world, o, player, tanks, pickup)
  // **退出一段 SHOOT 的任何路径都进冷却**：此前 `cooldownUntil` 只在「被炮口压着 / 离开位」时写，
  // 预期低 / 时间门 stale / 基地安静等退出不写 ⇒ 下一拍 `prev` 里没有冷却，reentry 立刻重开同一段。
  // 整局实测：g61 退出后 30–60 拍又钉回同一格，退化成功率被这个抖动吃掉。
  const {
    exitShoot,
    nearBlock,
    shieldCamp,
    tc,
    pcIdx,
    prevShootTok,
    nearCool,
    tokLow,
    shootOrHopTok,
    coolExcludeCells,
  } = createStandTools(
    world,
    o,
    player,
    tanks,
    hunt,
    spotCell,
    shootPrev,
    spotMuzzled,
    cooldownUntil,
    cooldownCell,
  )
  if (
    standPickupCutGoals(
      goals,
      pickupFirstSafe,
      pickup,
      freezeOverride,
      shootPickCut,
      spotCell,
      pcIdx,
      spotExact,
      shootOrHopTok,
    )
  )
    return goals
  if (standEarlyExit(world, o, player, tanks, spotMuzzled, prevShootTok, nearBlock, shieldCamp)) {
    // 贴身敌车 / 被敌人火线持续覆盖（确认超时）/ 护盾空站（可配关闭）⇒ 撤出狙击位（coolCell 只冷却该格）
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
  const baseQuiet = standBaseQuiet(world, tanks, shootQuietBase)
  // 基地受压（敌车进入基地 `shootQuietBase` 格内）⇒ 立即退出 SHOOT 段并交回 DEFEND/HUNT；
  // 外层的 `!defend` / `baseThreatTank` 门同样在 DEFEND 段一出现就拦住 SHOOT，不设豁免。
  if (!baseQuiet) {
    exitShoot()
    goals.push(hunt)
    for (const g of extraHunts) goals.push(g)
    return goals
  }
  const covered =
    spotCell >= 0 && atStanceCell(spotCell, tc.col, tc.row, spotExact, player.x, player.y)
  // **两档判据**（用户口径「低于一定值就转场」；阈值由人类录像标定）：
  //   · 据守中（covered）= 这个位**接下来 4 秒**还有没有车会进火线（`shootHoldHorizon` / `shootHoldMin`）；
  //   · 新开一段 = 短窗口 `shootHorizon` 内真的够热闹（`shootExpectMin`）+ 现在就能打到一辆 + 在基地带内。
  // 只用一个窗口会让「短暂的 2 秒低谷」被误判成转场（接管首段 p50 36 vs 人类 300）。
  // 当前火线上有可命中敌车：交火中不因 max/stale 计时误伤本段（用户口径 2026-12-15）。
  const hasLine = anyInLine(world, player, tanks)
  const holdCol = spotCell >= 0 ? spotCell % 25 : tc.col
  const holdRow = spotCell >= 0 ? (spotCell / 25) | 0 : tc.row
  const onLine = hasLine
  if (standPreExit(world, o, player, tanks, holdCol, holdRow, onLine)) {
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
  const lowHpEntryBlocked = shootEntryMinHp > 0 && player !== null && player.hp < shootEntryMinHp
  const emitShootHold = (cellIdx: number, exact: boolean): void =>
    standEmitShootHold(world, player, goals, o, hasLine, cellIdx, exact, shootOrHopTok)
  const findRelocateSpot = (curExpect: number, minExpect: number) =>
    findStandRelocateSpot(
      world,
      player,
      tanks,
      o,
      spotCell,
      prevShootTok,
      coolExcludeCells,
      cooldownCell,
      curExpect,
      minExpect,
    )
  if (covered) {
    const out = standCoveredBranch({
      world,
      o,
      opts,
      ro,
      player,
      tanks,
      goals,
      hunt,
      extraHunts,
      spotCell,
      spotExact,
      prevShootTok,
      prevHopGoal,
      cooldownUntil,
      holdCol,
      holdRow,
      onLine,
      capHit,
      tokLow,
      findRelocateSpot,
      emitShootHold,
      exitShoot,
    })
    if (out) return out
  } else {
    const out = standNonCoveredBranches({
      world,
      o,
      player,
      tanks,
      goals,
      prevHopGoal,
      spotCell,
      spotExact,
      prevShoot,
      cooldownUntil,
      cooldownCell,
      holdCol,
      holdRow,
      nearBlock,
      shieldCamp,
      prevHomeCell,
      tc,
      pcIdx,
      recentDefend,
      endgameEntryBlocked,
      lowHpEntryBlocked,
      coolExcludeCells,
      nearCool,
      emitShootHold,
    })
    if (out) return out
  }
  return standFinish({
    world,
    o,
    ro,
    player,
    tanks,
    goals,
    hunt,
    extraHunts,
    covered,
    spotCell,
    tc,
    pcIdx,
    cooldownUntil,
    cooldownCell,
    nearCool,
    shootOrHopTok,
    exitShoot,
    capHit,
    recentDefend,
    endgameEntryBlocked,
    lowHpEntryBlocked,
  })
}

function planShootModeGoals(
  world: World,
  opts: AutoGoalOptions,
  o: ResolvedPlanOptions,
  player: Tank,
  tanks: Tank[],
  goals: GoalTokenLike[],
  hunt: GoalTokenLike,
  extraHunts: GoalTokenLike[],
  best: Tank,
  pickup: GoalTokenLike | null,
): GoalTokenLike[] {
  const { ro, shootMode, shootHold, shootOpening } = o
  if (shootMode === 'enemy') {
    // SHOOT 粘滞：上一份目标集里的 SHOOT 目标还能打、还对枪有优势 ⇒ 继续打它，
    // 不因「站定条件」每拍重算而反复进出集合（每次进出都会 `setGoals` 清路径：
    // 整局面板 shoot 臂注入 15k→23k，胜率 125→106）。
    const prevShoot = opts.prev?.find((g) => g.type === GOAL_SHOOT && g.trackId !== undefined)
    if (prevShoot) {
      const t = tanks.find((x) => x.id === prevShoot.trackId && x.alive && (x.spawnTimer ?? 0) <= 0)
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
        if (ro.shootWithHunt) {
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
    const maxD = ro.shootMaxDist
    let pick = pick0
    if (pick && maxD > 0) {
      const pc0 = centerCell(player)
      const tc0 = centerCell(pick)
      if (Math.abs(tc0.col - pc0.col) + Math.abs(tc0.row - pc0.row) > maxD) pick = null
    }
    const maxHit = ro.shootMaxHitTicks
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
      if (ro.shootWithHunt) {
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

function resolvePickupOptions(ro: ReturnType<typeof resolveGoalOptions>) {
  const pickupRadius = ro.pickupRadius
  // `pickupRadius: 0` = 拾取全关（含顺路）；否则宽半径缺省 16。
  const pickupWide = pickupRadius <= 0 ? 0 : ro.pickupWide
  const pickupDetour = ro.pickupDetour
  const pickupFirstRadius = ro.pickupFirstRadius
  const pickupQuietBase = 12
  const pickupValueBonus = Math.max(0, ro.pickupValueBonus)
  return {
    pickupRadius,
    pickupWide,
    pickupDetour,
    pickupFirstRadius,
    pickupQuietBase,
    pickupValueBonus,
  }
}

function resolvePlanShootOptions(ro: ReturnType<typeof resolveGoalOptions>, opts: AutoGoalOptions) {
  const shoot = ro.shoot
  // 对齐臂参数仅在接管上下文（t0 注入人类目标集，runner 置 `takeover:true`）生效；
  // 非接管（从开局自跑）整体回落旧面板默认口径（pressure 0.2 / after 600 / stand 16 / picker 关等）。
  const alignFallback = ro.shootAlignTakeoverOnly && opts.takeover !== true
  const pressureMax = alignFallback ? 0.2 : ro.shootPressureMax
  const shootAfterTick = alignFallback ? 600 : ro.shootAfterTick
  const shootEndgameOff = alignFallback ? 0 : ro.shootEndgameOff
  const shootStaleTicks = alignFallback ? 0 : ro.shootStaleTicks
  const shootGraceTicks = Math.max(0, Math.floor(ro.shootGraceTicks))
  const shootShieldCampExit = ro.shootShieldCampExit
  const shootCooldownRadius = Math.max(0, Math.floor(ro.shootCooldownRadius))
  const shootBrickNorthVal = 0.45
  const shootLosPick = ro.shootLosPick
  const shootLosLeadTicks = ro.shootLosLeadTicks
  const shootLosLeadW = ro.shootLosLeadW
  const shootLosMinCross = Math.max(0, Math.floor(ro.shootLosMinCross))
  // v2 SHOOT 对齐开关：全部要求自跑标记 `shootPrev`（GoalFeed 注入）且显式开启，守卫与旧面板调用零变化。
  const selfShootAlignV2 = opts.shootPrev !== undefined
  const shootPickCutMode = selfShootAlignV2 ? ro.shootPickCut : 0
  const shootPickCut = shootPickCutMode > 0
  const shootPickCutRadius = Math.max(0, ro.shootPickCutRadius)
  const shootLosNorthDirect = false
  const shootHoldExpectMode = selfShootAlignV2 ? ro.shootHoldExpectMode : 0
  const shootTransitMinValue = selfShootAlignV2 ? ro.shootTransitMinValue : 0
  const shootPosHoldAlign = 0
  const shootPosHoldTransitFire = 0
  // v3 SHOOT 人类对齐：在途只发 `NAVIGATE`+`stanceHop`+`exactCell`，到位（±3px）才发位置 SHOOT；
  // 据守预期 = max(当前 LOS, 走廊 expectAtCell(shootHoldHorizon))。同样要求自跑 `shootPrev`。
  const shootAlignV3 = selfShootAlignV2 ? ro.shootAlignV3 : 0
  const alignV3 = shootAlignV3 > 0
  const shootUpLosW = selfShootAlignV2 ? ro.shootUpLosW : 0
  const shootSideLosW = 1
  const shootLosSteelVal = -1
  const shootLosShortlistN = 24
  const losPickDirExtra =
    shootUpLosW > 0
      ? {
          upLosW: shootUpLosW,
          sideLosW: shootSideLosW,
          northDirect: true as const,
          brickNorthVal: shootBrickNorthVal,
          northSteelVal: shootLosSteelVal,
        }
      : shootLosNorthDirect
        ? { northDirect: true as const, brickNorthVal: shootBrickNorthVal }
        : {}
  const shootMuzzleExitTicks = Math.max(0, Math.floor(ro.shootMuzzleExitTicks))
  const shootLowConfirmTicks = Math.max(0, Math.floor(ro.shootLowConfirmTicks))
  const shootNoSouthPull = ro.shootNoSouthPull
  const pressureBand = ro.shootPressureBand
  const shootMode = ro.shootMode
  const shootHold = ro.shootHold
  const shootStand = ro.shootStand
  const shootHorizon = Math.max(4, ro.shootHorizon)
  const shootExpectMin = Math.max(0, ro.shootExpectMin)
  const shootHoldMin = Math.max(0, ro.shootHoldMin)
  const shootHoldHorizon = Math.max(4, ro.shootHoldHorizon)
  const shootCooldown = Math.max(0, ro.shootCooldown)
  const shootStandMaxBase = Math.max(0, alignFallback ? 16 : ro.shootStandMaxBase)
  const shootQuietBase = Math.max(0, ro.shootQuietBase)
  const shootEntryDefendHold = Math.max(0, Math.floor(ro.shootEntryDefendHold))
  const shootEntryEndgameOff = Math.max(0, Math.floor(ro.shootEntryEndgameOff))
  const shootEntryMinHp = Math.max(0, alignFallback ? 0 : ro.shootEntryMinHp)
  const shootPostDefMinHp = Math.max(0, alignFallback ? 0 : ro.shootPostDefMinHp)
  const shootNearGuard = Math.max(0, Math.floor(ro.shootNearGuard))
  /** 提前拦截门的「玩家已在基地带」行下限（剂量扫描用；缺省 `APPROACH_MIN_PLAYER_ROW`）。 */
  const approachRow = opts.approachMinRow ?? APPROACH_MIN_PLAYER_ROW
  const shootDuel = ro.shootDuel
  const shootReentry = ro.shootReentry
  const shootEntryNoLine = ro.shootEntryNoLine
  const shootEntryHorizon = Math.max(4, opts.shootEntryHorizon ?? shootHorizon)
  const shootEntryNearMax = Math.max(0, Math.floor(ro.shootEntryNearMax))
  const shootMaxTicks = Math.max(0, Math.floor(ro.shootMaxTicks))
  const shootExitDrainHorizon = Math.max(0, Math.floor(ro.shootExitDrainHorizon))
  const shootExitDrainMin = ro.shootExitDrainMin
  const shootExitPreBase = Math.max(0, Math.floor(alignFallback ? 0 : ro.shootExitPreBase))
  const shootEntryMaxRow = Math.max(
    0,
    Math.min(24, Math.floor(alignFallback ? 24 : ro.shootEntryMaxRow)),
  )
  const shootEntryPick = !alignFallback && ro.shootEntryPick
  const shootPickNeedLine = ro.shootPickNeedLine
  const shootPickMinExpect = Math.max(0, ro.shootPickMinExpect)
  const shootPickMinScore = ro.shootPickMinScore
  const shootPickNorthLaneW = ro.shootPickNorthLaneW
  const shootPickSpawnCoverW = ro.shootPickSpawnCoverW
  const shootEntryWalk = Math.max(1, Math.floor(ro.shootEntryWalk))
  const shootHop = Math.max(0, Math.floor(ro.shootHop))
  const shootHopTicks = Math.max(60, Math.floor(ro.shootHopTicks))
  const shootHopMargin = Math.max(0, ro.shootHopMargin)
  const shootHopMinShootTicks = Math.max(0, Math.floor(ro.shootHopMinShootTicks))
  const shootOpening = 1200
  const shootSnipeStepW = ro.shootSnipeStepW
  const shootSnipeNorthW = ro.shootSnipeNorthW
  const shootSnipeCorridorW = ro.shootSnipeCorridorW
  const shootRelocateWalk = Math.max(0, Math.floor(ro.shootRelocateWalk))
  const shootRelocateMargin = 0.6
  const shootStancePreferW = Math.max(0, ro.shootStancePreferW)
  const shootEntryMinBase = Math.max(0, Math.floor(ro.shootEntryMinBase))
  return {
    shoot,
    alignFallback,
    pressureMax,
    shootAfterTick,
    shootEndgameOff,
    shootStaleTicks,
    shootGraceTicks,
    shootShieldCampExit,
    shootCooldownRadius,
    shootBrickNorthVal,
    shootLosPick,
    shootLosLeadTicks,
    shootLosLeadW,
    shootLosMinCross,
    selfShootAlignV2,
    shootPickCutMode,
    shootPickCut,
    shootPickCutRadius,
    shootLosNorthDirect,
    shootHoldExpectMode,
    shootTransitMinValue,
    shootPosHoldAlign,
    shootPosHoldTransitFire,
    shootAlignV3,
    alignV3,
    shootUpLosW,
    shootSideLosW,
    shootLosSteelVal,
    shootLosShortlistN,
    losPickDirExtra,
    shootMuzzleExitTicks,
    shootLowConfirmTicks,
    shootNoSouthPull,
    pressureBand,
    shootMode,
    shootHold,
    shootStand,
    shootHorizon,
    shootExpectMin,
    shootHoldMin,
    shootHoldHorizon,
    shootCooldown,
    shootStandMaxBase,
    shootQuietBase,
    shootEntryDefendHold,
    shootEntryEndgameOff,
    shootEntryMinHp,
    shootPostDefMinHp,
    shootNearGuard,
    approachRow,
    shootDuel,
    shootReentry,
    shootEntryNoLine,
    shootEntryHorizon,
    shootEntryNearMax,
    shootMaxTicks,
    shootExitDrainHorizon,
    shootExitDrainMin,
    shootExitPreBase,
    shootEntryMaxRow,
    shootEntryPick,
    shootPickNeedLine,
    shootPickMinExpect,
    shootPickMinScore,
    shootPickNorthLaneW,
    shootPickSpawnCoverW,
    shootEntryWalk,
    shootHop,
    shootHopTicks,
    shootHopMargin,
    shootHopMinShootTicks,
    shootOpening,
    shootSnipeStepW,
    shootSnipeNorthW,
    shootSnipeCorridorW,
    shootRelocateWalk,
    shootRelocateMargin,
    shootStancePreferW,
    shootEntryMinBase,
  }
}

function resolvePlanOptions(opts: AutoGoalOptions = {}) {
  const ro = resolveGoalOptions(opts)
  return {
    ro,
    huntRadius: 40,
    nearBaseDist: ro.nearBaseDist,
    closeRadius: ro.closeRadius,
    closeBonus: ro.closeBonus,
    lowHpRetreat: ro.lowHpRetreat,
    stick: ro.stick,
    multiHunt: Math.max(0, ro.multiHunt),
    multiHuntBand: ro.multiHuntBand,
    baseLeashOn: ro.baseLeash,
    ...resolvePickupOptions(ro),
    ...resolvePlanShootOptions(ro, opts),
  }
}

type ResolvedPlanOptions = ReturnType<typeof resolvePlanOptions>

/**
 * 计划选项解析缓存（P10 性能）：GoalFeed 每拍调用 planGoals，但 opts 身份在整局内稳定
 * （`PANEL_GOAL_OPTIONS` / 调用方常量），仅动态上下文键（prev/shootPrev/last*Frame）变化。
 * 缓存实例由调用方持有（非模块级状态）；同 opts 身份命中时只刷新动态字段。
 */
export interface PlanOptionsCache {
  src: AutoGoalOptions | null
  o: ResolvedPlanOptions | null
}

export function createPlanOptionsCache(): PlanOptionsCache {
  return { src: null, o: null }
}

function resolvePlanOptionsCached(
  opts: AutoGoalOptions,
  cache: PlanOptionsCache,
): ResolvedPlanOptions {
  if (cache.src !== opts || cache.o === null) {
    cache.o = resolvePlanOptions(opts)
    cache.src = opts
    return cache.o
  }
  const ro = cache.o.ro
  ro.lastDefendFrame = opts.lastDefendFrame ?? DEFAULT_GOAL_OPTIONS.lastDefendFrame
  ro.lastHitFrame = opts.lastHitFrame ?? DEFAULT_GOAL_OPTIONS.lastHitFrame
  ro.lastShotFrame = opts.lastShotFrame ?? DEFAULT_GOAL_OPTIONS.lastShotFrame
  ro.lastShootFrame = opts.lastShootFrame ?? DEFAULT_GOAL_OPTIONS.lastShootFrame
  ro.prev = opts.prev
  ro.shootPrev = opts.shootPrev
  ro.prevRacePickup = opts.prevRacePickup
  ro.takeover = opts.takeover
  return cache.o
}

function inferGoalsInner(
  world: World,
  opts: AutoGoalOptions = {},
  tank?: Tank | null,
  cache?: PlanOptionsCache,
): GoalTokenLike[] {
  const o = cache !== undefined ? resolvePlanOptionsCached(opts, cache) : resolvePlanOptions(opts)
  const { alignV3 } = o
  let shoot = o.shoot
  const tanks = world.allTanks
  /** 上一份目标集里的「小挪」NAVIGATE（`stanceHop`）：正在走向/已到达备用狙击位。 */
  const prevHopGoal = alignV3
    ? (opts.prev?.find((g) => g.type === GOAL_NAVIGATE && g.stanceHop === true) ??
      opts.shootPrev?.find((g) => g.type === GOAL_NAVIGATE && g.stanceHop === true))
    : opts.prev?.find((g) => g.type === GOAL_NAVIGATE && g.stanceHop === true)

  const selfTank = tank !== undefined ? tank : world.player
  const player = selfTank && selfTank.alive ? selfTank : null
  const dc = buildDefendContext(world, opts, o, player, tanks, shoot)
  shoot = dc.shoot
  const { best, leashHold } = selectPrimaryTarget(world, opts, o, player, tanks, dc)
  if (!best) return planWithoutTarget(world, o, player)
  const { defending, defendList, allDefendList } = dc
  const c = centerCell(best)
  const goals: GoalTokenLike[] = []
  // DEFEND 是**状态标记**（无目标格）：只表示基地受威胁，执行交给同集的 HUNT。
  const defend: GoalTokenLike | null = defending
    ? { type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 }
    : null
  const freezeDefendTanks = defending ? (defendList.length > 0 ? defendList : allDefendList) : null
  const freezeOverride =
    player && o.pickupRadius > 0
      ? mandatoryFreezePickup(world, player, freezeDefendTanks, defending)
      : null
  const pickup = planPickupGoal(world, opts, o, player, best, dc, freezeOverride)
  const retreatGoal = lowHpRetreatGoal(world, o, player, best, tanks)
  if (retreatGoal) goals.unshift(retreatGoal)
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
  const postDef = planPostDefendShoot(world, opts, o, player, tanks, best, dc, shoot, goals)
  const hasSouthStrikeThreat = postDef.hasSouthStrikeThreat
  const southWaveReturn = postDef.southWaveReturn
  if (postDef.early) return postDef.early
  const extraHunts = buildExtraHunts(world, player, dc, best, o, tanks)
  const shootGoals = planShootGoals(
    world,
    opts,
    o,
    player,
    tanks,
    goals,
    hunt,
    extraHunts,
    best,
    dc,
    shoot,
    defend,
    pickup,
    freezeOverride,
    hasSouthStrikeThreat,
    southWaveReturn,
    prevHopGoal,
  )
  if (shootGoals) return shootGoals
  goals.push(hunt)
  for (const g of extraHunts) goals.push(g)
  return goals
}

export { baseThreatTank, mergeBaseThreat, type BaseThreatOptions } from './goal-base-alert'

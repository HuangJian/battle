/**
 * contracts/goal.ts — Goal 计划与冰期契约（plan/rule-ai-module-refactor.plan.md §3.2 / P1）。
 *
 * 类型只住这里：GoalTokenLike / GoalMode / GoalPlan / GoalPlanInput / FreezePhase / FreezeReason。
 * 根 `types.ts` / `freeze.ts` 保留兼容重导出。
 */
import type { FreezePolicyOptions } from './options'
import type { Tank } from '../../../types'

export interface GoalTokenLike {
  type: number
  targetKind?: number // 0 none / 1 cell / 2 entity
  cell?: number // 0..624 (25×25)
  slot?: number // 实体槽（1..4 敌槽，按像素距离排序；只在注入时判身份）
  /** A1：`packMatchKey(tier, bonus, cell26)`；没有 ⇒ 退化成「注入时冻结格」。 */
  matchKey?: number
  /**
   * 目标集身份（同进程内稳定）：`huntRelaxMatch` 的「宽松匹配」只允许退化到
   * **携带 trackId 的本任务目标**（避免单目标场景抓错人）。缺省无 ⇒ 不退化。
   */
  trackId?: number
  /**
   * 目标集内排序权重（越大越先执行；缺省 0 = 按 canonical 序）。
   * 只给规则层做条件优先级用（如近处 freeze/bomb/fence 的 PICKUP 先于 DEFEND）；
   * 模型/标签目标不填 ⇒ 行为与旧版逐字节一致。
   */
  priority?: number
  /**
   * **目标层的时序元数据（执行器忽略）**：承诺/冷却到期拍（`world.frame` 口径）。
   *   · 出现在 SHOOT 上 = 站定射击的承诺期（`shootStand`）：到期前即使暂时没有火线也继续站；
   *   · 出现在非 SHOOT 上 = SHOOT 冷却期：到期前不再进入站定。
   * 由调用方原样回传（`opts.prev`），目标层据此维持跨注入的状态（不引入新状态源）。
   */
  untilFrame?: number
  /**
   * **目标层元数据（执行器忽略）**：这一段 `NAVIGATE` 是**狙击位小挪**——段尾预期不足时在
   * `shootHop` 格内换一个更值得站的位；到达后目标层直接按「已据守」续 SHOOT。
   * 依据：人类相邻 SHOOT 段换位格距 p50 4 格、段尾去向 NAV 20.2%（x202 201 局）。
   */
  stanceHop?: boolean
  /**
   * **精确落位**（用户口径 2026-12-21）：NAVIGATE/SHOOT 的位置目标要求坦克左上角格
   * 精确等于 `cell`（而不是 2×2 足迹「覆盖」该格），并像素对齐到 `cell*16` 后再据守。
   * 北向长火线的弹带横跨 col/col+1，落位偏 1 格/1 格边长都会把火线算歪（g23 龟缩位根因）。
   */
  exactCell?: boolean
  /**
   * **目标层元数据（执行器忽略）**：冷却只针对「刚退出的那个格」（25×25 顶点格号）而不是全图禁 SHOOT。
   * 配 `untilFrame` 使用：仅当想重新进入 `coolCell` 这个格时受冷却拦截，去其它格开/续 SHOOT 不受限；
   * 也可在非防守 PICKUP 上携带原 SHOOT 位作为「捡完道具后优先回原位」的记忆格。由 `opts.prev` 回传。
   */
  coolCell?: number
  /**
   * **目标层元数据（执行器忽略）**：本段据守位 `cell` 开始**到位据守**的拍（首个 `covered` 拍写入）。
   * 在途未覆盖据守格时不写（不拿走路时间消耗宽限/超时预算）；切到新 `cell` 时重置。
   * 避免用全局「距上次开火/命中」阈值在超时后每 12 拍重复触发换位（极限环）。
   */
  stanceSince?: number
  /** 目标层元数据（执行器忽略）：当前位置连续被敌方炮口覆盖的起始拍（`shootMuzzleExitTicks` 确认用）。 */
  muzzleSince?: number
  /** 目标层元数据（执行器忽略）：本位 `expect` 连续低于 `shootHoldMin` 的起始拍（`shootLowConfirmTicks` 确认用）。 */
  lowSince?: number
  /** 位置 SHOOT 站定对齐模式：1 = 已覆盖目标格时只校 x 弹带、不追 y 的 2px 微差（缺省无 = 旧双轴对齐）。 */
  posHoldAlign?: number
  /** 位置 SHOOT 在途开火模式：1 = 在途不被 `tryDirectFire` 提前 return 截停，交回 A* 路径跟随 + 顺路开火（缺省无 = 旧在途截停）。 */
  posHoldTransitFire?: number
  /** 目标层元数据（执行器用）：SHOOT 人类对齐 V3（`shootAlignV3`）产出的令牌（在途小挪 / 站定 SHOOT）。
   *  执行器据此放宽站定刚出 ±3px 时的像素回正，避免 SHOOT↔NAVIGATE 小挪互踢。缺省无 = 旧行为。 */
  alignV3?: boolean
  /**
   * **DEFEND 模式的 HUNT**（用户口径 2026-12-13）：目标集里有 DEFEND 标记时，为每个威胁车
   * 出的 HUNT 都带它。执行器据此把站位限制在「能打到它、且不比它更远离基地」的格子上
   * （`goal-defend.ts::defendStanceCell`）。缺省无 ⇒ 行为与旧版逐字节一致。
   */
  defend?: boolean
}

export type FreezePhase = 'early' | 'mid' | 'late'
export type FreezeReason = 'base' | 'engage' | 'pickup' | 'reposition' | 'none'

export type GoalMode = 'normal' | 'freeze' | 'endgame'

/** `planGoals` 的输出（P2 落地；P1 先固化契约）。 */
export interface GoalPlan {
  mode: GoalMode
  /** 已排序/去重/互斥。 */
  goals: GoalTokenLike[]
  signature: string
  reason: string
  /** 冰期兼容字段（GoalDispatcher 需要）：phase / detour 原样保留。 */
  phase?: FreezePhase
  detour?: { cell: number; itemId: number }
  /**
   * 目标层元数据：本拍选中的 DEFEND 高价值竞速承诺 PICKUP（携带 `untilFrame` 承诺窗口）。
   * 只供 `GoalFeed` 存入私有字段并在下次规划时经 `opts.prevRacePickup` 回传；**不进入 `goals` 数组**，
   * 避免 `pickShootPrev` 把非 SHOOT token 的 `untilFrame` 误当「SHOOT 站定冷却期」禁射。
   */
  racePickup?: GoalTokenLike
}

export interface GoalPlanInput {
  prev?: readonly GoalTokenLike[]
  /**
   * 被控制坦克（缺省 `world.player`）。P2 / 守卫调用目标层时传入自己那辆，
   * 目标选择（HUNT 距离、DEFEND 站位、SHOOT 选位）都以它为 self。
   */
  tank?: Tank | null
  /**
   * `auto`（缺省）：按 world.freezeTimer / 终局推断 normal/freeze/endgame；
   * `allHunt`：冰期全 HUNT（inferGoals freeze 分支显式传）；
   * `singlePrimary`：planFreezeGoals 兼容（GoalDispatcher / freeze-gap，含 thaw 期），
   * 必须配合 freezePolicy.mode，不得凭 freezeTimer 推断。
   */
  planner?: 'auto' | 'allHunt' | 'singlePrimary'
  freezePolicy?: FreezePolicyOptions
  skipEnemyIds?: ReadonlySet<number>
}

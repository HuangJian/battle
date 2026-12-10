/**
 * types.ts — `GoalController` 的目标/选项/统计类型与 goal type 枚举。
 *
 * 拆分自 `src/nn/goal-controller.ts`（2026-12-10，1580 行 → 模块化）。枚举值是与
 * `goal-set.ts` / 标签口径 / P1d 模型输出共用的对外契约，**数值不可改**。
 */

/** §3.3.1 的 type 枚举（与 `goal-set.ts` / 标签口径同源）。 */
export const GOAL_NONE = 0
export const GOAL_DEFEND = 1
/** P0 旧 5 类标签保留；P2/P3 不再产出。 */
export const GOAL_ATTACK = 2
export const GOAL_PICKUP = 3
export const GOAL_CARVE = 4
export const GOAL_NAVIGATE = 5
export const GOAL_HOLD = 6
/** 2026-12-08：与 P1d 模型输出对齐，SHOOT/HUNT 分开进执行器。 */
export const GOAL_SHOOT = 7
export const GOAL_HUNT = 8

/** §3.3.2 canonical 序：DEFEND > PICKUP > SHOOT > HUNT > ATTACK > CARVE > NAVIGATE（HOLD 最后）。 */
export const CANONICAL_ORDER: readonly number[] = [
  GOAL_DEFEND,
  GOAL_PICKUP,
  GOAL_SHOOT,
  GOAL_HUNT,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_NAVIGATE,
  GOAL_HOLD,
]

export interface GoalTokenLike {
  type: number
  targetKind?: number // 0 none / 1 cell / 2 entity
  cell?: number // 0..624 (25×25)
  slot?: number // 实体槽（1..4 敌槽，按像素距离排序；只在注入时判身份）
  /** A1：`packMatchKey(tier, bonus, cell26)`；没有 ⇒ 退化成「注入时冻结格」。 */
  matchKey?: number
}

export interface GoalControllerOptions {
  /** 重规划周期（拍）。缺省 30（引擎实测约 23 拍/格，10 拍重算太浪费）。 */
  replanEvery?: number
  /** 目标存活预算（拍）；超时即弹槽。0/缺省 = 不限。 */
  horizonTicks?: number
  /** A1 实体重锚（缺省 true）。`false` = 旧行为（目标格冻结），只用于 A/B。 */
  a1?: boolean
  /** G1 保命层（缺省 true）。`false` = 配对零点的「无 dodge」臂。 */
  dodge?: boolean
  /** A/B：SHOOT 也走 dodge（旧臂）。缺省 false = SHOOT 站定不闪避。 */
  dodgeShoot?: boolean
  /** SHOOT 空放枪门（缺省 `tuning.BLIND_MIN_PROB`；0 = 关）：无精确解时得分低于它就不开火。 */
  shootMinScore?: number
  /** 长提前量放行门（缺省 `tuning.LEAD_MIN_PROB` = 1）：`leadProbability` 低于它就不打。 */
  leadMinProb?: number
  /** 横穿时机模型（缺省 true；`false` 为旧臂）：预测敌人穿过当前射线，提前 ≤ `CROSS_WAIT_MAX_TICKS` 持火等待。 */
  crossWait?: boolean
  /**
   * 转向开火（2026-12-10 用户口径，缺省 false = 旧臂）：空间目标行进途中，
   * 侧面/背面火线出现大概率命中的敌人（或即将进入火线）时，转头开枪，
   * 保持到转向冷却结束再转回原方向继续该路目标。
   */
  turnFire?: boolean
  /** 转向开火的最低命中概率门（缺省 `tuning.TURNFIRE_MIN_PROB`）。 */
  turnFireMinProb?: number
  /**
   * 打完即收（A/B 臂，缺省 false）：侧/背一发出膛就请求回原路径方向，
   * 引擎在转向冷却内会把坦克 halt 到冷却结束 —— 漂移只有这一两拍的几像素。
   * 缺省 `false` = 保持侧/背朝向满 `TURNFIRE_HOLD_TICKS` 拍再转回（用户口径原文）。
   */
  turnFireRelease?: boolean
}

export interface GoalControllerStats {
  /** 总弹槽数 = completed + expired + unreachable（不变式，单测钉死）。 */
  switches: number
  /** 目标格进入 2×2 足迹 ⇒ 完成。 */
  completed: number
  /** `horizonTicks` 到期（缺省 0 = 不限，所以通常为 0）。 */
  expired: number
  /** A* 无路 / 看门狗判卡死 / 连续顶墙 / 目标本身非法。 */
  unreachable: number
  /** A1：连续失配达阈值 ⇒ valid=0 弹槽（实体目标**活着但找不到**：tier/bonus 不匹配或漂移超限）。 */
  invalid: number
  /** A1：跟踪中的敌人已死亡/消失 ⇒ 目标作废（SHOOT/HUNT 的「已经打死了」大体落在这一桶）。 */
  targetGone: number
  /** A1：成功重锚（每拍一次）的次数。 */
  reanchors: number
  /** A1：单拍没匹配到目标的次数（未达阈值也记）。 */
  mismatches: number
  /** A1：重锚时换到了另一个 tank id 的次数（matchKey 碰撞会暴露在这里）。 */
  idSwitches: number
  replans: number
  carves: number
  /** SHOOT/HUNT 真正开火的次数（不计入弹槽不变式）。 */
  shots: number
  /** 跟踪目标被命中的次数（hp 下降/非致命命中计数上升；现阶段 SHOOT/HUNT 的完成判据）。 */
  hits: number
  blockedShots: number
  /** 按 `lead.ts` 概率模型**提前量**开火的次数（不含当面命中 / 冻结目标）。 */
  leadShots: number
  /** 其中真正命中的次数（标定用：命中率 vs 估算概率）。 */
  leadHits: number
  /** 这些提前量射击的**估算概率之和**（与 `leadShots` 相除 = 平均预测概率）。 */
  leadProbSum: number
  /** G1：dodge-l0 覆盖移动方向的次数（不计入弹槽不变式）。 */
  dodges: number
  /** G1：覆盖类型（横移出弹道 / 沿弹道后退）。 */
  dodgePerp: number
  dodgeRetreat: number
  /** 诊断：本拍有目标但没走到开火裁决的次数（`!goalCell` / 重锚弹槽）。 */
  silentNoGoal: number
  /** 诊断：走到裁决但 SHOOT 没有开火（没有无砖方向）。 */
  silentNoLane: number
  /** 诊断：firing 置起的拍数 / 冷却就绪拍数。 */
  firingTicks: number
  readyTicks: number
  /** 横穿时机模型：为等交会点而主动持火的拍数。 */
  crossWaits: number
  /** 转向开火：侧面/背面转头射击的触发次数（不计入弹槽不变式）。 */
  turnFires: number
}

/** 空统计块（构造与 `reset()` 用同一份，别在别处手抄字段）。 */
export function emptyStats(): GoalControllerStats {
  return {
    switches: 0,
    completed: 0,
    expired: 0,
    unreachable: 0,
    invalid: 0,
    targetGone: 0,
    reanchors: 0,
    mismatches: 0,
    idSwitches: 0,
    replans: 0,
    carves: 0,
    shots: 0,
    hits: 0,
    blockedShots: 0,
    leadShots: 0,
    leadHits: 0,
    leadProbSum: 0,
    dodges: 0,
    dodgePerp: 0,
    dodgeRetreat: 0,
    silentNoGoal: 0,
    silentNoLane: 0,
    firingTicks: 0,
    readyTicks: 0,
    crossWaits: 0,
    turnFires: 0,
  }
}

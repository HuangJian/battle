/**
 * types.ts — `GoalController` 的目标/选项/统计类型与 goal type 枚举。
 *
 * 拆分自 `src/ai/rule.ts`（2026-12-10，1580 行 → 模块化）。枚举值是与
 * `goal-set.ts` / 标签口径 / P1d 模型输出共用的对外契约，**数值不可改**。
 */
import { CANONICAL_ORDER } from './contracts/goal-set'
import type { GoalTokenLike } from './contracts/goal'

export { CANONICAL_ORDER }
export type { GoalTokenLike }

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

/** 兼容聚合（定义在 `contracts/options.ts`：Executor / Combat / Navigation / Survival 分组）。 */
export type { GoalControllerOptions } from './contracts/options'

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
  /** 跟踪目标被命中的次数（hp 下降/非致命命中计数上升；不是完成判据——击杀才弹槽）。 */
  hits: number
  blockedShots: number
  /** `blockedShots` 的归因（2026-12-13，只统计「这一拍为什么没有射击解」）：
   *  · `noLane`：四向都不通（砖/钢/基地挡），连凿砖都够不着（`carve` 车道里也没敌车）；
   *  · `carve`：没有通的车道，但某一向只隔砖、砖后车道里有敌车（该凿火线）；
   *  · `noTarget`：有通的车道，但没有任何敌车落在这条车道带里；
   *  · `noSolution`：有通的车道、也有敌车在带里，但算不出拦截解（人类会直接压枪，这是对齐缺口）；
   *  · `baseBound`：四向都被「朝基地」排除（炮口对基地的方向永不开火）。 */
  blockedNoLane: number
  blockedCarve: number
  blockedNoTarget: number
  /** `blockedNoTarget` 的子集：朝向那条车道被砖挡（压枪想压也压不出去，得先转向）。 */
  blockedNoTargetFacingBlocked: number
  blockedNoSolution: number
  blockedBaseBound: number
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
  /** 空闲转向开放走廊（`shootIdleFace`）实际转向的次数。 */
  idleFaces: number
  /** 诊断：firing 置起的拍数 / 冷却就绪拍数。 */
  firingTicks: number
  readyTicks: number
  /** 横穿时机模型：为等交会点而主动持火的拍数。 */
  crossWaits: number
  /** 转向开火：侧面/背面转头射击的触发次数（不计入弹槽不变式）。 */
  turnFires: number
  /** 动态威胁门：因「目的地与敌弹时间对齐」而停拍的次数。 */
  stepHolds: number
  /** 一步横向脱离火线：改步的次数。 */
  laneSteps: number
  /** 进火线前等安全窗口：停拍的次数。 */
  laneWaits: number
  /** 为站定而先走进掩体的一步次数（`coverStop`）。 */
  coverSteps: number
  /** 横扫脱离弹道（`huntEvade`）：横移改步的次数（在飞敌弹触发）。 */
  evades: number
  /** 枪口预判（`huntEvadeMuzzle`）：横移改步的次数（敌方即将开火触发）。 */
  muzzleEvades: number
  /** 封路站位（`baseSeal`）：选中的站位落在「裸奔弹道」上的次数。 */
  seals: number
  /** 封路覆盖：为封路改步的次数。 */
  sealSteps: number
  /** 封路覆盖：已经在弹道上、停住守位的拍数。 */
  sealHolds: number
  /** HUNT 火线覆盖局部搜索（`huntLocalCover`）：做出的动作次数 / 其中选「停」的次数。 */
  localCoverPicks: number
  localCoverStill: number
  /** 基地急救（`baseRescue`）：插队次数。 */
  baseRescues: number
  /** HUNT 像素对齐（`huntPixelAlign`）：对齐微移的次数。 */
  alignSteps: number
  /** HUNT 进线时机门（`huntLaneGate`）：停拍次数。 */
  huntLaneHolds: number
  /** HUNT 站位时间锁（`huntStanceLock`）：命中锁定的拍数。 */
  stanceLocks: number
  /** 诊断：SHOOT 目标在执行的拍数（站位等待 + 开火）。 */
  shootTicks: number
  /** 诊断：其中「没有可打方向、原地停住」的拍数。 */
  shootIdleTicks: number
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
    blockedNoLane: 0,
    blockedCarve: 0,
    blockedNoTarget: 0,
    blockedNoTargetFacingBlocked: 0,
    blockedNoSolution: 0,
    blockedBaseBound: 0,
    leadShots: 0,
    leadHits: 0,
    leadProbSum: 0,
    dodges: 0,
    dodgePerp: 0,
    dodgeRetreat: 0,
    silentNoGoal: 0,
    silentNoLane: 0,
    idleFaces: 0,
    firingTicks: 0,
    readyTicks: 0,
    crossWaits: 0,
    turnFires: 0,
    stepHolds: 0,
    laneSteps: 0,
    laneWaits: 0,
    coverSteps: 0,
    evades: 0,
    muzzleEvades: 0,
    seals: 0,
    sealSteps: 0,
    sealHolds: 0,
    localCoverPicks: 0,
    localCoverStill: 0,
    baseRescues: 0,
    alignSteps: 0,
    huntLaneHolds: 0,
    stanceLocks: 0,
    shootTicks: 0,
    shootIdleTicks: 0,
  }
}

/**
 * panel.ts — Rule AI 的「交付版缺省」预设（游戏模式与评估面板共用一份）。
 *
 * 背景：Rule AI 的调优读数都出自 headless 面板（`tools/sim/human-replay/auto-goal-game-run.ts`
 * 的 `makeCtl` / `defaultGameTask`），评估臂（`tools/sim/export-eval-game.ts`）手抄了一份
 * 「面板缺省」。游戏内的躺赢 / 督战 / 守卫如果再用另一套默认，就会出现
 * 「同一份 Rule AI，游戏里比评测里弱」的口径分裂。这里把那份交付版缺级收敛为唯一来源：
 *
 *   · `PANEL_EXECUTOR_OPTIONS` —— 执行器选项（`buildRuleController` 的静态部分）；
 *   · `PANEL_GOAL_OPTIONS`     —— 目标层选项（`ruleGoalOptions` 的静态部分）；
 *   · `PANEL_EVERY`            —— 目标重算周期（拍），与面板 `--every` 缺省一致。
 *
 * 工具侧仍保留 A/B 环境变量覆盖（`RULE_*`）与任务字段，它们叠在本预设之上。
 */
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from './contracts/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from './predict/threat'
import type { GoalControllerOptions, AutoGoalOptions } from './contracts/options'

/** 目标重算周期（拍），与整局面板 `auto-goal-game.ts` 的缺省 `--every 12` 同口径。 */
export const PANEL_EVERY = 12

/**
 * 面板缺省的执行器配置。原先是 `tools/sim/export-eval-game.ts::buildRuleController`
 * 与 `auto-goal-game-run.ts::makeCtl` 的两份手抄；游戏模式（躺赢/督战/守卫）用同一份，
 * 避免「评测强、游戏弱」。A/B 旋钮不在这里（由各调用方按 env/task 叠加）。
 */
export const PANEL_EXECUTOR_OPTIONS: GoalControllerOptions = {
  replanEvery: 30,
  stallAbandonTicks: 0,
  dodge: false,
  shootMinScore: BLIND_MIN_PROB,
  shootIdleClose: 0,
  leadMinProb: LEAD_MIN_PROB,
  crossWait: true,
  turnFire: true,
  turnFireRelease: false,
  threatAvoid: true,
  threatLanePenalty: THREAT_LANE_PENALTY,
  threatLaneCells: THREAT_LANE_MAX_CELLS,
  threatHold: false,
  threatStep: true,
  stopFire: false,
  holdFire: true,
  turnDefer: true,
  holdFireSafe: false,
  holdFireSlackExit: false,
  holdFireOpen: false,
  fireStep: true,
  fireStepToward: true,
  laneStep: false,
  laneWait: false,
  coverStop: false,
  laneTiming: false,
  routeClear: false,
  fireRoute: true,
  coverRoute: false,
  slackCombat: true,
  breachFire: false,
  huntLoose: false,
  // 站位粘滞（缺省开，细化版）：与 `auto-goal-game-run.ts::makeCtl` 同步。
  huntStanceStick: true,
  baseFlatFace: 0,
  stanceHold: 0,
  stanceHoldRange: 0,
  huntAnyTarget: true,
  threatStepHunt: false,
  muzzleGate: false,
  muzzleGateTicks: 12,
  huntRelaxMatch: true,
  huntSafeStance: false,
  huntEscort: false,
  blockAim: false,
  faceWaitBreak: false,
  opfireHunt: false,
  huntNearStance: true,
  huntStanceMax: 0,
  huntSoloTune: true,
  huntEvade: true,
  // SHOOT V3 在途小挪（NAVIGATE+stanceHop）按 SHOOT 同口径放行在飞弹闪避（2026-12-25）：
  // V3 换令牌时补了 hopShootFire 却漏了 evadeProposal ⇒ hop 在途 evades=0、非致命受击 1.09/1k 最高；
  // 补回后满池 1839（+20）、beHit 1669→1427（−14.5%）、命尽输 53→31、命中率 73.64%→73.89%。
  // 只作用于 stanceHop 令牌（守卫/旧 SHOOT 不产 stanceHop），守卫 golden 不变。
  hopEvade: true,
  huntBaseFallback: true,
  huntIceCommit: true,
}

/**
 * 面板缺省的目标层参数（`auto-goal-game.ts` 的 parseArgs 缺省 = 当前交付版）：
 * 顺路拾取开（8/6/16/6）、SHOOT 开（敌车目标 + 同目标 HUNT 副槽、命中 ≤12 拍）、
 * `nearBaseDist` 16、`closeBonus` 6、`defendDist` 8、`ringDanger` 2、`stick` 0。
 */
export const PANEL_GOAL_OPTIONS: AutoGoalOptions = {
  pickupRadius: 8,
  pickupFirstRadius: 6,
  pickupWide: 16,
  pickupDetour: 6,
  // SHOOT = 位置据守狙击（用户口径 2026-12-13 / 2026-12-24 恢复交付自跑位置 SHOOT）：
  // 守卫不参与本次修复（`PANEL_GUARD_GOAL_OPTIONS` 原样快照，保证 freeze golden 逐字节不变）。
  shoot: true,
  shootStand: true,
  shootMode: 'spot',
  // DEFEND 期高价值道具竞速必捡（全 DEFEND_VALUE_PICKUPS，带承诺窗口锁存）：只进玩家自跑目标层。
  defendHighRace: true,
  shootWithHunt: false,
  shootMaxHitTicks: 12,
  shootAlignTakeoverOnly: false,
  shootAfterTick: 0,
  shootPressureMax: 0.2,
  shootPressureBand: 16,
  shootEndgameOff: 0,
  shootStandMaxBase: 20,
  shootQuietBase: 16,
  shootEntryClearBase: 0,
  shootCooldown: 90,
  shootCooldownRadius: 1,
  shootDuel: false,
  shootMuzzleExitTicks: 24,
  shootLowConfirmTicks: 48,
  shootNoSouthPull: true,
  shootReentry: false,
  shootEntryNoLine: true,
  shootEntryNorthClear: false,
  shootEntryPick: true,
  shootPickNeedLine: false,
  shootEntryWalk: 4,
  shootLosPick: true,
  shootLosLeadTicks: 45,
  shootLosLeadW: 1,
  shootPickMinExpect: 1,
  shootPickMinScore: 0.2,
  shootHorizon: 120,
  shootExpectMin: 1,
  shootHoldMin: 0.8,
  shootHoldHorizon: 240,
  shootMaxTicks: 0,
  shootStaleTicks: 120,
  shootStaleByHit: false,
  shootStaleMaxEnemies: 999,
  shootExitDrainHorizon: 0,
  // SHOOT 人类对齐 V3 定稿（2026-12-26）：取消「敌车逼近基地 24 格就提前撤 SHOOT」——人类 SHOOT 段
  // 不会因远处敌车接近基地就断段（对齐实测：V3 口径 SHOOT 占拍 22.1% 对人类 23.2%、段 p50/p90
  // 119/326 对 99/349、碎片 16.6% 对 11.4%、每百拍 枪 1.45/中 1.06/杀 0.34 对 1.84/0.98/0.36）。
  shootExitPreBase: 0,
  shootEntryMinHp: 100,
  shootEntryMaxRow: 23,
  shootPostDefMinHp: 50,
  shootSnipeStepW: 0.25,
  shootSnipeNorthW: 0.3,
  shootSnipeCorridorW: 0.4,
  shootBrickNorthVal: 0.45,
  shootRelocateWalk: 4,
  shootRelocateMargin: 0.6,
  shootStancePreferW: 0.3,
  shootEntryMinBase: 5,
  shootGraceTicks: 60,
  shootShieldCampExit: false,
  // SHOOT 人类对齐 V3（`shootAlignV3`）：SHOOT 位未到位（±4px）只发 `NAVIGATE`+`stanceHop`+`exactCell`
  // 在途小挪、到位才发位置 `GOAL_SHOOT`；据守预期 = max(LOS, 240 拍走廊预期)；执行器对 V3 令牌
  // 做 x/y 像素回正 + hop 在途开火。基线与对齐口径见 `docs/rule-ai-decisions.md` 末节
  // 「2026-12-25 SHOOT 人类对齐 V3 验收基线、站位审计口径与阶段②否决清单」。
  shootAlignV3: 1,
  defendLos: true,
  nearBaseDist: 16,
  closeRadius: 5,
  closeBonus: 6,
  defendDist: 8,
  ringDanger: 2,
  stick: 0,
  opening: false,
  // 残血回防（与面板 `defaultGameTask` 同步）。
  lowHpRetreat: 75,
}

/**
 * 守卫专用旧目标层快照（`PANEL_GOAL_OPTIONS` 2026-12-24 改位置 SHOOT 前的原值）：
 * 守卫不参与本次玩家 SHOOT 修复，保持守卫 `inferGoals` 输入逐字节不变 ⇒ God det freeze golden 不变。
 */
export const PANEL_GUARD_GOAL_OPTIONS: AutoGoalOptions = {
  pickupRadius: 8,
  pickupFirstRadius: 6,
  pickupWide: 16,
  pickupDetour: 6,
  shoot: true,
  shootMode: 'enemy',
  shootWithHunt: true,
  shootMaxHitTicks: 12,
  // 对齐臂默认（非接管上下文由 `shootAlignTakeoverOnly` 回落旧口径，行为不变）。
  shootAfterTick: 0,
  shootPressureMax: 0,
  shootEndgameOff: 4,
  shootStandMaxBase: 40,
  shootExitPreBase: 20,
  shootEntryPick: true,
  shootEntryMinHp: 200,
  shootEntryMaxRow: 23,
  shootPostDefMinHp: 50,
  shootPickGateW: 0,
  shootPickBaseW: 0,
  shootPickNearW: 0,
  shootPickStepW: 2.5,
  shootStaleTicks: 60,
  shootStaleByHit: true,
  shootAlignTakeoverOnly: true,
  defendLos: true,
  nearBaseDist: 16,
  closeRadius: 5,
  closeBonus: 6,
  defendDist: 8,
  ringDanger: 2,
  stick: 0,
  opening: false,
  // 残血回防（与面板 `defaultGameTask` 同步）。
  lowHpRetreat: 75,
}

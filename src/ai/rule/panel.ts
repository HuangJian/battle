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

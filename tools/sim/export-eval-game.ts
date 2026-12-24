import type { StageData } from '../../src/types'
/**
 * export-eval-game.ts — 干净评估：固定语料贪心单局 runner（RL checkpoint 实力评分）。
 *
 * 为什么是独立文件而不是给 export-rl-rollout.ts 加 --greedy：
 *   codeHash 红线（plan/distributed-rollup v3.3 M4）覆盖 `src/nn/**` +
 *   `tools/sim/export-rl-rollout.ts`，trainer 与 agent 逐字节一致才准入 rollout。
 *   动采集脚本会让全部远程节点在同步代码前被剔除（rollout 塌缩成本机）。
 *
 * 与训练 rollout 的语义差异（有意为之）：
 *   - 动作 = 掩码 argmax（无探索噪声）；整局零随机决策 → 同 (权重, 关, seed) 逐 tick 确定。
 *   - 只写 `_eval_report.json`（outcome/ticks/win/cleared/score/dims/scorable +
 *     T0.4 顶层：enemyTotal/playerDeaths/playerShots/playerLevel/cellsVisited/
 *     firstKillTick/stuckTicks/puSpawn{5}/puGot{4}），不产 trajectory shards。
 *   - 报告同时携带 `playerHits`（player_hit 事件数：死亡 + 星盾消耗）与
 *     `playerDamageTaken`（player_damage 非致命扣血累计）——与 export-rl-rollout
 *     telemetry 同语义（评估报告 schema 变更，dist 哈希集节点须随新代码同步）。
 *   - 打分 = 纯 v7（V7_SCORE_CONFIG 原值，不做 F3 门控、不败局带剔 lives）
 *     ——与 God-AI 全部基线可比（评估口径 godai-score.ts 保持不动）。
 *   - `cleared` = 全歼率口径（方案 §2.1「全歼率」门）：敌人全灭即算，不受 BONUS TIME
 *     窗口截断影响。分布式 eval 的门判定与巡检必须读它（P0-1/§15）。
 *
 * codeHash：2026-08-31 起本文件入 dist 哈希集（common/distribution.py + sampler-agent.ts 双语）——
 * 评估报告 schema 一旦变更（如 cleared），节点必须随新代码同步，否则本地/节点混合数据
 * 不可比。早先"不在哈希集内，旧 agent 忽略 eval 任务"的灰度说明已过时。
 *
 * 口径同步契约：telemetry 采样节拍/事件判据/维度定义复制自 export-rl-rollout.ts
 * （其本身逐字段对齐 simulation-runner.ts）。若打分口径变更，三个文件须双侧同步，
 * 否则跨版本比较失效。
 *
 * Usage:
 *   bun tools/sim/export-eval-game.ts --weights <weights.json> \
 *       --stage 7 --seed 860001 --difficulty hard --max-ticks 12000 \
 *       --wver <sha> [--node-label self] --out <gameDir>
 *       [--replay <dir>]   # 可选：整局输入录制成 <dir>/<canonical>.replay（评估语义零变化）
 *
 * Policy（--policy）：nn / nn-goal / god / goal[-god] / intent-exec / hier-option[-residual]
 *   / option-low / intent-oracle / **rule**（Rule AI 目标层 + 执行器，无权重，面板同口径）。
 */
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { allEnemiesCleared } from '../../src/game/SimulationEffects'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { isArenaId, resolveArenaStage, arenaLevelOfId } from '../../src/nn/arena-ladder'
import { decodeStageGrid } from '../../src/nn/config-stage'
// 归因探针的「能不能赶到」判据：路径代价场（含砖 5 拍/格、钢不可通行），
// 曼哈顿格距跨关不可比（同一格数在砖墙密集图里要走 3–5 倍时间）。
import { buildEtaField, etaAt, ETA_UNREACHABLE } from '../../src/nn/eta-field'
import { START_LIVES, ENEMIES_PER_STAGE, BASE_POS, CELL, GRID, TANK } from '../../src/constants'
import { type Direction, TICK_MS } from '../../src/constants'
import { InputRecorder } from '../../src/replay/InputRecorder'
import { buildReplayFilename, serializeReplayFile } from '../../src/replay/file'
import type { ReplayType } from '../../src/replay/types'
import {
  ObsEncoder,
  computeMasks,
  restrictAdvanceMask,
  OBS_CHANNELS,
  BOARD,
} from '../../src/nn/obs-encoder'
import { buildModelFromText } from '../../src/nn/infer'
import { consumesTargetMode, evalSpecFingerprint } from './eval-spec'
import { courseStagesOf, parseCourseJsonc } from './eval-course-ckpt'
import {
  brickAheadWithin,
  brickBlocksAdvance,
  leadMissShot,
  steelOnlyShot,
  turnWillCommit,
  uselessShot,
  usefulFire,
} from '../../src/nn/inference-rules'
import { decodeMove } from '../../src/nn/action-space'
import { decodeMove4, MOVE4_DECODE } from '../../src/nn/action-space-v6'
import { OpeningController, type OpeningTraceEvent } from '../../src/nn/opening-controller'
import { encodeOpeningAction } from '../../src/nn/opening-input'
import {
  centralBrickCells,
  countCoachCentralBreach,
  evaluateCorridor,
} from '../../src/nn/opening-corridor'
import { RING_CELLS } from '../../src/utils/base-ring'
import { computePlayer2SpawnCol } from '../../src/utils/helpers'
import {
  BASE_INTRUDER_CELLS,
  corridorCells,
  nearestPickupCenter,
} from '../../src/nn/danger-metrics'
import { featuresEngine } from '../../src/nn/conv/conv'
import { GoalExecutor } from '../../src/nn/goal-executor'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS } from '../../src/ai/GodAIInput'
import { GoalController } from '../../src/ai/rule/controller'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import type { GoalTokenLike } from '../../src/ai/rule/types'
import { HOLD_REINJECT_TICKS } from '../../src/ai/rule/tuning'
import { PANEL_EVERY, PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import type { InputLike } from '../../src/game/Input'
import type { GameEvent } from '../../src/types'
import { IntentExecutor } from '../../src/nn/intent-executor'
import { IntentOracleProbe } from '../../src/nn/intent-oracle-probe'
import { INTENT_IDS, type IntentId } from '../../src/ai/intent/vocab'
import { HierOptionExecutor, type OptionTelemetry } from '../../src/nn/hier-option-executor'
import {
  HierOptionResidualExecutor,
  type ResidualMode,
} from '../../src/nn/hier-option-residual-executor'
import { OptionLowExecutor } from '../../src/nn/option-low-executor'
import type { OptionTargetMode } from '../../src/ai/intent/options'
import { GoalSteering, goalMoveBias } from '../../src/nn/goal-mask'
import {
  DANGER_HP_THRESHOLD,
  DMG_FIRST_WINDOW_TICKS,
  NEAR_ENEMY_BAND_PX,
  alignedEnemyCount,
  cornerWeightTick,
  createHotLaneWindow,
  damageClusterStats,
  enclWeightTick,
  hotLaneOpenFromTank,
  hotLaneTick,
  enemyBulletLaneWeightTick,
  exposureExempt,
  inThreatLane,
  windowKind,
  nearSqWeightTick,
  nearestEnemyDistPx,
  nearestPickupDist,
  playerHpRatio,
  sampleBasePressure,
  threatLaneExempt,
  isWallPressTick,
} from '../../src/nn/danger-metrics'
import { bulletHitsBaseOrRing, threatSplit, type ThreatSplit } from '../../src/ai/god/ThreatBudget'
import { createShieldWindow } from '../../src/nn/shield-window'
import {
  registerEnemyAimShot,
  registerPlayerAimShot,
  takeAimShot,
  type AimShotRec,
  type AimShotTable,
} from './aim-shot-registry'
import type { Bullet } from '../../src/types'
import {
  HIT_BACK,
  HIT_FAR,
  HIT_SIDE,
  centerCellKey,
  classifyHit,
  fireOriginCellKey,
  keyCol,
  keyRow,
} from '../../src/nn/hit-geometry'
import {
  DEFAULT_DECISION_K,
  createDecisionGateConfig,
  createDecisionGateState,
  decisionDue,
  decisionReadout,
  type DecisionReadout,
} from '../../src/nn/decision-gate'
import { RNG } from '../../src/utils/RNG'
import { writeFileSync, mkdirSync, readFileSync } from 'fs'
import { scoreRun, V7_SCORE_CONFIG, type DimensionKey } from '../eval/godai-score'

import type { RunTelemetry, SimOutcome } from './simulation-runner'
import type { Tank, TankKind } from '../../src/types'
import type { GodGuardBrain } from '../../src/game/Input'

// ---- Phase 0 逐敌种画像 census（2026-09-15，plan/x3-power-followup T3）----
//
// 只服务于**离线诊断**（分敌种命中/击杀 + killer-kind + 首杀/首命中 + 击杀顺序 +
// 曝光归一化分母）。刻意只住本文件：`export-rl-rollout.ts` 是训练采集热路径
// （codeHash 哈希集内、跑百万局），未随动；两文件的既有 telemetry 字段仍保持
// 逐字段同语义（本 census 是**新增只读观测**，不改变任何已有字段的算法）。
/** 敌车 kind 的固定顺序 = 三个计数的索引契约（玩家不入列）。 */
export const ENEMY_KIND_ORDER = ['basic', 'fast', 'power', 'armor'] as const

/** kind → ENEMY_KIND_ORDER 下标；非敌车 kind 返回 -1（零分配热路径）。 */
function enemyKindIndex(kind: string): number {
  switch (kind) {
    case 'basic':
      return 0
    case 'fast':
      return 1
    case 'power':
      return 2
    case 'armor':
      return 3
    default:
      return -1
  }
}
import { buildPack, serviceElapsedSec } from './pack-container'
import { runServe } from './serve-loop'

const MAX_TICKS = 36000
const TELEMETRY_SAMPLE_TICKS = 6
// BASE_PRESSURE_RADIUS / sampleBasePressure 的定义已搬进 `src/nn/danger-metrics.ts`
// （obs-v5 P3：观测侧与 telemetry 必须同一份公式）。

/** 受控输入：与 export-rl-rollout.ScriptedInput 同实现（B案：0 = STOP，1..4 = 方向）。 */
/**
 * opening 接管包装（2026-12-03）：controller 生效期间用它的动作，但**基座策略照常
 * `getMoveDirection`/`isFiring`** —— 否则 option 线的 replan 相位与 telemetry 会断，
 * 开局段之后的轨迹与「不接管」不可比。
 *
 * 为什么需要它：原实现的接管是 `scripted.setAction(...)`，而 `ai = exec ?? scripted`
 * —— 只要 exec 存在（hier-option / intent 等），scripted 的动作就**从未被消费**
 * ⇒ opening 对 option 线完全无效（`openingWanted` 里还有一道 `policy === 'nn'`）。
 */
class OpeningOverride implements InputLike {
  constructor(
    private readonly base: InputLike,
    private readonly scripted: ScriptedInput,
    private readonly active: () => boolean,
    /**
     * 方案 C（2026-12-03）：只接管**移动**，开火仍由基座策略决定。
     *
     * 动机（§208）：opening 转负不是「拆错墙」，是「149–782 拍完全不控玩家」的纯成本。
     * 只接管移动 ⇒ 拆墙期间仍在打敌人，代价应显著下降。
     */
    private readonly moveOnly = false,
  ) {
    this.guardControl = (base as { guardControl?: 'rule' | 'god' }).guardControl
  }

  /**
   * 守卫驾驶透传（2026-12-23）：远程 god 局里基座是 GodAIInput，但被本包装包住；
   * 若不透传 `guardControl/createGuardBrain`，SimulationEnemies 会退回 Rule AI 守卫，
   * 与本地 `runSimulation`（直接拿 GodAIInput）不再对账。
   */
  readonly guardControl: 'rule' | 'god' | undefined

  createGuardBrain(tank: Tank): GodGuardBrain {
    const b = this.base as { createGuardBrain?: (t: Tank) => GodGuardBrain }
    if (!b.createGuardBrain)
      throw new Error('OpeningOverride.createGuardBrain: base input has no factory')
    // 经 base 调用以保留 `this`（GodAIInput 方法体引用 this.world）。
    return b.createGuardBrain(tank)
  }

  getMoveDirection(): Direction | null {
    const b = this.base.getMoveDirection()
    return this.active() ? this.scripted.getMoveDirection() : b
  }

  isFiring(): boolean {
    const b = this.base.isFiring()
    if (this.moveOnly) return b
    return this.active() ? this.scripted.isFiring() : b
  }

  /**
   * 只读窥视（InputRecorder 用）：不得触发基座 GoalController 的惰性 refresh。
   * 缺了下面两个方法时，录制器会回退到 getMoveDirection()/isFiring()，在
   * Simulation 没读输入的拍（死亡/出生保护）提前刷新决策态，改变后续轨迹
   * （S34 seed 43895740：带 --replay 得 clear@6501，真实规则局 gameover@6241）。
   */
  peekMoveDirection(): Direction | null {
    const p = this.base as { peekMoveDirection?: () => Direction | null }
    const b =
      typeof p.peekMoveDirection === 'function'
        ? p.peekMoveDirection()
        : this.base.getMoveDirection()
    return this.active() ? this.scripted.getMoveDirection() : b
  }

  peekFiring(): boolean {
    const p = this.base as { peekFiring?: () => boolean }
    const b = typeof p.peekFiring === 'function' ? p.peekFiring() : this.base.isFiring()
    if (this.moveOnly) return b
    return this.active() ? this.scripted.isFiring() : b
  }

  isHolding(): boolean {
    const b = this.base.isHolding?.() ?? false
    return this.active() ? this.scripted.isHolding() : b
  }

  isFireBeforeTurn(): boolean {
    const b = this.base.isFireBeforeTurn?.() ?? false
    if (this.moveOnly) return b
    return this.active() ? this.scripted.isFireBeforeTurn() : b
  }

  wasItemPressed(kind: 'guard' | 'frenzy' | 'rewind'): boolean {
    return this.base.wasItemPressed?.(kind) ?? false
  }

  endFrame(): void {
    this.base.endFrame?.()
    this.scripted.endFrame?.()
  }

  reset(): void {
    this.base.reset?.()
  }
}

class ScriptedInput {
  moveDir: Direction | null = null
  firing = false
  /** B1 v6（hold 头）：turn-only，不前进。legacy 恒 false。 */
  hold = false
  /** B1 v6（fire 头 3 值）：1 = 先打再走。legacy 恒 false。 */
  fireBefore = false
  private readonly v6: boolean

  constructor(v6 = false) {
    this.v6 = v6
  }

  setAction(move: number, fire: number, hold = 0): void {
    // v6 的 move 是 0..3（up/down/left/right，**没有 STOP 类**）；legacy 是 0..4（0=STOP）。
    this.moveDir = this.v6 ? decodeMove4(move) : decodeMove(move)
    this.hold = this.v6 && hold === 1
    this.fireBefore = this.v6 && fire === 1
    // Fire head v3 is 0/1/2 (1 = before turn, 2 = after turn): both are a
    // shot. `=== 1` would silently drop the 2 class once B1 lands.
    this.firing = fire !== 0
  }

  getMoveDirection(): Direction | null {
    return this.moveDir
  }

  isFiring(): boolean {
    return this.firing
  }
  // legacy 时 `usesHoldFire3()` 返回 false ⇒ `SimulationPlayer` 走 legacy 分支。
  isHolding(): boolean {
    return this.hold
  }
  isFireBeforeTurn(): boolean {
    return this.fireBefore
  }
  usesHoldFire3(): boolean {
    return this.v6
  }
  wasItemPressed(): false {
    return false
  }

  endFrame(): void {
    // no per-tick pulses in v2
  }

  reset(): void {
    this.moveDir = null
    this.firing = false
    this.hold = false
    this.fireBefore = false
  }
}

/**
 * 消融探针的 extra 分组（**半开区间**，与 `POLICY_EXTRA_NAMES` 序一致）。
 * 只在 `--ablate-extra <name,...>` 时使用：逐组清零后重跑前向，测「策略到底读不读这族」。
 */
// 诊断探针开关（CLI 在 `main` 里写；默认关 ⇒ 行为与报告 schema 逐字节不变）。
let probeFlag = false
let holdFallback = false
/** 顶钢空枪门（默认关；`--skip-steel-only-shots` 打开。只用于评估/部署推理，
 *  训练链 export-rl-rollout / export-dagger-beta 不得打开）。 */
let skipSteelOnlyShots = false
/** 拆砖免绕路（默认关；`--break-bricks-on-path` 打开。只用于评估/部署推理，
 *  训练链不得打开）：所选方向被砖挡/2 格内有砖且策略没开火时强制拆墙。 */
let breakBricksOnPath = false
/**
 * Hybrid opening policy wrapper（默认关；`--opening-connect` 打开）。
 * 与训练 rollout 共用 `OpeningController`；`inference_rules` 仍是 eval/deploy-only，
 * 本开关是 policy wrapper，训练链也认。bare 报告逐字节不变（只在开启时加 `opening` 段）。
 */
let openingConnect = false
/** 条件接管：只对 strict `evaluateCorridor` 判不连通的关启用（A/B 归因臂）。 */
let openingAll = process.env.OPENING_ALL === '1'
/** 关闭出袋（A/B 归因臂）：仍开挖通道，但 handoff 前不把坦克推到通道中点。 */
let openingNoExit = process.env.OPENING_NO_EXIT === '1'
/** 方案 C（2026-12-03）：opening 只接管移动，开火由基座策略决定。 */
let openingMoveOnly = process.env.OPENING_MOVE_ONLY === '1'
/**
 * 方案 A（2026-12-03）：**按需接管** —— 只有玩家连续 N 拍零位移时才借 controller 的动作。
 * 0 = 关闭（缺省，行为与旧实现一致）。动机见 §208：opening 的代价是「纯占用开局」。
 */
let openingStuckTicks = 0
interface OpeningReport {
  activeTicks: number
  bricksBroken: number
  p1p2Connected: boolean
  enemyConnected: boolean
  corridorBand: string | null
  corridorLength: number
  corridorRelaxed: boolean
  exitPocketDone: boolean
  exitPocketTicks: number
  abortReason: string | null
  baseRingBreach: number
  centralBreachCells: number
  hardConstraintOk: boolean
  /** plan/opening-null-move：move=null tick 的诊断（additive）。 */
  nullTicks: number
  nullTurned: number
  nullTurnedUp: number
  nullMoved: number
}
let openingReport: OpeningReport | null = null

/**
 * 卡住归因（诊断，2026-12-03，§211 的直接延伸）：**连续零位移 ≥ N 拍**时落一条记录，
 * 带上「那一刻的决策上下文」（槽 / optionCmd 目标 / 方向 / 前方阻挡 / 空余方向数）。
 *
 * 动机：§211 量到策略 115/700 局触发（这些局基线胜率 62.6%，比全体低 12.8pp），
 * 教师只有 16/700 且全胜 ⇒ 「零位移」是策略特有的病灶。要知道**为什么**不动，
 * 必须把物理原因（撞墙/被车挡/被围死/转向冷却）与决策原因（选了哪个槽、命令指向谁）
 * 同时记下来 —— 只看 `moving=false` 分不出「无路可走」与「以为有路」。
 *
 * 只读：不改行为（`STUCK_TRACE` 未开时零分配、零 I/O）。
 */
const STUCK_TRACE_ON = process.env.STUCK_TRACE === '1'
/** 调试打印（env 只读一次：进程启动后不再变化，与 STUCK_TRACE 同纪律）。 */
const EVAL_DEBUG = process.env.EVAL_DEBUG
/**
 * 转向纪律（2026-12-03，§212）：不请求必然被冷却回退的转向（换成沿旧轴前进）。
 * env 开关只用于本机 A/B；胜出后才进 CLI/训练链（与 `--opening-*` 的落地顺序一致）。
 */
const TURN_DISCIPLINE = process.env.TURN_DISCIPLINE === '1'
/** 转向去抖 N（2026-12-03，§212）：新方向需连续 N 拍才生效。0 = 关。 */
const TURN_HYSTERESIS = Number(process.env.TURN_HYSTERESIS ?? 0) || 0
/** 调试环：给每条卡住记录附 45 拍逐拍序列（只在本机小样本用）。 */
const STUCK_RING = process.env.STUCK_RING === '1'
const STUCK_TRACE_MIN = Number(process.env.STUCK_TRACE_MIN ?? 10) || 10
const STUCK_TRACE_DIR = process.env.STUCK_TRACE_DIR ?? 'tmp/stuck-trace'
/**
 * 窗口级 `targetMode` 规则（P′-6.0，2026-12-03）：把「打威胁者 / 打最近者」从全局常量
 * 改成逐 replan 二选一。缺省 `always` = 沿用 `--target-mode`，逐字节不变。
 *
 * 为什么是 env 而不是 CLI：与 `TURN_DISCIPLINE` 同一落地顺序 —— 本机 A/B 先行，
 * 只有胜出才进 CLI/训练链（避免给四层透传加一个可能立刻作废的旗标）。
 * 非法值 fail-closed（exit 2），不静默回落。
 */
const TARGET_MODE_RULE_RAW = process.env.TARGET_MODE_RULE ?? 'always'
const TARGET_MODE_RULES = [
  'always',
  'defense-iff-threatened',
  'nearest-iff-threatened',
  'defense-iff-ring',
] as const
if (!(TARGET_MODE_RULES as readonly string[]).includes(TARGET_MODE_RULE_RAW)) {
  console.error(
    `[export-eval-game] TARGET_MODE_RULE 非法（${TARGET_MODE_RULE_RAW}；只认 ${TARGET_MODE_RULES.join('|')}）`,
  )
  process.exit(2)
}
const TARGET_MODE_RULE = TARGET_MODE_RULE_RAW as (typeof TARGET_MODE_RULES)[number]

/** 一条「进入卡住」记录（阈值那一拍的状态快照 + 该次卡住的总长度）。 */
interface StuckRecord {
  tick: number
  runLen: number
  col: number
  row: number
  dir: string
  prevDir: string | null
  lastActionDir: string | null
  /** 前方（当前朝向）阻挡类型：wall / tank / bound / free（复用 probe 判据）。 */
  front: string
  /** 四个方向里「1px 推进畅通」的个数（0 = 被围死；≥1 = 有路但没走）。 */
  freeDirs: number
  /** 当前承诺槽 id（未承诺 = '?'）。 */
  slot: string
  cmd: ReturnType<HierOptionExecutor['optionCmdSnapshot']> | null
  /** 决策现场：`_lastBranch` / `_moveDir` / 是否有活伙伴 / override 大小。 */
  dbg: ReturnType<HierOptionExecutor['debugSnapshot']> | null
  /** 玩家是否处于狂暴宣泄锁定期（`frenzyTimer > 0`）—— 那时 sim 直接跳过读输入。 */
  frenzy: number
  /** 三个「锁输入」计时器与速度（证明谁把 moving 按住了）。 */
  timers: { frenzy: number; shield: number; boat: number }
  vx: number
  vy: number
  /** 规则里的转向冷却（ms）与「距上次成功转向」的毫秒数 —— 证明 halt 是冷却造成的。 */
  turnCd: number
  sinceTurnMs: number
  /** 本次卡住期间「请求方向」变了几次（抖动/振荡的直接读数）。 */
  reqFlips: number
  /** 像素对格点的偏移（0 = 完全对齐）。转向应在对齐后才请求。 */
  misX: number
  misY: number
  /** 请求方向（`lastActionDir`）与当前朝向上「走一格是否畅通」。 */
  reqFree: boolean
  /** `STUCK_RING=1` 时附上卡住前 45 拍的逐拍序列（真凭实据，别再靠推理）。 */
  ring?: Array<Record<string, number | string | null>>
  /** 本次「卡住」期间的实际像素位移（证明 `moving=false` 是否真的零位移）。 */
  runDx: number
  runDy: number
  /** 卡住期间命中的敌数 / 剩余命（给「卡住是否致命」一个粗背景）。 */
  kills: number
  lives: number
}

/** 数当前地图上的砖（opening 期间相对 stage start 的 delta）。 */
function countBrickTiles(world: World): number {
  let n = 0
  const g = world.tileMap.grid
  for (let r = 0; r < GRID; r++) {
    const row = g[r]
    for (let c = 0; c < GRID; c++) if (row[c] === 'brick') n++
  }
  return n
}

/** B8 通用废射门（默认关；`--suppress-useless-fire` 打开。评估/部署专用，训练链恒关）。 */
let suppressUselessFire = false
/** B10 预测门（默认关；`--suppress-lead-miss-fire` 打开。评估/部署专用）。 */
let suppressLeadMissFire = false
/** F3：v6 的 (move, hold) 联合 argmax（默认开，与部署链 NNInput 同口径；
 * 复现旧读数用 --no-joint-argmax）。 */
let jointArgmax = true
/** 推理道具偏置（默认 0 = 关）。 */
let pickupBias = 0
let pickupRadius = 2
let enemyClearCells = 4
let ablateSpec = ''
/** `--ablate-ch 16,17`：逐通道清零（obs 通道消融；`--ablate-extra` 是另一套，别混）。 */
let ablateChSpec = ''

const ABLATE_GROUPS: ReadonlyArray<readonly [string, number, number]> = [
  ['threat', 0, 9],
  ['corr', 9, 13],
  ['tti', 13, 17],
  ['laneE', 17, 21],
  ['blk', 21, 25],
  ['baseSides', 25, 28],
  ['baseRing', 28, 31],
  ['baseTTI', 31, 32],
  ['baseRel', 32, 34],
  ['baseDist', 34, 37],
  ['threatTank', 37, 41],
  ['prevAction', 41, 45],
  ['lastHit', 45, 49],
  ['enemyFacing', 49, 53],
  ['leadHit', 53, 57],
]

interface RolloutModel {
  forward(obs: Uint8Array, scalars: Float32Array, extra?: Float32Array): void
  readonly moveLogits: Float32Array
  readonly fireLogits: Float32Array
  /** B1 v6 才有（权重带 `hold_head.*` ⇒ `usesHoldFire3` 为真时非空）。 */
  readonly holdLogits?: Float32Array | null
  readonly usesHoldFire3?: boolean
  readonly valueOut: Float32Array
}

/**
 * v10 `stopTicks` 的**单一口径**（metrics 列 54）："这一拍没在前进"。
 *
 * ⚠ 口径随动作空间切换（plan/nn-capability-upgrade §4-B1 S2-3）：
 *   · **v6（hold 头）** = `isHolding() === true` —— v6 的 move 头**没有 null 类**，
 *     "不动"只能由 hold 位表达；
 *   · **legacy** = `getMoveDirection() === null`（没有 `isHolding` 的输入源）。
 *
 * 抽成纯函数是为了**可单测**：这两条语义若被改回「一律 `=== null`」，v6 通电后
 * `stopTicks` 会**静默归零** ⇒ 依赖它的 wBlock 项从 −0.5 分暴涨到 −16.3 分
 * （idle 148.5/千 − stop 143.7/千 ⇒ 5/千；归零则 −110 × 0.1485）。
 */
/** 环内拦截 telemetry（2026-11-22，「God 多赢的 24pp 全在基地被拆」那一轮的产物）。

 *  **环** = 以基地中心（`BASE_POS` 2×2 的中心）为心、**Chebyshev ≤ INTRUDER_RING_CELLS 格**的区域。
 *  为什么是 6 格：基地 2×2 + 一圈墙之外再留 3 格（≈ 半个屏高），语义是"已经进入最后一道
 *  防线"——比 `s38` 那个贴脸压力环（1 格）宽得多、比防守 bank 用的 12 格窄。
 *  为什么用 Chebyshev：与移动/卡关的"格"语义一致（8 向都是一步=1 格）。
 *
 *  这三个读数的用途（`docs/nn/experiments.md` §160 补三）：实测 NN 放进去的基地压力**比
 *  God 少**，但每一档压力下都被拆得更多 ⇒ 病不在"让人靠近"，在"靠近之后清不掉"。
 *  所以要把 `kills` 拆成**环内/环外**，并量出"进环 → 被击杀"的拍数（ttk）。
 */
export const INTRUDER_RING_CELLS = BASE_INTRUDER_CELLS

export function isStopTick(ai: InputLike): boolean {
  return ai.isHolding?.() === true || ai.getMoveDirection() === null
}

/**
 * v10 `fireHeldTicks` 的**单一口径**（metrics 列 55）："本 tick 开火输出为真"。
 * 刻意**不是** `playerShots` 实弹——后者被冷却/弹量上限门掉。
 * ⚠ 对 NN 恒等于 `K × playerShots`（F/S 实测 9.94@K=10）⇒ **跨 K 不可比**。
 */
export function isFireTick(ai: InputLike): boolean {
  return ai.isFiring()
}

// ============================================================
// Rule AI（--policy rule）：整局目标层 + 执行器
// ============================================================

/**
 * Rule AI 目标重算周期（拍）。与整局面板 `auto-goal-game.ts` 的缺省 `--every 12` 同口径。
 */
export const RULE_EVERY = PANEL_EVERY

/**
 * 面板缺省的 Rule AI 执行器配置。静态部分收敛在 `src/ai/rule/panel.ts`
 * （游戏模式与评估共用一份，避免「评测强、游戏弱」）；这里只负责构造。
 */
export function buildRuleController(world: World): GoalController {
  return new GoalController(world, { ...PANEL_EXECUTOR_OPTIONS })
}

/**
 * 面板缺省的目标层参数（`src/ai/rule/panel.ts`；与整局面板 parseArgs 缺省一致）。
 */
const RULE_GOAL_OPTIONS: Parameters<typeof inferGoals>[1] = { ...PANEL_GOAL_OPTIONS }
export function ruleGoalOptions(): Parameters<typeof inferGoals>[1] {
  return RULE_GOAL_OPTIONS
}

/** 目标集签名（类型 + 目标 id/格 + priority）——用于「签名不变不重注入」。 */
function ruleGoalSignature(goals: readonly GoalTokenLike[]): string {
  let sig = ''
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (i > 0) sig += '|'
    sig += `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}:${g.defend === true ? 'D' : '-'}`
  }
  return sig
}

/** 掩码 argmax：并列取最小索引（确定性）；全掩码时与 sampleCat 同退化为末位。 */
function argmaxCat(logits: Float32Array, mask: number[] | null): number {
  let best = -Infinity
  let bi = logits.length - 1
  for (let i = 0; i < logits.length; i++) {
    const v = mask && mask[i] !== 1 ? -1e9 : logits[i]
    if (v > best) {
      best = v
      bi = i
    }
  }
  return bi
}

// ---- per-game telemetry（逐字段复制自 export-rl-rollout.ts，勿单独演化）----
interface Telemetry {
  enemyTotal: number
  startLives: number
  playerDeaths: number
  playerShots: number
  powerUpsSpawned: number
  powerUpsCollected: number
  starsCollected: number
  baseWallTotal: number
  baseWallIntact: number
  basePressureSum: number
  basePressureSamples: number
  cellsVisited: Set<number>
  firstKillTick: number | undefined
  /** 命中敌方累计（enemy_hit 事件数，含致死命中）。双侧同步字段。 */
  enemyHits: number
  /** 玩家被命中次数（player_hit 事件：死亡 + 星盾消耗）。与 export-rl-rollout 同语义。 */
  playerHits: number
  /** 非致命扣血累计（player_damage 事件 damage 累计；致死/星盾不推）。 */
  playerDamageTaken: number
  /** 道具掉落分类型（seen-ids census，与 export-rl-rollout 同语义）。 */
  puSpawnBomb: number
  puSpawnTank: number
  puSpawnFreeze: number
  puSpawnShield: number
  puSpawnStar: number
  /** 道具拾取分类型（powerup_collected 事件载荷自带类型，引擎不动）。 */
  puGotBomb: number
  puGotTank: number
  puGotFreeze: number
  puGotShield: number
  /** 残差桶（metrics v7 顺手项，与 export-rl-rollout 同步）：四桶外类型
   * （fence/boat/repair/emp/decoy/mine/guard/frenzy/sacrifice/rewind）的收集数 ——
   * 修 x5⑩「puGot* 全零输出 bug」（这些类型此前不进任何 got 桶）。 */
  puGotOther: number
  /**
   * 整局最大连续「原地 + 未命中」tick 数（EvalBench T0.4 新埋点，检出与
   * export-rl-rollout 同式：中心 cell 不变且本 tick 未命中则 streak++ 否则清零；
   * 上报取整局 max streak，供 T3 stuckP95）。
   */
  stuckTicks: number
  // ---- metrics v8：危险暴露（plan/x20-dodge-avoidance.plan.md §2；与 export-rl-rollout
  // 同语义，同一实现 `src/nn/danger-metrics.ts`）----
  /** 累计 `hpRatio < 0.4` 的 tick（仅玩家存活时计）。 */
  dangerTicks: number
  /** 累计「在敌方弹道/炮口线上」的 tick（仅玩家存活时计）。
   *  ⚠ v9 起**谓词已改定义**（19px 带 + 无半径上限 + 判墙体遮挡）⇒ 与 v8 读数不可比。 */
  threatTicks: number
  /** tick < 600 的累计承伤（`player_damage` 本就不含致死一击）。 */
  dmgFirst600: number
  // ---- metrics v9：命中方位（plan/geo-threat-instrumentation.plan.md §1.1）----
  /** 背刺命中。 */
  backHits: number
  /** 侧击命中（含同格 + 近身对角 scrum）。 */
  sideHits: number
  /** 正面命中但冻/盾豁免（aimed 域非 far 一律进此桶）。 */
  frontHitsExempt: number
  /** 轴向开火物理不可能命中的份额（炸弹/流弹）；只观测、不定价。 */
  farHits: number
  /** bulletId 反查不到开火记录的命中数（state-init 交棒时已在飞的弹）。 */
  geoFallback: number
  // ---- metrics v9：穿越税观测族（plan §1.3）----
  onLaneTicks: number
  onLaneExemptTicks: number
  onLaneMoveTicks: number
  onLaneHoldFireTicks: number
  // ---- metrics v10：差距四族（plan/metrics-v10-gap-columns.plan.md §1）----
  /** 累计「本 tick 无移动输出」（`ai.getMoveDirection() === null`）。 */
  stopTicks: number
  /** 累计「本 tick 开火输出为真」（`fireOutThisTick`，与 rollout 的 fireHeld 同 held head）。 */
  fireHeldTicks: number
  /** 累计「撞墙压制」tick（`isWallPressTick` 单一判据；与 rollout v13 同源）。 */
  wallPressTicks: number
  /** 存活且非重生拍（`alive && spawnTimer<=0`）——`wallPress/千` 的分母。 */
  aliveTicks: number
  /** 累计「最近敌距 ≤ `NEAR_ENEMY_BAND_PX`」的 tick（玩家存活 ∧ 有已激活敌车）。 */
  nearEnemy4Ticks: number
  /** 扣血那一刻 `playerHpRatio < DANGER_HP_THRESHOLD` 的伤害累计。 */
  damageWhileLow: number
  /** 扣血事件 tick（升序，事件属 t-1）与对应伤害量（`damageClusterStats` 用）。 */
  damageTicks: number[]
  damageAmounts: number[]
  /** 同拍包围敌车数 = 1 / = 2 / ≥ 3 的 tick 累计（互斥划分）。 */
  encl1Ticks: number
  encl2Ticks: number
  encl3pTicks: number
  /** 本局同拍包围敌数峰值（v10 批次内顺位 idx65）。 */
  enclMax: number
  // ---- aim-dodge-levers（plan/aim-dodge-levers.plan.md §4；与 rollout 同名同义）----
  /** 玩家弹命中（含致死）。 */
  aimHits: number
  /** Σ 命中距离（格；开火拍玩家中心格→命中拍受害车中心格，切比雪夫）。 */
  aimHitDistSum: number
  /** 真拆砖/破钢（一弹多格只结算一次）。 */
  aimBricks: number
  /** 弹弹对消（`bullet_cancelled`；只观测）。 */
  aimIgnited: number
  /** 未命中且未破坏（打钢未破/出界/基地/局末在飞）。 */
  aimMisses: number
  /** 敌弹火线承伤 Σ max(0,6−x)（击伤拍结算；A 拌入）。 */
  hurtWeight: number
  /** 被包围距离加权 tick 累计（n≥2 ⇒ Σ max(0,5−d)；A 拌入）。 */
  enclWeightTicks: number
  /** 角落距离加权 tick 累计（Σ max(0,4−d)，d≤3；A 拌入）。 */
  cornerWeightTicks: number
  // ---- metrics v11（idx74–75，plan/metrics-v11-hotlane.plan.md §2；与 rollout 同名同义）----
  /** 全敌 Σ(3−d)²（d ≤ 3 切比雪夫；**有效 2 格**）；A 拌入。 */
  nearSqSum: number
  /** 被击中后仍留在该源火线轴上的 tick 累计（整数轴；A 拌入）。 */
  postHitLaneTicks: number
  // ---- B5（plan §4-B5）：窗口三列（与 rollout metrics 同名同义）----
  freezeShieldWindowTicks: number
  hitsInFreezeShieldWindow: number
  deathDerivedShieldTicks: number
  // ---- metrics v13（切片 5，2026-11-08）----
  /** 四档累计成本流：每**决策步** +min(2, 轴计数)，与 rollout `buildMetricsRow` 同刻
   *  （逐拍累加会差 K 倍，见 DECISIONS §2026-11-01-goalnn-threat-split）。 */
  thCostBreach: number
  thCostBreachAimed: number
  thCostDirect: number
  thCostDirectAimed: number
  /** 累计「敌弹朝鹰/环墙发射」次数（`bullet_fired` 事件，只增）。 */
  thShotsAtBaseCum: number
  /**
   * Phase 0 逐敌种画像（T3；索引 = ENEMY_KIND_ORDER）：
   * `hitsByKind` = `enemy_hit` 事件按**目标 kind** 累计；`killsByKind` = `by='player'`
   * 的 `tank_destroyed` 按受害者 kind 累计；`exposureByKind` = 每 tick「存活且已接战
   * （`spawnTimer<=0`）」的敌车数积分 —— ④ 的归一化分母（**禁用「在场份额」作分母**，
   * 那是循环论证）。
   */
  hitsByKind: number[]
  killsByKind: number[]
  exposureByKind: number[]
  /** 首次命中敌车的 kind / 首次击杀的受害者 kind（无 = null）。 */
  firstHitKind: TankKind | null
  firstKillKind: TankKind | null
  /** 玩家击杀顺序（受害者 kind 依次入列）。 */
  killOrder: TankKind[]
  /** 玩家每次死亡（按时间顺序）的凶手 kind；`byId` 回查失败 = null。 */
  killerKinds: (TankKind | null)[]
  /** tank id → kind 回查表（census 每 tick 记，供 `byId` 归因已死/已清理的凶手）。 */
  kindById: Map<number, TankKind>
  /** 环内拦截（`RING_CELLS`）：敌人 id → 首次进环的 tick（离开即删，故终局内容 = 仍在环内）。 */
  ringEnterTick: Map<number, number>
  /** 累计进环次数（同一敌人多次进出会多次入账；用来算"漏进来几个"）。 */
  ringIntruders: number
  /** 进环后被**玩家**打掉的个数。 */
  ringKills: number
  /** 进环后又活着离开的个数（= 拦不住但也没丢基地）。 */
  ringEscaped: number
  /** 被击杀者的「进环 → 死亡」拍数之和（除以 `ringKills` 得均值）。 */
  ringTtkSum: number
  /** v17：环内有敌的 tick 数（与 rollout 的 `baseIntruderTicks` 同判据）。 */
  baseIntruderTicks: number
}

function countBaseWall(world: World): number {
  // 与 runner 的 countBaseWall 同一环格定义（8 格保护圈，brick/steel 算完整）。
  const bc = BASE_POS.col
  const br = BASE_POS.row
  let n = 0
  for (let col = bc - 1; col <= bc + 2; col++) {
    if (isSolid(world, col, br - 1)) n++
  }
  for (let row = br; row <= br + 1; row++) {
    if (isSolid(world, bc - 1, row)) n++
    if (isSolid(world, bc + 2, row)) n++
  }
  return n
}

function isSolid(world: World, col: number, row: number): boolean {
  const t = world.tileMap.get(col, row)
  return t === 'brick' || t === 'steel'
}

/**
 * probe 归因（--probe 独有）：「想走但零位移」那一拍，朝向前脸外一格是谁挡的。
 * 几何：CELL=16、车体 32px ⇒ 朝向前脸外一格 = 1px 推进后的前锋两格（与 World 的
 * 碰撞盒同面）。`free` 且零位移 = 转向拍 / 其它非地形原因（口径上的残余项）。
 */
function probeFrontBlock(
  world: World,
  pp: NonNullable<World['player']>,
  dir: string,
): 'bound' | 'wall' | 'tank' | 'free' {
  const cells: Array<[number, number]> = []
  if (dir === 'up' || dir === 'down') {
    const row = Math.floor((dir === 'up' ? pp.y - 1 : pp.y + 32) / CELL)
    cells.push([Math.floor(pp.x / CELL), row], [Math.floor((pp.x + 31) / CELL), row])
  } else {
    const col = Math.floor((dir === 'left' ? pp.x - 1 : pp.x + 32) / CELL)
    cells.push([col, Math.floor(pp.y / CELL)], [col, Math.floor((pp.y + 31) / CELL)])
  }
  let wall = false
  for (const [c, r] of cells) {
    if (c < 0 || r < 0 || c >= GRID || r >= GRID) return 'bound'
    const t = world.tileMap.get(c, r)
    if (t === 'brick' || t === 'steel' || t === 'water' || t === 'base') wall = true
  }
  if (wall) return 'wall'
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const tk = tanks[i]
    if (!tk.alive || tk.id === pp.id) continue
    const tc0 = Math.floor(tk.x / CELL)
    const tc1 = Math.floor((tk.x + 31) / CELL)
    const tr0 = Math.floor(tk.y / CELL)
    const tr1 = Math.floor((tk.y + 31) / CELL)
    for (const [c, r] of cells) if (c >= tc0 && c <= tc1 && r >= tr0 && r <= tr1) return 'tank'
  }
  return 'free'
}

interface EvalResult {
  /** option 线诊断（仅 policy=hier-option 且 --option-telemetry；旧策略不产该键）。 */
  optionTelemetry?: OptionTelemetry
  /** E1 诊断（仅 policy=intent-oracle）：分支不一致率 + 是否 no-filter 臂。 */
  oracleGap?: { ticks: number; branchMismatch: number; noFilter: boolean }
  /** 击杀轨迹（仅 `--kill-trace`）：每 500 拍的 killCount 快照。 */
  killTrace?: number[]
  /** opening 接管诊断（仅 `--opening-connect` 且真的接管时）。 */
  opening?: Record<string, unknown>
  probe?: {
    ticks: number
    decisions: number
    movedTicks: number
    pressedStillTicks: number
    holdTicks: number
    /** v6 决策级 hold 拆分（2026-11-12）：被迫（advance 非法）vs 主动（hold 头选 1）。 */
    holdDecisions: number
    holdPredicted: number
    holdForced: number
    holdForcedPredicted: number
    holdVoluntary: number
    /** 被迫 hold 时学生选的 move 分布（v6 0..3 = up/down/left/right）——看它朝哪撞。 */
    holdForcedMoveHist: number[]
    /** 场上有道具的 tick 数（补「捡不捡」的追击面：冲没冲 / 不敢冲）。 */
    puOnFieldTicks: number
    /** 最近道具 ≤96px（2 车半格）的 tick 数 —— 分子。 */
    puNearTicks: number
    /** 最近道具切比雪夫距离 px 之和（仅在 puOnFieldTicks 上累加）⇒ 平均距离。 */
    puDistSum: number
    /** pressedStill 的四路归因（wall 地形 / tank 敌我车 / bound 出界 / free 残余）。 */
    stillWallTicks: number
    stillTankTicks: number
    stillBoundTicks: number
    stillFreeTicks: number
    /** 基地环墙首次被打秃的 tick（-1 = 整局未破）。 */
    baseFirstBreakTick: number
    /** 挡路时另三向里「1px 推进可行」的条数直方图（下标 = freeDirs 0..3）。
     *  0 = 真正被围死；≥2 = 有四条路可走却还在撞 → 选路失败，不是地形陷阱。 */
    freeDirHist: number[]
    /** 破墙之后的防守面读数：tick 数 / 距基中心 ≤96px 的 tick 数 / 距离和。 */
    postBreakTicks: number
    postBreakNearBaseTicks: number
    postBreakDistSum: number
    // ---- 2026-11-01（plan/r5-next §5-P0-4 / §11.5）----
    /** 单局最长连续卡墙拍（与顶层 `stuckTicks` 同值，改名版；顶层旧名保留兼容）。 */
    stuckMaxTicks: number
    /** **真累计**卡墙拍（顶层 `stuckTicks` 一直是 max，N8 同名不同义）。 */
    stuckTicksCum: number
    /** 非 hold、想走、本 tick 零 px 位移、前脸 1 格被地形挡的拍数。 */
    wallPressTicks: number
    /** 请求方向 ≠ 已提交朝向（转向被 turnCooldown 按回）的拍数。 */
    cooldownRejectTicks: number
    /** 累计「敌弹朝鹰/环墙发射」次数 + 当前在飞数（§11.5 的谓词自检）。 */
    shotsAtBaseCum: number
    bulletsAtBaseTicks: number
  }
  ablate?: {
    decisions: number
    groups: Record<
      string,
      {
        flipsMove: number
        flipsFire: number
        flipsHold: number
        dMove: number
        dFire: number
        dValue: number
      }
    >
  }
  outcome: SimOutcome
  /** 失败细分（仅 gameover：'base_destroyed' | 'lives_exhausted'；其余 undefined）。 */
  lossDetail?: 'base_destroyed' | 'lives_exhausted'
  // R11（plan/r5-next §14.3 N7）：这些量本就在 scorable.finalState / telemetry 里算出，
  // 此前只落嵌套层 ⇒ 顶层按列读（eval_rows / 奖励复算）时整族缺席。optional：别的构造点
  // 不必跟着补。
  lives?: number
  baseAlive?: boolean
  baseWallIntact?: number
  baseWallTotal?: number
  basePressureMean?: number
  basePressureSamples?: number
  powerUpsSpawned?: number
  /** 通关发生的 tick（未通关 = null）；「首次通关时刻」类读数要用。 */
  clearTick?: number | null
  /** metrics v13（切片 5）：基地威胁四轴终局快照 + 在飞弹 + 成本流 + 朝基地发射累计。
   *  `pickupDist` 为终局快照（与 `enemyDist` 同规），无存活拾取/玩家不在场 = 哨兵 -1。 */
  pickupDist: number
  thBreach: number
  thBreachAimed: number
  thDirect: number
  thDirectAimed: number
  thShotsAtBaseCum: number
  thBulletsAtBase: number
  thCostBreach: number
  thCostBreachAimed: number
  thCostDirect: number
  thCostDirectAimed: number
  /** 全灭（歼灭率口径，方案 §2.1「全歼率」门）：敌人队列已空且场上无存活非 extra
   *  敌人（SimulationEffects.allEnemiesCleared）。2026-09-12 起 `win` = stage_clear ∪ cleared
   *  （单关训练场景二者等价，见 `win:` 处注释）；`cleared` 字段保留原义供「全歼率」门使用。
   *  （地上无存活道具，BONUS TIME 窗口 600 tick 内截断即 max_ticks）。分布式 eval
   *  门判定全歼必须读它，否则 BONUS 截断局被系统性少算（P0-1 同源口径，§15）。 */
  cleared: boolean
  ticks: number
  win: boolean
  score: number
  quality: number
  dims: Record<string, { value: number | null; raw: number }>
  /** 完整 ScorableRun 输入（v3.7，供 m1-eval --dist-nodes 复用本地聚合零改动）。 */
  scorable: Record<string, unknown>
  kills: number
  enemyHits: number
  /** 玩家被命中次数（player_hit 事件；同 rollout 口径）。 */
  playerHits: number
  /** 非致命扣血累计（player_damage 事件）。 */
  playerDamageTaken: number
  /** B4 哨兵（plan §4-B4 Bf9）：解冻后 60 拍内承伤（绝对值）。 */
  postThawDamage: number
  /** B4 哨兵：`postThawDamage / playerDamageTaken`（零承伤 ⇒ 0）。 */
  postThawDamageRate: number
  /** metrics v8 危险暴露（plan/x20-dodge-avoidance §2）：终局 hp/maxHp + 整局累计
   *  danger/threat tick + 开局窗（tick<600）承伤。与 rollout metrics 列同名同义。 */
  playerHpRatio: number
  dangerTicks: number
  threatTicks: number
  dmgFirst600: number
  /** metrics v9：命中方位 5 列 + 穿越税 4 列（与 rollout metrics 列同名同义）。 */
  backHits: number
  sideHits: number
  frontHitsExempt: number
  farHits: number
  geoFallback: number
  onLaneTicks: number
  onLaneExemptTicks: number
  onLaneMoveTicks: number
  onLaneHoldFireTicks: number
  /** 机制闸（plan/r5-next §5.3）：撞墙压制拍 / 存活拍（alive && spawnTimer<=0）。 */
  wallPressTicks: number
  aliveTicks: number
  /** metrics v10：差距四族（与 rollout metrics 列同名同义）。
   *  `enemyDist` = 终局快照（哨兵 -1）；`damageBursts`/`maxDamage120` 由事件序列算出。 */
  stopTicks: number
  fireHeldTicks: number
  enemyDist: number
  nearEnemy4Ticks: number
  damageBursts: number
  maxDamage120: number
  damageWhileLow: number
  encl1Ticks: number
  encl2Ticks: number
  encl3pTicks: number
  enclMax: number
  /** aim-dodge-levers 8 列（与 rollout metrics 同源同值）。 */
  aimHits: number
  aimHitDistSum: number
  aimBricks: number
  aimIgnited: number
  aimMisses: number
  hurtWeight: number
  enclWeightTicks: number
  cornerWeightTicks: number
  /** metrics v11（idx74–75）。 */
  nearSqSum: number
  postHitLaneTicks: number
  freezeShieldWindowTicks: number
  hitsInFreezeShieldWindow: number
  deathDerivedShieldTicks: number
  playerShots: number
  powerUpsCollected: number
  /** T0.4 提顶层（scorable 有、需提顶层 §3.3 🟠）。 */
  enemyTotal: number
  playerDeaths: number
  playerLevel: number
  /** 采样口径（TELEMETRY_SAMPLE_TICKS，非精确覆盖，schema 注明）。 */
  cellsVisited: number
  firstKillTick: number | null
  /** T0.4 新埋点（整局 max streak，见 Telemetry.stuckTicks）。 */
  stuckTicks: number
  /** Phase 0 逐敌种画像（T3）：分敌种命中/击杀/曝光积分 + 首杀/首命中 + 击杀顺序
   *  + 玩家凶手 kind 序列。只读观测，不参与打分、不回流 gameplay。 */
  hitsByKind: number[]
  killsByKind: number[]
  exposureByKind: number[]
  firstHitKind: TankKind | null
  firstKillKind: TankKind | null
  killOrder: TankKind[]
  killerKinds: (TankKind | null)[]
  /** 环内拦截 telemetry（2026-11-22，`INTRUDER_RING_CELLS` 见文件头）：把 `kills` 拆成环内/环外，
   *  并给"进环 → 被击杀"的拍数。用途是把"守不住基地"拆成"没拦住"（intruders 多）
   *  还是"拦了但太慢"（ttk 长）——§160 补三 已证 NN 是后者。 */
  ringCells: number
  ringIntruders: number
  ringKills: number
  ringEscaped: number
  ringAlive: number
  /** 被击杀入侵者的平均「进环→死亡」拍数；无环内击杀 = **-1**。 */
  ringTtkMean: number
  killsOuter: number
  /** v17：环内有敌的 tick 数（0..ticks）。 */
  baseIntruderTicks: number
  puSpawnBomb: number
  puSpawnTank: number
  puSpawnFreeze: number
  puSpawnShield: number
  puSpawnStar: number
  puGotBomb: number
  puGotTank: number
  puGotFreeze: number
  puGotShield: number
  /** 残差桶（metrics v7 顺手项）：四桶外拾取类型计数（修 x5⑩ 全零输出 bug）。 */
  puGotOther: number
  /** 终局剩余命数（replay 元数据用；报告口径不变——报告顶层本就无 lives，勿消费）。 */
  finalLives: number
  /** 新纪元死刑通道（plan §2 #9/P1-2 方案 a；可选：旧 bundle 产物无此四列，读数方按缺席处理）。 */
  moveHist?: number[]
  decisions?: number
  idleTicks?: number
  stopRuns?: number[]
  /**
   * R2.3 决策门读数（`--decision-events` 时才有意义）：步数 / 事件步数 / avg-Δt / min-Δt /
   * max-Δt。均匀模式下 `minDt == maxDt == K`；事件模式下 `minDt >= 3` 是门的不变式。
   */
  decisionReadout?: DecisionReadout
}

// ================================================================
// B4 哨兵（plan/nn-capability-upgrade.plan.md §4-B4 / 评审 Bf9）：
// `postThawDamageRate` = **解冻后 60 拍内**的 player_damage 份额。
//
// 为什么需要它：B4 让冰冻期不再把威胁置零（信息不删），代价是「解冻即挨打」
// 可能变多。判据只能在修复前后同期比较，所以先把这个读数固定成可复现的份额；
// 基线 = 新 schema null 腿同期值（本批无基线，故只产出读数、不做门判定）。
//
// 口径（写死，避免第二套「解冻」定义）：
//   · 解冻帧 = `freezeTimer` 由 >0 变 ≤0 的那一拍（`Simulation` 在拍首递减）；
//   · 窗口 = `[thawFrame, thawFrame + 60)`，与事件所属帧号比较；
//   · 重新冻结 ⇒ 窗关（冻结期的伤害不是「解冻即挨打」）；
//   · 份额分母 = 整局 `player_damage` 之和；零承伤 ⇒ 0。
// ================================================================
export const POST_THAW_WINDOW_TICKS = 60

/**
 * 败局归因探针的单次采样（2026-12-04，`--loss-probe`）。
 *
 * 为什么需要它：`base_destroyed` 已是双方第一大败因（hard 0★ 700 局：God 24.3% /
 * NN 27.7%，占败局 67–73%），但既有 telemetry 只累计「进环几次 / 拦下几个」，
 * **不含空间信息** ⇒ 无法区分「玩家在远端追人没回来」与「就守在环边但打不过」。
 *
 * 只读 `world`（零 RNG、零决策写入）⇒ 开与不开的轨迹逐字节相同；字段全部是整数，
 * 浮点只有 `hp`。
 */
export interface LossTraceSample {
  /** 拍号。 */
  t: number
  /**
   * `s` = 每 30 拍周期采样；`e` = 终局那一拍；
   * `b` = **某辆敌车首次向基地/环墙开火**（`bid`/`bk` 有效，`t` = 该拍）；
   * `h` = **一次玩家命中**（`es=[targetId, damage]`）——用来量「打伤不打杀」；
   * `d` = **玩家击杀一辆敌车**（`es=[tankId]`），与 `h` 配对算几发一杀；
   * `t` = **砖被打掉**（`es=[col, row, byKindIdx]`，`byKindIdx` = 0 玩家 / 1-4 敌种）
   * ——用来量「哪条防线被凿穿、谁凿的」。
   */
  k: 's' | 'e' | 'b' | 'h' | 'd' | 't'
  /** 玩家中心格；不可用（死亡 / 复活中）= -1。 */
  pc: number
  pr: number
  /** 玩家到基地中心的**曼哈顿**格距；不可用 = -1。 */
  pd: number
  /** 玩家 HP 比例（0..1，两位小数）；不可用 = 0。 */
  hp: number
  /** 环内（`INTRUDER_RING_CELLS`）已接战活敌数。 */
  ri: number
  /** 场上已接战活敌数。 */
  ne: number
  /** 基地 HP。 */
  bh: number
  /**
   * 敌车扁平四元组 `[kindIdx, 到基地 Chebyshev 格距, 到玩家曼哈顿格距, tankId]`
   * （≤40 辆）。tankId 低 16 位——只用于跨采样追踪同一辆车，不参与任何计算。
   */
  es: number[]
  /** 仅 `k:'b'`（首次向基地/环墙开火事件）：开火的敌车 tankId。 */
  bid?: number
  /** 仅 `k:'b'`：该敌车的 kind 下标（`ENEMY_KIND_ORDER`）。 */
  bk?: number
  /**
   * 玩家到基地的 **ETA**（拍，`src/nn/eta-field.ts`：空地 1 拍/格、砖 5 拍/格、
   * 钢不可通行）。不可达 / 玩家不可用 = 255。
   *
   * 为什么必须用它而不是曼哈顿格距：曼哈顿不含地形 ⇒ 同一格数在砖墙密集图里
   * 要多走 3–5 倍时间，**跨关不可比**；ETA 才是「能不能赶到」的真判据。
   */
  pl?: number
  /** 已接战敌人里最小的基地 ETA（拍）；无 = 255。 */
  en?: number
  /** `lead = en − pl`：>0 玩家先到（拦得住），<0 敌人先到（来不及）。 */
  ld?: number
  /**
   * 玩家到「最近敌」直线上的第一格阻挡：`0` = 畅通（敌人就在该轴上且中间无阻挡）、
   * `1` = 砖、`2` = 钢/水/基地/出界、`-1` = 不同轴（本来就没有直线）。
   * 只在同轴时有意义；它回答「同轴了为什么还是打不到」。
   */
  rb?: number
  /**
   * 敌方冰冻剩余时长（ms，`world.freezeTimer`）。>0 = 全部敌车静止，
   * 是**唯一可以自由挑目标的窗口**（`§12.1` 缺陷①：冰冻期还在「谁近打谁」）。
   */
  fz?: number
  /**
   * 该拍决策链的赢家（`GodAIInput._lastBranch`，即 `recordBranch` 的 `label`）。
   *
   * 为什么需要它：前面三轮实验（lane-align / seal / freeze）全部证明
   * 「跑远了打谁」不是杠杆，真正没被回答的问题是**「玩家为什么往外走」**——
   * 那是一个候选竞争问题，唯一能读到的现场就是链的赢家标签。没有这个字段，
   * 所有关于「退防/追击/拾取谁赢」的说法都是推理，不是证据。
   *
   * 采样在 `sim.tick()` 之前 ⇒ 该值属于**上一拍**的决策（30 拍粒度下无关）。
   * 仅 `policy=god` 有；其它执行器留空串。
   */
  br?: string
  /**
   * 该拍 HUNT/`selectTarget` 锁定的目标 id（`GodAIInput._lastSelectTargetId`）。
   * 与 `es` 里的 tankId 对齐 ⇒ 能直接看出「玩家在走向谁」。仅 god 臂有，无 = -1。
   */
  tg?: number
  /**
   * 该拍玩家实际请求的移动方向（`_moveDir`，`''` = 停）。与 `br` 配对：
   * 分支说了「为什么」，方向说了「做了什么」，两者对不上就是执行层问题。
   */
  mv?: string
  /** 累计击杀（`world.killCount`）。用来直接读「这段窗口到底杀了几个」。 */
  kc?: number
}

/**
 * 一次探针采样（纯函数式读取；`world.allTanks` 是复用缓冲，只读即安全）。
 * `dPl` 用曼哈顿（近身缠斗判据），`dBase` 用 Chebyshev（与环判据同口径）。
 */
function sampleLossTrace(
  world: World,
  t: number,
  k: 's' | 'e',
  branch?: string,
  target?: number,
  move?: string,
): LossTraceSample {
  const bcol = BASE_POS.col + 1
  const brow = BASE_POS.row + 1
  const p = world.player
  let pc = -1
  let pr = -1
  let pd = -1
  let hp = 0
  if (p && p.alive) {
    pc = Math.floor((p.x + p.w / 2) / CELL)
    pr = Math.floor((p.y + p.h / 2) / CELL)
    pd = Math.abs(pc - bcol) + Math.abs(pr - brow)
    hp = p.maxHp > 0 ? p.hp / p.maxHp : 0
  }
  const es: number[] = []
  let ri = 0
  let ne = 0
  // ETA 场必须先建：每个敌人除了格数，还要记「它还要几拍到基地」（砖 5 拍/格）。
  const field = buildEtaField(world)
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const tk = tanks[i]
    if (tk.isPlayer || !tk.alive || tk.spawnTimer > 0) continue
    const ki = enemyKindIndex(tk.kind)
    if (ki < 0) continue
    ne++
    const ec = Math.floor((tk.x + tk.w / 2) / CELL)
    const er = Math.floor((tk.y + tk.h / 2) / CELL)
    const dBase = Math.max(Math.abs(ec - bcol), Math.abs(er - brow))
    if (dBase <= INTRUDER_RING_CELLS) ri++
    const dPl = pc >= 0 ? Math.abs(ec - pc) + Math.abs(er - pr) : -1
    // 七元组：kind / 到基地 Chebyshev / 到玩家曼哈顿 / tankId / 到基地 ETA /
    // **col / row**。col,row 是必须的：射程全图，能不能打到只取决于**同轴对齐**
    // （col 或 row 相同）与遮挡，与格距无关 ⇒ 只记距离无法判断任何射击可行性。
    if (es.length < 280) es.push(ki, dBase, dPl, tk.id, etaAt(field, tk), ec, er)
  }
  // 同轴时的视线：玩家到最近敌直线上第一格阻挡（砖/钢/水）。
  let rayBlock = -1
  if (pc >= 0) {
    let nc = -1
    let nr = -1
    let nd = 1e9
    for (let i = 0; i < es.length; i += 7) {
      const d = Math.abs(es[i + 1]!)
      if (d < nd) {
        nd = d
        nc = es[i + 5]!
        nr = es[i + 6]!
      }
    }
    if (nc === pc && nr !== pr) {
      rayBlock = 0
      const step = nr > pr ? 1 : -1
      for (let r = pr + step; r !== nr; r += step) {
        const t = world.tileMap.get(pc, r)
        if (t === 'brick') {
          rayBlock = 1
          break
        }
        if (t === 'steel' || t === 'water' || t === 'base') {
          rayBlock = 2
          break
        }
      }
    } else if (nr === pr && nc !== pc) {
      rayBlock = 0
      const step = nc > pc ? 1 : -1
      for (let c = pc + step; c !== nc; c += step) {
        const t = world.tileMap.get(c, pr)
        if (t === 'brick') {
          rayBlock = 1
          break
        }
        if (t === 'steel' || t === 'water' || t === 'base') {
          rayBlock = 2
          break
        }
      }
    }
  }
  const pEta = p && p.alive ? etaAt(field, p) : ETA_UNREACHABLE
  let eMin = ETA_UNREACHABLE
  for (let i = 0; i < es.length; i += 7) {
    const e = es[i + 4]!
    if (e < eMin) eMin = e
  }
  const lead = eMin === ETA_UNREACHABLE ? 999 : pEta === ETA_UNREACHABLE ? -999 : eMin - pEta
  return {
    t,
    k,
    pc,
    pr,
    pd,
    hp: +hp.toFixed(2),
    ri,
    ne,
    bh: world.baseHp,
    es,
    pl: pEta,
    en: eMin,
    ld: lead,
    rb: rayBlock,
    fz: world.freezeTimer,
    br: branch,
    tg: target,
    mv: move,
    kc: world.killCount,
  }
}

/** 探针采样周期（拍）：与 option 线的 30 拍 replan 节奏对齐，可与 `defense-eta` 报告互印。 */
export const LOSS_TRACE_STEP = 30

/** 逐局解冻窗口状态（纯数据，住在单局 run 里；不进 World、不进快照）。 */
export interface PostThawState {
  /** 最近一次解冻的帧号；-1 = 无活动窗口。 */
  thawFrame: number
  /** 窗口内承伤（`player_damage` 之和）。 */
  inWindow: number
  /** 整局承伤（份额分母）。 */
  total: number
}

export function createPostThawState(): PostThawState {
  return { thawFrame: -1, inWindow: 0, total: 0 }
}

/** 每拍喂一次（`sim.tick()` 之后，`frame` = 该拍帧号）。 */
export function postThawTick(
  s: PostThawState,
  freezeBefore: number,
  freezeAfter: number,
  frame: number,
): void {
  if (freezeBefore > 0 && freezeAfter <= 0) s.thawFrame = frame
  else if (freezeAfter > 0) s.thawFrame = -1
}

/** 记一笔承伤（`frame` = 事件所属帧号）。 */
export function recordPostThawDamage(s: PostThawState, frame: number, amount: number): void {
  s.total += amount
  if (s.thawFrame >= 0 && frame >= s.thawFrame && frame < s.thawFrame + POST_THAW_WINDOW_TICKS)
    s.inWindow += amount
}

/** 份额：窗口内承伤 / 整局承伤；零承伤 ⇒ 0。 */
export function postThawDamageRate(s: PostThawState): number {
  return s.total > 0 ? s.inWindow / s.total : 0
}

/** 结果 → .replay 状态位（与 replay-writer.statusFromResult 同映射）。 */
function replayStatusOf(outcome: SimOutcome, lossDetail?: string): ReplayType {
  if (outcome === 'stage_clear') return 'clear'
  if (lossDetail === 'base_destroyed') return 'base'
  if (lossDetail === 'lives_exhausted') return 'died'
  return 'timeout'
}

/** 条件强制的触发条件（诊断臂，2026-12-03）。 */
export type ForceWhen =
  | 'threatened'
  | 'ring'
  | 'ring-or-threatened'
  /** P′-6.2（2026-12-03）：预测式 —— `dE − dP ≤ lead`（lead 越大越早）。 */
  | 'race'
  /** P′-6.2：预测式 ∪ 已受压（严格比 `threatened` 宽）。 */
  | 'race-or-threatened'
  /**
   * P′-6.3（2026-12-03）：预测式 **且** 本局累计受压占比 ≥ `pressureGate`。
   *
   * 动机：§214 的处理前分层显示回防效应**翻符号** —— 本局 `threatened/replans < 30%`
   * 的局 −4.9~−5.6pp（显著），`≥ 30%` 的局 +4.9~+5.5pp（DiD +10.0~+11.1，z 2.7~3.05）。
   * 全局开互相抵消 ≈ 0；按压力分层开才是净正。分层量必须是**在线可观测**的局内累计值
   * （秒级 `threatened` 瞬时值没有这个区分力，见 §214 的 `thr` 臂）。
   */
  | 'race-gated'

/** 诊断回调的局面入参（与 `HierOptionExecutor.ForceSlotContext` 同形）。 */
export interface ForceCtx {
  tick: number
  threatened: boolean
  ringIntruders: number
  /** `min(dE − dP)` over `dE ≤ baseRaceRangeCells`；无候选敌 = Infinity。 */
  raceGap: number
  /**
   * 本局**累计**受压占比 = `threatened窗口 / replan窗口`（含本窗口），∈[0,1]。
   * 纯在线量：只用已经发生的窗口，不含任何未来信息（P′-6.3）。
   */
  pressure: number
  /** 参与 `pressure` 统计的窗口数（局首几窗该量恒 0/1 ⇒ 需要预热才稳）。 */
  pressureWindows: number
}

/**
 * 构造 `forceSlot` 回调：只在该窗口满足条件时覆盖槽，其余返回 undefined（不干预）。
 *
 * 三层口径（`reports/failure-attrib-20261203.md` 的靶子）：
 *   · threatened           —— 基地受压（`isBaseUnderThreat`，与 telemetry 同源）
 *   · ring                 —— 敌人已进基地环（`countBaseIntruders > 0`）
 *   · ring-or-threatened   —— 两者任一（更宽的守家窗口）
 *
 * 预测式口径（P′-6.2）只挂在 `makeForceIntent` 上：`forceSlot` 换的是槽（走 `nnOption`
 * 劣化路径，§201 已证四层全负），B 刀要测的是**动作语义 + 更早的时机**。
 */
export function makeForceSlot(
  slot: number,
  when: ForceWhen,
): (ctx: ForceCtx) => number | undefined {
  return (ctx) => {
    const ring = ctx.ringIntruders > 0
    const fire =
      when === 'threatened' ? ctx.threatened : when === 'ring' ? ring : ring || ctx.threatened
    return fire ? slot : undefined
  }
}

/** 构造 `forceIntent` 回调（条件成立 ⇒ 换成该意图的 God 候选白名单，E1 路径）。 */
export function makeForceIntent(
  intent: IntentId,
  when: ForceWhen,
  /** 预测式提前量（格）：`dE − dP ≤ lead` 即触发。缺省 2 = God hard 的 margin。 */
  lead = 2,
  /** `race-gated` 的累计受压门（`pressure ≥ gate` 才触发）。缺省 0.30 = §214 分层边界。 */
  pressureGate = 0.3,
  /** `race-gated` 的预热窗口数：窗口数不足时累计量无统计意义，门一律不开。缺省 0。 */
  pressureWarmup = 0,
): (ctx: ForceCtx) => IntentId | undefined {
  return (ctx) => {
    const ring = ctx.ringIntruders > 0
    const race = ctx.raceGap <= lead
    let fire: boolean
    if (when === 'race') fire = race
    else if (when === 'race-gated')
      fire = race && ctx.pressureWindows >= pressureWarmup && ctx.pressure >= pressureGate
    else if (when === 'race-or-threatened') fire = race || ctx.threatened
    else if (when === 'threatened') fire = ctx.threatened
    else if (when === 'ring') fire = ring
    else fire = ring || ctx.threatened
    return fire ? intent : undefined
  }
}

/** Rule AI 逐拍诊断采样（仅显式传 `ruleTrace` 时产生；正常评估不分配/不改变轨迹）。 */
export interface RuleTraceSample {
  tick: number
  frame: number
  state: string
  inputLive: boolean
  player: {
    col: number
    row: number
    x: number
    y: number
    dir: Direction
    hp: number
    maxHp: number
    alive: boolean
    spawnTimer: number
    shieldTimer: number
    moving: boolean
    lives: number
    prevMoveDir?: Direction
    lastTurnMs?: number
    vx?: number
    vy?: number
    actionDir?: Direction | null
    actionFire?: boolean
  } | null
  baseHp: number
  baseAlive: boolean
  lives: number
  kills: number
  enemies: Array<{
    id: number
    kind: string
    col: number
    row: number
    x: number
    y: number
    dir: Direction
    hp: number
    spawnTimer: number
    fireTimer?: number
    aiLevel?: string
    lastFire?: number
    nextFireInterval?: number
  }>
  powerUps: Array<{ id: number; type: string; col: number; row: number }>
  move: Direction | null
  moveSrc: string
  fire: boolean
  fallback: boolean
  plannerSig: string
  goals: string
  goalIdx: number
  activeGoal: string | null
  goalCell: { col: number; row: number } | null
  pathLen: number
  strategy: string
  events: string[]
  /** 逐拍在飞弹快照（仅诊断：命中归因/弹道复现用；正常评估不分配）。 */
  bullets: Array<{
    id: number
    ownerId: number
    isPlayer: boolean
    x: number
    y: number
    dir: Direction
    speed: number
  }>
  /** 本拍新开火的弹（事件流快照，含真实炮口出生点）。 */
  firedBullets: Array<{
    id: number
    ownerId: number
    ownerKind: string
    isPlayer: boolean
    x: number
    y: number
    dir: Direction
    speed: number
  }>
  /** 本拍玩家被命中事件（含子弹/射手归因）。 */
  hitEvents: Array<{
    kind: 'player_hit' | 'player_damage'
    damage: number
    bulletId: number
    bulletOwnerId: number
  }>
  /** 本拍 survival 仲裁快照（仅 trace 诊断：endFrame 前抓取）。 */
  surv?: {
    draftDir: Direction | null
    draftMoveSrc: string
    path0: Direction | null
    props: Array<{ s: string; trig: boolean; d: Direction | null; r: number }>
    stance: boolean
    defend: boolean
    landing: boolean
    fire: boolean
    opfire: boolean
    turnFire: boolean
    carve: boolean
    muzzleCd: number
    heldDir: Direction | null
    heldTicks: number
    stanceFace: number
    safeHold: number
  } | null
}

function ruleTraceGoalBrief(g: GoalTokenLike): string {
  const cell = g.cell !== undefined ? `${g.cell % GRID},${Math.floor(g.cell / GRID)}` : '-'
  const id = g.trackId !== undefined ? `id${g.trackId}` : cell
  return `t${g.type}:${id}:p${g.priority ?? 0}${g.defend ? ':D' : ''}${g.stanceHop ? ':hop' : ''}`
}

function ruleTraceEvent(e: GameEvent): string {
  switch (e.type) {
    case 'tank_destroyed':
      return `tank_destroyed:${e.tank.isPlayer ? 'player' : e.tank.kind}#${e.tank.id}:by=${e.by}`
    case 'bullet_fired':
      return `bullet_fired:${e.bullet.isPlayer ? 'P' : 'E'}#${e.bullet.ownerId}`
    case 'powerup_collected':
      return `powerup_collected:${e.powerUp}`
    case 'base_destroyed':
      return `base_destroyed:${e.by}`
    case 'stage_clear':
      return `stage_clear:${e.stage}`
    case 'player_hit':
      return 'player_hit'
    case 'player_damage':
      return `player_damage:${e.damage}`
    case 'enemy_hit':
      return `enemy_hit:${e.targetKind}#${e.targetId}:dmg=${e.damage}`
    case 'terrain_destroyed':
      return `terrain_destroyed:${e.col},${e.row}:by=${e.by}`
    case 'bullet_cancelled':
      return `bullet_cancelled:${e.aId}/${e.bId}`
    default:
      return e.type
  }
}

/** 单局 Rule AI 逐拍 trace 入口：固定 policy='rule'，除 trace 钩子外与 worker 缺省口径一致。 */
export function runRuleTraceOne(opts: {
  stage: StageData
  seed: number
  difficulty: string
  maxTicks: number
  lives: number
  level: number
  ruleTrace: (sample: RuleTraceSample) => void
  onController?: (ctl: GoalController, world: World) => void
}): EvalResult {
  return runEvalOne(
    0,
    opts.stage,
    opts.seed,
    opts.difficulty,
    opts.maxTicks,
    '',
    'rule',
    '',
    '',
    0,
    0,
    opts.lives,
    opts.level,
    '',
    null,
    false,
    DEFAULT_DECISION_K,
    false,
    true,
    0,
    2,
    4,
    'nearest',
    false,
    '',
    'residual',
    0.5,
    '',
    0,
    false,
    false,
    0,
    false,
    '',
    false,
    null,
    null,
    false,
    0,
    null,
    false,
    0,
    null,
    0,
    0,
    0,
    0,
    -1,
    opts.ruleTrace,
    opts.onController ?? null,
  )
}

export function runEvalOne(
  stageIdx: number,
  stage: StageData,
  seed: number,
  difficulty: string,
  maxTicks: number,
  weightsText: string,
  policy = 'nn',
  intentWeightsText = '',
  goalWeightsText = '',
  promiseTicks = 0,
  arenaId = 0,
  livesOverride: number | null = null,
  playerLevelOverride: number | null = null,
  /** 非空 = 额外把整局输入录成 .replay 写入该目录（文件名 canonical；评估语义零变化
   *  ——recorder 被动采样，不进仿真循环。训练控制台「导出 replay」用，见
   *  biz/eval_replays_once.py）。 */
  replayDir = '',
  /** replay 文件名/元数据用的**原始关卡 id**（--stage 原值）：本参数 stageIdx 对
   *  自定义关/arena 传的是 loadIndex（0），文件名须带账本口径的原始 id 才能映射回
   *  (stage, seed)。缺省 = 沿用 stageIdx（真实关两者相等）。 */
  replayStageId: number | null = null,
  /**
   * x2 事件 rung（plan/new-era-stop.plan.md §6 R2）：给决策门加 threat-ONSET
   * （均匀 K ∪ 事件 + Δt≥3）。缺省 false = 均匀 K 旧行为（既有调用逐字节不变）。
   * 判决链与部署链必须同值（tools/sim/eval-game-parity.test.ts 钉住）。
   */
  decisionEvents = false,
  /**
   * 决策周期 K（plan/k5-rhythm.plan.md）：均匀决策门 `t % k === 0` 的 k。
   * 缺省 = DEFAULT_DECISION_K（10）⇒ 既有调用逐字节不变；K≠10 由 `--decision-k`
   * 透传（终判：K5 臂必须按 K=5 评估，否则训练/评估节奏不一致）。
   */
  decisionK: number = DEFAULT_DECISION_K,
  /** 兜底实验：前方被挡时从可走方向里挑一个前进（默认 false = 旧行为）。 */
  holdFallback = false,
  /** F3：v6 的 (move, hold) 联合 argmax（默认 true = 部署链同口径）。 */
  jointArgmax = true,
  /** 推理道具偏置：>0 时在「道具近且无敌人」帧给朝道具的 move logits 加分。 */
  pickupBias = 0,
  pickupRadius = 2,
  enemyClearCells = 4,
  /** intent target 规则（2026-11-29）：nearest 缺省 = 旧行为；defense 仅 option 线。 */
  targetMode: OptionTargetMode = 'nearest',
  /** 返回 option 线每局诊断（仅 hier-option；旧策略/旧调用不产该键）。 */
  recordOptionTelemetry = false,
  /** P′-4b 三臂门：低层 per-tick 权重（policy/residual 臂；executor 臂忽略）。 */
  residualWeightsText = '',
  /** P′-4b 三臂：executor | policy | residual；缺省 residual。 */
  residualMode: ResidualMode = 'residual',
  /** P′-4b residual 臂的 α（0..1）。 */
  residualAlpha = 0.5,
  /** P′-4c：低层 option-low 权重（policy='option-low'；α=0 时可不给）。 */
  optionLowWeightsText = '',
  /** P′-4c：option-low 的混合系数 α（0..1）。 */
  optionLowAlpha = 0,
  /** P′-4c 诊断：α=0 也强制 v6 契约（G2 归因臂：契约 vs head/采样）。 */
  optionLowForceV6 = false,
  /** P′-4c 诊断：hold=1 走 legacy 观测量（dir=null/holding=false），只留移动拍的 v6 开火门。 */
  optionLowHoldNull = false,
  /**
   * option 承诺时长（拍）：`HierOptionExecutor.replanEvery` 的覆盖。0/缺省 = 策略默认 30。
   * plan §4.10 拍板 commit=120/240/360，但实现一直恒为 30（`hier-option-executor.ts:150`）
   * ⇒ 承诺粒度从未被测过。只影响 option 线（hier-option / -residual / option-low）。
   */
  replanTicks = 0,
  /**
   * E1 诊断臂（2026-12-03，仅 policy='intent-oracle'）：true ⇒ 算 oracle 意图但
   * **不提交白名单**，exec 跑全链。与默认臂只差 `applyIntent` 一行 ⇒ 差值就是
   * 「候选集粒度」的全部损失。缺省 false = 历史 E1 语义（旧调用逐字节不变）。
   */
  oracleNoFilter = false,
  /** E1 固定意图诊断臂（仅 intent-oracle）：'' = 用 oracle；否则固定该意图。 */
  oracleFixedIntent = '',
  /** option 纯委托诊断臂（仅 hier-option 线）：true ⇒ targetKind 恒 none。 */
  optionDelegate = false,
  /**
   * option 条件强制槽诊断臂（仅 hier-option 线）：满足 `when` 时把槽覆盖成 `slot`。
   * 用于测「基地受压 / 敌人进环时改守」的价值（`reports/failure-attrib-20261203.md`）。
   */
  forceSpec: { slot: number; when: ForceWhen } | null = null,
  /** 条件强制意图白名单（仅 hier-option 线）：满足 when 时换成该意图的 God 白名单。 */
  forceIntentSpec: {
    intent: IntentId
    when: ForceWhen
    lead?: number
    /** `race-gated` 的累计受压门；缺省 0.30。 */
    pressureGate?: number
    /** `race-gated` 的预热窗口数；缺省 0。 */
    pressureWarmup?: number
  } | null = null,
  /**
   * 击杀轨迹（诊断，2026-12-03）：true ⇒ 每 500 拍记一次 `world.killCount`。
   * 用于分「匀速慢」与「后半崩」（`reports/failure-attrib-20261203.md` 的后续）。
   */
  killTraceOn = process.env.KILL_TRACE === '1',
  /**
   * 提前回防阈值（拍，2026-12-04；仅 hier-option 线）：`lead = 敌 ETA − 玩家 ETA ≤ 本值`
   * 时把 HUNT/BREAK 覆盖为 IB_direct 且目标强制基地锚点。0 = 关（旧调用逐字节不变）。
   */
  defenseEta = 0,
  /**
   * HUNT_DEFEND（2026-12-04；仅 hier-option 线）：`0 < lead ≤ lead` 时把导航目标夹到
   * 基地 `radius` 格内（槽与候选链不变）。null = 关（旧调用逐字节不变）。
   */
  huntDefend: { radius: number; lead: number } | null = null,
  /** 槽 1 真 BREAK（2026-12-04，默认 false = 按 HUNT 纯委托，与训练语义一致）。 */
  breakSlot = false,
  /** §170 追击承诺（拍；0 = 关）。hier-option 线：让 HUNT 目标承诺 N 拍。 */
  huntCommitTicks = 0,
  /**
   * 败局归因探针（2026-12-04，默认 null = 关）：非 null 时每 `LOSS_TRACE_STEP` 拍
   * push 一条 `LossTraceSample`，终局再 push 一条 `k:'e'`。只读 world，零 RNG ⇒
   * 开探针不改变轨迹，`--loss-probe` 之外的所有调用逐字节不变。
   */
  lossTrace: LossTraceSample[] | null = null,
  /**
   * 追尾入车道（2026-12-04，默认 0 = 关）：1 ⇒ `params.huntLaneAlignMode = 1`，
   * 长距离追击（navDist > 5，A* 段）把导航目标投影到与目标同列/同行的中间点，
   * 先进入射界轴再沿轴推进。0 ⇒ God 默认链逐字节不变。
   * 与 `--break-slot` / `--hunt-defend` 同批：只影响 God 参数，不改执行器语义。
   */
  huntLaneAlign = 0,
  /**
   * 封线列放宽（2026-12-04，默认 0 = 只守基地本体两列）：1 ⇒ 把保护环侧列
   * （`BASE_POS.col - 1` / `+2`）也纳入 `BaseLaneSeal` 候选。
   */
  sealWideCols = 0,
  /** 封线 leash 距离（格，0 = 用 `DEFAULT_GOD_AI_PARAMS` 的 14）。 */
  sealCellRange = 0,
  /** 冰冻期目标选择放宽（2026-12-04，默认 0）：1 ⇒ 不依赖 spectateDual / aggressive。 */
  freezeBaseAlways = 0,
  /**
   * 冰冻窗口目标规划（2026-12-04）。**`-1`（缺省）= 不写覆盖**，跟
   * `DEFAULT_GOD_AI_PARAMS.freezePlanMode`（当前 2）走 —— 生产口径只能有一个来源。
   * `0` = **显式关**（A/B 的 A 臂必须是旧逻辑，不能靠「恰好是缺省」来表达）；
   * `1/2` = 显式模式。扫描旋钮 `FZ_ETA` / `FZ_RAY` 只在 `> 0` 时生效。
   */
  freezePlan = -1,
  /** Rule AI 逐拍 trace 钩子（缺省 null = 零额外工作，旧调用逐字节不变）。 */
  ruleTrace: ((sample: RuleTraceSample) => void) | null = null,
  /** 仅诊断：ruleCtl 构造后回调（用于包装实例方法抓 tick 内决策快照），不影响轨迹。 */
  onController: ((ctl: GoalController, world: World) => void) | null = null,
): EvalResult {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = difficulty
  world.difficulty = DIFFICULTIES[difficulty] ?? DIFFICULTIES['classic']
  world.rules = RULES[difficulty] ?? DEFAULT_RULES
  world.playerLevel = world.difficulty?.playerStartLevel ?? 0
  world.lives = world.difficulty?.startLives ?? START_LIVES
  // 一命覆写（plan/dodge-item-curriculum.md §1a）：S-Dodge 强制 1 命。必须用真实
  // 竞技场号 arenaId（调用方传的真实 --stage，如 1050）判定——stageIdx 参数是
  // loadStageData 的 loadIndex（arena 恒 0），用它判 isArenaId 恒为 false，曾导致
  // S-Dodge 评估静默用 3 命跑完、胜率虚高（2026-09-01 复核时实证）。
  if (isArenaId(arenaId) && arenaLevelOfId(arenaId) === 'S-Dodge') {
    world.lives = 1
  }
  // M1d（plan/rl-training-config.md §6 双侧同规）：课程 lives/level 覆盖**后生效**
  // （高于 S-Dodge 默认）——课程配置是命数/星级的单一事实来源。
  if (livesOverride !== null) world.lives = livesOverride
  if (playerLevelOverride !== null) world.playerLevel = playerLevelOverride
  // 有效初始生命（覆写后）：S-Dodge 一命 → 1；其余关卡 → difficulty.startLives。
  // 下游 lives 归一与报告均以此为准（此前误用 difficulty.startLives=3，一命局
  // 的 lives 被错算成 1/3）。
  const startLives = world.lives

  // v3.7：policy='intent-exec' → 意图执行器驱动（NN 选意图 + God-AI 白名单子链），
  // 替代 RL 学生模型贪心。intent-weights 经 --intent-weights 单独提供。
  const isIntent = policy === 'intent-exec'
  // P′-4a（2026-11-29）：policy='hier-option' → 6 槽 option 执行器（argmax 贪心评估）。
  const isHierOption = policy === 'hier-option'
  // P′-4b（2026-11-30）：option 执行器 + per-tick 策略的三臂门（executor/policy/residual）。
  const isHierOptionResidual = policy === 'hier-option-residual'
  // P′-4c（2026-12-01）：option 执行器 + option-conditioned 低层 head（显式混合物 μ）。
  const isOptionLow = policy === 'option-low'
  // E1 天花板探针（2026-12-03）：oracle 意图 + 白名单委派；`--oracle-no-filter` 是
  // 「不提交白名单」的诊断臂（exec 跑全链 = God 副本），用来把 E1 的 16pp 拆成
  // 「候选集粒度损失」与「其余」。
  const isIntentOracle = policy === 'intent-oracle'
  // T8.5：policy='goal' → goal-space 执行器驱动（NN 选目标格 + L2 路径跟随 + 契约）。
  const isGoal = policy === 'goal' || policy === 'goal-god'
  // v4.0：policy='god' → 真 God-AI（远程分发口径；此前 'god' 会错误落入 NN+ScriptedInput）。
  // RNG 派生与 simulation-runner.runSimulation 逐字节一致（seed ^ 0x9e3779b9），
  // 远程局与本地局结果可对账。
  const isGod = policy === 'god'
  // Rule AI（2026-12-12）：目标层 inferGoals + 执行器 GoalController，整局面板同口径。
  const isRule = policy === 'rule'
  // goal 层测试（goal-nn-action 1a）：frozen StudentNet + 外部目标硬掩码。
  const isGoalMasked = policy === 'nn-goal'
  const model =
    policy === 'nn' || isGoalMasked
      ? (buildModelFromText(weightsText) as unknown as RolloutModel)
      : null
  // B1 v6 判据 = 权重（`usesHoldFire3`，即 `hold_head.*` 存在）：与 TS 推理 /
  // export-rl-rollout / build_ppo 同一契约。它决定掩码宽度、move 的 decode（无 STOP 类）、
  // 是否采第三头。
  const v6 = model?.usesHoldFire3 === true
  const scripted = new ScriptedInput(v6)
  let exec:
    | IntentExecutor
    | HierOptionExecutor
    | HierOptionResidualExecutor
    | OptionLowExecutor
    | GoalExecutor
    | GodAIInput
    | IntentOracleProbe
    | null = null
  /** Rule AI 执行器（仅 policy='rule' 非 null）；目标层注入在循环里按 RULE_EVERY 拍做。 */
  let ruleCtl: GoalController | null = null
  // 承诺粒度覆盖：0/缺省 ⇒ undefined ⇒ 执行器默认（30），旧调用逐字节不变。
  const replanEvery = replanTicks > 0 ? replanTicks : undefined
  // God 参数覆盖（只装非默认项；空对象 ⇒ 不传 godParams ⇒ 旧路径逐字节不变）。
  const godOverride: {
    huntCommitTicks?: number
    huntLaneAlignMode?: number
    baseLaneSealWideCols?: number
    baseLaneSealCellRange?: number
    freezeBaseAlways?: number
    freezePlanMode?: number
    freezeThreatEta?: number
    freezePlanRayMax?: number
  } = {}
  if (huntCommitTicks > 0) godOverride.huntCommitTicks = huntCommitTicks
  if (huntLaneAlign > 0) godOverride.huntLaneAlignMode = 1
  if (sealWideCols > 0) godOverride.baseLaneSealWideCols = 1
  if (sealCellRange > 0) godOverride.baseLaneSealCellRange = sealCellRange
  if (freezeBaseAlways > 0) godOverride.freezeBaseAlways = 1
  if (freezePlan > 0) {
    godOverride.freezePlanMode = 1
    // 扫描旋钮（只在 `freezePlan > 0` 的试验臂上生效，缺省不写 ⇒ 生产路径不变）：
    // `FZ_ETA` = freezeThreatEta（威胁门，拍）、`FZ_RAY` = freezePlanRayMax
    // （对齐射线途经砖数上限，0 合法 = 只认完全畅通）。
    const modeEnv = Number(process.env.FZ_MODE)
    if (Number.isFinite(modeEnv) && modeEnv >= 2) godOverride.freezePlanMode = modeEnv
    const etaEnv = Number(process.env.FZ_ETA)
    if (Number.isFinite(etaEnv) && etaEnv > 0) godOverride.freezeThreatEta = etaEnv
    const rayEnv = Number(process.env.FZ_RAY)
    if (Number.isFinite(rayEnv) && rayEnv >= 0) godOverride.freezePlanRayMax = rayEnv
  }
  const hasGodOverride = Object.keys(godOverride).length > 0
  if (isIntent) {
    exec = new IntentExecutor(world, {
      weightsText: intentWeightsText,
      rng: new RNG((seed ^ 0x9e3779b9) >>> 0), // §47：执行器内部 God-AI 独立 RNG
    })
  } else if (isHierOption) {
    exec = new HierOptionExecutor(world, {
      weightsText: intentWeightsText,
      rng: new RNG((seed ^ 0x9e3779b9) >>> 0), // 与 intent-exec 同源 RNG
      targetMode,
      replanEvery,
      optionDelegate,
      defenseEta,
      huntDefend,
      breakSlot,
      ...(hasGodOverride ? { godParams: { ...DEFAULT_GOD_AI_PARAMS, ...godOverride } } : {}),
      turnDiscipline: TURN_DISCIPLINE,
      turnHysteresis: TURN_HYSTERESIS,
      targetModeRule: TARGET_MODE_RULE,
      forceSlot: forceSpec ? makeForceSlot(forceSpec.slot, forceSpec.when) : undefined,
      forceIntent: forceIntentSpec
        ? makeForceIntent(
            forceIntentSpec.intent,
            forceIntentSpec.when,
            forceIntentSpec.lead,
            forceIntentSpec.pressureGate,
            forceIntentSpec.pressureWarmup,
          )
        : undefined,
    })
  } else if (isHierOptionResidual) {
    exec = new HierOptionResidualExecutor(world, {
      optionWeightsText: intentWeightsText,
      lowWeightsText: residualWeightsText,
      mode: residualMode,
      alpha: residualAlpha,
      // 混合同源 RNG（与 option 执行器分开；同 seed 可复现）。
      rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
      targetMode,
      replanEvery,
    })
  } else if (isOptionLow) {
    exec = new OptionLowExecutor(world, {
      optionWeightsText: intentWeightsText,
      lowWeightsText: optionLowWeightsText,
      alpha: optionLowAlpha,
      rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
      mixRng: new RNG((seed ^ 0x85ebca6b) >>> 0),
      targetMode,
      forceV6: optionLowForceV6,
      holdNull: optionLowHoldNull,
      replanEvery,
    })
  } else if (isGoal) {
    exec = new GoalExecutor(world, {
      weightsText: goalWeightsText,
      rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
      promiseTicks: promiseTicks || undefined,
      recordTrace: false,
      followGodNav: policy === 'goal-god',
    })
  } else if (isGod) {
    exec = new GodAIInput(
      world,
      { ...DEFAULT_GOD_AI_PARAMS, ...godOverride },
      new RNG((seed ^ 0x9e3779b9) >>> 0),
    )
  } else if (isIntentOracle) {
    exec = new IntentOracleProbe(world, {
      // 与 intent-exec 同源 RNG 派生（同 seed 可复现；两臂 CRN 的对账基础）。
      seed: (seed ^ 0x9e3779b9) >>> 0,
      replanEvery,
      noFilter: oracleNoFilter,
      fixedIntent: oracleFixedIntent ? (oracleFixedIntent as IntentId) : undefined,
    })
  } else if (isRule) {
    ruleCtl = buildRuleController(world)
    if (onController !== null) onController(ruleCtl, world)
  }
  // goal 层测试：nn-goal 的转向器（外部目标源 = GOAL_SOURCE env，缺省 'god'）。
  // GOAL_BIAS > 0 ⇒ 1b-posthoc 软偏置（logits += β·align），否则 1a 硬掩码。
  let goalSteering: GoalSteering | null = null
  let goalGod: GodAIInput | null = null
  let goalBias = Number.NaN
  if (isGoalMasked) {
    const src = process.env.GOAL_SOURCE === 'heuristic' ? 'heuristic' : 'god'
    if (src === 'god') {
      goalGod = new GodAIInput(
        world,
        { ...DEFAULT_GOD_AI_PARAMS },
        new RNG((seed ^ 0x9e3779b9) >>> 0),
      )
    }
    goalSteering = new GoalSteering(src, goalGod)
    const rawBias = Number(process.env.GOAL_BIAS)
    if (Number.isFinite(rawBias) && rawBias > 0) goalBias = rawBias
  }
  // opening 接管态提前声明：ai 需要按运行期状态决定用谁的动作（wrapper 闭包读它们）。
  let openingCtrl: OpeningController | null = null
  let openingDone = false
  const baseAi = (ruleCtl ?? exec ?? scripted) as InputLike
  // 方案 A 的「卡住」判据：玩家连续零位移拍数（上一拍结束时的值，wrapper 在 tick 前读）。
  // 名字避开已有的 `stuckStreak`（那个按「格」变化判，语义不同）。
  let openingStuckStreak = 0
  const ai = new OpeningOverride(
    baseAi,
    scripted,
    () => {
      if (openingCtrl === null || openingDone) return false
      // 0 = 不启用按需（全时段接管，旧行为）。
      if (openingStuckTicks > 0 && openingStuckStreak < openingStuckTicks) return false
      return true
    },
    openingMoveOnly,
  )
  const sim = new Simulation(world, ai as InputLike)
  // 调用方已对 arena 传 loadIndex=0（killScore 缩放不进 arena，见 main 解析处）
  world.loadStageData(stage, stageIdx)
  // v4.0：reset 当前输入（GodAIInput 的关卡自适应在 reset() 里做——此前固定
  // scripted.reset() 使远程 god 局用默认参数打，与本地 runSimulation 不等价）。
  ai.reset()
  if (goalGod) goalGod.reset()

  // ── Hybrid opening (--opening-connect) ─────────────────────────────────
  // 只在 policy=nn 且显式开开关时接管；bare 路径连对象都不构造。
  // 部署口径 = 全局出袋（用户 2026-11-14 裁定）；训练 rollout 用同一个 controller。
  // 条件接管（归因臂）：strict 已连通的关保持 bare，避免给本来正常的关白加开局。
  // 2026-12-03：option 线也支持（原实现只 `policy === 'nn'`，而 option 线的动作来自
  // `exec` 而非 `scripted`，接管等于没接）。判据仍是「P1↔P2 不连通才接管」。
  // 2026-12-03 追加 `god`：**教师对照臂** —— 给 God-AI 也套同一个按需接管（A10），
  // 用来分开「opening 是通用补丁」还是「专治 NN 卡住」。God 的输入对象同样实现了
  // `getMoveDirection/isFiring`，`OpeningOverride` 无需区分实现者。
  let openingWanted =
    openingConnect && (policy === 'nn' || policy === 'hier-option' || policy === 'god')
  // 默认条件接管（用户 2026-11-15 拍板）：strict 已连通的关不抢方向盘，让 NN 自己学。
  // --opening-all / OPENING_ALL=1 只作 A/B 的全局臂。
  if (openingWanted && !openingAll) {
    const sp = world.playerSpawnPoint
    const p1 = { col: sp.col, row: sp.row }
    const p2 = { col: computePlayer2SpawnCol(sp.col), row: sp.row }
    openingWanted = !evaluateCorridor(world.tileMap, p1, p2).connected
  }
  // 体检按控制器的同口径剔除敌人流弹（planned=false）：它只 trace 不 abort，不算教练违规。
  // onTrace 始终挂上（只在砖消失时触发，开销可忽略）；OPENING_TRACE=1 才额外打印。
  const enemyCentralKeys = new Set<string>()
  openingCtrl = openingWanted
    ? new OpeningController({
        exitPocket: !openingNoExit,
        onTrace: (e: OpeningTraceEvent) => {
          if (e.kind === 'central_gone' && !e.planned) enemyCentralKeys.add(`${e.col},${e.row}`)
          if (process.env.OPENING_TRACE === '1') {
            console.error(
              `[opening-trace] central_gone col=${e.col} row=${e.row} planned=${e.planned}`,
            )
          }
        },
      })
    : null
  openingReport = null
  let openingRingSolid0: boolean[] = []
  let openingCentralKeys0 = new Set<string>()
  let openingBricks0 = 0
  if (openingCtrl) {
    openingRingSolid0 = RING_CELLS.map((c) => {
      const t = world.tileMap.get(c.col, c.row)
      return t === 'brick' || t === 'steel' || t === 'base'
    })
    openingCentralKeys0 = new Set(centralBrickCells(world.tileMap).map((c) => `${c.col},${c.row}`))
    openingBricks0 = countBrickTiles(world)
    openingReport = {
      activeTicks: 0,
      bricksBroken: 0,
      p1p2Connected: false,
      enemyConnected: false,
      corridorBand: null,
      corridorLength: 0,
      corridorRelaxed: false,
      exitPocketDone: false,
      exitPocketTicks: 0,
      abortReason: null,
      baseRingBreach: 0,
      centralBreachCells: 0,
      hardConstraintOk: true,
      nullTicks: 0,
      nullTurned: 0,
      nullTurnedUp: 0,
      nullMoved: 0,
    }
  }

  // 录制（可选）：采样点契约与 simulation-runner 一致——loadStageData → reset →
  // startNew（克隆初始快照），循环内 sim.tick() → recordFrame → endFrame。
  const recorder = replayDir ? new InputRecorder() : null
  if (recorder) recorder.startNew(world)

  const encoder = new ObsEncoder()

  const tel: Telemetry = {
    enemyTotal: (stage as { enemyCount?: number })?.enemyCount ?? ENEMIES_PER_STAGE,
    startLives,
    playerDeaths: 0,
    playerShots: 0,
    powerUpsSpawned: 0,
    powerUpsCollected: 0,
    starsCollected: 0,
    baseWallTotal: countBaseWall(world),
    baseWallIntact: countBaseWall(world),
    basePressureSum: 0,
    basePressureSamples: 0,
    cellsVisited: new Set<number>(),
    firstKillTick: undefined,
    enemyHits: 0,
    playerHits: 0,
    playerDamageTaken: 0,
    puSpawnBomb: 0,
    puSpawnTank: 0,
    puSpawnFreeze: 0,
    puSpawnShield: 0,
    puSpawnStar: 0,
    puGotBomb: 0,
    puGotTank: 0,
    puGotFreeze: 0,
    puGotShield: 0,
    puGotOther: 0,
    stuckTicks: 0,
    dangerTicks: 0,
    threatTicks: 0,
    dmgFirst600: 0,
    backHits: 0,
    sideHits: 0,
    frontHitsExempt: 0,
    farHits: 0,
    geoFallback: 0,
    onLaneTicks: 0,
    onLaneExemptTicks: 0,
    onLaneMoveTicks: 0,
    onLaneHoldFireTicks: 0,
    stopTicks: 0,
    fireHeldTicks: 0,
    wallPressTicks: 0,
    aliveTicks: 0,
    nearEnemy4Ticks: 0,
    damageWhileLow: 0,
    damageTicks: [],
    damageAmounts: [],
    encl1Ticks: 0,
    encl2Ticks: 0,
    encl3pTicks: 0,
    enclMax: 0,
    aimHits: 0,
    aimHitDistSum: 0,
    aimBricks: 0,
    aimIgnited: 0,
    aimMisses: 0,
    hurtWeight: 0,
    enclWeightTicks: 0,
    cornerWeightTicks: 0,
    // metrics v11（idx74–75）。
    nearSqSum: 0,
    postHitLaneTicks: 0,
    freezeShieldWindowTicks: 0,
    hitsInFreezeShieldWindow: 0,
    deathDerivedShieldTicks: 0,
    thCostBreach: 0,
    thCostBreachAimed: 0,
    thCostDirect: 0,
    thCostDirectAimed: 0,
    thShotsAtBaseCum: 0,
    hitsByKind: [0, 0, 0, 0],
    killsByKind: [0, 0, 0, 0],
    exposureByKind: [0, 0, 0, 0],
    firstHitKind: null,
    firstKillKind: null,
    killOrder: [],
    killerKinds: [],
    kindById: new Map<number, TankKind>(),
    ringEnterTick: new Map<number, number>(),
    ringIntruders: 0,
    ringKills: 0,
    ringEscaped: 0,
    ringTtkSum: 0,
    baseIntruderTicks: 0,
  }
  const postThaw = createPostThawState()
  // 环心（基地 2×2 的中心）：只算一次，逐 tick 复用。
  const ringCx = (BASE_POS.col + 1) * CELL
  const ringCy = (BASE_POS.row + 1) * CELL
  const seenPuIds = new Set<number>()
  let prevLivePuIds = new Set<number>()
  let puLiveScratch = new Set<number>()
  /** metrics v9：bulletId → **开火时刻** shooter 中心格键（与 export-rl-rollout 同式；
   *  理由见 hit-geometry.ts::fireOriginCellKey —— 命中侧不能用弹的当前坐标反推开火点）。 */
  const fireOriginByBullet = new Map<number, number>()
  // ---- aim-dodge-levers：shield tracker + shot registry（**与 export-rl-rollout 共用
  // `aim-shot-registry.ts`**；评估侧无行序 ⇒ 结算即计数、无回写补丁，§3.5）----
  const shieldWin = createShieldWindow()
  /** metrics v11：热线窗（**每局一个实例**；R10：严禁模块级状态）。 */
  const hotLane = createHotLaneWindow()
  const shotRegistry: AimShotTable = new Map()
  const settleAimShot = (id: number, isPlayer: boolean): AimShotRec | null =>
    takeAimShot(shotRegistry, id, isPlayer)
  const settleHurtShot = (id: number): void => {
    const rec = takeAimShot(shotRegistry, id, false)
    if (rec && rec.laneWeight > 0) tel.hurtWeight += rec.laneWeight
  }
  // stuck 检出状态（与 export-rl-rollout 同式；上报取 max streak）。
  let stuckStreak = 0
  let stuckMax = 0
  let prevCol = -1
  let prevRow = -1

  let t = 0
  // Rule AI 目标注入状态（仅 policy='rule' 使用）：与整局面板同口径——每 RULE_EVERY 拍
  // 重算 inferGoals，签名不变不重注入；基地兜底激活时也不注入（面板 `!ctl.baseFallbackActive`）。
  let ruleLastDecision = -RULE_EVERY
  let ruleLastSig = ''
  /** 规则目标签名的数值快照（避免每 12 拍拼字符串；相等语义与 ruleGoalSignature 一致）。 */
  let ruleSigCur: number[] = []
  let ruleSigPrev: number[] = []
  /** 连续「目标层有目标、执行器无目标」拍数：冻结恢复（见 `HOLD_REINJECT_TICKS`）。 */
  let ruleHoldRun = 0
  let outcome: SimOutcome = 'max_ticks'
  let lossDetail: 'base_destroyed' | 'lives_exhausted' | undefined
  // 新纪元死刑通道（plan §2 #9/P1-2 方案 a）：决策动作直方图 + 物理 idle 计数 + stop 段长。
  // 只读诊断（不进 World、不进 metrics 列、不进 telemetry），旧消费方忽略新字段。
  // 非 nn 策略（god 等）不走下面的决策分支 ⇒ decisions==0，读数方以后者缺席为无信号。
  const moveHist = [0, 0, 0, 0, 0]
  let decisions = 0
  let idleTicks = 0
  // 卡住归因（§212）：`STUCK_TRACE=1` 才分配；三个变量与 `--opening-stuck` 同判据。
  const stuckRecords: StuckRecord[] = []
  let stuckRun = 0
  let stuckIdx = -1
  let runStartX = 0
  let runStartY = 0
  let prevReq: string | null = null
  let reqFlips = 0
  const ringBuf: Array<Record<string, number | string | null>> = []
  const stopRuns: number[] = []
  let curStopRun = 0
  // R2 决策门（唯一实现）：逐 tick 喂；`--decision-events` = 均匀 K ∪ threat-ONSET + Δt≥3。
  const gateCfg = createDecisionGateConfig(decisionEvents, decisionK)
  const gate = createDecisionGateState()
  // ---- 探针状态（--probe / --ablate-extra；缺省全关 ⇒ 报告 schema 逐字节不变）----
  const probeOn = probeFlag
  const ablateGroups = ablateSpec
    ? ABLATE_GROUPS.filter((g) =>
        ablateSpec
          .split(',')
          .map((s: string) => s.trim())
          .includes(g[0]),
      )
    : []
  // v7 预备：obs 通道消融（`--ablate-ch 16,17`）。与 `--ablate-extra` 是两套：前者清 conv 输入通道，
  // 后者清头输入的 extra 列。E2 的接线闸用它（`--ablate-extra` 看不见 obs 通道）。
  const ablateChRaw = ablateChSpec ? ablateChSpec.split(',').map((x) => Number(x.trim())) : []
  const ablateChList = ablateChRaw.filter((n) => Number.isInteger(n) && n >= 0 && n < OBS_CHANNELS)
  if (ablateChRaw.length !== ablateChList.length) {
    // 响亮告警：越界通道号（例如 E2 还没落地时传 16,17）会被静默丢掉 —— 那等于在测空气。
    console.error(
      `[export-eval-game] --ablate-ch 丢弃了越界通道 ${JSON.stringify(ablateChRaw.filter((n) => !ablateChList.includes(n)))}（OBS_CHANNELS=${OBS_CHANNELS}）⇒ 本次消融只覆盖 ${JSON.stringify(ablateChList)}`,
    )
  }
  const ablateChOn = ablateChList.length > 0
  const ablateOn = ablateGroups.length > 0 || ablateChOn
  const probe = {
    ticks: 0,
    decisions: 0,
    movedTicks: 0,
    pressedStillTicks: 0,
    holdTicks: 0,
    holdDecisions: 0,
    holdPredicted: 0,
    holdForced: 0,
    holdForcedPredicted: 0,
    holdVoluntary: 0,
    holdForcedMoveHist: [0, 0, 0, 0],
    puOnFieldTicks: 0,
    puNearTicks: 0,
    puDistSum: 0,
    stillWallTicks: 0,
    stillTankTicks: 0,
    stillBoundTicks: 0,
    stillFreeTicks: 0,
    baseFirstBreakTick: -1,
    freeDirHist: [0, 0, 0, 0],
    postBreakTicks: 0,
    postBreakNearBaseTicks: 0,
    postBreakDistSum: 0,
    stuckMaxTicks: 0,
    stuckTicksCum: 0,
    wallPressTicks: 0,
    cooldownRejectTicks: 0,
    shotsAtBaseCum: 0,
    bulletsAtBaseTicks: 0,
  }
  /** §11.5：已计入 `shotsAtBaseCum` 的敌弹 id（按弹去重）。 */
  const seenBaseBulletIds = new Set<number>()
  const threatOut: ThreatSplit = {
    breach: 0,
    breachAimed: 0,
    direct: 0,
    directAimed: 0,
    bulletsAtBase: 0,
  }
  const ablate = {
    decisions: 0,
    groups: {} as Record<
      string,
      {
        flipsMove: number
        flipsFire: number
        flipsHold: number
        dMove: number
        dFire: number
        dValue: number
      }
    >,
  }
  for (const g of ablateGroups)
    ablate.groups[g[0]] = {
      flipsMove: 0,
      flipsFire: 0,
      flipsHold: 0,
      dMove: 0,
      dFire: 0,
      dValue: 0,
    }
  for (const ch of ablateChList)
    ablate.groups[`ch${ch}`] = {
      flipsMove: 0,
      flipsFire: 0,
      flipsHold: 0,
      dMove: 0,
      dFire: 0,
      dValue: 0,
    }
  let ablateScratch: Float32Array | null = null
  let ablateObsScratch: Uint8Array | null = null

  const killTraceArr: number[] | null = killTraceOn ? [] : null
  // 败局归因探针：敌车 id → 首次向基地/环墙开火的拍（`--loss-probe` 独有状态）。
  // 判据直接复用 `bulletHitsBaseOrRing`（`src/ai/threat-budget.ts:457`，与
  // `thShotsAtBaseCum` 同源）——**这是「敌人开始打基地」的最早可观测时刻**，
  // 不是「基地掉血」（那时已经晚了：砖环先被打穿，满血到碎还有 400+ 拍）。
  const lossBaseShot: Map<number, { tick: number; kind: number }> | null = lossTrace
    ? new Map()
    : null
  // 每发弹只投影一次（子弹存活几十拍，不去重会重复计数）。
  const lossSeenBullet: Set<number> | null = lossTrace ? new Set() : null
  // 决策链赢家读取器（`--loss-probe` 专用；`exec` 只在 policy=god 时是 GodAIInput）。
  // 其它执行器没有 `_lastBranch` ⇒ 返回空串，探针字段留空即可，不影响任何判据。
  const lossBranchOf = (): string =>
    (exec as unknown as { _lastBranch?: string } | null)?._lastBranch ?? ''
  const lossTargetOf = (): number =>
    (exec as unknown as { _lastSelectTargetId?: number } | null)?._lastSelectTargetId ?? -1
  const lossMoveOf = (): string =>
    (exec as unknown as { _moveDir?: string | null } | null)?._moveDir ?? ''
  while (t < maxTicks) {
    // 击杀轨迹（诊断）：每 500 拍一次快照；只读 world.killCount，零 RNG。
    if (killTraceArr && t % 500 === 0) killTraceArr.push(world.killCount)
    // 首次「射向基地/环墙」：每 tick 扫在飞敌弹，只对新弹做一次弹道投影。
    if (lossBaseShot && lossSeenBullet) {
      const flying = world.bullets
      for (let i = 0; i < flying.length; i++) {
        const b = flying[i]
        if (b.isPlayer || b.allegiance !== 'enemy' || lossSeenBullet.has(b.id)) continue
        lossSeenBullet.add(b.id)
        if (!bulletHitsBaseOrRing(world, b)) continue
        const oid = b.ownerId
        if (!lossBaseShot.has(oid)) {
          const ki = enemyKindIndex(b.ownerKind)
          lossBaseShot.set(oid, { tick: t, kind: ki })
        }
      }
    }
    // 败局归因探针（诊断）：每 LOSS_TRACE_STEP 拍一条；只读 world，零 RNG。
    if (lossTrace && t % LOSS_TRACE_STEP === 0)
      lossTrace.push(sampleLossTrace(world, t, 's', lossBranchOf(), lossTargetOf(), lossMoveOf()))
    // metrics v13（切片 5）：成本流按**决策步**采样（与 rollout `buildMetricsRow` 同刻；
    // 逐拍累加会差 K 倍）。四轴只依赖世界状态，不读策略 ⇒ 各 policy 同口径。
    if (t % decisionK === 0) {
      threatSplit(world, threatOut)
      tel.thCostBreach += Math.min(2, threatOut.breach)
      tel.thCostBreachAimed += Math.min(2, threatOut.breachAimed)
      tel.thCostDirect += Math.min(2, threatOut.direct)
      tel.thCostDirectAimed += Math.min(2, threatOut.directAimed)
    }
    // v3.7：意图执行器每 tick 内部自决（replan 帧跑 NN），无需手动 forward。
    if (policy === 'nn' || policy === 'nn-goal') {
      if (decisionDue(t, world, gate, gateCfg)) {
        // 编码**只在决策 tick**（与 export-rl-rollout.ts 的 §368 提速③ 同式，2026-09-22 补上）：
        // obs 只被下一行的 forward 消费，而 forward 每 K 个 tick 才跑一次 ⇒ 原先把
        // encode 放在守卫外是每 tick 白编码（K=10 ⇒ 9 次浪费）。代价不小：编码器 14–18 µs/次，
        // 大头是上帝 AI 的 killAssessment（obs 规格要求的一段重计算，不是平凡数组填充）。
        // 实测单局省 ~20 ms = eval 单局游戏时间 −4.2%，且报告逐字段相同（卷积优化计划 §4.7.4
        // 的真 A/B：outcome/ticks/win/score/kills/hitRate/pickups 全同）。
        // 这条会随内核优化变得更值钱：浪费占比 ≈ 9 × 编码µs / featuresµs。
        encoder.encode(world)
        model!.forward(encoder.obs, encoder.scalars, encoder.extra)
        if (t === 0 && EVAL_DEBUG) {
          console.error(
            `[dbg] weightsSha=${new Bun.CryptoHasher('sha256').update(weightsText).digest('hex').slice(0, 12)} move=[${Array.from(model!.moveLogits).map((x) => x.toFixed(2)) as unknown as string}] fire=[${Array.from(model!.fireLogits).map((x) => x.toFixed(2)) as unknown as string}]`,
          )
        }
        // v6：掩码 9 宽（move4/fire3/hold2）；legacy 7 宽（move5/fire2）。
        const masks = computeMasks(world, v6)
        if (ablateOn) {
          // 消融探针：干净 logits 已在手；逐组清零 extra 重跑前向，记 argmax 翻转与 logit 位移，
          // 最后把干净 logits 写回 —— 采样动作与无探针跑逐字节相同（轨迹不受探针影响）。
          ablate.decisions++
          const ex = encoder.extra
          if (!ablateScratch || ablateScratch.length !== ex.length)
            ablateScratch = new Float32Array(ex.length)
          const cleanMove = Float32Array.from(model!.moveLogits)
          const cleanFire = Float32Array.from(model!.fireLogits)
          const cleanHold = model!.holdLogits ? Float32Array.from(model!.holdLogits) : null
          const cleanValue = Float32Array.from(model!.valueOut)
          const baseMv = argmaxCat(cleanMove, masks.move)
          const baseFr = argmaxCat(cleanFire, masks.fire)
          // v6：hold 掩码跟**该组自己的 move** 走（base = clean move）。
          const holdFor = (moveIdx: number): number[] => {
            masks.hold[0] = 1
            masks.hold[1] = 1
            restrictAdvanceMask(world, moveIdx, masks)
            return masks.hold
          }
          const baseHd = v6 && cleanHold ? argmaxCat(cleanHold, holdFor(baseMv)) : 0
          for (const [name, a, b] of ablateGroups) {
            ablateScratch.set(ex)
            for (let i = a; i < b && i < ex.length; i++) ablateScratch[i] = 0
            model!.forward(encoder.obs, encoder.scalars, ablateScratch)
            const rec = ablate.groups[name]
            const gMv = argmaxCat(model!.moveLogits, masks.move)
            if (gMv !== baseMv) rec.flipsMove++
            if (argmaxCat(model!.fireLogits, masks.fire) !== baseFr) rec.flipsFire++
            if (v6 && model!.holdLogits && argmaxCat(model!.holdLogits, holdFor(gMv)) !== baseHd)
              rec.flipsHold++
            for (let i = 0; i < cleanMove.length; i++)
              rec.dMove += Math.abs(model!.moveLogits[i] - cleanMove[i])
            for (let i = 0; i < cleanFire.length; i++)
              rec.dFire += Math.abs(model!.fireLogits[i] - cleanFire[i])
            rec.dValue += Math.abs((model!.valueOut[0] ?? 0) - (cleanValue[0] ?? 0))
          }
          // ---- 通道消融（--ablate-ch）：逐通道清零后重跑前向 ----
          // 用独立的 obs 缓冲，`encoder.obs` 本身不动 ⇒ 采样动作与无探针跑逐字节相同。
          if (ablateChOn) {
            if (!ablateObsScratch || ablateObsScratch.length !== encoder.obs.length) {
              ablateObsScratch = new Uint8Array(encoder.obs.length)
            }
            const plane = BOARD * BOARD
            for (const ch of ablateChList) {
              ablateObsScratch.set(encoder.obs)
              const base = ch * plane
              ablateObsScratch.fill(0, base, base + plane)
              model!.forward(ablateObsScratch, encoder.scalars, ex)
              const rec = ablate.groups[`ch${ch}`]
              const gMv = argmaxCat(model!.moveLogits, masks.move)
              if (gMv !== baseMv) rec.flipsMove++
              if (argmaxCat(model!.fireLogits, masks.fire) !== baseFr) rec.flipsFire++
              if (v6 && model!.holdLogits && argmaxCat(model!.holdLogits, holdFor(gMv)) !== baseHd)
                rec.flipsHold++
              for (let i = 0; i < cleanMove.length; i++)
                rec.dMove += Math.abs(model!.moveLogits[i] - cleanMove[i])
              for (let i = 0; i < cleanFire.length; i++)
                rec.dFire += Math.abs(model!.fireLogits[i] - cleanFire[i])
              rec.dValue += Math.abs((model!.valueOut[0] ?? 0) - (cleanValue[0] ?? 0))
            }
            model!.forward(encoder.obs, encoder.scalars, ex) // 复原（下一段会再写回干净 logits）
          }
          model!.moveLogits.set(cleanMove)
          model!.fireLogits.set(cleanFire)
          if (cleanHold && model!.holdLogits) model!.holdLogits.set(cleanHold)
          model!.valueOut.set(cleanValue)
        }
        // 推理道具偏置（默认 0）：只在「道具近 + 无敌人 + 方向可走」时给 move 加分。
        let moveScores: Float32Array = model!.moveLogits
        if (v6 && pickupBias > 0) {
          const p = world.player
          if (p) {
            const pu = new Float64Array(2)
            const d = nearestPickupCenter(world, pu)
            if (d >= 0 && d <= pickupRadius && nearestEnemyDistPx(world) > enemyClearCells * CELL) {
              const dx = pu[0] - (p.x + p.w / 2)
              const dy = pu[1] - (p.y + p.h / 2)
              const dir =
                Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
              const idx = MOVE4_DECODE.indexOf(dir)
              if (idx >= 0 && corridorCells(world, p, dir, 1) > 0) {
                const copy = Float32Array.from(model!.moveLogits)
                copy[idx] += pickupBias
                moveScores = copy
              }
            }
          }
        }
        let mv = argmaxCat(moveScores, masks.move)
        if (isGoalMasked && goalSteering) {
          // 每 tick 先跑 God 全链（reflex 层 + 导航目标刷新）；eval 期可接受。
          if (goalGod) {
            goalGod.getMoveDirection()
            goalGod.isFiring()
          }
          const goal = goalSteering.maskForTick(world, t),
            goalCell = goalSteering.currentGoal
          if (goalBias > 0 && goalCell) {
            // 1b-posthoc：软偏置 logits += β·align（诱导不禁止，保留机动）。
            const align = goalMoveBias(world, goalCell.col, goalCell.row)
            const biased = new Float32Array(model!.moveLogits.length)
            for (let i = 0; i < 5; i++) biased[i] = moveScores[i] + goalBias * align[i]
            mv = argmaxCat(biased, masks.move)
          } else {
            // 1a：硬掩码，禁背离目标。
            const combined: number[] = [0, 0, 0, 0, 0]
            for (let i = 0; i < 5; i++) combined[i] = masks.move[i] === 1 && goal[i] === 1 ? 1 : 0
            mv = argmaxCat(moveScores, combined)
          }
        }
        const fr = argmaxCat(model!.fireLogits, masks.fire)
        // v6 第三头（hold：0 advance / 1 turn-only）。掩码按**最终执行**的 mv 重算；
        // 保留朝向/转向；legacy 没有这个头 ⇒ 恒 0。
        masks.hold[0] = 1
        masks.hold[1] = 1
        if (v6) restrictAdvanceMask(world, mv, masks)
        // F3（2026-11-12）：(move, hold) 联合 argmax——只在 hold 头自己想前进、
        // top move 被墙挡住时，改选「最好的可走方向 + advance」；不影响想停的帧。
        // 旧实现先 argmax(move) 再掩 hold，会白掉一拍。
        if (v6 && jointArgmax && model!.holdLogits && world.player) {
          const p = world.player
          const hl = model!.holdLogits
          let best = -Infinity
          let bm = mv
          let bh = 0
          for (let m = 0; m < 4; m++) {
            const dir = MOVE4_DECODE[m] ?? MOVE4_DECODE[0]
            const advanceOk = corridorCells(world, p, dir, 1) > 0
            for (let h = 0; h < 2; h++) {
              if (h === 0 && !advanceOk) continue
              const s = moveScores[m] + hl[h]
              if (s > best) {
                best = s
                bm = m
                bh = h
              }
            }
          }
          mv = bm
          masks.hold[0] = bh === 0 ? 1 : 0
          masks.hold[1] = bh === 1 ? 1 : 0
        }
        // 兜底实验（2026-11-12）：前方 1 格被挡时，不选 hold=1 停住，改从 4 向里
        // 挑一个可走方向（当前 → 右转 → 左转 → 反向），并强制 advance。4 向全被挡
        // （真围死）才保持原样。默认关，旧读数逐字节不变。
        if (v6 && holdFallback && masks.hold[0] === 0) {
          const p = world.player
          if (p) {
            for (const cand of [mv, (mv + 1) % 4, (mv + 3) % 4, (mv + 2) % 4]) {
              if (corridorCells(world, p, MOVE4_DECODE[cand] ?? MOVE4_DECODE[0], 1) > 0) {
                mv = cand
                masks.hold[0] = 1
                masks.hold[1] = 0 // 强制前进，不许再用 turn-only 代替
                break
              }
            }
          }
        }
        const hd = v6 && model!.holdLogits ? argmaxCat(model!.holdLogits!, masks.hold) : 0
        // 2026-11-12：拆「被迫 hold」（advance 被 restrictAdvanceMask 屏蔽）与
        // 「主动 hold」（hold 头在合法集合里选 1）。两者都计入 stopTicks，
        // 但前者是走位/贴墙问题，后者才是策略/头权重问题。
        if (probeOn && v6) {
          const forced = masks.hold[0] === 0
          probe.holdDecisions++
          if (hd === 1) probe.holdPredicted++
          if (forced) {
            probe.holdForced++
            probe.holdForcedMoveHist[mv]++
          }
          if (forced && hd === 1) probe.holdForcedPredicted++
          if (!forced && hd === 1) probe.holdVoluntary++
        }
        // 顶钢空枪门（默认关）：只抑制「即将发射方向首阻弹格是 steel、且
        // lane 内没有可命中敌」的发射；fr=2 且转向会被拒时引擎本来就跳过，
        // 不在此处理。与 `NNInput` 的 `skipSteelOnlyShots` 同谓词（`steelOnlyShot`）。
        let fire = fr
        if (skipSteelOnlyShots && v6 && fire !== 0 && world.player) {
          const bp = world.player
          let shotDir: Direction | null = null
          if (fire === 1) {
            shotDir = bp.prevMoveDir ?? bp.dir
          } else {
            const mvDir = MOVE4_DECODE[mv] ?? null
            if (mvDir && turnWillCommit(world, bp, mvDir, (world.frame + 1) * TICK_MS)) {
              shotDir = mvDir
            }
          }
          if (shotDir && steelOnlyShot(world, bp, shotDir)) fire = 0
        }
        // B8 通用废射门 / B10 预测门（默认关）：B1 的超集（B8）/ 加预测外推（B10）。
        // fr=2 且转向会被拒时引擎本来就跳过，不在此处理；砖由 B2 管，谓词内豁免。
        if ((suppressUselessFire || suppressLeadMissFire) && v6 && fire !== 0 && world.player) {
          const bp = world.player
          let shotDir: Direction | null = null
          if (fire === 1) {
            shotDir = bp.prevMoveDir ?? bp.dir
          } else {
            const mvDir = MOVE4_DECODE[mv] ?? null
            if (mvDir && turnWillCommit(world, bp, mvDir, (world.frame + 1) * TICK_MS)) {
              shotDir = mvDir
            }
          }
          if (shotDir) {
            const suppress = suppressUselessFire
              ? uselessShot(world, bp, shotDir)
              : leadMissShot(world, bp, shotDir)
            if (suppress) fire = 0
          }
        }
        // 拆砖免绕路（默认关）：策略没开火、所选方向被砖挡/2 格内有砖 ⇒ 强制拆墙。
        // 只在 fire gate ready 时置位；基地圈砖由 `brickAheadWithin` 排除。
        if (breakBricksOnPath && v6 && fire === 0 && world.player) {
          const bp = world.player
          const mvDir = MOVE4_DECODE[mv] ?? null
          if (mvDir) {
            const wantBrick =
              hd === 1
                ? brickBlocksAdvance(world, bp, mvDir)
                : brickAheadWithin(world, bp, mvDir, 2)
            if (wantBrick && !usefulFire(world, bp, mvDir)) {
              if (
                turnWillCommit(world, bp, mvDir, (world.frame + 1) * TICK_MS) &&
                masks.fire[2] === 1
              ) {
                fire = 2
              } else if (bp.prevMoveDir === mvDir && masks.fire[1] === 1) {
                fire = 1
              }
            }
          }
        }
        scripted.setAction(mv, fire, hd)
        moveHist[mv]++
        decisions++
        // 「没在前进」的判据随动作空间变（与 export-rl-rollout 的 stopHeld 同源）：
        // legacy 是 move 0 = STOP；v6 的 move 0 是 **up**，不前进由 hold 位表达。
        if (v6 ? hd === 1 : mv === 0) curStopRun++
        else {
          if (curStopRun > 0) stopRuns.push(curStopRun)
          curStopRun = 0
        }
      }
    }
    // B4 哨兵：解冻判定要用 tick 前后的 freezeTimer。
    // probe（--probe）：本 tick 前的玩家位置 —— 「想走但零位移」的唯一判据。
    const pxBefore = world.player?.x ?? -1
    const pyBefore = world.player?.y ?? -1
    const freezeBefore = world.freezeTimer
    let openingNullTick = false
    let openingDirBefore: string | null = null

    // Hybrid opening：controller 每拍给动作，直接覆盖 scripted 的输出（NN 仍照常
    // 决策/编码/计数，只是这一拍的动作不算它的）。done 之后本局不再触发。
    if (openingCtrl && !openingDone && openingReport) {
      const os = openingCtrl.step(world)
      const act = os.action
      // plan/opening-null-move：v6 null → 当前已提交朝向 + hold（原地不动）。
      const currentDir = world.player?.prevMoveDir ?? world.player?.dir ?? 'up'
      const sa = encodeOpeningAction(act, v6, currentDir)
      openingNullTick = act.move === null
      openingDirBefore = world.player?.dir ?? null
      scripted.setAction(sa.move, sa.fire, sa.hold)
      openingReport.activeTicks++
      if (os.done) {
        openingDone = true
        const snap = openingCtrl.snapshot()
        openingReport.abortReason = os.abortReason
        openingReport.p1p2Connected = snap.p1p2Connected
        openingReport.enemyConnected = snap.enemyConnected
        openingReport.corridorBand = snap.corridorBand
        openingReport.corridorLength = snap.corridorLength
        openingReport.corridorRelaxed = snap.corridorRelaxed
        openingReport.exitPocketDone = snap.exitPocketDone
        openingReport.exitPocketTicks = snap.exitPocketTicks
        // 相对 stage start 的 delta，只在 openingActive 期间归因。
        openingReport.bricksBroken = Math.max(0, openingBricks0 - countBrickTiles(world))
        openingReport.baseRingBreach = RING_CELLS.reduce((n, c, i) => {
          if (!openingRingSolid0[i]) return n
          return n + (world.tileMap.get(c.col, c.row) === 'empty' ? 1 : 0)
        }, 0)
        const goneCentralKeys = new Set(
          [...openingCentralKeys0].filter((k) => {
            const [c, r] = k.split(',').map(Number)
            return world.tileMap.get(c, r) !== 'brick'
          }),
        )
        openingReport.centralBreachCells = countCoachCentralBreach(
          openingCentralKeys0,
          goneCentralKeys,
          enemyCentralKeys,
          snap.centralWindowRow,
        )
        openingReport.hardConstraintOk =
          openingReport.baseRingBreach === 0 && openingReport.centralBreachCells <= 4
        if (!openingReport.hardConstraintOk) {
          console.error(
            `[export-eval-game] OPENING HARD CONSTRAINT FAIL: ring=${openingReport.baseRingBreach} central=${openingReport.centralBreachCells}`,
          )
        }
      }
    }

    // Rule AI：目标层按 RULE_EVERY 拍重算并注入执行器（面板 `auto-goal-game-run.ts`
    // 的同口径：签名不变不重注入；`baseFallbackActive` 期间不抢方向盘）。只在
    // sim.tick() **之前**做——inferGoals 读的是本拍决策时的世界。
    if (ruleCtl !== null && t - ruleLastDecision >= RULE_EVERY) {
      const goals = inferGoals(world, ruleGoalOptions())
      // 与 ruleGoalSignature 逐字段等价的结构比较（免每拍/每 12 拍拼临时字符串）。
      ruleSigCur.length = 0
      for (let gi = 0; gi < goals.length; gi++) {
        const g = goals[gi]!
        ruleSigCur.push(
          g.type,
          g.trackId ?? g.cell ?? -2147483648,
          g.priority ?? 0,
          g.defend === true ? 1 : 0,
        )
      }
      let sigChanged = ruleSigCur.length !== ruleSigPrev.length
      if (!sigChanged) {
        for (let gi = 0; gi < ruleSigCur.length; gi++) {
          if (ruleSigCur[gi] !== ruleSigPrev[gi]) {
            sigChanged = true
            break
          }
        }
      }
      const frozen = ruleHoldRun >= HOLD_REINJECT_TICKS
      if (goals.length > 0 && !ruleCtl.baseFallbackActive && (sigChanged || t === 0 || frozen)) {
        ruleCtl.setGoals(goals)
        ruleLastDecision = t
        if (ruleTrace !== null) ruleLastSig = ruleGoalSignature(goals)
        const tmp = ruleSigPrev
        ruleSigPrev = ruleSigCur
        ruleSigCur = tmp
        ruleSigCur.length = 0
        ruleHoldRun = 0
      }
    }

    sim.tick()
    ruleHoldRun =
      ruleCtl !== null &&
      (ruleCtl.goalCell === null || ruleCtl.goals[ruleCtl.goalIdx] === undefined)
        ? ruleHoldRun + 1
        : 0
    // 方案 A：维护「连续零位移」拍数（与 idleTicks 同判据：活着且 !moving）。
    {
      const pl = world.player
      if (pl && pl.alive && (pl.spawnTimer ?? 0) <= 0)
        openingStuckStreak = pl.moving ? 0 : openingStuckStreak + 1
      else openingStuckStreak = 0
    }
    if (openingNullTick && openingReport) {
      openingReport.nullTicks++
      const afterDir = world.player?.dir ?? null
      if (openingDirBefore !== afterDir) {
        openingReport.nullTurned++
        if (afterDir === 'up') openingReport.nullTurnedUp++
      }
      if ((world.player?.x ?? -1) !== pxBefore || (world.player?.y ?? -1) !== pyBefore) {
        openingReport.nullMoved++
      }
    }
    if (world.player?.alive && !world.player.moving) idleTicks++
    // ── 卡住归因（§212）：连续零位移 ≥ STUCK_TRACE_MIN 时抓一次决策上下文 ──────────
    // 判据与 `--opening-stuck` 完全同源（`!moving` 且活且过出生保护）—— 两处必须一致，
    // 否则「A10 在救哪些局」和「我们归因哪些局」会变成两个集合。
    if (STUCK_TRACE_ON) {
      const pl = world.player
      if (pl && pl.alive && (pl.spawnTimer ?? 0) <= 0) {
        if (pl.moving) {
          if (stuckIdx >= 0 && stuckRecords[stuckIdx]) stuckRecords[stuckIdx].runLen = stuckRun
          stuckRun = 0
          stuckIdx = -1
        } else {
          if (stuckRun === 0) {
            runStartX = pl.x
            runStartY = pl.y
            prevReq = pl.lastActionDir ?? null
            reqFlips = 0
          }
          if ((pl.lastActionDir ?? null) !== prevReq) {
            reqFlips++
            prevReq = pl.lastActionDir ?? null
          }
          stuckRun++
          if (stuckRun === STUCK_TRACE_MIN) {
            let freeDirs = 0
            const FOUR = ['up', 'down', 'left', 'right'] as const
            for (const d of FOUR) {
              if (probeFrontBlock(world, pl, d) === 'free') freeDirs++
            }
            stuckRecords.push({
              tick: world.frame,
              runLen: 0,
              col: Math.floor(pl.x / CELL),
              row: Math.floor(pl.y / CELL),
              dir: pl.dir,
              prevDir: pl.prevMoveDir ?? null,
              lastActionDir: pl.lastActionDir ?? null,
              front: probeFrontBlock(world, pl, pl.dir),
              freeDirs,
              slot: exec && 'currentSlotId' in exec ? exec.currentSlotId() : '?',
              cmd: exec && 'optionCmdSnapshot' in exec ? exec.optionCmdSnapshot() : null,
              dbg: exec && 'debugSnapshot' in exec ? exec.debugSnapshot() : null,
              frenzy: pl.frenzyTimer ?? 0,
              timers: {
                frenzy: pl.frenzyTimer ?? 0,
                shield: pl.shieldTimer ?? 0,
                boat: pl.boatTimer ?? 0,
              },
              vx: pl.vx,
              vy: pl.vy,
              turnCd: world.rules?.turnCooldownMs ?? 0,
              sinceTurnMs: world.frame * TICK_MS - (pl.lastTurnMs ?? 0),
              reqFlips,
              ...(STUCK_RING ? { ring: [...ringBuf] } : {}),
              misX: pl.x % CELL,
              misY: pl.y % CELL,
              reqFree: pl.lastActionDir
                ? probeFrontBlock(world, pl, pl.lastActionDir as never) === 'free'
                : false,
              runDx: pl.x - runStartX,
              runDy: pl.y - runStartY,
              kills: world.killCount,
              lives: world.lives,
            })
            stuckIdx = stuckRecords.length - 1
          }
        }
      } else {
        if (stuckIdx >= 0 && stuckRecords[stuckIdx]) stuckRecords[stuckIdx].runLen = stuckRun
        stuckRun = 0
        stuckIdx = -1
      }
    }
    if (STUCK_RING) {
      const pl = world.player
      if (pl && pl.alive) {
        ringBuf.push({
          f: world.frame,
          dir: pl.dir,
          prev: pl.prevMoveDir ?? null,
          req: pl.lastActionDir ?? null,
          mv: pl.moving ? 1 : 0,
          x: pl.x,
          y: pl.y,
          st: Math.round(world.frame * TICK_MS - (pl.lastTurnMs ?? 0)),
        })
        if (ringBuf.length > 45) ringBuf.shift()
      }
    }
    if (probeOn) {
      probe.ticks++
      if (decisions > 0) probe.decisions = decisions
      if (isStopTick(ai)) probe.holdTicks++
      const pp = world.player
      if (pp && pp.alive) {
        if (pp.x !== pxBefore || pp.y !== pyBefore) probe.movedTicks++
        else if (!isStopTick(ai)) {
          probe.pressedStillTicks++
          // §14.3 N2 的决定性归因：挡在前面的是地形、车，还是什么都没挡。
          const why = probeFrontBlock(world, pp, pp.dir)
          if (why === 'wall') {
            probe.stillWallTicks++
            // 「撞墙＝被围死还是选错」的唯一分辨法：另三向各测一次 1px 推进。
            let freeDirs = 0
            if (probeFrontBlock(world, pp, 'up') === 'free') freeDirs++
            if (probeFrontBlock(world, pp, 'down') === 'free') freeDirs++
            if (probeFrontBlock(world, pp, 'left') === 'free') freeDirs++
            if (probeFrontBlock(world, pp, 'right') === 'free') freeDirs++
            probe.freeDirHist[freeDirs]++
          } else if (why === 'tank') probe.stillTankTicks++
          else if (why === 'bound') probe.stillBoundTicks++
          else probe.stillFreeTicks++
        }
        // ---- 2026-11-01（plan/r5-next §5-P0-4）----
        // ① 撞墙：**单一判据**在 danger-metrics（与 rollout 侧逐字同源，v13 合一）。
        if (
          isWallPressTick(world, pp, {
            movedPx: pp.x !== pxBefore || pp.y !== pyBefore,
            hold: isStopTick(ai),
          })
        ) {
          probe.wallPressTicks++
        }
        // ② 转向被冷却按回：请求 ≠ 提交朝向（`applyTurnCooldown` 会回退 dir）。
        if (pp.lastActionDir != null && pp.lastActionDir !== pp.dir) probe.cooldownRejectTicks++
        // ③ 基地威胁/弹道（§11.5 的 0 成本自检）：在飞数逐拍 + 发射次数按弹 id 去重。
        threatSplit(world, threatOut)
        if (threatOut.bulletsAtBase > 0) probe.bulletsAtBaseTicks++
        for (let bi = 0; bi < world.bullets.length; bi++) {
          const bb = world.bullets[bi]
          if (!bb.alive || bb.allegiance !== 'enemy') continue
          if (seenBaseBulletIds.has(bb.id)) continue
          if (bulletHitsBaseOrRing(world, bb)) {
            seenBaseBulletIds.add(bb.id)
            probe.shotsAtBaseCum++
          }
        }
      }
      if (probe.baseFirstBreakTick < 0 && countBaseWall(world) < tel.baseWallTotal) {
        probe.baseFirstBreakTick = probe.ticks
      }
      // 「墙被破后不回去守」的直接读数：破墙之后的每一拍，玩家距基中心多远。
      if (probe.baseFirstBreakTick >= 0 && probe.baseFirstBreakTick < probe.ticks) {
        const p2 = world.player
        if (p2 && p2.alive) {
          const bx = (BASE_POS.col + 1) * CELL
          const by = (BASE_POS.row + 1) * CELL
          const d = Math.max(Math.abs(p2.x + 16 - bx), Math.abs(p2.y + 16 - by))
          probe.postBreakTicks++
          probe.postBreakDistSum += d
          if (d <= 96) probe.postBreakNearBaseTicks++
        }
      }
    }
    // metrics v9：「本 tick 开火输出」（fire head，非冷却态、非实弹）—— 读当前驱动 tick 的
    // 输入对象（nn 的 ScriptedInput 与 god 的 GodAIInput 都实现了 `isFiring()`）。
    // 刻意不用 `bullet_fired`：那被冷却/弹量上限门掉，是「实弹」不是「开火输出」。
    // nn 策略下 ≡ export-rl-rollout 的 fireHeld（同 held head，见该文件 setAction 注释）。
    // ⚠ 只在玩家真被 Simulation 驱动时读：玩家死亡/出生护盾/终局帧 Simulation 不调用输入，这里若
    // 仍调 `isStopTick/isFireTick`，HierOptionExecutor 会被额外 `decide()` 一次（replan 帧
    // 会推进槽/命令/槽龄）⇒ 与 m1-eval/训练 rollout 的轨迹分叉（2026-11-29 实测 243/700 局）。
    const inputLive =
      world.state === 'playing' &&
      world.player?.alive === true &&
      (world.player?.spawnTimer ?? 0) <= 0
    const fireOutThisTick = inputLive ? isFireTick(ai) : false
    // metrics v10 `stopTicks`（列 54）：口径已抽到 `isStopTick`（v6 走 hold 位、
    // legacy 走 `move === null`）⇒ 这里不再内联一份，避免两处口径分叉。
    const stopOutThisTick = inputLive ? isStopTick(ai) : false
    // Rule AI 逐拍 trace：在 endFrame 清决策态前抓本拍输入/目标/策略快照。
    let ruleTraceInput: RuleTraceSample | null = null
    if (ruleTrace !== null && ruleCtl !== null) {
      const gc = ruleCtl.goalCell
      const ag = ruleCtl.activeGoal
      ruleTraceInput = {
        tick: t,
        frame: world.frame,
        state: world.state,
        inputLive,
        player: null,
        baseHp: 0,
        baseAlive: false,
        lives: 0,
        kills: 0,
        enemies: [],
        powerUps: [],
        move: inputLive ? ruleCtl.moveDir : null,
        moveSrc: inputLive ? ruleCtl.moveSrc : '',
        fire: fireOutThisTick,
        fallback: ruleCtl.baseFallbackActive,
        plannerSig: ruleLastSig,
        goals: ruleCtl.goals.map(ruleTraceGoalBrief).join('|'),
        goalIdx: ruleCtl.goalIdx,
        activeGoal: ag ? ruleTraceGoalBrief(ag) : null,
        goalCell: gc ? { col: gc.col, row: gc.row } : null,
        pathLen: ruleCtl.path.length,
        strategy: ruleCtl.stanceSelector.state.lastStrategy,
        events: [],
        bullets: [],
        firedBullets: [],
        hitEvents: [],
        surv: null,
      }
      const sc = ruleCtl.survivalCtx
      const st = ruleCtl.survivalState
      ruleTraceInput.surv = {
        draftDir: ruleCtl.draftDir,
        draftMoveSrc: ruleCtl.draftMoveSrc,
        path0: ruleCtl.path[0] ?? null,
        props: ruleCtl.survivalProposals.map((p) => ({
          s: p.source,
          trig: p.triggered,
          d: p.dir,
          r: p.reasonCode ?? 0,
        })),
        stance: sc.standingAtGoal,
        defend: sc.defendPeriod === true,
        landing: sc.landingDuel === true,
        fire: sc.firing,
        opfire: sc.opfireFired,
        turnFire: sc.turnFireDir !== null,
        carve: sc.carveCell !== null,
        muzzleCd: sc.state.muzzleEvadeAt - world.frame,
        heldDir: st.heldDir,
        heldTicks: st.heldTicks,
        stanceFace: ruleCtl.stanceFace,
        safeHold: ruleCtl.safeEntryHoldRun,
      }
    }
    // 录制须在 endFrame 前（endFrame 会清掉本 tick 的决策态）——与 runner 同采样点。
    if (recorder) recorder.recordFrame(ai, null)
    ai.endFrame()
    t++
    postThawTick(postThaw, freezeBefore, world.freezeTimer, t - 1)

    // 本批豁免 A：盾窗 tracker 每 tick 喂一拍（在任何 exposureExempt 消费之前）。
    shieldWin.update(world)
    // B5：窗口分类（与 export-rl-rollout 同一谓词/同一列语义）。
    const winKind = windowKind(world, shieldWin)
    if (winKind === 'freeze' || winKind === 'propShield') tel.freezeShieldWindowTicks++
    else if (winKind === 'respawnShield' || winKind === 'starShieldGrace')
      tel.deathDerivedShieldTicks++

    // ---- Phase 0 逐敌种 census（T3）+ metrics v17 环内入侵 tick ----
    // 位于 consumeEvents **之前**、sim.tick() 之后：`removeDeadEntities` 已在 tick 末
    // 把本 tick 阵亡的敌车摘掉，所以世界里的敌车都是活的；只跳过出生保护中的
    // （`spawnTimer>0` = 未接战，与 `World.enemyCount` 同口径）。id→kind 表覆盖
    // 所有见过的坦克，使 `byId` 能归因到「早已阵亡的凶手」。
    // `baseIntruderTicks` 与 `countBaseIntruders` 同口径，在此同一遍扫描里计数（省一次 allTanks 遍历）。
    {
      const tanks = world.tanks
      const kindById = tel.kindById
      const exposure = tel.exposureByKind
      const ring = tel.ringEnterTick
      let intruders = 0
      for (let i = 0; i < tanks.length; i++) {
        const tk = tanks[i]
        if (!kindById.has(tk.id)) kindById.set(tk.id, tk.kind)
        if (tk.spawnTimer > 0) continue
        // 环内拦截：中心到基地中心的 Chebyshev 格距（进/出各记一次，离开算 escaped）。
        const dx = Math.abs(tk.x + TANK / 2 - ringCx)
        const dy = Math.abs(tk.y + TANK / 2 - ringCy)
        const inRing = Math.max(dx, dy) <= INTRUDER_RING_CELLS * CELL
        if (inRing) intruders++
        const ki = enemyKindIndex(tk.kind)
        if (ki >= 0) exposure[ki]++
        if (ki < 0) continue
        const enterTick = ring.get(tk.id)
        if (inRing && enterTick === undefined) {
          ring.set(tk.id, t - 1) // 与 `tank_destroyed` 的 `t - 1` 同口径
          tel.ringIntruders++
        } else if (!inRing && enterTick !== undefined) {
          ring.delete(tk.id)
          tel.ringEscaped++
        }
      }
      if (intruders > 0) tel.baseIntruderTicks++
    }

    // ---- telemetry（语义对齐 simulation-runner / export-rl-rollout）----
    let collectedThisTick = 0
    let hitThisTick = false
    const ruleTraceEvents: string[] | null = ruleTraceInput ? [] : null
    const evs = world.consumeEvents()
    for (let ei = 0; ei < evs.length; ei++) {
      const e = evs[ei]!
      if (ruleTraceEvents) ruleTraceEvents.push(ruleTraceEvent(e))
      if (ruleTraceInput) {
        if (e.type === 'bullet_fired') {
          const b = e.bullet
          ruleTraceInput.firedBullets.push({
            id: b.id,
            ownerId: b.ownerId,
            ownerKind: b.ownerKind,
            isPlayer: b.isPlayer,
            x: b.x,
            y: b.y,
            dir: b.dir,
            speed: b.speed,
          })
        } else if (e.type === 'player_hit') {
          ruleTraceInput.hitEvents.push({
            kind: 'player_hit',
            damage: 0,
            bulletId: e.bulletId ?? -1,
            bulletOwnerId: e.bulletOwnerId ?? -1,
          })
        } else if (e.type === 'player_damage') {
          ruleTraceInput.hitEvents.push({
            kind: 'player_damage',
            damage: e.damage,
            bulletId: e.bulletId ?? -1,
            bulletOwnerId: e.bulletOwnerId ?? -1,
          })
        }
      }
      if (e.type === 'tank_destroyed') {
        if (e.by === 'player' && tel.firstKillTick === undefined) tel.firstKillTick = t - 1
        // 命中归因探针：玩家击杀的敌车 id（与 `k:'h'` 配对，算「几发一杀」）。
        if (lossTrace && e.by === 'player' && !e.tank.isPlayer) {
          lossTrace.push({
            t: t - 1,
            k: 'd',
            pc: 0,
            pr: 0,
            pd: -1,
            hp: 0,
            ri: 0,
            ne: 0,
            bh: 0,
            es: [e.tank.id],
          })
        }
        if (e.tank.isPlayer) {
          tel.playerDeaths++
          // Phase 0（T3①）：谁杀了我 —— 凶手 kind 经 byId 回查（census 表，已死也在）。
          tel.killerKinds.push(e.byId !== undefined ? (tel.kindById.get(e.byId) ?? null) : null)
        } else if (e.by === 'player' && e.tank.allegiance === 'enemy') {
          // Phase 0（T3②③）：先打谁 / 击杀顺序 / 分敌种击杀。
          const vk = e.tank.kind
          if (tel.firstKillKind === null) tel.firstKillKind = vk
          tel.killOrder.push(vk)
          const ki = enemyKindIndex(vk)
          if (ki >= 0) tel.killsByKind[ki]++
          // 环内拦截：这一杀是不是"已经进环的入侵者"？是则记 ttk（进环→死亡拍数）。
          const ringEnter = tel.ringEnterTick.get(e.tank.id)
          if (ringEnter !== undefined) {
            tel.ringEnterTick.delete(e.tank.id)
            tel.ringKills++
            tel.ringTtkSum += Math.max(0, t - 1 - ringEnter)
          }
        }
      } else if (e.type === 'player_hit') {
        tel.playerHits++
        // 本批：承伤结算（致死 + 星盾消耗；P0-A 修复后 bulletId 必在）。
        if (e.bulletId !== undefined) settleHurtShot(e.bulletId)
      } else if (e.type === 'player_damage') {
        tel.playerDamageTaken += (e as { damage: number }).damage
        recordPostThawDamage(postThaw, t - 1, (e as { damage: number }).damage)
        // metrics v11（idx75）：开窗——源 id 直抄 `bulletOwnerId`（不走 registry，§3.0）。
        const ownerId = (e as { bulletOwnerId?: number }).bulletOwnerId
        if (ownerId !== undefined) hotLaneOpenFromTank(hotLane, world, ownerId)
        // metrics v8：开局窗累计（事件属 tick t-1；tick < 600 即局内前 600 tick）。
        if (t - 1 < DMG_FIRST_WINDOW_TICKS) tel.dmgFirst600 += (e as { damage: number }).damage
        // metrics v10：伤害成簇（事件序列）+ 低血期承伤（与 rollout 同口径）。
        tel.damageTicks.push(t - 1)
        tel.damageAmounts.push((e as { damage: number }).damage)
        if (world.player?.alive && playerHpRatio(world) < DANGER_HP_THRESHOLD)
          tel.damageWhileLow += (e as { damage: number }).damage
        // 本批：承伤结算（非致死；权重 Σ(6−x) 由逐 tick 累计而来）。
        if ((e as { bulletId?: number }).bulletId !== undefined)
          settleHurtShot((e as { bulletId?: number }).bulletId as number)
      } else if (e.type === 'bullet_fired') {
        const eb = (e as unknown as Record<string, unknown>).bullet as Bullet
        if (eb.isPlayer) {
          tel.playerShots++
          // metrics v9：登记开火时刻 shooter 格（命中侧以 bulletId 反查）。
          const fk = fireOriginCellKey(eb)
          fireOriginByBullet.set(eb.id, fk)
          // 本批：开火结果族登记（评估侧结算即计数 ⇒ patchFrom 恒 0，无回写补丁）。
          registerPlayerAimShot(shotRegistry, eb.id, keyCol(fk), keyRow(fk), 0, eb)
        } else if (eb.allegiance === 'enemy') {
          registerEnemyAimShot(shotRegistry, eb.id, 0, eb)
          // metrics v13（切片 5）：与 rollout 同一事件/同一谓词（export-rl-rollout:1692）。
          if (bulletHitsBaseOrRing(world, eb)) tel.thShotsAtBaseCum++
        }
      } else if (e.type === 'terrain_destroyed') {
        // 防线凿穿探针：谁在哪一格打掉了砖（`--loss-probe` 独有）。
        if (lossTrace) {
          lossTrace.push({
            t: t - 1,
            k: 't',
            pc: 0,
            pr: 0,
            pd: -1,
            hp: 0,
            ri: 0,
            ne: 0,
            bh: 0,
            es: [e.col, e.row, e.by === 'player' ? 0 : 1 + enemyKindIndex(e.by)],
          })
        }
        // 本批：brick 桶（真破坏；一弹多格多条事件 ⇒ settle-once 去重）。
        if (e.bulletId !== undefined) {
          const rec = settleAimShot(e.bulletId, true)
          if (rec) tel.aimBricks++
        }
      } else if (e.type === 'bullet_cancelled') {
        // 本批：对消桶（真事件归因）。
        if (settleAimShot(e.aId, true)) tel.aimIgnited++
        if (settleAimShot(e.bId, true)) tel.aimIgnited++
      } else if (e.type === 'enemy_hit') {
        tel.enemyHits++
        hitThisTick = true
        // 命中归因探针：谁被打、打了几点（`--loss-probe` 独有）。
        if (lossTrace) {
          lossTrace.push({
            t: t - 1,
            k: 'h',
            pc: 0,
            pr: 0,
            pd: -1,
            hp: 0,
            ri: 0,
            ne: 0,
            bh: 0,
            es: [e.targetId, e.damage],
          })
        }
        if (winKind === 'freeze' || winKind === 'propShield') tel.hitsInFreezeShieldWindow++
        // Phase 0（T3②④）：分敌种命中 + 首命中目标。
        const hk = e.targetKind
        if (tel.firstHitKind === null) tel.firstHitKind = hk
        const ki = enemyKindIndex(hk)
        if (ki >= 0) tel.hitsByKind[ki]++
        // ---- metrics v9：方位计数（与 export-rl-rollout 同式，同一分类器）----
        const vKey = centerCellKey(e.targetX, e.targetY, TANK, TANK)
        const pKey = fireOriginByBullet.get(e.bulletId)
        let pCol: number
        let pRow: number
        // geoFallback 双记与 export-rl-rollout 同式（见该文件 fallback 注释）：proxy 命中
        // 仍落桶，geoFallback 列不参与 front 相减，只标 proxy 数。
        if (pKey === undefined) {
          tel.geoFallback++
          const p = world.player
          const fbKey = p ? centerCellKey(p.x, p.y, p.w, p.h) : vKey
          pCol = keyCol(fbKey)
          pRow = keyRow(fbKey)
        } else {
          pCol = keyCol(pKey)
          pRow = keyRow(pKey)
        }
        const geo = classifyHit(pCol, pRow, keyCol(vKey), keyRow(vKey), e.targetDir)
        if (geo === HIT_FAR) tel.farHits++
        else if (threatLaneExempt(world)) tel.frontHitsExempt++
        else if (geo === HIT_BACK) tel.backHits++
        else if (geo === HIT_SIDE) tel.sideHits++
        // geo === HIT_FRONT ⇒ 不落桶（frontHits = enemyHits − back − side − exempt − far）
        // ---- 本批开火结果族：命中结算（含致死；d = 开火拍玩家中心格 → 命中拍受害车中心格）----
        const rec = settleAimShot(e.bulletId, true)
        if (rec) {
          tel.aimHits++
          const vCol = Math.floor((e.targetX + TANK / 2) / CELL)
          const vRow = Math.floor((e.targetY + TANK / 2) / CELL)
          tel.aimHitDistSum += Math.max(Math.abs(vCol - rec.fireCol), Math.abs(vRow - rec.fireRow))
        }
      } else if (e.type === 'powerup_collected') {
        collectedThisTick++
        tel.powerUpsCollected++
        if ((e as unknown as Record<string, unknown>).powerUp === 'star') tel.starsCollected++
        const put = (e as unknown as Record<string, unknown>).powerUp
        if (put === 'bomb') tel.puGotBomb++
        else if (put === 'tank') tel.puGotTank++
        else if (put === 'freeze') tel.puGotFreeze++
        else if (put === 'shield') tel.puGotShield++
        else tel.puGotOther++
      }
    }
    // ---- 本批承伤族：已登记敌弹的逐 tick 火线权重（A 拌入；只算登记表内的弹）----
    if (world.player?.alive) {
      const bullets = world.bullets
      for (let bi = 0; bi < bullets.length; bi++) {
        const b = bullets[bi]
        if (b.allegiance !== 'enemy') continue
        const rec = shotRegistry.get(b.id)
        if (rec && !rec.isPlayer) rec.laneWeight += enemyBulletLaneWeightTick(world, b, shieldWin)
      }
    }
    // power-up census（seen-ids + same-tick pickup 对账，镜像 runner）
    {
      const live = puLiveScratch
      live.clear()
      for (const pu of world.powerUps) {
        live.add(pu.id)
        if (!seenPuIds.has(pu.id)) {
          seenPuIds.add(pu.id)
          tel.powerUpsSpawned++
          if (pu.type === 'bomb') tel.puSpawnBomb++
          else if (pu.type === 'tank') tel.puSpawnTank++
          else if (pu.type === 'freeze') tel.puSpawnFreeze++
          else if (pu.type === 'shield') tel.puSpawnShield++
          else if (pu.type === 'star') tel.puSpawnStar++
        }
      }
      let vanished = 0
      for (const id of prevLivePuIds) if (!live.has(id)) vanished++
      tel.powerUpsSpawned += Math.max(0, collectedThisTick - vanished)
      // probe：追击面（plan/r5-next §14.3，complaint「不主动捡道具」的唯一判据）。
      // 「场上有道具」= census 后 live 集非空；距离取切比雪夫（与车体/格子口径一致）。
      if (probeOn && live.size > 0) {
        const px = world.player?.x ?? -1
        const py = world.player?.y ?? -1
        let best = -1
        for (const pu of world.powerUps) {
          const d = Math.max(Math.abs(pu.x - px), Math.abs(pu.y - py))
          if (best < 0 || d < best) best = d
        }
        if (best >= 0) {
          probe.puOnFieldTicks++
          probe.puDistSum += best
          if (best <= 96) probe.puNearTicks++
        }
      }
      puLiveScratch = prevLivePuIds
      prevLivePuIds = live
    }
    // Rule AI 逐拍 trace 发射点：本拍 sim/事件已结算，决策快照来自 endFrame 前。
    if (ruleTrace !== null && ruleCtl !== null && ruleTraceInput !== null) {
      const pl = world.player
      const pCell = pl
        ? {
            col: Math.floor((pl.x + pl.w / 2) / CELL),
            row: Math.floor((pl.y + pl.h / 2) / CELL),
          }
        : null
      ruleTraceInput.player = pl
        ? {
            col: pCell!.col,
            row: pCell!.row,
            x: pl.x,
            y: pl.y,
            dir: pl.dir,
            hp: pl.hp,
            maxHp: pl.maxHp,
            alive: pl.alive,
            spawnTimer: pl.spawnTimer,
            shieldTimer: pl.shieldTimer ?? 0,
            moving: pl.moving,
            lives: world.lives,
            prevMoveDir: pl.prevMoveDir,
            lastTurnMs: pl.lastTurnMs ?? 0,
            vx: pl.vx,
            vy: pl.vy,
            actionDir: pl.lastActionDir ?? null,
            actionFire: (pl.lastActionFire ?? 0) > 0,
          }
        : null
      ruleTraceInput.frame = world.frame
      ruleTraceInput.baseHp = world.baseHp
      ruleTraceInput.baseAlive = !world.tileMap.isBaseDestroyed()
      ruleTraceInput.lives = world.lives
      ruleTraceInput.kills = world.killCount
      const enemies: RuleTraceSample['enemies'] = []
      for (let i = 0; i < world.tanks.length; i++) {
        const tk = world.tanks[i]!
        if (!tk.alive || tk.allegiance !== 'enemy') continue
        enemies.push({
          id: tk.id,
          kind: tk.kind,
          col: Math.floor((tk.x + tk.w / 2) / CELL),
          row: Math.floor((tk.y + tk.h / 2) / CELL),
          x: tk.x,
          y: tk.y,
          dir: tk.dir,
          hp: tk.hp,
          spawnTimer: tk.spawnTimer,
          fireTimer: tk.aiState?.fireTimer ?? -1,
          aiLevel: tk.aiState?.level ?? '',
          lastFire: tk.lastFire ?? -1,
          nextFireInterval: tk.nextFireInterval ?? -1,
        })
      }
      ruleTraceInput.enemies = enemies
      const pus: RuleTraceSample['powerUps'] = []
      for (let i = 0; i < world.powerUps.length; i++) {
        const pu = world.powerUps[i]!
        if (!pu.alive) continue
        pus.push({
          id: pu.id,
          type: pu.type,
          col: Math.floor((pu.x + pu.w / 2) / CELL),
          row: Math.floor((pu.y + pu.h / 2) / CELL),
        })
      }
      ruleTraceInput.powerUps = pus
      ruleTraceInput.events = ruleTraceEvents ?? []
      const bl: RuleTraceSample['bullets'] = []
      for (let i = 0; i < world.bullets.length; i++) {
        const b = world.bullets[i]!
        if (!b.alive) continue
        bl.push({
          id: b.id,
          ownerId: b.ownerId,
          isPlayer: b.isPlayer,
          x: b.x,
          y: b.y,
          dir: b.dir,
          speed: b.speed,
        })
      }
      ruleTraceInput.bullets = bl
      ruleTrace(ruleTraceInput)
    }
    // 停滞检出（与 export-rl-rollout 同式；上报取整局 max streak）。
    // metrics v9：「本 tick 位移≠0」= 中心格变化（`stuck-detect` 同口径）。
    let movedThisTick
    {
      const pcx = Math.floor(((world.player?.x ?? 0) + 16) / CELL)
      const pcy = Math.floor(((world.player?.y ?? 0) + 16) / CELL)
      movedThisTick = (world.player?.alive ?? false) && (pcx !== prevCol || pcy !== prevRow)
      if (world.player?.alive && pcx === prevCol && pcy === prevRow && !hitThisTick) {
        stuckStreak++
        if (stuckStreak > stuckMax) stuckMax = stuckStreak
        if (probeOn) probe.stuckTicksCum++ // v13：真累计（顶层 stuckTicks 仍是 max）
      } else {
        stuckStreak = 0
      }
      prevCol = pcx
      prevRow = pcy
    }
    // 危险暴露累加（metrics v8/v9）：与 stuck 检出同刻（本 tick 终态）；玩家阵亡期间不计。
    if (world.player?.alive) {
      // 存活拍（wallPress/千 的分母）：alive && spawnTimer<=0；撞墙判据用 danger-metrics 单一实现。
      if (world.player.spawnTimer <= 0) {
        tel.aliveTicks++
        if (
          isWallPressTick(world, world.player, { movedPx: movedThisTick, hold: stopOutThisTick })
        ) {
          tel.wallPressTicks++
        }
      }
      // ---- metrics v10：输入级 2 列（静止列复用上面的 idleTicks）+ 距离 2 列 + 被包围族 7 列 ----
      if (stopOutThisTick) tel.stopTicks++
      if (fireOutThisTick) tel.fireHeldTicks++
      const enemyDist = nearestEnemyDistPx(world)
      if (enemyDist >= 0 && enemyDist <= NEAR_ENEMY_BAND_PX) tel.nearEnemy4Ticks++
      const encl = alignedEnemyCount(world)
      if (encl > 0) {
        if (encl >= 3) tel.encl3pTicks++
        else if (encl === 2) tel.encl2Ticks++
        else tel.encl1Ticks++
        if (encl > tel.enclMax) tel.enclMax = encl
      }
      // 本批暴露杠杆（A 拌入）：非豁免拍才累计（与 rollout 同式，§3.6）；v11 两列同规。
      const exempt = exposureExempt(world, shieldWin)
      if (!exempt) {
        tel.enclWeightTicks += enclWeightTick(world)
        tel.cornerWeightTicks += cornerWeightTick(world)
        tel.nearSqSum += nearSqWeightTick(world) // 74（v11）
      }
      // 75（v11）：热线窗每拍都推进（关窗只看源转向/死亡/局终），豁免拍不计数（决定 A）。
      tel.postHitLaneTicks += hotLaneTick(hotLane, world, exempt)
      if (playerHpRatio(world) < DANGER_HP_THRESHOLD) tel.dangerTicks++
      if (inThreatLane(world)) {
        tel.threatTicks++
        // metrics v9：穿越税观测族（与 export-rl-rollout 同式；raw 永真 + 豁免加法列）。
        tel.onLaneTicks++
        if (threatLaneExempt(world)) tel.onLaneExemptTicks++
        if (movedThisTick) tel.onLaneMoveTicks++
        else if (fireOutThisTick) tel.onLaneHoldFireTicks++
      }
    }
    if (t % TELEMETRY_SAMPLE_TICKS === 0) {
      tel.basePressureSum += sampleBasePressure(world)
      tel.basePressureSamples++
      if (world.player?.alive) {
        const col = Math.floor((world.player.x + world.player.w / 2) / CELL)
        const row = Math.floor((world.player.y + world.player.h / 2) / CELL)
        tel.cellsVisited.add(row * GRID + col)
      }
    }

    if (world.state === 'stageclear' || world.state === 'victory' || world.state === 'gameover') {
      if (lossTrace) lossTrace.push(sampleLossTrace(world, t, 'e', lossBranchOf()))
      // 枚举对齐 simulation-runner 的 SimOutcome：细分（base_destroyed /
      // lives_exhausted）归一为 'gameover' 并经 lossDetail 单独透出，保证
      // ledger/报告与本地批可比（P0-1：此前 'timeout'/'base_destroyed'/
      // 'lives_exhausted' 与本地 'max_ticks'/'gameover' 不齐，门判不可比）。
      if (world.state === 'gameover') {
        outcome = 'gameover'
        lossDetail = world.tileMap.isBaseDestroyed() ? 'base_destroyed' : 'lives_exhausted'
      } else {
        outcome = 'stage_clear'
      }
      break
    }
  }

  // 败局归因探针：循环统一收口（终局 break 与 timeout 同路）——每辆敌车「首次射向
  // 基地/环墙」一条 `k:'b'`。这是防守时机的**最早**可观测锚点，比「基地掉血」早
  // 400+ 拍（砖环先碎、基地后碎）。
  if (lossTrace && lossBaseShot) {
    for (const [id, v] of lossBaseShot) {
      lossTrace.push({
        t: v.tick,
        k: 'b',
        pc: 0,
        pr: 0,
        pd: -1,
        hp: 0,
        ri: 0,
        ne: 0,
        bh: 0,
        es: [],
        bid: id,
        bk: v.kind,
      })
    }
  }

  // 本批 settle-once 终局：仍未结算的**玩家**登记弹 ⇒ miss（出界/打钢未破/基地/局末在飞）；
  // 敌弹未结算权重丢弃（评估侧结算即计数，§3.5）。
  for (const rec of shotRegistry.values()) {
    if (rec.isPlayer) tel.aimMisses++
  }
  shotRegistry.clear()

  // metrics v13（切片 5）：终局四轴 + 在飞弹快照（与 rollout 行末值同口径的瞬时读数）。
  threatSplit(world, threatOut)

  // 终局墙体完整性：此前只在 tel 初始化时赋一次 ⇒ 恒等于 baseWallTotal，下游
  // godai-score 的 baseIntegrity = 0.55 + 0.45·clamp01(intact/total) 被钉死在 1.0，
  // "墙被打秃但基地还活着"这一领先指标完全丢失。语义对齐 export-rl-rollout（每决策步
  // 重算、末行即终局）与 export-observations（每 tick 重算）：此处取终局快照。
  tel.baseWallIntact = countBaseWall(world)

  // ---- 纯 v7 打分（评估口径，无 F3 门控、败局带保留 lives）----
  const scorable = {
    outcome,
    ticks: t,
    finalState: {
      killCount: world.killCount,
      lives: world.lives,
      baseAlive: !world.tileMap.isBaseDestroyed(),
    },
    firstKillTick: tel.firstKillTick,
    telemetry: {
      enemyTotal: tel.enemyTotal,
      startLives: tel.startLives,
      playerDeaths: tel.playerDeaths,
      playerShots: tel.playerShots,
      powerUpsSpawned: tel.powerUpsSpawned,
      powerUpsCollected: tel.powerUpsCollected,
      starsCollected: tel.starsCollected,
      finalPlayerLevel: world.playerLevel,
      baseWallIntact: tel.baseWallIntact,
      baseWallTotal: tel.baseWallTotal,
      basePressureMean:
        tel.basePressureSamples > 0 ? tel.basePressureSum / tel.basePressureSamples : 0,
      basePressureSamples: tel.basePressureSamples,
      cellsVisited: tel.cellsVisited.size,
      deaths: [],
    } satisfies Omit<RunTelemetry, 'deaths'> & { deaths: never[] },
  } as unknown as Parameters<typeof scoreRun>[0]
  const scored = scoreRun(scorable, V7_SCORE_CONFIG)

  const dims: Record<string, { value: number | null; raw: number }> = {}
  for (const k of Object.keys(scored.dims) as DimensionKey[]) {
    dims[k] = { value: scored.dims[k].value, raw: scored.dims[k].raw }
  }
  // ⚠ N8（2026-11-01）：**这个字段是 max streak，不是累计**。旧名 `stuckTicks` 保留是为了
  // 不打断既有消费者（tools/eval-behavior-stats.py、diag/ab-arm-compare）；`--probe` 侧同时
  // 给 `stuckMaxTicks`（同值、语义明确）与 `stuckTicksCum`（真累计）。
  tel.stuckTicks = stuckMax
  probe.stuckMaxTicks = stuckMax
  // 过关口径（2026-09-12 用户裁定）：**敌人全灭即算过关**（win ∪ cleared）。
  // 全灭后若场上还有道具会进 BONUS TIME 窗口（`POWERUP_PICKUP_WINDOW_MS = 10000ms ≈ 600 tick`）
  // 才 stage_clear，而 `max_ticks` 可能在窗口结束前截断 ⇒ `outcome='max_ticks'` 却已歼灭。
  // 单关训练场景下二者等价（道具跨关累积的增益只在多关训练时才存在）⇒ 统一为 win ∪ cleared。
  // `cleared` 字段保留原义，供「全歼率」门单独使用；`outcome` 亦保留原始值。
  const cleared = allEnemiesCleared(world)
  const gateStats = decisionReadout(gate)
  // 可选录制落盘（canonical 文件名，ReplayBrowser 可直接导入回放）。
  if (recorder) {
    const rec = recorder.finalize()
    if (rec) {
      // 库调用方（测试/编排器）不经过 main 的 mkdir——写前兜底建目录（幂等）。
      mkdirSync(replayDir, { recursive: true })
      const status = replayStatusOf(outcome, lossDetail)
      const stageId = replayStageId ?? stageIdx
      const stageName = String((stage as { name?: string })?.name ?? '')
      const filename = buildReplayFilename({
        difficulty,
        stageIndex: stageId,
        status,
        lives: world.lives,
        totalTicks: rec.tickCount,
        seed,
      })
      writeFileSync(
        `${replayDir}/${filename}`,
        serializeReplayFile({
          source: 'sim',
          seed,
          sim: {
            seed,
            difficulty,
            stageIndex: stageId,
            stageName,
            outcome,
            status,
            maxTicks,
          },
          finalState: {
            score: scored.score,
            lives: world.lives,
            killCount: world.killCount,
            ticks: t,
          },
          initialSnapshot: rec.snapshot,
          frames: rec.frames,
          totalTicks: rec.tickCount,
          metadata: {
            stage: stageId,
            stageName,
            difficulty,
            lives: world.lives,
            playerLevel: world.playerLevel,
            score: scored.score,
            killCount: world.killCount,
            enemiesTotal: tel.enemyTotal,
            playTimeMs: t * TICK_MS,
          },
          tickHashes: rec.tickHashes,
        }),
      )
    }
  }
  // option 线诊断（仅显式开启；策略/旧调用不产该键 ⇒ 报告形状不变）。
  const optionTelemetry =
    (isHierOption || isHierOptionResidual || isOptionLow) && recordOptionTelemetry
      ? (
          exec as HierOptionExecutor | HierOptionResidualExecutor | OptionLowExecutor
        ).optionTelemetry()
      : undefined
  // E1 诊断（仅 intent-oracle）：oracle/exec 分支不一致率 + 本臂是否下白名单。
  // 无 override 的臂（noFilter）恒 0 —— 它自己就是基线。
  const oracleGap = isIntentOracle ? (exec as IntentOracleProbe).gapTelemetry() : undefined
  // 卡住归因（§212）：按 (stage, seed) 落一份旁路文件，一行一条「进入卡住」记录。
  // 不进 rows.jsonl（行 schema 有 122 列消费方），不影响任何账本（eval_rows）口径。
  if (STUCK_TRACE_ON && stuckRecords.length > 0) {
    try {
      mkdirSync(STUCK_TRACE_DIR, { recursive: true })
      const sid = replayStageId ?? stageIdx
      const lines = stuckRecords.map((r) => JSON.stringify({ stageId: sid, seed, ...r }))
      writeFileSync(`${STUCK_TRACE_DIR}/stuck-${sid}-${seed}.jsonl`, `${lines.join('\n')}\n`)
    } catch (e) {
      // 诊断旁路：写失败只告警，绝不改判局结果。
      console.error(`[stuck-trace] write failed: ${(e as Error).message}`)
    }
  }
  return {
    ...(optionTelemetry ? { optionTelemetry } : {}),
    ...(oracleGap ? { oracleGap } : {}),
    ...(killTraceArr ? { killTrace: killTraceArr } : {}),
    ...(openingReport ? { opening: openingReport as unknown as Record<string, unknown> } : {}),
    outcome,
    lossDetail,
    cleared,
    ticks: t,
    win: outcome === 'stage_clear' || cleared,
    score: scored.score,
    quality: scored.quality,
    dims,
    scorable: {
      outcome,
      ticks: t,
      finalState: scorable.finalState,
      firstKillTick: scorable.firstKillTick,
      telemetry: scorable.telemetry,
    },
    kills: world.killCount,
    enemyHits: tel.enemyHits,
    playerHits: tel.playerHits,
    playerDamageTaken: tel.playerDamageTaken,
    postThawDamage: postThaw.inWindow,
    postThawDamageRate: postThawDamageRate(postThaw),
    playerShots: tel.playerShots,
    powerUpsCollected: tel.powerUpsCollected,
    enemyTotal: tel.enemyTotal,
    playerDeaths: tel.playerDeaths,
    playerLevel: world.playerLevel,
    lives: world.lives,
    baseAlive: !world.tileMap.isBaseDestroyed(),
    baseWallIntact: tel.baseWallIntact,
    baseWallTotal: tel.baseWallTotal,
    basePressureMean:
      tel.basePressureSamples > 0 ? tel.basePressureSum / tel.basePressureSamples : 0,
    basePressureSamples: tel.basePressureSamples,
    powerUpsSpawned: tel.powerUpsSpawned,
    clearTick: outcome === 'stage_clear' ? t : null,
    // metrics v8 危险暴露（本路径 = 每局终局快照；逐决策步分布走 rollout metrics shard）：
    // `playerHpRatio` 为终局值（0 = 阵亡），danger/threat 为整局累计 tick，dmgFirst600 为
    // 开局窗承伤（其 == 0 即「前 600 tick 零承伤」，plan §1 T2 的读数）。
    playerHpRatio: playerHpRatio(world),
    dangerTicks: tel.dangerTicks,
    threatTicks: tel.threatTicks,
    dmgFirst600: tel.dmgFirst600,
    backHits: tel.backHits,
    sideHits: tel.sideHits,
    frontHitsExempt: tel.frontHitsExempt,
    farHits: tel.farHits,
    geoFallback: tel.geoFallback,
    onLaneTicks: tel.onLaneTicks,
    onLaneExemptTicks: tel.onLaneExemptTicks,
    onLaneMoveTicks: tel.onLaneMoveTicks,
    onLaneHoldFireTicks: tel.onLaneHoldFireTicks,
    stopTicks: tel.stopTicks,
    wallPressTicks: tel.wallPressTicks,
    aliveTicks: tel.aliveTicks,
    fireHeldTicks: tel.fireHeldTicks,
    enemyDist: nearestEnemyDistPx(world), // 终局快照（同 metrics 行口径；玩家已死 = 哨兵 -1）
    pickupDist: nearestPickupDist(world), // 终局快照（无存活拾取/玩家不在场 = 哨兵 -1）
    thBreach: threatOut.breach,
    thBreachAimed: threatOut.breachAimed,
    thDirect: threatOut.direct,
    thDirectAimed: threatOut.directAimed,
    thShotsAtBaseCum: tel.thShotsAtBaseCum,
    thBulletsAtBase: threatOut.bulletsAtBase,
    thCostBreach: tel.thCostBreach,
    thCostBreachAimed: tel.thCostBreachAimed,
    thCostDirect: tel.thCostDirect,
    thCostDirectAimed: tel.thCostDirectAimed,
    nearEnemy4Ticks: tel.nearEnemy4Ticks,
    damageBursts: damageClusterStats(tel.damageTicks, tel.damageAmounts).bursts,
    maxDamage120: damageClusterStats(tel.damageTicks, tel.damageAmounts).max120,
    damageWhileLow: tel.damageWhileLow,
    encl1Ticks: tel.encl1Ticks,
    encl2Ticks: tel.encl2Ticks,
    encl3pTicks: tel.encl3pTicks,
    enclMax: tel.enclMax,
    aimHits: tel.aimHits,
    aimHitDistSum: tel.aimHitDistSum,
    aimBricks: tel.aimBricks,
    aimIgnited: tel.aimIgnited,
    aimMisses: tel.aimMisses,
    hurtWeight: tel.hurtWeight,
    enclWeightTicks: tel.enclWeightTicks,
    cornerWeightTicks: tel.cornerWeightTicks,
    nearSqSum: tel.nearSqSum,
    postHitLaneTicks: tel.postHitLaneTicks,
    freezeShieldWindowTicks: tel.freezeShieldWindowTicks,
    hitsInFreezeShieldWindow: tel.hitsInFreezeShieldWindow,
    deathDerivedShieldTicks: tel.deathDerivedShieldTicks,
    cellsVisited: tel.cellsVisited.size,
    firstKillTick: tel.firstKillTick ?? null,
    stuckTicks: tel.stuckTicks,
    hitsByKind: tel.hitsByKind,
    killsByKind: tel.killsByKind,
    exposureByKind: tel.exposureByKind,
    firstHitKind: tel.firstHitKind,
    firstKillKind: tel.firstKillKind,
    killOrder: tel.killOrder,
    killerKinds: tel.killerKinds,
    ringCells: INTRUDER_RING_CELLS,
    ringIntruders: tel.ringIntruders,
    ringKills: tel.ringKills,
    ringEscaped: tel.ringEscaped,
    ringAlive: tel.ringEnterTick.size,
    ringTtkMean: tel.ringKills > 0 ? tel.ringTtkSum / tel.ringKills : -1,
    killsOuter: world.killCount - tel.ringKills,
    baseIntruderTicks: tel.baseIntruderTicks,
    puSpawnBomb: tel.puSpawnBomb,
    puSpawnTank: tel.puSpawnTank,
    puSpawnFreeze: tel.puSpawnFreeze,
    puSpawnShield: tel.puSpawnShield,
    puSpawnStar: tel.puSpawnStar,
    puGotBomb: tel.puGotBomb,
    puGotTank: tel.puGotTank,
    puGotFreeze: tel.puGotFreeze,
    puGotShield: tel.puGotShield,
    puGotOther: tel.puGotOther,
    finalLives: world.lives,
    moveHist,
    decisions,
    idleTicks,
    stopRuns: curStopRun > 0 ? [...stopRuns, curStopRun] : stopRuns,
    // R2.3：决策门读数（Δt 分布）；非 nn 策略 = 全零（读数方按 decisions==0 处理）。
    decisionReadout: gateStats,
    // 诊断探针（仅在显式开启时出现；缺省报告 schema 不变）。
    ...(probeOn ? { probe } : {}),
    ...(ablateOn ? { ablate } : {}),
  }
}

/** 单局主入口（argv 显式传入：serve 模式下每局从 stdin 取一份；也供单测在进程内对拍）。 */
export function main(argv: string[]): void {
  const t0 = Date.now()
  // ── 每局重置模块级旗标（2026-11-19 事故，用户报障）────────────────────────
  // 这些旗标声明在模块作用域（供 `openingWanted` 等下游读到），而 `--serve`/persist-pool
  // 模式下**同一个进程服务多局**：旧实现在 `main` 里只「有旗标就置 true」，**从不复位** ⇒
  // 一旦某局带过 `--opening-connect`，该 worker 之后**所有**局（含训练 rollout，池是同质的）
  // 都恒「开」。症状：同节点连跑三次 bare/oc/bare 全给 oc 的值。
  // 修法：进 `main` 先复位到默认再解析 argv —— 与一次性 spawn 的语义对齐（进程级默认）。
  probeFlag = false
  holdFallback = false
  skipSteelOnlyShots = false
  breakBricksOnPath = false
  openingConnect = false
  openingAll = process.env.OPENING_ALL === '1'
  openingMoveOnly = process.env.OPENING_MOVE_ONLY === '1'
  openingStuckTicks = Number(process.env.OPENING_STUCK_TICKS ?? 0) || 0
  openingNoExit = process.env.OPENING_NO_EXIT === '1'
  let outDir = 'tmp/eval-out'
  let difficulty = 'hard'
  let stageIdx = -1
  let seed = -1
  let maxTicks = MAX_TICKS
  let weightsPath = 'tmp/rl-weights/weights.json'
  let intentWeightsPath = ''
  let goalWeightsPath = ''
  // P′-4b 三臂门：per-tick 低层权重 + 模式/α。
  let residualWeightsPath = ''
  let residualMode: ResidualMode = 'residual'
  let residualAlpha = 0.5
  // P′-4c：option-low 低层权重 + 混合系数。
  let optionLowWeightsPath = ''
  let optionLowAlpha = 0.5
  let promiseTicks = 0
  /** option 承诺时长覆盖（0 = 执行器默认 30）。 */
  let replanTicks = 0
  /** E1 诊断臂：intent-oracle 不提交白名单。 */
  let oracleNoFilter = false
  /** E1 诊断臂：固定意图（空 = 用 oracle）。 */
  let oracleFixedIntent = ''
  /** option 纯委托诊断臂（hier-option 线）。 */
  let optionDelegate = false
  /** option 条件强制槽（hier-option 线）：when + slot。 */
  let forceWhen: ForceWhen | null = null
  let forceSlotIndex = -1
  /** option 条件强制意图（hier-option 线）。 */
  let forceIntentWhen: ForceWhen | null = null
  let forceIntentName = ''
  /** 预测式窗口的提前量（格）；缺省 2 = God hard 的 `baseRaceMarginCells`。 */
  let forceIntentLead = 2
  /** `race-gated` 的累计受压门（`pressure ≥ gate`）；缺省 0.30 = §214 分层边界。 */
  let pressureGate = 0.3
  /** `race-gated` 的预热窗口数（0 = 不预热）。 */
  let pressureWarmup = 0
  let policy = 'nn'
  let targetMode: OptionTargetMode = 'nearest'
  /** `--target-mode` 是否显式给过（2026-12-03 fail-closed：option 线不许静默缺省）。 */
  let targetModeGiven = false
  let recordOptionTelemetry = false
  /** 击杀轨迹诊断（每 500 拍）。 */
  let killTraceOn = false
  /** 提前回防阈值（拍；0 = 关）。hier-option 线专用。 */
  let defenseEta = 0
  /** HUNT_DEFEND 活动半径（0 = 关）。 */
  let huntDefendRadius = 0
  let huntDefendLead = 30
  /** 槽 1 真 BREAK 开关（默认 false = HUNT 纯委托）。 */
  let breakSlot = false
  /** §170 追击承诺（拍；0 = 关）。 */
  let huntCommitTicks = 0
  let wver = ''
  let nodeLabel = ''
  // --pack <path>（v3.6）：BCV2 容器输出，语义同 export-rl-rollout（无 shards、空 entries）。
  let packPath = ''
  // M1d：课程自定义关 stageJson（13×13 瓦格，decodeStageGrid 解码）+ lives/level 覆盖。
  let stageJson = ''
  // --course <name>：从课程文件按 0-based 关序取 stage JSON 并解码，loadIndex 归零
  // ——与 eval-course-ckpt-worker 的满池口径逐字节一致（world.stageIndex=0，
  // 而不是把 --stage 当真实关序传给 STAGES[stageIdx] 让 stageIndex 进 killScore 的
  // levelFactor → 分数里程碑掉落分叉）。报告单局导出命令用它复现满池局。
  let courseName = ''
  let livesOverride = ''
  let playerLevelOverride = ''
  // x2 事件 rung（plan/new-era-stop.plan.md §6 R2）：显式开启才加 threat-ONSET；
  // 缺省 = 均匀 K（旧报告逐字节不变）。
  let decisionEvents = false
  // 决策周期 K（plan/k5-rhythm.plan.md）：缺省 = 10（旧报告逐字节不变）；
  // 仅 K≠10 时由 --decision-k 显式传入（值非法 = 响亮拒，不静默回退）。
  let decisionK = DEFAULT_DECISION_K
  // 可选：整局输入录制 → .replay 目录（训练控制台「导出 replay」）。报告 schema 零变化。
  let replayDir = ''
  // 败局归因探针输出目录（--loss-probe）：每局一个 jsonl，文件名带 stage/seed ⇒
  // 分片并行无冲突。缺省空 = 关，报告 schema 逐字节不变。
  let lossProbeDir = ''
  // 追尾入车道（--hunt-lane-align）：1 ⇒ 长距离追击目标投影到同列/同行。
  let huntLaneAlign = 0
  // 封线列放宽 / leash（--seal-wide-cols / --seal-cell-range）。
  let sealWideCols = 0
  let sealCellRange = 0
  let freezeBaseAlways = 0
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') outDir = argv[++i]
    else if (argv[i] === '--difficulty') difficulty = argv[++i]
    else if (argv[i] === '--stage') stageIdx = parseInt(argv[++i], 10)
    else if (argv[i] === '--seed') seed = parseInt(argv[++i], 10)
    else if (argv[i] === '--max-ticks') maxTicks = parseInt(argv[++i], 10)
    else if (argv[i] === '--weights') weightsPath = argv[++i]
    else if (argv[i] === '--policy') policy = argv[++i]
    else if (argv[i] === '--target-mode') {
      const v = argv[++i]
      if (v !== 'nearest' && v !== 'defense') {
        console.error(`[export-eval-game] --target-mode 非法（${v}；只认 nearest|defense）`)
        process.exit(2)
      }
      targetMode = v
      targetModeGiven = true
    } else if (argv[i] === '--option-telemetry') recordOptionTelemetry = true
    // E1 诊断臂（仅 intent-oracle）：不提交白名单。
    else if (argv[i] === '--oracle-no-filter') oracleNoFilter = true
    // E1 固定意图（仅 intent-oracle）：把「选哪个」钉死，单独测该意图下的执行实现。
    else if (argv[i] === '--oracle-fixed-intent') oracleFixedIntent = argv[++i]
    // option 纯委托（仅 hier-option 线）：targetKind 恒 none，与 E1 白名单子链同语义。
    else if (argv[i] === '--option-delegate') optionDelegate = true
    // 击杀轨迹诊断（每 500 拍记 killCount；只读 world.killCount，零 RNG）。
    else if (argv[i] === '--kill-trace') killTraceOn = true
    // 败局归因探针（诊断）：--loss-probe <dir>，每局一个 <stage>-<seed>.jsonl。
    else if (argv[i] === '--loss-probe') lossProbeDir = argv[++i] ?? ''
    // 追尾入车道：--hunt-lane-align（God 参数，默认关）。
    else if (argv[i] === '--hunt-lane-align') huntLaneAlign = 1
    // 封线列放宽（God 参数，默认关）。
    else if (argv[i] === '--seal-wide-cols') sealWideCols = 1
    else if (argv[i] === '--freeze-base-always') freezeBaseAlways = 1
    else if (argv[i] === '--seal-cell-range') {
      const n = parseInt(String(argv[++i] ?? ''), 10)
      if (!Number.isFinite(n) || n < 1 || n > 40) {
        console.error(`[export-eval-game] --seal-cell-range 必须是 1..40（收到 ${argv[i]}）`)
        process.exit(2)
      }
      sealCellRange = n
    }
    // 提前回防（仅 hier-option 线）：--defense-eta <拍>；缺省 0 = 关。
    else if (argv[i] === '--defense-eta') {
      const n = parseInt(String(argv[++i] ?? ''), 10)
      if (!Number.isFinite(n) || n < 0 || n > 3600) {
        console.error(`[export-eval-game] --defense-eta 必须是 0..3600 的整数（收到 ${argv[i]}）`)
        process.exit(2)
      }
      defenseEta = n
    }
    // HUNT_DEFEND（仅 hier-option 线）：--hunt-defend <radius>:<lead>
    else if (argv[i] === '--hunt-defend') {
      const raw = String(argv[++i] ?? '')
      const [rRaw, lRaw] = raw.split(':')
      const r = parseInt(rRaw ?? '', 10)
      const l = lRaw === undefined ? 30 : parseInt(lRaw, 10)
      if (!Number.isFinite(r) || r < 1 || r > 26 || !Number.isFinite(l) || l < 1) {
        console.error(
          `[export-eval-game] --hunt-defend 需要 <radius 1..26>:<lead ≥1>（收到 ${raw}）`,
        )
        process.exit(2)
      }
      huntDefendRadius = r
      huntDefendLead = l
    }
    // 槽 1 真 BREAK（默认关；六槽审计用）。--legacy-slot1 保留为显式 no-op。
    else if (argv[i] === '--break-slot') breakSlot = true
    else if (argv[i] === '--legacy-slot1') breakSlot = false
    // §170 追击承诺（仅 hier-option 线）：--hunt-commit <ticks>；缺省 0 = 关。
    else if (argv[i] === '--hunt-commit') {
      const n = parseInt(String(argv[++i] ?? ''), 10)
      if (!Number.isFinite(n) || n < 0 || n > 3600) {
        console.error(`[export-eval-game] --hunt-commit 必须是 0..3600 的整数（收到 ${argv[i]}）`)
        process.exit(2)
      }
      huntCommitTicks = n
    }
    // option 条件强制槽（仅 hier-option 线）：--force-slot-when <when>:<slot>
    else if (argv[i] === '--force-slot-when') {
      const raw = String(argv[++i] ?? '')
      const [when, slotRaw] = raw.split(':')
      const slotN = parseInt(slotRaw ?? '', 10)
      const okWhen = when === 'threatened' || when === 'ring' || when === 'ring-or-threatened'
      if (!okWhen || !Number.isInteger(slotN) || slotN < 0 || slotN > 5) {
        console.error(
          `[export-eval-game] --force-slot-when 非法（${raw}；格式 <threatened|ring|ring-or-threatened>:<0..5>）`,
        )
        process.exit(2)
      }
      forceWhen = when as ForceWhen
      forceSlotIndex = slotN
    }
    // option 条件强制意图（仅 hier-option 线）：--force-intent-when <when>[@<lead>]:<INTENT>
    else if (argv[i] === '--force-intent-when') {
      const raw = String(argv[++i] ?? '')
      const [whenRaw, intentName] = raw.split(':')
      // 预测式窗口带提前量后缀：`race@4` ⇒ when='race', lead=4。
      const at = whenRaw.indexOf('@')
      const when = at >= 0 ? whenRaw.slice(0, at) : whenRaw
      const lead = at >= 0 ? Number(whenRaw.slice(at + 1)) : 2
      const okWhen =
        when === 'threatened' ||
        when === 'ring' ||
        when === 'ring-or-threatened' ||
        when === 'race' ||
        when === 'race-or-threatened' ||
        when === 'race-gated'
      if (
        !okWhen ||
        !Number.isFinite(lead) ||
        lead < 0 ||
        !INTENT_IDS.includes(intentName as (typeof INTENT_IDS)[number])
      ) {
        console.error(
          `[export-eval-game] --force-intent-when 非法（${raw}；格式 <threatened|ring|ring-or-threatened|race|race-or-threatened|race-gated>[@<lead>]:<INTENT>）`,
        )
        process.exit(2)
      }
      forceIntentWhen = when as ForceWhen
      forceIntentName = intentName
      forceIntentLead = lead
    } else if (argv[i] === '--pressure-gate') {
      // P′-6.3：`race-gated` 的累计受压门（∈[0,1]）。非法即 exit 2（fail-closed）。
      const v = Number(argv[++i])
      if (!Number.isFinite(v) || v < 0 || v > 1) {
        console.error(`[export-eval-game] --pressure-gate 非法（${argv[i]}；必须 ∈[0,1]）`)
        process.exit(2)
      }
      pressureGate = v
    } else if (argv[i] === '--pressure-warmup') {
      // P′-6.3：累计量的预热窗口数（非负整数）。
      const v = Number(argv[++i])
      if (!Number.isInteger(v) || v < 0) {
        console.error(`[export-eval-game] --pressure-warmup 非法（${argv[i]}；必须是非负整数）`)
        process.exit(2)
      }
      pressureWarmup = v
    } else if (argv[i] === '--intent-weights') intentWeightsPath = argv[++i]
    else if (argv[i] === '--goal-weights') goalWeightsPath = argv[++i]
    else if (argv[i] === '--residual-weights') residualWeightsPath = argv[++i]
    else if (argv[i] === '--residual-mode') {
      const v = argv[++i]
      if (v !== 'executor' && v !== 'policy' && v !== 'residual') {
        console.error(
          `[export-eval-game] --residual-mode 非法（${v}；只认 executor|policy|residual）`,
        )
        process.exit(2)
      }
      residualMode = v
    } else if (argv[i] === '--residual-alpha') {
      const v = Number(argv[++i])
      if (!Number.isFinite(v) || v < 0 || v > 1) {
        console.error('[export-eval-game] --residual-alpha 必须在 [0,1]')
        process.exit(2)
      }
      residualAlpha = v
    } else if (argv[i] === '--low-weights') optionLowWeightsPath = argv[++i]
    else if (argv[i] === '--alpha') {
      const v = Number(argv[++i])
      if (!Number.isFinite(v) || v < 0 || v > 1) {
        console.error('[export-eval-game] --alpha 必须在 [0,1]')
        process.exit(2)
      }
      optionLowAlpha = v
    } else if (argv[i] === '--promise-ticks') promiseTicks = parseInt(argv[++i], 10)
    // option 承诺时长（拍）：只影响 option 线；缺省 0 = 执行器默认 30（旧报告逐字节不变）。
    else if (argv[i] === '--replan-ticks') {
      const v = parseInt(argv[++i], 10)
      if (!Number.isFinite(v) || v < 1 || v > 3600) {
        console.error('[export-eval-game] --replan-ticks 必须是 1..3600 的整数')
        process.exit(2)
      }
      replanTicks = v
    } else if (argv[i] === '--wver') wver = argv[++i]
    else if (argv[i] === '--node-label') nodeLabel = argv[++i]
    else if (argv[i] === '--pack') packPath = argv[++i]
    // M1d：课程自定义关 stageJson + lives/level 覆盖（与 export-rl-rollout 同规）
    else if (argv[i] === '--stage-json') stageJson = argv[++i]
    else if (argv[i] === '--course') courseName = argv[++i]
    else if (argv[i] === '--lives-override') livesOverride = argv[++i]
    else if (argv[i] === '--player-level') playerLevelOverride = argv[++i]
    else if (argv[i] === '--replay') replayDir = argv[++i]
    else if (argv[i] === '--decision-events') decisionEvents = true
    else if (argv[i] === '--decision-k') decisionK = parseInt(argv[++i], 10)
    else if (argv[i] === '--probe') probeFlag = true
    else if (argv[i] === '--hold-fallback') holdFallback = true
    else if (argv[i] === '--opening-connect') openingConnect = true
    else if (argv[i] === '--opening-all') openingAll = true
    else if (argv[i] === '--opening-move-only') openingMoveOnly = true
    else if (argv[i] === '--opening-stuck') openingStuckTicks = parseInt(argv[++i], 10)
    else if (argv[i] === '--opening-no-exit') openingNoExit = true
    else if (argv[i] === '--skip-steel-only-shots') skipSteelOnlyShots = true
    else if (argv[i] === '--break-bricks-on-path') breakBricksOnPath = true
    else if (argv[i] === '--suppress-useless-fire') suppressUselessFire = true
    else if (argv[i] === '--suppress-lead-miss-fire') suppressLeadMissFire = true
    else if (argv[i] === '--joint-argmax') jointArgmax = true
    else if (argv[i] === '--pickup-bias') pickupBias = parseFloat(argv[++i])
    else if (argv[i] === '--pickup-radius') pickupRadius = parseInt(argv[++i], 10)
    else if (argv[i] === '--enemy-clear-cells') enemyClearCells = parseInt(argv[++i], 10)
    else if (argv[i] === '--no-joint-argmax') jointArgmax = false
    else if (argv[i] === '--ablate-extra') ablateSpec = argv[++i]
    else if (argv[i] === '--ablate-ch') ablateChSpec = argv[++i]
  }
  // P′-0 fail-closed：--policy 只认本工具真正实现的集合；未知名此前会静默落到
  // ScriptedInput（策略基线错路），现在直接拒绝。
  const KNOWN_EVAL_POLICIES = [
    'nn',
    'nn-goal',
    'god',
    'goal',
    'goal-god',
    'intent-exec',
    'hier-option',
    'hier-option-residual',
    'option-low',
    // E1 天花板探针（2026-12-03 接回统一入口）：oracle 选意图 + 白名单委派执行，
    // 无 NN 权重。此前只能走已删除的 m1-eval ⇒ §P′-1 之后无法复测。
    'intent-oracle',
    // Rule AI（2026-12-12）：规则目标层 + 执行器，整局面板同口径；无 NN 权重。
    'rule',
  ] as const
  if (!(KNOWN_EVAL_POLICIES as readonly string[]).includes(policy)) {
    console.error(
      `[export-eval-game] unknown --policy ${policy} (known: ${KNOWN_EVAL_POLICIES.join('|')})`,
    )
    process.exit(2)
  }
  if (!Number.isInteger(decisionK) || decisionK < 1) {
    console.error(`[export-eval-game] --decision-k 非法（${decisionK}；必须 ≥1 的整数）`)
    process.exit(2)
  }
  // B8/B10 同机制（抑制空枪），按 plan/nn-input-inference-rules.plan.md §3.1 不组合；
  // NNInput 里两者同开时 B8 优先，这里直接拒绝而不是静默改变语义。
  if (suppressUselessFire && suppressLeadMissFire) {
    console.error(
      '[export-eval-game] --suppress-useless-fire 与 --suppress-lead-miss-fire 同机制，不得同时开启',
    )
    process.exit(2)
  }
  if (!Number.isInteger(stageIdx) || !Number.isInteger(seed)) {
    console.error('[export-eval-game] --stage/--seed required')
    process.exit(2)
  }
  // arena 编号命名空间（goal-nn 卡 A1/A2）：si >= 1000 经 ARENA_LADDER 解析，
  // 门禁贪心评估（S 级通关率）在 arena 上进行。stageIndex 传 0（同
  // export-rl-rollout 的修复——1.05^index 缩放经里程碑掉落反哺玩法）。
  // --course <name>：从课程文件按 0-based 关序取 stage JSON，令后续 `custom` 分支
  // 以 loadIndex=0 / world.stageIndex=0 跑，与 eval-course-ckpt-worker 满池口径等价。
  // 与 --stage-json 互斥（两者都走自定义关解码，同时给会响亮拒）。
  let courseLives: number | null = null
  let courseLevel: number | null = null
  let json = stageJson
  if (courseName) {
    if (stageJson) {
      console.error('[export-eval-game] --course 与 --stage-json 不得同时给')
      process.exit(2)
    }
    const coursePath =
      courseName.endsWith('.jsonc') || courseName.endsWith('.json')
        ? courseName
        : `nn-training/levels/${courseName}.jsonc`
    const course = parseCourseJsonc(readFileSync(coursePath, 'utf8')) as {
      stages?: unknown[]
      level?: string
      player?: { lives?: number; level?: number }
    }
    const stages = courseStagesOf(course as never) ?? []
    const s = stages[stageIdx]
    if (!s) {
      console.error(`[export-eval-game] --course ${courseName} 无 0-based 关序 ${stageIdx}`)
      process.exit(2)
    }
    json = JSON.stringify(s)
    // 课程 player 覆盖（仅当命令行未显式给 --lives-override / --player-level）
    const lvPath = course.level
      ? course.level.endsWith('.jsonc') || course.level.endsWith('.json')
        ? course.level
        : `nn-training/levels/${course.level}.jsonc`
      : ''
    const lv = lvPath
      ? (parseCourseJsonc(readFileSync(lvPath, 'utf8')) as {
          player?: { lives?: number; level?: number }
        })
      : null
    const player = course.player ?? lv?.player
    if (player?.lives !== undefined) courseLives = player.lives
    if (player?.level !== undefined) courseLevel = player.level
  }
  // M1d 守卫①：--stage-json 先解码（短路 arena/真实关解析）；守卫②：自定义关 index 0。
  // --course 用 2000+stageIdx 作为 stageId，与满池 worker 一致（stage.id 不进 gameplay）。
  const custom = json ? decodeStageGrid(json, courseName ? 2000 + stageIdx : stageIdx, seed) : null
  const stage = custom ?? (isArenaId(stageIdx) ? resolveArenaStage(stageIdx)! : STAGES[stageIdx])
  const loadIndex = custom ? 0 : isArenaId(stageIdx) ? 0 : stageIdx
  mkdirSync(outDir, { recursive: true })
  if (replayDir) mkdirSync(replayDir, { recursive: true })
  // v4.0：仅 'nn' 策略需要权重文件（god/goal-god/intent/goal 各自携带自己的权重源）。
  const weightsText = policy === 'nn' ? readFileSync(weightsPath, 'utf8') : '{}'
  const intentWeightsText = intentWeightsPath ? readFileSync(intentWeightsPath, 'utf8') : ''
  const goalWeightsText = goalWeightsPath ? readFileSync(goalWeightsPath, 'utf8') : ''
  const residualWeightsText = residualWeightsPath ? readFileSync(residualWeightsPath, 'utf8') : ''
  const optionLowWeightsText = optionLowWeightsPath
    ? readFileSync(optionLowWeightsPath, 'utf8')
    : ''
  if (policy === 'goal' && !goalWeightsText) {
    console.error('[export-eval-game] --policy goal requires --goal-weights')
    process.exit(2)
  }
  // option 线权重的 intentDim 必须是 6（HierOptionExecutor 构造期也会拒；这里提前给可读原因）。
  if (
    (policy === 'hier-option' || policy === 'hier-option-residual' || policy === 'option-low') &&
    !intentWeightsText
  ) {
    console.error(`[export-eval-game] --policy ${policy} requires --intent-weights`)
    process.exit(2)
  }
  if (policy === 'hier-option-residual' && !residualWeightsText) {
    console.error('[export-eval-game] --policy hier-option-residual requires --residual-weights')
    process.exit(2)
  }
  if (policy === 'option-low' && optionLowAlpha > 0 && !optionLowWeightsText) {
    console.error('[export-eval-game] --policy option-low --alpha >0 requires --low-weights')
    process.exit(2)
  }
  if (
    targetMode === 'defense' &&
    policy !== 'hier-option' &&
    policy !== 'hier-option-residual' &&
    policy !== 'option-low'
  ) {
    console.error(
      '[export-eval-game] --target-mode defense 只支持 --policy hier-option[-residual]|option-low',
    )
    process.exit(2)
  }
  // fail-closed（2026-12-03）：option 线必须显式声明 target 规则。缺省 nearest 曾让
  // defense 训练的权重沿整条链静默按 nearest 评（54.29% vs 75.43%，
  // `reports/target-mode-accounting-20261203.md`）——训练口径不会自动进 eval。
  if (consumesTargetMode(policy) && !targetModeGiven) {
    console.error(
      `[export-eval-game] --policy ${policy} 必须显式给 --target-mode <nearest|defense>` +
        '（不许静默落回 nearest）',
    )
    process.exit(2)
  }
  // 生效规格指纹（P-A）：决定行为的所有旋钮进指纹；权重身份走 weightsSha，不进指纹
  // （`--weights a --weights b` 是合法多臂，掺 sha 会把正常多臂误判成跨口径）。
  const specFingerprint = evalSpecFingerprint({
    policy,
    targetMode,
    replanTicks,
    decisionEvents,
    decisionK,
    openingConnect,
    openingAll,
    openingMoveOnly,
    openingStuck: openingStuckTicks,
    // 压力门只服务 `race-gated` 强制意图臂；未挂该臂时不进指纹（缺省 0.3 不是本局口径）。
    pressureGate: forceIntentWhen === 'race-gated' ? pressureGate : undefined,
    pressureWarmup: forceIntentWhen === 'race-gated' ? pressureWarmup : undefined,
    optionDelegate,
    forceSlotWhen: forceWhen !== null ? `${forceWhen}:${forceSlotIndex}` : undefined,
    forceIntentWhen:
      forceIntentWhen !== null
        ? `${forceIntentWhen}@${forceIntentLead}:${forceIntentName}`
        : undefined,
    oracleNoFilter,
    oracleFixedIntent,
    killTrace: killTraceOn,
    // 提前回防只非默认值进指纹（旧报告形状不变）。
    ...(defenseEta > 0 ? { defenseEta } : {}),
    ...(huntDefendRadius > 0 ? { huntDefend: `${huntDefendRadius}:${huntDefendLead}` } : {}),
    ...(breakSlot ? { breakSlot } : {}),
    ...(huntCommitTicks > 0 ? { huntCommitTicks } : {}),
  })
  const lossTraceRows: LossTraceSample[] | null = lossProbeDir ? [] : null
  const res = runEvalOne(
    loadIndex,
    stage,
    seed,
    difficulty,
    maxTicks,
    weightsText,
    policy,
    intentWeightsText,
    goalWeightsText,
    promiseTicks,
    isArenaId(stageIdx) ? stageIdx : 0,
    livesOverride ? parseInt(livesOverride, 10) : courseLives,
    playerLevelOverride ? parseInt(playerLevelOverride, 10) : courseLevel,
    replayDir,
    stageIdx,
    decisionEvents,
    decisionK,
    holdFallback,
    jointArgmax,
    pickupBias,
    pickupRadius,
    enemyClearCells,
    targetMode,
    // option 线默认产诊断（报告多一个键，旧策略没有）；`--option-telemetry` 只是显式开关。
    recordOptionTelemetry ||
      policy === 'hier-option' ||
      policy === 'hier-option-residual' ||
      policy === 'option-low',
    residualWeightsText,
    residualMode,
    residualAlpha,
    optionLowWeightsText,
    optionLowAlpha,
    // G2 归因臂的两个诊断开关只在程序内调用（无 argv）；CLI 恒为默认 False。
    false,
    false,
    // 承诺时长：0 = 执行器默认（30）⇒ 旧命令的报告逐字节不变。
    replanTicks,
    // E1 诊断臂：缺省 false = 历史语义（旧命令逐字节不变）。
    oracleNoFilter,
    oracleFixedIntent,
    optionDelegate,
    forceWhen !== null ? { slot: forceSlotIndex, when: forceWhen } : null,
    forceIntentWhen !== null
      ? {
          intent: forceIntentName as IntentId,
          when: forceIntentWhen,
          lead: forceIntentLead,
          pressureGate,
          pressureWarmup,
        }
      : null,
    killTraceOn,
    defenseEta,
    huntDefendRadius > 0 ? { radius: huntDefendRadius, lead: huntDefendLead } : null,
    breakSlot,
    huntCommitTicks,
    lossProbeDir ? lossTraceRows : null,
    huntLaneAlign,
    sealWideCols,
    sealCellRange,
    freezeBaseAlways,
  )
  // 败局归因探针落盘：每局一个文件（stage/seed 命名 ⇒ 分片并行无写冲突）。
  // 全量写（不只败局）：分析侧要拿通关局的近终局距离做对照。
  if (lossProbeDir && lossTraceRows) {
    mkdirSync(lossProbeDir, { recursive: true })
    writeFileSync(
      `${lossProbeDir}/loss-${stageIdx}-${seed}.jsonl`,
      lossTraceRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    )
  }
  // 权重指纹：eval 报告必须自带"用的是哪份权重"（2026-08-30 A4/A5 评估
  // 排查教训——无指纹时静默回退无法被发现）。
  const weightsSha = new Bun.CryptoHasher('sha256').update(weightsText).digest('hex').slice(0, 12)
  const report = {
    weightsSha,
    collector: 'RL-eval',
    rewardScheme: 'v7-pure',
    difficulty,
    stage: stageIdx,
    seed,
    policy,
    // 实验臂身份：option 线恒写（含 nearest）——行必须自证「target 规则是选择而不是缺省」；
    // 非 option 线不写（该旋钮无语义，旧报告形状不变）。
    ...(consumesTargetMode(policy) ? { targetMode } : {}),
    // 生效规格指纹（P-A）：聚合器按它拒收跨口径合并。
    specFingerprint,
    // 承诺时长：只非默认值写（旧报告形状不变；读数须能反查是几拍承诺）。
    ...(replanTicks > 0 ? { replanTicks } : {}),
    ...(policy === 'hier-option-residual' ? { residualMode, residualAlpha } : {}),
    ...(policy === 'option-low' ? { optionLowAlpha } : {}),
    ...(res.optionTelemetry ? { optionTelemetry: res.optionTelemetry } : {}),
    ...(res.oracleGap ? { oracleGap: res.oracleGap } : {}),
    ...(res.killTrace ? { killTrace: res.killTrace } : {}),
    ...(res.opening ? { opening: res.opening } : {}),
    ...(res.probe ? { probe: res.probe } : {}),
    // R11：失败细分 + 基地族顶层直出（此前只存在于 `scorable` 嵌套层）。
    lossDetail: res.lossDetail ?? null,
    lives: res.lives,
    baseAlive: res.baseAlive,
    baseWallIntact: res.baseWallIntact,
    baseWallTotal: res.baseWallTotal,
    basePressureMean: res.basePressureMean,
    basePressureSamples: res.basePressureSamples,
    powerUpsSpawned: res.powerUpsSpawned,
    clearTick: res.clearTick,
    puCollectedRatio:
      res.powerUpsSpawned && res.powerUpsSpawned > 0
        ? +(res.powerUpsCollected / res.powerUpsSpawned).toFixed(4)
        : null,
    ...(res.ablate ? { ablate: res.ablate } : {}),
    outcome: res.outcome,
    ticks: res.ticks,
    win: res.win,
    cleared: res.cleared,
    score: res.score,
    quality: res.quality,
    dims: res.dims,
    scorable: res.scorable,
    kills: res.kills,
    // 环内拦截（2026-11-22）：环内/环外击杀拆分 + 进环→死亡拍数。
    ringCells: res.ringCells,
    ringIntruders: res.ringIntruders,
    ringKills: res.ringKills,
    ringEscaped: res.ringEscaped,
    ringAlive: res.ringAlive,
    ringTtkMean: res.ringTtkMean,
    killsOuter: res.killsOuter,
    baseIntruderTicks: res.baseIntruderTicks,
    enemyHits: res.enemyHits,
    playerHits: res.playerHits,
    playerDamageTaken: res.playerDamageTaken,
    // B4 哨兵（Bf9）：解冻后 60 拍内承伤份额；基线 = 新 schema null 腿同期值。
    postThawDamage: res.postThawDamage,
    postThawDamageRate: +res.postThawDamageRate.toFixed(4),
    playerHpRatio: +res.playerHpRatio.toFixed(4),
    dangerTicks: res.dangerTicks,
    threatTicks: res.threatTicks,
    dmgFirst600: res.dmgFirst600,
    // metrics v9：命中方位 5 列 + 穿越税 4 列（顶层直出，与 rollout metrics 行同源）。
    backHits: res.backHits,
    sideHits: res.sideHits,
    frontHitsExempt: res.frontHitsExempt,
    farHits: res.farHits,
    geoFallback: res.geoFallback,
    onLaneTicks: res.onLaneTicks,
    onLaneExemptTicks: res.onLaneExemptTicks,
    onLaneMoveTicks: res.onLaneMoveTicks,
    onLaneHoldFireTicks: res.onLaneHoldFireTicks,
    // metrics v10：差距四族 15 列（顶层直出，与 rollout metrics 行同源）。
    stopTicks: res.stopTicks,
    wallPressTicks: res.wallPressTicks,
    aliveTicks: res.aliveTicks,
    fireHeldTicks: res.fireHeldTicks,
    idleTicks: res.idleTicks,
    enemyDist: res.enemyDist,
    // metrics v13（切片 5）：`pickupDist` + `th*` 10 列（顶层直出，eval_rows 侧补齐面）。
    pickupDist: res.pickupDist,
    thBreach: res.thBreach,
    thBreachAimed: res.thBreachAimed,
    thDirect: res.thDirect,
    thDirectAimed: res.thDirectAimed,
    thShotsAtBaseCum: res.thShotsAtBaseCum,
    thBulletsAtBase: res.thBulletsAtBase,
    thCostBreach: res.thCostBreach,
    thCostBreachAimed: res.thCostBreachAimed,
    thCostDirect: res.thCostDirect,
    thCostDirectAimed: res.thCostDirectAimed,
    nearEnemy4Ticks: res.nearEnemy4Ticks,
    damageBursts: res.damageBursts,
    maxDamage120: res.maxDamage120,
    damageWhileLow: res.damageWhileLow,
    encl1Ticks: res.encl1Ticks,
    encl2Ticks: res.encl2Ticks,
    encl3pTicks: res.encl3pTicks,
    enclMax: res.enclMax,
    aimHits: res.aimHits,
    aimHitDistSum: res.aimHitDistSum,
    aimBricks: res.aimBricks,
    aimIgnited: res.aimIgnited,
    aimMisses: res.aimMisses,
    hurtWeight: res.hurtWeight,
    enclWeightTicks: res.enclWeightTicks,
    cornerWeightTicks: res.cornerWeightTicks,
    // metrics v11（idx74–75）：顶层直出（与 rollout metrics 行同源；eval_rows 侧经 EVAL_V11_KEYS）。
    nearSqSum: res.nearSqSum,
    postHitLaneTicks: res.postHitLaneTicks,
    freezeShieldWindowTicks: res.freezeShieldWindowTicks,
    hitsInFreezeShieldWindow: res.hitsInFreezeShieldWindow,
    deathDerivedShieldTicks: res.deathDerivedShieldTicks,
    hitRate: res.playerShots > 0 ? +(res.enemyHits / res.playerShots).toFixed(4) : 0,
    powerUpsCollected: res.powerUpsCollected,
    // T0.4 顶层贯通（§3.3 🟠🔴）：EvalStore / eval_dispatch.record() 直读这些键。
    enemyTotal: res.enemyTotal,
    playerDeaths: res.playerDeaths,
    playerShots: res.playerShots,
    playerLevel: res.playerLevel,
    cellsVisited: res.cellsVisited,
    firstKillTick: res.firstKillTick,
    stuckTicks: res.stuckTicks,
    puSpawnBomb: res.puSpawnBomb,
    puSpawnTank: res.puSpawnTank,
    puSpawnFreeze: res.puSpawnFreeze,
    puSpawnShield: res.puSpawnShield,
    puSpawnStar: res.puSpawnStar,
    puGotBomb: res.puGotBomb,
    puGotTank: res.puGotTank,
    puGotFreeze: res.puGotFreeze,
    puGotShield: res.puGotShield,
    puGotOther: res.puGotOther,
    // Phase 0 逐敌种画像：eval-course-ckpt 分布式路径消费（节点 pack manifest 顶层）。
    hitsByKind: res.hitsByKind,
    killsByKind: res.killsByKind,
    exposureByKind: res.exposureByKind,
    firstHitKind: res.firstHitKind,
    firstKillKind: res.firstKillKind,
    killOrder: res.killOrder,
    killerKinds: res.killerKinds,
    // 新纪元死刑通道（plan §2 #9/P1-2 方案 a）：裸透传；旧 bundle 的 res 无此四列时为
    // undefined，JSON 落盘即缺席，读数方按无信号处理（与 EvalCourseRow 可选字段同约）。
    moveHist: res.moveHist,
    decisions: res.decisions,
    stopRuns: res.stopRuns,
    // R2.3 决策门读数（`--decision-events` 时才有意义；缺省不写，保旧报告逐字节不变）。
    ...(decisionEvents ? { decisionReadout: res.decisionReadout } : {}),
    // feat：本局评估由哪条 features 后端产出（native / wasm / ts）。与 rollout 的 shard
    // manifest 同口径（rollout-eval-opt.plan.md §4 记账）——「以为开了 native 其实回落了」
    // 在 eval 侧同样要能事后看出来。与 wver **解耦**（本机直跑无 wver 也要记）。
    // 不进任何 data_fp（eval 侧本就没有）。
    // 推理规则归因（默认关 ⇒ 不写键，旧报告逐字节不变）。
    ...(skipSteelOnlyShots || breakBricksOnPath || suppressUselessFire || suppressLeadMissFire
      ? {
          inferenceRules: {
            ...(skipSteelOnlyShots ? { skipSteelOnlyShots: true } : {}),
            ...(breakBricksOnPath ? { breakBricksOnPath: true } : {}),
            ...(suppressUselessFire ? { suppressUselessFire: true } : {}),
            ...(suppressLeadMissFire ? { suppressLeadMissFire: true } : {}),
          },
        }
      : {}),
    feat: featuresEngine(),
    ...(wver ? { wver, node: nodeLabel } : {}),
    // Hybrid opening 归因（默认关 ⇒ 不写键，bare 报告逐字节不变）。
    ...(openingConnect && openingReport ? { opening: openingReport } : {}),
  }
  writeFileSync(`${outDir}/_eval_report.json`, JSON.stringify(report, null, 2))
  if (packPath) {
    // 溯源戳与 v1 agent 主线程所盖戳一致（mode='eval' 是 validate_eval_result 的对账项）。
    const packManifest = {
      ...report,
      mode: 'eval',
      elapsedSec: serviceElapsedSec(t0, argv),
    }
    writeFileSync(packPath, buildPack(packManifest, []))
  }
  console.log(
    `[eval-game] s${stageIdx} seed${seed} outcome=${res.outcome} ticks=${res.ticks} ` +
      `win=${res.win} score=${res.score.toFixed(3)} kills=${res.kills} ` +
      `hitRate=${res.playerShots > 0 ? (res.enemyHits / res.playerShots).toFixed(3) : 0} pickups=${res.powerUpsCollected}` +
      (decisionEvents
        ? ` decisions=${res.decisionReadout?.n ?? 0} events=${res.decisionReadout?.events ?? 0} avgDt=${res.decisionReadout?.avgDt ?? 0} minDt=${res.decisionReadout?.minDt ?? 0}`
        : ''),
  )
}

if (import.meta.main) {
  if (process.argv.includes('--serve')) runServe(main)
  else main(process.argv.slice(2))
}

/**
 * hier-option-executor.ts — P′-4a 选择层执行器：option 联合槽 → E2′ `nn-option`。
 *
 * 与 `IntentExecutor`（8 意图）同生命周期，区别是动作空间 = `src/ai/intent/options.ts`
 * 的 6 个联合槽（3 option × pathMode，HOLD_break 掩码）：
 *   - 每 `replanEvery`（默认 30）拍：obs 编码 → 注入（上一槽 one-hot(6) + 槽龄）→
 *     网络 logits（或外部 `rlPick` 采样）→ argmax/masked 采样 → 生成
 *     `NNOptionCommand`（target 由 options.ts 规则决定，不是学习头）；
 *   - 注入 `_optionCmd` + `_candidateOverride = {'nnOption'}` ⇒ God-AI 的
 *     `thinkImpl → runChain → endFrame` 里由 E2′ candidate 执行（P′-3 已验证与 E1
 *     逐字节等价）；
 *   - 窗口内命令冻结（承诺），切换只在 replan 帧发生——semi-MDP 语义与 intent RL 同源。
 *
 * 确定性：纯前向 + 纯 World 读 + God-AI 独立 RNG（`opts.rng`，与 world.rng 解耦）；
 * 零 `Math.random()`、零 world.rng 消费。同 seed 双跑逐字节一致（单测断言）。
 */
import { type Direction, BASE_POS, TICK_MS } from '../constants'
import { manhattan } from '../utils/helpers'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import type { RNG } from '../utils/RNG'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS, type GodAIParams } from '../ai/GodAIInput'
import { INTENT_REPLAN_TICKS } from '../ai/intent/tagger'
import {
  BREAK_SLOT,
  OPTION_DIM,
  OPTION_INJECT_DIM,
  OPTION_SLOT_MASK,
  buildOptionCommand,
  optionSlotId,
  type OptionTargetMode,
  type OptionTargetModeRule,
} from '../ai/intent/options'
import { DURATION_MAX_TICKS, type IntentId } from '../ai/intent/vocab'
import { candidateOverrideForIntent } from '../ai/intent/vocab'
import { ObsEncoder } from './obs-encoder'
import { buildIntentModelFromText, type IntentModelLike } from './infer'
import { countBaseIntruders } from './danger-metrics'
import { buildEtaField, etaLead } from './eta-field'

export interface HierOptionExecutorOptions {
  /** option 线权重（`arch.intentDim` 必须 = 6；rlPick 模式下可省略）。 */
  weightsText?: string
  godParams?: GodAIParams
  /** 内部 God-AI 决策 RNG（§47：与 world.rng 解耦，重放保真）。 */
  rng?: RNG
  replanEvery?: number
  /**
   * 训练采样器（rollout collector）：在 replan 帧调用，返回槽 idx（替代 argmax）。
   * sampler 负责网络前向 + 采样 + logp/value 记录（collector 侧持有模型）。
   */
  rlPick?: (
    obs: Uint8Array,
    scalars: Float32Array,
    inject: Float32Array,
    tick: number,
    entities?: Float32Array,
    entityMask?: Uint8Array,
  ) => number
  /** target 规则（intent_target 实验）：nearest 缺省 = 旧规则；defense 仅换 IB 受威胁目标 / HOLD 锚点。 */
  targetMode?: OptionTargetMode
  /**
   * 诊断臂（2026-12-03）：true ⇒ option 命令的 `targetKind` 强制 `none`（纯委托）。
   *
   * 背景：`buildOptionCommand` 在有敌时给 HUNT 填 `targetKind='enemy'` ⇒ NNOption 走
   * 「目标执行」路径（自己 `navigateTowards` + 开火），而不是 God 的 7 候选链。
   * 固定 HUNT 走白名单实测 75.14%，策略走 nnOption 目标执行只有 54.29%
   * （`tmp/e1-gap/{fixed-HUNT,e1}/rows.jsonl`）⇒ 本开关就是把差异单独立出来的那一刀。
   */
  optionDelegate?: boolean
  /**
   * 提前回防（2026-12-04，默认 0 = 关）：`lead = min(敌人 ETA) − 玩家 ETA ≤ 本值` 时，
   * 把 HUNT/BREAK 覆盖为 `INTERCEPT_BASE_direct`，且**目标强制基地锚点**（守位，不追敌）。
   *
   * 依据：差速探针（`tmp/hard0/window-zones.txt` / `eta-lead.txt`）——thr 时 83% 的
   * 窗口玩家还在 9 格以外；`lead` 在首次掉砖前 300 拍已 ≤0（中位 −2），而现有
   * `isBaseUnderThreat()` 要等基地已受压。阈值量纲 = 拍，典型 10–60。
   * 与 §214 的「提前 N 格回防」不同：那个按距离提前，触发点仍在受压附近；本项按
   * 双向 ETA 比较，天然包含玩家自身回防时间。
   */
  defenseEta?: number
  /**
   * HUNT_DEFEND（2026-12-04）：`0 < lead ≤ lead` 时把导航目标夹到基地 `radius` 格内
   * （`GodAIInput._zoneClamp`）——**槽与候选链都不变**，HUNT 仍纯委托，只是敌人出圈
   * 时不追出去。null / 缺省 = 关（旧路径逐字节不变）。
   */
  huntDefend?: { radius: number; lead: number } | null
  /**
   * 槽 1 语义（2026-12-04 翻转默认）：**缺省 = 槽 1 按槽 0（HUNT 纯委托）执行**，
   * 与 it408 的训练语义一致（训练时槽 1 = HUNT_break 等价）。
   *
   * 背景：P-E 把槽 1 原地改成真 BREAK 后，部署走 NNOption 目标执行、绕过 God 候选链；
   * it408 没按该语义训练 ⇒ 700 局 58.86%，而按 HUNT 委托是 65.43%（+6.57pp，p=0.0086）。
   * 真 BREAK 须显式 `breakSlot: true` 开启（`option-slot-audit` 这类六槽审计要用）。
   */
  breakSlot?: boolean
  /** @deprecated 用 `breakSlot`；保留兼容：`legacySlot1:false` 等价于 `breakSlot:true`。 */
  legacySlot1?: boolean
  /**
   * HUNT 不可达降级（2026-12-04）：缺省 **1 = 开**（option 线修正 idle）。
   * 0 = 关（与 God 默认链一致）。`godParams.huntDegradeMode` 显式给值时以它为准。
   */
  huntDegradeMode?: number
  /**
   * 逐 replan 决策轨迹（诊断，2026-12-03）：默认关 = 零额外分配、行为逐字节不变。
   *
   * 为什么不能复用 `slotTrace`：那个只在**槽变化**时 push，拿不到「每窗口选了什么」，
   * 也就无法与 tagger 的逐窗口意图做一致率对齐。开的时候会记 (tick, slot, threatened)。
   */
  recordDecisionTrace?: boolean
  /**
   * 诊断臂（2026-12-03）：**按局面条件**强制槽（返回 undefined = 不干预）。
   *
   * 用途：败局归因显示 86% 输在基地被拆（`reports/failure-attrib-20261203.md`），
   * 要测「基地受压 / 敌人进环时改守」能救回多少。与「全程固定槽」不同：只在
   * 条件成立的那部分窗口覆盖 NN 输出，其余窗口保持原策略 ⇒ 测的是**选择的价值**，
   * 不是「换一个全程策略」。
   */
  forceSlot?: (ctx: ForceSlotContext) => number | undefined
  /**
   * 诊断臂（2026-12-03）：按局面条件**强制意图白名单**（返回 undefined = 不干预）。
   *
   * 与 `forceSlot` 的区别：`forceSlot` 换槽但仍走 `nnOption` 实现（§199 的劣化路径）；
   * 本开关直接换成 `candidateOverrideForIntent(intent)` 的 God 候选白名单（E1 路径，
   * 已证 75%），并在强制期间清空 `_optionCmd`。用途：把「回防 / 拦截」这个**动作语义**
   * 与「IB/HOLD 槽的实现」分开测 —— §201 的四层全负是动作+实现双重坏，本开关拆开它们。
   */
  forceIntent?: (ctx: ForceSlotContext) => IntentId | undefined
  /**
   * 转向纪律（2026-12-03，§212 的直接产物）：**不请求会被冷却回退的转向**。
   *
   * 动机（实测 700 局）：策略每局出现 ~55 次「连续零位移 ≥10 拍」，其中 79.8% 的段
   * 在采样那一拍的 `sinceTurnMs < turnCooldownMs`（本课程 200ms = 12 拍）——即
   * **它请求了一个当前会被回退的转向**，`SimulationCombat.applyTurnCooldown` 的回应是
   * `dir = prevMoveDir; moving = false` ⇒ 原地站住 11–12 拍。教师 863 段里 **0 段**
   * 是这种形状（它 100% 是「主动不请求」）。转向冷却本身是任务侧规则，不动它；
   * 这里只补执行器纪律：**当转向必然被拒时，改沿已提交朝向前进（该向可走才换）**。
   *
   * 性质的保证：不新增任何转向、不阻断任何能被接受的转向 —— 只把「本来要站住的拍」
   * 换成沿旧轴的一格前进；旧轴不可走时保持原请求（照旧站住）。
   */
  turnDiscipline?: boolean
  /**
   * 转向去抖（2026-12-03，§212 的第二刀）：**新方向必须连续 N 拍出现才真的转**。
   *
   * 依据（逐拍实证，`stuck-ring`）：tick 366 把朝向从 `up` 转成 `left`（被接受、移动 1 拍），
   * tick 367 候选链立刻又给出 `up` —— 一个 **1 拍的转向毛刺**，因转向冷却 200ms=12 拍
   * 而变成 **11 拍原地站住**。700 局里这类「冷却回退」占卡住段的 79.8%（3301/4136），
   * 每段中位 11 拍、`sinceTurnMs` 集中在 160–179ms（差 2 拍）。
   *
   * 与 `turnDiscipline` 的区别（那条已判负 −10.43pp）：discipline 用「沿旧轴前进」填坑，
   * 改变了位移；hysteresis 只是**把 1 拍的毛刺丢掉**，不新增任何位移方向。
   * 0 = 关闭（缺省，逐字节不变）。
   */
  turnHysteresis?: number
  /**
   * 窗口级 `targetMode` 规则（P′-6.0，2026-12-03）：把「打威胁者 / 打最近者」从构造期常量
   * 变成**逐 replan** 的选择。缺省 `always` ⇒ 行为与 `targetMode` 常量逐字节相同。
   *
   * 依据：`nearest`(507) 与 `defense`(528) 的同面板逐局并集 = **589 = 84.14%（+8.71pp）**
   * ⇒ 一个只在受压窗口生效的二值选择，杠杆 8.71pp，现状却是全局常量（plan §2.7）。
   *
   * 注意语义边界：HUNT 已是纯委托、**不读 targetMode**；本规则只影响
   * IB 的 `targetId`（仅在 `threatened` 时生效）与 HOLD 的锚点朝向（**不受 threatened 门控**）。
   * 所以规则之间的差异几乎全部来自 HOLD 窗口。
   */
  targetModeRule?: OptionTargetModeRule
}

/** `forceSlot` 的局面入参（只读 World + 本窗口诊断量）。 */
export interface ForceSlotContext {
  tick: number
  /** 本窗口 `isBaseUnderThreat()`（与 option telemetry 同源）。 */
  threatened: boolean
  /** 当前基地环内活敌数（`countBaseIntruders`）。 */
  ringIntruders: number
  /**
   * 预测式回防信号（P′-6.2，2026-12-03）：`min(dE − dP)`，只统计 `dE ≤ range` 的活敌；
   * 无候选敌时 `Infinity`。见 {@link HierOptionExecutor.baseRaceGap}。
   */
  raceGap: number
  /**
   * 本局**累计**受压占比（P′-6.3）：`threatened窗口 / replan窗口`，含本窗口。
   *
   * 只用已经发生的窗口 ⇒ 纯在线、无未来信息。§214 的处理前分层显示回防效应按这个量
   * 翻符号（`<30%` 局 −4.9~−5.6pp、`≥30%` 局 +4.9~+5.5pp，DiD z 2.7~3.05）
   * ⇒ 它是有区分力的门控量，而瞬时 `threatened` 不是。
   */
  pressure: number
  /**
   * 参与 `pressure` 统计的窗口数（= 本局至今的 replan 窗口数，含本窗口）。
   * 用途：给累计量加**预热**——局首几窗 `threatened/1` 恒为 0 或 1，没有统计意义。
   */
  pressureWindows: number
}

/** 一条 replan 决策记录（仅 `recordDecisionTrace` 开启时产生）。 */
export interface OptionDecisionRecord {
  /** 该 replan 发生的世界帧号。 */
  tick: number
  /** 策略选中的槽（0..5）。 */
  slot: number
  /** 本窗口 `isBaseUnderThreat()`（分层用）。 */
  threatened: boolean
}

/** 每局 option 线诊断（m1-eval `--option-telemetry` 时回传；零 RNG、零 World 写入）。 */
export interface OptionTelemetry {
  /** replan 窗口数。 */
  replans: number
  /** 其中 `isBaseUnderThreat()` 为真的窗口数。 */
  threatened: number
  /** 每个槽被承诺的 replan 窗口数（下标 = 槽）。 */
  slotWindows: number[]
  /** 命令带 `targetId` 的窗口数（defense 的 IB 敌目标命中）。 */
  enemyTargetWindows: number
  /** 上一次 replan 指定的 targetId 到本窗口已不可用（死亡/消失）的次数。 */
  targetLost: number
  /**
   * `forceIntent` 真正接管本窗口的次数（P′-6.2 诊断）。
   * 用途：给「预测式窗口」一个**窗口宽度**读数 —— 只看胜率无法区分「时机错了」
   * 与「根本没触发」，两者必须分开判。缺省臂恒 0。
   */
  forceIntentWindows: number
}

function newOptionTelemetry(): OptionTelemetry {
  return {
    replans: 0,
    threatened: 0,
    slotWindows: Array<number>(OPTION_DIM).fill(0),
    enemyTargetWindows: 0,
    targetLost: 0,
    forceIntentWindows: 0,
  }
}

/** 指定 id 是否仍是场上活敌（defense targetId 的诊断口径）。 */
function isLiveEnemyId(world: World, id: number): boolean {
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]
    if (t.id === id) return t.alive && !t.isPlayer && t.spawnTimer <= 0
  }
  return false
}

const NN_OPTION_SET: ReadonlySet<string> = new Set(['nnOption'])
const DEFAULT_REPLAN = INTENT_REPLAN_TICKS // 30

/** 掩码 argmax（HOLD_break 恒 -inf；越界/全掩码返回 -1）。 */
export function argmaxOptionSlot(logits: Float32Array): number {
  let best = -1
  let bestV = -Infinity
  for (let i = 0; i < OPTION_DIM; i++) {
    if (OPTION_SLOT_MASK[i] !== 1) continue
    if (logits[i] > bestV) {
      bestV = logits[i]
      best = i
    }
  }
  return best
}

/**
 * HierOptionExecutor — InputLike。选择 = option 联合槽，执行 = E2′ `nn-option`。
 */
export class HierOptionExecutor implements InputLike {
  private world: World
  private model: IntentModelLike | null
  private encoder = new ObsEncoder()
  private god: GodAIInput
  private replanEvery: number
  private rlPick: HierOptionExecutorOptions['rlPick']
  private targetMode: OptionTargetMode
  private targetModeRule: OptionTargetModeRule
  private optionDelegate: boolean
  private forceSlot: HierOptionExecutorOptions['forceSlot']
  private forceIntent: HierOptionExecutorOptions['forceIntent']
  /** 提前回防阈值（0 = 关）；`etaForced` = 上一 replan 是否被它覆盖过。 */
  private defenseEta: number
  private etaForced = false
  /** HUNT_DEFEND 配置（null = 关）。 */
  private huntDefend: { radius: number; lead: number } | null
  /** 槽 1 旧语义（缺省 true ⇒ 槽 1 当 HUNT 纯委托；`breakSlot:true` 关闭）。 */
  private legacySlot1: boolean
  private turnDiscipline: boolean
  private turnHysteresis: number
  /** 去抖状态：上一次真正输出的朝向 / 待确认方向 / 已连续出现拍数。 */
  private lastEmittedDir: Direction | null = null
  private pendDir: Direction | null = null
  private pendCount = 0
  /** 上一窗口是否处于「强制意图」态（用于恢复时重建 optionCmd）。 */
  private forceIntentActive = false

  private thought = false
  private moveDir: Direction | null = null
  private firing = false

  /** 网络注入态（上一槽 / 槽龄，单源维护）。 */
  private prevSlot = -1
  private duration = 0
  /** 当前承诺槽（-1 = 未承诺）。 */
  private currentSlot = -1
  /** 当前承诺槽生效的 frame（P′-4c：option age 的唯一来源）。 */
  private slotStartTick = 0

  /** telemetry：每 replan 的槽 (0..5)。 */
  readonly slotTrace: number[] = []
  /** 逐 replan 决策轨迹（仅 `recordDecisionTrace`；默认 null = 零分配）。 */
  private decisionTraceArr: OptionDecisionRecord[] | null = null
  /** 每局诊断（option 线；`optionTelemetry()` 返回快照）。 */
  private telemetryState = newOptionTelemetry()

  constructor(world: World, opts: HierOptionExecutorOptions) {
    this.world = world
    this.model = opts.rlPick ? null : buildIntentModelFromText(opts.weightsText ?? '')
    if (this.model && this.model.intentDim !== OPTION_DIM) {
      throw new Error(
        `HierOptionExecutor: 权重的 intentDim=${this.model.intentDim}，` +
          `option 线必须是 ${OPTION_DIM}（用 option_probe --slots 6 --save 产出的 init/RL 权重）`,
      )
    }
    this.rlPick = opts.rlPick
    this.targetMode = opts.targetMode ?? 'nearest'
    this.targetModeRule = opts.targetModeRule ?? 'always'
    this.optionDelegate = opts.optionDelegate === true
    this.forceSlot = opts.forceSlot
    this.forceIntent = opts.forceIntent
    this.defenseEta = Math.max(0, opts.defenseEta ?? 0)
    this.huntDefend = opts.huntDefend ?? null
    // 2026-12-04 默认翻转：槽 1 = HUNT 纯委托（训练语义）。真 BREAK 显式 breakSlot。
    this.legacySlot1 = opts.breakSlot === true ? false : opts.legacySlot1 !== false
    this.turnDiscipline = opts.turnDiscipline === true
    this.turnHysteresis = Math.max(0, opts.turnHysteresis ?? 0)
    // 2026-12-04：option 线默认开 HUNT 不可达降级；God 默认链参数表仍是 0（golden 不变）。
    const godParams = { ...DEFAULT_GOD_AI_PARAMS, ...opts.godParams }
    // 注意：opts.godParams 通常是 `{...DEFAULT, ...}` 展开，huntDegradeMode 恒有值（0），
    // 不能用「是否 undefined」判「调用方是否显式关」——否则默认永远开不起来
    // （2026-12-04 踩过：诊断脚本传 godParams 后降级静默失效，200 局读数逐位不变）。
    godParams.huntDegradeMode = opts.huntDegradeMode ?? 1
    this.god = new GodAIInput(world, godParams, opts.rng)
    this.replanEvery = Math.max(1, opts.replanEvery ?? DEFAULT_REPLAN)
    if (opts.recordDecisionTrace) this.decisionTraceArr = []
  }

  getMoveDirection(): Direction | null {
    if (!this.thought) this.decide()
    return this.moveDir
  }

  isFiring(): boolean {
    if (!this.thought) this.decide()
    return this.firing
  }

  /**
   * 只读输入快照（**不触发 decide**）——replay 录制专用。
   *
   * 为什么不能用 `getMoveDirection()`：它在 `thought=false` 的帧上会补一次 `decide()`，
   * 而 `Simulation` 有些帧根本不读输入 ⇒ 录制会给这些帧凭空造一次决策（多消费一次采样
   * RNG、多产一个意图样本）。实测同一局：full 98 样本 / 4 杀，误用方法后 100 样本 / 13 杀。
   */
  peekInput(): { dir: Direction | null; firing: boolean } {
    return { dir: this.moveDir, firing: this.firing }
  }

  wasItemPressed(): false {
    return false // AI 不使用主动道具
  }

  endFrame(): void {
    this.thought = false
    this.god.endFrame()
  }

  reset(): void {
    this.thought = false
    this.prevSlot = -1
    this.duration = 0
    this.currentSlot = -1
    this.slotStartTick = 0
    this.slotTrace.length = 0
    if (this.decisionTraceArr) this.decisionTraceArr.length = 0
    this.telemetryState = newOptionTelemetry()
    this.lastEmittedDir = null
    this.pendDir = null
    this.pendCount = 0
    this.god.reset()
    this.god._optionCmd = null
    this.god._candidateOverride = null
  }

  /** 每 replan 窗口：网络/采样器选槽 → 更新 E2′ 注入命令。 */
  private decide(): void {
    this.thought = true
    const f = this.world.frame

    // God-AI 每 tick 先跑（reflex 保底 + 上一窗口命令的执行）；replan 帧再改命令。
    this.god.getMoveDirection()
    this.god.isFiring()

    if (f % this.replanEvery !== 0) {
      this.emitOutput()
      return
    }

    // 诊断：本窗口是否受威胁，以及上一窗口指定的 targetId 是否已消失。
    // `isBaseUnderThreat()` 在 getMoveDirection 之后走 tick 缓存，纯读、零 RNG。
    const threatened = this.god.isBaseUnderThreat()
    // HUNT_DEFEND（2026-12-04）：只在「还来得及」的窗口把活动半径夹到基地圈内；
    // 槽与候选链都不变（HUNT 仍纯委托）。缺省 null ⇒ 这段不存在。
    if (this.huntDefend) {
      const lead = etaLead(this.world, buildEtaField(this.world))
      const hit = lead > 0 && lead <= this.huntDefend.lead
      this.god._zoneClamp = hit
        ? { col: BASE_POS.col, row: BASE_POS.row, radius: this.huntDefend.radius }
        : null
    }
    const tel = this.telemetryState
    tel.replans++
    if (threatened) tel.threatened++
    if (this.targetMode === 'defense') {
      const prevId = this.god._optionCmd?.targetId
      if (prevId != null && !isLiveEnemyId(this.world, prevId)) tel.targetLost++
    }

    this.encoder.encode(this.world)
    const inject = new Float32Array(OPTION_INJECT_DIM)
    if (this.prevSlot >= 0) inject[this.prevSlot] = 1
    inject[OPTION_DIM] = Math.min(this.duration, DURATION_MAX_TICKS) / DURATION_MAX_TICKS

    let slot: number
    if (this.rlPick) {
      slot = this.rlPick(
        this.encoder.obs,
        this.encoder.scalars,
        inject,
        f,
        this.encoder.entities,
        this.encoder.entityMask,
      )
    } else {
      this.model!.intentForward(
        this.encoder.obs,
        this.encoder.scalars,
        inject,
        this.encoder.entities,
        this.encoder.entityMask,
      )
      slot = argmaxOptionSlot(this.model!.intentLogits)
    }

    // 槽 1 旧语义（诊断臂）：it408 训练时槽 1 = HUNT_break 等价；这里按槽 0 执行。
    if (this.legacySlot1 && slot === BREAK_SLOT) slot = 0

    // 诊断臂：按局面条件覆盖网络输出（在注入态更新之前，避免污染 prevSlot/duration
    // 的训练语义；这里只影响本窗口的 applySlot，不改网络输入侧）。
    // `raceGap` / `pressure` 只在真的挂了诊断回调时才算 ⇒ 缺省路径零额外扫描、逐字节不变。
    const diag = this.forceSlot !== undefined || this.forceIntent !== undefined
    const raceGap = diag ? this.baseRaceGap() : Number.POSITIVE_INFINITY
    // P′-6.3：本局累计受压占比（含本窗口）—— 与 `tel.threatened/tel.replans` 同源，纯在线量。
    const pressure = diag && tel.replans > 0 ? tel.threatened / tel.replans : 0
    const pressureWindows = diag ? tel.replans : 0
    if (this.forceSlot) {
      const forced = this.forceSlot({
        tick: f,
        threatened,
        ringIntruders: countBaseIntruders(this.world),
        raceGap,
        pressure,
        pressureWindows,
      })
      if (forced !== undefined && forced >= 0) slot = forced
    }

    // 诊断臂：强制意图白名单（清掉 optionCmd ⇒ NNOption 不在 subset 里，走 God 默认链）。
    if (this.forceIntent) {
      const ringIntruders = countBaseIntruders(this.world)
      const fi = this.forceIntent({
        tick: f,
        threatened,
        ringIntruders,
        raceGap,
        pressure,
        pressureWindows,
      })
      if (fi) {
        this.god._optionCmd = null
        this.god._candidateOverride = candidateOverrideForIntent(fi) ?? NN_OPTION_SET
        this.forceIntentActive = true
        tel.forceIntentWindows++
        // 槽侧记账照常（诊断：这一刻策略本来想选哪个），但不 applySlot。
        if (slot >= 0) {
          if (this.prevSlot === slot) this.duration++
          else {
            this.prevSlot = slot
            this.duration = 1
          }
          tel.slotWindows[slot]++
          if (this.decisionTraceArr) this.decisionTraceArr.push({ tick: f, slot, threatened })
        }
        this.emitOutput()
        return
      }
      if (this.forceIntentActive) {
        // 退出强制：下一窗口必须重建 optionCmd（否则残留白名单）。
        this.forceIntentActive = false
        this.currentSlot = -1
      }
    }

    // 提前回防（2026-12-04，默认关）：lead = 敌 ETA − 玩家 ETA ≤ 阈值 ⇒
    // HUNT/BREAK 让位给 INTERCEPT_BASE_direct，且目标强制基地锚点（守位，不追敌）。
    // 只在 replan 帧算一次 ETA 场；阈值 0 = 完全不进这段（旧路径逐字节不变）。
    let etaForceApply = false
    if (this.defenseEta > 0) {
      if (slot === 0 || slot === BREAK_SLOT) {
        const lead = etaLead(this.world, buildEtaField(this.world))
        // 只在「还来得及」的窗口触发（0 < lead ≤ 阈值）。lead ≤ 0 = 敌人先到，
        // 此时回防已无意义（2026-12-04 A/B：把 late 也纳入会覆盖 ~97% 的帧，
        // 胜率 58.86% → 6.71%，见 tmp/hard0/ab-compare.py）。
        if (lead > 0 && lead <= this.defenseEta) {
          slot = 2
          if (!this.etaForced) etaForceApply = true
          this.etaForced = true
        } else if (this.etaForced) {
          this.etaForced = false
          etaForceApply = true
        }
      } else if (this.etaForced) {
        this.etaForced = false
        etaForceApply = true
      }
    }

    if (slot >= 0) {
      if (this.prevSlot === slot) this.duration++
      else {
        this.prevSlot = slot
        this.duration = 1
      }
      tel.slotWindows[slot]++
      if (this.decisionTraceArr) this.decisionTraceArr.push({ tick: f, slot, threatened })
      // RL/argmax 输出即承诺（不做 margin 门控；切换成本由奖励治理）。
      // ETA 强制跨阈值时即使槽号没变也要重建命令（anchor 语义变了）。
      if (slot !== this.currentSlot || etaForceApply) {
        this.currentSlot = slot
        this.slotStartTick = f
        this.slotTrace.push(slot)
        // ETA 覆盖时**伪造 threatened**：IB 走「打离基地最近的活敌」而不是守锚点。
        // 守锚点 = 站桩（2026-12-04 A/B：forceAnchor=true 时 kills 16.3 → 7.3，
        // 胜率 6.71%）——回防要「回来继续打」，不是「到点站着」。
        this.applySlot(slot, threatened || this.etaForced, false)
      }
      // 命令冻结时 targetId 也冻结；每次 replan 计一个「带显式敌目标」窗口。
      if (this.god._optionCmd?.targetId != null) tel.enemyTargetWindows++
    }

    this.emitOutput()
  }

  /** 输出落地：`_moveDir` 过转向纪律后写进本拍的 `moveDir`（`peekInput` 同源）。 */
  private emitOutput(): void {
    this.moveDir = this.applyTurnDiscipline(this.applyTurnHysteresis(this.god._moveDir))
    this.firing = this.god._fire
  }

  /**
   * 转向去抖：`dir` 与上一次输出不同时，先记作「待确认」，连续 N 拍都是它才放行；
   * 期间输出上一次的朝向。`null`（hold）不参与去抖 —— 停/走切换本身不消耗转向冷却。
   */
  private applyTurnHysteresis(dir: Direction | null): Direction | null {
    const n = this.turnHysteresis
    if (n <= 0 || dir === null) {
      this.lastEmittedDir = dir
      this.pendDir = null
      this.pendCount = 0
      return dir
    }
    const base = this.lastEmittedDir
    if (base === null || dir === base) {
      this.pendDir = null
      this.pendCount = 0
      this.lastEmittedDir = dir
      return dir
    }
    if (dir === this.pendDir) this.pendCount++
    else {
      this.pendDir = dir
      this.pendCount = 1
    }
    if (this.pendCount >= n) {
      this.pendDir = null
      this.pendCount = 0
      this.lastEmittedDir = dir
      return dir
    }
    return base
  }

  /**
   * 转向纪律：请求的朝向若在与已提交朝向不同的方向上、且转向冷却未过，sim 会把朝向
   * 回退并 `moving=false`（= 站住一拍）。这里提前一步改走已提交朝向，把「站住」换成
   * 「沿旧轴前进一格」；旧轴不可走则不改（反正都会被回退，行为与不开时一致）。
   *
   * 帧序：`SimulationCombat.applyTurnCooldown` 用 `world.frame * TICK_MS` 作为 now；
   * 本方法在 `decide()`（同一拍、frame 已推进）里跑 ⇒ 用同一表达式；用 `+1` 的保守
   * 写法会让每次转向多等一拍，故不采用。
   */
  private applyTurnDiscipline(dir: Direction | null): Direction | null {
    if (!this.turnDiscipline || dir === null) return dir
    const p = this.world.player
    if (!p || !p.alive) return dir
    const prev = p.prevMoveDir ?? p.dir
    if (dir === prev) return dir
    const cd = this.world.rules?.turnCooldownMs ?? 0
    if (cd <= 0) return dir
    const now = this.world.frame * TICK_MS
    if (now - (p.lastTurnMs ?? 0) >= cd) return dir
    // 冷却未过：能沿旧轴走就走，不能走保持原请求。
    return this.god.canMoveDir(p, prev) ? prev : dir
  }

  /**
   * 预测式回防信号（P′-6.2，2026-12-03）：`min(dE − dP)`，只统计 `dE ≤ range` 的活敌。
   *
   * 与 God 的 race-to-base 判据**同构**，只是 margin 由调用方给：
   * `ThreatAssessor.isBaseUnderThreatImpl` 判的是
   * `dE ≤ params.baseRaceRangeCells && dP + margin ≥ dE`，等价于 `dE − dP ≤ margin`
   * （hard 默认 `range=18 / margin=2`，`params.tables.ts:64`）。
   * 本函数只把左边的量交出来，**判定交给上层**（`lead` 越大 ⇒ 触发越早）
   * ⇒ 这是同一个量的一维平移，不是新规则；也不读写任何 God 参数。
   *
   * 为什么需要它：§202 的守家臂窗口用的是 `threatened`（= "已经拦不住了"），
   * 而 only_god 120 局里 42 局打到 15+ 杀才输（plan §2.7）⇒ 要测的是**更早**那一段。
   */
  private baseRaceGap(): number {
    const god = this.god
    if (!god.hasBase) return Number.POSITIVE_INFINITY
    const p = god.controlledTank(this.world)
    if (!p || !p.alive) return Number.POSITIVE_INFINITY
    const pc = god.playerCell()
    if (!pc) return Number.POSITIVE_INFINITY
    const bc = BASE_POS.col
    const br = BASE_POS.row
    const dP = manhattan(pc.col, pc.row, bc, br)
    const range = god.params.baseRaceRangeCells
    const tanks = this.world.allTanks
    let best = Number.POSITIVE_INFINITY
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      const tc = god.tankCell(t)
      const dE = manhattan(tc.col, tc.row, bc, br)
      if (dE > range) continue
      const gap = dE - dP
      if (gap < best) best = gap
    }
    return best
  }

  /**
   * 本窗口实际使用的 `targetMode`（P′-6.0）：`always` 直接回落构造期常量，
   * 其余按局面二选一。纯 World 读、零 RNG ⇒ 不破坏确定性。
   */
  private resolveTargetMode(threatened: boolean): OptionTargetMode {
    switch (this.targetModeRule) {
      case 'defense-iff-threatened':
        return threatened ? 'defense' : 'nearest'
      case 'nearest-iff-threatened':
        return threatened ? 'nearest' : 'defense'
      case 'defense-iff-ring':
        return countBaseIntruders(this.world) > 0 ? 'defense' : 'nearest'
      default:
        return this.targetMode
    }
  }

  /** 槽 → 注入命令 + E2′ 候选 override（命令从下一拍生效，与 E1/E2′ 探针同语义）。 */
  private applySlot(slot: number, threatened: boolean, forceAnchor = false): void {
    const cmd = buildOptionCommand(
      slot,
      this.world,
      threatened,
      this.resolveTargetMode(threatened),
      forceAnchor,
    )
    // 诊断臂：强制纯委托（与 E1 白名单子链同语义）。
    // P-E：BREAK 槽例外——它有显式敌目标，强制 none 会再次退化成 direct。
    if (this.optionDelegate && slot !== BREAK_SLOT) cmd.targetKind = 'none'
    this.god._optionCmd = cmd
    this.god._candidateOverride = NN_OPTION_SET
  }

  /** 诊断快照（副本：调用方修改不污染计数器）。 */
  optionTelemetry(): OptionTelemetry {
    const t = this.telemetryState
    return {
      replans: t.replans,
      threatened: t.threatened,
      slotWindows: [...t.slotWindows],
      enemyTargetWindows: t.enemyTargetWindows,
      targetLost: t.targetLost,
      forceIntentWindows: t.forceIntentWindows,
    }
  }

  /** 逐 replan 决策轨迹（未开启 `recordDecisionTrace` 时为空数组）。 */
  decisionTrace(): readonly OptionDecisionRecord[] {
    return this.decisionTraceArr ?? []
  }

  /**
   * 决策现场快照（诊断，2026-12-03）：`_moveDir` 为 null 时「是谁把它按住的」。
   *
   * §212 的采样显示：连续 62 拍零位移、前方 `free`、三面可走 ⇒ 不是撞墙。
   * `moving` 在 option 线（无 `usesHoldFire3`）等价于 `getMoveDirection() !== null`，
   * 所以「零位移」= **一个窗口都没请求方向**。能造成这一点的只有三处：
   * ① 候选链全 decline（`think.ts` 末尾有 HUNT 兜底，理论上不可能）；
   * ② 双人让行（`p1p2Yield`：伙伴挡前且无垂直出路 ⇒ P1 `_moveDir = null`）；
   * ③ 上层（狂暴宣泄等）根本没读输入。本快照把三者分开。
   */
  debugSnapshot(): {
    branch: string
    godMove: string | null
    partner: boolean
    overrideSize: number
    /** `params.huntMoveTag > 0` 时 = pickHuntMoveDir 的分支+结果；否则 ''。 */
    huntTag: string
  } {
    return {
      branch: String(this.god._lastBranch),
      godMove: this.god._moveDir,
      partner: this.god.hasLivingPartner(),
      overrideSize: this.god._candidateOverride?.size ?? -1,
      huntTag: this.god._moveDirTag,
    }
  }

  /**
   * 当前注入的命令快照（诊断，2026-12-03：卡住归因）。
   *
   * 为什么需要：`§211` 量到策略在 115/700 局里连续 ≥10 拍零位移（教师只有 16 局），
   * 而「零位移」的物理原因有四种（无候选 / 方向撞墙 / 转向被冷却按回 / 被围死），
   * 决策原因也有四种（槽选错 / targetKind 指向墙体后的目标 / targetId 已死 / 命令冻结）。
   * 没有这份快照就只能看到「没动」，看不到「它以为自己在去哪」。
   *
   * 只读：返回副本，调用方改写不影响执行器状态。
   */
  optionCmdSnapshot(): {
    option: string
    targetKind: string
    targetId: number | null
    targetCol: number | null
    targetRow: number | null
    pathMode: string
    param: number
  } | null {
    const c = this.god._optionCmd
    if (!c) return null
    return {
      option: String(c.option),
      targetKind: String(c.targetKind),
      targetId: c.targetId ?? null,
      targetCol: c.target?.col ?? null,
      targetRow: c.target?.row ?? null,
      pathMode: String(c.pathMode),
      param: c.param,
    }
  }

  /** 诊断：当前承诺槽 id（未承诺 = '?'）。 */
  currentSlotId(): string {
    return optionSlotId(this.currentSlot)
  }

  /**
   * P′-4c：当前承诺槽下标（-1 = 未承诺）。
   * 只读 getter —— 低层 option-conditioned 头的 context 第一段（option one-hot）。
   */
  optionSlotIndex(): number {
    return this.currentSlot
  }

  /**
   * P′-4c：当前承诺已持续的 tick 数（未承诺 = 0；从槽生效那一 frame 起算）。
   * 与注入面的 `duration`（replan 窗口数）刻意分开：低层 context 的 age 是
   * tick 口径（`OPTION_LOW_AGE_NORM=120`），窗口数会让 120 归一化恒接近 0。
   */
  optionAgeTicks(): number {
    return this.currentSlot < 0 ? 0 : this.world.frame - this.slotStartTick
  }
}

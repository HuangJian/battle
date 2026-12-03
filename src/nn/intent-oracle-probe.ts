/**
 * intent-oracle-probe.ts — M7① 天花板探针：oracle 意图选择器（plan/Intent-Policy-NN-Plan.md §7-M7①）。
 *
 * 语义：规则选择器 ≠ 最优选择器，是天花板的下界测量仪器。本探针测量"若意图选择完美
 * （= God-AI 全链自己的意图，tagger 口径），词表×执行器能复现多少 God-AI 胜率"——
 * 前置标定（I12）：须复现 God-AI WIN ≥74%（噪声带），不过则先修探针再解释低分。
 *
 * 机制（双 God 实例，避免 override↔branch 自锁回环）：
 *   - oracleGod：全链（无 override），每 tick 跑，经 tagger currentIntent() 提供
 *     "该状态下 God-AI 本会做的意图"——纯观测源，不驱动世界。
 *   - executorGod：受限链（_candidateOverride = 当前承诺意图的白名单），驱动世界。
 *   - 每 replan 窗口：读 oracle 意图 → 提交 executorGod 白名单 override。
 *   - 承诺期：窗口内保持该意图白名单（与 M6 执行器相同语义）。
 *
 * 确定性：双 God 各带独立 RNG（§47，与 world.rng 解耦）；纯 World 读 + 网络无关
 * （无 NN）→ 同 seed 逐字节一致。零 world.rng 消费。
 */
import { type Direction } from '../constants'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import { RNG } from '../utils/RNG'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS, type GodAIParams } from '../ai/GodAIInput'
import { currentIntent } from '../ai/intent/tagger'
import { INTENT_IDS, candidateOverrideForIntent, type IntentId } from '../ai/intent/vocab'
import { INTENT_REPLAN_TICKS } from '../ai/intent/tagger'

export interface IntentOracleProbeOptions {
  godParams?: GodAIParams
  /** 基础 seed（§47 派生两个独立 RNG：oracle/exec 互不污染）。缺省用当前帧时间派生。 */
  seed?: number
  replanEvery?: number
  /**
   * 诊断臂（2026-12-03）：true ⇒ **仍算 oracle 意图但不提交白名单**（exec 跑全链）。
   *
   * 用途：把 E1 的 16pp（oracle 64.3 vs God 80.4）拆成「白名单损失」与「其余」。
   * 这条臂在同一条代码路径上只差 `applyIntent` 是否设 `_candidateOverride`：
   *   · 若 ≈ God ⇒ 16pp 全在候选集粒度（方向 = 扩 option 集 / 改映射）；
   *   · 若 ≈ oracle ⇒ 白名单无罪，差异来自别处（意图源 vs 自身仲裁的语义）。
   * 语义零风险：exec 无 override 时 God 逐字节走默认链（`think.ts` 的 subset===null 分支）。
   */
  noFilter?: boolean
  /**
   * 诊断臂（2026-12-03）：固定意图（不做 oracle 选择、不跑 oracle 实例）。
   *
   * 用途：策略侧 99.4% 恒选 HUNT（`tmp/agreement/agg.json`），而 E1 的 HUNT 走的是
   * **7 候选白名单链**、策略的 HUNT 走 **单候选 `nnOption` 扩展池** ⇒ 把 E1 的 19.7pp
   * 归因到「选择」还是「HUNT 的实现」必须固定意图做 A/B。
   */
  fixedIntent?: IntentId
}

/**
 * IntentOracleProbe — InputLike。意图选择 = oracle（God-AI 全链 tagger 意图），
 * 执行 = God-AI 候选白名单子链（共享委托）。纯探针，不落产品线。
 */
export class IntentOracleProbe implements InputLike {
  private world: World
  private oracle: GodAIInput
  private exec: GodAIInput
  private replanEvery: number

  private thought = false
  private moveDir: Direction | null = null
  private firing = false
  private currentIntentId = -1
  /** 诊断臂：不提交白名单（exec 跑全链）。 */
  private noFilter: boolean
  /** 诊断臂：固定意图（跳过 oracle 选择与 oracle 实例）。 */
  private fixedIntent: IntentId | undefined
  /** 每 tick 观察：oracle 与 exec 的 `_lastBranch` 不一致次数（含两实例 RNG 抖动）。 */
  private branchMismatch = 0
  private branchTicks = 0

  /** telemetry：每 replan 记录的 oracle 意图 id。 */
  readonly intentTrace: number[] = []

  constructor(world: World, opts: IntentOracleProbeOptions) {
    this.world = world
    const params = opts.godParams ?? { ...DEFAULT_GOD_AI_PARAMS }
    const base = opts.seed ?? (Date.now() & 0x7fffffff) >>> 0
    // §47：两实例各带独立 RNG（决策 RNG 与 world.rng 解耦，且 oracle/exec 互不污染）。
    this.oracle = new GodAIInput(world, { ...params }, new RNG(base))
    this.exec = new GodAIInput(world, { ...params }, new RNG((base ^ 0x9e3779b9) >>> 0))
    this.replanEvery = opts.replanEvery ?? INTENT_REPLAN_TICKS
    this.noFilter = opts.noFilter === true
    this.fixedIntent = opts.fixedIntent
  }

  /**
   * 诊断读数（2026-12-03）：oracle 与 exec 的分支不一致率。
   *
   * 两个 God 实例 RNG 独立 ⇒ 即使无 override 也会有抖动，所以这个数只当**上界**读；
   * 真正的因果检验是 `noFilter` 臂 vs 本臂的胜率差。
   */
  gapTelemetry(): { ticks: number; branchMismatch: number; noFilter: boolean } {
    return { ticks: this.branchTicks, branchMismatch: this.branchMismatch, noFilter: this.noFilter }
  }

  getMoveDirection(): Direction | null {
    if (!this.thought) this.decide()
    return this.moveDir
  }

  isFiring(): boolean {
    if (!this.thought) this.decide()
    return this.firing
  }

  wasItemPressed(): false {
    return false // AI 不使用主动道具
  }

  endFrame(): void {
    this.thought = false
    this.oracle.endFrame()
    this.exec.endFrame()
  }

  reset(): void {
    this.thought = false
    this.currentIntentId = -1
    this.intentTrace.length = 0
    this.branchMismatch = 0
    this.branchTicks = 0
    this.oracle.reset()
    this.exec.reset()
    this.exec._candidateOverride = null
  }

  /** 每 tick：oracle 全链（提供意图源）+ executor 受限链（驱动世界）；replan 窗口提交白名单。 */
  private decide(): void {
    this.thought = true
    const f = this.world.frame

    // oracle 全链先跑（提供该状态下的 God-AI 意图；不驱动世界）。
    // 固定意图诊断臂跳过它：exec 的状态与 oracle 无耦合（oracle 只读），省一半算力。
    if (!this.fixedIntent) {
      this.oracle.getMoveDirection()
      this.oracle.isFiring()
    }

    // executor 受限链跑（当前 override 白名单；默认 = 上一窗口提交）。
    this.exec.getMoveDirection()
    this.exec.isFiring()

    // 诊断：两实例本 tick 的分支标签是否一致（exec 有 override 时才有意义）。
    if (!this.noFilter) {
      this.branchTicks++
      if (this.oracle._lastBranch !== this.exec._lastBranch) this.branchMismatch++
    }

    if (f % this.replanEvery === 0) {
      const intent = this.fixedIntent ?? currentIntent(this.oracle)
      if (intent) {
        this.currentIntentId = INTENT_IDS.indexOf(intent)
        this.applyIntent(intent)
        this.intentTrace.push(this.currentIntentId)
      }
    }

    this.moveDir = this.exec._moveDir
    this.firing = this.exec._fire
  }

  /** 意图 → God-AI 候选白名单（三层契约，与 M6 执行器同仲裁）→ override。
   *  白名单细分支标签经 LABEL_TO_CANDIDATE 翻译为候选 ActionId（M7① 修复）；
   *  展开逻辑的单一实现 = `vocab.candidateOverrideForIntent`（P′-2a-B 搜索同源）。
   *  `noFilter` 诊断臂：照常记录意图，但**不**提交 override（exec 走全链 = God 副本）。 */
  private applyIntent(intent: IntentId): void {
    if (this.noFilter) {
      this.exec._candidateOverride = null
      return
    }
    this.exec._candidateOverride = candidateOverrideForIntent(intent)
  }
}

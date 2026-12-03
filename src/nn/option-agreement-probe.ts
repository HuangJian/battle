/**
 * option-agreement-probe.ts — 选择层一致率诊断探针（2026-12-03）。
 *
 * 问题：学到策略 54.29% vs E1 天花板 74.00%（`reports/e1-oracle-regauge-20261203.md`），
 * 中间 19.7pp 是「选择层」的全部 headroom。但 E1 的 74% 用的是 **God 全链 tagger 的意图**
 * —— 那个来源读得到 God 完整的候选仲裁上下文，NN 只有 17ch obs。所以在花算力训练之前，
 * 必须先回答：**那 19.7pp 里，有多少是「NN 选错」，多少是「NN 看不到」？**
 *
 * 本探针 = 同一条世界轨迹上跑两件事：
 *   · 驱动侧：`HierOptionExecutor`（冻结的 def 策略，E2′ 委派）—— 真实行为；
 *   · 观测侧：`GodAIInput` 全链（只读，不驱动世界）—— 提供 tagger 意图。
 * 每个 replan 窗口比对「策略选的槽」与「tagger 意图折出的槽」，产出逐窗口记录。
 *
 * 判据（写死在 tools/sim/option-agreement.ts，不在这里发明指标）：
 *   · 一致率高（≥0.85）⇒ 选择不是瓶颈（少数关键帧问题）⇒ 转执行时序/关键帧；
 *   · 一致率低（<0.70）⇒ 选择能力问题 ⇒ DAgger / 表征扩容二选一。
 *
 * 确定性：两实例 RNG 独立（§47）；探针只读 World，不消费 world.rng。
 */
import type { Direction } from '../constants'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import { RNG } from '../utils/RNG'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS, type GodAIParams } from '../ai/GodAIInput'
import { currentIntent, INTENT_REPLAN_TICKS } from '../ai/intent/tagger'
import { intentToOptionSlot } from '../ai/intent/options'
import { countBaseIntruders } from './danger-metrics'
import type { OptionTargetMode } from '../ai/intent/options'
import { HierOptionExecutor } from './hier-option-executor'

/** 逐 replan 的一致率记录。 */
export interface AgreementRecord {
  tick: number
  /** 策略选中的槽（0..5）。 */
  slot: number
  /** tagger 意图折出的槽（0..5）。 */
  tagSlot: number
  /** 本窗口基地受压（`isBaseUnderThreat`）。 */
  threatened: boolean
  /** 分层：opening(前 300 拍) / base_pressure / ring（环内有活敌）/ combat。 */
  layer: 'opening' | 'base_pressure' | 'ring' | 'combat'
}

export interface OptionAgreementProbeOptions {
  /** option 线权重文件文本（`arch.intentDim` 必须 = 6）。 */
  weightsText: string
  godParams?: GodAIParams
  /** 基础 seed：两实例各派生独立 RNG（§47）。 */
  seed?: number
  replanEvery?: number
  targetMode?: OptionTargetMode
  /** opening 层分界（拍）；缺省 300（与 plan §P′-2b「opening 前 300 拍」同口径）。 */
  openingTicks?: number
}

export class OptionAgreementProbe implements InputLike {
  private world: World
  private exec: HierOptionExecutor
  private oracle: GodAIInput
  private replanEvery: number
  private openingTicks: number

  private thought = false

  /** 逐 replan 记录（只增；reset 清空）。 */
  readonly records: AgreementRecord[] = []

  constructor(world: World, opts: OptionAgreementProbeOptions) {
    this.world = world
    const params = opts.godParams ?? { ...DEFAULT_GOD_AI_PARAMS }
    const base = opts.seed ?? (Date.now() & 0x7fffffff) >>> 0
    this.exec = new HierOptionExecutor(world, {
      weightsText: opts.weightsText,
      godParams: { ...params },
      rng: new RNG(base),
      replanEvery: opts.replanEvery,
      targetMode: opts.targetMode,
      recordDecisionTrace: true,
    })
    this.oracle = new GodAIInput(world, { ...params }, new RNG((base ^ 0x9e3779b9) >>> 0))
    this.replanEvery = Math.max(1, opts.replanEvery ?? INTENT_REPLAN_TICKS)
    this.openingTicks = opts.openingTicks ?? 300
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
    this.exec.endFrame()
    this.oracle.endFrame()
  }

  reset(): void {
    this.thought = false
    this.moveDir = null
    this.firing = false
    this.records.length = 0
    this.exec.reset()
    this.oracle.reset()
  }

  private moveDir: Direction | null = null
  private firing = false

  private decide(): void {
    this.thought = true
    const f = this.world.frame

    // 驱动侧先跑（会按 replan 帧 push decisionTrace）；oracle 只读，不驱动世界。
    this.moveDir = this.exec.getMoveDirection()
    this.firing = this.exec.isFiring()
    this.oracle.getMoveDirection()
    this.oracle.isFiring()

    if (f % this.replanEvery !== 0) return

    const intent = currentIntent(this.oracle)
    const last = this.exec.decisionTrace().at(-1)
    // 只在 exec 真的在本帧做过决定时配对（首帧 / 帧号偏移时宁可跳过，也不猜）。
    if (!intent || !last || last.tick !== f) return

    const threatened = last.threatened
    this.records.push({
      tick: f,
      slot: last.slot,
      tagSlot: intentToOptionSlot(intent),
      threatened,
      layer: this.layerOf(f, threatened),
    })
  }

  private layerOf(tick: number, threatened: boolean): AgreementRecord['layer'] {
    if (tick < this.openingTicks) return 'opening'
    if (threatened) return 'base_pressure'
    if (countBaseIntruders(this.world) > 0) return 'ring'
    return 'combat'
  }
}

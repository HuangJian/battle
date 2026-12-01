/**
 * option-low-executor.ts — P′-4c 评估/部署执行器：option 执行器 + option-conditioned 低层头。
 *
 * 组成（与 `hier-option-residual-executor.ts` 同骨架）：
 *   · 上层 `HierOptionExecutor`（冻结的 6 槽 option 策略）给出执行器动作 `a_exec`
 *     与当前槽/槽龄；
 *   · 每 tick 编码 obs/scalars/extra + 16 维 context，跑 `OptionLowNet` 得 24 logits；
 *   · 行为分布 `μ = (1−α)·one-hot(a_exec) + α·π_head`，`π_head = softmax(logits+log prior)`；
 *   · 按 μ 采样 `a_low`，经 v6 hold/fire 契约施加到 Simulation。
 *
 * **α=0 短路**：不跑低层网络、不消费混合 RNG，直接执行 `a_exec`，且 `usesHoldFire3()`
 * 返回 false（legacy 契约）——hold=1 映射成 `dir=null`。这是 G1 的「零训练等价」入口：
 * 执行器 legacy 路径在「转身被冷却拒绝」时仍会开火，v6 路径会跳过该拍，两者只在
 * legacy 下逐 tick 同路。
 *
 * 纯前向 + 纯 World 读；混合 RNG 与 God-AI RNG 分离（同 seed 双跑逐字节一致）。
 */
import type { Direction } from '../constants'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import { RNG } from '../utils/RNG'
import { DEFAULT_GOD_AI_PARAMS, type GodAIParams } from '../ai/GodAIInput'
import type { OptionTargetMode } from '../ai/intent/options'
import { HierOptionExecutor, type OptionTelemetry } from './hier-option-executor'
import { ObsEncoder } from './obs-encoder'
import { buildOptionLowModelFromText, type OptionLowModelLike } from './infer'
import { decodeMove4 } from './action-space-v6'
import {
  OPTION_LOW_CONTEXT_DIM,
  decodeLowAction,
  encodeOptionLowContext,
  execPrior,
  executorActionIndex,
  headProbs,
  mixtureProbs,
  sampleFromProbs,
} from './option-low'

export interface OptionLowExecutorOptions {
  /** 上层 option 权重（`intentDim` 必须 = 6）。 */
  optionWeightsText: string
  /** 低层权重（`arch.kind='option-low'`）。 */
  lowWeightsText: string
  /** 混合系数 α（0..1）；缺省 0.5。 */
  alpha?: number
  godParams?: GodAIParams
  /** 上层 God-AI RNG（与 world.rng 解耦）。 */
  rng?: RNG
  /** 混合采样 RNG（与 God-AI RNG 分离）。 */
  mixRng?: RNG
  replanEvery?: number
  targetMode?: OptionTargetMode
  /**
   * 诊断用：α=0 时也强制 v6 输入契约（hold=1 ⇒ turn-only、fire3 位生效）。
   * P4-G2 的归因臂：把「v6 契约本身」与「低层 head/采样」分开。
   */
  forceV6?: boolean
  /**
   * 诊断用（配合 forceV6）：hold=1 时返回 `dir=null` 且 `isHolding=false`
   * （与 legacy 同观测量），只保留「非空移动拍」的 v6 开火门。
   */
  holdNull?: boolean
}

/** 每局诊断（零 RNG、零 World 写入）。 */
export interface OptionLowTelemetry {
  ticks: number
  /** a_low == a_exec 的 tick 数。 */
  execSame: number
  /** a_low != a_exec 的 tick 数（α=0 恒 0）。 */
  deviated: number
  /** 当前槽分布（下标 0 = 未承诺，1..6 = 槽+1）。 */
  slotTickCounts: number[]
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

export class OptionLowExecutor implements InputLike {
  private world: World
  private option: HierOptionExecutor
  private model: OptionLowModelLike | null
  private encoder = new ObsEncoder()
  private alpha: number
  private forceV6: boolean
  private holdNull: boolean
  private mixRng: RNG
  private mixSeed: number
  private ctx = new Float32Array(OPTION_LOW_CONTEXT_DIM)

  private thought = false
  private moveDir: Direction | null = null
  private firing = false
  private holding = false
  private fireBefore = false
  private telemetry: OptionLowTelemetry

  constructor(world: World, opts: OptionLowExecutorOptions) {
    this.world = world
    this.alpha = clamp01(opts.alpha ?? 0.5)
    this.forceV6 = opts.forceV6 === true
    this.holdNull = opts.holdNull === true
    this.option = new HierOptionExecutor(world, {
      weightsText: opts.optionWeightsText,
      godParams: opts.godParams ?? { ...DEFAULT_GOD_AI_PARAMS },
      rng: opts.rng,
      replanEvery: opts.replanEvery,
      targetMode: opts.targetMode,
    })
    // α=0 不需要低层模型（G1 路径连构建都省掉）；α>0 必须给权重。
    this.model = this.alpha === 0 ? null : buildOptionLowModelFromText(opts.lowWeightsText ?? '')
    if (this.model && !this.model.hasOptionLow) {
      throw new Error('OptionLowExecutor: 低层权重不是 arch.kind=option-low')
    }
    this.mixRng = opts.mixRng ?? new RNG(0x85ebca6b)
    this.mixSeed = this.mixRng.getState()
    this.telemetry = this.newTelemetry()
  }

  private newTelemetry(): OptionLowTelemetry {
    return { ticks: 0, execSame: 0, deviated: 0, slotTickCounts: [0, 0, 0, 0, 0, 0, 0] }
  }

  getMoveDirection(): Direction | null {
    if (!this.thought) this.decide()
    return this.moveDir
  }

  isFiring(): boolean {
    if (!this.thought) this.decide()
    return this.firing
  }

  isHolding(): boolean {
    if (!this.thought) this.decide()
    return this.holding
  }

  isFireBeforeTurn(): boolean {
    if (!this.thought) this.decide()
    return this.fireBefore
  }

  usesHoldFire3(): boolean {
    // α=0 = 纯执行器同路：legacy 契约（dir=null ⇒ 不前进/不转向、仍可开火）。
    // v6 路径在「转身被冷却拒绝」时会**跳过本拍开火**，与执行器 legacy 语义不同 ⇒
    // G1 的逐 tick 等价必须走 legacy。α>0（或诊断 forceV6）才启用 hold/fire3 位。
    return this.forceV6 || this.alpha !== 0
  }

  wasItemPressed(): false {
    return false
  }

  /** 只读输入快照（不触发 decide；诊断/录制用）。 */
  peekInput(): {
    dir: Direction | null
    firing: boolean
    holding: boolean
    fireBefore: boolean
  } {
    return {
      dir: this.moveDir,
      firing: this.firing,
      holding: this.holding,
      fireBefore: this.fireBefore,
    }
  }

  endFrame(): void {
    this.thought = false
    this.option.endFrame()
  }

  reset(): void {
    this.thought = false
    this.moveDir = null
    this.firing = false
    this.holding = false
    this.fireBefore = false
    this.option.reset()
    this.mixRng.reseed(this.mixSeed)
    this.telemetry = this.newTelemetry()
  }

  optionTelemetry(): OptionTelemetry {
    return this.option.optionTelemetry()
  }

  optionLowTelemetry(): OptionLowTelemetry {
    return { ...this.telemetry, slotTickCounts: [...this.telemetry.slotTickCounts] }
  }

  private decide(): void {
    this.thought = true
    const execDir = this.option.getMoveDirection()
    const execFire = this.option.isFiring()
    const facing: Direction = this.world.player?.dir ?? 'up'
    const aExec = executorActionIndex(execDir, execFire, false, facing)

    const slot = this.option.optionSlotIndex()
    const tel = this.telemetry
    tel.ticks++
    tel.slotTickCounts[slot < 0 ? 0 : slot + 1]++

    if (this.alpha === 0 || this.model === null) {
      tel.execSame++
      this.applyLow(aExec)
      return
    }

    const age = this.option.optionAgeTicks()
    encodeOptionLowContext(this.ctx, slot, age, aExec)
    this.encoder.encode(this.world)
    this.model.optionLowForward(
      this.encoder.obs,
      this.encoder.scalars,
      this.encoder.extra,
      this.ctx,
    )
    const prior = execPrior(aExec)
    const head = headProbs(this.model.optionLowLogits, prior)
    const mu = mixtureProbs(aExec, head, this.alpha)
    const aLow = sampleFromProbs(mu, this.mixRng.next())
    if (aLow === aExec) tel.execSame++
    else tel.deviated++
    this.applyLow(aLow)
  }

  /** 24 联合动作 → 施加到 World 的输入（α=0 走 legacy；α>0/forceV6 走 v6）。 */
  private applyLow(index: number): void {
    const a = decodeLowAction(index)
    if (this.alpha === 0 && !this.forceV6) {
      this.moveDir = a.hold === 1 ? null : decodeMove4(a.move)
      this.holding = false
    } else if (this.holdNull && a.hold === 1) {
      // 诊断：hold 拍与 legacy 同观测量（dir=null / holding=false），
      // 只留非空移动拍的 v6 开火门。
      this.moveDir = null
      this.holding = false
    } else {
      this.moveDir = decodeMove4(a.move)
      this.holding = a.hold === 1
    }
    this.fireBefore = a.fire === 1
    this.firing = a.fire !== 0
  }
}

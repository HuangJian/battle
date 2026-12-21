/**
 * hier-option-residual-executor.ts — P′-4b 三臂门（低层 residual 的评估入口）。
 *
 * 把 P′-4a 的 option 执行器（冻结）与 per-tick 策略并排跑：
 *   · executor 臂：完全用 option 执行器的低层动作（与 `hier-option` 逐字节同路）；
 *   · policy 臂：低层动作全部取 per-tick 策略（`NNInput`，K=10 决策门）；
 *   · residual 臂：每 tick 以 α 概率取 policy、1−α 取 executor，即
 *     `π_exec = (1−α)·q_executor + α·π_residual` 的动作级采样（q_executor = 执行器
 *     当拍动作的 one-hot；π_residual 由 per-tick 策略给出）。
 *
 * 这是 P′-4b 的**三臂门**，不是训练器：不写 World、不产生梯度。策略侧只读世界；
 * 混合 RNG 与执行器 God-AI RNG 分离，同 seed 双跑逐字节一致。
 *
 * 训练化（π_exec 的完整 logp / μ）在门通过后再接；本类只负责把三臂跑出来。
 */
import type { Direction } from '../constants'
import type { InputLike } from '../game/Input'
import type { World } from '../game/World'
import { RNG } from '../utils/RNG'
import { DEFAULT_GOD_AI_PARAMS, type GodAIParams } from '../ai/GodAIInput'
import type { OptionTargetMode } from '../ai/intent/options'
import { HierOptionExecutor, type OptionTelemetry } from './hier-option-executor'
import { NNInput } from './policy-input'

export type ResidualMode = 'executor' | 'policy' | 'residual'

/** 纯函数：由 mode/α/均匀随机数决定本拍取哪一侧（测试直接钉）。 */
export function pickResidualSource(
  mode: ResidualMode,
  alpha: number,
  u: number,
): 'executor' | 'policy' {
  if (mode === 'executor') return 'executor'
  if (mode === 'policy') return 'policy'
  return u < alpha ? 'policy' : 'executor'
}

export interface ResidualTelemetry {
  mode: ResidualMode
  alpha: number
  ticks: number
  policyTicks: number
  executorTicks: number
  /** 两侧动作（move 或 fire）不同、且本拍取了 policy 的次数。 */
  mismatchTicks: number
}

export interface HierOptionResidualOptions {
  /** P′-4a option 权重（冻结；`intentDim` 必须 = 6）。 */
  optionWeightsText: string
  /** per-tick 低层策略权重（v6 三头；`tmp/p4a-pertick-weights/weights.json`）。 */
  lowWeightsText: string
  mode?: ResidualMode
  /** residual 臂的 α（0..1）；缺省 0.5。 */
  alpha?: number
  godParams?: GodAIParams
  /** option 执行器的 God-AI RNG（与 world.rng 解耦）。 */
  rng?: RNG
  /** 混合采样 RNG（与执行器 RNG 分离；缺省固定种子）。 */
  mixRng?: RNG
  replanEvery?: number
  targetMode?: OptionTargetMode
  /** per-tick 策略的决策周期 K（缺省 10，与训练/评估同口径）。 */
  decisionK?: number
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

export class HierOptionResidualExecutor implements InputLike {
  private option: HierOptionExecutor
  private low: NNInput | null
  private mode: ResidualMode
  private alpha: number
  private mixRng: RNG
  private mixSeed: number

  private thought = false
  private moveDir: Direction | null = null
  private firing = false
  private holding = false
  private fireBeforeTurn = false

  private telemetry: ResidualTelemetry

  constructor(world: World, opts: HierOptionResidualOptions) {
    this.option = new HierOptionExecutor(world, {
      weightsText: opts.optionWeightsText,
      godParams: opts.godParams ?? { ...DEFAULT_GOD_AI_PARAMS },
      rng: opts.rng,
      replanEvery: opts.replanEvery,
      targetMode: opts.targetMode,
    })
    this.mode = opts.mode ?? 'residual'
    this.alpha = clamp01(opts.alpha ?? 0.5)
    this.mixRng = opts.mixRng ?? new RNG(0x85ebca6b)
    this.mixSeed = this.mixRng.getState()
    // executor 臂不需要低层策略（也避免白跑一次 conv）；其余两臂必须构造。
    this.low =
      this.mode === 'executor'
        ? null
        : new NNInput(world, {
            weightsText: opts.lowWeightsText,
            decisionK: opts.decisionK ?? 10,
          })
    this.telemetry = {
      mode: this.mode,
      alpha: this.alpha,
      ticks: 0,
      policyTicks: 0,
      executorTicks: 0,
      mismatchTicks: 0,
    }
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
    return this.fireBeforeTurn
  }

  /** executor 臂必须与 `hier-option` 同口径（不暴露 hold 头）。 */
  usesHoldFire3(): boolean {
    return this.low?.usesHoldFire3() === true
  }

  wasItemPressed(): false {
    return false
  }

  endFrame(): void {
    this.thought = false
    this.option.endFrame()
    this.low?.endFrame()
  }

  reset(): void {
    this.thought = false
    this.moveDir = null
    this.firing = false
    this.holding = false
    this.fireBeforeTurn = false
    this.option.reset()
    this.low?.reset()
    this.mixRng.reseed(this.mixSeed)
    this.telemetry = {
      mode: this.mode,
      alpha: this.alpha,
      ticks: 0,
      policyTicks: 0,
      executorTicks: 0,
      mismatchTicks: 0,
    }
  }

  optionTelemetry(): OptionTelemetry {
    const t = this.option.optionTelemetry()
    return {
      replans: t.replans,
      threatened: t.threatened,
      slotWindows: [...t.slotWindows],
      enemyTargetWindows: t.enemyTargetWindows,
      targetLost: t.targetLost,
      forceIntentWindows: t.forceIntentWindows,
    }
  }

  residualTelemetry(): ResidualTelemetry {
    return { ...this.telemetry }
  }

  private decide(): void {
    this.thought = true
    this.telemetry.ticks++

    const execDir = this.option.getMoveDirection()
    const execFire = this.option.isFiring()

    if (this.mode === 'executor' || this.low === null) {
      this.setFromExecutor(execDir, execFire)
      return
    }

    const lowDir = this.low.getMoveDirection()
    const lowFire = this.low.isFiring()

    if (this.mode === 'policy') {
      this.setFromPolicy(lowDir, lowFire)
      return
    }

    const src = pickResidualSource(this.mode, this.alpha, this.mixRng.next())
    if (src === 'policy') {
      this.telemetry.policyTicks++
      if (lowDir !== execDir || lowFire !== execFire) this.telemetry.mismatchTicks++
      this.setFromPolicy(lowDir, lowFire)
    } else {
      this.telemetry.executorTicks++
      this.setFromExecutor(execDir, execFire)
    }
  }

  private setFromExecutor(dir: Direction | null, fire: boolean): void {
    this.moveDir = dir
    this.firing = fire
    // 执行器没有 v6 hold 头：moveDir=null 就是 hold=1。
    this.holding = dir === null
    this.fireBeforeTurn = false
  }

  private setFromPolicy(dir: Direction | null, fire: boolean): void {
    this.moveDir = dir
    this.firing = fire
    this.holding = this.low?.isHolding() === true
    this.fireBeforeTurn = this.low?.isFireBeforeTurn() === true
  }
}

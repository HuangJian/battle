/**
 * option-low.ts — P′-4c option-conditioned 低层 head 的**动作/上下文/混合数学**契约。
 *
 * P′-4b 的 residual 失败在「全局 per-tick 策略 + 动作级混合」：低层策略不知道当前
 * option，q_executor 也没有作为显式分布参与 logp。本模块把重试所需的数学先钉死：
 *
 *   context(16) = option one-hot(6) + option age/120(1) + exec action 因素 one-hot(2+4+3)
 *   action(24)  = hold(2) × move4(4) × fire3(3)，索引 = hold*12 + move*3 + fire
 *   prior       = ε-uniform + (1−ε)·one-hot(a_exec)   （ε=0.01，给非执行器动作可学梯度）
 *   π_head      = softmax(logits_head + log(prior))
 *   μ           = (1−α)·one-hot(a_exec) + α·π_head     （q_executor 是显式 one-hot 分布）
 *
 * 关键性质：α=0 ⇒ μ≡executor；logits_head=0 ⇒ π_head=prior（≈executor）；
 * μ/ logp/ ratio 全部精确，不靠 argmax 向量混合。训练侧 Python 镜像
 * `nn-training/common/option_low.py` 与这里逐字同表。
 */
import { encodeMove4, FIRE3_DIM, HOLD_DIM, MOVE4_DIM } from './action-space-v6'
import type { Direction } from '../constants'

export const OPTION_LOW_ACTION_DIM = HOLD_DIM * MOVE4_DIM * FIRE3_DIM // 24
export const OPTION_LOW_CONTEXT_DIM = 16
export const OPTION_LOW_OPTION_DIM = 6
export const OPTION_LOW_AGE_DIM = 1
export const OPTION_LOW_EXEC_DIM = HOLD_DIM + MOVE4_DIM + FIRE3_DIM // 9
export const OPTION_LOW_AGE_NORM = 120
export const EXEC_PRIOR_EPS = 0.01
/** 布局指纹（与 nn-training/common/option_low.py::OPTION_LOW_FINGERPRINT 同串）。 */
export const OPTION_LOW_FINGERPRINT = '4560eaa2'

/** context 切片（唯一来源；TS/Py 指纹同表）。 */
export const OPTION_LOW_CTX = {
  option: 0,
  age: 6,
  hold: 7,
  move: 9,
  fire: 13,
} as const

export interface LowAction {
  hold: number // 0 advance / 1 turn-only
  move: number // 0..3 up/down/left/right
  fire: number // 0 none / 1 before turn / 2 after turn
}

/** 24 动作联合索引。越界输入不静默夹紧——由调用方先保证合法。 */
export function lowActionIndex(hold: number, move: number, fire: number): number {
  if (hold < 0 || hold >= HOLD_DIM) throw new RangeError(`hold out of range: ${hold}`)
  if (move < 0 || move >= MOVE4_DIM) throw new RangeError(`move out of range: ${move}`)
  if (fire < 0 || fire >= FIRE3_DIM) throw new RangeError(`fire out of range: ${fire}`)
  return hold * (MOVE4_DIM * FIRE3_DIM) + move * FIRE3_DIM + fire
}

export function decodeLowAction(index: number): LowAction {
  if (!Number.isInteger(index) || index < 0 || index >= OPTION_LOW_ACTION_DIM) {
    throw new RangeError(`low action out of range: ${index}`)
  }
  const fire = index % FIRE3_DIM
  const rest = Math.floor(index / FIRE3_DIM)
  const move = rest % MOVE4_DIM
  const hold = Math.floor(rest / MOVE4_DIM)
  return { hold, move, fire }
}

/**
 * 从 InputLike 语义的 executor 动作编码 24 索引（hold=1 时 move 仍保留朝向）。
 *
 * `facing`：executor 输出 `moveDir = null`（原地不动）时它实际保持的朝向。
 * P′-4c 的 G1 等价性要求：hold=1 + move=facing 经 v6 语义回放 = 「不前进、不转向」，
 * 与 executor 的 null-move 逐字节同路；写死 move=0 会在朝下/朝左时凭空转向。
 */
export function executorActionIndex(
  moveDir: Direction | null,
  firing: boolean,
  fireBeforeTurn = false,
  facing: Direction = 'up',
): number {
  const hold = moveDir === null ? 1 : 0
  const move = encodeMove4(moveDir ?? facing)
  const fire = fireBeforeTurn ? 1 : firing ? 2 : 0
  return lowActionIndex(hold, move, fire)
}

/** 写 16 维 context；`out` 必须至少 16 长。 */
export function encodeOptionLowContext(
  out: Float32Array,
  optionSlot: number,
  optionAge: number,
  execAction: number,
): void {
  if (out.length < OPTION_LOW_CONTEXT_DIM) {
    throw new RangeError(`option-low context buffer too small: ${out.length}`)
  }
  out.fill(0, 0, OPTION_LOW_CONTEXT_DIM)
  if (optionSlot >= 0 && optionSlot < OPTION_LOW_OPTION_DIM) {
    out[OPTION_LOW_CTX.option + optionSlot] = 1
  }
  out[OPTION_LOW_CTX.age] = clamp01(optionAge / OPTION_LOW_AGE_NORM)
  const a = decodeLowAction(execAction)
  out[OPTION_LOW_CTX.hold + a.hold] = 1
  out[OPTION_LOW_CTX.move + a.move] = 1
  out[OPTION_LOW_CTX.fire + a.fire] = 1
}

/**
 * 执行器先验：ε-uniform + (1−ε)·one-hot(a_exec)。
 * 它是 π_head 的**固定先验**，不是混合分布 μ 里的 q_executor（后者保持严格 one-hot）。
 */
export function execPrior(execAction: number, eps = EXEC_PRIOR_EPS): Float32Array {
  assertAction(execAction)
  if (!(eps > 0 && eps < 1)) throw new RangeError(`eps must be in (0,1): ${eps}`)
  const p = new Float32Array(OPTION_LOW_ACTION_DIM)
  p.fill(eps / OPTION_LOW_ACTION_DIM)
  p[execAction] += 1 - eps
  return p
}

/** π_head = softmax(logits + log(prior))；数值稳定实现。 */
export function headProbs(logits: Float32Array, prior: Float32Array): Float32Array {
  if (logits.length !== OPTION_LOW_ACTION_DIM || prior.length !== OPTION_LOW_ACTION_DIM) {
    throw new RangeError('headProbs expects 24-dim logits/prior')
  }
  const z = new Float32Array(OPTION_LOW_ACTION_DIM)
  let max = -Infinity
  for (let i = 0; i < OPTION_LOW_ACTION_DIM; i++) {
    const pi = prior[i]
    if (!(pi > 0)) throw new RangeError(`prior[${i}] must be > 0`)
    z[i] = logits[i] + Math.log(pi)
    if (z[i] > max) max = z[i]
  }
  let sum = 0
  for (let i = 0; i < OPTION_LOW_ACTION_DIM; i++) {
    const e = Math.exp(z[i] - max)
    z[i] = e
    sum += e
  }
  const inv = 1 / sum
  for (let i = 0; i < OPTION_LOW_ACTION_DIM; i++) z[i] *= inv
  return z
}

/** μ = (1−α)·one-hot(exec) + α·π_head；返回 24 维概率。 */
export function mixtureProbs(
  execAction: number,
  head: Float32Array,
  alpha: number,
): Float32Array {
  assertAction(execAction)
  if (!(alpha >= 0 && alpha <= 1)) throw new RangeError(`alpha must be in [0,1]: ${alpha}`)
  const a = alpha
  if (head.length !== OPTION_LOW_ACTION_DIM) {
    throw new RangeError('mixtureProbs expects 24-dim head probs')
  }
  const mu = new Float32Array(OPTION_LOW_ACTION_DIM)
  for (let i = 0; i < OPTION_LOW_ACTION_DIM; i++) mu[i] = a * head[i]
  mu[execAction] += 1 - a
  return mu
}

/** log μ(a)；概率为 0 时返回 -Infinity（不静默丢样本的哨兵）。 */
export function mixtureLogp(
  execAction: number,
  head: Float32Array,
  alpha: number,
  action: number,
): number {
  assertAction(action)
  const p = mixtureProbs(execAction, head, alpha)[action]
  return p > 0 ? Math.log(p) : -Infinity
}

/** PPO 比率：μ_new(a) / μ_old(a)。μ_old 由行为侧落盘，必须 >0。 */
export function mixtureRatio(
  execAction: number,
  headNew: Float32Array,
  muOld: number,
  alpha: number,
  action: number,
): number {
  assertAction(action)
  if (!(muOld > 0)) return 0
  return mixtureProbs(execAction, headNew, alpha)[action] / muOld
}

/** 9 槽三头 mask → 24 联合 mask（hold[2] · move[4] · fire[3]）。 */
export function jointMaskFromHeads(
  hold: ArrayLike<number>,
  move: ArrayLike<number>,
  fire: ArrayLike<number>,
): Uint8Array {
  if (hold.length < HOLD_DIM || move.length < MOVE4_DIM || fire.length < FIRE3_DIM) {
    throw new RangeError('jointMaskFromHeads expects hold2/move4/fire3')
  }
  const out = new Uint8Array(OPTION_LOW_ACTION_DIM)
  for (let h = 0; h < HOLD_DIM; h++) {
    for (let m = 0; m < MOVE4_DIM; m++) {
      for (let f = 0; f < FIRE3_DIM; f++) {
        out[lowActionIndex(h, m, f)] = hold[h] && move[m] && fire[f] ? 1 : 0
      }
    }
  }
  return out
}

/**
 * 从 24 维概率上采样（`u ∈ [0,1)`，累加法）。u 越界回落末位。
 *
 * 采集器与评估执行器共用这一份：μ 的采样规则只有一个实现（禁两处各写一个
 * cumsum，否则「同 seed 双跑一致」只对其中一条路成立）。
 */
export function sampleFromProbs(probs: Float32Array, u: number): number {
  if (probs.length !== OPTION_LOW_ACTION_DIM) {
    throw new RangeError('sampleFromProbs expects 24-dim probs')
  }
  let c = 0
  for (let i = 0; i < OPTION_LOW_ACTION_DIM; i++) {
    c += probs[i]
    if (u <= c) return i
  }
  return OPTION_LOW_ACTION_DIM - 1
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function assertAction(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= OPTION_LOW_ACTION_DIM) {
    throw new RangeError(`low action out of range: ${index}`)
  }
}

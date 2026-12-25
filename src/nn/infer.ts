/**
 * infer.ts — pure-TS runtime inference for the NN player policy (plan §NN-M1).
 *
 * Replicates the Python `NNPolicy` forward pass from `nn-training/model.py`
 * byte-for-byte from the exported weights (plan §NN-M1 determinism ②). No
 * torch, no DOM, no per-tick allocation on the hot path (reused buffers).
 *
 * The model is fully-convolutional (no size-dependent FC layers) with only
 * ReLU activations + a self-implemented softmax, so the forward pass is
 * exactly reproducible in TS. See model.py for the reference implementation.
 *
 * Layout conventions (must match nn-training/common/schema.py + obs-encoder.ts):
 *   obs  : flat Uint8  [ch * 26 * 26]  (NCHW: ch, row, col)
 *   GAP  : global average pool over the 26x26 spatial -> divide by 676
 *   heads: move(5) / fire(2) / item(3); backbone ignores scalars.
 */

import { OBS_CHANNELS, BOARD, SCALAR_DIM, ENTITY_TOKENS, ENTITY_FEAT_DIM } from './obs-encoder'
import { OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM } from './option-low'
import { noteFeaturesTs, runStudentFeatures } from './conv/conv'
import { runStudentConvTs, type ConvTsView } from './conv/conv_ts'
import {
  SPATIAL_TOWER_C,
  SPATIAL_TOWER_FC_OUT,
  SPATIAL_TOWER_FEAT,
  assertSpatialTowerShapes,
  spatialTowerForward,
} from './spatial-tower'

// MOVE_DIM now lives in action-space.ts (single source: index 0 = STOP, 1..4 =
// directions). Re-exported here so `infer`'s public surface is unchanged.
import { MOVE_DIM } from './action-space'
import { FIRE3_DIM, HOLD_DIM, MOVE4_DIM } from './action-space-v6'
export { MOVE_DIM }
export const FIRE_DIM = 2

/** Default conv channel plan (14 -> 32 -> 48 -> 64). Mirrors model.py. */
export const CONV_CH = [32, 48, 64] as const
export const HEAD_HIDDEN = 64
/** intent/goal 档的注入维（上一意图 one-hot(8) + 持续时长(1)）；value 137 = 128 + 本值。 */
export const INJECT_DIM = 9

/** Common forward surface shared by the BC model and the distilled student. */
export interface ModelLike {
  forward(obs: Uint8Array, scalars: Float32Array, extra?: Float32Array): void
  readonly inCh: number
  readonly board: number
  readonly scalarDim: number
  readonly moveLogits: Float32Array
  readonly fireLogits: Float32Array
  /** B1 v6: optional hold head; absent on legacy 5/2 checkpoints. */
  readonly holdLogits?: Float32Array | null
  readonly moveDim?: number
  readonly fireDim?: number
  readonly usesHoldFire3?: boolean
  /** P′-2b0：价值头是否真实加载（`valueOut` 恒有缓冲，不能用「字段存在」判定）。 */
  readonly hasValueHead?: boolean
  /** P′-2b0：per-tick value head 输出（仅 StudentModel 档；BC NNModel 无此字段）。 */
  readonly valueOut?: Float32Array
}

const RELU = (x: number): number => (x > 0 ? x : 0)

interface Param {
  shape: number[]
  data: string // base64 little-endian f32
}

interface WeightsJson {
  arch?: {
    conv_ch?: number[]
    head_hidden?: number
    kind?: string
    h?: number
    d?: number
    /** v4（plan/policy-spatial-head.plan.md）：腿 A（头 137）/ 腿 B（塔 + 头 151）档。 */
    policyExtra?: boolean
    spatialTower?: boolean
    /** M4：intent 头维度与注入维（缺省 8 / 9；P′-4a option 线 6 / 7）。 */
    intentDim?: number
    injectDim?: number
    /** P′-5：entity token 数 / 特征维 / attention 隐宽（缺省 17 / 16 / 64）。 */
    entityTokens?: number
    entityFeatDim?: number
    entityHidden?: number
    /** P′-4c：option-conditioned 低层头（kind='option-low' 时开）。 */
    optionLow?: boolean
    optionLowContextDim?: number
    optionLowActionDim?: number
  }
  params: Record<string, Param>
}

/** Decode a base64 (little-endian f32) string into a Float32Array. */
function b64ToF32(b64: string): Float32Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2)
}

interface ConvLayer {
  w: Float32Array // [outCh, inCh, 3, 3]
  b: Float32Array // [outCh]
  inCh: number
  outCh: number
}

/**
 * Reusable concatenated buffer for [pooled(convOutCh) | scalars(scalarDim)].
 * Prevents per-tick allocation on the hot path.
 */
let fusedBuf: Float32Array | null = null
function getFusedBuf(convOutCh: number, scalarDim: number): Float32Array {
  const len = convOutCh + scalarDim
  if (!fusedBuf || fusedBuf.length !== len) fusedBuf = new Float32Array(len)
  return fusedBuf
}

/**
 * Pure-TS NN policy network. Holds the decoded weights and reusable activation
 * buffers. `forward` returns the three heads' raw logits.
 */
export class NNModel {
  readonly inCh = OBS_CHANNELS
  readonly board = BOARD
  readonly scalarDim = SCALAR_DIM
  readonly convCh = CONV_CH
  readonly headHidden = HEAD_HIDDEN

  private layers: ConvLayer[]
  private fcW: Float32Array // [headHidden, convOutCh]
  private fcB: Float32Array // [headHidden]
  private moveW: Float32Array // [MOVE_DIM, headHidden]
  private moveB: Float32Array // [MOVE_DIM]
  private fireW: Float32Array // [FIRE_DIM, headHidden]
  private fireB: Float32Array // [FIRE_DIM]
  private holdW: Float32Array | null
  private holdB: Float32Array | null
  readonly moveDim: number
  readonly fireDim: number
  readonly usesHoldFire3: boolean

  // ---- reusable buffers (no per-tick allocation) ----
  private obsF: Float32Array // [inCh * board * board]
  private convBuf: Float32Array[] // per conv layer output [outCh * board * board]
  private pooled: Float32Array // [convOutCh]
  private hidden: Float32Array // [headHidden]
  readonly moveLogits: Float32Array // [moveDim]
  readonly fireLogits: Float32Array // [fireDim]
  readonly holdLogits: Float32Array | null // [HOLD_DIM] (v6 only)

  constructor(params: Record<string, Float32Array>, shapes?: Record<string, number[]>) {
    const p = (name: string): Float32Array => {
      const arr = params[name]
      if (!arr) throw new Error(`NNModel: missing weight "${name}"`)
      return arr
    }
    Boolean(shapes) // shapes read from JSON; used for validation only
    const convOutCh = CONV_CH[CONV_CH.length - 1]

    this.layers = [
      { w: p('conv.0.weight'), b: p('conv.0.bias'), inCh: 14, outCh: 32 },
      { w: p('conv.2.weight'), b: p('conv.2.bias'), inCh: 32, outCh: 48 },
      { w: p('conv.4.weight'), b: p('conv.4.bias'), inCh: 48, outCh: 64 },
    ]
    // FC input = convOutCh (64) + scalarDim (19) = 83 for v2 scalar-fusion
    this.fcW = p('fc.weight')
    this.fcB = p('fc.bias')
    this.moveW = p('move_head.weight')
    this.moveB = p('move_head.bias')
    this.fireW = p('fire_head.weight')
    this.fireB = p('fire_head.bias')
    // B1 v6 detection: presence of the hold head. Legacy 5/2 checkpoints keep
    // their original widths; v6 checkpoints use 2/4/3.
    const holdW = params['hold_head.weight']
    this.usesHoldFire3 = !!holdW
    this.moveDim = this.usesHoldFire3 ? MOVE4_DIM : MOVE_DIM
    this.fireDim = this.usesHoldFire3 ? FIRE3_DIM : FIRE_DIM
    this.holdW = holdW ?? null
    this.holdB = params['hold_head.bias'] ?? null

    const sp = BOARD * BOARD
    this.obsF = new Float32Array(this.inCh * sp)
    this.convBuf = this.layers.map((l) => new Float32Array(l.outCh * sp))
    this.pooled = new Float32Array(convOutCh)
    this.hidden = new Float32Array(HEAD_HIDDEN)
    this.moveLogits = new Float32Array(this.moveDim)
    this.fireLogits = new Float32Array(this.fireDim)
    this.holdLogits = this.usesHoldFire3 ? new Float32Array(HOLD_DIM) : null
  }

  /**
   * Forward pass. `obs` is the flat NCHW Uint8 buffer from ObsEncoder.
   * `scalars` is the 19-dim feature vector fused into the FC layer.
   */
  forward(obs: Uint8Array, scalars: Float32Array): void {
    const sp = this.board * this.board
    // uint8 -> float
    for (let i = 0; i < obs.length; i++) this.obsF[i] = obs[i]

    let input = this.obsF
    for (let li = 0; li < this.layers.length; li++) {
      const layer = this.layers[li]
      const out = this.convBuf[li]
      this.conv2d(input, layer, out)
      // ReLU in place
      for (let i = 0; i < out.length; i++) if (out[i] < 0) out[i] = 0
      input = out
    }

    // Global average pool over spatial -> divide by sp.
    const c = this.layers[this.layers.length - 1].outCh
    const outCh = c
    this.pooled.fill(0)
    for (let ch = 0; ch < outCh; ch++) {
      const base = ch * sp
      let sum = 0
      for (let i = 0; i < sp; i++) sum += input[base + i]
      this.pooled[ch] = sum / sp
    }

    // Concatenate pooled (outCh) + scalars (scalarDim) -> fused
    const fused = getFusedBuf(outCh, this.scalarDim)
    for (let i = 0; i < outCh; i++) fused[i] = this.pooled[i]
    for (let i = 0; i < this.scalarDim; i++) fused[outCh + i] = scalars[i]
    const fusedLen = outCh + this.scalarDim

    // fc: hidden = relu(fused · fcW^T + fcB)
    for (let o = 0; o < HEAD_HIDDEN; o++) {
      let acc = this.fcB[o]
      for (let i = 0; i < fusedLen; i++) acc += this.fcW[o * fusedLen + i] * fused[i]
      this.hidden[o] = RELU(acc)
    }

    this.linear(this.hidden, this.moveW, this.moveB, this.moveLogits, this.moveDim, HEAD_HIDDEN)
    this.linear(this.hidden, this.fireW, this.fireB, this.fireLogits, this.fireDim, HEAD_HIDDEN)
    if (this.holdW && this.holdB && this.holdLogits) {
      this.linear(this.hidden, this.holdW, this.holdB, this.holdLogits, HOLD_DIM, HEAD_HIDDEN)
    }
  }

  /** head = W · h + b ; W is [outDim, inDim] (PyTorch Linear layout). */
  private linear(
    h: Float32Array,
    w: Float32Array,
    b: Float32Array,
    out: Float32Array,
    outDim: number,
    inDim: number,
  ): void {
    for (let o = 0; o < outDim; o++) {
      let acc = b[o]
      const wb = o * inDim
      for (let i = 0; i < inDim; i++) acc += w[wb + i] * h[i]
      out[o] = acc
    }
  }

  /**
   * Conv2d with kernel 3, padding 1, stride 1, no dilation, no groups, bias.
   * Matches PyTorch's Conv2d (weight layout [outCh, inCh, kH, kW], zero pad).
   */
  private conv2d(input: Float32Array, layer: ConvLayer, out: Float32Array): void {
    const { inCh, outCh, w, b } = layer
    const board = this.board
    const sp = board * board
    for (let oc = 0; oc < outCh; oc++) {
      const wBase = oc * inCh * 9
      const oBase = oc * sp
      const bias = b[oc]
      for (let oh = 0; oh < board; oh++) {
        for (let ow = 0; ow < board; ow++) {
          let acc = bias
          for (let ic = 0; ic < inCh; ic++) {
            const iBase = ic * sp
            const wBaseIc = wBase + ic * 9
            // unrolled kh/kw 0..2 with padding-zero (out of [0,board) => 0)
            // kh = 0
            let ih = oh - 1
            let iw = ow - 1
            if (ih >= 0 && iw >= 0) acc += w[wBaseIc + 0] * input[iBase + ih * board + iw]
            iw = ow
            if (ih >= 0) acc += w[wBaseIc + 1] * input[iBase + ih * board + iw]
            iw = ow + 1
            if (ih >= 0 && iw < board) acc += w[wBaseIc + 2] * input[iBase + ih * board + iw]
            // kh = 1
            ih = oh
            iw = ow - 1
            if (iw >= 0) acc += w[wBaseIc + 3] * input[iBase + ih * board + iw]
            iw = ow
            acc += w[wBaseIc + 4] * input[iBase + ih * board + iw]
            iw = ow + 1
            if (iw < board) acc += w[wBaseIc + 5] * input[iBase + ih * board + iw]
            // kh = 2
            ih = oh + 1
            iw = ow - 1
            if (ih < board && iw >= 0) acc += w[wBaseIc + 6] * input[iBase + ih * board + iw]
            iw = ow
            if (ih < board) acc += w[wBaseIc + 7] * input[iBase + ih * board + iw]
            iw = ow + 1
            if (ih < board && iw < board) acc += w[wBaseIc + 8] * input[iBase + ih * board + iw]
          }
          out[oBase + oh * board + ow] = acc
        }
      }
    }
  }

  /** Softmax over a head's logits into `dst` (length n). */
  static softmax(src: Float32Array, n: number, dst: Float32Array): void {
    let max = -Infinity
    for (let i = 0; i < n; i++) if (src[i] > max) max = src[i]
    let sum = 0
    for (let i = 0; i < n; i++) {
      const e = Math.exp(src[i] - max)
      dst[i] = e
      sum += e
    }
    const inv = 1 / sum
    for (let i = 0; i < n; i++) dst[i] *= inv
  }
}

/**
 * CoordConv-ConvMixer-Lite student (plan/RL-Net-Selection.md §4.3), BN-free.
 * Reproduces `nn-training/student_model.py` byte-for-byte from the exported
 * weights. Input = `inCh` encoder obs channels (v7: 17) + 2 computed coord channels.
 */
export class StudentModel implements ModelLike {
  /**
   * 输入 obs 通道数 = **从 `stem.weight` 形状反推**（[h, in_ch+2, 3, 3]），不是硬取
   * `OBS_CHANNELS`。理由同 `scalarDim`（2026-10-19 同类坑）：schema bump（v7 的 16→17）
   * 改得了 fixture，改不了已归档的生产权重——硬取 17 去读 16 通道旧档，coord 通道会从
   * stem 的第 17/18 个输入位读，而旧权重把 coord 放在 16/17 位 ⇒ 从 stem 起静默错位。
   * 反推后：旧权重只读 obs[0..15]、新权重读 obs[0..16]，两侧 coord 偏移各自自洽。
   */
  readonly inCh: number
  readonly board = BOARD
  /**
   * 融合宽度 = `fc.weight` 的**真实行宽** − h，不是硬取的 `SCALAR_DIM`。
   *
   * ★ 为什么不能硬取常量（2026-10-19 修复，见 `tests/nn/student-scalar-compat.test.ts`）：
   * schema bump（B′ 的 `SCALAR_DIM` 40→46）能改 fixture，**改不了生产权重**——它们是训练
   * 产出的，`y25-price` 系列 `arch.scalar_dim=40`、`fc.weight` 形状 `[128, 104]`。
   * 硬取 46 ⇒ forward 按 `fusedLen = h+46 = 110` 步进读 104 宽的表 ⇒ **从第 0 行起就错位**，
   * 越界部分读到 `undefined` ⇒ NaN ⇒ 被 `RELU = x > 0 ? x : 0`（本文件第 57 行）**静默吞成 0**
   * ⇒ 不崩、不 NaN、输出有限但完全错误（实测 hidden 最大偏差 7481）。
   *
   * 反推后：旧权重按 40 维融合，只读 `scalars[0..39]`（B′ 新增的 6 位被正确忽略）；
   * 新权重按 46 维。两侧都自洽，且不需要"权重迁移"。
   */
  readonly scalarDim: number
  readonly h: number
  readonly d: number
  readonly headHidden: number
  /** v4：腿 A（走位/开火头吃 extra 9）/ 腿 B（空间塔；头吃 tower+scalars+extra）。 */
  readonly policyExtra: boolean
  readonly spatialTower: boolean

  private stemW: Float32Array // [h, inCh+2, 3, 3]
  private stemB: Float32Array // [h]
  private dwW!: Float32Array[] // per block [h, 1, 5, 5]
  private dwB!: Float32Array[] // per block [h]
  private pwW!: Float32Array[] // per block [h, h, 1, 1]
  private pwB!: Float32Array[] // per block [h]
  private fcW: Float32Array // [headHidden, h + scalarDim]
  private fcB: Float32Array // [headHidden]
  private moveW: Float32Array
  private moveB: Float32Array
  private fireW: Float32Array
  private fireB: Float32Array
  private holdW: Float32Array | null
  private holdB: Float32Array | null
  readonly moveDim: number
  readonly fireDim: number
  readonly usesHoldFire3: boolean
  /** P′-2b0：value_head 真实加载（无 value 头的 BC 档 = false，valueOut 恒 0）。 */
  readonly hasValueHead: boolean
  readonly extraDim: number
  /** M4：intent 头维度（现役 8；P′-4a option 线 6）与注入维（intentDim+1）。 */
  readonly intentDim: number
  readonly injectDim: number
  /** P′-5：entity token cross-attention（权重 arch.entityTokens 为唯一开关）。 */
  readonly hasEntity: boolean
  readonly entityTokens: number
  readonly entityFeatDim: number
  readonly entityHidden: number
  private entityEmbed1W: Float32Array | null = null
  private entityEmbed1B: Float32Array | null = null
  private entityEmbed2W: Float32Array | null = null
  private entityEmbed2B: Float32Array | null = null
  private entityQW: Float32Array | null = null
  private entityQB: Float32Array | null = null
  private entityKW: Float32Array | null = null
  private entityKB: Float32Array | null = null
  private entityVW: Float32Array | null = null
  private entityVB: Float32Array | null = null
  private entityOutW: Float32Array | null = null
  private entityOutB: Float32Array | null = null
  private entityTokA: Float32Array = new Float32Array(0)
  private entityTokB: Float32Array = new Float32Array(0)
  private entityQ: Float32Array = new Float32Array(0)
  private entityScores: Float32Array = new Float32Array(0)
  private entityProbs: Float32Array = new Float32Array(0)
  private entityCtx: Float32Array = new Float32Array(0)
  /** P′-4c：option-conditioned 低层头（arch.kind='option-low'）。 */
  readonly hasOptionLow: boolean
  readonly optionLowContextDim: number
  readonly optionLowActionDim: number
  private lowW: Float32Array | null = null
  private lowB: Float32Array | null = null
  private lowValueW: Float32Array | null = null
  private lowValueB: Float32Array | null = null
  private lowIn: Float32Array = new Float32Array(0)
  readonly optionLowLogits: Float32Array = new Float32Array(OPTION_LOW_ACTION_DIM)
  readonly optionLowValue: Float32Array = new Float32Array(1)
  // Per-tick value head: **吃与策略头同一份 `pf`**（obs-v5，plan §2.6）——宽度随档位：
  // legacy 128（= hidden）/ 腿 A 165（hidden+extra37）/ 腿 B 189（tower+scalars40+extra37）。
  // 旧稿的「value 只吃 hidden 128」已由 DECISIONS §2026-10-12-goalnn-obs-v5-critic-superset 推翻，
  // 因为 critic 与策略不在同一坐标系正是本次要修的根因。
  private valuePfW: Float32Array | null
  private valuePfB: Float32Array
  // Intent value head [137 -> 1] (IntentNet with_value, P1-5②): consumes the 137-dim
  // hidden+inject commitment vector, used in intentForward(). M8-only; BC/intent
  // checkpoints without a value head leave this null and valueOut reads 0.
  private valueW137: Float32Array | null
  private valueB137: Float32Array | null
  // M4 intent heads (optional): [137, out] where 137 = 128 hidden + 9 inject.
  private intentW: Float32Array | null
  private intentB: Float32Array | null
  private enemyW: Float32Array | null
  private enemyB: Float32Array | null
  private anchorW: Float32Array | null
  private anchorB: Float32Array | null
  // Goal-Space heads (optional, T7 §8.3.0): goal = 1×1 conv (h→1) on bufA (pre-GAP
  // spatial features) → 26×26 heatmap; engage = 137→2 on hiddenInject. Loaded by
  // key presence (goal_conv.*), so plain/intent checkpoints are untouched.
  private goalConvW: Float32Array | null // [h] (outCh=1 × inCh=h)
  private goalConvB: Float32Array | null // [1]
  private engageW: Float32Array | null // [2, 137]
  private engageB: Float32Array | null // [2]
  // v4 spatial tower (leg B): required when arch.spatialTower (strict — missing ⇒ throw).
  private spatialProjW: Float32Array | null // [C, h, 1, 1]
  private spatialProjB: Float32Array | null // [C]
  private spatialFcW: Float32Array | null // [112, 128]
  private spatialFcB: Float32Array | null // [112]

  // ---- reusable buffers (no per-tick allocation) ----
  private in16: Float32Array // [(inCh+2) * board * board] (obs 全通道 + 2 coords)
  private coords!: Float32Array // [2 * board * board] precomputed coord channels
  private bufA: Float32Array // [h * board * board] (block input / residual out)
  private bufB: Float32Array // [h * board * board] (depthwise out)
  private bufC: Float32Array // [h * board * board] (pointwise out)
  private pooled: Float32Array // [h]
  private hidden: Float32Array // [headHidden]
  /** inject concat buffer (M4): hidden(128) + inject(9) -> [137]. */
  private hiddenInject: Float32Array
  /** v4 头输入复用缓冲（128/137/151；零分配）。 */
  private headIn: Float32Array
  private spatialZ: Float32Array // [C*sp] 塔中间缓冲
  private spatialVec: Float32Array // [128] 分区均值
  private spatialOut: Float32Array // [112] 塔 FC 输出
  /** TS 卷积兜底（conv/conv_ts.ts）的 buffer 视图：构造期建一次 ⇒ 每 tick 零分配。
   *  它同时是「这些字段确实被用到」的显式声明：加速后端经 `this as never` 取字段，
   *  TS 侧则走这份类型化视图。 */
  private readonly tsConvView: ConvTsView
  readonly moveLogits: Float32Array
  readonly fireLogits: Float32Array
  readonly holdLogits: Float32Array | null
  readonly valueOut: Float32Array
  readonly intentLogits: Float32Array // [8] (M4)
  readonly enemyLogits: Float32Array // [5] (M4)
  readonly anchorLogits: Float32Array // [16] (M4)
  readonly goalHeatmap: Float32Array // [676] row-major r*26+c (T7)
  readonly engageLogits: Float32Array // [2] (T7)

  constructor(
    params: Record<string, Float32Array>,
    arch: {
      h?: number
      d?: number
      policyExtra?: boolean
      spatialTower?: boolean
      /** 权重自带的融合宽度（`nn-training/common/schema.py::SCALAR_DIM` 产出时的值）。 */
      scalar_dim?: number
      /** M4：intent 头维度（缺省 8）与注入维（缺省 intentDim+1）。 */
      intentDim?: number
      injectDim?: number
      /** P′-5：entity token 架构（缺省关）。 */
      entityTokens?: number
      entityFeatDim?: number
      entityHidden?: number
      /** P′-4c：option-low 架构（kind='option-low' 时开）。 */
      kind?: string
      optionLow?: boolean
      optionLowContextDim?: number
      optionLowActionDim?: number
    },
    intentHeads?: boolean,
  ) {
    const p = (name: string): Float32Array => {
      const arr = params[name]
      if (!arr) throw new Error(`StudentModel: missing weight "${name}"`)
      return arr
    }
    this.h = arch.h ?? 64
    this.d = arch.d ?? 8
    this.headHidden = 128
    this.intentDim = arch.intentDim ?? 8
    this.injectDim = arch.injectDim ?? this.intentDim + 1
    // P′-5：entity token 架构由权重 arch 唯一决定；缺形/错形一律响亮拒绝
    //（静默错档会让 shard 的 entities 被当成噪声或干脆不消费）。
    const entTokens = arch.entityTokens ?? 0
    const entFeat = arch.entityFeatDim ?? ENTITY_FEAT_DIM
    const entHidden = arch.entityHidden ?? 64
    if (entTokens > 0) {
      if (entTokens !== ENTITY_TOKENS) {
        throw new Error(
          `StudentModel: 权重 entityTokens=${entTokens}，本编码器 ENTITY_TOKENS=${ENTITY_TOKENS}`,
        )
      }
      if (entFeat !== ENTITY_FEAT_DIM) {
        throw new Error(
          `StudentModel: 权重 entityFeatDim=${entFeat}，本编码器 ENTITY_FEAT_DIM=${ENTITY_FEAT_DIM}`,
        )
      }
      this.hasEntity = true
      this.entityTokens = entTokens
      this.entityFeatDim = entFeat
      this.entityHidden = entHidden
      this.entityEmbed1W = p('entity_embed1.weight')
      this.entityEmbed1B = p('entity_embed1.bias')
      this.entityEmbed2W = p('entity_embed2.weight')
      this.entityEmbed2B = p('entity_embed2.bias')
      this.entityQW = p('entity_q.weight')
      this.entityQB = p('entity_q.bias')
      this.entityKW = p('entity_k.weight')
      this.entityKB = p('entity_k.bias')
      this.entityVW = p('entity_v.weight')
      this.entityVB = p('entity_v.bias')
      this.entityOutW = p('entity_out.weight')
      this.entityOutB = p('entity_out.bias')
      const H = entHidden
      const ok =
        this.entityEmbed1W.length === H * entFeat &&
        this.entityEmbed2W.length === H * H &&
        this.entityQW.length === H * this.headHidden &&
        this.entityKW.length === H * H &&
        this.entityVW.length === H * H &&
        this.entityOutW.length === this.headHidden * H &&
        this.entityEmbed1B.length === H &&
        this.entityEmbed2B.length === H &&
        this.entityQB.length === H &&
        this.entityKB.length === H &&
        this.entityVB.length === H &&
        this.entityOutB.length === this.headHidden
      if (!ok) {
        throw new Error('StudentModel: entity_* 权重形状与 arch.entityTokens/entityHidden 不符')
      }
      this.entityTokA = new Float32Array(entTokens * H)
      this.entityTokB = new Float32Array(entTokens * H)
      this.entityQ = new Float32Array(H)
      this.entityScores = new Float32Array(entTokens)
      this.entityProbs = new Float32Array(entTokens)
      this.entityCtx = new Float32Array(H)
    } else {
      this.hasEntity = false
      this.entityTokens = 0
      this.entityFeatDim = 0
      this.entityHidden = 0
    }
    this.policyExtra = arch.policyExtra === true
    this.spatialTower = arch.spatialTower === true
    if (this.spatialTower && !this.policyExtra) {
      throw new Error('StudentModel: spatialTower 需要 policyExtra（头输入 151 含 extra 9）')
    }
    const h = this.h
    const sp = BOARD * BOARD

    this.stemW = p('stem.weight')
    this.stemB = p('stem.bias')
    // ★ obs 通道数反推（理由见 `inCh` 字段注释）：stem 输入 = obs 通道 + 2 coord。
    const stemIn = this.stemW.length / (h * 9)
    if (!Number.isInteger(stemIn) || stemIn < 2) {
      throw new Error(
        `StudentModel: stem.weight 长度 ${this.stemW.length} 与 h=${h} 不匹配` +
          `（输入通道数 ${stemIn} 必须是整数且 ≥ 2）`,
      )
    }
    this.inCh = stemIn - 2
    if (this.inCh > OBS_CHANNELS) {
      throw new Error(
        `StudentModel: 权重要求 ${this.inCh} 个 obs 通道 > 本编码器 OBS_CHANNELS=${OBS_CHANNELS}` +
          `（编码器喂不满 ⇒ 尾部恒 0；请升级 schema 或换权重）`,
      )
    }
    this.dwW = []
    this.dwB = []
    this.pwW = []
    this.pwB = []
    for (let i = 0; i < this.d; i++) {
      this.dwW.push(p(`blocks.${i}.dw.weight`))
      this.dwB.push(p(`blocks.${i}.dw.bias`))
      this.pwW.push(p(`blocks.${i}.pw.weight`))
      this.pwB.push(p(`blocks.${i}.pw.bias`))
    }
    this.fcW = p('fc.weight')
    this.fcB = p('fc.bias')
    // ★ 融合宽度反推（理由见 `scalarDim` 字段注释）：`fc.weight` 形状 = [headHidden, h + scalar_dim]。
    // 三步校验全部「响亮拒绝」——这里静默 = 后面几千局 rollout 全在错算。
    const rowWidth = this.fcW.length / this.headHidden
    if (!Number.isInteger(rowWidth) || rowWidth <= h) {
      throw new Error(
        `StudentModel: fc.weight 宽度 ${this.fcW.length} 与 head_hidden=${this.headHidden} 不匹配` +
          `（行宽 ${rowWidth} 必须是整数且 > h=${h}）`,
      )
    }
    const derived = rowWidth - h
    if (arch.scalar_dim !== undefined && arch.scalar_dim !== derived) {
      throw new Error(
        `StudentModel: arch.scalar_dim=${arch.scalar_dim} 与 fc.weight 反推的 ${derived} 不符` +
          `（行宽 ${rowWidth} = h ${h} + ${derived}）`,
      )
    }
    if (derived > SCALAR_DIM) {
      throw new Error(
        `StudentModel: 权重的融合宽度 ${derived} 超过本编码器 SCALAR_DIM=${SCALAR_DIM}` +
          `（编码器喂不满 ⇒ 尾部恒 0；请升级 schema 或换权重）`,
      )
    }
    this.scalarDim = derived
    this.moveW = p('move_head.weight')
    this.moveB = p('move_head.bias')
    this.fireW = p('fire_head.weight')
    this.fireB = p('fire_head.bias')
    // B1 v6 detection (see NNModel).
    const holdW = params['hold_head.weight']
    this.usesHoldFire3 = !!holdW
    this.moveDim = this.usesHoldFire3 ? MOVE4_DIM : MOVE_DIM
    this.fireDim = this.usesHoldFire3 ? FIRE3_DIM : FIRE_DIM
    this.holdW = holdW ?? null
    this.holdB = params['hold_head.bias'] ?? null
    // Value head is OPTIONAL: RL weights include value_head.*; BC-only
    // checkpoints don't, in which case we zero-init (harmless for the
    // pure-policy deployment path). M8 (P1-5②): intent RL weights carry a
    // 137-wide value head (128 hidden + 9 inject) — value must see the
    // commitment state, so intentForward() consumes hiddenInject. The
    // per-tick student value head is 128-wide and stays in forward().
    // ---- value 头的**档位判据**（obs-v5，plan §2.6）----
    // 旧稿按「长度 == 128 + 9」一刀切识别 137 槽；obs-v5 起 value 宽度随档位不同，
    // 必须按档位判 + **长度不符即刻 throw**（静默错档会把「载错权重」读成「value 恒 0」）。
    //   档位 → 期望宽度：spatialTower 189 / policyExtra 165 / intentHeads 137 /
    //   legacy 128（goal 路径复用 137 槽但**不带** intentHeads 标志 ⇒ 无标志档兼容 137）。
    //   带标志的档位**严格**判：leg A（165）不再可能被 137 宽的 v4 权重蒙混进 137 槽。
    //   pfLen = 128 legacy / 165 腿 A / 189 腿 B —— 与策略头同一份输入。
    const vh = params['value_head.weight']
    const vb = params['value_head.bias'] ?? new Float32Array(1)
    // pf width from the move head: legacy 128/165/189, v6 128/165/189 too until
    // B2–B5 append dims. This keeps archived fixtures loadable.
    const pfLen = this.moveW.length / this.moveDim
    // P′-4c：option-low 档的 value 在 `low_value_head`（per-tick `value_head` 结构性缺席），
    // 下面的「无 value 头」告警对它不成立。
    const isOptionLow = arch.kind === 'option-low' || arch.optionLow === true
    this.extraDim = this.spatialTower
      ? pfLen - SPATIAL_TOWER_FC_OUT - this.scalarDim
      : this.policyExtra
        ? pfLen - this.headHidden
        : 0
    const v137Len = this.headHidden + this.injectDim
    const strict = this.spatialTower || this.policyExtra || intentHeads === true
    const want = this.spatialTower || this.policyExtra ? pfLen : v137Len
    this.valueW137 = null
    this.valueB137 = null
    this.valuePfW = null
    this.valuePfB = new Float32Array(1)
    this.hasValueHead = false
    if (vh && (strict ? vh.length === want : vh.length === pfLen || vh.length === v137Len)) {
      if (vh.length === v137Len) {
        this.valueW137 = vh
        this.valueB137 = vb
      } else {
        this.valuePfW = vh
        this.valuePfB = vb
      }
      this.hasValueHead = true
    } else if (vh) {
      throw new Error(
        `StudentModel: value_head.width=${vh.length} 与本档不符` +
          `（期望 ${strict ? want : `${pfLen} 或 ${v137Len}`}）` +
          `—— 架构标志与权重文件不同源，拒绝静默错档`,
      )
    } else {
      // 无 value 头 = 纯 BC 权重（非 RL）。**这是唯一允许静默置零的档位**，
      // 且必须在构建期响亮一次（plan §2.6）：运行期不再是静默区。
      if (!isOptionLow) {
        console.warn(
          '[infer] value_head 缺席 ⇒ valueOut 恒 0（BC 权重档）。' +
            `arch=${JSON.stringify({ policyExtra: this.policyExtra, spatialTower: this.spatialTower })}` +
            ` 本档期望宽度 ${pfLen}`,
        )
      }
    }
    // M4 intent heads: intent_head./enemy_head./anchor_head. on the 137-dim
    // (hidden 128 + inject 9) entry space. Loaded only when intentHeads=true
    // (IntentModel path); the plain StudentModel stays byte-identical.
    if (intentHeads) {
      this.intentW = p('intent_head.weight')
      this.intentB = p('intent_head.bias')
      this.enemyW = p('enemy_head.weight')
      this.enemyB = p('enemy_head.bias')
      this.anchorW = p('anchor_head.weight')
      this.anchorB = p('anchor_head.bias')
    } else {
      this.intentW = this.enemyW = this.anchorW = null
      this.intentB = this.enemyB = this.anchorB = null
    }
    // Goal-Space heads: loaded by key presence (goal weights JSON carries
    // goal_conv.*/engage_head.*; intent/BC checkpoints don't). No separate
    // constructor flag → buildModelFromJson stays byte-identical for old JSONs.
    const gcw = params['goal_conv.weight']
    if (gcw) {
      this.goalConvW = gcw
      this.goalConvB = params['goal_conv.bias'] ?? new Float32Array(1)
      this.engageW = params['engage_head.weight'] ?? null
      this.engageB = params['engage_head.bias'] ?? null
    } else {
      this.goalConvW = null
      this.goalConvB = null
      this.engageW = null
      this.engageB = null
    }

    // v4 spatial tower（腿 B）：arch 开启时权重**必须存在**（缺 ⇒ 响亮拒绝，S0-c strict 态）。
    if (this.spatialTower) {
      this.spatialProjW = p('spatial_proj.weight')
      this.spatialProjB = p('spatial_proj.bias')
      this.spatialFcW = p('spatial_fc.weight')
      this.spatialFcB = p('spatial_fc.bias')
      assertSpatialTowerShapes(
        this.spatialProjW,
        this.spatialProjB,
        this.spatialFcW,
        this.spatialFcB,
      )
    } else {
      this.spatialProjW = null
      this.spatialProjB = null
      this.spatialFcW = null
      this.spatialFcB = null
    }

    // v3：in_ch = 权重反推的 obs 通道 + 2 coord 通道（原名 in16 保留——缓冲语义是
    // 「obs 全通道 + 2 coord」，尺寸随权重形状走，勿写死）。
    this.in16 = new Float32Array((this.inCh + 2) * sp)
    // Coord channels: ch14[r*B+c] = round(c/(B-1)*255), ch15[r*B+c] = round(r/(B-1)*255).
    // MUST match nn-training/student_model.py coord_channels() exactly.
    this.coords = new Float32Array(2 * sp)
    for (let r = 0; r < BOARD; r++) {
      for (let c = 0; c < BOARD; c++) {
        this.coords[r * BOARD + c] = Math.round((c / (BOARD - 1)) * 255)
        this.coords[sp + r * BOARD + c] = Math.round((r / (BOARD - 1)) * 255)
      }
    }
    this.bufA = new Float32Array(h * sp)
    this.bufB = new Float32Array(h * sp)
    this.bufC = new Float32Array(h * sp)
    this.pooled = new Float32Array(h)
    this.hidden = new Float32Array(this.headHidden)
    this.hiddenInject = new Float32Array(this.headHidden + this.injectDim)
    // v4：头输入宽度 —— legacy 128 / 腿 A 137 / 腿 B 151（复用缓冲，零分配）。
    // v5：extra 9→37 ⇒ 腿 A 165 / 腿 B 189（宽度一律由 schema 常量派生，不写字面量）。
    const headInLen = pfLen
    this.headIn = new Float32Array(headInLen)
    // P′-4c：option-low 低层头（arch.kind='option-low'）——吃 [pf | context(16)]，
    // 输出 24 联合 logits + 1 value。形状/档位不符一律响亮拒绝（P0 指纹已锁常量）。
    if (isOptionLow) {
      if (arch.kind !== undefined && arch.kind !== 'option-low') {
        throw new Error(`StudentModel: arch.kind=${arch.kind} 与 optionLow 标志冲突`)
      }
      const ctxDim = arch.optionLowContextDim ?? OPTION_LOW_CONTEXT_DIM
      const actDim = arch.optionLowActionDim ?? OPTION_LOW_ACTION_DIM
      if (ctxDim !== OPTION_LOW_CONTEXT_DIM || actDim !== OPTION_LOW_ACTION_DIM) {
        throw new Error(
          `StudentModel: option-low 档 contextDim=${ctxDim}/actionDim=${actDim}，` +
            `本运行时期望 ${OPTION_LOW_CONTEXT_DIM}/${OPTION_LOW_ACTION_DIM}`,
        )
      }
      this.hasOptionLow = true
      this.optionLowContextDim = ctxDim
      this.optionLowActionDim = actDim
      this.lowW = p('low_head.weight')
      this.lowB = p('low_head.bias')
      this.lowValueW = p('low_value_head.weight')
      this.lowValueB = p('low_value_head.bias')
      const lowIn = pfLen + ctxDim
      if (
        this.lowW.length !== actDim * lowIn ||
        this.lowB.length !== actDim ||
        this.lowValueW.length !== lowIn ||
        this.lowValueB.length !== 1
      ) {
        throw new Error(
          `StudentModel: low_head 形状与 pf(${pfLen})+context(${ctxDim}) 不符` +
            `（low_head.weight=${this.lowW.length}，期望 ${actDim * lowIn}）`,
        )
      }
      this.lowIn = new Float32Array(lowIn)
    } else {
      this.hasOptionLow = false
      this.optionLowContextDim = 0
      this.optionLowActionDim = 0
    }
    this.spatialZ = new Float32Array(SPATIAL_TOWER_C * sp)
    this.spatialVec = new Float32Array(SPATIAL_TOWER_FEAT)
    this.spatialOut = new Float32Array(SPATIAL_TOWER_FC_OUT)
    this.moveLogits = new Float32Array(this.moveDim)
    this.fireLogits = new Float32Array(this.fireDim)
    this.holdLogits = this.usesHoldFire3 ? new Float32Array(HOLD_DIM) : null
    this.valueOut = new Float32Array(1)
    this.intentLogits = new Float32Array(this.intentDim)
    this.enemyLogits = new Float32Array(5)
    this.anchorLogits = new Float32Array(16)
    this.goalHeatmap = new Float32Array(sp)
    this.engageLogits = new Float32Array(2)

    // TS 卷积兜底视图（构造期一次分配；features() 每 tick 复用它）。
    this.tsConvView = {
      h,
      d: this.d,
      inCh: this.inCh,
      in16: this.in16,
      stemW: this.stemW,
      stemB: this.stemB,
      dwW: this.dwW,
      dwB: this.dwB,
      pwW: this.pwW,
      pwB: this.pwB,
      bufA: this.bufA,
      bufB: this.bufB,
      bufC: this.bufC,
      pooled: this.pooled,
    }
  }

  forward(obs: Uint8Array, scalars: Float32Array, extra?: Float32Array): void {
    const pf = this.policyFeatures(obs, scalars, extra)
    this.linear(pf, this.moveW, this.moveB, this.moveLogits, this.moveDim, pf.length)
    this.linear(pf, this.fireW, this.fireB, this.fireLogits, this.fireDim, pf.length)
    if (this.holdW && this.holdB && this.holdLogits) {
      this.linear(pf, this.holdW, this.holdB, this.holdLogits, HOLD_DIM, pf.length)
    }
    if (this.valuePfW !== null) {
      // obs-v5：critic 与策略看到**同一份** pf（legacy 档下 pf === hidden，行为不变）。
      this.linear(pf, this.valuePfW, this.valuePfB, this.valueOut, 1, pf.length)
    } else {
      // 无 per-tick value 头（intent/goal 档走 intentForward 的 137 槽；纯 BC 权重档
      // 在构建期已 warn 过一次）。
      this.valueOut[0] = 0
    }
  }

  /**
   * v4/v5：头输入 `pf` 装配（`forward` / `optionLowForward` 共用；零分配）。
   * legacy = hidden(128)；腿 A = hidden+extra(165)；腿 B = tower+scalars+extra(189)。
   * 返回值可能是 `this.hidden` 或 `this.headIn`（复用缓冲，调用者不得持有）。
   */
  private policyFeatures(
    obs: Uint8Array,
    scalars: Float32Array,
    extra?: Float32Array,
  ): Float32Array {
    this.features(obs, scalars)
    if (this.spatialTower) {
      spatialTowerForward(
        this.bufA,
        this.spatialProjW as Float32Array,
        this.spatialProjB as Float32Array,
        this.spatialFcW as Float32Array,
        this.spatialFcB as Float32Array,
        this.spatialZ,
        this.spatialVec,
        this.spatialOut,
      )
      if (!extra) throw new Error(`StudentModel: spatialTower 模型必须喂 extra(${this.extraDim})`)
      let o = 0
      this.headIn.set(this.spatialOut, o)
      o += SPATIAL_TOWER_FC_OUT
      this.headIn.set(scalars.subarray(0, this.scalarDim), o)
      o += this.scalarDim
      this.headIn.set(extra.subarray(0, this.extraDim), o)
      return this.headIn
    }
    if (this.policyExtra) {
      if (!extra) throw new Error(`StudentModel: policyExtra 模型必须喂 extra(${this.extraDim})`)
      this.headIn.set(this.hidden)
      this.headIn.set(extra.subarray(0, this.extraDim), this.headHidden)
      return this.headIn
    }
    return this.hidden
  }

  /**
   * P′-4c：option-conditioned 低层头前向。
   *
   * context(16) 布局见 `src/nn/option-low.ts`：option one-hot(6) + option age/120(1)
   * + exec action one-hot(2+4+3)。`low_head` 吃 [pf | context] 出 24 联合 logits
   * （零 correction ⇒ 训练端 π_head = 执行器先验）；`low_value_head` 同输入出 1。
   * 与 torch `OptionLowNet.forward_option_low` 数值一致（golden 对拍）。
   */
  optionLowForward(
    obs: Uint8Array,
    scalars: Float32Array,
    extra: Float32Array,
    context: Float32Array,
  ): void {
    const w = this.lowW
    const b = this.lowB
    const vw = this.lowValueW
    const vb = this.lowValueB
    if (!w || !b || !vw || !vb) {
      throw new Error('StudentModel: optionLowForward 需要 arch.kind=option-low 权重')
    }
    if (context.length !== this.optionLowContextDim) {
      throw new Error(
        `StudentModel: optionLowForward context.length=${context.length}` +
          ` != ${this.optionLowContextDim}`,
      )
    }
    const pf = this.policyFeatures(obs, scalars, extra)
    this.lowIn.set(pf)
    this.lowIn.set(context, pf.length)
    this.linear(this.lowIn, w, b, this.optionLowLogits, this.optionLowActionDim, this.lowIn.length)
    this.linear(this.lowIn, vw, vb, this.optionLowValue, 1, this.lowIn.length)
  }

  /**
   * M4: intent 三头前向（IntentModel 路径）。inject = Float32Array(9)：
   * [prev-intent one-hot(8), duration]。hidden(128) + inject(9) -> 137 -> 三头。
   * 与 intent_net.py 的 forward 数值一致（P3-4 字节一致测试锚定）。
   *
   * M8（P1-5②）：value 头与三头并列消费同一 137 隐藏（128+9 注入）——value 必须
   * 看到承诺状态，否则同 obs 不同意图龄的 value 估计系统性偏差。137 宽 value 头
   * 在此计算 valueOut；无 value 头（BC/intent 检查点）置 0（首个 RL 轮次零基线）。
   */
  intentForward(
    obs: Uint8Array,
    scalars: Float32Array,
    inject: Float32Array,
    entities?: Float32Array,
    entityMask?: Uint8Array,
  ): void {
    const iw = this.intentW
    const ew = this.enemyW
    const aw = this.anchorW
    if (!iw || !ew || !aw) {
      this.intentLogits.fill(0)
      this.enemyLogits.fill(0)
      this.anchorLogits.fill(0)
      this.valueOut[0] = 0
      return
    }
    const inDim = this.hiddenInject.length
    this.features(obs, scalars)
    if (this.hasEntity) {
      if (!entities || !entityMask) {
        throw new Error(
          `StudentModel: entity 模型必须喂 entities(${ENTITY_TOKENS}x${ENTITY_FEAT_DIM})` +
            ' 与 entityMask —— 缺省会静默退化成无实体注意力',
        )
      }
      this.entityContext(entities, entityMask)
    }
    this.hiddenInject.set(this.hidden)
    this.hiddenInject.set(inject, this.headHidden)
    this.linear(
      this.hiddenInject,
      iw,
      this.intentB as Float32Array,
      this.intentLogits,
      this.intentDim,
      inDim,
    )
    this.linear(this.hiddenInject, ew, this.enemyB as Float32Array, this.enemyLogits, 5, inDim)
    this.linear(this.hiddenInject, aw, this.anchorB as Float32Array, this.anchorLogits, 16, inDim)
    if (this.valueW137) {
      this.linear(
        this.hiddenInject,
        this.valueW137,
        this.valueB137 as Float32Array,
        this.valueOut,
        1,
        inDim,
      )
    } else {
      this.valueOut[0] = 0
    }
  }

  /**
   * T7（goal-space，§8.3.0）：goal 热图 + engage + value 三头前向。
   * inject = Float32Array(9)（§8.1.1 语义，见 src/nn/goal-inject.ts）。
   * 热图头消费 bufA（stem+d×ConvMixer 后、GAP 前的空间特征）做 1×1 卷积；
   * engage/value 消费 hiddenInject(137)。与 goal_net.py forward 数值一致
   * （goal-infer golden 测试锚定，容差 ≤1e-4 §T7.3）。
   */
  goalForward(obs: Uint8Array, scalars: Float32Array, inject: Float32Array): void {
    const gw = this.goalConvW
    if (!gw) {
      this.goalHeatmap.fill(0)
      this.engageLogits.fill(0)
      this.valueOut[0] = 0
      return
    }
    this.features(obs, scalars)
    // goal 热图：out[p] = goalConvB[0] + Σ_ic gw[ic] * bufA[ic*sp + p]（Conv2d(h,1,1)）。
    const sp = this.board * this.board
    const bias = this.goalConvB![0]
    for (let p = 0; p < sp; p++) this.goalHeatmap[p] = bias
    for (let ic = 0; ic < this.h; ic++) {
      const w = gw[ic]
      if (w === 0) continue
      const base = ic * sp
      for (let p = 0; p < sp; p++) this.goalHeatmap[p] += w * this.bufA[base + p]
    }
    this.hiddenInject.set(this.hidden)
    this.hiddenInject.set(inject, this.headHidden)
    const inDim = this.hiddenInject.length
    if (this.engageW && this.engageB) {
      this.linear(this.hiddenInject, this.engageW, this.engageB, this.engageLogits, 2, inDim)
    } else {
      this.engageLogits.fill(0)
    }
    if (this.valueW137) {
      this.linear(
        this.hiddenInject,
        this.valueW137,
        this.valueB137 as Float32Array,
        this.valueOut,
        1,
        inDim,
      )
    } else {
      this.valueOut[0] = 0
    }
  }

  /**
   * P′-5：entity token cross-attention。query = CNN hidden，key/value = token
   * embedding；单头 scaled dot-product，mask=0 的槽以 -1e9 屏蔽。
   *
   * 输出 = `hidden += entity_out(ctx)`（residual）。`entity_out` 在造起点权重时
   * 零初始化 ⇒ 新机制上线首步行为与基线逐位相同。
   * 全 mask（无玩家）⇒ 直接返回（不产「零 token 的均匀注意力」伪影）。
   */
  private entityContext(entities: Float32Array, mask: Uint8Array): void {
    const T = this.entityTokens
    const H = this.entityHidden
    const F = this.entityFeatDim
    const HH = this.headHidden
    const w1 = this.entityEmbed1W as Float32Array
    const b1 = this.entityEmbed1B as Float32Array
    const w2 = this.entityEmbed2W as Float32Array
    const b2 = this.entityEmbed2B as Float32Array
    const wq = this.entityQW as Float32Array
    const bq = this.entityQB as Float32Array
    const wk = this.entityKW as Float32Array
    const bk = this.entityKB as Float32Array
    const wv = this.entityVW as Float32Array
    const bv = this.entityVB as Float32Array
    const wo = this.entityOutW as Float32Array
    const bo = this.entityOutB as Float32Array
    const tokA = this.entityTokA
    const tokB = this.entityTokB
    const q = this.entityQ
    const scores = this.entityScores
    const probs = this.entityProbs
    const ctx = this.entityCtx

    // embed1 / embed2（F → H → H，ReLU）
    for (let t = 0; t < T; t++) {
      const xb = t * F
      const ob = t * H
      for (let j = 0; j < H; j++) {
        let acc = b1[j]
        const wb = j * F
        for (let k = 0; k < F; k++) acc += w1[wb + k] * entities[xb + k]
        tokA[ob + j] = RELU(acc)
      }
    }
    for (let t = 0; t < T; t++) {
      const ib = t * H
      for (let j = 0; j < H; j++) {
        let acc = b2[j]
        const wb = j * H
        for (let k = 0; k < H; k++) acc += w2[wb + k] * tokA[ib + k]
        tokB[ib + j] = RELU(acc)
      }
    }

    // q = Wq · hidden + bq
    for (let j = 0; j < H; j++) {
      let acc = bq[j]
      const wb = j * HH
      for (let i = 0; i < HH; i++) acc += wq[wb + i] * this.hidden[i]
      q[j] = acc
    }

    // scores = q·k / sqrt(H)；mask=0 ⇒ -1e9
    const invSqrt = 1 / Math.sqrt(H)
    let any = false
    for (let t = 0; t < T; t++) {
      if (mask[t] === 0) {
        scores[t] = -1e9
        continue
      }
      any = true
      const ib = t * H
      let dot = 0
      for (let j = 0; j < H; j++) {
        let kj = bk[j]
        const wb = j * H
        for (let k = 0; k < H; k++) kj += wk[wb + k] * tokB[ib + k]
        dot += q[j] * kj
      }
      scores[t] = dot * invSqrt
    }
    if (!any) return

    // softmax over tokens
    let max = -Infinity
    for (let t = 0; t < T; t++) if (scores[t] > max) max = scores[t]
    let sum = 0
    for (let t = 0; t < T; t++) {
      const e = Math.exp(scores[t] - max)
      probs[t] = e
      sum += e
    }
    const invSum = 1 / sum
    for (let t = 0; t < T; t++) probs[t] *= invSum

    // ctx = Σ prob_t · v_t
    ctx.fill(0)
    for (let t = 0; t < T; t++) {
      const a = probs[t]
      if (a === 0) continue
      const ib = t * H
      for (let j = 0; j < H; j++) {
        let vj = bv[j]
        const wb = j * H
        for (let k = 0; k < H; k++) vj += wv[wb + k] * tokB[ib + k]
        ctx[j] += a * vj
      }
    }

    // hidden += Wo · ctx + bo
    for (let o = 0; o < HH; o++) {
      let acc = bo[o]
      const wb = o * H
      for (let j = 0; j < H; j++) acc += wo[wb + j] * ctx[j]
      this.hidden[o] += acc
    }
  }

  /** 主干：stem + ConvMixer + GAP + fc → this.hidden（forward/intentForward 共用）。 */
  private features(obs: Uint8Array, scalars: Float32Array): void {
    const sp = this.board * this.board
    const h = this.h
    // v3: copy the weight's obs channels (`inCh`，v7 起随权重反推) then append the precomputed coords.
    const oc = this.inCh
    for (let i = 0; i < oc * sp; i++) this.in16[i] = obs[i]
    this.in16.set(this.coords, oc * sp)

    // 加速后端（rollout-eval-opt.plan.md §4）：native（共享库 + bun:ffi，rollout/eval 同
    // 引擎）→ wasm32 SIMD（conv/prebuilt/wasm/conv.wasm，DECISIONS §311）→ TS 原路径兜底。
    // 失败/架构不符 → false → TS 原路径（并记账，见 noteFeaturesTs）。
    const accelOk = this.h === 64 && this.d === 8 && runStudentFeatures(this as never)
    if (!accelOk) {
      noteFeaturesTs()
      // TS 原路径：conv/conv_ts.ts（conv.c 的 TS 孪生实现；写 bufA + pooled）。
      runStudentConvTs(this.tsConvView)
    }

    // fc: hidden = relu(fused · fcW^T + fcB)
    const fusedLen = h + this.scalarDim
    for (let o = 0; o < this.headHidden; o++) {
      let acc = this.fcB[o]
      const wb = o * fusedLen
      for (let i = 0; i < h; i++) acc += this.fcW[wb + i] * this.pooled[i]
      for (let i = 0; i < this.scalarDim; i++) acc += this.fcW[wb + h + i] * scalars[i]
      this.hidden[o] = RELU(acc)
    }
  }

  /** head = W · h + b ; W is [outDim, inDim] (PyTorch Linear layout). */
  private linear(
    h: Float32Array,
    w: Float32Array,
    b: Float32Array,
    out: Float32Array,
    outDim: number,
    inDim: number,
  ): void {
    for (let o = 0; o < outDim; o++) {
      let acc = b[o]
      const wb = o * inDim
      for (let i = 0; i < inDim; i++) acc += w[wb + i] * h[i]
      out[o] = acc
    }
  }
}

/** Parse a weights-JSON object into a ModelLike (BC or student by arch). */
export function buildModelFromJson(json: WeightsJson): ModelLike {
  const params: Record<string, Float32Array> = {}
  const shapes: Record<string, number[]> = {}
  for (const [name, param] of Object.entries(json.params)) {
    params[name] = b64ToF32(param.data)
    if (param.shape) shapes[name] = param.shape
  }
  const arch = json.arch ?? {}
  if (arch.kind === 'student' || arch.kind === 'option-low') {
    return new StudentModel(params, arch)
  }
  return new NNModel(params, shapes)
}

/** M4: intent 三头模型的推理面（intentForward + 三组 logits）。M8: + valueOut。 */
export interface IntentModelLike {
  intentForward(
    obs: Uint8Array,
    scalars: Float32Array,
    inject: Float32Array,
    entities?: Float32Array,
    entityMask?: Uint8Array,
  ): void
  readonly intentLogits: Float32Array // [intentDim]（现役 8；P′-4a option 线 6）
  readonly enemyLogits: Float32Array // [5]
  readonly anchorLogits: Float32Array // [16]
  readonly valueOut: Float32Array // [1] — value head over the hidden+inject (P1-5②)
  readonly intentDim: number
  readonly injectDim: number
  /** P′-5：entity token 架构（非 entity 权重为 false/0）。 */
  readonly hasEntity?: boolean
  readonly entityTokens?: number
  readonly entityFeatDim?: number
}

/** 解析 intent 权重 JSON（arch.kind === 'intent'）→ IntentModelLike。 */
export function buildIntentModelFromJson(json: WeightsJson): IntentModelLike {
  const params: Record<string, Float32Array> = {}
  for (const [name, param] of Object.entries(json.params)) {
    params[name] = b64ToF32(param.data)
  }
  const arch = json.arch ?? {}
  return new StudentModel(params, arch, true)
}

/** 从 JSON 文本解析 intent 模型。 */
export function buildIntentModelFromText(text: string): IntentModelLike {
  return buildIntentModelFromJson(JSON.parse(text) as WeightsJson)
}

/** P′-4c：option-conditioned 低层头推理面（`optionLowForward` + 24 logits / 1 value）。 */
export interface OptionLowModelLike extends ModelLike {
  optionLowForward(
    obs: Uint8Array,
    scalars: Float32Array,
    extra: Float32Array,
    context: Float32Array,
  ): void
  readonly optionLowLogits: Float32Array // [24]（hold2 × move4 × fire3）
  readonly optionLowValue: Float32Array // [1]
  readonly hasOptionLow: boolean
  readonly optionLowContextDim: number
  readonly optionLowActionDim: number
}

/** 解析 option-low 权重 JSON（arch.kind === 'option-low'）→ OptionLowModelLike。 */
export function buildOptionLowModelFromJson(json: WeightsJson): OptionLowModelLike {
  const params: Record<string, Float32Array> = {}
  for (const [name, param] of Object.entries(json.params)) {
    params[name] = b64ToF32(param.data)
  }
  const arch = json.arch ?? {}
  if (arch.kind !== 'option-low') {
    throw new Error(
      `buildOptionLowModelFromJson: arch.kind must be "option-low", got "${arch.kind}"`,
    )
  }
  return new StudentModel(params, arch)
}

/** 从 JSON 文本解析 option-low 模型。 */
export function buildOptionLowModelFromText(text: string): OptionLowModelLike {
  return buildOptionLowModelFromJson(JSON.parse(text) as WeightsJson)
}

/**
 * T7: goal 三头模型的推理面（goalForward + 热图/engage/value）。
 * valueOut 复用 StudentModel 的 137 宽 value 槽（BC goal checkpoints 无 value 头时读 0）。
 */
export interface GoalModelLike {
  goalForward(obs: Uint8Array, scalars: Float32Array, inject: Float32Array): void
  readonly goalHeatmap: Float32Array // [676] row-major r*26+c
  readonly engageLogits: Float32Array // [2]
  readonly valueOut: Float32Array // [1] — 137 宽 value 头（hiddenInject 消费）
}

/** 解析 goal 权重 JSON（arch.kind === 'goal'）→ GoalModelLike。 */
export function buildGoalModelFromJson(json: WeightsJson): GoalModelLike {
  const params: Record<string, Float32Array> = {}
  for (const [name, param] of Object.entries(json.params)) {
    params[name] = b64ToF32(param.data)
  }
  const arch = json.arch ?? {}
  if (arch.kind !== 'goal') {
    throw new Error(`buildGoalModelFromJson: arch.kind must be "goal", got "${arch.kind}"`)
  }
  return new StudentModel(params, arch as { h?: number; d?: number })
}

/** 从 JSON 文本解析 goal 模型。 */
export function buildGoalModelFromText(text: string): GoalModelLike {
  return buildGoalModelFromJson(JSON.parse(text) as WeightsJson)
}

/** Decode the base64 weights JSON text into a ModelLike. */
export function buildModelFromText(text: string): ModelLike {
  const json = JSON.parse(text) as WeightsJson
  return buildModelFromJson(json)
}

/**
 * conv-shape.ts —— conv 内核 **TS 侧形状契约**：BOARD（编译期）+ 从权重反推形状 + 尺寸助手。
 *
 * 2026-12-06 起 `in_ch`/`h`/`d` 是**运行期**参数（`conv_native.h::cf_shape`），所以本文件
 * 不再用常量去断言模型形状，而是**从权重数组反推**（与 `StudentModel` 对 `inCh`/`scalarDim`
 * 的既有做法同源）：
 *   h     = stemB.length
 *   d     = dwW.length
 *   in_ch = in16.length / SP
 * 然后交叉校验 stem/dw/pw/bufA/pooled 的长度一致。任何不一致 ⇒ 返回 null，调用方回落
 * 下一个后端 —— 宁可慢，也不静默算错。
 *
 * 唯一保留的编译期形状是 `BOARD`：它是 26×26 观测网格，不是网络超参；wasm 的 pw 内核
 * 依赖 `SP = BOARD²` 的常数 trip count 才能向量化（board 运行期化实测 wasm 2.5×，
 * 见 `docs/nn/conv-shape-runtime.md`）。
 *
 * `IN_CH/H/D/STEM_W` 是**生产默认形状**，只给工具/基准/测试的 dummy 模型用；
 * 生产路径不再依赖它们（真实模型一律走 `deriveConvShape`）。
 */

/** 棋盘边长（观测网格，编译期常量）。 */
export const BOARD = 26
/** CF_SP = BOARD²。 */
export const SP = BOARD * BOARD

/** 生产默认输入通道数（17 obs + 2 coord）；仅工具/测试默认值。 */
export const IN_CH = 19
/** 生产默认隐藏宽度；仅工具/测试默认值。 */
export const H = 64
/** 生产默认 ConvMixer 块数；仅工具/测试默认值。 */
export const D = 8
/** 生产默认 stem 权重长度 = IN_CH × H × 9；仅工具/测试默认值。 */
export const STEM_W = IN_CH * H * 9

/** 运行期形状（board 不在其中：它是编译期常量，内核会校验它）。 */
export interface ConvShape {
  inCh: number
  h: number
  d: number
}

/** `deriveConvShape` 需要的最小模型视图（生产模型与测试 dummy 都满足）。 */
export interface ConvShapeSource {
  in16: Float32Array
  stemW: Float32Array
  stemB: Float32Array
  dwW: Float32Array[]
  dwB: Float32Array[]
  pwW: Float32Array[]
  pwB: Float32Array[]
  pooled: Float32Array
  bufA: Float32Array
}

/**
 * 从权重/缓冲数组反推形状；任一处不自洽返回 null。
 *
 * 不做“猜一半”：所有长度必须互相闭合。这样旧权重（18ch）、坏权重、半初始化 buffer
 * 都会走回落，而不是让内核读到别的通道。
 */
export function deriveConvShape(m: ConvShapeSource): ConvShape | null {
  if (!m || !m.in16 || !m.stemW || !m.stemB || !m.pooled || !m.bufA) return null
  if (!Array.isArray(m.dwW) || !Array.isArray(m.dwB)) return null
  if (!Array.isArray(m.pwW) || !Array.isArray(m.pwB)) return null
  const h = m.stemB.length
  const d = m.dwW.length
  if (h <= 0 || d < 0) return null
  if (m.in16.length % SP !== 0) return null
  const inCh = m.in16.length / SP
  if (inCh <= 0) return null
  if (m.stemW.length !== inCh * h * 9) return null
  if (m.pooled.length !== h || m.bufA.length !== h * SP) return null
  if (m.dwB.length !== d || m.pwW.length !== d || m.pwB.length !== d) return null
  for (let i = 0; i < d; i++) {
    if (m.dwW[i]?.length !== h * 25) return null
    if (m.dwB[i]?.length !== h) return null
    if (m.pwW[i]?.length !== h * h) return null
    if (m.pwB[i]?.length !== h) return null
  }
  return { inCh, h, d }
}

/** 权重 blob 的 float 数（顺序见 `conv_native.h`；与 native/wasm 同一份拼法）。 */
export function blobFloats(s: ConvShape): number {
  return s.inCh * s.h * 9 + s.h + s.d * s.h * 25 + s.d * s.h + s.d * s.h * s.h + s.d * s.h
}

/** 内核工作区 float 数 = pad3 + pad5 + bufB（调用方分配一次，之后每 forward 复用）。 */
export function workspaceFloats(s: ConvShape): number {
  return (BOARD + 2) * (BOARD + 2) * s.inCh + (BOARD + 4) * (BOARD + 4) * s.h + s.h * SP
}

/** 传给 C 入口的 `cf_shape`（Int32Array 与 C struct 的 4 个 int 同布局）。 */
export function shapeCfg(s: ConvShape): Int32Array {
  return new Int32Array([BOARD, s.inCh, s.h, s.d])
}

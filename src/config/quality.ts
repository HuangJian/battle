import { PERF_MODE_RENDER_FPS } from '../constants'
import type { QualityMode } from '../types'

/**
 * 画质档位规格（数据行，非代码分支 —— AGENTS §2.4）。
 *
 * 三档画质的唯一来源：`hd`（高清）是新增档，`balanced`（均衡）与
 * `performance`（性能）即原来的两种模式。渲染层只读这份表：
 *  - `dprCap`       画布 backing store 的 devicePixelRatio 上限（1 = 锁 1）。
 *  - `pixelated`    CSS `image-rendering: pixelated`（最近邻放大，省 fill-rate）。
 *  - `lowQuality`   跳过纯装饰渲染（暗角 / 坦克投影，见 GameRendererCore）。
 *  - `renderFpsCap` canvas 重绘帧率上限（0 = 不封顶；性能档 30）。
 */

/** 三档画质的稳定顺序（UI 分段选择器按此顺序渲染）。 */
export const QUALITY_MODES: readonly QualityMode[] = ['hd', 'balanced', 'performance']

export interface QualitySpec {
  /**
   * devicePixelRatio 上限（≥1），是内存/带宽护栏而非清晰度目标。
   * 实际渲染 DPR = min(设备比 × CSS 显示倍率, dprCap)，其中 CSS 显示倍率
   * = 画布 CSS 边长 / FIELD（见 resolveRenderDpr）。高清档上限 5：4K 屏
   * （100%–200% 缩放、窗口最大化）需要的倍率约 4.3–5.0，5 可覆盖；更大屏幕
   * 触发上限后允许轻微上采样，属优雅降级。
   */
  dprCap: number
  /** 是否用 pixelated 最近邻放大（低 DPR 时更省电、更有复古味）。 */
  pixelated: boolean
  /** 是否跳过纯装饰渲染（暗角 + 坦克投影）。 */
  lowQuality: boolean
  /** canvas 重绘 FPS 上限，0 = 不封顶。 */
  renderFpsCap: number
}

export const QUALITY_SPECS: Record<QualityMode, QualitySpec> = {
  hd: { dprCap: 5, pixelated: false, lowQuality: false, renderFpsCap: 0 },
  balanced: { dprCap: 2, pixelated: false, lowQuality: false, renderFpsCap: 0 },
  performance: {
    dprCap: 1,
    pixelated: true,
    lowQuality: true,
    renderFpsCap: PERF_MODE_RENDER_FPS,
  },
}

/** 运行时窄化：任意值 → 合法 QualityMode（设置持久化修复用）。 */
export function isQualityMode(value: unknown): value is QualityMode {
  return value === 'hd' || value === 'balanced' || value === 'performance'
}

/**
 * 由画质档计算实际渲染 DPR。
 *
 * 关键：画布 backing store 必须覆盖「屏幕上的实际物理像素」，否则浏览器会
 * 把整张位图放大显示（CSS 尺寸 = 窗口内最大正方形，4K 下远大于逻辑 FIELD），
 * 表现为坦克/护罩边缘发虚。因此 DPR 不能只看 devicePixelRatio，还要乘上
 * CSS 显示倍率（画布 CSS 边长 / FIELD）：
 *
 *   dpr = clamp(设备物理比 × CSS 显示倍率, 1, 档位上限)
 *
 * 这样 backing ≥ 显示物理像素，合成器做 1:1 或降采样（锐利）；仅当档位上限
 * 被触发（超出内存护栏）才允许轻微上采样。SpriteCache / 地形缓存 / 精灵位图
 * 都按此密度预光栅化 —— 高清档在 4K 上即得到真正的 Retina 密度。
 *
 * @param cssScale 画布 CSS 边长 / FIELD；缺省 1（尚不知显示尺寸时按逻辑尺寸）。
 */
export function resolveRenderDpr(
  mode: QualityMode,
  devicePixelRatio: number,
  cssScale = 1,
): number {
  const ratio = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const scale = Number.isFinite(cssScale) && cssScale > 0 ? cssScale : 1
  return Math.min(Math.max(ratio * scale, 1), QUALITY_SPECS[mode].dprCap)
}

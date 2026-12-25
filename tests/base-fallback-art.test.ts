import { describe, it, expect } from 'bun:test'
import { createCanvas } from '@napi-rs/canvas'
import { SpriteArtist } from '../src/presentation/renderer/SpriteArtist'
import { MODERN_RETRO_THEME } from '../src/config/theme'

/**
 * 基地「程序化兜底」剪影回归（用户报告：页面初次加载时基地右下角残缺）。
 *
 * SVG（base.svg）未就绪时 SpriteArtistTerrain.drawBase 会退到程序化画法。
 * 旧版只画了左翼翼面，右下象限空着 —— 在兜底帧上看起来就是基地缺了一角。
 * 这里用真实 Skia 画布（@napi-rs/canvas）画一次兜底基地，采样四个象限，
 * 钉住「左右下翼都存在」。
 */
describe('基地程序化兜底剪影（右下角不残缺）', () => {
  const X = 16
  const Y = 16
  const SIZE = 32

  function renderFallbackBase() {
    const cv = createCanvas(64, 64)
    const ctx = cv.getContext('2d') as unknown as CanvasRenderingContext2D
    // 平坦底色，模拟地形缓存里的空地层
    ctx.fillStyle = '#e8e2d4'
    ctx.fillRect(0, 0, 64, 64)
    const artist = new SpriteArtist(ctx, MODERN_RETRO_THEME)
    artist.skipSvg = true // 强制走程序化兜底
    artist.drawBase(X, Y, SIZE, false, 0)
    return ctx.getImageData(0, 0, 64, 64).data
  }

  /** 取像素 [r,g,b]。 */
  function px(data: Uint8ClampedArray, x: number, y: number): [number, number, number] {
    const i = (y * 64 + x) * 4
    return [data[i], data[i + 1], data[i + 2]]
  }

  /** 与底色的距离。 */
  function dist(a: [number, number, number], b: [number, number, number]): number {
    return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])
  }

  it('左下翼与右下翼都被画出（不再只有左半）', () => {
    const data = renderFallbackBase()
    const bg: [number, number, number] = [232, 226, 212]
    // 两翼在 y≈0.6s 处的横截面：左 [0.25s, 0.5s]、右 [0.5s, 0.75s]。
    const left = px(data, X + Math.round(SIZE * 0.35), Y + Math.round(SIZE * 0.6))
    const right = px(data, X + Math.round(SIZE * 0.65), Y + Math.round(SIZE * 0.6))

    // 两侧都明显不是底色（旧版右采样点会命中底色 → 判定残缺）。
    expect(dist(left, bg)).toBeGreaterThan(40)
    expect(dist(right, bg)).toBeGreaterThan(40)
    // 都是蓝水晶（蓝通道显著高于红通道）。
    expect(left[2]).toBeGreaterThan(left[0] + 20)
    expect(right[2]).toBeGreaterThan(right[0] + 20)
  })

  it('顶部菱形完整（上左/上右对称）', () => {
    const data = renderFallbackBase()
    const bg: [number, number, number] = [232, 226, 212]
    const topL = px(data, X + Math.round(SIZE * 0.4), Y + Math.round(SIZE * 0.3))
    const topR = px(data, X + Math.round(SIZE * 0.6), Y + Math.round(SIZE * 0.3))
    expect(dist(topL, bg)).toBeGreaterThan(40)
    expect(dist(topR, bg)).toBeGreaterThan(40)
  })
})

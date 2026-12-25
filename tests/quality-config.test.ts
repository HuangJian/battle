import { describe, it, expect } from 'bun:test'
import {
  QUALITY_MODES,
  QUALITY_SPECS,
  isQualityMode,
  resolveRenderDpr,
} from '../src/config/quality'
import { PERF_MODE_RENDER_FPS } from '../src/constants'

// 三档画质的规格表是渲染层与设置层的唯一契约（AGENTS §2.4）。这里锁死
// 「均衡 = 原非性能模式」「性能 = 原性能模式」的等价关系，并验证高清档的
// Retina 密度目标。

describe('quality tiers', () => {
  it('exposes exactly 高清 / 均衡 / 性能 in selector order', () => {
    expect(QUALITY_MODES).toEqual(['hd', 'balanced', 'performance'])
  })

  it('均衡 reproduces the former default (non-performance) mode', () => {
    const spec = QUALITY_SPECS.balanced
    expect(spec.dprCap).toBe(2)
    expect(spec.pixelated).toBe(false)
    expect(spec.lowQuality).toBe(false)
    expect(spec.renderFpsCap).toBe(0)
  })

  it('性能 reproduces the former Performance Mode', () => {
    const spec = QUALITY_SPECS.performance
    expect(spec.dprCap).toBe(1)
    expect(spec.pixelated).toBe(true)
    expect(spec.lowQuality).toBe(true)
    expect(spec.renderFpsCap).toBe(PERF_MODE_RENDER_FPS)
  })

  it('高清 targets Retina density: display-matched DPR up to a 5× guardrail', () => {
    const spec = QUALITY_SPECS.hd
    expect(spec.dprCap).toBe(5)
    expect(spec.pixelated).toBe(false)
    expect(spec.lowQuality).toBe(false)
    expect(spec.renderFpsCap).toBe(0)

    expect(resolveRenderDpr('hd', 2)).toBe(2)
    expect(resolveRenderDpr('hd', 3)).toBe(3)
    expect(resolveRenderDpr('hd', 5)).toBe(5)
    // Beyond the guardrail (8K / very large windows): clamp, slight upscale.
    expect(resolveRenderDpr('hd', 6)).toBe(5)
  })

  it('resolveRenderDpr multiplies by CSS display scale so backing covers screen pixels', () => {
    // 4K @150%（CSS 视口 ~1190px 高）→ 显示倍率 ≈ 2.86，所需物理倍率 ≈ 4.3。
    expect(resolveRenderDpr('hd', 1.5, 2.86)).toBeCloseTo(4.29, 5)
    // 1080p 非 Retina：逻辑 field 被放大到 ~800 CSS px → dpr 1.92（而非 1）。
    expect(resolveRenderDpr('hd', 1, 800 / 416)).toBeCloseTo(1.923, 3)
    // 均衡档仍受上限 2 约束；性能档恒为 1。
    expect(resolveRenderDpr('balanced', 1.5, 2.86)).toBe(2)
    expect(resolveRenderDpr('performance', 1.5, 2.86)).toBe(1)
    // 显示倍率缺省（尚不知布局）时退化为设备比本身。
    expect(resolveRenderDpr('hd', 2)).toBe(2)
  })

  it('resolveRenderDpr caps by tier and never drops below 1', () => {
    expect(resolveRenderDpr('balanced', 3)).toBe(2)
    expect(resolveRenderDpr('performance', 3)).toBe(1)
    expect(resolveRenderDpr('hd', 1)).toBe(1)
    // Defensive: NaN / 0 / negative device ratios and scales fall back to 1.
    expect(resolveRenderDpr('hd', Number.NaN)).toBe(1)
    expect(resolveRenderDpr('hd', 0)).toBe(1)
    expect(resolveRenderDpr('hd', -2)).toBe(1)
    expect(resolveRenderDpr('hd', 2, Number.NaN)).toBe(2)
    expect(resolveRenderDpr('hd', 2, 0)).toBe(2)
    expect(resolveRenderDpr('hd', 2, -3)).toBe(2)
  })

  it('isQualityMode narrows only the three legal keys', () => {
    for (const ok of ['hd', 'balanced', 'performance']) expect(isQualityMode(ok)).toBe(true)
    for (const bad of ['ultra', '', null, 1, {}, true]) expect(isQualityMode(bad)).toBe(false)
  })
})

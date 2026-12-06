/**
 * Rewind pickup visual regression guard.
 *
 * `rewind` was the last PowerUpType without a registered SVG, so it fell
 * through to the generic blue-pentagon + cream-dot fallback. This pins its
 * dedicated art, registration, and headless-test harness coverage.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

describe('Rewind pickup sprite (item_rewind.svg)', () => {
  it('ships dedicated art and is registered in both sprite tables', () => {
    const svg = read('../src/assets/sprites/item_rewind.svg')
    expect(svg).toContain('viewBox="0 0 96 96"')
    expect(svg).toContain('M48 6 L87.95 35.02') // shared pentagon badge frame
    expect(svg).toContain('id="irglass"') // hourglass
    expect(svg).toContain('M30 55 A19 19 0 0 1 63 42') // rewind arrow

    const registry = read('../src/assets/sprites/index.ts')
    expect(registry).toContain("'item.rewind': item_rewind")
    const harness = read('../tools/perf/headless-canvas.ts')
    expect(harness).toContain("'item.rewind': 'item_rewind.svg'")
  })

  it('does not reuse EMP or mine visual markers', () => {
    const svg = read('../src/assets/sprites/item_rewind.svg')
    expect(read('../src/assets/sprites/item_emp.svg')).toContain('id="iesig"')
    expect(read('../src/assets/sprites/item_mine.svg')).toContain('id="imwarn"')
    expect(svg).not.toContain('id="iesig"')
    expect(svg).not.toContain('M29 73 L67 35') // EMP silence slash
    expect(svg).not.toContain('id="imwarn"')
  })
})

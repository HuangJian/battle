/**
 * EMP pickup visual regression guard.
 *
 * `emp` was one of the two PowerUpTypes with no registered SVG, so it fell
 * through to the generic blue-pentagon + cream-dot fallback and was
 * indistinguishable from any other unmapped item. This pins the dedicated
 * art, its registration, and its headless-test harness coverage.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

describe('EMP pickup sprite (item_emp.svg)', () => {
  it('ships dedicated art and is registered in both sprite tables', () => {
    const svg = read('../src/assets/sprites/item_emp.svg')
    expect(svg).toContain('viewBox="0 0 96 96"')
    expect(svg).toContain('M48 6 L87.95 35.02') // shared pentagon badge frame
    expect(svg).toContain('id="iesig"') // cyan signal arcs
    expect(svg).toContain('M29 73 L67 35') // red silence slash

    const registry = read('../src/assets/sprites/index.ts')
    expect(registry).toContain("'item.emp': item_emp")
    const harness = read('../tools/perf/headless-canvas.ts')
    expect(harness).toContain("'item.emp': 'item_emp.svg'")
  })

  it('does not reuse the bomb sphere or the mine warning triangle', () => {
    const svg = read('../src/assets/sprites/item_emp.svg')
    expect(read('../src/assets/sprites/item_bomb.svg')).toContain('ibsph')
    expect(read('../src/assets/sprites/item_mine.svg')).toContain('id="imwarn"')
    expect(svg).not.toContain('ibsph')
    expect(svg).not.toContain('id="imwarn"')
  })
})

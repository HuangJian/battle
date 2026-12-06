/**
 * Mine visual regression guards.
 *
 * The mine power-up used to have no dedicated art, and placed mines were
 * never painted at all — the World.mines channel existed only in simulation.
 * These tests pin all three visual links: pickup SVG, placed-mine draw call,
 * and the on-demand render signature that gates repaints.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { World } from '../src/game/World'
import type { Mine } from '../src/types'
import { EntityRenderSlice } from '../src/presentation/renderer/GameRendererEntities'
import { PresentationLayer } from '../src/presentation/PresentationLayer'

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const BASE_MINE: Mine = { id: 1, x: 16, y: 32, w: 16, h: 16, armTimer: 500, alive: true }

describe('mine visuals', () => {
  it('ships a dedicated pickup SVG and a field SVG, both registered', () => {
    const item = read('../src/assets/sprites/item_mine.svg')
    const field = read('../src/assets/sprites/mine.svg')
    const bomb = read('../src/assets/sprites/item_bomb.svg')
    expect(item).toContain('viewBox="0 0 96 96"')
    expect(item).toContain('M48 6 L87.95 35.02') // shared pentagon badge frame
    // Distinct from the bomb: no fuse/spark, no smooth sphere — a spiked
    // hexagonal plate with a red warning triangle instead.
    expect(item).toContain('id="imwarn"')
    expect(bomb).toContain('transform="rotate(18 48 31)"') // bomb fuse
    expect(bomb).toContain('ibsph') // bomb sphere gradient
    expect(item).not.toContain('transform="rotate(18 48 31)"')
    expect(item).not.toContain('ibsph')
    // Ghostly field art: translucent shell + dashed aura/spikes.
    expect(field).toContain('viewBox="0 0 96 96"')
    expect(field).toContain('stroke-dasharray')
    expect(field).toContain('stop-opacity="0.24"')

    const registry = read('../src/assets/sprites/index.ts')
    expect(registry).toContain("'item.mine': item_mine")
    expect(registry).toContain('mine, // placed mine on the field')
  })

  it('paints mines above the forest canopy (and ships them to the headless harness)', () => {
    const core = read('../src/presentation/renderer/GameRendererCore.ts')
    const forestAt = core.indexOf('blitForest()')
    expect(forestAt).toBeGreaterThan(core.indexOf('renderPowerUps(world)'))
    // Regression: a mine on a forest tile was invisible when drawn under the
    // canopy — the exact "界面效果没有变化" symptom.
    expect(core.indexOf('renderMines(world)')).toBeGreaterThan(forestAt)

    const harness = read('../tools/perf/headless-canvas.ts')
    expect(harness).toContain("'item.mine': 'item_mine.svg'")
    expect(harness).toContain("mine: 'mine.svg'")
  })

  it('draws live placed mines only, with the arming state', () => {
    const calls: Array<{ x: number; y: number; size: number; armed: boolean; frame: number }> = []
    const r = {
      artist: {
        drawMine: (x: number, y: number, size: number, armed: boolean, frame: number) =>
          calls.push({ x, y, size, armed, frame }),
      },
    }
    const slice = new EntityRenderSlice(r as never)
    const world = {
      frame: 0,
      mines: [
        BASE_MINE,
        { ...BASE_MINE, id: 2, x: 48, y: 64, armTimer: 0 },
        { ...BASE_MINE, id: 3, x: 80, y: 80, alive: false },
      ],
    } as unknown as World

    slice.renderMines(world)
    expect(calls).toEqual([
      { x: 16, y: 32, size: 16, armed: true, frame: 0 },
      { x: 48, y: 64, size: 16, armed: false, frame: 0 },
    ])
  })

  it('folds mines into the on-demand render signature', () => {
    const layer = Object.create(PresentationLayer.prototype) as unknown as {
      camera: { getOffset: () => { x: number; y: number } }
      computeSceneSig(world: World): number
    }
    layer.camera = { getOffset: () => ({ x: 0, y: 0 }) }
    const sig = (mines: Mine[], frame = 0): number =>
      layer.computeSceneSig({
        frame,
        bullets: [],
        allTanks: [],
        powerUps: [],
        mines,
      } as unknown as World)

    const empty = sig([])
    const armed = sig([BASE_MINE])
    const live = sig([{ ...BASE_MINE, armTimer: 0 }])
    expect(armed).not.toBe(empty)
    expect(live).not.toBe(armed)
    // Live mines pulse — the phase must reach the signature or repaint freezes.
    expect(sig([{ ...BASE_MINE, armTimer: 0 }], 12)).not.toBe(live)
  })
})

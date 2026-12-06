/**
 * Boat status overlay + render-signature regression guards.
 *
 * The boat buff had no visible state on the tank (unlike shield), and the
 * on-demand render signature ignored `boatTimer` — even if an overlay were
 * added, an idle scene would never repaint it.
 */
import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { World } from '../src/game/World'
import type { Tank } from '../src/types'
import { EntityRenderSlice } from '../src/presentation/renderer/GameRendererEntities'
import { PresentationLayer } from '../src/presentation/PresentationLayer'

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')

const mkTank = (id: number, boatTimer: number): Tank =>
  ({
    id,
    alive: true,
    x: 0,
    y: 0,
    w: 16,
    h: 16,
    dir: 'up',
    level: 0,
    hp: 100,
    maxHp: 100,
    moving: false,
    boatTimer,
    allegiance: 'player',
    isPlayer: true,
  }) as unknown as Tank

describe('boat status overlay', () => {
  it('ships an fx.boat sprite registered in both sprite tables', () => {
    const svg = read('../src/assets/sprites/fx_boat.svg')
    expect(svg).toContain('viewBox="0 0 96 96"')
    expect(read('../src/assets/sprites/index.ts')).toContain("'fx.boat': fx_boat")
    expect(read('../tools/perf/headless-canvas.ts')).toContain("'fx.boat': 'fx_boat.svg'")
  })

  it('uses a warm boat palette that cannot be read as the blue shield', () => {
    const boat = read('../src/assets/sprites/fx_boat.svg')
    const shield = read('../src/assets/sprites/fx_shield.svg')
    const channels = (svg: string): [number, number, number][] =>
      (svg.match(/#[\da-fA-F]{6}/g) ?? []).map((hex) => [
        parseInt(hex.slice(1, 3), 16),
        parseInt(hex.slice(3, 5), 16),
        parseInt(hex.slice(5, 7), 16),
      ])
    const boatColors = channels(boat)
    const shieldColors = channels(shield)
    expect(boatColors.length).toBeGreaterThan(0)
    // Boat = warm (R > B), shield = cold (B > R): no shared hex, no shared hue.
    expect(boatColors.every(([r, , b]) => r > b)).toBe(true)
    expect(boatColors.some(([, , b]) => b < 0x80)).toBe(true)
    expect(shieldColors.every(([r, , b]) => b > r)).toBe(true)
    expect(read('../src/presentation/renderer/SpriteArtistEffects.ts')).toContain(
      'rgba(255,166,61,0.9)',
    )
  })

  it('draws the overlay only for tanks with boatTimer > 0', () => {
    const calls: unknown[][] = []
    const artist = new Proxy(
      {},
      {
        get:
          (_target, prop) =>
          (...args: unknown[]) => {
            if (prop === 'drawBoat') calls.push(args)
          },
      },
    )
    const r = { ctx: {}, artist, animations: { get: () => null, getFrame: () => 0 } }
    const slice = new EntityRenderSlice(r as never)
    const t1 = mkTank(1, 5000)
    const t2 = mkTank(2, 0)
    const world = { frame: 0, player: t1, player2: null } as unknown as World

    slice.renderTanks(world, [t1, t2])

    expect(calls).toEqual([[0, 0, 16]])
  })

  it('folds boatTimer into the on-demand render signature', () => {
    const layer = Object.create(PresentationLayer.prototype) as unknown as {
      camera: { getOffset: () => { x: number; y: number } }
      computeSceneSig(world: World): number
    }
    layer.camera = { getOffset: () => ({ x: 0, y: 0 }) }
    const sig = (boatTimer: number): number =>
      layer.computeSceneSig({
        frame: 0,
        bullets: [],
        powerUps: [],
        mines: [],
        allTanks: [mkTank(1, boatTimer)],
      } as unknown as World)

    expect(sig(5000)).not.toBe(sig(0))
  })
})

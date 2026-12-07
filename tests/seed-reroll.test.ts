import { describe, expect, it } from 'bun:test'
import { RNG } from '../src/utils/RNG'
import { seedWorld } from './helpers'

/**
 * Per-run seed rolling (World.rerollSeed).
 *
 * Browser runs used to inherit the seed rolled once in the World constructor,
 * so every replay in a page session carried the same `seed<…>` label. The UI
 * start paths now call `rerollSeed()` before `startGame()`; `startGame()`
 * itself stays seed-neutral because headless harnesses pre-seed `world.rng`
 * and must remain reproducible.
 */
describe('World.rerollSeed — one fresh seed per UI run', () => {
  it('replaces the seed and restarts the RNG stream from it', () => {
    const world = seedWorld(42)
    world.seed = 42

    world.rerollSeed(1_700_000_000_000)

    expect(world.seed).not.toBe(42)
    const expected = new RNG(world.seed)
    expect(world.rng.next()).toBe(expected.next())
    expect(world.rng.next()).toBe(expected.next())
  })

  it('keeps back-to-back rolls in the same millisecond distinct', () => {
    const world = seedWorld(1)
    world.seed = 1

    world.rerollSeed(1_700_000_000_000)
    const first = world.seed
    world.rerollSeed(1_700_000_000_000)

    expect(world.seed).not.toBe(first)
  })

  it('startGame alone does NOT reroll — headless harnesses seed the RNG themselves', () => {
    const world = seedWorld(42)
    const before = world.seed

    world.startGame('classic', 'modern', 0)

    expect(world.seed).toBe(before)
  })
})

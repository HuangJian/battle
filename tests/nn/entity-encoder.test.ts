/**
 * P′-5 entity token 编码器契约。
 *
 * 断言：
 *   · token 预算 ≤24，槽位/特征布局与 schema 常量一致；
 *   · 纯 World 读、确定性（同一世界两次 encode 逐字节一致）；
 *   · 有基地/活敌时对应槽 mask=1，缺席槽 mask=0；
 *   · 所有特征有限，相对坐标 ∈ [-1,1]。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import { ObsEncoder, ENTITY_FEAT_DIM, ENTITY_TOKENS } from '../../src/nn/obs-encoder'
import type { InputLike } from '../../src/game/Input'
import type { Direction } from '../../src/constants'

const NOOP_INPUT: InputLike = {
  getMoveDirection: (): Direction | null => null,
  isFiring: () => false,
  wasItemPressed: () => false,
  endFrame: () => {},
  reset: () => {},
}

function makeWorld(seed: number): World {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? START_LIVES
  world.loadStageData(STAGES[9], 9)
  return world
}

describe('P′-5 entity token encoder', () => {
  it('预算与布局：17 槽 × 16 维（≤24 token）', () => {
    expect(ENTITY_TOKENS).toBe(17)
    expect(ENTITY_TOKENS).toBeLessThanOrEqual(24)
    expect(ENTITY_FEAT_DIM).toBe(16)
  })

  it('同一世界两次 encode 逐字节一致；槽位 mask 自洽', () => {
    const world = makeWorld(20261130)
    const sim = new Simulation(world, NOOP_INPUT)
    for (let t = 0; t < 180; t++) sim.tick()

    const enc = new ObsEncoder()
    enc.encode(world)
    const a = enc.entities.slice()
    const ma = enc.entityMask.slice()
    enc.encode(world)
    expect(enc.entities).toEqual(a)
    expect(enc.entityMask).toEqual(ma)

    // base 槽恒在（stage 9 有基地）；活敌生成后至少一个敌槽。
    expect(ma[0]).toBe(1)
    const enemySlots = ma.slice(1, 5).reduce((x, y) => x + y, 0)
    expect(enemySlots).toBeGreaterThan(0)
    // 未使用的槽 mask=0 且特征全 0（padding 不得夹带幽灵值）。
    for (let s = 0; s < ENTITY_TOKENS; s++) {
      if (ma[s] === 1) continue
      for (let k = 0; k < ENTITY_FEAT_DIM; k++)
        expect(enc.entities[s * ENTITY_FEAT_DIM + k]).toBe(0)
    }
  })

  it('特征有限且相对坐标在 [-1,1]', () => {
    const world = makeWorld(20261131)
    const sim = new Simulation(world, NOOP_INPUT)
    for (let t = 0; t < 600; t++) sim.tick()
    const enc = new ObsEncoder()
    enc.encode(world)
    for (let s = 0; s < ENTITY_TOKENS; s++) {
      if (enc.entityMask[s] === 0) continue
      for (let k = 0; k < ENTITY_FEAT_DIM; k++) {
        const v = enc.entities[s * ENTITY_FEAT_DIM + k]
        expect(Number.isFinite(v)).toBe(true)
      }
      const dx = enc.entities[s * ENTITY_FEAT_DIM + 5]
      const dy = enc.entities[s * ENTITY_FEAT_DIM + 6]
      expect(dx).toBeGreaterThanOrEqual(-1)
      expect(dx).toBeLessThanOrEqual(1)
      expect(dy).toBeGreaterThanOrEqual(-1)
      expect(dy).toBeLessThanOrEqual(1)
    }
  })
})

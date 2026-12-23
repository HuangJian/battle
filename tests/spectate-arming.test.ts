import { describe, it, expect } from 'bun:test'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { ensureDualSpectate, type SpectateInputs } from '../src/game/spectateArming'
import type { InputLike } from '../src/game/Input'
import type { Direction } from '../src/constants'

/**
 * 督战双玩家装配（ensureDualSpectate）的无头验证。
 *
 * 这是后台演示（attract）的第一步：装配错了，演示就会变成「没人开车」或
 * 「第一拍还是人类输入」。调用点 Game/AttractController 是 DOM 绑定的，所以
 * 决策被抽成纯函数（src/game/spectateArming.ts），这里用真实 World +
 * Simulation 直接钉时序。
 */

class IdleInput implements InputLike {
  getMoveDirection(): Direction | null {
    return null
  }
  isFiring(): boolean {
    return false
  }
  wasItemPressed(): boolean {
    return false
  }
  endFrame(): void {}
  reset(): void {}
}

interface Harness {
  world: World
  sim: Simulation
  inputs: SpectateInputs
  audio: { player2Id: number | null }
  spawnCount: number
  wireCount: number
}

/** 造一个真实 World + Simulation，配一套可观察的装配上下文。 */
function harness(): Harness {
  const world = new World()
  const idle = new IdleInput()
  const sim = new Simulation(world, idle)
  const h: Harness = {
    world,
    sim,
    inputs: { ruleInput: null, ruleInput2: null, autoFireInput: null },
    audio: { player2Id: null },
    spawnCount: 0,
    wireCount: 0,
  }
  return h
}

/** 用真实回调跑一次生产同款的装配。 */
function arm(h: Harness): void {
  ensureDualSpectate({
    world: h.world,
    simulation: h.sim,
    inputs: h.inputs,
    audio: h.audio,
    enablePlayer2: () => {
      h.spawnCount++
      h.world.enablePlayer2()
    },
    wire: () => {
      h.wireCount++
      h.sim.input = h.inputs.ruleInput ?? new IdleInput()
      h.sim.input2 = h.inputs.ruleInput2
    },
  })
}

describe('ensureDualSpectate（督战双玩家装配）', () => {
  it('菜单态（无玩家）也能装配：建两个 Rule AI、立标志、补出 P2（与 Control Center 菜单臂展同口径）', () => {
    const h = harness()
    arm(h)
    expect(h.world.spectate).toBe(true)
    expect(h.world.spectateDual).toBe(true)
    expect(h.inputs.ruleInput).not.toBeNull()
    expect(h.inputs.ruleInput2).not.toBeNull()
    // 与既有 enableSpectateDual 一致：菜单里臂展也会把 P2 生成出来。
    expect(h.spawnCount).toBe(1)
    expect(h.world.player2).not.toBeNull()
    const p1 = h.inputs.ruleInput!
    const p2 = h.inputs.ruleInput2!
    expect(h.sim.input).toBe(p1)
    expect(h.sim.input2).toBe(p2)
  })

  it('startGame 清掉即时标志后，再装一次能把 AI 重新立起来（第一拍即 AI 开车）', () => {
    const h = harness()
    h.world.startGame('classic', 'modern', 0)
    expect(h.world.spectate).toBe(false) // World.startGame 的既有语义
    arm(h)
    expect(h.world.spectate).toBe(true)
    expect(h.world.spectateDual).toBe(true)
    expect(h.world.player).not.toBeNull()
    expect(h.world.player2).not.toBeNull()
    expect(h.inputs.ruleInput).not.toBeNull()
    expect(h.inputs.ruleInput2).not.toBeNull()
    const p1 = h.inputs.ruleInput!
    const p2 = h.inputs.ruleInput2!
    expect(h.sim.input).toBe(p1)
    expect(h.sim.input2).toBe(p2)

    // 真的能跑：600 拍无异常，帧数推进，两车仍在场上。
    for (let i = 0; i < 600; i++) h.sim.tick()
    expect(h.world.frame).toBe(600)
    expect(h.world.player2).not.toBeNull()
  })

  it('重复调用幂等：已就位时不再重建输入、不再重复生成 P2', () => {
    const h = harness()
    h.world.startGame('classic', 'modern', 0)
    arm(h)
    const p1 = h.inputs.ruleInput
    const p2 = h.inputs.ruleInput2
    const spawns = h.spawnCount
    arm(h)
    arm(h)
    expect(h.inputs.ruleInput).toBe(p1)
    expect(h.inputs.ruleInput2).toBe(p2)
    expect(h.spawnCount).toBe(spawns)
  })

  it('先装再开局再装（attract 的真实顺序）也成立', () => {
    const h = harness()
    arm(h) // startGame 之前
    h.world.startGame('classic', 'modern', 0)
    arm(h) // startGame 之后
    expect(h.world.spectate).toBe(true)
    expect(h.world.spectateDual).toBe(true)
    expect(h.world.player2).not.toBeNull()
    for (let i = 0; i < 300; i++) h.sim.tick()
    expect(h.world.frame).toBe(300)
  })
})

/**
 * goal-threat-step.test.ts — 「提前规避」契约（用户 2026-12-10 纠偏）。
 *
 * 钉三件事：
 *   ① 路径首步的**落点**与敌弹时间对齐时，执行器**换一步走**（不是停住、也不是直撞）；
 *   ② `threatStep:false`（配对旧臂）保持直走；
 *   ③ 没有威胁时完全不影响原路径方向。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, seedWorld } from '../helpers'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { GoalController, GOAL_NAVIGATE } from '../../src/nn/goal-controller'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9903, name: 'Threat Step Arena', tiles, enemies: [] }
}

/** 玩家站 (col,row)，目标在其正上方 `dist` 格 ⇒ 路径首步 = up。 */
function makeWorld(col = 6, row = 10, dist = 5): World {
  const world = seedWorld(21)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  // 留一个敌人在账上（否则 enemiesTotal=0 会当场判 stageclear、控制器停机），但不排队生成。
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = col * CELL
  p.y = row * CELL
  p.dir = 'up'
  p.nextFireInterval = 400
  p.lastFire = -9999
  void dist
  return world
}

/** 在玩家正上方放一发向下飞的敌弹，令其「到达下一格」的时间≈玩家迈一步的时间。 */
function shellAboveNextCell(world: World): void {
  const p = world.player!
  const pcx = p.x + p.w / 2
  // 下一格（row-1）的中心 y；子弹从 4 格外飞下来，约 15~16 拍到。
  const targetY = p.y - CELL + CELL / 2
  const speed = 4.2
  const d = 4 * CELL
  world.bullets.push({
    alive: true,
    x: pcx - 3,
    y: targetY - d - 3,
    w: 6,
    h: 6,
    dir: 'down',
    allegiance: 'enemy',
    speed,
    isPlayer: false,
    owner: 'enemy',
    tileHits: 0,
    pierce: 0,
  } as never)
}

function run(
  world: World,
  opts: { threatStep?: boolean },
  ticks = 3,
): { dirs: (string | null)[]; controller: GoalController } {
  const controller = new GoalController(world, opts)
  controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: 5 * 25 + 6 }])
  const sim = new Simulation(world, controller)
  const dirs: (string | null)[] = []
  for (let t = 0; t < ticks; t++) {
    sim.tick()
    controller.endFrame()
    dirs.push(controller.getMoveDirection())
  }
  return { dirs, controller }
}

describe('goal 提前规避（落点有炮弹就换一步走）', () => {
  it('落点有炮弹 ⇒ 不朝炮弹迈步（换方向，而非停住）', () => {
    const world = makeWorld()
    shellAboveNextCell(world)
    const { dirs } = run(world, {})
    expect(dirs[0]).not.toBe('up')
    expect(dirs[0]).not.toBeNull() // 不停住
  })

  it('threatStep:false（配对旧臂）⇒ 直走', () => {
    const world = makeWorld()
    shellAboveNextCell(world)
    const { dirs } = run(world, { threatStep: false })
    expect(dirs[0]).toBe('up')
  })

  it('没有威胁 ⇒ 照常朝目标走', () => {
    const world = makeWorld()
    const { dirs } = run(world, {})
    expect(dirs[0]).toBe('up')
  })
})

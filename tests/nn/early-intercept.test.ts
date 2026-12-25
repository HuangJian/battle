/**
 * early-intercept.test.ts — 「无 DEFEND + 玩家已在基地带 + 车正朝基地列横移」⇒ 提前进 DEFEND+HUNT。
 *
 * 依据 x202 g154：人类在 row 18–20 中就把它打死（k=380 kill 13→14），规则等它下到底行（row 23+）
 * 才认，接触时只剩 ~2 个开火槽（每发 50 拍）。三道门缺一条就不生效。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import type { StageData } from '../../src/types'
import { GOAL_DEFEND, GOAL_HUNT } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { RING_CELLS } from '../../src/utils/base-ring'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9908, name: 'early intercept', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(29)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  for (const c of RING_CELLS) world.tileMap.grid[c.row]![c.col] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 10
  world.enemiesRemaining = 10 // 非终局期：测普通目标层的提前拦截
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

function goalsOf(w: World) {
  return inferGoals(w, { pickupRadius: 0, shoot: false, defendDist: 8 })
}

describe('提前拦截：无 DEFEND + 玩家在基地带 + 朝基地列横移', () => {
  it('三条件齐 ⇒ DEFEND 出现，主 HUNT 指向它', () => {
    const w = makeWorld()
    positionPlayer(w, 16, 19, 'left')
    const e = placeEnemy(w, 20, 19, 'basic', 'left')
    const goals = goalsOf(w)
    expect(goals.map((g) => g.type)).toContain(GOAL_DEFEND)
    expect(goals.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(e.id)
  })

  it('玩家不在基地带（row < 18）⇒ 不提前', () => {
    const w = makeWorld()
    positionPlayer(w, 16, 10, 'left')
    placeEnemy(w, 20, 19, 'basic', 'left')
    expect(goalsOf(w).map((g) => g.type)).not.toContain(GOAL_DEFEND)
  })

  it('背对基地（朝东）⇒ 不提前', () => {
    const w = makeWorld()
    positionPlayer(w, 16, 19, 'left')
    placeEnemy(w, 20, 19, 'basic', 'right')
    expect(goalsOf(w).map((g) => g.type)).not.toContain(GOAL_DEFEND)
  })

  it('那一行被砖堵住（开不过去）⇒ 不提前', () => {
    const w = makeWorld()
    positionPlayer(w, 16, 19, 'left')
    placeEnemy(w, 20, 19, 'basic', 'left')
    w.tileMap.grid[19]![15] = 'brick'
    expect(goalsOf(w).map((g) => g.type)).not.toContain(GOAL_DEFEND)
  })

  it('横向太远（>10 列）⇒ 不提前', () => {
    const w = makeWorld()
    positionPlayer(w, 16, 19, 'left')
    placeEnemy(w, BASE_POS.col + 11, 19, 'basic', 'left')
    expect(goalsOf(w).map((g) => g.type)).not.toContain(GOAL_DEFEND)
  })
})

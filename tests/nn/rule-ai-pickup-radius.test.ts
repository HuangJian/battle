/**
 * rule-ai-pickup-radius.test.ts — 2026-12-24 尾 2500 拍接管面板的拾取口径回归。
 *
 * 背景：x222 人类录像尾 2500 拍接管，Rule AI 窗口内「掉落→拾取」转化 73.4%，
 * 人类 85.9%；逐道具诊断显示差距集中在 **低价值（boat/mine/decoy…）与中价值
 * （star/tank/frenzy…）的中距掉落**，而 0–8 格转化已与人类持平。
 * 本轮把「基地安全时低价值半径 5→8、中价值半径 10→12、tank 按高价值计分」，
 * 面板转化升到 74.9%（+1.5pp），满池 2100 局读数与基线一致（1866）。
 *
 * 钉三件事（均为纯函数、固定 seed、零 RNG）：
 *   ① 低价值在基地安全 + 非 DEFEND/SHOOT 时，8 格内必给 PICKUP；9 格不给；
 *   ② 价值优先（pickupValueBonus>0）下，中价值 12 格内绕路 ≤3，或 16 格内顺路
 *      （绕路 ≤6）给 PICKUP；16 格外不给。
 *   ③ tank 进入高价值集：同分时高价值折扣优先于近处星（人类 tank 拾取率 95%）。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { PowerUp, StageData } from '../../src/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_PICKUP } from '../../src/ai/rule/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9911, name: 'pickup-radius arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(23)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  world.player!.x = 3 * CELL
  world.player!.y = 20 * CELL
  world.baseMaxHp = 120
  world.baseHp = 120 // 基地安全：低/中价值放宽半径的前提
  return world
}

function placeItem(
  w: World,
  col: number,
  row: number,
  id = 9001,
  type: PowerUp['type'] = 'star',
): PowerUp {
  const pu: PowerUp = {
    id,
    type,
    x: col * CELL,
    y: row * CELL,
    w: CELL,
    h: CELL,
    alive: true,
    blinkTimer: 0,
    lifeTimer: 0,
  }
  w.addPowerUp(pu)
  return pu
}

/** 道具 2×2 footprint 的第一个可站顶点（`vertexForCell` 同序，空场即 (col,row)）。 */
function vertex(col: number, row: number): number {
  return row * 25 + col
}

describe('rule-ai 拾取半径（2026-12-24 口径）', () => {
  it('① 低价值：基地安全时 8 格内给 PICKUP，9 格不给', () => {
    const inRange = makeWorld()
    placeEnemy(inRange, 1, 1, 'basic', 'up')
    placeItem(inRange, 10, 20, 9301, 'boat') // 玩家 (3,20) ⇒ d=7
    const g1 = inferGoals(inRange, { ringDanger: -1 })
    const p1 = g1.find((g) => g.type === GOAL_PICKUP)
    expect(p1).toBeDefined()
    expect(p1!.cell).toBe(vertex(10, 20))

    const out = makeWorld()
    placeEnemy(out, 1, 1, 'basic', 'up')
    placeItem(out, 12, 20, 9302, 'boat') // d=9 > 8
    const g2 = inferGoals(out, { ringDanger: -1 })
    expect(g2.some((g) => g.type === GOAL_PICKUP)).toBe(false)
  })

  it('② 中价值：价值优先下 12 格内绕路 ≤3，或 16 格内顺路（绕路 ≤6）才给；16 格外不给', () => {
    const opts = { ringDanger: -1, pickupValueBonus: 4 }
    const inRange = makeWorld()
    placeEnemy(inRange, 1, 1, 'basic', 'up')
    placeItem(inRange, 4, 10, 9303, 'star') // 中心格 d=11；去 (1,1) 直线路径上，绕路 0
    const g1 = inferGoals(inRange, opts)
    const p1 = g1.find((g) => g.type === GOAL_PICKUP)
    expect(p1).toBeDefined()
    expect(p1!.cell).toBe(vertex(4, 10))

    // 13 格但仍在去战斗目标的顺路线上（绕路 2 ≤ pickupDetour 6）：边打边靠拢时可选。
    const onWay = makeWorld()
    placeEnemy(onWay, 1, 1, 'basic', 'up')
    placeItem(onWay, 4, 8, 9304, 'star') // d=13，绕路 = 2
    const g2 = inferGoals(onWay, opts)
    expect(g2.some((g) => g.type === GOAL_PICKUP)).toBe(true)

    const farOut = makeWorld()
    placeEnemy(farOut, 1, 1, 'basic', 'up')
    placeItem(farOut, 3, 1, 9306, 'star') // d=19 > 16
    const g3 = inferGoals(farOut, opts)
    expect(g3.some((g) => g.type === GOAL_PICKUP)).toBe(false)
  })

  it('③ tank 计入高价值：与近处星同分时优先坦克（人类 tank 拾取率 95%）', () => {
    const opts = { ringDanger: -1, pickupValueBonus: 4 }
    const w = makeWorld()
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeItem(w, 5, 20, 9305, 'star') // d=2，中价值无折扣 ⇒ score 2
    placeItem(w, 9, 20, 9306, 'tank') // d=6，高价值折扣 4 ⇒ score 2，同分高价值优先
    const g = inferGoals(w, opts)
    const p = g.find((x) => x.type === GOAL_PICKUP)
    expect(p).toBeDefined()
    expect(p!.cell).toBe(vertex(9, 20))
  })
})

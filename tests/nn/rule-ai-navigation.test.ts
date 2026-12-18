/**
 * rule-ai-navigation.test.ts — P3 寻路收敛单测（plan/rule-ai-module-refactor.plan.md P3）。
 *
 * 钉：
 *   · `planPath` normal / freeze / noBrick 口径与不可达哨兵；
 *   · `routeLen` / `freezePath`（同格、夹顶点、船期压水、不可达）；
 *   · `chooseAim` 默认 PathScorer 公式/候选顺序保持现状 + 可注入评分器；
 *   · `Navigation` 成本组装（avoidTankBody）与按 world.frame / 地形 revision 的缓存失效；
 *   · 冰期 HUNT 路线含砖时的 noBrick 回退。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import {
  chooseAim,
  defaultPathScorer,
  freezePath,
  Navigation,
  planPath,
  ROUTE_UNREACHABLE,
  routeLen,
  type PathScorer,
} from '../../src/ai/rule/nav/navigation'
import { GOAL_HUNT, GOAL_NAVIGATE } from '../../src/ai/rule/types'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9938, name: 'navigation arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(31)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 5 * CELL
  p.y = 5 * CELL
  p.dir = 'up'
  return world
}

describe('nav/navigation planPath / routeLen / freezePath', () => {
  it('planPath normal / freeze / noBrick 口径（满砖墙：normal/freeze 可凿、noBrick 不可达）', () => {
    const w = makeWorld()
    for (let c = 0; c < GRID; c++) w.tileMap.set(c, 3, 'brick')
    const from = { col: 5, row: 5 }
    const to = { col: 5, row: 1 }
    const normal = planPath(w, { from, to, mode: 'normal' })
    expect(normal.cost).toBe(4)
    expect(normal.path.length).toBe(4)
    expect(normal.usedFallback).toBe(false)
    const frozen = planPath(w, { from, to, mode: 'freeze' })
    expect(frozen.cost).toBe(4)
    const noBrick = planPath(w, { from, to, mode: 'noBrick' })
    expect(noBrick.cost).toBe(Infinity)
    expect(noBrick.path).toEqual([])
  })

  it('routeLen / freezePath：同格、不可达哨兵、船期压水、25 顶点夹取', () => {
    const w = makeWorld()
    expect(routeLen(w, { col: 5, row: 5 }, { col: 5, row: 5 })).toBe(0)
    expect(freezePath(w, { col: 5, row: 5 }, { col: 5, row: 5 })).toEqual([])

    for (let c = 0; c < GRID; c++) w.tileMap.set(c, 3, 'steel')
    expect(routeLen(w, { col: 5, row: 5 }, { col: 5, row: 1 })).toBe(ROUTE_UNREACHABLE)
    expect(freezePath(w, { col: 5, row: 5 }, { col: 5, row: 1 })).toBeNull()

    for (let c = 0; c < GRID; c++) w.tileMap.set(c, 3, 'water')
    expect(routeLen(w, { col: 5, row: 5 }, { col: 5, row: 1 })).toBe(ROUTE_UNREACHABLE)
    w.player!.boatTimer = 5000
    expect(routeLen(w, { col: 5, row: 5 }, { col: 5, row: 1 })).toBe(4)
    expect(freezePath(w, { col: 5, row: 5 }, { col: 5, row: 1 })?.length).toBe(4)

    // 25×25 顶点域：中心格 25+ 夹到 24 ⇒ 夹取后同格。
    expect(routeLen(w, { col: 25, row: 30 }, { col: 30, row: 25 })).toBe(0)
  })

  it('planPath normal 消费 ctx 成本图（676 长度火线代价迫使绕行）', () => {
    const w = makeWorld()
    const from = { col: 5, row: 5 }
    const to = { col: 5, row: 1 }
    const base = planPath(w, { from, to, mode: 'normal' })
    expect(base.cost).toBe(4)
    const threat = new Float64Array(GRID * GRID)
    for (let r = 1; r <= 4; r++) threat[r * GRID + 5] = 50
    const avoided = planPath(w, { from, to, mode: 'normal' }, { threatCosts: threat })
    expect(avoided.cost).toBeGreaterThan(4)
  })
})

describe('chooseAim PathScorer 默认顺序与评分', () => {
  it('默认 scorer 与历史结果一致；候选枚举顺序保持（首候选 = to）', () => {
    const w = makeWorld()
    const from = { col: 5, row: 5 }
    const to = { col: 5, row: 2 }
    const def = chooseAim(w, from, to, false, true, null, null)
    expect(def?.length).toBe(3)
    const explicit = chooseAim(
      w,
      from,
      to,
      false,
      true,
      null,
      null,
      null,
      undefined,
      defaultPathScorer,
    )
    expect(explicit).toEqual(def)

    const seen: number[] = []
    const custom: PathScorer = {
      score(path) {
        seen.push(path.length)
        return -path.length
      },
    }
    const long = chooseAim(w, from, to, false, true, null, null, null, undefined, custom)
    // cellGoal 候选顺序：to / left / up / up-left（空场全部可达）
    expect(seen.length).toBe(4)
    expect(seen[0]).toBe(3)
    expect(long?.length).toBeGreaterThan(def!.length)
  })
})

describe('Navigation 成本组装与缓存失效', () => {
  it('缓存按 world.frame 与地形 revision 失效', () => {
    const w = makeWorld()
    const nav = new Navigation({
      threatAvoid: true,
      fireRoute: true,
      coverRoute: true,
      avoidTankBody: false,
    })
    const req = {
      from: { col: 5, row: 5 },
      to: { col: 5, row: 1 },
      cellGoal: true,
      goalType: GOAL_NAVIGATE,
      shielded: false,
    }
    nav.replan(w, req)
    nav.replan(w, req)
    expect(nav.cacheCounts).toEqual({ threat: 1, bonus: 1, cover: 1, body: 0 })

    w.frame += 1
    nav.replan(w, req)
    expect(nav.cacheCounts).toEqual({ threat: 2, bonus: 2, cover: 2, body: 0 })

    w.tileMap.set(20, 20, 'steel') // 同一 frame 内地形 revision 变化
    nav.replan(w, req)
    expect(nav.cacheCounts).toEqual({ threat: 3, bonus: 3, cover: 3, body: 0 })
  })

  it('avoidTankBody 组装车体成本，并按 frame 缓存（换帧后重算）', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 5, 7, 'basic', 'down')
    const req = {
      from: { col: 5, row: 10 },
      to: { col: 5, row: 4 },
      cellGoal: true,
      goalType: GOAL_HUNT,
      shielded: false,
    }
    const plainNav = new Navigation({
      threatAvoid: false,
      fireRoute: false,
      coverRoute: false,
      avoidTankBody: false,
    })
    const bodyNav = new Navigation({
      threatAvoid: false,
      fireRoute: false,
      coverRoute: false,
      avoidTankBody: true,
    })
    expect(plainNav.replan(w, req).path?.length).toBe(6)
    const detour = bodyNav.replan(w, req)
    expect(detour.path?.length).toBeGreaterThan(6)
    expect(bodyNav.cacheCounts.body).toBe(1)

    // 同帧移动敌车：车体缓存未失效（仍绕行）。
    enemy.x = 20 * CELL
    enemy.y = 20 * CELL
    expect(bodyNav.replan(w, req).path?.length).toBeGreaterThan(6)
    expect(bodyNav.cacheCounts.body).toBe(1)

    // 换帧：缓存重算，恢复直路。
    w.frame += 1
    expect(bodyNav.replan(w, req).path?.length).toBe(6)
    expect(bodyNav.cacheCounts.body).toBe(2)
  })

  it('冰期 HUNT 路线含砖时走 noBrick 回退（耗时差 ≤2 格）', () => {
    const w = makeWorld()
    w.tileMap.set(9, 1, 'brick')
    const from = { col: 5, row: 5 }
    const to = { col: 10, row: 1 }
    const nav = new Navigation({
      threatAvoid: false,
      fireRoute: false,
      coverRoute: false,
      avoidTankBody: false,
    })
    const reqNormal = { from, to, cellGoal: true, goalType: GOAL_HUNT, shielded: false }
    const noFreeze = nav.replan(w, reqNormal)
    expect(noFreeze.usedFallback).toBe(false)
    expect(noFreeze.path?.length).toBe(8)

    w.freezeTimer = 5000
    const frozen = nav.replan(w, reqNormal)
    expect(frozen.usedFallback).toBe(true)
    expect(frozen.path?.length).toBe(9)
    expect(frozen.path).toEqual(planPath(w, { from, to, mode: 'noBrick' }).path)
  })
})

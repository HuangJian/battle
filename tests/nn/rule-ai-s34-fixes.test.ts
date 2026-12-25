/**
 * hard-s34（Battlement）回放暴露的两个问题确定性回归（2026-12-22 用户口径）：
 *   ① 中路无钢图、没有 DEFEND/PICKUP 目标（且敌车都在北半区）⇒ 玩家应驻守中路附近
 *      （mid-lane-post），不要一路追到地图边角放空中路；
 *   ② 中路无钢图 hunt 下半区敌人 ⇒ 路线强制走下半区（无通路就凿砖），不得绕地图顶部。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS } from '../../src/constants'
import { STAGES } from '../../src/config/stages'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import type { Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, type GoalTokenLike } from '../../src/ai/rule/types'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell, tankCell } from '../../src/ai/rule/core/grid'
import { Navigation } from '../../src/ai/rule/nav/navigation'
import { DIR_VECTORS } from '../../src/utils/direction'
import {
  midLaneLowerHalfHunt,
  midLaneNoSteel,
  midLanePostCell,
} from '../../src/ai/rule/goals/mid-lane'
import { vertexForCell } from '../../src/ai/rule/goals/freeze-goals'

function s34World(stageIndex = 33): World {
  const w = seedWorld(42)
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES['hard']!
  w.rules = RULES['hard']!
  w.state = 'playing'
  w.loadStageData(STAGES[stageIndex]!, 0)
  clearArenaTanks(w)
  return w
}

function clearArenaTanks(w: World): void {
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 8
  w.enemiesRemaining = 8
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
}

function huntToken(e: Tank, defend = false): GoalTokenLike {
  const c = centerCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, c.col, c.row),
    trackId: e.id,
    ...(defend ? { defend: true } : {}),
  }
}

function pathCells(from: { col: number; row: number }, path: readonly string[]) {
  let c = from.col
  let r = from.row
  const out: Array<{ col: number; row: number }> = [{ col: c, row: r }]
  for (const d of path) {
    const v = DIR_VECTORS[d as keyof typeof DIR_VECTORS]
    c += v.dx
    r += v.dy
    out.push({ col: c, row: r })
  }
  return out
}

describe('s34 ① 中路无钢图：无 DEFEND/PICKUP 且敌车全北半区 ⇒ 驻守中路附近', () => {
  it('STAGES[33] 中路无钢；hunt 北半区远处敌车时 stance 策略为 mid-lane-post，格在中路带内', () => {
    const w = s34World()
    expect(midLaneNoSteel(w)).toBe(true)
    positionPlayer(w, 12, 8, 'up')
    const far = placeEnemy(w, 2, 1, 'fast', 'right')
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(far)])
    expect(ctl.stanceSelector.state.lastStrategy).toBe('mid-lane-post')
    const st = ctl.stanceCell
    expect(st).not.toBeNull()
    expect(st!.col).toBeGreaterThanOrEqual(BASE_POS.col - 1)
    expect(st!.col).toBeLessThanOrEqual(BASE_POS.col + 1)
    expect(st!.row).toBeGreaterThanOrEqual(0)
    expect(st!.row).toBeLessThanOrEqual(BASE_POS.row - 2)
  })

  it('midLanePostCell 返回可站的中路带格；玩家从中路带外会被拉回中路（不追去边角）', () => {
    const w = s34World()
    positionPlayer(w, 22, 14, 'up')
    const e = placeEnemy(w, 2, 1, 'fast', 'right')
    const p = w.player!
    const cell = midLanePostCell(w, p)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBeGreaterThanOrEqual(BASE_POS.col - 1)
    expect(cell!.col).toBeLessThanOrEqual(BASE_POS.col + 1)
    // 有一辆敌车在中路带外北侧时，玩家仍被锚回中路带，而不是朝 (2,1) 追。
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    expect(ctl.stanceSelector.state.lastStrategy).toBe('mid-lane-post')
    expect(ctl.stanceCell!.col).not.toBe(2)
  })

  it('存在 DEFEND / PICKUP 目标时本规则让位（不再输出 mid-lane-post）', () => {
    const w = s34World()
    positionPlayer(w, 12, 8, 'up')
    const e = placeEnemy(w, 2, 1, 'fast', 'right')
    const ctl = new GoalController(w)
    const defend: GoalTokenLike = { type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 }
    ctl.setGoals([huntToken(e, true), defend])
    ctl.chooseStance(w.player!, e)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('mid-lane-post')

    const pk: GoalTokenLike = {
      type: GOAL_PICKUP,
      targetKind: 1,
      slot: 0,
      cell: vertexForCell(w, 8, 8),
    }
    ctl.setGoals([huntToken(e), pk])
    ctl.chooseStance(w.player!, e)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('mid-lane-post')
  })

  it('非中路无钢图 / 有敌车在下半区 / 初始无 ≥3 格向上火线（Steel Web）⇒ 不触发固定驻守', () => {
    const w = s34World()
    positionPlayer(w, 12, 8, 'up')
    const lower = placeEnemy(w, 19, 17, 'fast', 'down')
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(lower)])
    ctl.chooseStance(w.player!, lower)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('mid-lane-post')

    const w2 = s34World()
    positionPlayer(w2, 12, 8, 'up')
    w2.tileMap.grid[10]![12] = 'steel'
    const e2 = placeEnemy(w2, 2, 1, 'fast', 'right')
    const ctl2 = new GoalController(w2)
    ctl2.setGoals([huntToken(e2)])
    expect(midLaneNoSteel(w2)).toBe(false)
    expect(ctl2.stanceSelector.state.lastStrategy).not.toBe('mid-lane-post')

    // Steel Web（index 13）初始中路被砖墙封死，最长向上火线只有 1 格（< 3）：
    // 不把玩家钉在砖墙下发呆，交给普通 hunt/凿砖。
    const w3 = s34World(13)
    positionPlayer(w3, 8, 20, 'up')
    const e3 = placeEnemy(w3, 2, 1, 'fast', 'right')
    expect(midLaneNoSteel(w3)).toBe(true)
    expect(midLanePostCell(w3, w3.player!)).toBeNull()
    const ctl3 = new GoalController(w3)
    ctl3.setGoals([huntToken(e3)])
    expect(ctl3.stanceSelector.state.lastStrategy).not.toBe('mid-lane-post')
  })
})

describe('s34 ② 中路无钢图 hunt 下半区敌人 ⇒ 下半区寻路/凿墙，不绕顶部', () => {
  it('midLaneLowerHalfHunt：中路无钢 + 敌人在下半区才为真', () => {
    const w = s34World()
    const lower = placeEnemy(w, 19, 17, 'fast', 'down')
    const upper = placeEnemy(w, 2, 1, 'fast', 'down')
    expect(midLaneLowerHalfHunt(w, lower)).toBe(true)
    expect(midLaneLowerHalfHunt(w, upper)).toBe(false)
    expect(midLaneLowerHalfHunt(w, null)).toBe(false)
  })

  it('Navigation.replan(lowerHalfRoute)：路线不绕地图顶部（不离开起始行向上），直接穿下半区砖墙', () => {
    const w = s34World()
    const from = { col: 12, row: 5 }
    const to = { col: 21, row: 18 }
    const nav = new Navigation({ threatAvoid: false })
    const oldOut = nav.replan(w, {
      from,
      to,
      cellGoal: true,
      goalType: GOAL_HUNT,
      shielded: false,
    })
    expect(oldOut.path).not.toBeNull()
    const oldCells = pathCells(from, oldOut.path!)
    // 旧路径绕顶部：到达 row 0。
    expect(Math.min(...oldCells.map((c) => c.row))).toBe(0)

    const newOut = nav.replan(w, {
      from,
      to,
      cellGoal: true,
      goalType: GOAL_HUNT,
      shielded: false,
      lowerHalfRoute: true,
    })
    expect(newOut.path).not.toBeNull()
    const newCells = pathCells(from, newOut.path!)
    // 新路径：不向上绕远，尽快进入下半区并保持在下半区（不再回到上半区）。
    expect(Math.min(...newCells.map((c) => c.row))).toBeGreaterThanOrEqual(from.row)
    expect(newOut.path!.length).toBeLessThan(oldOut.path!.length)
    const firstLower = newCells.findIndex((c) => c.row >= 12)
    expect(firstLower).toBeGreaterThan(0)
    expect(newCells.slice(firstLower).every((c) => c.row >= 12)).toBe(true)
  })

  it('GoalController：hunt 下半区目标时实际规划走下半区（路径行号不回头向上）', () => {
    const w = s34World()
    positionPlayer(w, 12, 5, 'up')
    const e = placeEnemy(w, 19, 17, 'fast', 'down')
    const ctl = new GoalController(w)
    const sim = new Simulation(w, ctl)
    ctl.setGoals([huntToken(e)])
    sim.tick()
    ctl.endFrame()
    expect(ctl.path.length).toBeGreaterThan(0)
    const cells = pathCells(tankCell(w.player!), ctl.path)
    const minRow = Math.min(...cells.map((c) => c.row))
    // 旧轨迹会从 row5 一路向上到 row0 绕顶部；新轨迹不下探到起始行之上。
    expect(minRow).toBeGreaterThanOrEqual(tankCell(w.player!).row)
  })
})

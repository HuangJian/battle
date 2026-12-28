/**
 * hard-s34-base-l3-t25-seed43895768.replay（满池 id=1713）确定性回归（2026-12-28 用户口径）：
 *   · 玩家在上半区回防西侧南下直击敌车 #13 时，应先去已打通的南向走廊到底行封路格，
 *     不得被 mid-lane-post 拉进中路死胡同、也不得为「少走上半区格」凿砖开路；
 *   · 转向 snap 对齐：沿走廊西行接近格边界时不提前转南 snap 回砖列；
 *   · 多辆 southStrikeThreat 同场时，北端刚出生（中心行 < SOUTH_STRIKE_MIN_ROW）的 ST
 *     不参与「就近」竞争，避免抢走已逼近底行的 ST 主目标。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import { STAGES } from '../../src/config/stages'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import type { World } from '../../src/game/World'
import { placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell, tankCell } from '../../src/ai/rule/core/grid'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { drive, replan } from '../../src/ai/rule/exec/drive'
import { DIR_VECTORS } from '../../src/utils/direction'

/** t886 现场已打穿的砖格（固定几何，不读本地录像）。 */
const CLEARED_T886: ReadonlyArray<readonly [number, number]> = [
  [8, 0],
  [11, 0],
  [8, 1],
  [11, 1],
  [1, 6],
  [3, 6],
  [6, 6],
  [7, 6],
  [8, 6],
  [15, 6],
  [1, 7],
  [3, 7],
  [6, 7],
  [7, 7],
  [8, 7],
  [15, 7],
  [9, 9],
  [10, 9],
  [10, 10],
  [11, 10],
  [12, 10],
  [10, 11],
  [11, 11],
  [12, 11],
  [12, 12],
  [13, 12],
  [12, 13],
  [13, 13],
  [12, 14],
  [13, 14],
  [6, 16],
  [7, 16],
  [23, 16],
  [24, 16],
  [25, 16],
  [24, 17],
  [25, 17],
  [7, 24],
  [7, 25],
]

function s34World(): World {
  const w = seedWorld(42)
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES['hard']!
  w.rules = RULES['hard']!
  w.state = 'playing'
  w.loadStageData(STAGES[33]!, 0)
  for (const [c, r] of CLEARED_T886) w.tileMap.set(c, r, 'empty')
  w.tileMap.rebuildBaseCache()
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
  return w
}

function huntToken(e: {
  id: number
  aiState?: { level?: string }
  bonus?: boolean
  x: number
  y: number
  w: number
  h: number
}): GoalTokenLike {
  const c = centerCell(e as never)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, c.col, c.row),
    trackId: e.id,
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

describe('hard-s34 t25：上半区回防走已打通南向走廊，不钻中路死胡同、不乱开墙', () => {
  it('上半区面对西侧南下直击威胁（满血基地、未达冲刺距离门）⇒ south-rush-block 底行封路格', () => {
    const w = s34World()
    positionPlayer(w, 11, 9, 'up')
    const west = placeEnemy(w, 0, 9, 'power', 'down')
    expect(southStrikeThreat(w, west)).toBe(true)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(west)])
    expect(ctl.chooseStance(w.player!, west)).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('south-rush-block')
    expect(ctl.stanceCell!.row).toBe(GRID - 2)
    expect(ctl.stanceCell!.col).toBeLessThan(BASE_POS.col)
  })

  it('回防底行封路格路线走已打通走廊，不凿砖、不绕地图顶部', () => {
    const w = s34World()
    positionPlayer(w, 11, 9, 'up')
    const west = placeEnemy(w, 0, 16, 'power', 'down')
    expect(southStrikeThreat(w, west)).toBe(true)
    // 敌车已进下半区 ⇒ 普通 HUNT 下半区路线偏置会生效，不能因此强穿砖墙。
    expect(centerCell(west).row).toBeGreaterThanOrEqual(Math.ceil(GRID / 2))
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(west)])
    expect(ctl.chooseStance(w.player!, west)).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('south-rush-block')
    const from = tankCell(w.player!)
    expect(replan(ctl, from, ctl.goalCell!, false)).toBe(true)
    const cells = pathCells(from, ctl.path)
    expect(cells.length).toBeGreaterThan(10)
    expect(Math.min(...cells.map((c) => c.row))).toBeGreaterThanOrEqual(from.row)
    // 走廊已打通：路径上不应有任何需要凿开的砖。
    for (const c of cells) {
      expect(w.tileMap.get(c.col, c.row)).not.toBe('brick')
    }
    expect(cells[cells.length - 1]!.row).toBe(GRID - 2)
  })

  it('转向 snap 对齐：西行到格边界时先多走半格对齐，不提前 snap 回砖列', () => {
    const w = s34World()
    const p = w.player!
    p.x = 127.5
    p.y = 160
    p.dir = 'left'
    p.prevMoveDir = 'left'
    p.moving = true
    p.vx = -1.03
    p.vy = 0
    p.spawnTimer = 0
    p.shieldTimer = 0
    const west = placeEnemy(w, 0, 16, 'power', 'down')
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(west)])
    expect(ctl.chooseStance(p, west)).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('south-rush-block')
    ctl.path = ['down', 'left', 'left']
    ;(ctl as unknown as { lastCell: { col: number; row: number } }).lastCell = tankCell(p)
    const mv = drive(ctl, p)
    expect(mv.dir).toBe('left')
  })
})

describe('多辆 southStrikeThreat：北端新 ST 不抢逼近底行 ST 的主目标', () => {
  it('中心行 < SOUTH_STRIKE_MIN_ROW 的 ST 不参与就近竞争', () => {
    const w = s34World()
    for (let r = 0; r < GRID; r++) {
      for (let c = 0; c < GRID; c++) {
        if (c !== BASE_POS.col && c !== BASE_POS.col + 1) w.tileMap.set(c, r, 'empty')
      }
    }
    for (const r of [24, 25]) {
      w.tileMap.set(BASE_POS.col, r, 'base')
      w.tileMap.set(BASE_POS.col + 1, r, 'base')
    }
    w.tileMap.rebuildBaseCache()
    positionPlayer(w, 8, 13, 'down')
    const mature = placeEnemy(w, 0, 20, 'power', 'down')
    const north = placeEnemy(w, 8, 3, 'fast', 'down')
    expect(southStrikeThreat(w, mature)).toBe(true)
    expect(southStrikeThreat(w, north)).toBe(true)
    expect(centerCell(north).row).toBeLessThan(9)
    const out: TargetCandidate[] = []
    rankTargets(w, w.player!, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(mature.id)
  })
})

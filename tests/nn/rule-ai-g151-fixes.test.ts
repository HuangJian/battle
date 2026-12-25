/**
 * g151-t2000-rule-takeoff 两个问题的确定性回归（2026-12-20 用户口径）：
 *   ① 0:34 有南下转直击敌车：若并道到敌车车道后能在其落位底行前持续背击击杀，
 *     背击优先级高于底行中间拦截；并道要算横向赶路/开火间隔/被敌车挡住时的
 *     等待或自行错开身位耗时，多条路线取最少。
 *   ② 0:37 回防路上不得被不再可击杀的入列追击策略打断而北-西-南摇摆：
 *     敌车已逼近底行（southReturnUrgent）时，入列追击让位给底行封路/拦截。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { southBackstabPlan, southReturnUrgent } from '../../src/ai/rule/goals/south-lane'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9951, name: 'g151 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 20): World {
  const world = seedWorld(151)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = baseHp
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.speed = 1.1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 786.5
  return world
}

function setupSouthThreat(w: World): { p: Tank; e: Tank } {
  const p = w.player!
  w.frame = 0
  const e = placeEnemy(w, 6, 7, 'basic', 'down')
  e.speed = 1.04
  e.vy = e.speed
  e.vx = 0
  return { p, e }
}

describe('g151 ① 南下转直击：可背击击杀时并道优先（路线取耗时最少）', () => {
  it('0:34 场景（player col8/row9，敌 col6/row7.4）：满血基地也生效，并道上移后进入敌车道背击', () => {
    const w = makeWorld(120)
    const { p, e } = setupSouthThreat(w)
    p.x = 8 * CELL
    p.y = 9 * CELL
    e.y = 7.4 * CELL
    e.hp = 285
    const plan = southBackstabPlan(w, p, e)
    expect(plan).not.toBeNull()
    expect(plan!.col).toBe(6)
    // 最短路线是上移 2 格到 row7（~58 拍）后并道；原地等到敌车前行需 ~84 拍。
    expect(plan!.row).toBe(7)
    expect(plan!.ticks).toBeLessThan(65)
  })

  it('并道被敌车挡住：上移路线被墙挡时改为等待敌车前行错开身位', () => {
    const w = makeWorld()
    const { p, e } = setupSouthThreat(w)
    p.x = 8 * CELL
    p.y = 7 * CELL
    e.y = 7.5 * CELL
    e.hp = 200
    // 无障碍时：上移 1 格（row6）后并道最快（~43 拍）。
    const open = southBackstabPlan(w, p, e)
    expect(open).not.toBeNull()
    expect(open!.col).toBe(6)
    expect(open!.row).toBe(6)
    expect(open!.ticks).toBeLessThan(50)
    // 上方 (row6, col8/9) 放砖封住上移 ⇒ 原地(row7)等待敌车前行后并道（~52 拍）。
    w.tileMap.grid[6]![8] = 'brick'
    w.tileMap.grid[6]![9] = 'brick'
    w.tileMap.rebuildBaseCache()
    const blocked = southBackstabPlan(w, p, e)
    expect(blocked).not.toBeNull()
    expect(blocked!.col).toBe(6)
    expect(blocked!.row).toBe(7)
    expect(blocked!.ticks).toBeGreaterThan(45)
    expect(blocked!.ticks).toBeLessThan(65)
  })

  it('开火间隔/剩余伤害纳入判定：底行前只够打一发时必须放弃背击', () => {
    const w = makeWorld()
    const p = w.player!
    w.frame = 0
    const e = placeEnemy(w, 6, 21, 'basic', 'down')
    e.speed = 1.0
    e.vy = e.speed
    e.vx = 0
    e.y = 21 * CELL
    p.x = 6 * CELL
    p.y = 18 * CELL
    // 距底行 48px = 48 拍；一发足够（hp105）⇒ 可行；两发间隔 48 拍，第二发来不及 ⇒ 不可行。
    e.hp = 105
    expect(southBackstabPlan(w, p, e)).not.toBeNull()
    e.hp = 210
    expect(southBackstabPlan(w, p, e)).toBeNull()
  })
})

describe('g151 ② 0:37 摇摆：urgent 时入列追击让位底行拦截', () => {
  it('玩家 col8/row18.54 回防、敌 col6/row20：不得切到 south-column-chase 拉去 (6,18)', () => {
    const w = makeWorld(20)
    const { p, e } = setupSouthThreat(w)
    p.x = 8 * CELL
    p.y = 18.54 * CELL
    p.dir = 'down'
    e.y = 20 * CELL
    e.hp = 180
    expect(southReturnUrgent(p, e)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const cell = ctl.chooseStance(p, e)
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    expect(st.lastStrategy).not.toBe('south-column-chase')
    // 稳定交给 g17 底行封路格（与 rush-block 基地侧候选格不来回切换），继续向南。
    expect(st.lastStrategy).toBe('south-approach-block')
    expect(cell).toEqual({ col: 8, row: GRID - 2 })
  })

  it('0:34 背击策略优先于底行中间拦截（满血基地下 chooseStance 选 south-backstab）', () => {
    const w = makeWorld(120)
    const { p, e } = setupSouthThreat(w)
    p.x = 8 * CELL
    p.y = 9 * CELL
    p.dir = 'left'
    e.y = 7.4 * CELL
    e.hp = 285
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    ctl.chooseStance(p, e)
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    expect(st.lastStrategy).toBe('south-backstab')
    // 路线先上移到 (8,7) 错开身位，等敌车过线后再并入 col6（不是直接横切被挡）。
    expect(st.stanceCell).toEqual({ col: 8, row: 7 })
  })
})

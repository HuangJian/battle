/**
 * g19-t2000-rule-takeoff 三个问题的确定性回归用例（2026-12-17）：
 *   ① 转向冷却内路径首步为砖（足迹非对齐跨 3 列）⇒ 不得朝旧朝向开火；
 *   ② 无 fence 时底行横向车（即使当前朝远离基地一侧）仍威胁基地，守位应落入底行拦截格；
 *   ③ 南下可直达底行直射基地/环墙的敌车在开始南下时就成为主 HUNT，压过无基地威胁的目标。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT, GOAL_NAVIGATE, type GoalTokenLike } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { bottomRowInterceptCell } from '../../src/ai/rule/goal-defend'
import {
  bottomRowLaneThreat,
  downLaneFiringThreat,
  isDefendThreat,
} from '../../src/ai/rule/defend-threat'

type PrivateCtl = {
  trackedId: number | null
  stanceCell: { col: number; row: number } | null
  stanceLockEnemy: number | null
  stanceLockUntil: number
}

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9917, name: 'g19 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(19)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  return world
}

function cellIndex(col: number, row: number): number {
  return row * 25 + col
}

describe('g19 replay fixes', () => {
  it('问题1：转向冷却内路径首步为砖（足迹横跨 3 列）⇒ 不向左开火打空', () => {
    const w = makeWorld()
    const p = w.player!
    // 复现 k=1831：x 非对齐（足迹覆盖 col 9/10/11），朝左，turn 冷却中；路径首步向下，
    // 只有 col 11 的砖（在足迹第三列）挡住向下的整格步。
    p.x = 9 * CELL + 13.8
    p.y = 21 * CELL
    p.dir = 'left'
    p.prevMoveDir = 'left'
    p.lastTurnMs = w.frame * TICK_MS
    p.lastFire = -1_000_000 // 冷却已好：旧 bug 会在这一拍真的打出左向子弹
    w.rules = { ...w.rules, turnCooldownMs: 200 }
    w.tileMap.grid[23]![11] = 'brick'

    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(9, 24) }])
    const sim = new Simulation(w, ctl)
    sim.tick()
    const playerBullets = w.bullets.filter((b) => b.isPlayer && b.alive)
    expect(playerBullets.length).toBe(0)
    // 下一拍也不能把「移动方向 left + 开火」组合发出去（旧 bug 正是左向开火打钢墙）。
    for (let i = 0; i < 2; i++) {
      ctl.endFrame()
      sim.tick()
    }
    expect(w.bullets.some((b) => b.isPlayer && b.dir === 'left')).toBe(false)
  })

  it('问题2：无 fence 底行横向车（朝右远离基地）仍判定为底行威胁，拦截格在威胁与环墙之间', () => {
    const w = makeWorld()
    positionPlayer(w, 13, 20, 'right')
    const threat = placeEnemy(w, 20, 24, 'armor', 'right')
    expect(bottomRowLaneThreat(w.tileMap, threat, w.frame)).toBe(true)
    const cell = bottomRowInterceptCell(w, w.player!, threat)!
    expect(cell).not.toBeNull()
    expect(cell!.row).toBe(24)
    expect(cell!.col).toBeGreaterThanOrEqual(BASE_POS.col + 3)
    expect(cell!.col).toBeLessThanOrEqual(17)
  })

  it('问题2：DEFEND 遇底行横车且无 fence ⇒ 站位落到实际底行拦截格；fence 生效时不强制潜入', () => {
    const mk = (fence: boolean): { col: number; row: number } | null => {
      const w = makeWorld()
      positionPlayer(w, 13, 20, 'right')
      // 与 g19 k=1320 一致：底行右侧车、水/森林挡在左侧与底行之间。
      w.tileMap.set(18, 24, 'water')
      w.tileMap.set(19, 24, 'water')
      w.tileMap.set(20, 21, 'forest')
      const threat = placeEnemy(w, 20, 24, 'armor', 'right')
      if (fence) w.fenceExpireFrame = w.frame + 100
      // 复现 g19 k=1320 的站位缓存：旧守位停在 (20,24)（敌车格），不是底行拦截格。
      const ctl = new GoalController(w, { huntStanceLock: true })
      const goal: GoalTokenLike = {
        type: GOAL_HUNT,
        defend: true,
        targetKind: 2,
        cell: cellIndex(20, 24),
        trackId: threat.id,
      }
      ctl.setGoals([goal])
      const priv = ctl as unknown as PrivateCtl
      priv.trackedId = threat.id
      priv.stanceCell = { col: 20, row: 24 }
      priv.stanceLockEnemy = threat.id
      priv.stanceLockUntil = w.frame + 100
      return ctl.chooseStance(w.player!, threat)
    }
    const noFence = mk(false)
    expect(noFence).not.toBeNull()
    expect(noFence!.row).toBe(24)
    expect(noFence!.col).toBeGreaterThanOrEqual(BASE_POS.col + 3)
    expect(noFence!.col).toBeLessThanOrEqual(17)
    const withFence = mk(true)
    expect(withFence?.row === 24 && withFence.col === noFence!.col).toBe(false)
  })

  it('问题3：敌车开始南下且可直达底行直击基地/环墙 ⇒ 主 HUNT 优先于无基地威胁目标', () => {
    const w = makeWorld()
    positionPlayer(w, 4, 13, 'up') // 复现 k=900 玩家中心 (5,14)
    const south = placeEnemy(w, 13, 9, 'armor', 'down') // 中心 (14,10)，dBase 16，列 14 直下即可打环墙
    placeEnemy(w, 17, 8, 'power', 'right') // 中心 (18,9)，dBase 21，无基地威胁
    expect(downLaneFiringThreat(w, south)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1 })
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt).toBeDefined()
    expect(hunt!.trackId).toBe(south.id)
  })

  it('问题3：已有正在打基地的敌车时，南下远车不得抢走主目标（防 g154 回归）', () => {
    const w = makeWorld()
    positionPlayer(w, 4, 13, 'up')
    const shooter = placeEnemy(w, 8, 24, 'basic', 'right') // 底行直射基地
    const south = placeEnemy(w, 20, 10, 'armor', 'down')
    expect(downLaneFiringThreat(w, south)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1 })
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt).toBeDefined()
    expect(hunt!.trackId).toBe(shooter.id)
  })

  it('问题4：DEFEND 赶路南下途中不得回头打无基地威胁的敌人', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 12, 'down')
    const p = w.player!
    p.nextFireInterval = 800
    p.lastFire = -9999 // 冷却已好：旧 bug 会立刻掉头开火
    const threat = placeEnemy(w, 2, 24, 'armor', 'left') // 底行威胁基地
    const decoy = placeEnemy(w, 8, 6, 'power', 'left') // 正上方，但不威胁基地
    expect(isDefendThreat(w, threat)).toBe(true)
    expect(bottomRowLaneThreat(w.tileMap, threat, w.frame)).toBe(true)
    expect(isDefendThreat(w, decoy)).toBe(false)
    expect(bottomRowLaneThreat(w.tileMap, decoy, w.frame)).toBe(false)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1 })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.defend === true)).toBe(true)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const sim = new Simulation(w, ctl)
    let turnedUp = false
    for (let i = 0; i < 20; i++) {
      sim.tick()
      ctl.endFrame()
      if (w.player!.dir === 'up') turnedUp = true
    }
    expect(turnedUp).toBe(false)
    expect(w.bullets.some((b) => b.isPlayer && b.dir === 'up')).toBe(false)
    expect(w.player!.y).toBeGreaterThan(12 * CELL)
  })
})

/**
 * hard-s34-t98（Battlement / seed 43895751）回放暴露的两个问题确定性回归（2026-12-22 用户口径）：
 *   ① 无 DEFEND 目标时 freeze 必须捡（不受拾取半径 / 基地安静门 / rushDash 限制）；
 *      有 DEFEND 目标时，只要「捡 freeze 耗时 < DEFEND 目标拆基地耗时」也必须捡。
 *   ② DEFEND 目标 HUNT 优先级远大于上半区游荡敌车（排序后特例不得把上半区非 defend 目标顶到前面）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import { STAGES } from '../../src/config/stages'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import { enemyBaseKillTicks, pickupReachTicks } from '../../src/ai/rule/goals/goal-pickup'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { vertexForCell } from '../../src/ai/rule/goals/freeze-goals'
import { centerCell } from '../../src/ai/rule/core/grid'

function arenaStage(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9934, name: 's34-t98 arena', tiles, enemies: ['basic'] }
}

function makeArena(seed = 34, baseHp = 120): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arenaStage(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.powerUps = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = baseHp
  world.tileMap.rebuildBaseCache()
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
  p.nextFireInterval = 400
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

/** Battlement（STAGES[33]）实景，清空坦克/道具后按回放时刻摆放。 */
function s34World(seed = 34): World {
  const w = seedWorld(seed)
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES['hard']!
  w.rules = RULES['hard']!
  w.state = 'playing'
  w.loadStageData(STAGES[33]!, 0)
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
  p.nextFireInterval = 400
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return w
}

const PICKUP_OPTS = {
  pickupRadius: 8,
  pickupFirstRadius: 6,
  pickupWide: 16,
  pickupDetour: 6,
  pickupValueBonus: 0,
  ringDanger: -1,
  shoot: true,
  shootAfterTick: 0,
}

describe('s34-t98 ① freeze 强制拾取', () => {
  it('无 DEFEND 目标：hard-s34 0:33 实景（freeze 在北边 10+ 格外）必须 PICKUP priority=1', () => {
    // 复现回放 T1980 世界：玩家中心 (24,14)，freeze 中心 (25,1)（距 14 格），
    // 四辆 fast 分别位于 (22,19)/(22,1)/(25,10)/(13,1)，基地满血且无 DEFEND 目标。
    const w = s34World()
    positionPlayer(w, 23, 13, 'up') // 中心 (24,14)
    placeEnemy(w, 21, 18, 'fast', 'down') // 中心 (22,19)
    placeEnemy(w, 21, 0, 'fast', 'down') // 中心 (22,1)
    placeEnemy(w, 24, 9, 'fast', 'down') // 中心 (25,10)
    placeEnemy(w, 12, 0, 'fast', 'down') // 中心 (13,1)
    w.powerUps.push(makePowerUp(24, 0, 'freeze')) // 中心 (25,1)
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(false)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
    const c = 25
    const r = 1
    const vertices = [
      vertexForCell(w, c, r),
      r * 25 + c,
      (r - 1) * 25 + c,
      r * 25 + (c - 1),
      (r - 1) * 25 + (c - 1),
    ]
    expect(vertices).toContain(pk!.cell!)
  })

  it('无 DEFEND 目标：freeze 在 pickupWide（16 格）之外也必须捡', () => {
    const w = makeArena(340)
    positionPlayer(w, 11, 19, 'up') // 中心 (12,20)
    placeEnemy(w, 1, 0, 'basic', 'right') // 中心 (2,1)：北半区游荡，基地无威胁
    w.powerUps.push(makePowerUp(11, 1, 'freeze')) // 中心 (12,2)，距玩家 18 > 16
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(false)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
  })

  it('有 DEFEND 目标：拾取 freeze 耗时 < 拆基地耗时 ⇒ PICKUP priority=1 先于 DEFEND', () => {
    const w = makeArena(341, 120)
    positionPlayer(w, 10, 15, 'right') // 中心 (11,16)
    const enemy = placeEnemy(w, 11, 7, 'armor', 'down') // 中心 (12,8)，基地列直击
    w.powerUps.push(makePowerUp(10, 7, 'freeze')) // 中心 (11,8)，距玩家 8 格
    const p = w.player!
    const pick = pickupReachTicks(w, p, 11, 8)
    const kill = enemyBaseKillTicks(w, [enemy], true)
    expect(pick).toBeLessThan(kill)
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
  })

  it('有 DEFEND 目标：拆基地更快 ⇒ 不抢 freeze，先守家', () => {
    const w = makeArena(342, 34)
    positionPlayer(w, 10, 16, 'up') // 中心 (11,17)
    const enemy = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    w.powerUps.push(makePowerUp(10, 2, 'freeze')) // 中心 (11,3)，距玩家 14 格
    const p = w.player!
    const pick = pickupReachTicks(w, p, 11, 3)
    const kill = enemyBaseKillTicks(w, [enemy], true)
    expect(pick).toBeGreaterThan(kill)
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_PICKUP && g.priority === 1)).toBe(false)
    expect(goals[0]!.type).toBe(GOAL_DEFEND)
  })
})

describe('s34-t98 ② defend 目标优先于上半区游荡敌车', () => {
  it('hard-s34 0:43 实景：底行横向 defend 目标排在上半区游荡敌车之前', () => {
    const w = s34World()
    positionPlayer(w, 24, 22, 'up') // 中心 (25,23)
    const bottom = placeEnemy(w, 17, 24, 'fast', 'right') // 中心 (18,25) 底行横向
    placeEnemy(w, 22, 6, 'fast', 'right') // 中心 (23,7) 上半区横移
    placeEnemy(w, 12, 5, 'fast', 'up') // 中心 (13,6)
    placeEnemy(w, 0, 1, 'fast', 'up') // 中心 (1,2)
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt).toBeDefined()
    expect(hunt!.defend).toBe(true)
    expect(hunt!.trackId).toBe(bottom.id)
  })

  it('rankTargets：nearLead 不得把上半区非 defend 游荡车顶到 defend 目标之前', () => {
    const w = makeArena(343, 40) // 低基地血量 ⇒ 启用 nearLead
    // 钢板隔断基地列，令近处上半区游荡车不威胁基地（cellShootsBase=false）。
    w.tileMap.grid[13]![12] = 'steel'
    positionPlayer(w, 11, 19, 'up') // 中心 (12,20)
    const farDefend = placeEnemy(w, 1, 1, 'basic', 'right') // 中心 (2,2)，dBase 32
    const nearUpper = placeEnemy(w, 11, 11, 'basic', 'right') // 中心 (12,12)，dBase 12，上半区
    expect(centerCell(farDefend).row).toBeLessThan(13)
    expect(centerCell(nearUpper).row).toBeLessThan(13)
    const out: TargetCandidate[] = []
    rankTargets(
      w,
      w.player!,
      { defendIds: new Set([farDefend.id]), defending: true, nearBase: false },
      out,
    )
    expect(out[0]!.tank.id).toBe(farDefend.id)
    expect(out[0]!.tier).toBe('defend')
    expect(out.find((c) => c.tank.id === nearUpper.id)!.tier).not.toBe('defend')
  })
})

/**
 * 冰冻期（`world.freezeTimer > 0`）Rule AI 行为契约（2026-12-17 g20 回放修复）：
 *   ① 冰期敌车静止 ⇒ 轨迹预测原地不动（否则拦截站位会等解冻后才来的时机 = 站桩发呆）；
 *   ② 新的 freeze 道具出现 ⇒ 远处也优先去捡（+20s），过期前来不及则不追；
 *   ③ 全敌 HUNT 排序：威胁基地 > 下半区 > 其它；
 *   ④ 多条耗时相差不多路线 ⇒ 优先沿途能捡到更多道具的路线；顺路道具在目标前拾取。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, POWERUP_TIMEOUT_MS } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { PowerUp, StageData } from '../../src/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { predictEnemyPath } from '../../src/ai/rule/predict'
import { GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import { GoalController } from '../../src/ai/rule'
import { Simulation } from '../../src/game/Simulation'
import { southLanePriorityThreat } from '../../src/ai/rule/defend-threat'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9931, name: 'freeze-plan arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(17)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  world.baseMaxHp = 120
  world.baseHp = 70
  return world
}

function placeItem(
  w: World,
  col: number,
  row: number,
  id: number,
  type: PowerUp['type'],
  lifeTimer = 0,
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
    lifeTimer,
  }
  w.addPowerUp(pu)
  return pu
}

describe('Rule AI 冰冻期规划', () => {
  it('冰冻期敌车轨迹预测原地不动', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 20, 3, 'basic', 'down')
    w.freezeTimer = 5000
    const path = predictEnemyPath(e, 120, w)
    expect(path.length).toBe(121)
    for (const p of path) {
      expect(p.x).toBe(e.x)
      expect(p.y).toBe(e.y)
    }
  })

  it('冰冻期远端新 freeze 道具 ⇒ PICKUP priority=1 先于 HUNT；过期前来不及则不追', () => {
    const w = makeWorld()
    positionPlayer(w, 3, 20)
    w.freezeTimer = 5000
    const enemy = placeEnemy(w, 20, 3, 'basic', 'left')
    const freeze = placeItem(w, 12, 5, 9101, 'freeze')
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupValueBonus: 4,
      shoot: false,
    })
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority).toBe(1)
    // 玩家 (3,20) → 道具 (12,5)：曼哈顿 24 格（> pickupWide 16），仍应是冰期首选。
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === enemy.id)).toBe(true)

    // 剩余寿命不足以按保守速度走到 ⇒ 不追这颗 freeze。
    const w2 = makeWorld()
    positionPlayer(w2, 3, 20)
    w2.freezeTimer = 5000
    placeEnemy(w2, 20, 3, 'basic', 'left')
    placeItem(w2, 12, 5, 9102, 'freeze', POWERUP_TIMEOUT_MS - 10)
    const goals2 = inferGoals(w2, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupValueBonus: 4,
      shoot: false,
    })
    expect(goals2.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    Boolean(freeze)
  })

  it('冰冻期敌车优先：威胁基地 > 下半区 > 其它', () => {
    const w = makeWorld()
    positionPlayer(w, 3, 10)
    w.freezeTimer = 5000
    const other = placeEnemy(w, 6, 9, 'basic', 'up') // 上半区、贴近玩家（旧 close 规则会抢主目标）
    const lower = placeEnemy(w, 4, 13, 'basic', 'up') // 下半区、无基地威胁（dBase 17）
    const threat = placeEnemy(w, 12, 2, 'basic', 'down') // 基地列南下直射威胁
    const hunts = inferGoals(w, { pickupRadius: 0, shoot: false })
      .filter((g) => g.type === GOAL_HUNT)
      .map((g) => g.trackId)
    expect(hunts).toEqual([threat.id, lower.id, other.id])
  })

  it('冰冻期路线耗时相近 ⇒ 优先沿途能捡到更多道具的路线', () => {
    const w = makeWorld()
    positionPlayer(w, 2, 2)
    w.freezeTimer = 5000
    const plain = placeEnemy(w, 2, 10, 'basic', 'up') // 下行路线（8 格，先放置 ⇒ id 更小）
    const along = placeEnemy(w, 10, 2, 'basic', 'up') // 右行路线（8 格）
    placeItem(w, 6, 2, 9103, 'star') // 在右行路线足迹上
    const hunts = inferGoals(w, { pickupRadius: 0, shoot: false })
      .filter((g) => g.type === GOAL_HUNT)
      .map((g) => g.trackId)
    expect(hunts[0]).toBe(along.id)
    expect(hunts[1]).toBe(plain.id)
  })

  it('冰冻期赶路去高优先级目标：允许转头顺手打其它冻住的敌人', () => {
    const w = makeWorld()
    positionPlayer(w, 4, 14, 'right')
    const p = w.player!
    p.nextFireInterval = 800
    p.lastFire = -9999
    p.lastTurnMs = -1_000_000
    const south = placeEnemy(w, 20, 10, 'armor', 'down')
    const decoy = placeEnemy(w, 4, 8, 'armor', 'down') // 正上方同列（中心行 9，非南下优先）
    const southThreatBefore = southLanePriorityThreat(w, south)
    w.freezeTimer = 5000
    expect(southThreatBefore).toBe(true)
    expect(southLanePriorityThreat(w, decoy)).toBe(false)
    const goals = inferGoals(w, { pickupRadius: 0, shoot: false })
    expect(goals.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(south.id)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const sim = new Simulation(w, ctl)
    let turnedUp = false
    for (let i = 0; i < 20; i++) {
      sim.tick()
      ctl.endFrame()
      if (w.player!.dir === 'up') turnedUp = true
    }
    expect(turnedUp).toBe(true)
  })

  it('冰冻期去主目标的顺路中价值道具（star）不再挂目标前；2026-12-25 起 HUNT 优先于中低价值 pickup', () => {
    const w = makeWorld()
    positionPlayer(w, 2, 2)
    w.freezeTimer = 5000
    const enemy = placeEnemy(w, 20, 2, 'basic', 'up')
    placeItem(w, 14, 2, 9104, 'star') // 玩家→敌人直线上的 12 格外（普通拾取半径外）
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupValueBonus: 4,
      shoot: false,
    })
    // 旧口径（2026-12-12）曾要求顺路 star 以 PICKUP priority=1 挂在 HUNT 前；
    // 2026-12-25 用户口径（hard-s08）修订：freeze 期 hunt 优先于中低价值 pickup，中价值到冰末最后 3 秒才捡。
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    if (pickup) expect(pickup.priority ?? 0).toBeLessThan(0)
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === enemy.id)).toBe(true)
    expect(goals.findIndex((g) => g.type === GOAL_HUNT)).toBeLessThan(
      goals.findIndex((g) => g.type === GOAL_PICKUP) === -1
        ? Number.POSITIVE_INFINITY
        : goals.findIndex((g) => g.type === GOAL_PICKUP),
    )
  })
})

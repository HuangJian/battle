/**
 * g5-t2500-rule-takeoff 0:07 确定性回归（2026-12-21 用户口径）：
 *   · 南下转直击敌车若纵坐标 ≥ 玩家纵坐标 × 2，纳入 HUNT 并优先于任何非 defend 目标；
 *   · 敌车绕钢横移途中（非朝下）也要识别，不能因当前朝向漏检；
 *   · 回防封路格在全图可达（东北角到基地侧封路格步行 > 24 格）；
 *   · 回防路线优先选南向路线（水带旁的东北角先向下）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule/types'
import { planPath } from '../../src/ai/rule/nav/navigation'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import {
  southDashActive,
  southDeepPriorityThreat,
  southDeepStrikeThreat,
  southDoubleBelow,
  southReturnWorthy,
  southRushBlockCell,
  southStrikeThreat,
  southUrgentStrikeTarget,
} from '../../src/ai/rule/goals/south-lane'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 92500, name: 'g5-t2500 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 120): World {
  const world = seedWorld(2500)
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
  return world
}

/** g5 stage 28 西侧结构：col0-1 的 rows16-17 是钢，迫使南下敌车右移到 col2 再下底行。 */
function addWestSteel(world: World): void {
  for (const r of [16, 17]) {
    world.tileMap.grid[r]![0] = 'steel'
    world.tileMap.grid[r]![1] = 'steel'
  }
  world.tileMap.rebuildBaseCache()
}

/** 地图东北水带：cols16-19 的 rows4-7 为水（从 col20 南下才能绕过）。 */
function addEastWater(world: World): void {
  for (let r = 4; r <= 7; r++) {
    for (let c = 16; c <= 19; c++) world.tileMap.grid[r]![c] = 'water'
  }
  world.tileMap.rebuildBaseCache()
}

describe('g5-t2500 replay fixes', () => {
  it('纵坐标 ≥ 玩家 2 倍且绕钢横移途中：识别为南下转直击并纳入立即回防', () => {
    const w = makeWorld()
    addWestSteel(w)
    const p = w.player!
    positionPlayer(w, 20, 4, 'down')
    const deep = placeEnemy(w, 0, 13, 'power', 'down')
    expect(southDoubleBelow(p, deep)).toBe(true)
    expect(southStrikeThreat(w, deep)).toBe(false) // 当前 col0 被钢挡住
    expect(southDeepStrikeThreat(w, p, deep)).toBe(true)
    expect(southReturnWorthy(w, p, deep)).toBe(true)
    expect(southUrgentStrikeTarget(w, p, null)?.id).toBe(deep.id)
    expect(southDashActive(w, p, deep)).toBe(true)
    // 绕钢横移阶段（dir=right）仍识别，不依赖当前朝向。
    deep.x = 1 * 16
    deep.y = 14 * 16
    deep.dir = 'right'
    expect(southDeepStrikeThreat(w, p, deep)).toBe(true)
    // 朝上远离基地的敌车不算南下转直击。
    deep.dir = 'up'
    expect(southDeepStrikeThreat(w, p, deep)).toBe(false)
    // 当前列一路无阻却横移的敌车不算「绕障碍南下」。
    deep.x = 8 * 16
    deep.y = 14 * 16
    deep.dir = 'right'
    expect(southDeepStrikeThreat(w, p, deep)).toBe(false)
    // 玩家已南下到敌车附近后不再满足 2 倍纵坐标 ⇒ 规则自动退出。
    deep.dir = 'down'
    positionPlayer(w, 20, 15, 'down')
    expect(southDoubleBelow(p, deep)).toBe(false)
    expect(southDeepStrikeThreat(w, p, deep)).toBe(false)
  })

  it('HUNT 优先级高于其它非 defend 目标：不 SHOOT、不捡普通道具', () => {
    const w = makeWorld()
    addWestSteel(w)
    const p = w.player!
    positionPlayer(w, 20, 4, 'down')
    const deep = placeEnemy(w, 0, 13, 'power', 'down')
    const close = placeEnemy(w, 21, 5, 'basic', 'right')
    w.powerUps.push(makePowerUp(20, 3, 'shield'))
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(deep.id)
    expect(out[0]!.tier).toBe('south_lane')
    expect(out.find((c) => c.tank.id === close.id)!.tier).toBe('close')
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupValueBonus: 4,
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
    })
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    expect(goals.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(deep.id)
  })

  it('东北角全图可达封路格：步行 > 24 格仍返回到基地侧底行封路位，且路线先南向', () => {
    const w = makeWorld()
    addWestSteel(w)
    addEastWater(w)
    const p = w.player!
    positionPlayer(w, 20, 4, 'down')
    const deep = placeEnemy(w, 0, 13, 'power', 'down')
    const block = southRushBlockCell(w, p, deep)
    expect(block).not.toBeNull()
    expect(block!.row).toBe(GRID - 2)
    expect(block!.col).toBe(BASE_POS.col - 3)
    const route = planPath(w, {
      from: { col: 20, row: 4 },
      to: { col: block!.col, row: block!.row },
      mode: 'normal',
      avoidTankBody: true,
    })
    expect(route.path.length).toBeGreaterThan(24)
    expect(route.path[0]).toBe('down')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    expect(ctl.chooseStance(p, deep)).toEqual(block)
    expect(
      (
        ctl as unknown as {
          stanceSelector: {
            state: {
              lastStrategy: string
              southInterceptSince: number
              southInterceptDir: string
              southInterceptFlips: number
              stanceCell: unknown
            }
          }
        }
      ).stanceSelector.state.lastStrategy,
    ).toBe('south-rush-block')
  })

  it('玩家中心列距敌车 <3 列：深南目标不升 south_lane 层，交给普通近身 HUNT', () => {
    const w = makeWorld()
    addWestSteel(w)
    const p = w.player!
    positionPlayer(w, 20, 4, 'down')
    const deep = placeEnemy(w, 0, 13, 'power', 'down')
    expect(southDeepStrikeThreat(w, p, deep)).toBe(true)
    const far: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, far)
    expect(far[0]!.tank.id).toBe(deep.id)
    expect(far[0]!.tier).toBe('south_lane')
    expect(far[0]!.threatensBase).toBe(true)
    // 玩家移到敌车同列附近（中心列距 2 < 3）：深南判据仍成立，但不再占 south_lane 层。
    positionPlayer(w, 2, 4, 'down')
    expect(southDeepStrikeThreat(w, p, deep)).toBe(true)
    expect(southDeepPriorityThreat(w, p, deep)).toBe(false)
    const near: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, near)
    const cand = near.find((c) => c.tank.id === deep.id)!
    expect(cand.tier).not.toBe('south_lane')
    expect(cand.threatensBase).toBe(false)
  })

  it('需要 ≥3 次转弯才进入直击基地/环墙位置：不提升 hunt 优先级', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 20, 4, 'down')
    const deep = placeEnemy(w, 0, 13, 'basic', 'down')
    // 当前列正前方被钢挡住（原判据仍能沿 ±2 格找到下到底行的列）。
    for (const r of [16, 17]) {
      w.tileMap.grid[r]![0] = 'steel'
      w.tileMap.grid[r]![1] = 'steel'
    }
    // 中段竖墙把直击列隔开，底行再放砖把捷径堵住：
    // 必须右转→下转→右转→下转（≥3 次）才能进直击位。
    for (let r = 0; r <= 14; r++) {
      w.tileMap.grid[r]![8] = 'steel'
      w.tileMap.grid[r]![9] = 'steel'
    }
    w.tileMap.grid[24]![6] = 'brick'
    w.tileMap.grid[24]![7] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(southDoubleBelow(p, deep)).toBe(true)
    expect(southStrikeThreat(w, deep)).toBe(false)
    expect(southDeepStrikeThreat(w, p, deep)).toBe(false)
    expect(southReturnWorthy(w, p, deep)).toBe(false)
  })
})

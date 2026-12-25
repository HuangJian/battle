/**
 * rule-ai-shoot-align-v3.test.ts — SHOOT 人类对齐 v3（`shootAlignV3`）机制契约（2026-12-25）。
 *
 * 目标：位置 SHOOT 的「拍」= 站到位（±3px）的拍：
 * 1) 在途（planner 选中新位 / 上一份是 SHOOT 但未覆盖 / 上一份在途小挪）不再发位置 `GOAL_SHOOT`，
 *    改发 `NAVIGATE`+`stanceHop`+`exactCell` 走向据守位；
 * 2) 到位（atStanceCell 精确 ±3px）才发位置 `GOAL_SHOOT`+`exactCell`；
 * 3) 据守预期按 `max(当前 LOS, 走廊 expectAtCell(holdHorizon))`（N11 默认 `shootHoldExpectMode:0`）；
 * 4) `GoalFeed` 透传在途小挪令牌（`pickShootPrev`），到位后计划器自然切换为 SHOOT；
 * 5) 缺省 `shootAlignV3:0` 行为与 N11 逐项相同（守卫/旧面板零变化）。
 */
import { describe, expect, it } from 'bun:test'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'
import { PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { anyInLine } from '../../src/ai/rule/goals/goal-shoot'
import { evalStanceLosAt } from '../../src/ai/rule/goals/shoot-stance'
import { expectAtCell } from '../../src/ai/rule/predict/stance-eval'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { GOAL_NAVIGATE, GOAL_SHOOT, type GoalTokenLike } from '../../src/ai/rule/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9978, name: 'shoot align v3 arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(43)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  for (const r of [23, 24, 25]) {
    world.tileMap.grid[r]![BASE_POS.col - 1] = 'brick'
    world.tileMap.grid[r]![BASE_POS.col + 2] = 'brick'
  }
  world.tileMap.grid[23]![BASE_POS.col] = 'brick'
  world.tileMap.grid[23]![BASE_POS.col + 1] = 'brick'
  world.spawnQueue = []
  world.tanks = []
  world.enemiesTotal = 20
  world.enemiesRemaining = 20
  world.enemiesSpawned = 0
  world.freezeTimer = 0
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = p.maxHp
  positionPlayer(world, 6, 18, 'up')
  world.tileMap.rebuildBaseCache()
  return world
}

/** 夹具 A：玩家 (6,18) 未精确站位，空地上静止敌车在 (8,8) → 入口选位器给出 (7,18)。 */
function makeEntryWorld(): World {
  const w = makeWorld()
  const e = placeEnemy(w, 8, 8, 'basic', 'up')
  e.moving = false
  e.vx = 0
  e.vy = 0
  w.tileMap.rebuildBaseCache()
  return w
}

function posShoots(goals: readonly GoalTokenLike[]): GoalTokenLike[] {
  return goals.filter((g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1)
}

function hopWalks(goals: readonly GoalTokenLike[]): GoalTokenLike[] {
  return goals.filter(
    (g) => g.type === GOAL_NAVIGATE && g.stanceHop === true && g.exactCell === true,
  )
}

function baseOpts(_w: World, extra: Record<string, unknown> = {}) {
  return {
    ...PANEL_GOAL_OPTIONS,
    prev: undefined,
    shootPrev: [] as GoalTokenLike[],
    ...extra,
  }
}

describe('SHOOT 对齐 v3：在途只发 NAVIGATE 小挪，到位才发位置 SHOOT', () => {
  it('入口选位（玩家未覆盖目标格）：缺省发位置 SHOOT(在途)；shootAlignV3=1 改发 NAVIGATE(stanceHop+exactCell) 且无 SHOOT', () => {
    const w = makeEntryWorld()
    const legacy = inferGoals(w, baseOpts(w, { shootAlignV3: 0 }))
    const legPos = posShoots(legacy)
    expect(legPos.length).toBeGreaterThan(0)
    // 夹具前提：玩家 (6,18) 不在目标 (7,18) 的 ±3px 覆盖内（旧口径属「在途 SHOOT」）
    const legCell = legPos[0]!.cell!
    expect(legCell).toBe(7 + 25 * 18)
    expect(Math.abs(w.player!.x - 7 * CELL) > 3 || Math.abs(w.player!.y - 18 * CELL) > 3).toBe(true)

    const v3 = inferGoals(w, baseOpts(w, { shootAlignV3: 1 }))
    expect(posShoots(v3).length).toBe(0)
    const walks = hopWalks(v3)
    expect(walks.length).toBeGreaterThan(0)
    expect(walks[0]!.cell).toBe(legCell)
  })

  it('在途锁存：shootPrev 里的 stanceHop+exactCell NAVIGATE 被 prevHopGoal 锁住，不每拍重挑、不先发 SHOOT', () => {
    const w = makeEntryWorld()
    // 上一份在途小挪目标 = (6,14)（远离玩家 (6,18)，且与入口选位器会给的 (7,18) 不同）
    const hopCell = 6 + 25 * 14
    const hop: GoalTokenLike = {
      type: GOAL_NAVIGATE,
      targetKind: 1,
      slot: 0,
      cell: hopCell,
      stanceHop: true,
      exactCell: true,
    }
    const v3 = inferGoals(w, baseOpts(w, { shootPrev: [hop], shootAlignV3: 1 }))
    expect(posShoots(v3).length).toBe(0)
    const walks = hopWalks(v3)
    expect(walks.length).toBeGreaterThan(0)
    expect(walks[0]!.cell).toBe(hopCell)

    // 缺省对照：不识别 shootPrev 里的 NAVIGATE（旧口径）→ 走入口选位发位置 SHOOT
    const legacy = inferGoals(w, baseOpts(w, { shootPrev: [hop], shootAlignV3: 0 }))
    expect(posShoots(legacy).length).toBeGreaterThan(0)
    expect(posShoots(legacy)[0]!.cell).toBe(7 + 25 * 18)
  })

  it('上一份是 SHOOT 但玩家已脱离覆盖（在途）：shootAlignV3=1 退回 NAVIGATE 小挪回原位，不再发在途 SHOOT', () => {
    const w = makeEntryWorld()
    // 上一份 SHOOT 在 (6,17) 正北 1 格；玩家在 (6,18) → 不在 ±3px 覆盖内
    const spot = 6 + 25 * 17
    const prev: GoalTokenLike = {
      type: GOAL_SHOOT,
      targetKind: 1,
      slot: 0,
      cell: spot,
      exactCell: true,
      stanceSince: w.frame,
      untilFrame: w.frame + 240,
    }
    const legacy = inferGoals(w, baseOpts(w, { shootPrev: [prev], shootAlignV3: 0 }))
    expect(posShoots(legacy).some((g) => g.cell === spot)).toBe(true)

    const v3 = inferGoals(w, baseOpts(w, { shootPrev: [prev], shootAlignV3: 1 }))
    expect(posShoots(v3).length).toBe(0)
    const walks = hopWalks(v3)
    expect(walks.length).toBeGreaterThan(0)
    expect(walks[0]!.cell).toBe(spot)
  })

  it('已覆盖目标格（±3px）：shootAlignV3=1 发位置 SHOOT+exactCell，不发在小挪 NAVIGATE', () => {
    const w = makeEntryWorld()
    const spot = 6 + 25 * 18
    const prev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spot,
        exactCell: true,
        stanceSince: w.frame,
        untilFrame: w.frame + 240,
      },
    ]
    const v3 = inferGoals(w, baseOpts(w, { shootPrev: prev, shootAlignV3: 1 }))
    const sp = posShoots(v3)
    expect(sp.length).toBeGreaterThan(0)
    expect(sp[0]!.cell).toBe(spot)
    expect(sp[0]!.exactCell).toBe(true)
    expect(hopWalks(v3).length).toBe(0)
  })
})

describe('SHOOT 对齐 v3：据守预期 = max(当前 LOS, 走廊 expectAtCell)', () => {
  it('当前 45 拍 LOS < 0.8 但 240 拍走廊预期 >= 0.8：V3 保持据守（缺省退出）', () => {
    const w = makeWorld()
    w.frame = 1000
    positionPlayer(w, 6, 16, 'up')
    const e = placeEnemy(w, 1, 1, 'basic', 'up')
    e.moving = true
    e.vx = 0
    e.vy = -e.speed
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    expect(defendThreats(w).length).toBe(0)
    expect(anyInLine(w, p, w.allTanks)).toBe(false)
    expect(evalStanceLosAt(w, p, w.allTanks, p.x, p.y, 45, 1).value).toBeLessThan(0.8)
    expect(expectAtCell(w, p, w.allTanks, 6, 16, 240)).toBeGreaterThanOrEqual(0.8)

    const spotCell = 6 + 25 * 16
    const prevShoot: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        stanceSince: w.frame - 200,
        untilFrame: w.frame + 300,
      },
    ]
    const common = {
      ...PANEL_GOAL_OPTIONS,
      prev: undefined,
      shootPrev: prevShoot,
      shootGraceTicks: 0,
      shootStaleTicks: 0,
      shootLowConfirmTicks: 0,
      shootRelocateWalk: 0,
      shootExitPreBase: 0,
      shootAlignV3: 0,
    }
    const legacy = inferGoals(w, common)
    expect(posShoots(legacy).some((g) => g.cell === spotCell)).toBe(false)

    const v3 = inferGoals(w, { ...common, shootAlignV3: 1 })
    expect(posShoots(v3).some((g) => g.cell === spotCell)).toBe(true)
  })
})

describe('SHOOT 对齐 v3：GoalFeed 集成（极小挪→到位→SHOOT）', () => {
  it('GoalFeed 透传 stanceHop+exactCell NAVIGATE：先以 NAVIGATE 走向目标格，抵达覆盖后 activeGoal 切为位置 SHOOT', () => {
    const w = makeEntryWorld()
    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const feed = new GoalFeed()
    const sim = new Simulation(w, ctl)
    const opts = { ...PANEL_GOAL_OPTIONS, shootAlignV3: 1 }
    let sawHop = false
    let sawShoot = false
    let shoolBeforeCovered = 0
    let hopCell = -1
    for (let i = 0; i < 240; i++) {
      feed.step(w, ctl, 12, opts)
      const ag = ctl.activeGoal
      if (ag) {
        if (ag.type === GOAL_NAVIGATE && ag.stanceHop === true && ag.exactCell === true) {
          sawHop = true
          if (hopCell < 0) hopCell = ag.cell ?? -1
        } else if (ag.type === GOAL_SHOOT && (ag.targetKind ?? 1) === 1) {
          const col = (ag.cell ?? 0) % 25
          const row = ((ag.cell ?? 0) / 25) | 0
          const at =
            Math.abs(w.player!.x - col * CELL) <= 3 && Math.abs(w.player!.y - row * CELL) <= 3
          if (!at) shoolBeforeCovered++
          if (at) sawShoot = true
        }
      }
      sim.tick()
      ctl.endFrame()
    }
    expect(sawHop).toBe(true)
    expect(hopCell).toBe(7 + 25 * 18)
    expect(sawShoot).toBe(true)
    // V3 契约：位置 SHOOT 一拍都不出现在未覆盖玩家时（不再有在途 SHOOT 拍）
    expect(shoolBeforeCovered).toBe(0)
  })
})

describe('SHOOT 对齐 v3：hop 在途开火不截停走位（死锁回归 2026-12-26）', () => {
  it('hop 令牌在途、玩家同格朝北有实弹射击解：不原地开火卡死，120 拍内到达目标格 ±4px', () => {
    const w = makeWorld()
    positionPlayer(w, 1, 16, 'up')
    // 正北同列静止敌车（不可移动、厚甲、不还击）：玩家朝北有精确射击解 ⇒ tryDirectFire 每拍都返回 true&firing。
    // 旧版 hopShootFire 在这里早返回 ⇒ 路径消费/`replanTimer` 永不推进、moveDir=null ⇒ 车钉死在 (1,16)。
    const e = placeEnemy(w, 1, 8, 'basic', 'up')
    e.moving = false
    e.vx = 0
    e.vy = 0
    e.speed = 0
    e.hp = 99999
    e.maxHp = 99999
    e.fireCooldown = 99999
    w.tileMap.rebuildBaseCache()

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([
      {
        type: GOAL_NAVIGATE,
        targetKind: 1,
        slot: 0,
        cell: 0 + 25 * 16,
        stanceHop: true,
        exactCell: true,
        alignV3: true,
      },
    ])
    let minX = w.player!.x
    let reachTick = -1
    for (let i = 0; i < 120; i++) {
      sim.tick()
      ctl.endFrame()
      const pp = w.player!
      minX = Math.min(minX, pp.x)
      if (reachTick < 0 && Math.abs(pp.x - 0 * CELL) <= 4 && Math.abs(pp.y - 16 * CELL) <= 4) {
        reachTick = i
      }
    }
    const p = w.player!
    expect(minX).toBeLessThan(16)
    expect(reachTick).toBeGreaterThanOrEqual(0)
    expect(reachTick).toBeLessThan(60)
    expect(Math.abs(p.x - 0 * CELL) <= 4 && Math.abs(p.y - 16 * CELL) <= 4).toBe(true)
  })
})

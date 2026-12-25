/**
 * spawn-base-threat.test.ts — 出生闪烁期（spawnTimer > 0）的基地威胁与开火时机（x202 g14）。
 *
 * 钉三件事：
 *   ① 出生位就能直射基地的敌车在闪烁期就进 `defendThreats` / `baseThreatTank` /
 *      `inferGoals`（立即 DEFEND + HUNT），不再等 60 拍无敌结束；
 *   ② 出生位威胁不到基地的闪烁期敌车不算；
 *   ③ 开火计算避开出生无敌：命中时刻必须落在 `spawnTimer` 结束之后（不提前打空气）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData, Tank } from '../../src/types'
import { Simulation } from '../../src/game/Simulation'
import { GoalController, GOAL_DEFEND, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { defendThreats } from '../../src/ai/rule/defend-threat'
import { cellShootsBase } from '../../src/ai/rule/base-threat'
import { RING_CELLS } from '../../src/utils/base-ring'
import { baseThreatTank } from '../../src/ai/rule/goal-base-alert'
import { hitAfterSpawnInvuln, spawnInvulnTicks } from '../../src/ai/rule/aim'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell } from '../../src/ai/rule/grid'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9911, name: 'spawn threat arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(17)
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
  p.x = 12 * CELL
  p.y = 13 * CELL
  return world
}

/** 在出生点（col,row 左上角）放一辆仍在闪烁的敌车。 */
function placeSpawningEnemy(
  w: World,
  col: number,
  row: number,
  dir: Tank['dir'] = 'down',
  spawnTimer = 1000,
): Tank {
  const e = placeEnemy(w, col, row, 'basic', dir)
  e.spawnTimer = spawnTimer
  return e
}

describe('出生闪烁期的基地威胁（x202 g14）', () => {
  it('出生位就能直射基地（col12,row0 朝下）⇒ 闪烁期立即进 DEFEND + HUNT', () => {
    const w = makeWorld()
    const e = placeSpawningEnemy(w, BASE_POS.col, 0, 'down')
    expect(e.spawnTimer).toBe(1000)
    expect(defendThreats(w).some((t) => t.id === e.id)).toBe(true)
    expect(baseThreatTank(w)?.id).toBe(e.id)
    const goals = inferGoals(w, { pickupRadius: 0, shoot: false })
    expect(goals.map((g) => g.type)).toContain(GOAL_DEFEND)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(e.id)
    expect(hunt?.defend).toBe(true)
  })

  it('出生位威胁不到基地（col2,row0 朝下）⇒ 闪烁期不算威胁', () => {
    const w = makeWorld()
    const e = placeSpawningEnemy(w, 2, 0, 'down')
    expect(defendThreats(w).some((t) => t.id === e.id)).toBe(false)
    expect(baseThreatTank(w)).toBeNull()
    const goals = inferGoals(w, { pickupRadius: 0, shoot: false })
    expect(goals.map((g) => g.type)).not.toContain(GOAL_DEFEND)
  })

  it('完整 DEFEND 判据：出生位只能打环墙（打不到基地本体）也算闪烁期威胁', () => {
    const w = makeWorld()
    // 完整环墙（8 砖）：出生位 (12,0) 车心 (13,1) 朝下正对环墙顶砖 (13,23)，
    // 直射基地本体为 false，但站在环墙射击位（onFiringPosition）⇒ 完整判据应纳入。
    for (const c of RING_CELLS) w.tileMap.set(c.col, c.row, 'brick')
    expect(cellShootsBase(w, 13, 1)).toBe(false)
    const e = placeSpawningEnemy(w, 12, 0, 'down')
    expect(defendThreats(w).some((t) => t.id === e.id)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, shoot: false })
    expect(goals.map((g) => g.type)).toContain(GOAL_DEFEND)
    expect(goals.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(e.id)
  })

  it('hitAfterSpawnInvuln：命中拍必须落在 spawnTimer 结束之后', () => {
    const e = placeSpawningEnemy(makeWorld(), 2, 0)
    expect(spawnInvulnTicks(e)).toBe(60)
    expect(hitAfterSpawnInvuln(e, 59)).toBe(false)
    expect(hitAfterSpawnInvuln(e, 59.5)).toBe(true) // ceil(59.5)=60 拍命中
    expect(hitAfterSpawnInvuln(e, 60)).toBe(true)
    e.spawnTimer = 1000 / 60 // 1 拍
    expect(hitAfterSpawnInvuln(e, 0.5)).toBe(true)
    e.spawnTimer = 0
    expect(hitAfterSpawnInvuln(e, 0.5)).toBe(true)
  })

  it('执行器锁定闪烁期敌车：开火命中落在无敌结束之后（不提前打空气）', () => {
    const w = makeWorld()
    // 玩家 (12,13) 正对出生位 (12,0)：同列直线，子弹飞 ~40 拍；出生无敌 60 拍。
    const p = w.player!
    p.dir = 'up'
    const e = placeSpawningEnemy(w, BASE_POS.col, 0, 'down')
    const c = centerCell(e)
    const goal: GoalTokenLike = {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
      matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, c.col, c.row),
      trackId: e.id,
    }
    const ctl = new GoalController(w)
    const sim = new Simulation(w, ctl)
    ctl.setGoals([goal])
    let firstFireTick = -1
    let hitTick = -1
    let firedBeforeHit = 0
    const hp0 = e.hp
    for (let t = 1; t <= 120; t++) {
      sim.tick()
      ctl.endFrame()
      for (const ev of w.consumeEvents()) {
        if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
          if (firstFireTick < 0) firstFireTick = t
          if (hitTick < 0) firedBeforeHit += 1
        }
        if (ev.type === 'enemy_hit' && ev.targetId === e.id && hitTick < 0) {
          hitTick = t
        }
      }
      if (hitTick >= 0) break
    }
    expect(firstFireTick).toBeGreaterThan(0)
    expect(hitTick).toBeGreaterThan(0)
    expect(e.hp).toBeLessThan(hp0)
    // 第一发就必须命中：若提前开火，子弹会在无敌期穿过，命中前会有 ≥2 发子弹。
    expect(firedBeforeHit).toBe(1)
    // 命中时 spawnTimer 已归零（落地后才可能造成伤害）。
    expect(e.spawnTimer).toBeLessThanOrEqual(0)
  })
})

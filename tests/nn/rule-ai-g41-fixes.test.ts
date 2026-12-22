/**
 * g41-t2000-rule-takeoff 0:04 问题的确定性回归（2026-12-20 用户口径）：
 *   player 对齐目标前，先预判敌车被自己卡住的位置能否直击基地/环墙；
 *   若是直击位，则不要站这个位——放敌车继续前行，在原位等待侧击机会，
 *   或换到其它不会把敌车顶在直击位的位置对枪。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { seedWorld, clearArena, placeEnemy } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { cellShootsBase } from '../../src/ai/rule/core/base-threat'
import { blocksEnemyIntoBaseLine, cellFiresBaseOrRing } from '../../src/ai/rule/predict/stance-eval'

function arena(ring: boolean): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const row = (r: number, s: string): void => {
    tiles[r] = s
  }
  row(24, '.'.repeat(12) + 'EE' + '.'.repeat(12))
  row(25, '.'.repeat(12) + 'EE' + '.'.repeat(12))
  if (ring) {
    // 环墙：基地上方/两侧一圈砖（左/右各 3 行 + 顶边）。
    tiles[23] = '.'.repeat(11) + 'bbbb' + '.'.repeat(11)
    for (const r of [23, 24, 25]) {
      tiles[r] = tiles[r]!.slice(0, 11) + 'b' + tiles[r]!.slice(12)
      tiles[r] = tiles[r]!.slice(0, 14) + 'b' + tiles[r]!.slice(15)
    }
  }
  return { id: 9941, name: 'g41 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 70, ring = false): World {
  const w = seedWorld(41)
  w.state = 'playing'
  w.loadStageData(arena(ring), 0)
  clearArena(w)
  if (ring) {
    // 只剩右侧环墙（g41 场景）：col14 的环墙砖挡住/可被直击。
    for (const r of [23, 24, 25]) w.tileMap.grid[r]![14] = 'brick'
    w.tileMap.rebuildBaseCache()
  }
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = baseHp
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.speed = 1.1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 786.5
  return w
}

function setupHorizEnemy(w: World, enemyX: number): { p: Tank; e: Tank } {
  const p = w.player!
  w.frame = 0
  const e = placeEnemy(w, enemyX, 16, 'basic', 'right')
  e.speed = 1.04
  e.vx = e.speed
  e.vy = 0
  e.hp = 145
  e.x = enemyX * CELL
  e.y = 16 * CELL
  p.x = 13 * CELL
  p.y = 14.37 * CELL
  p.dir = 'up'
  return { p, e }
}

describe('g41 0:04 预判直击位：不把前行敌车顶在直击基地/环墙位', () => {
  it('基地列裸奔：pick 到的前排站位 (13,16) 会把敌车卡在中心格 (12,17) 直击基地 ⇒ 改为驻留 (13,14) 等侧击', () => {
    const w = makeWorld(70)
    const { p, e } = setupHorizEnemy(w, 8.88)
    // 旧行为：前排轴向位 (13,16) 把右行敌车挡在基地列中心格 (12,17)——该格可直射基地。
    expect(cellShootsBase(w, 12, 17)).toBe(true)
    expect(blocksEnemyIntoBaseLine(w, e, 13, 16)).toBe(true)
    expect(blocksEnemyIntoBaseLine(w, e, 13, 14)).toBe(false)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const cell = ctl.chooseStance(p, e)
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    expect(cell).toEqual({ col: 13, row: 14 })
    expect(st.lastStrategy).toBe('pin-wait')
  })

  it('pin-wait 保持到敌车越过玩家：期间不切去其它会顶在直击位的正面站位，越过后释放', () => {
    const w = makeWorld(70)
    const { p, e } = setupHorizEnemy(w, 8.88)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    expect(ctl.chooseStance(p, e)).toEqual({ col: 13, row: 14 })
    // 敌车还在玩家左侧前行：继续原位驻留（即使粘滞/锁定计时已过）。
    w.frame += 30
    e.x = 11.5 * CELL
    expect(ctl.chooseStance(p, e)).toEqual({ col: 13, row: 14 })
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
    ).toBe('pin-wait')
    // 敌车越过玩家中心线（向右走远）：释放 pin-wait。
    e.x = 15.0 * CELL
    ctl.chooseStance(p, e)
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
    ).not.toBe('pin-wait')
  })

  it('环墙未破：中心格 (14,17) 直击环墙也判直击位；非直击列 (11,17) 不判', () => {
    const w = makeWorld(70, true)
    expect(cellShootsBase(w, 14, 17)).toBe(false)
    expect(cellFiresBaseOrRing(w, 14, 17)).toBe(true)
    expect(cellFiresBaseOrRing(w, 11, 17)).toBe(false)
    const { e } = setupHorizEnemy(w, 10)
    // 前排 (15,16) 会把右行敌车挡在中心格 (14,17)——直击环墙。
    expect(blocksEnemyIntoBaseLine(w, e, 15, 16)).toBe(true)
    expect(blocksEnemyIntoBaseLine(w, e, 12, 16)).toBe(false)
  })
})

/**
 * g20-t2000-rule-takeoff 两问题的确定性回归（2026-12-20 用户口径）：
 *   ① 0:05 冰期对齐目标后不开火、原地发呆数秒：冰冻期「能打到就不换位」的 HOLD 分支
 *      必须真的把这一枪打出去（freezeDrive 旧版只 setMove(null)）。
 *   ② 0:39 有敌车正沿底行直射基地/环墙，player 却被「远处预威胁截击」拉到别的列：
 *      tracked 自身是活跃直击位时不允许 edge-intercept 改去截击别人。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { freezeDrive } from '../../src/ai/rule/exec/drive'
import { GoalController } from '../../src/ai/rule'
import { laneAhead } from '../../src/ai/rule/core/seal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9920, name: 'g20 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 34): World {
  const w = seedWorld(20)
  w.state = 'playing'
  w.loadStageData(arena(), 0)
  clearArena(w)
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
  p.nextFireInterval = 800
  p.x = 4 * CELL
  p.y = 18 * CELL
  p.dir = 'down'
  return w
}

/** freezeDrive 的最小 ctl 替身：只实现它用到的接口。 */
function stubCtl(w: World): Record<string, unknown> & { world: World } {
  return {
    world: w,
    firing: false,
    fireAimDir: null as string | null,
    moved: null as string | null,
    forceMove(d: string) {
      this.moved = d
    },
    setMove(d: string | null) {
      this.moved = d
    },
    freezeStepShrinks: () => false,
  }
}

describe('g20 0:05 冰期对齐停顿必须开火', () => {
  it('freezeTimer>0、与目标同列对齐且射线可达 ⇒ freezeDrive 停在原位并开火', () => {
    const w = makeWorld()
    w.freezeTimer = 5000
    const p = w.player!
    const e = placeEnemy(w, 4, 21, 'power', 'down')
    e.vx = 0
    e.vy = 0
    const ctl = stubCtl(w)
    const handled = freezeDrive(ctl as unknown as GoalController, p, e as Tank)
    expect(handled).toBe(true)
    // 已对齐：不再移动，但要打出这一发。
    expect(ctl.moved).toBeNull()
    expect(ctl.firing).toBe(true)
    expect(ctl.fireAimDir).toBe('down')
  })
})

describe('g20 0:39 edge-intercept 不抢活跃直击位', () => {
  /** 基地 + 环墙（与 g41 用例同构）：base (12-13, 24-25)，环墙砖环绕。 */
  function baseArena(): StageData {
    const tiles: string[] = []
    for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
    tiles[24] = '.'.repeat(12) + 'EE' + '.'.repeat(12)
    tiles[25] = '.'.repeat(12) + 'EE' + '.'.repeat(12)
    tiles[23] = '.'.repeat(11) + 'bbbb' + '.'.repeat(11)
    for (const r of [23, 24, 25]) {
      tiles[r] = tiles[r]!.slice(0, 11) + 'b' + tiles[r]!.slice(12)
      tiles[r] = tiles[r]!.slice(0, 14) + 'b' + tiles[r]!.slice(15)
    }
    return { id: 99201, name: 'g20 base arena', tiles, enemies: ['basic'] }
  }

  function baseWorld(): World {
    const w = seedWorld(201)
    w.state = 'playing'
    w.loadStageData(baseArena(), 0)
    clearArena(w)
    w.spawnQueue = []
    w.tanks = []
    w.enemiesSpawned = 0
    w.enemiesTotal = 99
    w.enemiesRemaining = 99
    w.baseMaxHp = 120
    w.baseHp = 34 // edgeGateOpen：baseHp<=50
    const p = w.player!
    p.spawnTimer = 0
    p.shieldTimer = 0
    p.lastFire = -1_000_000
    p.lastTurnMs = -1_000_000
    p.x = 8 * CELL
    p.y = 10 * CELL
    p.dir = 'right'
    return w
  }

  it('tracked 沿底行直射环墙（lane=ring）⇒ 不发现远处下行的幻影截击目标', () => {
    const w = baseWorld()
    const p = w.player!
    const tracked = placeEnemy(w, 4, 23, 'power', 'right')
    tracked.vx = tracked.speed
    tracked.vy = 0
    expect(laneAhead(w, tracked)).toBe('base')
    // 远处下行 armor：downLaneFiringThreat 成立（底行向基地无钢）。
    const phantom = placeEnemy(w, 20, 16, 'armor', 'down')
    phantom.vx = 0
    phantom.vy = phantom.speed
    const ctl = new GoalController(w, { replanEvery: 30 })
    const sel = (
      ctl as unknown as {
        stanceSelector: {
          edgeInterceptCell: (player: Tank, enemy: Tank) => { col: number; row: number } | null
        }
      }
    ).stanceSelector
    const cell = sel.edgeInterceptCell(p, tracked)
    expect(cell).toBeNull()
    // 对照：tracked 不是活跃直击（换成静态远目标）时，幻影仍会被截击。
    const far = placeEnemy(w, 2, 6, 'basic', 'left')
    far.vx = 0
    far.vy = 0
    expect(sel.edgeInterceptCell(p, far)).not.toBeNull()
  })
})

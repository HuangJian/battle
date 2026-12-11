/**
 * goal-dispatch.test.ts — 冰期执行器调度层的相位切分（2026-12-12）。
 *
 * 口径（`DECISIONS §2026-12-12-freeze-phase-split`，两套人类语料配对实测）：
 * 冰期用固定优先级 `near`，解冻后用 `score`；状态（签名/skip/注入数）按模式各持一份，
 * 切相位不继承（与配对跑台的 `n2s` 臂同口径）。
 */
import { describe, expect, it } from 'bun:test'
import { POWERUP_DURATION_MS } from '../../src/constants'
import { GoalController, GoalDispatcher } from '../../src/nn/goal'
import type { World } from '../../src/game/World'
import { clearArena, makeEmptyStage, placeEnemy, seedWorld } from '../helpers'

function makeWorld(freezeTimer: number): World {
  const w = seedWorld(7)
  w.state = 'playing'
  w.loadStageData(makeEmptyStage(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.spawnTimer = 0
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  w.freezeTimer = freezeTimer
  return w
}

describe('GoalDispatcher：相位切分', () => {
  it('缺省：冰期 near、解冻后 score', () => {
    const d = new GoalDispatcher()
    expect(d.modeFor(makeWorld(POWERUP_DURATION_MS))).toBe('near')
    expect(d.modeFor(makeWorld(0))).toBe('score')
  })

  it('thawMode=null 不切（旧臂复现）', () => {
    const d = new GoalDispatcher({ thawMode: null })
    expect(d.modeFor(makeWorld(0))).toBe('near')
  })

  it('冰期模式缺省取 policy.mode；显式 freezeMode 优先', () => {
    expect(new GoalDispatcher({ policy: { mode: 'combat' } }).modeFor(makeWorld(1))).toBe('combat')
    expect(
      new GoalDispatcher({ policy: { mode: 'near' }, freezeMode: 'score' }).modeFor(makeWorld(1)),
    ).toBe('score')
  })

  it('反向切分（s2n 臂）：冰期 score、解冻 near', () => {
    const d = new GoalDispatcher({ freezeMode: 'score', thawMode: 'near' })
    expect(d.modeFor(makeWorld(1))).toBe('score')
    expect(d.modeFor(makeWorld(0))).toBe('near')
  })

  it('状态按模式隔离：同模式签名不变不重注入，切模式首拍重新注入', () => {
    const w = makeWorld(POWERUP_DURATION_MS)
    placeEnemy(w, 4, 4) // 空场没有可站目标（基地顶点被 2×2 覆盖），放一辆敌车让计划非空
    const ctl = new GoalController(w)
    const d = new GoalDispatcher()
    d.tick(ctl, w)
    const frozenInjects = d.injects
    expect(frozenInjects).toBe(1)
    d.tick(ctl, w)
    expect(d.injects).toBe(frozenInjects)
    w.freezeTimer = 0
    d.tick(ctl, w)
    expect(d.injects).toBe(frozenInjects + 1)
  })
})

import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { normalizeGoals } from '../../src/ai/rule/goals/goal-normalize'
import { planGoals } from '../../src/ai/rule/goals/goal-planner'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule/types'

function makeWorld(): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9903, name: 'target-priority arena', tiles, enemies: ['basic'] }
  const world = seedWorld(17)
  world.state = 'playing'
  world.loadStageData(stage, 0)
  clearArena(world)
  world.tanks = []
  world.spawnQueue = []
  world.baseMaxHp = 120
  world.baseHp = 70
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 20 * CELL
  p.y = 2 * CELL
  p.dir = 'right'
  return world
}

describe('target-priority：nearLead 完整规格（R1）', () => {
  it('触发：defending + lowBase + dBase(best)>=18 + 更近的 dBase<=12 活敌 ⇒ 夺回主目标', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 0, 0, 'basic', 'up') // dBase 36，defend
    const near = placeEnemy(w, 10, 22, 'basic', 'up') // dBase 4，非南下
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(near.id)
    expect(out[0]!.tier).toBe('general')
  })

  it('不触发：lowBase 不成立（基地满血）⇒ defend 保持第一', () => {
    const w = makeWorld()
    w.baseHp = 120
    const far = placeEnemy(w, 0, 0, 'basic', 'up')
    const near = placeEnemy(w, 10, 22, 'basic', 'up')
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(far.id)
    expect(out.some((c) => c.tank.id === near.id)).toBe(true)
  })

  it('不触发：bestThreatensBase 为真 ⇒ 不让位', () => {
    const w = makeWorld()
    // (12,2) 朝下沿基地列（laneAhead==='base'，且 dBase 22>=18）⇒ bestThreatensBase 真。
    const far = placeEnemy(w, 12, 2, 'basic', 'down')
    const near = placeEnemy(w, 10, 22, 'basic', 'up')
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(far.id)
    expect(out[0]!.threatensBase).toBe(true)
    expect(out.some((c) => c.tank.id === near.id)).toBe(true)
  })

  it('南下车（southLanePriorityThreat）也满足 nearLead 候选', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 0, 0, 'basic', 'up') // dBase 36
    const south = placeEnemy(w, 16, 10, 'basic', 'down') // dBase 18，南下直射
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(south.id)
  })

  it('dBase(t) >= dBase(best) 被排除（即使南下）', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 4, 10, 'basic', 'up') // dBase 20，defend
    const south = placeEnemy(w, 16, 10, 'basic', 'down') // dBase 18 < 20 ⇒ 会触发
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(south.id)
    // 主目标 dBase 22；南下车 dBase 也 =22（>= best）⇒ 被排除，defend 保持第一。
    const w2 = makeWorld()
    const far2 = placeEnemy(w2, 0, 14, 'basic', 'up') // dBase 22
    const south2 = placeEnemy(w2, 15, 6, 'basic', 'down') // center(16,7) dBase 21，南下
    const out2: TargetCandidate[] = []
    rankTargets(w2, w2.player, { defendIds: new Set([far2.id]), defending: true }, out2)
    expect(out2[0]!.tank.id).toBe(far2.id)
    const c2 = out2.find((c) => c.tank.id === south2.id)
    expect(c2?.tier).toBe('south_lane')
  })

  it('非南下且 dBase>12 的候选不合格', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 0, 0, 'basic', 'up') // dBase 36
    const mid = placeEnemy(w, 0, 14, 'basic', 'up') // dBase 22，<36 但 >12 且非南下
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(far.id)
    expect(out.some((c) => c.tank.id === mid.id)).toBe(true)
  })
})

describe('target-priority：单一 tier 总排序 / base_ahead 门控', () => {
  it('base_now 高于 defend', () => {
    const w = makeWorld()
    const now = placeEnemy(w, 12, 8, 'basic', 'down') // lane base
    const def = placeEnemy(w, 0, 0, 'basic', 'up')
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([def.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(now.id)
    expect(out[0]!.tier).toBe('base_now')
  })

  it('south_lane > close > general', () => {
    const w = makeWorld()
    w.player!.x = 5 * CELL
    w.player!.y = 18 * CELL
    const close = placeEnemy(w, 5, 16, 'basic', 'up') // 距玩家 2 ≤5
    const south = placeEnemy(w, 16, 12, 'basic', 'down')
    const general = placeEnemy(w, 0, 0, 'basic', 'up')
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set(), nearBase: false }, out)
    expect(out.map((c) => c.tank.id)).toEqual([south.id, close.id, general.id])
  })

  it('base_ahead 仅在门控满足时产出候选', () => {
    const w = makeWorld()
    w.player!.x = 10 * CELL
    w.player!.y = 20 * CELL
    // 横移车（当前不直射、预测路径进入基地直射列）。
    const mover = placeEnemy(w, 8, 22, 'basic', 'right')
    const outOff: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      { defendIds: new Set(), huntBaseAhead: false, baseAheadTicks: 100 },
      outOff,
    )
    expect(outOff.some((c) => c.tier === 'base_ahead')).toBe(false)
    // 门控开：huntBaseAhead + playerRow>=18 + baseFlatFace<=0 ⇒ base_ahead。
    const outOn: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      {
        defendIds: new Set(),
        huntBaseAhead: true,
        baseAheadTicks: 100,
        baseFlatFace: 0,
        playerRow: 20,
      },
      outOn,
    )
    const cand = outOn.find((c) => c.tank.id === mover.id)
    expect(cand?.tier).toBe('base_ahead')
    // baseFlatFace>0 或 player row<18 ⇒ 门控失败，不产出 base_ahead。
    const outFace: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      {
        defendIds: new Set(),
        huntBaseAhead: true,
        baseAheadTicks: 100,
        baseFlatFace: 1,
        playerRow: 20,
      },
      outFace,
    )
    expect(outFace.some((c) => c.tier === 'base_ahead')).toBe(false)
    const outRow: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      {
        defendIds: new Set(),
        huntBaseAhead: true,
        baseAheadTicks: 100,
        baseFlatFace: 0,
        playerRow: 10,
      },
      outRow,
    )
    expect(outRow.some((c) => c.tier === 'base_ahead')).toBe(false)
    expect(GRID).toBeGreaterThan(0)
    expect(BASE_POS.col).toBe(12)
  })
})

describe('goal 规范化 / planner 显式模式', () => {
  it('priority 最优先；SHOOT×HUNT 与 DEFEND×SHOOT 互斥；去重', () => {
    const goals = normalizeGoals([
      { type: GOAL_HUNT, targetKind: 2, trackId: 1, cell: 2 },
      { type: GOAL_SHOOT, targetKind: 1, cell: 3 },
      { type: GOAL_HUNT, targetKind: 2, trackId: 1, cell: 2 },
      { type: GOAL_PICKUP, targetKind: 1, cell: 9, priority: 1 },
    ])
    expect(goals.map((g) => g.type)).toEqual([GOAL_PICKUP, GOAL_SHOOT])
    const def = normalizeGoals([
      { type: GOAL_SHOOT, targetKind: 1, cell: 1 },
      { type: GOAL_DEFEND, targetKind: 0, cell: -1 },
      { type: GOAL_HUNT, targetKind: 2, trackId: 2 },
    ])
    expect(def.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    expect(def.some((g) => g.type === GOAL_DEFEND)).toBe(true)
  })

  it('planner=singlePrimary 不凭 freezeTimer=0 推断 normal（thaw 期仍走 freeze 编排）', () => {
    const w = makeWorld()
    w.freezeTimer = 0
    w.enemiesRemaining = 2
    const plan = planGoals(w, {}, { planner: 'singlePrimary', freezePolicy: { mode: 'combat' } })
    expect(plan.mode).toBe('freeze')
    expect(plan.phase).toBeDefined()
  })
})

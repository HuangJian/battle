/**
 * goal-freeze.test.ts — 冰期目标编排（`planFreezeGoals`）与「顺路拾取」契约（2026-12-11）。
 *
 * 口径：FREEZE 是**阶段**不是目标（plan §4.2 G-5）。冰期优先级由人类录像普查
 * （`tools/sim/human-replay/freeze-census.ts`，83 段 / 97k 冻结拍）定值：
 *   · 基地威胁（冰后一发拆家）> 冻结道具（捡到 +20s 零风险）> 交战（≤engageCells）＞ 拾取；
 *   · 「顺路拾取」只挂 `detour`（临时目的地），不占目标槽、不重置追击状态。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, POWERUP_DURATION_MS } from '../../src/constants'
import { BASE_POS } from '../../src/constants'
import type { World } from '../../src/game/World'
import { GoalController } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell } from '../../src/ai/rule/grid'
import { freezePhaseOf, freezeRemaining, planFreezeGoals } from '../../src/ai/rule/freeze'
import { GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import { clearArena, makeEmptyStage, makePowerUp, placeEnemy, seedWorld } from '../helpers'

function makeWorld(): World {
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
  p.x = 6 * CELL
  p.y = 10 * CELL
  p.dir = 'up'
  w.freezeTimer = POWERUP_DURATION_MS
  return w
}

function huntToken(
  world: World,
  enemyId: number,
): { type: number; targetKind: number; cell: number; matchKey: number; trackId: number } {
  const e = world.allTanks.find((t) => t.id === enemyId)!
  const c = centerCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    cell: 0,
    matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, c.col, c.row),
    trackId: e.id,
  }
}

describe('freezePhaseOf：早/中/后期阈值', () => {
  it('>66% early · 25–66% mid · ≤25% late', () => {
    expect(freezePhaseOf(1)).toBe('early')
    expect(freezePhaseOf(0.67)).toBe('early')
    expect(freezePhaseOf(0.66)).toBe('mid')
    expect(freezePhaseOf(0.26)).toBe('mid')
    expect(freezePhaseOf(0.25)).toBe('late')
    expect(freezePhaseOf(0)).toBe('late')
  })

  it('freezeRemaining 归一化并截断到 1（叠加不放大阶段）', () => {
    const w = makeWorld()
    expect(freezeRemaining(w)).toBe(1)
    w.freezeTimer = POWERUP_DURATION_MS / 2
    expect(freezeRemaining(w)).toBeCloseTo(0.5, 6)
    w.freezeTimer = 0
    expect(freezeRemaining(w)).toBe(0)
  })
})

describe('planFreezeGoals：优先级排列', () => {
  it('冻结道具优先于交战（捡到 = +20s 零风险窗口）', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 6, 'basic', 'down') // 敌距 4
    const pu = makePowerUp(2, 10, 'freeze')
    w.powerUps.push(pu)

    // s36（2026-12-22 用户口径）：freeze 期间任何地点掉落的 freeze 都必须立即捡，
    // 旧 A/B 开关 freezeItemFirst:false 不再压过它。
    const off = planFreezeGoals(w, { mode: 'combat', freezeItemFirst: false })
    expect(off.goals[0]!.type).toBe(GOAL_PICKUP)
    expect(off.reason).toBe('pickup')

    const on = planFreezeGoals(w, { mode: 'combat', freezeItemFirst: true })
    expect(on.goals[0]!.type).toBe(GOAL_PICKUP)
    expect(on.reason).toBe('pickup')
  })

  it('交战半径内先打（combat 模式）；敌远才捡', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 4, 'basic', 'down') // 敌距 6（中心格口径）
    // s36：tank/star 10 格内必捡；这里改用非必捡道具（shield）保持 combat 优先级契约。
    const pu = makePowerUp(6, 8, 'shield') // 道具距 ~3
    w.powerUps.push(pu)
    // 贴脸道具但敌人在交战圈内：combat 仍先打
    const near = planFreezeGoals(w, { mode: 'combat' })
    expect(near.goals[0]!.type).toBe(GOAL_HUNT)
    // underfoot（≤2 格）覆盖为「先捡」
    const foot = planFreezeGoals(w, { mode: 'underfoot' })
    expect(foot.goals[0]!.type).toBe(GOAL_PICKUP)
  })

  it('基地威胁压过一切（冰后一发拆家）', () => {
    const w = makeWorld()
    placeEnemy(w, 12, 20, 'basic', 'down') // 正对基地
    // s36：freeze 道具本身必捡（压过 base）；这里用非必捡道具测 base 优先级仍最高。
    const pu = makePowerUp(6, 10, 'shield')
    w.powerUps.push(pu)
    const plan = planFreezeGoals(w, { mode: 'combat', freezeItemFirst: true })
    expect(plan.reason).toBe('base')
    expect(plan.goals[0]!.type).toBe(GOAL_HUNT)
  })
})

describe('planFreezeGoals：顺路拾取（并行载具）', () => {
  it('HUNT 主目标 + 路上的道具 ⇒ detour 指向道具格，不占目标槽', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 4, 'basic', 'down') // 玩家 (6,10) → 敌 (6,4)：直线向上
    // s36：star 10 格内必捡（会占主槽）；detour 契约改用非必捡道具 shield。
    const pu = makePowerUp(6, 7, 'shield') // 同一条线上
    w.powerUps.push(pu)

    const plan = planFreezeGoals(w, { mode: 'combat', onRoutePickupCells: 2 })
    expect(plan.goals.length).toBe(1)
    expect(plan.goals[0]!.type).toBe(GOAL_HUNT)
    expect(plan.detour).toBeDefined()
    expect(plan.detour!.itemId).toBe(pu.id)
  })

  it('绕行超过阈值 ⇒ 不挂 detour', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 4, 'basic', 'down')
    // 中心格口径：玩家 (7,11)、敌 (7,5)、道具 (1,12) ⇒ 绕行 = 7+13 − 6 = 14
    const pu = makePowerUp(0, 11, 'shield')
    w.powerUps.push(pu)

    const plan = planFreezeGoals(w, { mode: 'combat', onRoutePickupCells: 3 })
    expect(plan.detour).toBeUndefined()
    const wide = planFreezeGoals(w, { mode: 'combat', onRoutePickupCells: 14 })
    expect(wide.detour!.itemId).toBe(pu.id)
  })

  it('将过期（按最慢路线赶不上）的道具不挂 detour', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 4, 'basic', 'down')
    const pu = makePowerUp(6, 7, 'star', { lifeTimer: 19990 })
    w.powerUps.push(pu)
    const plan = planFreezeGoals(w, { mode: 'combat', onRoutePickupCells: 2 })
    expect(plan.detour).toBeUndefined()
  })
})

describe('GoalController：顺路拾取的生命周期', () => {
  it('道具消失 ⇒ 自动清除 detour（不动主线目标）', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 6, 4, 'basic', 'down')
    const ctl = new GoalController(w, { holdFire: false, fireStep: false } as never)
    ctl.setGoals([huntToken(w, enemy.id)])
    const pu = makePowerUp(6, 9, 'star')
    w.powerUps.push(pu)

    ctl.setDetour({ col: 6, row: 9 }, pu.id)
    expect(ctl.detourItem).toBe(pu.id)
    ctl.endFrame()
    ctl.getMoveDirection()
    expect(ctl.detourItem).toBe(pu.id)

    pu.alive = false
    ctl.endFrame()
    ctl.getMoveDirection()
    expect(ctl.detourItem).toBeNull()
  })

  it('足迹已覆盖 detour 格 ⇒ 立即清除', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 6, 4, 'basic', 'down')
    const ctl = new GoalController(w, { holdFire: false, fireStep: false } as never)
    ctl.setGoals([huntToken(w, enemy.id)])
    const pu = makePowerUp(6, 10, 'star')
    w.powerUps.push(pu)
    ctl.setDetour({ col: 6, row: 10 }, pu.id)
    ctl.endFrame()
    ctl.getMoveDirection()
    expect(ctl.detourItem).toBeNull()
  })

  it('setGoals 清空上一个 detour（换目标不带旧顺路）', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 6, 4, 'basic', 'down')
    const ctl = new GoalController(w, { holdFire: false, fireStep: false } as never)
    ctl.setGoals([huntToken(w, enemy.id)])
    const pu = makePowerUp(6, 9, 'star')
    w.powerUps.push(pu)
    ctl.setDetour({ col: 6, row: 9 }, pu.id)
    expect(ctl.detourItem).toBe(pu.id)
    ctl.setGoals([huntToken(w, enemy.id)])
    expect(ctl.detourItem).toBeNull()
  })
})

describe('planFreezeGoals：score 模式（A* 距离打分）', () => {
  it('道具 A* 更近 ⇒ 先捡；敌人更近 ⇒ 先打', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 4, 'basic', 'down')
    const near = makePowerUp(6, 9, 'star')
    w.powerUps.push(near)
    const plan = planFreezeGoals(w, {
      mode: 'score',
      freezeItemBonusCells: 0,
      specialItemBonusCells: 0,
    })
    expect(plan.goals[0]!.type).toBe(GOAL_PICKUP)

    near.alive = false
    const far = makePowerUp(0, 0, 'star')
    w.powerUps.push(far)
    const plan2 = planFreezeGoals(w, {
      mode: 'score',
      freezeItemBonusCells: 0,
      specialItemBonusCells: 0,
    })
    expect(plan2.goals[0]!.type).toBe(GOAL_HUNT)
  })

  it('固定优先级选靶：最近邻 ±2 内优先「一发可杀」的低血敌车（满血 armor 4 发让位）', () => {
    const w = makeWorld()
    const armor = placeEnemy(w, 6, 6, 'armor', 'down')
    armor.hp = 400
    const weak = placeEnemy(w, 6, 5, 'basic', 'down')
    weak.hp = 10
    const plan = planFreezeGoals(w, { mode: 'near' })
    expect(plan.goals[0]!.type).toBe(GOAL_HUNT)
    expect(plan.goals[0]!.trackId).toBe(weak.id)
  })

  it('中/后期给基地威胁敌人折扣：普通敌人更近也先清威胁', () => {
    const w = makeWorld()
    // 基地威胁：基地列正上方、朝下（laneAhead = base）
    const threat = placeEnemy(w, BASE_POS.col, 20, 'basic', 'down')
    // 另一个普通敌人贴脸（A* 更近）
    placeEnemy(w, 6, 8, 'basic', 'down')
    w.freezeTimer = POWERUP_DURATION_MS * 0.5 // mid
    const plan = planFreezeGoals(w, { mode: 'score', baseThreatBonusCells: 20 })
    expect(plan.reason).toBe('base')
    expect(plan.goals[0]!.trackId).toBe(threat.id)
  })
})

describe('GoalController：HUNT 停滞放弃（stallAbandonTicks）', () => {
  it('同样的格、零命中、到点 ⇒ 判 unreachable 并弹槽', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 6, 4, 'basic', 'down')
    const ctl = new GoalController(w, { stallAbandonTicks: 40 } as never)
    ctl.setGoals([huntToken(w, enemy.id)])
    // 直接驱动纯规则（避开 A*/引擎，只验证「停滞 ⇒ 弹槽」这一条）
    const rule = ctl as unknown as { stallCheck(p: NonNullable<World['player']>): boolean }
    for (let i = 0; i < 40; i++) {
      w.frame += 1
      expect(rule.stallCheck(w.player!)).toBe(false)
    }
    w.frame += 1
    expect(rule.stallCheck(w.player!)).toBe(true)
    expect(ctl.stats.unreachable).toBe(1)
    expect(ctl.activeIndex).toBe(1)
  })

  it('离开锚点 3 格或命中都会重置计时', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 6, 4, 'basic', 'down')
    const ctl = new GoalController(w, { stallAbandonTicks: 40 } as never)
    ctl.setGoals([huntToken(w, enemy.id)])
    const rule = ctl as unknown as { stallCheck(p: NonNullable<World['player']>): boolean }
    for (let i = 0; i < 30; i++) {
      w.frame += 1
      rule.stallCheck(w.player!)
    }
    // 走开 3 格 ⇒ 重新计时，不会在 40 拍时弹槽
    w.player!.x += 3 * CELL
    w.frame += 1
    rule.stallCheck(w.player!)
    for (let i = 0; i < 20; i++) {
      w.frame += 1
      expect(rule.stallCheck(w.player!)).toBe(false)
    }
    expect(ctl.stats.unreachable).toBe(0)
  })
})

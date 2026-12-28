/**
 * hard-s03-base-l1-t45-seed43895733.replay（stage 2 Steel Fortress / seed 43895733 / 满池 id=457）问题2 回归：
 *
 * 问题2（t1679）：玩家在底行等待截击 `southStrikeThreat` 敌车 `#22`（距底行还需 ~212 拍），身边正东 64px 有
 *   `frenzy` 道具 `#271`（不在 `DEFEND_VALUE_PICKUPS` 内）且往返只需 ~88 拍，却被 ST 拾取类型/降级门压制不动。
 *   用户口径：player 在底行等待截击 southStrikeThreat 敌车时，如果来回捡取道具的时间 ≤ 目标敌车潜入底行
 *   的时间，应捡尽捡！
 *
 * 注：本录像问题1（「SHOOT/自由 HUNT 期间不进入敌人火线、等敌人经过侧击」）已做多层次共 6 版满池实测，
 *   全部为净负且 gameover 拆家增加（详见 docs/rule-ai-decisions.md 当日 s03-t45 条目否决清单），按方法论 §5
 *   否决 P1 代码、未纳入交付；此处只保留已交付的问题2 测试契约。
 *
 * 纯手工固定 seed 布景（无 Math.random()、不读本地未跟踪录像），只 import 基线已有导出符号。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { PowerUp } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { planGoals } from '../../src/ai/rule/goals/goal-planner'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { GOAL_PICKUP } from '../../src/ai/rule/contracts/types'

function makeArena(seed: number, baseHp: number): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.rules = { ...w.rules, turnCooldownMs: 200 }
  w.loadStageData(
    {
      id: 1,
      name: 's03-t45 arena',
      tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
      enemies: ['basic'],
    } as never,
    0,
  )
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.baseHp = baseHp
  w.baseMaxHp = 120
  w.frame = 1679
  return w
}

describe('s03-t45 问题2：底行等待截击 southStrikeThreat 时，往返 ≤ 潜入底行时间则安全应捡尽捡', () => {
  function putItem(w: World, type: PowerUp['type'], x: number, y: number): PowerUp {
    const pu: PowerUp = {
      id: 900271,
      type,
      x,
      y,
      w: CELL * 2,
      h: CELL * 2,
      alive: true,
      blinkTimer: 0,
      lifeTimer: 0,
    }
    w.addPowerUp(pu)
    return pu
  }

  function makeBottomWaitScene(puType: PowerUp['type'], threatY: number, puX = 336, puY = 384) {
    const w = makeArena(43895733, 20)
    positionPlayer(w, 17, 24, 'down') // 玩家在底行 (x=272, y=384)，southRowsToBottom=0
    const p = w.player!
    p.speed = 1.1
    p.moving = false
    p.vx = 0
    p.vy = 0
    p.lastFire = w.frame * TICK_MS
    p.nextFireInterval = 800
    const e = placeEnemy(w, 22, 11, 'basic', 'down')
    e.x = 352
    e.y = threatY
    e.dir = 'down'
    e.vx = 0
    e.vy = e.speed
    e.moving = true
    e.hp = 250
    e.spawnTimer = 0
    e.lastFire = w.frame * TICK_MS
    e.nextFireInterval = 850
    putItem(w, puType, puX, puY)
    return { w, p, e }
  }

  function hasHighPriorityPickupOn(
    goals: ReadonlyArray<{ type: number; priority?: number; cell?: number }>,
    puX: number,
    puY: number,
  ): boolean {
    return goals.some((g) => {
      if (g.type !== GOAL_PICKUP || g.priority !== 1 || g.cell === undefined) return false
      const col = g.cell % 25
      const row = (g.cell / 25) | 0
      return (
        col * CELL < puX + CELL * 2 &&
        col * CELL + CELL * 2 > puX &&
        row * CELL < puY + CELL * 2 &&
        row * CELL + CELL * 2 > puY
      )
    })
  }

  it('正例（t1679 同构）：frenzy 在正东 64px（往返约 90 拍 ≤ ST 到底行 ~212 拍）⇒ planGoals 发 priority=1 的 PICKUP', () => {
    const { w, e } = makeBottomWaitScene('frenzy', 175, 336, 384)
    expect(southStrikeThreat(w, e)).toBe(true)
    const goals = planGoals(w, { ...PANEL_GOAL_OPTIONS } as never).goals
    expect(hasHighPriorityPickupOn(goals, 336, 384)).toBe(true)
  })

  it('正例对照（来回时间 > 潜入底行时间不抢）：ST 距底行仅 ~29px（~30 拍到底行）⇒ 不发 priority=1 强抢 PICKUP', () => {
    const { w, e } = makeBottomWaitScene('frenzy', 355, 336, 384)
    expect(southStrikeThreat(w, e)).toBe(true)
    const goals = planGoals(w, { ...PANEL_GOAL_OPTIONS } as never).goals
    expect(hasHighPriorityPickupOn(goals, 336, 384)).toBe(false)
  })

  it('正例对照（低价值道具不值离开截击位）：身边低价值 decoy 竞速虽赢也不被本规则提为 priority=1', () => {
    const { w, e } = makeBottomWaitScene('decoy', 175, 336, 384)
    expect(southStrikeThreat(w, e)).toBe(true)
    const goals = planGoals(w, { ...PANEL_GOAL_OPTIONS } as never).goals
    expect(hasHighPriorityPickupOn(goals, 336, 384)).toBe(false)
  })

  it('正例（star 同属直接火力增益）：star 在正东 64px 且行程充足 ⇒ planGoals 发 priority=1 的 PICKUP', () => {
    const { w, e } = makeBottomWaitScene('star', 175, 336, 384)
    expect(southStrikeThreat(w, e)).toBe(true)
    const goals = planGoals(w, { ...PANEL_GOAL_OPTIONS } as never).goals
    expect(hasHighPriorityPickupOn(goals, 336, 384)).toBe(true)
  })

  it('收窄对照（非火力中价值不强抢）：竞速虽赢但道具为 tank ⇒ 不被本规则提为 priority=1', () => {
    const { w, e } = makeBottomWaitScene('tank', 175, 336, 384)
    expect(southStrikeThreat(w, e)).toBe(true)
    const goals = planGoals(w, { ...PANEL_GOAL_OPTIONS } as never).goals
    expect(hasHighPriorityPickupOn(goals, 336, 384)).toBe(false)
  })

  it('收窄对照（临界底行窗口不离开守位）：reach≈103 拍（<120 从容窗口）但往返仍小于 reach ⇒ 不发强抢 PICKUP', () => {
    const { w, e } = makeBottomWaitScene('frenzy', 280, 336, 384)
    expect(southStrikeThreat(w, e)).toBe(true)
    const goals = planGoals(w, { ...PANEL_GOAL_OPTIONS } as never).goals
    expect(hasHighPriorityPickupOn(goals, 336, 384)).toBe(false)
  })
})

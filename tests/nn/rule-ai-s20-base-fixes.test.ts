/**
 * Rule AI 2026-12-25 hard-s20-base-l3-t30-seed43895732.replay 回归（Bastion / stageIndex=19）。
 *
 * 问题（tick 1264）：玩家在中路 row9 停射后右移，西侧南下 `southStrikeThreat`（basic #2）
 * 目标已切成 `t8:id2`、路径首步已是 `down`，但 `applyHoldGate` 在 `turnDefer=true` 时
 * 仍用 `heldTicks < TURN_HOLD_TICKS(13)` 强锁旧方向 `right`，冲过拐角后再锁 `left`，
 * 在 row9 来回晃到基地被拆。口径：引擎换向冷却已过时应立即按路径转向，不要叠旧保持闸。
 *
 * 钉：
 * ① `applyHoldGate(turnDefer=true)` 在「停步后刚起步 heldTicks ≤ 2 的垂直路径转弯」放行
 *   （冷却已过 → down 立即生效；冷却中 → 仍等）；相反方向急回头与已连续行走的保持闸仍保留；
 * ② 旧的 `turnDefer=false` 13 拍保持闸契约不变；
 * ③ t1264 几何（Bastion、已清砖、南下列与玩家位置/状态）：目标优先 HUNT 南下车，
 *    带残留 heldDir=right/heldTicks=2 起步时也必须立即转向 down，而不是锁 right 13 拍。
 */
import { describe, expect, it } from 'bun:test'
import { TICK_MS } from '../../src/constants'
import { STAGES } from '../../src/config/stages'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { RuleAIInput } from '../../src/ai/RuleAIInput'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { applyHoldGate, emptySurvivalState } from '../../src/ai/rule/survival/survival'
import { PANEL_EXECUTOR_OPTIONS } from '../../src/ai/rule/panel'
import { seedWorld } from '../helpers'

/** t1264 相对 STAGES[19] 初始图已打穿的砖（从录像快照取）。 */
const CLEARED_F1264: ReadonlyArray<readonly [number, number]> = [
  [10, 0],
  [11, 0],
  [16, 0],
  [17, 0],
  [20, 0],
  [21, 0],
  [10, 1],
  [11, 1],
  [16, 1],
  [17, 1],
  [20, 1],
  [21, 1],
  [16, 2],
  [17, 2],
  [16, 3],
  [17, 3],
  [10, 5],
  [11, 5],
  [17, 5],
  [4, 6],
  [5, 6],
  [17, 6],
  [4, 8],
  [5, 8],
  [14, 8],
  [15, 8],
  [4, 9],
  [5, 9],
  [14, 9],
  [15, 9],
  [1, 10],
  [1, 11],
  [1, 14],
  [2, 14],
  [3, 14],
  [1, 15],
  [2, 15],
  [3, 15],
  [1, 16],
]

function makeBastionT1264(): World {
  const w = seedWorld(43895732)
  w.state = 'playing'
  w.loadStageData(STAGES[19]!, 19)
  for (const [c, r] of CLEARED_F1264) w.tileMap.set(c, r, 'empty')
  w.frame = 1264
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 16
  w.baseMaxHp = 120
  w.baseHp = 120
  w.lives = 3
  w.freezeTimer = 0
  const p = w.player!
  p.x = 160.79943520978122
  p.y = 128
  p.dir = 'right'
  p.prevMoveDir = 'right'
  p.lastTurnMs = 19583.333333333336
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
  p.hp = 263
  p.maxHp = 263
  p.speed = 1.024982350305654
  p.damage = 105
  p.lastFire = -1_000_000
  return w
}

function addEnemy(
  w: World,
  kind: 'basic' | 'fast',
  x: number,
  y: number,
): ReturnType<World['createTank']> {
  const e = w.createTank(kind, x, y, 'down')
  e.spawnTimer = 0
  e.alive = true
  w.tanks.push(e)
  return e
}

function makeArena(): World {
  const w = seedWorld(51)
  w.state = 'playing'
  w.loadStageData(STAGES[19]!, 19)
  w.frame = 1264
  w.spawnQueue = []
  w.tanks = []
  w.rules = { ...w.rules, turnCooldownMs: 200 }
  const p = w.player!
  p.x = 160.8
  p.y = 128
  p.dir = 'right'
  p.prevMoveDir = 'right'
  p.lastTurnMs = 19583.333333333336
  return w
}

describe('hard-s20 t1264：turnDefer=true 信任引擎冷却，不叠 heldTicks 旧方向锁', () => {
  it('applyHoldGate：刚起步 ≤2 拍且冷却已过立即放行 right→down；相反/已连续行走/冷却中仍锁', () => {
    const w = makeArena()
    const p = w.player!
    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const st = emptySurvivalState()
    st.heldDir = 'right'
    st.heldTicks = 2
    // now = 1264*TICK_MS，lastTurnMs=19583 ⇒ 冷却早已过去，deferTurn('down') = 'down'
    expect(TICK_MS * w.frame - (p.lastTurnMs ?? 0)).toBeGreaterThan(200)
    expect(applyHoldGate(w, p, 'down', st, true, (d) => ctl.deferTurn(d), 13)).toBe('down')
    expect(st.heldDir as string | null).toBe('down')
    expect(st.heldTicks).toBe(1)

    // 相反方向急回头：即使引擎冷却已过，仍受保持闸约束
    st.heldDir = 'right'
    st.heldTicks = 2
    expect(applyHoldGate(w, p, 'left', st, true, (d) => ctl.deferTurn(d), 13)).toBe('right')
    expect(st.heldDir).toBe('right')
    expect(st.heldTicks).toBe(3)

    // 已连续行走（heldTicks ≥ 3）的垂直转弯保持旧闸（g93 契约）
    st.heldDir = 'right'
    st.heldTicks = 7
    expect(applyHoldGate(w, p, 'down', st, true, (d) => ctl.deferTurn(d), 13)).toBe('right')
    expect(st.heldTicks).toBe(8)

    // 同一拍刚转过向 ⇒ deferTurn 回退到 committed=right，保持闸仍不能放行 down
    p.lastTurnMs = w.frame * TICK_MS
    st.heldDir = 'right'
    st.heldTicks = 2
    expect(applyHoldGate(w, p, 'down', st, true, (d) => ctl.deferTurn(d), 13)).toBe('right')
    expect(st.heldDir).toBe('right')
    expect(st.heldTicks).toBe(3)
  })

  it('turnDefer=false 保留旧 13 拍保持闸契约', () => {
    const w = makeArena()
    const p = w.player!
    const defer = (d: 'up' | 'down' | 'left' | 'right') => d
    const st = emptySurvivalState()
    st.heldDir = 'right'
    st.heldTicks = 2
    expect(applyHoldGate(w, p, 'down', st, false, defer, 13)).toBe('right')
    st.heldTicks = 12
    expect(applyHoldGate(w, p, 'down', st, false, defer, 13)).toBe('right')
    st.heldTicks = 13
    expect(applyHoldGate(w, p, 'down', st, false, defer, 13)).toBe('down')
  })
})

describe('hard-s20 t1264：西侧 southStrikeThreat 为首要 HUNT，立即下底行拦截', () => {
  it('目标层优先 basic 南下车；残留 held=right 时 player 仍立即转向 down 下底', () => {
    const w = makeBastionT1264()
    const south = addEnemy(w, 'basic', 0, 281.93523471057415)
    south.id = 2
    south.hp = 40
    const fast = addEnemy(w, 'fast', 336, 140.534288793523)
    fast.id = 3
    fast.hp = 45

    const rule = new RuleAIInput(w, { ...PANEL_EXECUTOR_OPTIONS })
    // 复刻停顿后刚右移 2 拍的残留状态（旧 bug 的扣锁来源）
    rule.ctl.survivalState.heldDir = 'right'
    rule.ctl.survivalState.heldTicks = 2
    const sim = new Simulation(w, rule)
    sim.tick()
    rule.endFrame()

    const goalsText = rule.ctl.goals.map((g) => `${g.type}:${g.trackId ?? g.cell}`).join('|')
    expect(goalsText).toContain(`${GOAL_HUNT}:2`)
    expect(rule.ctl.goals[0]?.type).toBe(GOAL_HUNT)
    expect(rule.ctl.goals[0]?.trackId).toBe(2)
    expect(rule.ctl.stanceSelector.state.lastStrategy).toBe('south-rush-block')
    expect(rule.ctl.goalCell).toEqual({ col: 9, row: 24 })

    let dirDownTicks = 0
    let maxY = w.player!.y
    for (let i = 0; i < 24; i++) {
      if (w.player!.dir === 'down') dirDownTicks += 1
      maxY = Math.max(maxY, w.player!.y)
      sim.tick()
      rule.endFrame()
    }
    // 旧代码会把 right 锁满 13 拍：y 始终停在 128，x 冲过 >170 再折返。
    // 修复后应马上转为 down 并越过 row9（y>144 至少 1 格）。
    expect(dirDownTicks).toBeGreaterThanOrEqual(1)
    expect(maxY).toBeGreaterThan(144)
    expect(w.player!.x).toBeLessThanOrEqual(168)
  })
})

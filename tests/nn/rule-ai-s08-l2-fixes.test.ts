/**
 * Rule AI 2026-12-25 hard-s08-base-l2-t35-seed43895739.replay 三问题回归
 * （Riverbed / stageIndex=7 / seed=43895739 / 满池 game id=672；回放 verify-replay OK、hash=ok）。
 *
 * ① 问题1（tick 649）：player 站定 (64,240) 朝左（SHOOT 位），西边错一格的 basic #22 沿
 *    row14 右行、开火就绪，炮口 6px 弹带 y=237..243 覆盖 player 顶 3px；player 仅横移 1px
 *    到 y=241 后立刻被 SHOOT 开火逻辑 forceMove('left') 覆盖且转向冷却拒绝，钉在火线里 12 拍
 *    直至中弹。口径：非基地危亡时期，player 应积极躲避敌人火线（横向脱离或对齐对枪）。
 * ② 问题2（tick 798）：player 残血 63、目标 repair@7,11，从 (64,175.8) 朝上转东（路径格点按
 *    row10 算，引擎转向 snap 到 y=176=row11），右前砖 (6,12) 挡住 2×2 足迹且挡住转向东后的
 *    炮口弹带；power #43 在 (163,160) 朝左错半格对峙，其弹带 y=173..179 命中 player 致死。
 *    口径：转弯前须计算转弯后炮口/落点是否被障碍阻挡；无火力优势时避免正面对枪。
 * ③ 问题3（tick 1518）：中路无钢关，中路砖 (12,19)/(13,19) 已被凿穿、环墙顶砖仍在，#106 fast
 *    沿中路 (192,13) 朝下压向基地；player 却被 priority=0 的 decoy 拾取拉到西侧 (32.7,160)
 *    并顶住 #225 空推。口径：中路无钢关应尽量据守中路；中路被凿穿后中路敌人是 DEFEND 目标，
 *    优先处理。
 */
import { describe, expect, it } from 'bun:test'
import { STAGES } from '../../src/config/stages'
import { BASE_POS, TICK_MS } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { Tank, TankKind } from '../../src/types'
import { Simulation } from '../../src/game/Simulation'
import { makeBullet, makePowerUp, seedWorld } from '../helpers'
import { GoalController, GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule'
import type { GoalTokenLike } from '../../src/ai/rule/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'
import { PANEL_EVERY, PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'

/** F638 时刻相对 STAGES[7] 初始图已被打穿的砖（实测 replay 地形 revision 差异）。 */
const CLEARED_F638: ReadonlyArray<readonly [number, number]> = [
  [4, 0],
  [5, 0],
  [10, 0],
  [11, 0],
  [18, 0],
  [19, 0],
  [4, 1],
  [5, 1],
  [10, 1],
  [11, 1],
  [14, 1],
  [15, 1],
  [18, 1],
  [19, 1],
  [11, 2],
  [11, 3],
  [11, 4],
  [4, 10],
  [4, 11],
  [0, 12],
  [1, 12],
  [0, 13],
  [1, 13],
]

/** F788 时刻已打穿的砖（在 F638 基础上又清掉 (5,10)/(5,11)/(11,10..12)/(12,10..11)）。 */
const CLEARED_F788: ReadonlyArray<readonly [number, number]> = [
  ...CLEARED_F638,
  [5, 10],
  [11, 10],
  [12, 10],
  [5, 11],
  [11, 11],
  [12, 11],
]

/** F1486/1518 时刻已打穿的砖（含中路 (12,19)/(13,19)，环墙顶 (12,23)/(13,23) 仍完好）。 */
const CLEARED_F1486: ReadonlyArray<readonly [number, number]> = [
  ...CLEARED_F788,
  [4, 2],
  [5, 2],
  [18, 2],
  [19, 2],
  [20, 2],
  [4, 3],
  [5, 3],
  [18, 3],
  [19, 3],
  [20, 3],
  [15, 4],
  [24, 4],
  [15, 5],
  [24, 5],
  [12, 9],
  [13, 9],
  [13, 10],
  [16, 10],
  [17, 10],
  [13, 11],
  [12, 12],
  [13, 12],
  [12, 13],
  [13, 13],
  [7, 18],
  [7, 19],
  [12, 19],
  [13, 19],
]

function makeRiverWorld(cleared: ReadonlyArray<readonly [number, number]>): World {
  const w = seedWorld(43895739)
  w.state = 'playing'
  w.loadStageData(STAGES[7]!, 7)
  for (const [c, r] of cleared) w.tileMap.set(c, r, 'empty')
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 16
  w.baseMaxHp = 120
  w.baseHp = 120
  w.freezeTimer = 0
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
  p.hp = 263
  p.maxHp = 263
  p.damage = 105
  p.bulletSpeed = 4.2
  p.nextFireInterval = 800
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.speed = 1.1
  return w
}

function addEnemy(w: World, kind: TankKind, x: number, y: number, dir: Direction): Tank {
  const e = w.createTank(kind, x, y, dir)
  e.spawnTimer = 0
  w.tanks.push(e)
  return e
}

/** 设置敌车「开火计时器」（复刻 replay 的真实开火拍）。 */
function armEnemy(w: World, e: Tank, fireTimerMs: number, intervalMs: number): void {
  const now = w.frame * TICK_MS
  e.nextFireInterval = intervalMs
  e.lastFire = now - intervalMs - 50
  if (e.aiState) e.aiState.fireTimer = fireTimerMs
}

function firstExecutableGoal(goals: readonly GoalTokenLike[]): GoalTokenLike | undefined {
  return goals.find((g) => !(g.type === GOAL_DEFEND && (g.cell ?? -1) < 0))
}

/** 固定注入目标集（不跑 GoalFeed，隔离生存/执行层）。 */
function runWithGoals(w: World, goals: GoalTokenLike[], ticks: number) {
  const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
  ctl.setGoals(goals)
  const sim = new Simulation(w, ctl)
  let minY = Infinity
  let maxY = -Infinity
  let damageTaken = 0
  for (let t = 0; t < ticks; t++) {
    const hp0 = w.player?.hp ?? 0
    sim.tick()
    ctl.endFrame()
    const p = w.player!
    if (p.alive) {
      minY = Math.min(minY, p.y)
      maxY = Math.max(maxY, p.y)
    }
    damageTaken += Math.max(0, hp0 - (p.hp ?? 0))
    if (w.state !== 'playing') break
  }
  return { ctl, minY, maxY, damageTaken }
}

/** 自跑闭环（GoalFeed + 目标层，复刻评估面板）。 */
function runClosedLoop(w: World, ticks: number) {
  const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
  const feed = new GoalFeed()
  const sim = new Simulation(w, ctl)
  let minPlayerX = Infinity
  let maxPlayerX = -Infinity
  let aliveTicks = 0
  let sawMidLaneGuard = false
  let midLaneGuardWrongCol = false
  let sawMidLanePost = false
  let firstGoalTypes: number[] = []
  for (let t = 0; t < ticks; t++) {
    feed.step(w, ctl, PANEL_EVERY, { ...PANEL_GOAL_OPTIONS })
    if (t === 0) firstGoalTypes = feed.lastGoals.map((g) => g.type)
    sim.tick()
    ctl.endFrame()
    const strat = ctl.stanceSelector.state.lastStrategy
    if (strat === 'mid-lane-guard') {
      sawMidLaneGuard = true
      if (ctl.stanceCell?.col !== BASE_POS.col) midLaneGuardWrongCol = true
    }
    if (strat === 'mid-lane-post') sawMidLanePost = true
    const p = w.player!
    if (p.alive) {
      aliveTicks++
      minPlayerX = Math.min(minPlayerX, p.x)
      maxPlayerX = Math.max(maxPlayerX, p.x)
    }
    if (w.state !== 'playing') break
  }
  return {
    ctl,
    minPlayerX,
    maxPlayerX,
    aliveTicks,
    sawMidLaneGuard,
    midLaneGuardWrongCol,
    sawMidLanePost,
    firstGoalTypes,
  }
}

describe('hard-s08 问题1（t649）：非基地危亡期积极躲避敌人火线', () => {
  it('SHOOT 站定被西边错一格 basic 的就绪炮口覆盖时，横向脱离出弹带而非卡死中弹', () => {
    const w = makeRiverWorld(CLEARED_F638)
    const p = w.player!
    p.x = 64
    p.y = 240
    p.dir = 'left'
    p.prevMoveDir = 'left'
    p.lastTurnMs = -1_000_000
    const west = addEnemy(w, 'basic', 6.7, 224, 'right')
    armEnemy(w, west, 183.3, 834.9)
    addEnemy(w, 'power', 39, 160, 'right')

    const goals: GoalTokenLike[] = [{ type: GOAL_SHOOT, targetKind: 1, cell: 4 + 25 * 15, slot: 0 }]
    const r = runWithGoals(w, goals, 24)
    // 玩家必须真正离开 y=237..243 弹带（向下 ≥3px，且转向 snap 后仍安全），不能中弹。
    expect(p.alive).toBe(true)
    expect(r.damageTaken).toBe(0)
    expect(r.maxY).toBeGreaterThanOrEqual(243)
  })
})

describe('hard-s08 问题2（t798）：转弯前校验炮口障碍、无火力优势避免正面对枪', () => {
  it('残血追 repair 时不得转向被砖挡住炮口的东侧，也不得被错半格 power 正面击毙', () => {
    const w = makeRiverWorld(CLEARED_F788)
    const p = w.player!
    p.x = 64
    p.y = 175.8
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.lastTurnMs = -1_000_000
    p.hp = 63
    const pu = makePowerUp(6, 10, 'repair', { id: 9001 })
    w.addPowerUp(pu)
    const power = addEnemy(w, 'power', 172.2, 160, 'left')
    // 复刻 t793 由 power #43 射出的在飞弹（y=173 弹带、4.2px/tick，约 22 拍后抵达玩家）。
    w.addBullet(
      makeBullet({
        x: 161,
        y: 173,
        dir: 'left',
        speed: 4.2,
        ownerId: power.id,
        ownerKind: 'power',
        isPlayer: false,
        allegiance: 'enemy',
        damage: 100,
      }),
    )

    const r = runClosedLoop(w, 40)
    expect(p.alive).toBe(true)
    expect(r.aliveTicks).toBe(40)
  })
})

describe('hard-s08 问题3（t1518）：中路无钢关守中路、凿穿后中路敌车优先 DEFEND', () => {
  it('中路凿穿且 fast 压下时 decoy 不得抢在 defend HUNT 前，玩家不向西侧拉扯', () => {
    const w = makeRiverWorld(CLEARED_F1486)
    const p = w.player!
    p.x = 44.6
    p.y = 160
    p.dir = 'right'
    p.prevMoveDir = 'right'
    const mid = addEnemy(w, 'fast', 192, 13, 'down')
    addEnemy(w, 'basic', 0, 161, 'down')
    addEnemy(w, 'basic', 384, 63, 'up')
    const decoy = makePowerUp(12, 4, 'decoy', { id: 9002 })
    w.addPowerUp(decoy)

    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    const first = firstExecutableGoal(goals)
    expect(first?.type).toBe(GOAL_HUNT)
    const defendHunt = goals.find((g) => g.type === GOAL_HUNT && g.defend === true)
    expect(defendHunt?.trackId).toBe(mid.id)
    const decoyIdx = goals.findIndex((g) => g.type === GOAL_PICKUP)
    const huntIdx = goals.findIndex((g) => g.type === GOAL_HUNT && g.defend === true)
    if (decoyIdx >= 0) expect(huntIdx).toBeLessThan(decoyIdx)

    const r = runClosedLoop(w, 60)
    // 不再被 decoy 拉到西侧 (x≈32.7)，而是沿中路守位格（col 11/12）靠拢。
    expect(r.minPlayerX).toBeGreaterThan(40)
    expect(r.maxPlayerX).toBeGreaterThan(70)
    expect(r.sawMidLaneGuard || r.sawMidLanePost).toBe(true)
    expect(r.midLaneGuardWrongCol).toBe(false)
  })
})

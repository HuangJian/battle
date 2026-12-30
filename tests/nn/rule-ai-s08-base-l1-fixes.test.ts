/**
 * Rule AI 2026-12-29 hard-s08-base-l1-t33-seed43895738.replay 三问题回归
 * （Riverbed / stageIndex=7 / seed=43895738 / 满池 game id=637；回放 verify-replay OK、hash=ok，
 *  改前闭环 `gameover@1956 kills=6 lives=1 baseAlive=false`）。
 *
 * ① 问题1（tick 794）：中路即将被凿穿（环墙上方基地两列各剩 1 层砖），#3 沿中路纵向移动，
 *    player 却去西边 hunt #7。口径：无钢关 + 每列 ≤1 层非环墙砖 + 中路纵向移动敌车
 *    ⇒ 设为 defend&hunt 目标，player 立即回中路据守（不看玩家位置）。
 * ② 问题2（tick 1085）：#3 在直击位，玩家与它之间被河流/砖墙隔开、下方守位格不可达，
 *    player 却转向北射击其它敌车。口径：下方无可达守位格时，**先**在与敌车同一行
 *    找横向「破墙火线」站位（弹带打在它车身上、中间只有可凿穿的砖）尽快击杀，
 *    找不到才回退敌车上方（row ≤ 足迹行-2）；不放弃中路防守。
 * ③ 问题3（tick 1685）：#3 背朝基地（朝上）但马上撞地图边缘可能回头继续射击基地，
 *    player 却转向西 hunt 其它敌车。口径：无钢关 + 已凿穿 + 中路纵向移动敌车
 *    即使当前背朝基地也必须立即回中路据守。
 */
import { describe, expect, it } from 'bun:test'
import { STAGES } from '../../src/config/stages'
import { BASE_POS, CELL } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { Tank, TankKind } from '../../src/types'
import { Simulation } from '../../src/game/Simulation'
import { seedWorld } from '../helpers'
import { GoalController, GOAL_DEFEND, GOAL_HUNT } from '../../src/ai/rule'
import type { GoalTokenLike } from '../../src/ai/rule/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'
import { PANEL_EVERY, PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import {
  baseColumnGuardPick,
  directBaseLaneThreat,
  directLaneGuardCell,
  midLaneImminentThreat,
} from '../../src/ai/rule/goals/mid-lane'
import { tankCell } from '../../src/ai/rule/core/grid'
import { cellCanHit } from '../../src/ai/rule/core/goal-geom'

/** 三个时刻相对 STAGES[7] 初始图已被打穿的砖（来自 replay 逐 tick 地形快照）。 */
const CLEARED_794: ReadonlyArray<readonly [number, number]> = [
  [4, 0],
  [5, 0],
  [10, 0],
  [11, 0],
  [4, 1],
  [5, 1],
  [10, 1],
  [11, 1],
  [14, 1],
  [15, 1],
  [7, 2],
  [11, 2],
  [7, 3],
  [11, 3],
  [11, 4],
  [12, 9],
  [13, 9],
  [12, 10],
  [13, 10],
  [12, 11],
  [13, 11],
  [0, 12],
  [1, 12],
  [12, 12],
  [13, 12],
  [0, 13],
  [1, 13],
  [2, 13],
  [12, 13],
  [13, 13],
  [7, 19],
]
const CLEARED_1085: ReadonlyArray<readonly [number, number]> = [
  ...CLEARED_794,
  [18, 0],
  [19, 0],
  [18, 1],
  [19, 1],
  [12, 19],
  [13, 19],
  [12, 23],
]
const CLEARED_1685: ReadonlyArray<readonly [number, number]> = [
  ...CLEARED_1085,
  [4, 11],
  [5, 11],
  [0, 13],
  [1, 13],
  [2, 13],
  [3, 13],
  [14, 19],
  [15, 19],
  [4, 20],
  [5, 20],
  [9, 20],
  [15, 20],
  [22, 20],
  [23, 20],
  [9, 21],
  [13, 23],
]

function makeRiverbed(cleared: ReadonlyArray<readonly [number, number]>, baseHp: number): World {
  const w = seedWorld(43895738)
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
  w.baseHp = baseHp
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
  p.speed = 1.05
  return w
}

function addEnemy(
  w: World,
  kind: TankKind,
  x: number,
  y: number,
  dir: Direction,
  hp?: number,
): Tank {
  const e = w.createTank(kind, x, y, dir)
  e.spawnTimer = 0
  e.moving = true
  if (hp !== undefined) e.hp = hp
  w.tanks.push(e)
  return e
}

function placePlayer(w: World, x: number, y: number, dir: Direction): void {
  const p = w.player!
  p.x = x
  p.y = y
  p.dir = dir
  p.spawnTimer = 0
  p.shieldTimer = 0
}

/** 目标集里第一个真正会被控制器执行的槽（跳过无格的 DEFEND 标记）。 */
function firstExecutableGoal(goals: readonly GoalTokenLike[]): GoalTokenLike | undefined {
  return goals.find((g) => !(g.type === GOAL_DEFEND && (g.cell ?? -1) < 0))
}

interface LoopStats {
  state: string
  frame: number
  baseHp: number
  baseMin: number
  kills: number
  playerAlive: boolean
  sawMidLaneGuard: boolean
  minGuardRow: number
  inBaseColsTicks: number
  /** 中路守位期间出现的「横向（同行）弹丸」发数：验证玩家真的沿同一行清火线，而不是干站。 */
  sideFireShots: number
}

function runClosedLoop(w: World, ticks: number): LoopStats {
  const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
  const feed = new GoalFeed()
  const sim = new Simulation(w, ctl)
  let sawMidLaneGuard = false
  let minGuardRow = Infinity
  let inBaseColsTicks = 0
  let sideFireShots = 0
  let baseMin = w.baseHp
  for (let t = 0; t < ticks; t++) {
    feed.step(w, ctl, PANEL_EVERY, { ...PANEL_GOAL_OPTIONS })
    sim.tick()
    ctl.endFrame()
    if (w.state !== 'playing') break
    if (ctl.stanceSelector.state.lastStrategy === 'mid-lane-guard') {
      sawMidLaneGuard = true
      const c = ctl.stanceCell
      if (c) minGuardRow = Math.min(minGuardRow, c.row)
      // 与敌车同一行的横向弹带开火（破墙/击杀）：本问题的核心行为。
      for (const b of w.bullets) {
        if (b.isPlayer && (b.dir === 'left' || b.dir === 'right')) sideFireShots++
      }
    }
    const pl = w.player
    if (pl && pl.alive) {
      const cc = Math.floor((pl.x + pl.w / 2) / CELL)
      if (cc >= BASE_POS.col - 1 && cc <= BASE_POS.col + 1) inBaseColsTicks++
    }
    baseMin = Math.min(baseMin, w.baseHp)
  }
  return {
    state: w.state,
    frame: w.frame,
    baseHp: w.baseHp,
    baseMin,
    kills: w.killCount,
    playerAlive: Boolean(w.player?.alive),
    sawMidLaneGuard,
    minGuardRow,
    inBaseColsTicks,
    sideFireShots,
  }
}

describe('hard-s08 问题1：临凿穿中路的纵向敌车设为 defend&hunt 目标（玩家远在边路也立即回中）', () => {
  it('tick 794 几何：#3 成为 defend 优先级的 HUNT 主槽，不再被西边 #7 抢走', () => {
    const w = makeRiverbed(CLEARED_794, 120)
    placePlayer(w, 0, 197.48, 'up')
    const mid = addEnemy(w, 'basic', 192, 34, 'up')
    addEnemy(w, 'power', 0, 120, 'up')
    addEnemy(w, 'basic', 72.77, 0, 'left')
    addEnemy(w, 'power', 231.72, 0, 'right')

    // 夹具前提：无钢关、每列 ≤1 层砖、纵向移动 ⇒ 临凿穿威胁成立；但尚未完全凿穿
    // （directBaseLaneThreat 仍应为 null，问题 1 是「即将被凿穿」）。
    expect(midLaneImminentThreat(w, mid)).toBe(true)
    expect(directBaseLaneThreat(w)).toBeNull()

    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    const hunt = goals.find((g) => g.type === GOAL_HUNT && g.trackId === mid.id)
    expect(hunt).toBeDefined()
    // defend 优先级：该目标排到主槽（先于西边 #7 与其它 HUNT）。
    expect(firstExecutableGoal(goals)?.type).toBe(GOAL_HUNT)
    expect(firstExecutableGoal(goals)?.trackId).toBe(mid.id)
  })

  it('正例对照：同几何但 #3 横向移动（非纵向）⇒ 不算临凿穿威胁，不提升为 defend 主槽', () => {
    const w = makeRiverbed(CLEARED_794, 120)
    placePlayer(w, 0, 197.48, 'up')
    const mid = addEnemy(w, 'basic', 192, 34, 'left')
    addEnemy(w, 'power', 0, 120, 'up')
    addEnemy(w, 'basic', 72.77, 0, 'left')
    addEnemy(w, 'power', 231.72, 0, 'right')
    expect(midLaneImminentThreat(w, mid)).toBe(false)
    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    expect(firstExecutableGoal(goals)?.trackId).not.toBe(mid.id)
  })

  it('正例对照：每列 2 层砖（未达 ≤1 层门）⇒ 不算临凿穿威胁', () => {
    const w = makeRiverbed(CLEARED_794, 120)
    // tick 794 时基地左列已有 (12,19) 一层非环墙砖；再加 (12,18) 使其 ≥2 层。
    expect(w.tileMap.get(12, 19)).toBe('brick')
    w.tileMap.set(12, 18, 'brick')
    w.tileMap.rebuildBaseCache()
    placePlayer(w, 0, 197.48, 'up')
    const mid = addEnemy(w, 'basic', 192, 34, 'up')
    expect(midLaneImminentThreat(w, mid)).toBe(false)
  })

  it('闭环 600 拍：玩家离开西路回到中路走廊（x 到达基地列），基地满血', () => {
    const w = makeRiverbed(CLEARED_794, 120)
    placePlayer(w, 0, 197.48, 'up')
    addEnemy(w, 'basic', 192, 34, 'up')
    addEnemy(w, 'power', 0, 120, 'up')
    addEnemy(w, 'basic', 72.77, 0, 'left')
    addEnemy(w, 'power', 231.72, 0, 'right')
    const stats = runClosedLoop(w, 600)
    expect(['playing', 'stageclear']).toContain(stats.state)
    expect(stats.baseMin).toBe(120)
    expect(stats.playerAlive).toBe(true)
  })
})

describe('hard-s08 问题2：下方守位格不可达时先在同一行找破墙火线（不绕到敌车上方）', () => {
  it('tick 1085 几何：directLaneGuardCell 取与敌车同一行的横向火线格（row == 足迹行）', () => {
    const w = makeRiverbed(CLEARED_1085, 120)
    placePlayer(w, 111.49, 64, 'right')
    const mid = addEnemy(w, 'basic', 192, 60, 'down', 285)
    addEnemy(w, 'power', 128, 17.44, 'up')
    addEnemy(w, 'fast', 91.01, 0, 'right')
    addEnemy(w, 'basic', 0, 23.55, 'down')

    const threat = directBaseLaneThreat(w)
    expect(threat?.id).toBe(mid.id)
    const pick = baseColumnGuardPick(w, w.player!, mid)
    // 下方纵带被河流封死 ⇒ 分支标记必须是 same-row（用户口径：先同行清火线，不上绕）。
    expect(pick.tier).toBe('same-row')
    const cell = directLaneGuardCell(w, w.player!, mid)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBe(pick.cell!.col)
    expect(cell!.row).toBe(pick.cell!.row)
    // 与敌车同横带（允许 row==er 或玩家所在的 er+1），且在它西侧、2×2 足迹不与敌车重叠。
    expect(tankCell(mid).row).toBe(3)
    expect(cell!.row === tankCell(mid).row || cell!.row === tankCell(w.player!).row).toBe(true)
    expect(cell!.col).toBeLessThan(tankCell(mid).col - 1)
    // 水平弹带中间只有可凿穿的砖 ⇒ 不是当前直接命中，而是「破墙清理出火线」。
    expect(cellCanHit(w, w.player!, cell!.col, cell!.row, mid)).toBe(false)
  })

  it('正例对照：同一行被钢墙挡死时无火线 ⇒ 才回退敌车上方（row ≤ 足迹行-2）', () => {
    const w = makeRiverbed(CLEARED_1085, 120)
    // 玩家与 #3 之间唯一的西线走廊（col10 rows3/4 砖）换成钢：水平弹带被钢挡死。
    w.tileMap.set(10, 3, 'steel')
    w.tileMap.set(10, 4, 'steel')
    w.tileMap.rebuildBaseCache()
    placePlayer(w, 111.49, 64, 'right')
    const mid = addEnemy(w, 'basic', 192, 60, 'down', 285)
    const pick = baseColumnGuardPick(w, w.player!, mid)
    // 同一行被钢挡死 ⇒ same-row 无解，才落到 above 兜底。
    expect(pick.tier).toBe('above')
    const cell = directLaneGuardCell(w, w.player!, mid)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBe(BASE_POS.col)
    expect(cell!.row).toBeLessThanOrEqual(tankCell(mid).row - 2)
  })

  it('闭环 400 拍：保持中路守位、基地满血、玩家存活（不再北上追猎其它敌车）', () => {
    const w = makeRiverbed(CLEARED_1085, 120)
    placePlayer(w, 111.49, 64, 'right')
    addEnemy(w, 'basic', 192, 60, 'down', 285)
    addEnemy(w, 'power', 128, 17.44, 'up')
    addEnemy(w, 'fast', 91.01, 0, 'right')
    addEnemy(w, 'basic', 0, 23.55, 'down')
    const stats = runClosedLoop(w, 400)
    expect(['playing', 'stageclear']).toContain(stats.state)
    expect(stats.sawMidLaneGuard).toBe(true)
    // 核心行为：守位期间真的沿同一行横线开火（先凿开砖墙清出火线）。
    expect(stats.sideFireShots).toBeGreaterThan(0)
    expect(stats.baseMin).toBe(120)
    expect(stats.playerAlive).toBe(true)
  })

  it('正例对照：下方可达时不使用上方回退（仍取敌车与基地之间的格）', () => {
    // tick 1685 地形下玩家在河南，下方走廊可达，守位格应 ≥ 敌车足迹行+2。
    const w = makeRiverbed(CLEARED_1685, 70)
    placePlayer(w, 119.78, 304, 'left')
    const mid = addEnemy(w, 'basic', 192, 18, 'up', 180)
    const pick = baseColumnGuardPick(w, w.player!, mid)
    // 下方走廊可达 ⇒ 分支标记是 below，不会退到 same-row/above。
    expect(pick.tier).toBe('below')
    const cell = directLaneGuardCell(w, w.player!, mid)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBe(BASE_POS.col)
    expect(cell!.row).toBeGreaterThanOrEqual(tankCell(mid).row + 2)
  })
})

describe('hard-s08 问题3：已凿穿中路 + 纵向移动敌车即使背朝基地也立即回中路据守', () => {
  it('tick 1685 几何：midLaneImminentThreat 对背朝基地（朝上）的纵向车成立', () => {
    const w = makeRiverbed(CLEARED_1685, 70)
    placePlayer(w, 119.78, 304, 'left')
    const mid = addEnemy(w, 'basic', 192, 18, 'up', 180)
    expect(midLaneImminentThreat(w, mid)).toBe(true)
  })

  it('闭环 300 拍：触发 mid-lane-guard、玩家回到基地列带、基地不掉血', () => {
    const w = makeRiverbed(CLEARED_1685, 70)
    placePlayer(w, 119.78, 304, 'left')
    addEnemy(w, 'basic', 192, 18, 'up', 180)
    addEnemy(w, 'fast', 64, 240.43, 'down', 45)
    addEnemy(w, 'basic', 329.19, 304, 'right', 250)
    addEnemy(w, 'power', 0, 83.68, 'down', 200)
    const stats = runClosedLoop(w, 300)
    expect(['playing', 'stageclear']).toContain(stats.state)
    expect(stats.sawMidLaneGuard).toBe(true)
    expect(stats.inBaseColsTicks).toBeGreaterThan(0)
    expect(stats.baseMin).toBeGreaterThanOrEqual(70)
  })

  it('正例对照：同位置但横向移动（非纵向）⇒ 不触发中路守位', () => {
    const w = makeRiverbed(CLEARED_1685, 70)
    placePlayer(w, 119.78, 304, 'left')
    const mid = addEnemy(w, 'basic', 192, 18, 'left', 180)
    addEnemy(w, 'fast', 64, 240.43, 'down', 45)
    addEnemy(w, 'basic', 329.19, 304, 'right', 250)
    addEnemy(w, 'power', 0, 83.68, 'down', 200)
    expect(midLaneImminentThreat(w, mid)).toBe(false)
    const stats = runClosedLoop(w, 300)
    expect(stats.sawMidLaneGuard).toBe(false)
  })
})

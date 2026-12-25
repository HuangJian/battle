/**
 * Rule AI 2026-12-25 hard-s08-base-l3-t45-seed43895720.replay 三问题回归
 * （Riverbed / stageIndex=7 / seed=43895720 / 满池 game id=7；回放 verify-replay OK、hash=ok）。
 *
 * ① 问题1（tick 1211，freeze 期）：北边同列可直击的冻住敌车 #114 就在上方，player 却转向去捡
 *    低价值 repair@9,3。口径：freeze 期间 hunt 优先级高于中低价值 pickup；中价值 pickup 到 freeze
 *    快结束（最后 3 秒，既有 FREEZE_LAST3_TYPES 机制）才去捡。freeze 道具本身（延长冰窗）与最后 3 秒
 *    高/中价值必捡不受本条影响。
 * ② 问题2（tick 1366–1745，freeze 期）：player 每 13 拍 left↔right 翻转一次、原地拉锯 ~380 拍。
 *    程序 bug：freezeAllHuntGoals 的 onWay（pickOnWayItem）用「到敌车车身格」的 freezePath 步数算
 *    extra——brick=5 代价最优路径的步数在玩家 from.col 19↔20（像素 x=320 一线之隔）之间从 43 跳到
 *    20（extra 从 0 跳到 24），导致 PICKUP(p1) 与 HUNT 每 13 拍互换主槽并触发 setGoals 清路径重走。
 * ③ 问题3（tick 2059–2066 起）：freeze 刚结束，中路 #162（fast、朝下、lane='ring'、defendThreats
 *    成员）沿中路压向基地，player 却被 priority=0 的 PICKUP repair 拉向正西横穿地图（minX≈17），
 *    中路失守、#162 四发子弹把基地从 120 拆到 0（gameover@2670）。根因：goal-planner 的
 *    pickupValueBonus=0 兜底走 nearestPickup/nearestPickupOnWay，完全不查 defending 与 DEFEND 低价值
 *    收口；同时 normalizeGoals 按 canonicalRank（PICKUP 在 HUNT 前）把 priority=0 的 PICKUP 排在
 *    defend HUNT 前面执行。
 */
import { describe, expect, it } from 'bun:test'
import { STAGES } from '../../src/config/stages'
import { BASE_POS, CELL } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { Tank, TankKind } from '../../src/types'
import { Simulation } from '../../src/game/Simulation'
import { makePowerUp, seedWorld } from '../helpers'
import { GoalController, GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule'
import type { GoalTokenLike } from '../../src/ai/rule/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import {
  freezeAllHuntGoals,
  isFreezeMandatoryPickup,
  vertexForCell,
} from '../../src/ai/rule/freeze'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'
import { PANEL_EVERY, PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { laneAhead } from '../../src/ai/rule/core/seal'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { directBaseLaneThreat, directLaneGuardCell } from '../../src/ai/rule/goals/mid-lane'
import { cellCanHit } from '../../src/ai/rule/core/goal-geom'

/** F1365 / F2059 时刻相对 STAGES[7] 初始图已被打穿的 34 块砖（实测两时刻地形 revision 差异完全一致）。 */
const MID_GAME_CLEARED_BRICKS: ReadonlyArray<readonly [number, number]> = [
  [11, 0],
  [11, 1],
  [7, 2],
  [11, 2],
  [7, 3],
  [11, 3],
  [11, 4],
  [12, 9],
  [13, 9],
  [14, 9],
  [15, 9],
  [4, 10],
  [5, 10],
  [11, 10],
  [12, 10],
  [13, 10],
  [4, 11],
  [5, 11],
  [11, 11],
  [12, 11],
  [13, 11],
  [0, 12],
  [1, 12],
  [12, 12],
  [13, 12],
  [0, 13],
  [1, 13],
  [12, 13],
  [13, 13],
  [12, 19],
  [13, 19],
  [9, 20],
  [9, 21],
  [12, 23],
]

function makeRiverMidGameWorld(freezeTimer = 0): World {
  const w = seedWorld(43895720)
  w.state = 'playing'
  w.loadStageData(STAGES[7]!, 7)
  for (const [c, r] of MID_GAME_CLEARED_BRICKS) w.tileMap.set(c, r, 'empty')
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 16
  w.baseMaxHp = 120
  w.baseHp = 120
  w.freezeTimer = freezeTimer
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
  p.hp = 135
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

function addCenterItem(
  w: World,
  centerCol: number,
  centerRow: number,
  type: 'repair' | 'star' | 'tank' | 'shield' | 'freeze',
  id: number,
) {
  const pu = makePowerUp(centerCol - 1, centerRow - 1, type, { id })
  w.addPowerUp(pu)
  return pu
}

/** 目标集里第一个真正会被控制器执行的槽（跳过无格的 DEFEND 标记）。 */
function firstExecutableGoal(goals: readonly GoalTokenLike[]): GoalTokenLike | undefined {
  return goals.find((g) => !(g.type === GOAL_DEFEND && (g.cell ?? -1) < 0))
}

function runClosedLoop(w: World, ticks: number) {
  const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
  const feed = new GoalFeed()
  const sim = new Simulation(w, ctl)
  const moves: Array<Direction | null> = []
  const activeTypes: number[] = []
  let minPlayerX = Infinity
  let inBaseColsTicks = 0
  let aliveTicks = 0
  let sawMidLaneGuard = false
  let midLaneGuardWrongCol = false
  for (let t = 0; t < ticks; t++) {
    feed.step(w, ctl, PANEL_EVERY, { ...PANEL_GOAL_OPTIONS })
    sim.tick()
    ctl.endFrame()
    moves.push(ctl.getMoveDirection())
    activeTypes.push(ctl.activeGoal?.type ?? -1)
    if (ctl.stanceSelector.state.lastStrategy === 'mid-lane-guard') {
      sawMidLaneGuard = true
      if (ctl.stanceCell?.col !== BASE_POS.col) midLaneGuardWrongCol = true
    }
    const p = w.player!
    if (p.alive) {
      aliveTicks++
      minPlayerX = Math.min(minPlayerX, p.x)
      const cc = Math.floor((p.x + p.w / 2) / CELL)
      if (cc >= BASE_POS.col - 1 && cc <= BASE_POS.col + 1) inBaseColsTicks++
    }
  }
  return {
    ctl,
    moves,
    activeTypes,
    minPlayerX,
    inBaseColsTicks,
    aliveTicks,
    sawMidLaneGuard,
    midLaneGuardWrongCol,
  }
}

describe('hard-s08 问题1：freeze 期间 hunt 优先于中低价值 pickup，中价值最后 3 秒才捡', () => {
  it('tick 1211 实景几何：repair 在冰期不再以 priority=1 压到 HUNT 前', () => {
    const w = makeRiverMidGameWorld(14_000)
    const p = w.player!
    p.x = 176
    p.y = 128.35
    p.dir = 'up'
    addEnemy(w, 'basic', 192, 1, 'up')
    addEnemy(w, 'fast', 0, 53, 'up')
    addEnemy(w, 'basic', 96, 0, 'down')
    addCenterItem(w, 9, 3, 'repair', 9001)

    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    expect(goals.some((g) => g.type === GOAL_HUNT)).toBe(true)
    expect(firstExecutableGoal(goals)?.type).toBe(GOAL_HUNT)
    const firstHunt = goals.findIndex((g) => g.type === GOAL_HUNT)
    const firstPickup = goals.findIndex((g) => g.type === GOAL_PICKUP)
    if (firstPickup >= 0) expect(firstHunt).toBeLessThan(firstPickup)

    // 直接测 freezeAllHuntGoals：即便上游 normal 塞来 p1 的 repair PICKUP，也不能排在 HUNT 前。
    const repairVertex = vertexForCell(w, 9, 3)
    const direct = freezeAllHuntGoals(
      w,
      { ...PANEL_GOAL_OPTIONS },
      [{ type: GOAL_PICKUP, targetKind: 1, cell: repairVertex, priority: 1 }],
      p,
    )
    expect(firstExecutableGoal(direct)?.type).toBe(GOAL_HUNT)
    const directPickup = direct.findIndex((g) => g.type === GOAL_PICKUP)
    if (directPickup >= 0) {
      expect(direct.findIndex((g) => g.type === GOAL_HUNT)).toBeLessThan(directPickup)
    }
  })

  it('正例对照：freeze 道具本身仍在冰期优先捡（priority=1 压过 HUNT）', () => {
    const w = makeRiverMidGameWorld(14_000)
    positionSimplePlayer(w, 3, 20)
    addEnemy(w, 'basic', 20 * CELL, 3 * CELL, 'left')
    addCenterItem(w, 12, 5, 'freeze', 9010)
    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS, pickupRadius: 8, pickupWide: 16 })
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals.findIndex((g) => g.type === GOAL_PICKUP)).toBeLessThan(
      goals.findIndex((g) => g.type === GOAL_HUNT),
    )
  })

  it('中价值 star/tank/shield：非冰末不强制不压 HUNT；最后 3 秒恢复 priority=1 必捡', () => {
    for (const type of ['star', 'tank', 'shield'] as const) {
      const w = makeRiverMidGameWorld(12_000)
      positionSimplePlayer(w, 2, 2)
      addEnemy(w, 'basic', 4 * CELL, 2 * CELL, 'down')
      addCenterItem(w, 11, 3, type, 9020)
      const p = w.player!
      // 非最后 3 秒：不属「立即必捡」
      expect(isFreezeMandatoryPickup(w, p, type, 11, 3)).toBe(false)
      const early = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
      expect(firstExecutableGoal(early)?.type).toBe(GOAL_HUNT)
      const earlyAll = freezeAllHuntGoals(w, { ...PANEL_GOAL_OPTIONS }, early, p)
      expect(firstExecutableGoal(earlyAll)?.type).toBe(GOAL_HUNT)

      // 最后 3 秒（既有机制）：恢复必捡 priority=1 并排在 HUNT 前
      w.freezeTimer = 2_800
      expect(isFreezeMandatoryPickup(w, p, type, 11, 3)).toBe(true)
      const late = freezeAllHuntGoals(w, { ...PANEL_GOAL_OPTIONS }, [], p)
      const pk = late.find((g) => g.type === GOAL_PICKUP)
      expect(pk).toBeDefined()
      expect(pk!.priority).toBe(1)
      expect(late.findIndex((g) => g.type === GOAL_PICKUP)).toBeLessThan(
        late.findIndex((g) => g.type === GOAL_HUNT),
      )
    }
    // 低价值 repair 不在最后 3 秒必捡清单内（维持既有 FREEZE_LAST3_TYPES 集合）。
    const w = makeRiverMidGameWorld(2_800)
    expect(isFreezeMandatoryPickup(w, w.player!, 'repair', 5, 5)).toBe(false)
  })
})

function positionSimplePlayer(w: World, col: number, row: number): void {
  const p = w.player!
  p.x = col * CELL
  p.y = row * CELL
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.dir = 'up'
}

describe('hard-s08 问题2：freeze 期消除 PICKUP/HUNT 13 拍极限环摇摆', () => {
  it('像素跨 320 格线两侧规划签名稳定，不因 onWay 步数跳变来回切主目标', () => {
    const w = makeRiverMidGameWorld(11_133)
    const p = w.player!
    p.y = 128
    p.dir = 'right'
    addEnemy(w, 'basic', 192, 1, 'up')
    addEnemy(w, 'fast', 0, 53, 'up')
    addEnemy(w, 'power', 0, 0, 'down')
    addEnemy(w, 'basic', 96, 0, 'down')
    addCenterItem(w, 9, 3, 'repair', 9030)

    const sigAt = (x: number): string => {
      p.x = x
      return inferGoals(w, { ...PANEL_GOAL_OPTIONS })
        .map((g) => `${g.type}:${g.trackId ?? g.cell}:${g.priority ?? 0}`)
        .join('|')
    }
    // 未修代码：x=319.29（from.col=19）有 onWay PICKUP，x=320.32（from.col=20）onWay 消失 ⇒ 两签名不同。
    expect(sigAt(319.29)).toBe(sigAt(320.32))
  })

  it('闭环 200 拍不再左右反复拉锯，主目标保持 HUNT 击杀冻住敌车', () => {
    const w = makeRiverMidGameWorld(12_000)
    const p = w.player!
    p.x = 318
    p.y = 128
    p.dir = 'right'
    const northEnemy = addEnemy(w, 'basic', 192, 1, 'up')
    addEnemy(w, 'fast', 0, 53, 'up')
    addEnemy(w, 'power', 0, 0, 'down')
    addEnemy(w, 'basic', 96, 0, 'down')
    addCenterItem(w, 9, 3, 'repair', 9031)

    const northHp0 = northEnemy.hp
    const { moves, activeTypes } = runClosedLoop(w, 200)
    let lrFlips = 0
    let prevHoriz: Direction | null = null
    for (const m of moves) {
      if (m !== 'left' && m !== 'right') continue
      if (prevHoriz !== null && m !== prevHoriz) lrFlips++
      prevHoriz = m
    }
    // 基线未修时 200 拍内 left↔right 翻转 >12 次（13 拍一翻的极限环）。
    expect(lrFlips).toBeLessThanOrEqual(4)
    const huntTicks = activeTypes.filter((t) => t === GOAL_HUNT).length
    expect(huntTicks).toBeGreaterThanOrEqual(180)
    // 冰期窗口确实用于清敌（北边冻住敌车被击杀或至少掉血），而非空耗冰期。
    expect(!northEnemy.alive || northEnemy.hp < northHp0).toBe(true)
  })
})

describe('hard-s08 问题3：中路直击位敌车在场时 player 挡在敌车与基地之间，不被低价值 repair 拉走', () => {
  it('tick 2060 几何：defend HUNT 排在 PICKUP 前，p0 repair 不抢主槽', () => {
    const w = makeRiverMidGameWorld(0)
    const p = w.player!
    p.x = 191
    p.y = 128
    p.dir = 'up'
    const threat = addEnemy(w, 'fast', 192, 33, 'down')
    addEnemy(w, 'fast', 0, 70, 'down')
    addEnemy(w, 'basic', 128, 1, 'right')
    addEnemy(w, 'power', 13, 0, 'right')
    addCenterItem(w, 9, 3, 'repair', 9040)

    // 正例前提：敌车确为中路压家威胁（defendThreats 成员），repair 对残血玩家本可拾取。
    expect(laneAhead(w, threat)).toBe('ring')
    expect(defendThreats(w).some((t) => t.id === threat.id)).toBe(true)
    expect(p.hp).toBeLessThan(p.maxHp)

    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    const hunt = goals.find((g) => g.type === GOAL_HUNT && g.trackId === threat.id)
    expect(hunt).toBeDefined()
    expect(hunt!.defend).toBe(true)
    expect(firstExecutableGoal(goals)?.type).toBe(GOAL_HUNT)
    expect(firstExecutableGoal(goals)?.trackId).toBe(threat.id)
    for (const g of goals) {
      if (g.type === GOAL_PICKUP) expect(g.priority ?? 0).toBeLessThan(0)
    }
  })

  it('闭环 240 拍玩家留在基地两列之间对枪/挡枪（不西逃去捡 repair）', () => {
    const w = makeRiverMidGameWorld(0)
    const p = w.player!
    p.x = 191
    p.y = 128
    p.dir = 'up'
    // 用超高血量 armor 确保整段 240 拍都有「直击位敌车」存活，检验守位不变式本身。
    const threat = addEnemy(w, 'armor', 192, 33, 'down')
    threat.hp = 4000
    addEnemy(w, 'fast', 0, 70, 'down')
    addEnemy(w, 'basic', 128, 1, 'right')
    addEnemy(w, 'power', 13, 0, 'right')
    addCenterItem(w, 9, 3, 'repair', 9041)

    const {
      moves,
      activeTypes,
      minPlayerX,
      inBaseColsTicks,
      aliveTicks,
      sawMidLaneGuard,
      midLaneGuardWrongCol,
    } = runClosedLoop(w, 240)
    expect(w.baseHp).toBeGreaterThan(0)
    expect(aliveTicks).toBe(240)
    expect(threat.alive).toBe(true)
    // 直击位敌车在场时主槽不得被 PICKUP 抢走。
    expect(activeTypes.filter((t) => t === GOAL_PICKUP).length).toBe(0)
    // 执行器走中路守位：站在基地列（col=12 的 2×2 足迹覆盖 12/13 两列）对枪/挡枪。
    expect(sawMidLaneGuard).toBe(true)
    expect(midLaneGuardWrongCol).toBe(false)
    // 基线未修：玩家一路向西追到 x≈17，240 拍内仅少量拍位于基地两列带。
    expect(minPlayerX).toBeGreaterThanOrEqual((BASE_POS.col - 3) * CELL)
    expect(inBaseColsTicks / aliveTicks).toBeGreaterThanOrEqual(0.7)
    // 确实在对枪/挡枪：有移动/开火行为，而不是站桩。
    expect(moves.some((m) => m !== null)).toBe(true)
  })

  it('直击位几何口径：环墙顶破一列即认（转头朝上仍认）；双环墙砖/钢墙挡路不认', () => {
    // frame 2060 状态：col12 环墙已破、col13 环墙砖仍在 ⇒ 直击位；敌车朝上（转头）仍是直击位。
    const w = makeRiverMidGameWorld(0)
    const threat = addEnemy(w, 'fast', 192, 33, 'down')
    expect(directBaseLaneThreat(w)).toBe(threat)
    threat.dir = 'up'
    expect(directBaseLaneThreat(w)).toBe(threat)
    // 守位格：col=12、在敌车与基地之间、能命中敌车（对消/对枪）。
    const cell = directLaneGuardCell(w, w.player!, threat)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBe(BASE_POS.col)
    expect(cell!.row).toBeGreaterThan(2 + 1)
    expect(cell!.row).toBeLessThan(BASE_POS.row)
    expect(cellCanHit(w, w.player!, cell!.col, cell!.row, threat)).toBe(true)

    // 双环墙顶砖完好（g14 口径：中路未凿穿）⇒ 不认直击位。
    const w2 = makeRiverMidGameWorld(0)
    w2.tileMap.set(12, 23, 'brick')
    w2.tileMap.rebuildBaseCache()
    addEnemy(w2, 'fast', 192, 33, 'down')
    expect(directBaseLaneThreat(w2)).toBeNull()

    // 环墙换成钢墙（fence 道具，敌方永不可破）⇒ 不认直击位。
    const w3 = makeRiverMidGameWorld(0)
    w3.tileMap.set(12, 23, 'steel')
    w3.tileMap.set(13, 23, 'steel')
    w3.tileMap.rebuildBaseCache()
    addEnemy(w3, 'fast', 192, 33, 'down')
    expect(directBaseLaneThreat(w3)).toBeNull()

    // 非环墙砖仍挡路（中路未凿穿）⇒ 不认直击位。
    const w4 = makeRiverMidGameWorld(0)
    w4.tileMap.set(12, 19, 'brick')
    w4.tileMap.rebuildBaseCache()
    addEnemy(w4, 'fast', 192, 33, 'down')
    expect(directBaseLaneThreat(w4)).toBeNull()
  })

  it('正例对照：无 DEFEND 威胁时近处 repair 仍可正常进入 PICKUP 候选', () => {
    const w = makeRiverMidGameWorld(0)
    positionSimplePlayer(w, 11, 8)
    addEnemy(w, 'basic', 20 * CELL, 4 * CELL, 'up')
    addCenterItem(w, 10, 8, 'repair', 9042)
    expect(defendThreats(w).length).toBe(0)
    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(true)
  })
})

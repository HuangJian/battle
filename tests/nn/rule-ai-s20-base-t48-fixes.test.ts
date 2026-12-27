/**
 * hard-s20-base-l3-t48-seed43895726.replay 三问题回归（stage 19 Bastion / hard / seed 43895726，满池 id=229）。
 *
 * ① t2774：东西两侧各一辆 southStrikeThreat，player 在基地西侧（walk 西 8 / 东 15），
 *    旧排序按威胁分先盯东侧 #290，随后目标切回西侧 #318，来回跑被拆家。口径：多辆
 *    southStrikeThreat 同时在场 ⇒ 按玩家实际步行距离就近处理，并对上一份主 HUNT 目标做滞回防振荡。
 * ② t2249：敌车 #207 南下 southStrikeThreat，player 却在上半区战斗（HUNT #290 defend，row 7）。
 *    口径：southStrikeThreat 中断 SHOOT 与上半区 HUNT（含上半区 defend 标记目标）。
 * ③ t2114：player 据守在安全路口 SHOOT（无火线覆盖），#290 进入邻列直射位后 player 北上一格
 *    进入 #290 横向炮口火线被击伤。口径：SHOOT / 自由 HUNT 移动期间不进入敌车当前炮口火线，
 *    改走不进火线的方向等敌人经过再侧击。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { RULES } from '../../src/config/rules'
import {
  rankTargets,
  type TargetCandidate,
  type TargetContext,
} from '../../src/ai/rule/goals/target-priority'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { GOAL_HUNT, GOAL_SHOOT } from '../../src/ai/rule/contracts/types'
import { GoalController } from '../../src/ai/rule/exec/controller'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { enemyLaneCoversBox } from '../../src/ai/rule/predict/threat'
import { tankCell } from '../../src/ai/rule/core/grid'
import { DIR_VECTORS } from '../../src/utils/direction'
import { driveImpl } from '../../src/ai/rule/exec/drive'

function arena(id: number): StageData {
  return {
    id,
    name: 's20 t48 regression arena',
    tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
    enemies: ['basic'],
  }
}

function addRingBricks(w: ReturnType<typeof seedWorld>): void {
  for (const c of [11, 12, 13, 14]) w.tileMap.grid[23]![c] = 'brick'
  w.tileMap.grid[24]![11] = 'brick'
  w.tileMap.grid[24]![14] = 'brick'
  w.tileMap.grid[25]![11] = 'brick'
  w.tileMap.grid[25]![14] = 'brick'
  w.tileMap.rebuildBaseCache()
}

function makeWorld(seed = 43895726, ring = false): ReturnType<typeof seedWorld> {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.rules = { ...RULES.hard }
  w.difficultyKey = 'hard'
  w.loadStageData(arena(9520), 0)
  clearArena(w)
  if (ring) addRingBricks(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 2
  w.enemiesTotal = 20
  w.enemiesRemaining = 18
  w.baseMaxHp = 120
  w.baseHp = 120
  w.frame = 500
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 263
  p.maxHp = 263
  p.speed = 1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 820
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return w
}

function huntToken(e: ReturnType<typeof placeEnemy>) {
  const c = tankCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, false, c.col, c.row),
    trackId: e.id,
  }
}

describe('s20-t48 ①：多辆 southStrikeThreat 就近处理 + 滞回防振荡', () => {
  it('基地西侧玩家：东侧远车 #290-like 与西侧近车 #318-like 同时 ST ⇒ 就近选西侧', () => {
    const w = makeWorld(43895726)
    positionPlayer(w, 8, 22, 'right')
    const east = placeEnemy(w, 20, 19, 'armor', 'down')
    east.hp = 90
    const west = placeEnemy(w, 4, 18, 'power', 'down')
    west.hp = 200
    expect(southStrikeThreat(w, east)).toBe(true)
    expect(southStrikeThreat(w, west)).toBe(true)
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(west.id)
  })

  it('东侧车变为 defend 层（t2824 同刻）仍按就近不切回东侧', () => {
    const w = makeWorld(43895727)
    positionPlayer(w, 8, 22, 'right')
    const east = placeEnemy(w, 20, 19, 'armor', 'down')
    east.hp = 90
    const west = placeEnemy(w, 4, 18, 'power', 'down')
    west.hp = 200
    expect(southStrikeThreat(w, east)).toBe(true)
    expect(southStrikeThreat(w, west)).toBe(true)
    // 无滞回锚（新一段目标选择）：保留既有真 defend 优先契约
    const out0: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      { defendIds: new Set([east.id]), defending: true, nearBase: false },
      out0,
    )
    expect(out0[0]!.tank.id).toBe(east.id)
    // t2824 实景：上一份主 HUNT 已在西侧（prevHuntId=west）⇒ 滞回保持西侧，不切回东侧
    const out: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      { defendIds: new Set([east.id]), defending: true, nearBase: false, prevHuntId: west.id },
      out,
    )
    expect(out[0]!.tank.id).toBe(west.id)
  })

  it('滞回：上一份主 HUNT 目标仍在且步行距离比最近车多 ≤2 格 ⇒ 保持原目标不来回切', () => {
    const w = makeWorld(43895728)
    positionPlayer(w, 8, 22, 'right')
    const east = placeEnemy(w, 14, 20, 'armor', 'down') // 中心 (15,21)：dBase 6，walk 8
    const west = placeEnemy(w, 4, 20, 'power', 'down') // 中心 (5,21)：dBase 10，walk 6
    expect(southStrikeThreat(w, east)).toBe(true)
    expect(southStrikeThreat(w, west)).toBe(true)
    const ctx: TargetContext = {
      defendIds: new Set(),
      nearBase: false,
      prevHuntId: east.id,
    }
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, ctx, out)
    expect(out[0]!.tank.id).toBe(east.id)
    // 对照：没有滞回偏好时选更近的西侧
    const out2: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set(), nearBase: false }, out2)
    expect(out2[0]!.tank.id).toBe(west.id)
  })
})

describe('s20-t48 ②：southStrikeThreat 中断上半区 HUNT / SHOOT', () => {
  it('上半区 defend 目标（row 7，#290-like）不得压过南下 southStrikeThreat（#207-like）', () => {
    const w = makeWorld(43895729, true)
    positionPlayer(w, 10, 8, 'right')
    const def = placeEnemy(w, 15, 7, 'armor', 'left') // 邻列 (14,7) 直射位，上半区
    def.hp = 195
    const st = placeEnemy(w, 4, 13, 'armor', 'down') // center row 14，southLanePriorityThreat
    st.hp = 245
    expect(defendThreats(w).map((t) => t.id)).toContain(def.id)
    expect(southStrikeThreat(w, st)).toBe(true)
    const out: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      { defendIds: new Set([def.id]), defending: true, nearBase: false },
      out,
    )
    expect(out[0]!.tank.id).toBe(st.id)
    // 目标层：HUNT 主目标应为南下 ST，而不是上半区 defend 车
    const goals = inferGoals(w, PANEL_GOAL_OPTIONS)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(st.id)
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
  })
})

describe('s20-t48 ③：SHOOT / 自由 HUNT 期间不进入敌车炮口火线', () => {
  function makeLaneScene(goalType: 'hunt' | 'shoot') {
    const w = makeWorld(43895730)
    const p = w.player!
    // t2114 同几何：玩家在安全路口 (10,10)，#290 在右上方 row8 朝左；
    // 玩家正上移一格到 row9 会进入 #290 横向弹带（y≈142–146）。
    p.x = 160
    p.y = 160
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.lastTurnMs = -1_000_000
    p.lastFire = -1_000_000
    const e = placeEnemy(w, 16, 8, 'armor', 'left')
    e.x = 256
    e.y = 128
    e.hp = 405
    e.lastFire = -1_000_000
    e.nextFireInterval = 10_000 // 隔离预测下一发，只验证「不进入当前炮口火线」
    e.vx = -1
    e.vy = 0
    e.moving = true
    const ctl = new GoalController(w, { replanEvery: 30 })
    const token =
      goalType === 'hunt'
        ? [huntToken(e)]
        : [
            {
              type: GOAL_SHOOT,
              targetKind: 1,
              slot: 0,
              cell: 17 + 25 * 8,
              untilFrame: w.frame + 200,
            },
          ]
    ctl.setGoals(token)
    ctl.goalCell = { col: 17, row: 8 }
    ctl.stanceCell = { col: 17, row: 8 }
    ctl.path = ['up', 'up', 'right']
    ctl.lastCell = tankCell(p)
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.replanTimer = 25
    return { w, p, ctl, e }
  }

  for (const goalType of ['hunt', 'shoot'] as const) {
    it(`${goalType === 'hunt' ? '自由 HUNT' : 'SHOOT'} 路径首步上移会进入 #290 横向火线 ⇒ 改走安全方向`, () => {
      const { w, ctl, e } = makeLaneScene(goalType)
      const p = w.player!
      expect(enemyLaneCoversBox(w, e, p.x, p.y - 16, p.w, p.h)).toBe(true)
      expect(enemyLaneCoversBox(w, e, p.x, p.y, p.w, p.h)).toBe(false)
      driveImpl(ctl, p)
      const dir = ctl.moveDir
      expect(dir).not.toBe('up')
      expect(dir).not.toBeNull()
      const v = DIR_VECTORS[dir!]
      expect(enemyLaneCoversBox(w, e, p.x + v.dx * 16, p.y + v.dy * 16, p.w, p.h)).toBe(false)
    })
  }
})

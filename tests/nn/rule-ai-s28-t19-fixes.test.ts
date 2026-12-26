/**
 * hard-s28-base-l3-t19-seed43895747.replay（stage 27 Thicket / seed 43895747 / 满池 stageLocal=27）：
 * 追击 southStrikeThreat 敌车（浏览器 id #2146 / 独立进程 id #47）时两次无谓东转 + 多次停顿，
 * 来不及潜入底行，被底行横车（浏览器 #2113 / 独立进程 #14）连射拆家。
 *
 * 本文件只钉**机制不变式**（纯几何/执行账本契约），不钉具体录像 tick：
 *  ① `southBackstabPlan` origin 方案的引导列不得因 `pr === r` 跨率相等判定在相邻列来回翻转；
 *  ② `holdDefendShotCell` 的 60 拍暴露检查必须使用返回守位格 `tankCell(player)` 的 2×2 足迹
 *     （`centerCell = tankCell + (1,1)`，旧写法恒把检查足迹右下偏移一整格）；
 *  ③ 玩家位于 `southStrikeThreat` 敌车北侧追击时，`defend-hold` 不得返回自身格原地冻结（满血基地同样禁止）；
 *  ④ 底行横车直击基地时，`defend-hold` 不得压过 `bottom-row-lane` 潜入底行封路；
 *  ⑤ `tryDirectFire` 非开火截停（`!turnWillCommit` 转向 defer）不得让 `driveImpl` 跳过路径账本
 *     （`plannedGoalSeq`/重规划）与 `iceLaneCommitDir` 释放。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { southBackstabPlan, southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { bottomRowLaneThreat } from '../../src/ai/rule/goals/defend-threat'
import { predictEnemyPath } from '../../src/ai/rule/predict/predict'
import { footprintCells } from '../../src/ai/rule/predict/threat'
import {
  centerCell,
  tankCell,
  tankLaneCoversCell,
  tankBlockingStep,
} from '../../src/ai/rule/core/grid'
import { turnWillCommit } from '../../src/utils/turn-gate'
import type { Cell } from '../../src/utils/grid-search'

const TILES: string[] = []
for (let r = 0; r < GRID; r++) TILES.push('.'.repeat(GRID))

function makeWorld(baseHp = 120): World {
  const w = seedWorld(43895747)
  w.state = 'playing'
  w.loadStageData({ id: 9950, name: 's28-t19 arena', tiles: TILES, enemies: ['basic'] } as never, 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.baseMaxHp = 120
  w.baseHp = baseHp
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.frame = 100
  w.rules = { ...w.rules, turnCooldownMs: 200 }
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 786.5
  p.lastFire = -1e6
  p.lastTurnMs = -1e6
  return w
}

function makeHuntCtl(
  w: World,
  e: { id: number; x: number; y: number },
  defend = true,
): GoalController {
  const ctl = new GoalController(w, {
    threatStep: false,
    safeEntry: false,
    dodge: false,
    replanEvery: 30,
  })
  ctl.setGoals([
    {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 0,
      cell: Math.floor(e.x / CELL) + 25 * Math.floor(e.y / CELL),
      trackId: e.id,
      defend,
    },
  ])
  return ctl
}

/** 独立口径计算敌车 60 拍预测位置炮口线是否覆盖给定 2×2 格集（不调用守位函数）。 */
function enemyPathCoversCells(
  w: World,
  e: { w: number; h: number; dir: 'up' | 'down' | 'left' | 'right' },
  cells: Cell[],
): boolean {
  const path = predictEnemyPath(e as never, 60, w)
  for (const p of path) {
    for (const c of cells) {
      if (tankLaneCoversCell(w, p.x, p.y, e.w, e.h, e.dir, c)) return true
    }
  }
  return false
}

describe('s28-t19 ① southBackstabPlan 引导列稳定（无跨率 pr===r 翻转）', () => {
  it('origin 并道路线在玩家冰面缓滑跨行期间 guideCol 恒等于计划并道列 plan.col', () => {
    const samples: Array<[number, number]> = [
      [160.1, 249.3],
      [168.82, 262.8],
      [177.94, 272.1],
      [185.2, 281.4],
    ]
    const guideCols: number[] = []
    for (const [py, ey] of samples) {
      const w = makeWorld(120)
      positionPlayer(w, 9, 10, 'down')
      const p = w.player!
      p.x = 144
      p.y = py
      p.vx = 0
      p.vy = 1
      const e = placeEnemy(w, 10, 15, 'basic', 'down')
      e.x = 160
      e.y = ey
      e.hp = 145
      e.speed = 1.04
      e.vy = 1.04
      e.vx = 0
      expect(southStrikeThreat(w, e)).toBe(true)
      const plan = southBackstabPlan(w, p, e)
      expect(plan).not.toBeNull()
      expect(plan!.col).toBe(10)
      guideCols.push(plan!.guideCol)
      expect(plan!.guideCol).toBe(plan!.col)
    }
    // 非 vacuous：四个点本身横跨 pr 变化（pr=10 与 pr=11）
    expect(Math.floor(samples[0]![0] / CELL)).toBe(10)
    expect(Math.floor(samples[3]![0] / CELL)).toBe(11)
    expect(new Set(guideCols).size).toBe(1)
  })

  it('正例：已在敌车同列时 guideCol 保持敌车列且 guideRow 不倒退', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 160
    p.y = 160
    p.dir = 'down'
    const e = placeEnemy(w, 10, 15, 'basic', 'down')
    e.x = 160
    e.y = 260
    e.hp = 145
    e.speed = 1.04
    e.vy = 1.04
    e.vx = 0
    const plan = southBackstabPlan(w, p, e)
    expect(plan).not.toBeNull()
    expect(plan!.guideCol).toBe(plan!.col)
    expect(plan!.guideRow).toBeGreaterThanOrEqual(Math.floor(p.y / CELL))
  })
})

describe('s28-t19 ② holdDefendShotCell 暴露检查足迹锚点与返回格一致', () => {
  it('真实左上角足迹被 60 拍预测火线覆盖时不得给 defend-hold 空路径守位', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 128
    p.y = 192
    p.dir = 'down'
    const e = placeEnemy(w, 6, 11, 'basic', 'right')
    e.x = 96
    e.y = 176
    e.hp = 145
    e.speed = 1.0
    e.vx = 1.0
    e.vy = 0
    e.moving = true

    const realFoot = footprintCells(tankCell(p))
    const shiftedFoot = footprintCells(centerCell(p))
    // 夹具自证：真实 2×2 被覆盖、右下偏移 1 格的 2×2 不被覆盖（非 vacuous）
    expect(enemyPathCoversCells(w, e, realFoot)).toBe(true)
    expect(enemyPathCoversCells(w, e, shiftedFoot)).toBe(false)

    const ctl = makeHuntCtl(w, e)
    ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('defend-hold')
  })

  it('正例：真实左上角足迹未被预测火线覆盖时仍正常 defend-hold', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 128
    p.y = 192
    p.dir = 'down'
    const e = placeEnemy(w, 6, 7, 'basic', 'right')
    e.x = 96
    e.y = 120
    e.hp = 145
    e.speed = 1.0
    e.vx = 1.0
    e.vy = 0
    e.moving = true

    const realFoot = footprintCells(tankCell(p))
    expect(enemyPathCoversCells(w, e, realFoot)).toBe(false)
    const ctl = makeHuntCtl(w, e)
    const cell = ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).toBe('defend-hold')
    expect(cell).toEqual(tankCell(p))
  })
})

describe('s28-t19 ③④ defend-hold 不得放走南下/底行直击威胁', () => {
  it('满血基地 + 玩家在 southStrikeThreat 敌车北侧追击 ⇒ 不 defend-hold 原地冻结', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 144
    p.y = 191.1
    p.dir = 'down'
    p.vy = 0.77
    const e = placeEnemy(w, 10, 18, 'basic', 'down')
    e.x = 160
    e.y = 291
    e.hp = 145
    e.speed = 1.04
    e.vy = 1.04
    const e2 = placeEnemy(w, 2, 18, 'basic', 'down')
    e2.x = 32
    e2.y = 289
    e2.hp = 145
    e2.speed = 1.04
    e2.vy = 1.04
    expect(southStrikeThreat(w, e)).toBe(true)
    expect(p.y).toBeLessThan(e.y)

    const ctl = makeHuntCtl(w, e)
    const cell = ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('defend-hold')
    expect(cell).not.toBeNull()
    expect(cell!.row).not.toBe(tankCell(p).row)
  })

  it('正例：玩家已在南下威胁南侧（处于敌车与基地之间）满血基地仍允许 defend-hold', () => {
    const w = makeWorld(120)
    positionPlayer(w, 6, 19, 'up')
    const p = w.player!
    const e = placeEnemy(w, 4, 18, 'basic', 'down')
    expect(southStrikeThreat(w, e)).toBe(true)
    expect(p.y).toBeGreaterThan(e.y)
    const ctl = makeHuntCtl(w, e)
    ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).toBe('defend-hold')
  })

  it('基地受损 + tracked 敌车为底行直击威胁 ⇒ 不 defend-hold，交回底行封路', () => {
    const w = makeWorld(70)
    const p = w.player!
    p.x = 144
    p.y = 318.6
    p.dir = 'down'
    w.tileMap.grid[23]![12] = 'brick'
    w.tileMap.rebuildBaseCache()
    const e = placeEnemy(w, 7, 24, 'basic', 'right')
    e.x = 112
    e.y = 384
    e.hp = 145
    e.speed = 0.98
    e.vx = 0.98
    e.vy = 0
    e.moving = true
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(true)
    expect(southStrikeThreat(w, e)).toBe(true)

    const ctl = makeHuntCtl(w, e)
    const cell = ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('defend-hold')
    expect(cell).not.toBeNull()
    expect(cell!.row).toBeGreaterThan(tankCell(p).row)
  })
})

describe('s28-t19 ⑤ tryDirectFire 非开火早退不破坏路径账本与冰面锁存', () => {
  it('!turnWillCommit 转向 defer 拍仍完成 mustReplan 并释放旧 iceLaneCommitDir', () => {
    const w = makeWorld(120)
    const p = w.player!
    p.x = 144
    p.y = 176
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.lastTurnMs = w.frame * TICK_MS // 转向冷却内 ⇒ turnWillCommit('down') = false
    w.tileMap.grid[12]![10] = 'ice'
    w.tileMap.rebuildBaseCache()
    const e = placeEnemy(w, 9, 17, 'basic', 'down')
    e.x = 150
    e.y = 276
    e.hp = 145
    e.speed = 1.04
    e.vy = 1.04
    e.vx = 0

    const ctl = makeHuntCtl(w, e)
    ctl.stanceCell = { col: 11, row: 14 }
    ctl.goalCell = { col: 11, row: 14 }
    ctl.path = ['up']
    ctl.replanTimer = 25
    ctl.plannedGoalSeq = ctl.goalSeq - 1 // 过期路径账本，mustReplan 必须为真
    ctl.lastCell = { col: 9, row: 11 }
    ctl.iceLaneCommitDir = 'right'
    ctl.iceLaneCommitUntil = w.frame + 60
    ctl.iceLaneCommitGoalSeq = ctl.goalSeq
    ctl.iceLaneCommitGoalIdx = ctl.goalIdx

    const mv = ctl.getMoveDirection()
    // 非 vacuous：本拍确实处于 !turnWillCommit 非开火 defer 场景（不置 firing，原 bestDir='down' 在冷却内）
    expect(turnWillCommit(w, p, 'down')).toBe(false)
    expect(ctl.isFiring()).toBe(false)
    // 路径账本已为本拍最新 goalSeq 更新，旧 up 路径不被保留；旧横向冰面锁存不跨开火决策残留
    expect(ctl.plannedGoalSeq).toBe(ctl.goalSeq)
    expect(ctl.path).not.toEqual(['up'])
    expect(ctl.iceLaneCommitDir).toBeNull()
    // 冰面上非开火 defer 不得被 deferTurn 回退泵旧水平轴 prevMoveDir='right'，而是提交路径纵向 'down'
    expect(p.prevMoveDir).toBe('right')
    expect(mv).toBe('down')
  })
})

describe('s28-t19 ⑥ bottom-row-lane 下潜挡路探针不得提前一整格', () => {
  it('底行车距车底还有 ~15.6px 时 drive 继续输出 down（整格探针默认行为保持不变）', () => {
    const w = makeWorld(20)
    const p = w.player!
    p.x = 112
    p.y = 336.38
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.vx = 0
    p.vy = 1.1
    p.lastFire = w.frame * TICK_MS // 冷却中 ⇒ tryDirectFire HUNT !ready 返回 false，不截停 drive
    w.tileMap.grid[22]![7] = 'ice'
    w.tileMap.grid[23]![12] = 'brick'
    w.tileMap.rebuildBaseCache()
    const e = placeEnemy(w, 6, 24, 'basic', 'right')
    e.x = 100
    e.y = 384
    e.hp = 145
    e.speed = 0.98
    e.vx = 0.98
    e.vy = 0
    e.moving = true

    // 正例对照：旧整格探针仍按原契约判挡（未改全局 API 语义），但 drive 不应据此早停。
    expect(tankBlockingStep(w, p, 'down')).toBe(e)

    const ctl = makeHuntCtl(w, e)
    ctl.stanceCell = { col: 7, row: 24 }
    ctl.goalCell = { col: 7, row: 24 }
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-lane'
    ctl.trackedId = e.id
    ctl.path = ['down']
    ctl.replanTimer = 20
    const mv = ctl.drive(p).dir
    expect(mv).toBe('down')
  })
})

describe('s28-t19 ⑦ 冰面禁用普通地面恒速背击模型', () => {
  it('同一几何普通地面可选 south-backstab（正例对照），冰面（isTankOnIce）不得选恒速背击并道', () => {
    const build = (onIce: boolean): { w: World; ctl: GoalController } => {
      const w = makeWorld(120)
      const p = w.player!
      p.x = 11 * CELL
      p.y = 8.2 * CELL
      p.dir = 'down'
      if (onIce) {
        const ic = Math.floor((p.x + p.w / 2) / CELL)
        const ir = Math.floor((p.y + p.h / 2) / CELL)
        w.tileMap.grid[ir]![ic] = 'ice'
        w.tileMap.rebuildBaseCache()
      }
      const e = placeEnemy(w, 14, 9, 'basic', 'down')
      e.x = 14 * CELL
      e.y = 9.2 * CELL
      e.hp = 145
      e.speed = 1.04
      e.vy = 1.04
      e.vx = 0
      return { w, ctl: makeHuntCtl(w, e, false) }
    }

    const dry = build(false)
    expect(dry.w.isTankOnIce(dry.w.player!)).toBe(false)
    expect(
      southStrikeThreat(
        dry.w,
        dry.w.allTanks.find((t) => t.allegiance === 'enemy')!,
      ),
    ).toBe(true)
    dry.ctl.chooseStance(
      dry.w.player!,
      dry.w.allTanks.find((t) => t.allegiance === 'enemy')!,
    )
    expect(dry.ctl.stanceSelector.state.lastStrategy).toBe('south-backstab')

    const ice = build(true)
    const pIce = ice.w.player!
    const eIce = ice.w.allTanks.find((t) => t.allegiance === 'enemy')!
    expect(ice.w.isTankOnIce(pIce)).toBe(true)
    expect(southBackstabPlan(ice.w, pIce, eIce)).not.toBeNull() // 非冰几何解本身存在 ⇒ 拒绝来自冰面模型门而非无解
    ice.ctl.chooseStance(pIce, eIce)
    expect(ice.ctl.stanceSelector.state.lastStrategy).not.toBe('south-backstab')
  })
})

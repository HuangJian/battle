/**
 * rule-ai-shoot-los-pick.test.ts — 位置 SHOOT 选位必须按「真实弹道视线」而不是「纸面 BFS 预期」（2026-12-24）。
 *
 * 取证根因：`expectAtCell` 的 `laneWalkDist` 种子是玩家四向整条无穷射线（砖后可凿 0.5 权重铺到 4 格砖深），
 * 再对所有射线格做全图 BFS —— 隔着未破砖墙、理论上敌人能绕路到某段射线的车也计入高预期，导致选位器
 * 选出「站定后 17.5% 拍才有敌人进视线」的伪预期位（人类同口径 46.7%）。
 * 新选位 `shootLosPick`：按候选格像素左上角 `(c*16, r*16)` 朝四向用 `predictHitTickAt` 求真实可命中解
 * （砖墙未破前不计墙后敌人的分），选「站过去就真能打到敌车」的位置。
 */
import { describe, expect, it } from 'bun:test'
import type { World } from '../../src/game/World'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { Direction } from '../../src/constants'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'
import { baseInLine } from '../../src/ai/rule/core/grid'
import { expectAtCell } from '../../src/ai/rule/predict/stance-eval'
import { GOAL_SHOOT, type GoalTokenLike } from '../../src/ai/rule/types'
import type { AutoGoalOptions } from '../../src/ai/rule/contracts/options'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9979, name: 'shoot los pick arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const w = seedWorld(44)
  w.state = 'playing'
  w.loadStageData(arena(), 0)
  clearArena(w)
  for (const r of [23, 24, 25]) {
    w.tileMap.grid[r]![BASE_POS.col - 1] = 'brick'
    w.tileMap.grid[r]![BASE_POS.col + 2] = 'brick'
  }
  w.tileMap.grid[23]![BASE_POS.col] = 'brick'
  w.tileMap.grid[23]![BASE_POS.col + 1] = 'brick'
  w.spawnQueue = []
  w.tanks = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.enemiesSpawned = 0
  w.freezeTimer = 0
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = p.maxHp
  positionPlayer(w, 3, 18, 'up')
  w.tileMap.rebuildBaseCache()
  return w
}

/** 独立重算：从假想格左上角 `(col*16, row*16)` 朝四向开火，有几辆敌车当前弹带（AABB）几何可达。 */
function losNowFromCell(w: World, col: number, row: number): number {
  const p = w.player!
  const tx = col * CELL
  const ty = row * CELL
  const dirs: Direction[] = ['up', 'down', 'left', 'right']
  let n = 0
  for (const e of w.allTanks) {
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    let hit = false
    for (const d of dirs) {
      // 用模拟假车位判 baseInLine 方向：直接构造轻量同形对象避免碰真车
      const fake = { ...p, x: tx, y: ty }
      if (baseInLine(w, fake, d)) continue
      if (predictHitTickAt(w, tx, ty, p.w, p.h, p.bulletSpeed, e, d, true) >= 0) {
        hit = true
        break
      }
    }
    if (hit) n++
  }
  return n
}

/** 固定地形：玩家 (3,18) 北 2 格 row16 的 col2..5 砖墙挡住左侧片区；墙后上方聚 6 辆横走敌车（BFS 高预期、直弹道 0）；
 * 右侧 col8 北向走廊完全无砖畅通，放 2 辆横走敌车（站 (8,18) 北向弹带立刻能真打中 2 辆）。 */
function makeBrickDecoyScene(): World {
  const w = makeWorld()
  for (let c = 2; c <= 5; c++) w.tileMap.grid[16]![c] = 'brick'
  const decoys: Array<[number, number, Direction]> = [
    [2, 6, 'right'],
    [4, 6, 'left'],
    [3, 8, 'right'],
    [5, 8, 'left'],
    [2, 11, 'right'],
    [4, 11, 'left'],
  ]
  for (const [c, r, d] of decoys) placeEnemy(w, c, r, 'basic', d)
  placeEnemy(w, 8, 6, 'basic', 'right')
  placeEnemy(w, 8, 9, 'basic', 'left')
  w.tileMap.rebuildBaseCache()
  return w
}

describe('Rule AI 位置 SHOOT 真实弹道视线选位', () => {
  it('选位器 pickLosStance：不被砖墙后高 expectAtCell 鬼位骗走，选出当前弹带真能命中的格', async () => {
    const w = makeBrickDecoyScene()
    const decoyExp = expectAtCell(w, w.player!, w.allTanks, 3, 18, 240)
    const losAtDecoy = losNowFromCell(w, 3, 18)
    const losAtReal = losNowFromCell(w, 8, 18)
    // 夹具前提：脚下（及邻近）确为「高纸面预期、零当前直弹道」的砖后鬼位，(11,18) 为「低预期、有真实弹道」位。
    expect(losAtDecoy).toBe(0)
    expect(decoyExp).toBeGreaterThan(0.5)
    expect(losAtReal).toBeGreaterThanOrEqual(1)

    const mod = (await import('../../src/ai/rule/goals/shoot-stance')) as unknown as {
      pickLosStance?: (
        w: World,
        p: NonNullable<World['player']>,
        tanks: World['allTanks'],
        o: Record<string, number>,
      ) => { cell: number; expect: number; score: number } | null
    }
    expect(typeof mod.pickLosStance).toBe('function')
    const pick = mod.pickLosStance!(w, w.player!, w.allTanks, {
      maxWalk: 7,
      maxBase: 24,
      minBase: 3,
      minValue: 1,
    })
    expect(pick).not.toBeNull()
    const c = pick!.cell % 25
    const r = (pick!.cell / 25) | 0
    expect(losNowFromCell(w, c, r)).toBeGreaterThanOrEqual(1)
  })

  it('planner shootLosPick=true：入口发出的位置 SHOOT 是站过去就有真实弹道解的格，而非砖后高 expect 位', () => {
    const w = makeBrickDecoyScene()
    const opts: AutoGoalOptions = {
      ...PANEL_GOAL_OPTIONS,
      ...({ shootLosPick: true } as Partial<AutoGoalOptions>),
      shootEntryWalk: 7,
      shootPickMinExpect: 1,
      shootStandMaxBase: 24,
      shootEntryMinBase: 3,
      shootCooldown: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
    }
    // 对照：不开 shootLosPick 时旧选位器会被砖后高 expect 鬼位骗走（选到 losNow=0 的位）。
    const oldGoals = inferGoals(w, { ...opts, shootLosPick: false })
    const oldPos = oldGoals.filter((g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1)
    expect(oldPos.length).toBeGreaterThan(0)
    expect(losNowFromCell(w, oldPos[0]!.cell! % 25, (oldPos[0]!.cell! / 25) | 0)).toBe(0)

    const goals = inferGoals(w, opts)
    const pos: GoalTokenLike[] = goals.filter(
      (g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1,
    )
    expect(pos.length).toBeGreaterThan(0)
    const c = pos[0]!.cell! % 25
    const r = (pos[0]!.cell! / 25) | 0
    expect(losNowFromCell(w, c, r)).toBeGreaterThanOrEqual(1)
  })
  it('evalStanceLosAt 暴露 cross（匀速提前量可命中敌车数），与独立 predictHitTickAt 计数逐车一致', async () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    // 沿 col 6 走廊向玩家逼近的车（共线拦截必有提前量解）+ 远处另一向车
    const e1 = placeEnemy(w, 6, 10, 'basic', 'down')
    e1.moving = true
    e1.vx = 0
    e1.vy = 0.8
    const e2 = placeEnemy(w, 6, 5, 'basic', 'down')
    e2.moving = true
    e2.vx = 0
    e2.vy = 0.7
    const e3 = placeEnemy(w, 20, 3, 'basic', 'right')
    w.tileMap.rebuildBaseCache()

    const tx = 6 * CELL
    const ty = 18 * CELL
    const p = w.player!
    const dirs: Direction[] = ['up', 'down', 'left', 'right']
    const fake = { ...p, x: tx, y: ty }
    let indepCross = 0
    for (const e of [e1, e2, e3]) {
      const evx = e.vx
      const evy = e.vy
      const ok = dirs.some((d) => {
        if (baseInLine(w, fake, d)) return false
        const lt = predictHitTickAt(w, tx, ty, p.w, p.h, p.bulletSpeed, e, d, false, 0, evx, evy)
        return lt >= 0 && lt <= 45
      })
      if (ok) indepCross++
    }
    const res = (await import('../../src/ai/rule/goals/shoot-stance')).evalStanceLosAt(
      w,
      p,
      w.allTanks,
      tx,
      ty,
      45,
      0.8,
    ) as { cross?: number }
    expect(indepCross).toBeGreaterThanOrEqual(1)
    expect(res.cross).toBe(indepCross)
  })

  it('shootLosMinCross 入口门：候选格 cross 低于阈值拒绝开段（minCross=99 必 0 SHOOT），满足时发位置 SHOOT', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    // 朝向用 up（vx/vy 仍 0 位置不变，玩家 LOS 射击解不变），避免炮口朝下顺带满足 southStrikeThreat 触发立即中止 SHOOT
    placeEnemy(w, 6, 5, 'basic', 'up')
    placeEnemy(w, 6, 9, 'basic', 'up')
    w.tileMap.rebuildBaseCache()

    const crossFrom = (col: number, row: number): number => {
      const p = w.player!
      const tx = col * CELL
      const ty = row * CELL
      const fake = { ...p, x: tx, y: ty }
      let n = 0
      for (const e of w.allTanks) {
        if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
        const evx = e.vx
        const evy = e.vy
        const ok = (['up', 'down', 'left', 'right'] as Direction[]).some((d) => {
          if (baseInLine(w, fake, d)) return false
          const lt = predictHitTickAt(w, tx, ty, p.w, p.h, p.bulletSpeed, e, d, false, 0, evx, evy)
          return lt >= 0 && lt <= 45
        })
        if (ok) n++
      }
      return n
    }

    const base: AutoGoalOptions = {
      ...PANEL_GOAL_OPTIONS,
      shootEntryWalk: 4,
      shootPickMinExpect: 0.5,
      shootExpectMin: 0.5,
      shootCooldown: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
    }
    const denied = inferGoals(w, {
      ...base,
      ...({ shootLosMinCross: 99 } as Partial<AutoGoalOptions>),
    }).filter((g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1)
    expect(denied.length).toBe(0)

    const okG = inferGoals(w, {
      ...base,
      ...({ shootLosMinCross: 1 } as Partial<AutoGoalOptions>),
    }).filter((g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1)
    for (const g of okG) {
      // 候选格 top-left 像素位的 cross 必须 >= 1
      expect(crossFrom(g.cell! % 25, (g.cell! / 25) | 0)).toBeGreaterThanOrEqual(1)
    }
    expect(okG.length).toBeGreaterThan(0)
  })
})

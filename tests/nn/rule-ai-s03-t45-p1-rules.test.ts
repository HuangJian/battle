/**
 * hard-s03-base-l1-t45-seed43895733.replay 问题1 专题回归测试（交付 R1 + R3；R2 经满池多版实测后按用户拍板留后）：
 *   R1：SHOOT 选位原则上不在敌车的前进方向上（SHOOT 选位器过滤与敌车行进轴对齐且在 heading 前方的格）。
 *   R3：≥2 辆敌车同时南下且所在列可进入下半区时，不选北向 shoot 据守位（移除 `lowerHalfGuardCell`
 *       北向 fallback），改在下半区找合适位置等敌车进入火线时横向 shoot。
 *
 * 纯手工固定 seed 布景（无 Math.random()、不读本地录像），只 import 基线已有导出符号。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { RULES } from '../../src/config/rules'
import { GoalController } from '../../src/ai/rule'
import { GOAL_HUNT } from '../../src/ai/rule/contracts/types'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { tankCell } from '../../src/ai/rule/core/grid'
import { laneCoverCountOnBox } from '../../src/ai/rule/predict/threat'
import {
  lowerHalfGuardCell,
  southboundLowerHalfWaveCount,
} from '../../src/ai/rule/goals/south-lane'
import { pickLosStance } from '../../src/ai/rule/goals/shoot-stance'

function openArena(id = 9995): StageData {
  return {
    id,
    name: 's03-t45 p1 arena',
    tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
    enemies: ['basic'],
  }
}

type WorldLike = ReturnType<typeof seedWorld>

function makeWorld(seed = 43895733): WorldLike {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.rules = { ...RULES.hard, turnCooldownMs: 200 }
  w.difficultyKey = 'hard'
  w.loadStageData(openArena(), 0)
  clearArena(w)
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.baseMaxHp = 120
  w.baseHp = 120
  w.frame = 1679
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 263
  p.maxHp = 263
  p.speed = 1.14
  p.bulletSpeed = 4.2
  p.damage = 105
  p.fireCooldown = 820
  p.nextFireInterval = 820
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return w
}

function putEnemy(
  w: WorldLike,
  col: number,
  row: number,
  x: number,
  y: number,
  dir: Tank['dir'],
  kind: 'basic' | 'fast' | 'power' | 'armor' = 'basic',
): Tank {
  const e = placeEnemy(w, col, row, kind, dir)
  e.x = x
  e.y = y
  e.dir = dir
  e.vx = dir === 'left' ? -e.speed : dir === 'right' ? e.speed : 0
  e.vy = dir === 'up' ? -e.speed : dir === 'down' ? e.speed : 0
  e.moving = true
  e.spawnTimer = 0
  e.lastFire = w.frame * TICK_MS
  e.nextFireInterval = e.fireCooldown
  if (e.aiState) e.aiState.fireTimer = 600
  return e
}

function huntTok(e: Tank) {
  const c = tankCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 0,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, false, c.col, c.row),
    trackId: e.id,
  }
}

describe('问题1 R1：SHOOT 选位原则上不在敌车的前进方向上', () => {
  it('pickLosStance 即使带 prefer 权重也不选正对齐的前进方向格 (6,13)，且仍能选出其它非 null 合格位', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 13)
    putEnemy(w, 6, 6, 96, 96, 'down', 'basic')
    const badCell = 6 + 25 * 13
    const picked = pickLosStance(w, w.player!, w.tanks, {
      maxWalk: 8,
      maxBase: 22,
      minBase: 2,
      minValue: 0.1,
      nearMin: 1,
      preferCell: badCell,
      preferBonus: 10,
    })
    expect(picked).not.toBeNull()
    expect(picked!.cell).not.toBe(badCell)
  })

  it('横向 heading 敌车的前进方向格同样不被 pickLosStance 选中', () => {
    const w = makeWorld()
    positionPlayer(w, 12, 6)
    putEnemy(w, 6, 6, 96, 96, 'right', 'basic')
    const badCell = 10 + 25 * 6
    const picked = pickLosStance(w, w.player!, w.tanks, {
      maxWalk: 8,
      maxBase: 22,
      minBase: 2,
      minValue: 0.1,
      nearMin: 1,
      preferCell: badCell,
      preferBonus: 10,
    })
    expect(picked === null || picked.cell !== badCell).toBe(true)
  })
})

describe('问题1 R3：≥2 辆敌车南下且可入下半区时不北向 shoot，下半区等横向射', () => {
  function makeNorthOnlyShaft() {
    const w = makeWorld(43895747)
    const lines = Array.from({ length: GRID }, () => Array.from({ length: GRID }, () => 's'))
    for (let r = 0; r <= 20; r++) for (let c = 3; c <= 5; c++) lines[r]![c] = '.'
    for (let r = 11; r <= 12; r++) for (let c = 3; c <= 10; c++) lines[r]![c] = '.'
    for (let r = 7; r <= 12; r++) for (let c = 9; c <= 11; c++) lines[r]![c] = '.'
    lines[14]![5] = 'b'
    for (const r of [24, 25]) {
      lines[r]![12] = 'E'
      lines[r]![13] = 'E'
    }
    w.loadStageData(
      {
        id: 9992,
        name: 'north-only shaft',
        tiles: lines.map((r) => r.join('')),
        enemies: ['basic'],
      },
      0,
    )
    w.spawnQueue = []
    w.tanks = []
    w.bullets = []
    w.powerUps = []
    w.baseMaxHp = 120
    w.baseHp = 120
    w.tileMap.rebuildBaseCache()
    positionPlayer(w, 9, 11)
    const p = w.player!
    p.dir = 'up'
    p.fireCooldown = 820
    putEnemy(w, 4, 6, 64, 96, 'down')
    putEnemy(w, 4, 2, 64, 32, 'down')
    return { w, p }
  }

  it('无横向射界、只有旧北向错半格 fallback 时 ⇒ 不再选北向 shoot 格（返回 null）', () => {
    const { w, p } = makeNorthOnlyShaft()
    expect(southboundLowerHalfWaveCount(w)).toBeGreaterThanOrEqual(2)
    expect(lowerHalfGuardCell(w, p)).toBeNull()
  })

  it('正例对照：下半区存在安全横向射位时 lowerHalfGuardCell 仍返回横向据守格且不被火线覆盖', () => {
    const w = makeWorld(43895750)
    positionPlayer(w, 18, 16)
    putEnemy(w, 6, 5, 96, 80, 'down')
    putEnemy(w, 10, 6, 160, 96, 'down')
    expect(southboundLowerHalfWaveCount(w)).toBeGreaterThanOrEqual(2)
    const cell = lowerHalfGuardCell(w, w.player!)
    expect(cell).not.toBeNull()
    if (cell) {
      expect(laneCoverCountOnBox(w, cell.col * CELL, cell.row * CELL, CELL * 2, CELL * 2)).toBe(0)
      const offLane = w.tanks.some(
        (e) =>
          Math.abs(Math.floor(e.x / CELL) - cell.col) >= 2 && cell.row >= Math.floor(e.y / CELL),
      )
      expect(offLane).toBe(true)
    }
  })

  it('正例集成：下半区有横向据守位时 GoalController 的 lower-half-guard 选中横向格（不被火线覆盖）', () => {
    const w = makeWorld(43895750)
    positionPlayer(w, 8, 11, 'down')
    putEnemy(w, 6, 5, 96, 80, 'down')
    putEnemy(w, 12, 5, 192, 80, 'down')
    expect(southboundLowerHalfWaveCount(w)).toBeGreaterThanOrEqual(2)
    const ctl = new GoalController(w, { replanEvery: 30, safeEntry: false })
    ctl.setGoals([huntTok(w.tanks[0]!)])
    const cell = ctl.goalCell
    expect(cell).not.toBeNull()
    expect(laneCoverCountOnBox(w, cell!.col * CELL, cell!.row * CELL, CELL * 2, CELL * 2)).toBe(0)
  })
})

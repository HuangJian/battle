/**
 * 用户口径 2026-12-28：任何「对枪 / 火力优势」判据都不得比较 damage/hp，
 * 必须比较**开火频率**——目标基础射击间隔 `fireCooldown` 不短于玩家才可对枪
 * （相同间隔视为不慢于玩家）。原因：对枪时双方弹丸对消，damage 差再多也不改变
 * 「交换是否成立」；真正决定压制的是射速（power / 高 level fast 精英）与炮口数量。
 *
 * 覆盖统一后的四个判据出口：soloDuelAdvantage / duelOkAtCell / duelAdvantage /
 * closeAlignedDuelEnemy + alignedDuelShotEnemy。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { World } from '../../src/game/World'
import { duelAdvantage } from '../../src/ai/rule/goals/goal-shoot'
import {
  duelOkAtCell,
  fireRateNotSlower,
  soloDuelAdvantage,
} from '../../src/ai/rule/predict/stance-eval'
import { alignedDuelShotEnemy, closeAlignedDuelEnemy } from '../../src/ai/rule/predict/threat'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9993, name: 'fire-rate duel arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895746): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(arena(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 163
  p.maxHp = 263
  p.speed = 1.14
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

describe('对枪判据比开火频率不比伤害（用户口径 2026-12-28）', () => {
  it('fireRateNotSlower：等频与更慢为真、更快为假', () => {
    const w = makeWorld()
    const p = w.player!
    const e = placeEnemy(w, 5, 6, 'basic', 'down')
    e.fireCooldown = p.fireCooldown + 100
    expect(fireRateNotSlower(p, e)).toBe(true)
    e.fireCooldown = p.fireCooldown
    expect(fireRateNotSlower(p, e)).toBe(true)
    e.fireCooldown = p.fireCooldown - 100
    expect(fireRateNotSlower(p, e)).toBe(false)
  })

  it('soloDuelAdvantage：单非 power 覆盖 + 目标开火更快 ⇒ 无优势；等频/更慢才有', () => {
    const w = makeWorld()
    positionPlayer(w, 5, 10, 'up')
    const p = w.player!
    const e = placeEnemy(w, 5, 6, 'basic', 'down')
    // 几何前提自证：目标确实单炮口压住玩家、玩家也能打它。
    expect(soloDuelAdvantage(w, p, e)).toBe(true)
    e.fireCooldown = p.fireCooldown - 100
    expect(soloDuelAdvantage(w, p, e)).toBe(false)
    e.fireCooldown = p.fireCooldown
    expect(soloDuelAdvantage(w, p, e)).toBe(true)
    e.fireCooldown = p.fireCooldown + 100
    expect(soloDuelAdvantage(w, p, e)).toBe(true)
  })

  it('duelOkAtCell：同一格覆盖下只认「不慢于玩家」的目标', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 16, 'up')
    const p = w.player!
    const e = placeEnemy(w, 13, 16, 'basic', 'left')
    const tanks = w.allTanks.filter((t) => t.alive)
    const cell = { col: 10, row: 16 }
    e.fireCooldown = p.fireCooldown + 100
    expect(duelOkAtCell(w, p, cell.col, cell.row, tanks)).toBe(true)
    e.fireCooldown = p.fireCooldown
    expect(duelOkAtCell(w, p, cell.col, cell.row, tanks)).toBe(true)
    e.fireCooldown = p.fireCooldown - 100
    expect(duelOkAtCell(w, p, cell.col, cell.row, tanks)).toBe(false)
  })

  it('duelAdvantage：目标更快则不算 SHOOT 对枪优势', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 16, 'up')
    const p = w.player!
    const e = placeEnemy(w, 13, 16, 'basic', 'left')
    const tanks = w.allTanks.filter((t) => t.alive)
    e.fireCooldown = p.fireCooldown - 100
    expect(duelAdvantage(w, p, e, tanks)).toBe(false)
    e.fireCooldown = p.fireCooldown + 100
    expect(duelAdvantage(w, p, e, tanks)).toBe(true)
  })

  it('kind 不再参与判据：power 但调慢射速 ⇒ 仍可对枪；basic 调快 ⇒ 不可对枪（mod 友好）', () => {
    const w = makeWorld()
    positionPlayer(w, 5, 10, 'up')
    const p = w.player!
    const powerSlow = placeEnemy(w, 5, 6, 'power', 'down')
    powerSlow.fireCooldown = p.fireCooldown + 100 // 未来 mod：power 数值被调慢
    expect(soloDuelAdvantage(w, p, powerSlow)).toBe(true)
    const tanks = w.allTanks.filter((t) => t.alive)
    expect(duelOkAtCell(w, p, 5, 10, tanks)).toBe(true)

    const basicFast = placeEnemy(w, 9, 6, 'basic', 'down')
    basicFast.fireCooldown = p.fireCooldown - 100
    expect(soloDuelAdvantage(w, p, basicFast)).toBe(false)
  })

  it('closeAlignedDuelEnemy / alignedDuelShotEnemy：开火更快的敌车不当站定对枪对象', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 16, 'up')
    const e = placeEnemy(w, 13, 16, 'basic', 'left')
    e.fireCooldown = p.fireCooldown + 100
    expect(closeAlignedDuelEnemy(w, p)).toBe(e)
    e.fireCooldown = p.fireCooldown - 100
    expect(closeAlignedDuelEnemy(w, p)).toBeNull()

    // alignedDuelShotEnemy：正上方对齐、玩家朝上有 live 命中解。
    const w2 = makeWorld()
    positionPlayer(w2, 5, 18, 'up')
    const p2 = w2.player!
    const e2 = placeEnemy(w2, 5, 15, 'basic', 'down')
    expect(alignedDuelShotEnemy(w2, p2)).toBe(e2)
    e2.fireCooldown = p2.fireCooldown - 100
    expect(alignedDuelShotEnemy(w2, p2)).toBeNull()
    e2.fireCooldown = p2.fireCooldown
    expect(alignedDuelShotEnemy(w2, p2)).toBe(e2)
  })
})

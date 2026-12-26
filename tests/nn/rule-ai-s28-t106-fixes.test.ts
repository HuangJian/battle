/**
 * hard-s28-base-l2-t106-seed43895739.replay（id=692，stage 27 Thicket）两问题回归：
 *
 * ① t2921–3176 玩家在基地东侧 `(x=240, y≈345)` 冰面附近振荡 284 拍（vx 恒 0、y 在 330↔352 往复），
 *    基地血量 120→70。根因：冰面轴锁下横向破轴需连续 ~21 拍按住 left，但规则层每 13 拍保持闸到期
 *    或漂入 row20/22 后 A* 首步翻成 down/up 把车拉回垂直向，反复给 vy 重新加速；同时 `snapPerp`
 *    口径的 `stepStatus` 把偏格车误判成前缘撞环墙砖触发 `carvePlan`。
 * ② t3332–3336 玩家尚未到达底行（`py=370.56`，弹带 `383.56`）就左转朝底行敌车（`ey=384`，弹带 `397`）
 *    开火，两弹带错开 13.4px 永不对消，我方一发只换到 105 伤（敌 250hp 需 3 发）并被打死。
 *    修复口径（用户）：有火力优势（`soloDuelAdvantage`）时先对齐弹道再合理计算转向时机对枪抵消。
 *
 * 全部测试只用基线公开接口（`Simulation` + `RuleAIInput`），不含新导出函数 import，可在未改源码上复现红。
 */
import { describe, expect, it } from 'bun:test'
import { BULLET, GRID, TICK_MS } from '../../src/constants'
import type { Tank } from '../../src/types'
import { Simulation } from '../../src/game/Simulation'
import { RULES } from '../../src/config/rules'
import { RuleAIInput } from '../../src/ai/RuleAIInput'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

/** 复刻录像 base 东侧局部地形（row 23 护墙砖 col 11–14、row 17–22 冰、底行 y=384 空）。 */
function makeThicketArena(seed = 43895739) {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.rules = { ...RULES.hard }
  world.difficultyKey = 'hard'
  world.loadStageData(
    {
      id: 1,
      name: 's28-t106 arena',
      tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
      enemies: ['basic'],
    },
    0,
  )
  clearArena(world)
  world.player2 = null
  for (let r = 17; r <= 21; r++) {
    for (let c = 6; c <= 19; c++) world.tileMap.grid[r]![c] = 'ice'
  }
  for (let c = 6; c <= 9; c++) {
    world.tileMap.grid[22]![c] = 'ice'
    world.tileMap.grid[23]![c] = 'ice'
  }
  for (let c = 16; c <= 19; c++) {
    world.tileMap.grid[22]![c] = 'ice'
    world.tileMap.grid[23]![c] = 'ice'
  }
  for (let c = 10; c <= 15; c++) {
    world.tileMap.grid[22]![c] = 'empty'
    world.tileMap.grid[23]![c] = 'empty'
  }
  for (let c = 11; c <= 14; c++) world.tileMap.grid[23]![c] = 'brick'
  world.tileMap.grid[24]![14] = 'brick'
  world.tileMap.grid[25]![14] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.bullets = []
  world.powerUps = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 20
  world.enemiesRemaining = 20
  world.baseMaxHp = 120
  world.baseHp = 120
  world.lives = 3
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 63
  p.maxHp = 263
  p.speed = 1.047
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 822
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return world
}

interface RunStats {
  playerHits: number
  cancels: number
  playerShots: Array<{ tick: number; x: number; y: number; dir: string }>
  minX: number
  enemy: Tank
}

function runClosedLoop(
  world: ReturnType<typeof makeThicketArena>,
  ticks: number,
  setup: (p: NonNullable<typeof world.player>) => Tank,
): RunStats {
  const p = world.player!
  const enemy = setup(p)
  const input = new RuleAIInput(world)
  const sim = new Simulation(world, input)
  sim.input = input
  const stats: RunStats = {
    playerHits: 0,
    cancels: 0,
    playerShots: [],
    minX: p.x,
    enemy,
  }
  for (let i = 0; i < ticks && world.state === 'playing'; i++) {
    sim.tick()
    input.endFrame?.()
    const frame = world.frame
    for (const ev of world.consumeEvents()) {
      if (ev.type === 'player_hit') stats.playerHits += 1
      else if (ev.type === 'bullet_cancelled') stats.cancels += 1
      else if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        stats.playerShots.push({
          tick: frame,
          x: ev.bullet.x,
          y: ev.bullet.y,
          dir: ev.bullet.dir,
        })
      }
    }
    stats.minX = Math.min(stats.minX, p.x)
  }
  return stats
}

describe('hard-s28-t106 ①：冰面轴锁 + 格线漂行导致的基地旁横向振荡', () => {
  it('侧贴护墙滑行（y≈345, vy≈1.04）往西侧底行推进：120 拍内脱离 x=240 并保住环墙顶砖', () => {
    const world = makeThicketArena()
    const stats = runClosedLoop(world, 120, (p) => {
      p.x = 240
      p.y = 345.0324
      p.dir = 'down'
      p.prevMoveDir = 'down'
      p.vy = 1.04
      p.moving = true
      p.lastTurnMs = world.frame * TICK_MS - 500
      const e = placeEnemy(world, 4, 24, 'basic', 'right')
      e.lastFire = world.frame * TICK_MS - 100
      e.hp = 250
      return e
    })
    expect(stats.minX).toBeLessThan(205)
    for (let c = 11; c <= 14; c++) {
      expect(world.tileMap.grid[23]![c]).toBe('brick')
    }
  })

  it('正例对照：冰面已在 y=336 干净走廊平滑西行时，保持横移不拐头、不刹停', () => {
    const world = makeThicketArena()
    runClosedLoop(world, 40, (p) => {
      p.x = 240
      p.y = 336
      p.dir = 'left'
      p.prevMoveDir = 'left'
      p.vx = -1.04
      p.vy = 0
      p.moving = true
      p.lastTurnMs = world.frame * TICK_MS - 500
      const e = placeEnemy(world, 2, 24, 'basic', 'right')
      e.lastFire = world.frame * TICK_MS - 100
      e.hp = 250
      return e
    })
    const p = world.player!
    expect(p.x).toBeLessThan(205)
    expect(Math.abs(p.y - 336)).toBeLessThan(2)
  })
})

describe('hard-s28-t106 ②：火力优势下未对齐底行弹道的转向开火与对枪对消', () => {
  it('错位 13.4px 不立即左转换血：先对齐到底行弹带再转向开火对消，60 拍内零受击且有对消', () => {
    const world = makeThicketArena()
    let eRef: Tank | null = null
    const stats = runClosedLoop(world, 60, (p) => {
      p.x = 144
      p.y = 370.56
      p.dir = 'down'
      p.prevMoveDir = 'down'
      p.vy = 1.0
      p.moving = true
      p.lastTurnMs = world.frame * TICK_MS - 780
      const e = placeEnemy(world, 0, 24, 'basic', 'right')
      e.x = 0
      e.y = 384
      e.hp = 250
      e.lastFire = world.frame * TICK_MS - 700
      if (e.aiState) {
        e.aiState.currentDir = 'right'
        e.aiState.thinkTimer = 2000
        e.aiState.fireTimer = 155
      }
      eRef = e
      return e
    })
    expect(stats.playerHits).toBe(0)
    expect(world.player!.hp).toBe(63)
    expect(stats.cancels).toBeGreaterThanOrEqual(1)
    expect(stats.playerShots.length).toBeGreaterThan(0)
    const first = stats.playerShots[0]!
    const eBandY = eRef!.y + 13
    expect(Math.abs(first.y - eBandY)).toBeLessThan(BULLET)
  })

  it('正例对照：本就已对齐敌车弹带（y=384）时立即转向开火，不白走对齐步', () => {
    const world = makeThicketArena()
    const stats = runClosedLoop(world, 12, (p) => {
      p.x = 144
      p.y = 384
      p.dir = 'down'
      p.prevMoveDir = 'down'
      p.vy = 1.0
      p.moving = true
      p.lastTurnMs = world.frame * TICK_MS - 780
      const e = placeEnemy(world, 0, 24, 'basic', 'right')
      e.x = 0
      e.y = 384
      e.hp = 250
      e.lastFire = world.frame * TICK_MS - 700
      if (e.aiState) {
        e.aiState.currentDir = 'right'
        e.aiState.thinkTimer = 2000
        e.aiState.fireTimer = 155
      }
      return e
    })
    expect(stats.playerShots.length).toBeGreaterThan(0)
    const first = stats.playerShots[0]!
    expect(first.tick).toBeLessThanOrEqual(4)
    expect(Math.abs(first.y - 397)).toBeLessThan(1)
  })

  it('正例对照：当前一枪即可击杀敌车（hp < damage）时不拖延对枪窗口', () => {
    const world = makeThicketArena()
    const stats = runClosedLoop(world, 25, (p) => {
      p.x = 144
      p.y = 370.56
      p.dir = 'down'
      p.prevMoveDir = 'down'
      p.vy = 1.0
      p.moving = true
      p.lastTurnMs = world.frame * TICK_MS - 780
      const e = placeEnemy(world, 0, 24, 'basic', 'right')
      e.x = 0
      e.y = 384
      e.hp = 90
      e.lastFire = world.frame * TICK_MS
      if (e.aiState) {
        e.aiState.currentDir = 'right'
        e.aiState.thinkTimer = 2000
        e.aiState.fireTimer = 60 * TICK_MS // 敌车下一发还很远（60 拍后），我方一枪即可收掉
      }
      return e
    })
    expect(stats.enemy.alive).toBe(false)
    expect(stats.playerHits).toBe(0)
    expect(stats.playerShots.length).toBeGreaterThan(0)
    expect(stats.playerShots[0]!.tick).toBeLessThanOrEqual(4)
  })
})

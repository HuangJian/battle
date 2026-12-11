/**
 * goal-evade.test.ts — 「横扫脱离弹道」（`huntEvade`）契约（2026-12-11）。
 *
 * 量出来的机制（`tmp/hunt-shot-probe2.ts`，hunt1 1,143 段配对）：
 *   · 敌方开火沿**自身朝向**、按计时器触发，不瞄玩家 ⇒ 每发是否命中 = 玩家那一刻是否压在其炮口轴线上；
 *   · 弹道无遮挡且开火时玩家在轴线 ±18px 内的弹：人类被打中 41%，执行器 72%
 *     —— 人类会在子弹飞行期（15–30 拍，可横移 1.5–3 格）走出弹道，执行器一步不挪。
 *
 * 钉五件事：
 *   ① 弹道正中、飞行还有足够拍数 ⇒ 返回**离开弹道那一侧**的方向；
 *   ② 那一侧走不了（墙/地形）⇒ 退到另一侧；
 *   ③ 到达太近（来不及）⇒ 不触发；
 *   ④ 横向偏移已 ≥ clearance（本来打不中）⇒ 不触发；
 *   ⑤ 弹道被墙挡住（子弹到不了我这一格）⇒ 不触发。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { clearArena, seedWorld } from '../helpers'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { evadeDir } from '../../src/nn/goal/threat'
import { canStep } from '../../src/ai/perception'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9911, name: 'Evade Arena', tiles, enemies: [] }
}

/** 玩家左上角站 (col,row)（2×2 足迹）。 */
function makeWorld(bricks: string[] = [], col = 10, row = 12): World {
  const world = seedWorld(41)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // 砖必须在 clearArena 之后放（它会清空全场地形）。
  for (const b of bricks) {
    const [c, r] = b.split(',').map(Number)
    world.tileMap.set(c!, r!, 'brick')
  }
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = col * CELL
  p.y = row * CELL
  p.dir = 'up'
  return world
}

/**
 * 在玩家正上方 `cellsUp` 格放一发向下飞的敌弹。`dx` 是弹道相对玩家中心的横向偏移（px）。
 * speed 取 4px/拍（引擎普通弹速量级）⇒ 6 格 ≈ 24 拍。
 */
function bulletAbove(world: World, cellsUp = 6, dx = 0, speed = 4): void {
  const p = world.player!
  const pcx = p.x + p.w / 2
  const bcy = p.y + p.h / 2 - cellsUp * CELL
  world.bullets.push({
    alive: true,
    x: pcx + dx - 3,
    y: bcy - 3,
    w: 6,
    h: 6,
    dir: 'down',
    allegiance: 'enemy',
    speed,
    isPlayer: false,
    owner: 'enemy',
    tileHits: 0,
    pierce: 0,
  } as never)
}

const opts = { clearancePx: 26, minTicks: 6, maxCells: 12 }

describe('evadeDir — 横扫脱离弹道', () => {
  it('① 弹道正中 ⇒ 返回一侧横移方向', () => {
    const world = makeWorld()
    bulletAbove(world, 6, 0)
    const d = evadeDir(world, world.player!, opts)
    expect(d === 'left' || d === 'right').toBe(true)
  })

  it('① 玩家在弹道左侧 ⇒ 往左走（离开弹道）', () => {
    const world = makeWorld()
    // 弹道在玩家中心右侧 8px：玩家中心偏左 ⇒ 该往左让。
    bulletAbove(world, 6, 8)
    expect(evadeDir(world, world.player!, opts)).toBe('left')
  })

  it('② 该侧走不了（墙）⇒ 退到另一侧', () => {
    // 玩家 2×2 足迹左缘是第 10 列 ⇒ 把第 9 列的 12/13 行砌砖（只堵左侧，不覆盖车主）。
    const bricks: string[] = ['9,12', '9,13']
    const world = makeWorld(bricks)
    bulletAbove(world, 6, 8)
    const p = world.player!
    const d = evadeDir(world, p, {
      ...opts,
      canStep: (dir) => canStep(world, p, dir, true),
    })
    expect(d).toBe('right')
  })

  it('③ 到达太近（< minTicks）⇒ 不触发', () => {
    const world = makeWorld()
    bulletAbove(world, 1, 0)
    expect(evadeDir(world, world.player!, opts)).toBe(null)
  })

  it('④ 横向偏移已 ≥ clearance ⇒ 不触发', () => {
    const world = makeWorld()
    bulletAbove(world, 6, 40)
    expect(evadeDir(world, world.player!, opts)).toBe(null)
  })

  it('⑤ 弹道被砖挡住 ⇒ 不触发', () => {
    // 玩家上方 3 格处横一排砖：这颗子弹会先撞砖，不会打到玩家。
    const bricks: string[] = ['9,9', '10,9', '11,9']
    const world = makeWorld(bricks)
    bulletAbove(world, 6, 0)
    expect(evadeDir(world, world.player!, opts)).toBe(null)
  })

  it('敌方子弹之外（玩家自己的弹）不影响', () => {
    const world = makeWorld()
    const p = world.player!
    world.bullets.push({
      alive: true,
      x: p.x + 13,
      y: p.y + 13,
      w: 6,
      h: 6,
      dir: 'down',
      allegiance: 'player',
      speed: 4,
      isPlayer: true,
      owner: 'player',
      tileHits: 0,
      pierce: 0,
    } as never)
    expect(evadeDir(world, world.player!, opts)).toBe(null)
  })
})

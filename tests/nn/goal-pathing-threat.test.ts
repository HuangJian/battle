/**
 * goal-pathing-threat.test.ts — A* 成本数组的尺寸契约（2026-12-11 回归）。
 *
 * `threat.ts` / `fire-route.ts` 按 `GRID*GRID`（26×26=676）生产成本图，`pathfind` 也按
 * `row*GRID+col` 索引；而 `chooseAim` 曾用 `N*N`（25×25=625）校验长度 ⇒ 数组被静默丢弃，
 * `threatAvoid` / `fireRoute` 全部是空转（这解释了 2026-12-10「威胁 A* 零效果」的读数）。
 *
 * 这里钉住：676 长度的威胁数组必须真的改变选路。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import { chooseAim } from '../../src/ai/rule/pathing'
import type { StageData } from '../../src/types'
import { clearArena, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9911, name: 'Pathing Threat Arena', tiles, enemies: [] }
}

function makeWorld(): World {
  const world = seedWorld(23)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 5 * CELL
  p.y = 5 * CELL
  p.dir = 'up'
  return world
}

describe('chooseAim 成本数组尺寸（GRID=26）', () => {
  it('676 长度的火线代价必须生效：直路被加价 ⇒ 绕行', () => {
    const world = makeWorld()
    const from = { col: 5, row: 5 }
    const to = { col: 5, row: 1 }
    const clean = chooseAim(world, from, to, false, true, null, null)
    expect(clean).not.toBeNull()
    expect(clean!.length).toBe(4)

    // 把正上方那条 4 格直路整条加价（row*GRID+col，与 pathfind 同约定）。
    const threat = new Float64Array(GRID * GRID)
    for (let r = 1; r <= 4; r++) threat[r * GRID + 5] = 50
    const safe = chooseAim(world, from, to, false, true, threat, null)
    expect(safe).not.toBeNull()
    expect(safe!.length).toBeGreaterThan(4)
  })

  it('676 长度的掩体收益必须生效：多走两格换墙后路线（R13 路线层）', () => {
    const world = makeWorld()
    const from = { col: 5, row: 5 }
    const to = { col: 5, row: 1 }
    const plain = chooseAim(world, from, to, false, true, null, null, null)
    expect(plain).not.toBeNull()
    expect(plain!.length).toBe(4)

    // 直路（col 5）没有掩体；西侧 col 3/4 整条记掩体收益。
    const cover = new Float64Array(GRID * GRID)
    for (let r = 1; r <= 5; r++) {
      cover[r * GRID + 3] = 0.45
      cover[r * GRID + 4] = 0.45
    }
    const hidden = chooseAim(world, from, to, false, true, null, null, cover)
    expect(hidden).not.toBeNull()
    expect(hidden!.length).toBeGreaterThan(4)
  })
})

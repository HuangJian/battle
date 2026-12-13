/**
 * goal-carve-fire-line.test.ts — 拆砖「火线覆盖」口径（2026-12-13 · x202 g18 回归）。
 *
 * 引擎子弹是 6px（`SimulationCombat.updateFire`：`by = tank.y + h/2 - BULLET/2`），
 * 一辆 32px 车停在 y=272 时子弹覆盖 row 17 与 row 18 **两行**。
 * 旧版 `carvePlan` 按整数格推「中线 = cell.row+1」，看到 row 17 的砖在「非中线」就横移，
 * 而横移 1px 就翻格坐标 ⇒ A* 换出反向首步 ⇒ 与路径反复对拉（g18 实测 200+ 拍 0 发）。
 *
 * 这里钉住：砖在车身前缘、且落在**子弹带**里 ⇒ 必须直接开火，不许横移。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import { carvePlan, type MotionIO } from '../../src/ai/rule/motion'
import { tankCell } from '../../src/ai/rule/grid'
import { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { clearArena, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9921, name: 'Carve Fire Line Arena', tiles, enemies: [] }
}

function makeWorld(): World {
  const world = seedWorld(31)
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
  return world
}

interface Recorder extends MotionIO {
  moves: (string | null)[]
}

function recorder(world: World): Recorder {
  const io: Recorder = {
    world,
    firing: false,
    replanTimer: 10,
    stats: { carves: 0 },
    moves: [],
    setMove(d) {
      io.moves.push(d)
    },
  }
  return io
}

describe('carvePlan 火线覆盖（6px 子弹带）', () => {
  it('砖在车身前缘的「非中线」行，但落在子弹带里 ⇒ 直接开火（g18 (5,17)）', () => {
    const world = makeWorld()
    // g18 局部地形：col 5 的砖墙 rows 14..17。
    for (let r = 14; r <= 17; r++) world.tileMap.set(5, r, 'brick')
    const p = world.player!
    p.x = 3 * CELL
    p.y = 17 * CELL
    p.dir = 'right'
    const io = recorder(world)
    const done = carvePlan(io, p, tankCell(p), 'right', true)
    expect(done).toBe(true)
    expect(io.firing).toBe(true)
    expect(io.moves).toEqual(['right'])
    expect(io.stats.carves).toBe(1)
  })

  it('竖走同口径：砖在左列、落在子弹带里 ⇒ 直接开火', () => {
    const world = makeWorld()
    // 车身 rows 19..20（y=304），子弹列 = x+13..x+18。
    world.tileMap.set(6, 21, 'brick')
    world.tileMap.set(7, 21, 'brick')
    const p = world.player!
    p.x = 5 * CELL
    p.y = 19 * CELL
    p.dir = 'down'
    const io = recorder(world)
    const done = carvePlan(io, p, tankCell(p), 'down', true)
    expect(done).toBe(true)
    expect(io.firing).toBe(true)
    expect(io.moves).toEqual(['down'])
  })

  it('砖在前缘但不在子弹带里 ⇒ 横移一格，不开火', () => {
    const world = makeWorld()
    // y=278（rows 17/18）时子弹带只覆盖 row 18（by=291 → 291..296）；
    // 前缘 col 5 的砖在 row 17 ⇒ 打不到，必须上移一格把它挪到火线。
    world.tileMap.set(5, 17, 'brick')
    const p = world.player!
    p.x = 3 * CELL
    p.y = 17 * CELL + 6
    p.dir = 'right'
    const io = recorder(world)
    const done = carvePlan(io, p, tankCell(p), 'right', true)
    expect(done).toBe(true)
    expect(io.firing).toBe(false)
    expect(io.moves).toEqual(['up'])
  })

  it('bandFire=false（HUNT/SHOOT）逐字节旧行为：只认中线，不额外开火', () => {
    const world = makeWorld()
    for (let r = 14; r <= 17; r++) world.tileMap.set(5, r, 'brick')
    const p = world.player!
    p.x = 3 * CELL
    p.y = 17 * CELL
    p.dir = 'right'
    const io = recorder(world)
    const done = carvePlan(io, p, tankCell(p), 'right', false)
    expect(done).toBe(true)
    expect(io.firing).toBe(false)
    expect(io.moves).toEqual(['up'])
  })
})

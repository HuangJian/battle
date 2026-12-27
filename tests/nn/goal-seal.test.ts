/**
 * goal-seal.test.ts — 「基地裸奔封路」几何的契约（defend1 族，2026-12-11）。
 *
 * 这组用例钉的是**口径**，不是策略：
 *   ① 弹道判定必须按**弹丸矩形**（4px，可跨格），按格心取单列会漏判「已破洞」（第一版就这么错）；
 *   ② 封路格的 2×2 足迹必须真的盖住弹丸经过的位置，否则车身只是「站在旁边」；
 *   ③ 还能被环墙砖挡住时不算裸奔（不拿车身去换）。
 *
 * 背景：`tools/sim/human-replay/defend-gap.ts` 452 段里执行器丢基地 6.4% vs 人类 3.1%，逐拍对账
 * （g17-17-t1316）显示人类靠车身压弹道救场 —— 规则本身经 A/B 否决（早封路更差），但几何口径
 * 要留住，Stage 2 的特征里还要用。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import { pickStance } from '../../src/ai/rule/aim'
import {
  acuteSealTarget,
  isRingCell,
  laneAhead,
  ringBricksLeft,
  sealPlate,
  sealsLane,
} from '../../src/ai/rule/seal'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(tiles: string[]): StageData {
  return { id: 9123, name: 'Seal Arena', tiles, enemies: [] }
}

/** 26×26 全空（含 base 由 clearArena 放回）。 */
function emptyRows(): string[] {
  const rows: string[] = []
  for (let r = 0; r < GRID; r++) rows.push('.'.repeat(GRID))
  return rows
}

function makeWorld(tiles?: string[]): World {
  const world = seedWorld(7)
  world.state = 'playing'
  world.loadStageData(arena(tiles ?? emptyRows()), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.spawnTimer = 0
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

describe('环墙格口径', () => {
  it('上/左/右三边共 8 格，底边出界不算', () => {
    const bc = BASE_POS.col
    const br = BASE_POS.row
    const cells: string[] = []
    for (let r = 0; r < GRID; r++) {
      for (let c = 0; c < GRID; c++) if (isRingCell(c, r)) cells.push(`${c},${r}`)
    }
    expect(cells.length).toBe(8)
    expect(isRingCell(bc - 1, br - 1)).toBe(true)
    expect(isRingCell(bc + 2, br + 1)).toBe(true)
    // 底边（br+2 出界）与基地本体都不是环墙
    expect(isRingCell(bc, br)).toBe(false)
    expect(isRingCell(bc + 3, br)).toBe(false)
    expect(isRingCell(bc, br - 1)).toBe(true)
  })
})

describe('laneAhead：按弹丸矩形判「裸奔」', () => {
  it('环墙完好 ⇒ ring（还能挡一发）', () => {
    const world = makeWorld()
    // 上边一行环墙全放砖
    for (let c = BASE_POS.col - 1; c <= BASE_POS.col + 2; c++)
      world.tileMap.grid[BASE_POS.row - 1]![c] = 'brick'
    const e = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 8, 'basic', 'down')
    expect(laneAhead(world, e)).toBe('ring')
    expect(sealPlate(world, e).length).toBe(0) // 不裸奔 ⇒ 不给封路格
  })

  it('环墙破洞 ⇒ base，且封路格盖住弹丸矩形', () => {
    const world = makeWorld()
    for (let c = BASE_POS.col - 1; c <= BASE_POS.col + 2; c++)
      world.tileMap.grid[BASE_POS.row - 1]![c] = 'brick'
    // 弹丸 4px 从炮口出、必然跨格 ⇒ 一条能打到基地的竖直弹道要**相邻两格**都空。
    world.tileMap.grid[BASE_POS.row - 1]![BASE_POS.col + 1] = 'empty'
    world.tileMap.grid[BASE_POS.row - 1]![BASE_POS.col + 2] = 'empty'
    const e = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 8, 'basic', 'down')
    expect(laneAhead(world, e)).toBe('base')

    const plate = sealPlate(world, e)
    expect(plate.length).toBeGreaterThan(0)
    // 每格都必须能用 2×2 足迹盖住弹丸的 x 范围，且落在敌车与基地之间
    const bx = e.x + e.w / 2 - 2
    const eRow = Math.floor((e.y + e.h / 2) / CELL)
    for (const c of plate) {
      expect(c.col * CELL).toBeLessThanOrEqual(bx + 3)
      expect(c.col * CELL + 2 * CELL).toBeGreaterThanOrEqual(bx)
      expect(c.row).toBeGreaterThan(eRow)
      expect(c.row).toBeLessThan(BASE_POS.row)
    }
  })

  it('被别的砖挡住 ⇒ wall（不算打基地）', () => {
    const world = makeWorld()
    // 基地上方 3 格处横一道砖墙（不在环上）
    for (let c = BASE_POS.col - 3; c <= BASE_POS.col + 4; c++)
      world.tileMap.grid[BASE_POS.row - 6]![c] = 'brick'
    const e = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 10, 'basic', 'down')
    expect(laneAhead(world, e)).toBe('wall')
  })

  it('斜对着（无直立弹道）⇒ none', () => {
    const world = makeWorld()
    const e = placeEnemy(world, 2, 2, 'basic', 'up')
    expect(laneAhead(world, e)).toBe('none')
  })
})

describe('sealsLane：车身压在弹道上', () => {
  it('站在弹道正下方 ⇒ true；站偏一列 ⇒ false', () => {
    const world = makeWorld()
    for (let c = BASE_POS.col - 1; c <= BASE_POS.col + 2; c++)
      world.tileMap.grid[BASE_POS.row - 1]![c] = 'brick'
    world.tileMap.grid[BASE_POS.row - 1]![BASE_POS.col + 1] = 'empty'
    world.tileMap.grid[BASE_POS.row - 1]![BASE_POS.col + 2] = 'empty'
    const e = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 8, 'basic', 'down')
    const p = world.player!
    // 弹丸 x = e.x+16-2 = e.x+14；坦克宽 32。
    p.x = e.x + 14 - 16 // 中心对齐弹道
    p.y = (BASE_POS.row - 4) * CELL
    expect(sealsLane(world, p, e)).toBe(true)
    // 往左挪 2 格（32px）⇒ 车身完全离开弹道
    p.x -= 32
    expect(sealsLane(world, p, e)).toBe(false)
  })

  it('底行横车：玩家必须在敌车与基地之间；越过基地（基地另一侧）不算封路', () => {
    const world = makeWorld()
    const e = placeEnemy(world, 2, BASE_POS.row, 'basic', 'right')
    const p = world.player!
    p.y = e.y
    p.x = (BASE_POS.col - 4) * CELL // 敌车与基地之间（基地左侧）
    expect(sealsLane(world, p, e)).toBe(true)
    p.x = (BASE_POS.col + 6) * CELL // 已越过基地（基地右侧）
    expect(sealsLane(world, p, e)).toBe(false)
  })
})

describe('acuteSealTarget / ringBricksLeft', () => {
  it('只挑裸奔且离基地最近的敌车；环墙计数正确', () => {
    const world = makeWorld()
    for (let c = BASE_POS.col - 1; c <= BASE_POS.col + 2; c++)
      world.tileMap.grid[BASE_POS.row - 1]![c] = 'brick'
    expect(ringBricksLeft(world)).toBe(4)
    world.tileMap.grid[BASE_POS.row - 1]![BASE_POS.col + 1] = 'empty'
    expect(ringBricksLeft(world)).toBe(3)
    world.tileMap.grid[BASE_POS.row - 1]![BASE_POS.col + 2] = 'empty'
    expect(ringBricksLeft(world)).toBe(2)

    const near = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 6, 'basic', 'down')
    const far = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 12, 'basic', 'down')
    expect(far.id).not.toBe(near.id)
    const t = acuteSealTarget(world, 20)
    expect(t?.id).toBe(near.id)
    // 距离门：只留 5 格内
    expect(acuteSealTarget(world, 3)).toBeNull()
  })
})

describe('flatFace（基地吃紧时不算「背后命中面」）', () => {
  it('flatFace 选出的站位到玩家的距离 ≥ 不变差（只按距离挑，不绕背后）', () => {
    const world = makeWorld()
    // 环墙完好（flatFace 由调用方按环墙格数决定，这里直接验证评分口径）
    const e = placeEnemy(world, BASE_POS.col + 1, BASE_POS.row - 9, 'basic', 'down')
    const p = world.player!
    p.x = BASE_POS.col * CELL
    p.y = (BASE_POS.row - 7) * CELL
    const pc = { col: Math.floor(p.x / CELL), row: Math.floor(p.y / CELL) }
    const normal = pickStance(world, p, e, false, true, null, false)
    const flat = pickStance(world, p, e, false, true, null, true)
    expect(normal.cell).not.toBeNull()
    expect(flat.cell).not.toBeNull()
    const d = (c: { col: number; row: number }) =>
      Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    expect(d(flat.cell!)).toBeLessThanOrEqual(d(normal.cell!))
  })
})

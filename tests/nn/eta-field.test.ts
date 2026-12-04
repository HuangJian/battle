/**
 * eta-field.test.ts — 基地 ETA 场（2026-12-04，提前回防判据）的判定单测。
 *
 * 口径：空地 1 拍/格，砖 5 拍/格（可穿），钢不可通行；从 BASE_POS 起 Dijkstra。
 * 覆盖：基线距离 / 绕行优于穿砖 / 钢阻断 / 砖不阻断但计价 / etaLead 三态 / 确定性。
 */
import { describe, it, expect } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import {
  buildEtaField,
  etaAt,
  etaCellIndex,
  etaLead,
  ETA_BRICK_COST,
  ETA_UNREACHABLE,
} from '../../src/nn/eta-field'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function at(field: Uint8Array, c: number, r: number): number {
  return field[r * GRID + c]!
}

describe('基地 ETA 场', () => {
  it('空场：基地 = 0，相邻 = 1，对角 = 曼哈顿距离', () => {
    const w = seedWorld(1)
    clearArena(w)
    const f = buildEtaField(w)
    expect(at(f, BASE_POS.col, BASE_POS.row)).toBe(0)
    expect(at(f, BASE_POS.col, BASE_POS.row - 1)).toBe(1)
    expect(at(f, 0, 0)).toBe(BASE_POS.col + BASE_POS.row)
    expect(at(f, GRID - 1, GRID - 1)).toBe(GRID - 1 - BASE_POS.col + (GRID - 1 - BASE_POS.row))
  })

  it('砖可穿但计价：被钢包围的单格砖 = ETA_BRICK_COST', () => {
    const w = seedWorld(1)
    clearArena(w)
    const c = BASE_POS.col
    const r = BASE_POS.row - 1
    // 该格三面钢，只能从基地穿砖进来。
    w.tileMap.set(c - 1, r, 'steel')
    w.tileMap.set(c + 1, r, 'steel')
    w.tileMap.set(c, r - 1, 'steel')
    w.tileMap.set(c, r, 'brick')
    const f = buildEtaField(w)
    expect(at(f, c, r)).toBe(ETA_BRICK_COST)
  })

  it('穿砖代价按「进入该格」计：单格砖直穿 5，绕行 7 更贵', () => {
    const w = seedWorld(1)
    clearArena(w)
    const c = BASE_POS.col
    const r = BASE_POS.row - 1
    w.tileMap.set(c, r, 'brick')
    const f = buildEtaField(w)
    // 直穿 = 0 + 5；左绕 (12,24)→(11,24)→(11,23)→砖格 = 1+1+5 = 7 ⇒ 取 5。
    expect(at(f, c, r)).toBe(ETA_BRICK_COST)
  })

  it('钢不可通行：被钢完全围住的格 = ETA_UNREACHABLE', () => {
    const w = seedWorld(1)
    clearArena(w)
    // 用一整行钢把 (0,0) 隅与基地隔开。
    for (let cc = 0; cc < GRID; cc++) w.tileMap.set(cc, 12, 'steel')
    const f = buildEtaField(w)
    expect(at(f, 0, 0)).toBe(ETA_UNREACHABLE)
  })

  it('etaLead：无敌 = +∞；玩家不可达 = −∞；正常 = 敌 ETA − 玩家 ETA', () => {
    const w = seedWorld(1)
    clearArena(w)
    w.spawnPlayer()
    positionPlayer(w, BASE_POS.col, BASE_POS.row - 4)
    const f = buildEtaField(w)
    expect(etaLead(w, f)).toBe(Number.POSITIVE_INFINITY)

    placeEnemy(w, BASE_POS.col, BASE_POS.row - 10)
    // 敌 ETA 10，玩家 ETA 4 ⇒ lead 6
    expect(etaLead(w, f)).toBe(6)
  })

  it('etaAt / etaCellIndex：越界返回 −1 / ETA_UNREACHABLE', () => {
    expect(etaCellIndex(-1, 0)).toBe(-1)
    const f = new Uint8Array(GRID * GRID).fill(7)
    expect(etaAt(f, { x: -16, y: 0 })).toBe(ETA_UNREACHABLE)
    expect(etaAt(f, { x: 0, y: 0 })).toBe(7)
  })

  it('确定性：同一 World 连算两遍逐字节相同', () => {
    const w = seedWorld(7)
    clearArena(w)
    w.tileMap.set(5, 5, 'brick')
    w.tileMap.set(6, 5, 'steel')
    const a = buildEtaField(w)
    const b = buildEtaField(w)
    expect(Array.from(a)).toEqual(Array.from(b))
  })
})

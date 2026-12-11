/**
 * goal-blocker-geometry.test.ts — `tankBlockingStep` 的足迹口径（2026-12-11）。
 *
 * 回归 g110-3257（冰期）：坦克停在半格（y=79.3），斜后方一辆敌车（y=45.6）被旧版
 * “`tankCell×CELL` 的 32×32 盒”判成挡在“向右一步”上 ⇒ `sidestepAround` 每拍侧移、
 * 路径又把它拉回 ⇒ 1200 拍净位移 0、0 杀。修法：与 `stepStatus` 共用 `snapPerp`（像素矩形）。
 */
import { describe, expect, it } from 'bun:test'
import type { World } from '../../src/game/World'
import { tankBlockingStep, tankBlocksStep } from '../../src/nn/goal/grid'
import { clearArena, makeEmptyStage, placeEnemy, seedWorld } from '../helpers'

function makeWorld(): World {
  const w = seedWorld(3)
  w.state = 'playing'
  w.loadStageData(makeEmptyStage(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.spawnTimer = 0
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 96
  p.y = 79.3
  return w
}

describe('tankBlockingStep：像素矩形（含垂直轴 snap）', () => {
  it('半格位置的斜后方敌车不挡路（g110-3257 回归）', () => {
    const w = makeWorld()
    const p = w.player!
    const e = placeEnemy(w, 8, 2, 'basic', 'down')
    e.x = 128
    e.y = 45.6
    expect(tankBlockingStep(w, p, 'right')).toBeNull()
    expect(tankBlocksStep(w, p, 'right')).toBe(false)
  })

  it('真正占住下一格足迹的敌车会被认出来', () => {
    const w = makeWorld()
    const p = w.player!
    const e = placeEnemy(w, 8, 5, 'basic', 'down')
    e.x = 128
    e.y = 80
    expect(tankBlockingStep(w, p, 'right')).toBe(e)
    expect(tankBlocksStep(w, p, 'right')).toBe(true)
  })

  it('生成中的敌车也算阻挡（车身挡路），但 `tankBlocksStep` 明确排除', () => {
    const w = makeWorld()
    const p = w.player!
    p.y = 80
    const e = placeEnemy(w, 8, 5, 'basic', 'down')
    e.x = 128
    e.y = 80
    e.spawnTimer = 30
    expect(tankBlockingStep(w, p, 'right')).toBe(e)
    expect(tankBlocksStep(w, p, 'right')).toBe(false)
  })
})

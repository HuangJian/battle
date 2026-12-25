/**
 * Rule AI 2026-12-25 hard-s28-base-l4-t38-seed43895779.replay 两问题回归
 * （Thicket / stageLocal=27 / seed=43895779 / 满池 id=2092；回放 verify-replay OK、hash=ok）。
 *
 * ① 问题1（tick 1787）：southStrikeThreat 从东侧南下时，player 却在底行西部向西捡 repair，
 *    最终敌车摸到底行拆家。口径：southStrikeThreat 的 HUNT 优先级高于中低价值拾取
 *    （repair / star 等不得压在 HUNT 之前；高价值 freeze/bomb/fence/emp 保持原口径）。
 * ② 问题2（tick 1832）：player 在底行西部左右摇摆，既不处理西边相邻列 southStrikeThreat，
 *    也不去基地东边 defend 直击敌车。口径：defend 优先级高于 southStrikeThreat；
 *    `southmost` 等排序后特例不得把非 defend 南下车顶到真 defend 目标之前。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData, PowerUp } from '../../src/types'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: 's28 fixes arena', tiles, enemies: ['basic'] }
}

function addRingBricks(w: ReturnType<typeof seedWorld>): void {
  for (const c of [11, 12, 13, 14]) w.tileMap.grid[23]![c] = 'brick'
  w.tileMap.grid[24]![11] = 'brick'
  w.tileMap.grid[24]![14] = 'brick'
  w.tileMap.grid[25]![11] = 'brick'
  w.tileMap.grid[25]![14] = 'brick'
  w.tileMap.rebuildBaseCache()
}

function makeWorld(id: number): ReturnType<typeof seedWorld> {
  const w = seedWorld(43895779)
  w.state = 'playing'
  w.loadStageData(arena(id), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 2
  w.enemiesTotal = 20
  w.enemiesRemaining = 18
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.hp = 63
  p.maxHp = 263
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.nextFireInterval = 800
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  positionPlayer(w, 6, 25, 'left')
  return w
}

const PICKUP_OPTS = {
  pickupRadius: 8,
  pickupFirstRadius: 6,
  pickupWide: 16,
  pickupDetour: 6,
  pickupValueBonus: 0,
}

describe('s28 问题1：southStrikeThreat 的 HUNT 优先于中低价值拾取', () => {
  for (const type of ['repair', 'star'] as const satisfies readonly PowerUp['type'][]) {
    it(`${type} 在拾取半径内也不得压在 southStrikeThreat HUNT 之前`, () => {
      const w = makeWorld(92801)
      w.powerUps.push(makePowerUp(3, 23, type))
      const st = placeEnemy(w, 1, 24, 'basic', 'right')
      expect(southStrikeThreat(w, st)).toBe(true)
      const goals = inferGoals(w, PICKUP_OPTS)
      const huntIdx = goals.findIndex((g) => g.type === GOAL_HUNT && g.trackId === st.id)
      const pickupIdx = goals.findIndex((g) => g.type === GOAL_PICKUP)
      expect(huntIdx).toBeGreaterThanOrEqual(0)
      if (pickupIdx >= 0) {
        expect(huntIdx).toBeLessThan(pickupIdx)
        expect(goals[pickupIdx]!.priority).toBe(-1)
      }
    })
  }

  it('高价值 fence 不被新规则降级：仍保留 priority=1 先拿', () => {
    const w = makeWorld(92802)
    w.powerUps.push(makePowerUp(3, 23, 'fence'))
    const st = placeEnemy(w, 1, 24, 'basic', 'right')
    expect(southStrikeThreat(w, st)).toBe(true)
    const goals = inferGoals(w, PICKUP_OPTS)
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
  })
})

describe('s28 问题2：defend 优先级高于 southStrikeThreat', () => {
  it('southmost 特例把非 defend 南下车插到第一时，真 defend 候选仍回到队首', () => {
    const w = makeWorld(92803)
    addRingBricks(w)
    const p = w.player!
    // 两辆非 defend southStrikeThreat 触发 southmost 接管（最南端 row22），另有一辆
    // 环墙前纵向压制基地的真 DEFEND 车（如 hard-s28 t1832 的东侧直击基地敌车）。
    const north = placeEnemy(w, 6, 12, 'basic', 'down')
    const south = placeEnemy(w, 7, 22, 'basic', 'down')
    const def = placeEnemy(w, 12, 18, 'basic', 'down')
    expect(southStrikeThreat(w, north)).toBe(true)
    expect(southStrikeThreat(w, south)).toBe(true)
    expect(southStrikeThreat(w, def)).toBe(true)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set([def.id]), defending: true, nearBase: false }, out)
    const defCand = out.find((c) => c.tank.id === def.id)
    expect(defCand?.tier).toBe('defend')
    expect(defCand?.defend).toBe(true)
    expect(defCand?.threatensBase).toBe(true)
    expect(out[0]!.tank.id).toBe(def.id)
    expect(out.find((c) => c.tank.id === north.id)?.tier).toBe('south_lane')
    expect(out.find((c) => c.tank.id === south.id)?.tier).toBe('south_lane')
  })
})

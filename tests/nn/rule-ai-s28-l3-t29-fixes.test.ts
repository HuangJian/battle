/**
 * hard-s28-base-l3-t29-seed43895759.replay 回归（stage 27 Thicket / hard / seed 43895759，
 * 满池 id=1392；verify-replay OK / hash=ok；改前 gameover@1744 kills=5 base=0）。
 *
 * 问题（tick 1609）：基地两侧各有一辆底行敌车直击基地——西侧旧目标 #74（laneAhead='base'，
 * 距基地更近）、东侧刚转头回来的 #18（同侧、玩家步行更近）。旧排序只按 threatScore（离基地距离
 * + 裸奔加权）选主目标，玩家站在基地东侧却一路向西去追 #74，绕过基地途中 #18 从东侧直击拆家。
 * 口径（用户方案）：多辆敌车同时直击基地时，player 应就近处理（按实际步行距离，基地位于
 * 玩家与远侧目标之间时绕行代价必须计入，而不是只看曼哈顿/离基地距离）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_HUNT } from '../../src/ai/rule/types'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { laneAhead } from '../../src/ai/rule/core/seal'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: 's28 l3 t29 arena', tiles, enemies: ['basic'] }
}

function makeWorld(id: number): ReturnType<typeof seedWorld> {
  const w = seedWorld(43895759)
  w.state = 'playing'
  w.loadStageData(arena(id), 0)
  clearArena(w)
  // Thicket 基地顶环墙（row23 col12..14），使绕基地去另一侧的步行代价高于同侧直线接近。
  for (const c of [12, 13, 14]) w.tileMap.grid[23]![c] = 'brick'
  w.tileMap.rebuildBaseCache()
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
  p.nextFireInterval = 800
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  // 玩家在基地东侧底行上方（同 tick 1609 几何：cell (15,23) 朝左）。
  positionPlayer(w, 15, 23, 'left')
  return w
}

describe('s28-l3-t29：多辆敌车同时直击基地时就近处理', () => {
  it('两侧底行直击车同在：主目标选玩家步行更近的同侧敌车，而非离基地更近的远侧敌车', () => {
    const w = makeWorld(92901)
    // 西侧旧目标（离基地更近，但隔着基地，玩家须绕行）
    const west = placeEnemy(w, 7, 24, 'basic', 'right')
    // 东侧新转头回来的目标（同侧，步行直达）
    const east = placeEnemy(w, 23, 24, 'basic', 'left')
    west.hp = 40
    east.hp = 40
    // 夹具自证：两车当前炮口都直击基地（laneAhead==='base'）。
    expect(laneAhead(w, west)).toBe('base')
    expect(laneAhead(w, east)).toBe('base')

    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([west.id, east.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(east.id)
  })

  it('planner 主 HUNT 目标同步选同侧近车（不是只改 rankTargets 排序）', () => {
    const w = makeWorld(92902)
    const west = placeEnemy(w, 7, 24, 'basic', 'right')
    const east = placeEnemy(w, 23, 24, 'basic', 'left')
    west.hp = 40
    east.hp = 40
    const goals = inferGoals(w, {})
    const hunts = goals.filter((g) => g.type === GOAL_HUNT)
    expect(hunts.length).toBeGreaterThan(0)
    expect(hunts[0]!.trackId).toBe(east.id)
  })

  it('正例对照：仅一辆直击基地（另一辆不直击）⇒ 不触发就近接管，直击车保持第一', () => {
    const w = makeWorld(92903)
    // 西侧直击车；东侧同侧车朝右（背向基地，laneAhead!=='base'），只是普通威胁。
    const west = placeEnemy(w, 7, 24, 'basic', 'right')
    const eastAway = placeEnemy(w, 23, 24, 'basic', 'right')
    west.hp = 40
    eastAway.hp = 40
    expect(laneAhead(w, west)).toBe('base')
    expect(laneAhead(w, eastAway)).not.toBe('base')

    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([west.id, eastAway.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(west.id)
  })
})

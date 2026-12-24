/**
 * S34 Battlement 拆家防守取证（2026-12-24）落地的两处防守修复回归测试：
 *
 * 修复 1（`drive.ts` 末尾「顺手凿砖」在 `midLaneNoSteel` 图关闭）：
 *   `driveImpl` 在 `step === 'brick'` 时已经先交给 `carvePlan` 清真正挡路的前缘砖；
 *   走到函数末尾的 1301–1319「顺手凿砖」大多落在 `step === 'free'`（本步足迹已经能走）的像素偏移拍，
 *   或转向未提交到路径方向 `dir` 时沿旧朝向 `committed` 打非路径砖。它每发都耗掉玩家约 50 拍射击冷却。
 *   S34 22 局拆家败局的 W1（凶手进威胁位→首次中基地）逐弹归因：52 发里 31 发来自非 `tryDirectFire`
 *   分支、0 发碰敌车（`drive:1316` 顺手凿砖 11 发 11 撞墙），`tryDirectFire` 本身 21 发中 18 敌（86%）。
 *   在 `midLaneNoSteel` 图（S8/S14/S21/S34）关掉这段尾部顺手凿砖（把凿砖留给真正挡路的 `carvePlan`），
 *   让射击冷却留给 `tryDirectFire`/生存对消：S34 满池口径 38→45 胜、拆家 22→15，且非 `midLaneNoSteel`
 *   图（其余 31 关，`midLaneNoSteel` 只检钢不会由砖变钢故恒 false）行为逐字节不变。
 *
 * 修复 2（`super-items.ts` F5 守卫回防距离 `walkDistField` stride 修复）：
 *   `walkDistField` 返回 25×25（长度 625、行步长 25）顶点格场，原代码用 `dc.row * GRID(26) + dc.col`
 *   索引 → 错读偏移格/越界格，玩家 7 格可达守位却被判不可达而误按 F5。修复后 `guardStock` 分支按 25 步长。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { stepStatus } from '../../src/ai/rule/core/grid'
import { walkDistField } from '../../src/ai/rule/core/distance-field'
import { tankCell } from '../../src/ai/rule/core/grid'
import { defendCell } from '../../src/ai/rule/goal-defend'
import { midLaneNoSteel } from '../../src/ai/rule/goals/mid-lane'
import { updateSuperItems } from '../../src/ai/rule/exec/super-items'
import { GOAL_NAVIGATE } from '../../src/ai/rule/contracts/types'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: `s34-precarve-${id}`, tiles, enemies: ['basic'] }
}

function makePrecarveWorld(id: number, withBaseColSteel: boolean): World {
  const w = seedWorld(61)
  w.state = 'playing'
  w.loadStageData(arena(id), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.player!.spawnTimer = 0
  w.player!.shieldTimer = 0
  w.player!.x = 8 * CELL
  w.player!.y = 20 * CELL + 4 // y=324：本拍 drive 内 frontIsBrick('right') 见 (10,22)，引擎随后 snap y→320
  w.player!.dir = 'right'
  w.tileMap.set(10, 22, 'brick')
  if (withBaseColSteel) w.tileMap.set(BASE_POS.col, 5, 'steel')
  w.tileMap.rebuildBaseCache()
  return w
}

describe('S34 拆家防守：中路无钢图关闭尾部顺手凿砖 / F5 守卫距离场 stride', () => {
  it('C1：midLaneNoSteel 图上尾部顺手凿砖不耗射击冷却（可自由迈步时不向 (10,22) 砖开枪）', () => {
    const w = makePrecarveWorld(9950, false)
    expect(midLaneNoSteel(w)).toBe(true)
    const ctl = new GoalController(w, {
      replanEvery: 30,
      turnFire: false,
      fireStep: false,
      dodge: false,
    })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 14 + 25 * 20 }])

    sim.tick()
    const mv = ctl.getMoveDirection()
    // 场景前提钉死：本拍是向右自由迈步（stepStatus free），且仍在移动未被锁死。
    expect(mv).toBe('right')
    expect(stepStatus(w, w.player!, mv!)).toBe('free')
    // 不开凿砖假枪（carves 不增、不置 firing），保留走位。
    expect(ctl.stats.carves).toBe(0)
    expect(ctl.isFiring()).toBe(false)
  })

  it('C2（正例对照）：非 midLaneNoSteel 图保持原有尾部顺手凿砖行为逐字节不变', () => {
    const w = makePrecarveWorld(9951, true)
    expect(midLaneNoSteel(w)).toBe(false)
    const ctl = new GoalController(w, {
      replanEvery: 30,
      turnFire: false,
      fireStep: false,
      dodge: false,
    })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 14 + 25 * 20 }])

    sim.tick()
    expect(ctl.getMoveDirection()).toBe('right')
    expect(ctl.stats.carves).toBe(1)
    expect(ctl.isFiring()).toBe(true)
  })

  it('W3：updateSuperItems（F5 守卫）按 stride 25 判回防距离——玩家 7 格可达守位不得误按 F5', () => {
    const w = seedWorld(53)
    w.state = 'playing'
    w.loadStageData(arena(9933), 0)
    clearArena(w)
    w.tileMap.rebuildBaseCache()
    w.spawnQueue = []
    w.tanks = []
    w.player!.spawnTimer = 0
    w.player!.shieldTimer = 0
    w.baseMaxHp = 120
    w.baseHp = 120
    positionPlayer(w, 10, 20, 'up')
    placeEnemy(w, 14, 23, 'basic', 'left')
    w.guardStock = 1
    w.frenzyStock = 0
    w.allies = []

    const ctl = new GoalController(w, { superItems: true })
    const e = w.tanks[0]!
    const dc = defendCell(w, e)!
    expect(dc).toEqual({ col: 15, row: 22 })
    const walk = walkDistField(w.tileMap, tankCell(w.player!), 24)
    expect(walk[dc.row * 25 + dc.col]).toBe(7)
    expect(walk[22 * 26 + 15]).toBe(-1)

    updateSuperItems(ctl, w.player!)
    expect(ctl.pressGuard).toBe(false)
  })
})

/**
 * hard-s24-base-l1-t56 已交付机制的回归测试（S1 + K1v4 + F1）：
 *  - ① 双侧 southStrikeThreat 南下守卫侧选择（残血一击毙命优先，其次环墙破损侧）在既有底行优先站位入口选格；
 *  - ③ 已到位站定后方向保持闸不得把玩家拖入多车交叉火线（保持覆盖时的物理可达落点 + 后续转向级联火线复核）；
 *  - ④ 非盾 HUNT 半格错位对枪：横向对齐步能执行才先对齐，横向被地形挡住时不得取消手里已就绪的一发。
 * 问题 2（近身道具提权）与问题 4 的「原地守株」定位经五组满池消融全部净负、按数据否决，故不随本文件交付。
 * 全部只 import 基线已有导出符号、固定 seed、无 Math.random()、不读录像文件。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GOAL_HUNT } from '../../src/ai/rule'
import { GoalController } from '../../src/ai/rule/exec/controller'
import { PANEL_EXECUTOR_OPTIONS } from '../../src/ai/rule/panel'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { southLanePriorityThreat } from '../../src/ai/rule/goals/defend-threat'
import { laneCoverCountOnBox } from '../../src/ai/rule/predict/threat'
import { tankCell } from '../../src/ai/rule/core/grid'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9924, name: 's24-t56 arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const w = seedWorld(1458)
  w.state = 'playing'
  w.loadStageData(arena(), 0)
  clearArena(w)
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.baseHp = 120
  w.baseMaxHp = 120
  w.lives = 2
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -100000
  p.lastTurnMs = -100000
  return w
}

function runCommitCase(opts: { atGoal: boolean; shield: boolean }): GoalController {
  const w = makeWorld()
  const p = w.player!
  p.x = 30
  p.y = 352
  p.dir = 'down'
  p.shieldTimer = opts.shield ? 5000 : 0
  const e1 = placeEnemy(w, 0, 20, 'basic', 'down') // 弹带 x≈13..19
  const e2 = placeEnemy(w, 2, 20, 'basic', 'down') // 弹带 x≈45..51
  for (const e of [e1, e2]) {
    e.nextFireInterval = 100000
    e.fireCooldown = 100000
  }
  const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS, baseFallbackPriority: 2 })
  ctl.setGoals([{ type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: e2.id, cell: 2 + 25 * 20 }])
  ctl.goalIdx = 0
  ctl.goalCell = opts.atGoal ? { col: 2, row: 22 } : { col: 20, row: 5 }
  ctl.stanceSelector.state.lastStrategy = 'sticky'
  ctl.survivalState.heldDir = 'left'
  ctl.survivalState.heldTicks = 4
  ctl.draftGateActive = true
  ctl.draftGateDir = 'up'
  ctl.draftOverridden = false
  ctl.draftApplyHoldGate = true
  ctl.commitSurvival({
    moveDir: 'up',
    source: 'base',
    moveSrc: 'drive',
    heldDir: 'left',
    heldTicks: 4,
    replan: false,
    cancelFire: false,
    gate: 'base',
    holdTicks: 0,
    applyHoldGate: false,
    clearHeld: false,
    force: false,
  } as never)
  return ctl
}

describe('① 双侧南下 ST 守卫侧选择（问题1）', () => {
  it('① 双侧 ST 南下、玩家在其南且能先到底行，存在一击毙命 ST 时底行优先站位选该侧拦截格', () => {
    const w = makeWorld()
    w.baseHp = 70
    w.baseMaxHp = 120
    const p = w.player!
    p.x = 10 * CELL
    p.y = 21 * CELL
    p.dir = 'down'
    const west = placeEnemy(w, 6, 14, 'basic', 'down')
    west.hp = 200
    const east = placeEnemy(w, 21, 14, 'basic', 'down')
    east.hp = 40 // ≤ player.damage（105）一击毙命，位于东侧 ⇒ 战术目标优先选东，而非就近选西侧 tracked
    expect(southLanePriorityThreat(w, west)).toBe(true)
    expect(southStrikeThreat(w, west)).toBe(true)
    expect(southStrikeThreat(w, east)).toBe(true)

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS, baseFallbackPriority: 2 })
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        trackId: west.id,
        cell: tankCell(west).col + 25 * tankCell(west).row,
      },
    ])
    ctl.getMoveDirection()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('bottom-row-priority')
    expect(ctl.goalCell).not.toBeNull()
    expect(ctl.goalCell!.col).toBeGreaterThan(BASE_POS.col)
  })

  it('① 正例对照：仅西侧单侧 ST（无双侧 ST 形态）时保持原 tracked 侧选格不变', () => {
    const w = makeWorld()
    w.baseHp = 70
    w.baseMaxHp = 120
    const p = w.player!
    p.x = 10 * CELL
    p.y = 21 * CELL
    p.dir = 'down'
    const west = placeEnemy(w, 6, 14, 'basic', 'down')
    west.hp = 200
    expect(southLanePriorityThreat(w, west)).toBe(true)

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS, baseFallbackPriority: 2 })
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        trackId: west.id,
        cell: tankCell(west).col + 25 * tankCell(west).row,
      },
    ])
    ctl.getMoveDirection()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('bottom-row-priority')
    expect(ctl.goalCell).not.toBeNull()
    expect(ctl.goalCell!.col).toBeLessThan(BASE_POS.col)
  })
})

describe('③ 已到位非盾保持闸不推入交叉火线（问题3）', () => {
  it('③ 已到位站定时，旧 heldDir 把新草稿覆盖到 ≥2 火线落点 ⇒ 改用火线更少且可通行的安全草稿', () => {
    const ctl = runCommitCase({ atGoal: true, shield: false })
    // 物理级联预条件：被保持拖到落点后再转 up（引擎 snap 到 x=16）落 2 条火线；
    // 而本拍直接执行草稿转 up（snap 到 x=32）只落 1 条火线（`free` 可走）。
    expect(laneCoverCountOnBox(ctl.world, 16, 351, 32, 32)).toBeGreaterThanOrEqual(2)
    expect(laneCoverCountOnBox(ctl.world, 32, 351, 32, 32)).toBe(1)
    expect(ctl.moveDir).toBe('up')
  })

  it('③ 正例对照A：尚未到位（在途赶路）时保持闸原职责不动，不干预拐角/在途方向保持', () => {
    const ctl = runCommitCase({ atGoal: false, shield: false })
    expect(ctl.moveDir).toBe('left')
  })

  it('③ 正例对照B：护盾期不干预方向保持闸', () => {
    const ctl = runCommitCase({ atGoal: true, shield: true })
    expect(ctl.moveDir).toBe('left')
  })
})

describe('④ 非盾半格错位对枪不盲目扔枪（问题4 半格对峙部分）', () => {
  it('④ 横向对齐步被钢墙挡住时，不取消手里已就绪且可命中的这一发', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 32
    p.y = 352
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.shieldTimer = 0
    const e = placeEnemy(w, 2, 14, 'basic', 'down')
    e.x = 44 // 与玩家 x=32 错开 12px；下行弹带 x=57..63 压到玩家车体右部且完全在 col3 内
    e.hp = 150
    // 只在 col4 放钢挡住玩家向右对齐步（col4 在敌车弹带 57..63 之外，不会挡敌车弹道），玩家原向射击解仍在。
    for (const rr of [22, 23]) w.tileMap.grid[rr]![4] = 'steel'
    w.tileMap.rebuildBaseCache()
    e.nextFireInterval = 1000
    e.fireCooldown = 1000
    e.lastFire = w.frame * (1000 / 60)
    if (e.aiState) (e.aiState as unknown as { fireTimer: number }).fireTimer = 0
    expect(southStrikeThreat(w, e)).toBe(true)

    const ctl = new GoalController(w, {
      ...PANEL_EXECUTOR_OPTIONS,
      baseFallbackPriority: 2,
      crossWait: false,
    })
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        trackId: e.id,
        cell: tankCell(e).col + 25 * tankCell(e).row,
      },
    ])
    ctl.goalIdx = 0
    ctl.trackedId = e.id
    tryDirectFire(ctl, p, GOAL_HUNT)
    expect(ctl.firing).toBe(true)
  })
})

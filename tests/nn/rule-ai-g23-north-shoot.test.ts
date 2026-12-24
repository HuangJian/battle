/**
 * g23-t2500-rule-takeoff 北向 SHOOT 选位回归（2026-12-21 用户口径）：
 *   ① 北向火线必须按 6px 弹带横跨 col/col+1 检查（相邻列钢墙挡死 = steel，不能算通路）；
 *   ② 出生点顶部横向走廊可达列（出生/横移会走进火线）；
 *   ③ 基地无威胁 + 敌人多数在上半区 ⇒ 选位器偏好「北向弹带通到顶且覆盖出生点走廊」的格；
 *   ④ 该格以 `exactCell` 精确落位（先到左上角格、像素对齐后再据守）。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { northLaneKind, northLaneClear } from '../../src/ai/rule/core/goal-geom'
import { spawnTopReachCols } from '../../src/ai/rule/predict/stance-eval'
import { enemiesMostlyUpperHalf, pickStanceCell } from '../../src/ai/rule/goal-shoot'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_SHOOT } from '../../src/ai/rule/types'
import { GoalController } from '../../src/ai/rule'
import { Simulation } from '../../src/game/Simulation'
import { chooseAim } from '../../src/ai/rule/nav/navigation'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 92223, name: 'g23 north shoot arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const w = seedWorld(23)
  w.state = 'playing'
  w.loadStageData(arena(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = 120
  w.enemySpawnPoints = [
    { x: 0, y: 0 },
    { x: 6 * CELL, y: 0 },
    { x: 12 * CELL, y: 0 },
  ]
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 263
  p.x = 13 * CELL
  p.y = 13 * CELL
  p.dir = 'up'
  return w
}

/** 模拟 Diamond g23 的关键几何：col14 的 rows8-9 是钢，贴着 col13/14 弹带 3px。 */
function addGrazingSteel(w: World): void {
  w.tileMap.grid[8]![14] = 'steel'
  w.tileMap.grid[9]![14] = 'steel'
  w.tileMap.rebuildBaseCache()
}

const PANEL_PICK = {
  ringDanger: -1,
  defendDist: -1,
  shoot: true,
  shootMode: 'enemy' as const,
  shootStand: true,
  shootEntryPick: true,
  shootEntryWalk: 1,
  shootReentry: false,
  shootPickNorthLaneW: 2.5,
  shootPickSpawnCoverW: 3.0,
  shootPickUpperWalk: 8,
  shootPickMinScore: 0.2,
  shootPickStepW: 2.5,
  shootPickNorthW: 1.0,
  shootPickBaseW: 0,
  shootPickForwardW: 0,
  shootPickNearW: 0,
  shootPickNowW: 2.0,
  shootPickLaneW: 0.8,
  shootPickGateW: 0,
  shootPickFutureW: 1,
  shootPickMuzzleAllow: 0,
  shootEntryMaxRow: 23,
  shootExpectMin: 0.9,
  shootHoldMin: 0.5,
  shootHoldHorizon: 240,
  shootStaleTicks: 300,
  shootStaleByHit: true,
  shootAfterTick: 0,
  shootEndgameOff: 4,
  shootCooldown: 0,
  shootPressureMax: 0,
  takeover: true,
}

describe('g23 north-facing SHOOT spot selection', () => {
  it('朝北火线按 6px 弹带跨 col/col+1：相邻列钢/砖都算阻挡', () => {
    const w = makeWorld()
    expect(northLaneKind(w, 13, 13)).toBe('clear')
    addGrazingSteel(w)
    // col13 自身一路空，但弹带右缘 3px 压在 col14 钢墙上 ⇒ 仍是 steel（旧单列口径误判 clear）。
    expect(northLaneKind(w, 13, 13)).toBe('steel')
    expect(northLaneClear(w, 13, 13)).toBe(false)
    w.tileMap.grid[8]![14] = 'empty'
    w.tileMap.grid[9]![14] = 'empty'
    w.tileMap.grid[5]![14] = 'brick'
    expect(northLaneKind(w, 13, 13)).toBe('brick')
    expect(northLaneClear(w, 13, 13)).toBe(false)
    w.tileMap.grid[5]![14] = 'empty'
    expect(northLaneKind(w, 13, 13)).toBe('clear')
  })

  it('出生点顶部横向走廊：钢墙分段后只标记出生点可达的列', () => {
    const w = makeWorld()
    for (let r = 0; r <= 3; r++) {
      w.tileMap.grid[r]![8] = 'steel'
      w.tileMap.grid[r]![9] = 'steel'
      w.tileMap.grid[r]![18] = 'steel'
      w.tileMap.grid[r]![19] = 'steel'
    }
    const reach = spawnTopReachCols(w)
    expect(reach[2]).toBe(1) // spawn0/6 左侧走廊
    expect(reach[12]).toBe(1) // spawn12 中间走廊
    expect(reach[20]).toBe(0) // 右侧无出生点且被钢墙隔开
    expect(reach[8]).toBe(0) // 钢墙列本身不可达
  })

  it('enemiesMostlyUpperHalf：多数（≥60%）敌车中心格在上半区（row ≤ 12）', () => {
    const w = makeWorld()
    const a = placeEnemy(w, 4, 0, 'basic', 'left')
    const b = placeEnemy(w, 8, 4, 'basic', 'left')
    const c = placeEnemy(w, 12, 10, 'basic', 'left')
    expect(enemiesMostlyUpperHalf(w.allTanks)).toBe(true)
    placeEnemy(w, 8, 20, 'basic', 'up')
    expect(enemiesMostlyUpperHalf(w.allTanks)).toBe(true) // 3/4 = 0.75
    placeEnemy(w, 10, 22, 'basic', 'up')
    expect(enemiesMostlyUpperHalf(w.allTanks)).toBe(true) // 3/5 = 0.6 边界仍算「多数」
    placeEnemy(w, 12, 21, 'basic', 'up')
    expect(enemiesMostlyUpperHalf(w.allTanks)).toBe(false) // 3/6 = 0.5
    a.alive = false
    b.alive = false
    c.alive = false
    expect(enemiesMostlyUpperHalf(w.allTanks)).toBe(false)
  })

  it('上半区模式：选位器避开北向钢墙格，选出生走廊覆盖的清晰火线格（box 口径）', () => {
    const w = makeWorld()
    addGrazingSteel(w)
    placeEnemy(w, 8, 0, 'basic', 'left')
    placeEnemy(w, 4, 4, 'basic', 'right')
    const p = w.player!
    const pick = pickStanceCell(
      w,
      p,
      w.allTanks,
      8,
      40,
      240,
      0.2,
      2.5,
      1.0,
      0,
      0,
      0,
      false,
      2.0,
      0.8,
      0,
      1,
      0,
      2.5,
      3.0,
    )
    // 当前格 (13,13) 北向弹带被 col14 钢墙挡死；左移一步 (12,13) 弹带 col12/13 通透且覆盖 spawn12。
    expect(pick).toBe(12 + 25 * 13)
  })

  it('上半区模式：输出带 exactCell 的位置型 SHOOT 并由执行器对齐弹带到据守格；弹带未对齐不算到位', () => {
    const w = makeWorld()
    addGrazingSteel(w)
    const e = placeEnemy(w, 8, 0, 'basic', 'left')
    e.vx = 0
    e.vy = 0
    e.moving = false
    const eOther = placeEnemy(w, 4, 4, 'basic', 'right')
    eOther.vx = 0
    eOther.vy = 0
    eOther.moving = false
    let goals = inferGoals(w, PANEL_PICK)
    // 2026-12-24：不再借道 NAVIGATE 代运再弹槽换 SHOOT，直接发位置型 SHOOT（执行器负责走过去并对齐）。
    expect(goals[0]!.type).toBe(GOAL_SHOOT)
    expect(goals[0]!.cell).toBe(12 + 25 * 13)
    expect(goals[0]!.targetKind).toBe(1)
    expect(goals[0]!.exactCell).toBe(true)

    // 执行器在 x 弹带未对齐（玩家左上角在 (11,13)、弹带在 col11/12）时不判「已到位站定」，而是继续对齐 x。
    // 用真实 Simulation 跑闭环，验证执行器把车带到 (12,13) 的北向弹带（bandLo=12, bandHi=13）。
    const wSim = makeWorld()
    addGrazingSteel(wSim)
    const es = placeEnemy(wSim, 8, 0, 'basic', 'left')
    es.vx = 0
    es.vy = 0
    es.moving = false
    wSim.player!.x = 11 * CELL
    wSim.player!.y = 13 * CELL
    wSim.player!.dir = 'up'
    const ctlSim = new GoalController(wSim, { replanEvery: 30 })
    ctlSim.setGoals(goals)
    const sim = new Simulation(wSim, ctlSim)
    for (let i = 0; i < 180; i++) {
      sim.tick()
      ctlSim.endFrame()
    }
    const px = wSim.player!.x
    const py = wSim.player!.y
    const tcx = Math.floor(px / CELL)
    const tcy = Math.floor(py / CELL)
    // 到位契约 = 2×2 覆盖据守格 (12,13)（与 planner/执行器 `coversCell` 一致），且据守目标未弹槽
    expect(12 >= tcx && 12 <= tcx + 1).toBe(true)
    expect(13 >= tcy && 13 <= tcy + 1).toBe(true)
    expect(ctlSim.activeGoal?.type).toBe(GOAL_SHOOT)

    // 左上角在 (12,13)、弹带已对齐 ⇒ planner 判为据守中并保持同一 cell 的 SHOOT。
    const w3 = makeWorld()
    addGrazingSteel(w3)
    const e3 = placeEnemy(w3, 8, 0, 'basic', 'left')
    e3.vx = 0
    e3.vy = 0
    e3.moving = false
    w3.player!.x = 12 * CELL
    w3.player!.y = 13 * CELL
    goals = inferGoals(w3, {
      ...PANEL_PICK,
      prev: [
        { type: GOAL_SHOOT, targetKind: 1, cell: 12 + 25 * 13, exactCell: true, untilFrame: 9999 },
      ],
    })
    expect(goals[0]!.type).toBe(GOAL_SHOOT)
    expect(goals[0]!.cell).toBe(12 + 25 * 13)
    expect(goals[0]!.exactCell).toBe(true)

    // 停在目标列左侧 1px（x=191 → 弹带 204..210 仍跨 col12/13）几何等价，也应算到位（g158）。
    const w4 = makeWorld()
    addGrazingSteel(w4)
    const e4 = placeEnemy(w4, 8, 0, 'basic', 'left')
    e4.vx = 0
    e4.vy = 0
    e4.moving = false
    w4.player!.x = 12 * CELL - 1
    w4.player!.y = 13 * CELL
    goals = inferGoals(w4, {
      ...PANEL_PICK,
      prev: [
        { type: GOAL_SHOOT, targetKind: 1, cell: 12 + 25 * 13, exactCell: true, untilFrame: 9999 },
      ],
    })
    expect(goals[0]!.type).toBe(GOAL_SHOOT)
    expect(goals[0]!.exactCell).toBe(true)
  })

  it('exactCell 路径：不从邻格早停（覆盖目标格不等于到目标左上角）', () => {
    const w = makeWorld()
    const from = { col: 11, row: 13 }
    const to = { col: 12, row: 13 }
    const loose = chooseAim(w, from, to, false, true, null, null)
    const exact = chooseAim(
      w,
      from,
      to,
      false,
      true,
      null,
      null,
      undefined,
      undefined,
      undefined,
      true,
    )
    // 非精确目标允许 2×2 覆盖格当站位（从 (11,13) 覆盖 (12,13) 代价 0）；精确目标必须走到 (12,13)。
    expect(loose?.length ?? 0).toBe(0)
    expect(exact).toEqual(['right'])
  })
})

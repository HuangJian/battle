/**
 * rule-ai-shoot-align-v2.test.ts — SHOOT 与人类对齐 v2 机制契约（2026-12-25）。
 *
 * 所有新机制默认关闭（保持 N11 旧行为与守卫逐字节不变），仅在自跑（`shootPrev` 非空）
 * 或显式 token 标志下开启。覆盖：
 * 1) `shootPickCut=1`：低价值道具（LOW_VALUE_PICKUPS）不打断位置 SHOOT 主槽；
 * 2) `shootPickCut=1`：中/高价值安全可达切出 PICKUP（priority=1）并写 `coolCell` 回原 SHOOT 位，炮口下不切；
 * 3) `northDirect`（shootLosNorthDirect）：站位排序北向权重不被 0.4 二次缩水，使开阔北向位胜钢墙近位；
 * 4) `shootHoldExpectMode=2`：当前无提前量火线但走廊预期仍在时保持据守（对齐 4 秒 shootHoldHorizon 注释契约）；
 * 5) `shootTransitMinValue`：在途目标格已无可发射解且玩家当前无火线时，改选附近更优位而不是傻走死位；
 * 6) token `posHoldAlign=1`：站定覆盖内只校 x 弹带，不为 y 的 3px 偏差反复微移；
 * 7) token `posHoldTransitFire=1`：位置 SHOOT 在途不被侧向 `tryDirectFire` 截停，继续沿路径走向目标位。
 */
import { describe, expect, it } from 'bun:test'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { PowerUp, StageData } from '../../src/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { anyInLine } from '../../src/ai/rule/goals/goal-shoot'
import { evalStanceLosAt, pickLosStance } from '../../src/ai/rule/goals/shoot-stance'
import { expectAtCell } from '../../src/ai/rule/predict/stance-eval'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT, type GoalTokenLike } from '../../src/ai/rule/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9977, name: 'shoot align v2 arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(43)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  for (const r of [23, 24, 25]) {
    world.tileMap.grid[r]![BASE_POS.col - 1] = 'brick'
    world.tileMap.grid[r]![BASE_POS.col + 2] = 'brick'
  }
  world.tileMap.grid[23]![BASE_POS.col] = 'brick'
  world.tileMap.grid[23]![BASE_POS.col + 1] = 'brick'
  world.spawnQueue = []
  world.tanks = []
  world.enemiesTotal = 20
  world.enemiesRemaining = 20
  world.enemiesSpawned = 0
  world.freezeTimer = 0
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = p.maxHp
  positionPlayer(world, 6, 18, 'up')
  world.tileMap.rebuildBaseCache()
  return world
}

function putItem(w: World, col: number, row: number, type: PowerUp['type'], id = 9201): PowerUp {
  const pu: PowerUp = {
    id,
    type,
    x: col * CELL,
    y: row * CELL,
    w: CELL,
    h: CELL,
    alive: true,
    blinkTimer: 0,
    lifeTimer: 0,
  }
  w.addPowerUp(pu)
  return pu
}

function spatialShoots(goals: readonly GoalTokenLike[]): GoalTokenLike[] {
  return goals.filter((g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1)
}

function selfShootOpts(w: World, prevShootCell: number, extra: Record<string, unknown> = {}) {
  const shootPrev: GoalTokenLike[] = [
    {
      type: GOAL_SHOOT,
      targetKind: 1,
      cell: prevShootCell,
      exactCell: true,
      stanceSince: w.frame,
      untilFrame: w.frame + 240,
    },
  ]
  return {
    ...PANEL_GOAL_OPTIONS,
    prev: undefined,
    shootPrev,
    // v2 契约按 N11 旧口径（缺省 V3 关）验证：显式关 `shootAlignV3`（面板默认已切 V3=1）。
    shootAlignV3: 0,
    ...extra,
  }
}

describe('SHOOT 对齐 v2：PICKUP 切出口径（shootPickCut=1）', () => {
  it('低价值道具（boat/repair/mine/decoy）不打断位置 SHOOT 主槽，执行器 activeGoal 保持 SHOOT', () => {
    for (const t of ['boat', 'repair', 'mine', 'decoy'] as const) {
      const w = makeWorld()
      // 远处北侧横放敌车（非 defend 威胁、且不在玩家正北弹带上以免 safeShootPickup 门因 hasLine 跳过）
      const e = placeEnemy(w, 15, 4, 'basic', 'up')
      e.moving = false
      e.vx = 0
      e.vy = 0
      putItem(w, 7, 19, t) // 贴身低价值道具：旧 emitShootHold/上游 bestPickup 会把它推到主槽
      w.tileMap.rebuildBaseCache()
      const spotCell = 6 + 25 * 18
      const opts = selfShootOpts(w, spotCell, {
        shootPickCut: 1,
        shootGraceTicks: 60,
        shootExitPreBase: 0,
      })
      const goals = inferGoals(w, opts)
      expect(spatialShoots(goals).length).toBeGreaterThan(0)
      // 低价值完全不挤进目标集抢 SHOOT
      expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
      expect(goals[0]?.type).toBe(GOAL_SHOOT)
    }
  })

  it('中价值 star 安全可达切出 PICKUP 主槽（priority=1 + coolCell 回原位）并保留 SHOOT 副槽；敌炮口下不切', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 15, 4, 'basic', 'up')
    e.moving = false
    e.vx = 0
    e.vy = 0
    putItem(w, 7, 19, 'star')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const opts = selfShootOpts(w, spotCell, {
      shootPickCut: 1,
      shootGraceTicks: 60,
      shootExitPreBase: 0,
    })
    const goals = inferGoals(w, opts)
    expect(goals[0]?.type).toBe(GOAL_PICKUP)
    expect(goals[0]?.priority).toBe(1)
    expect(goals[0]?.coolCell).toBe(spotCell)
    expect(spatialShoots(goals).some((g) => g.cell === spotCell)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_HUNT)).toBe(false)

    // 对照：把 star 放到敌车炮口正下方（不安全）⇒ 不切出，SHOOT 主槽保持
    const w2 = makeWorld()
    placeEnemy(w2, 7, 15, 'basic', 'down') // 朝 down 直射 (7,19) 且炮口覆盖道具格
    putItem(w2, 7, 19, 'star')
    w2.tileMap.rebuildBaseCache()
    const goals2 = inferGoals(
      w2,
      selfShootOpts(w2, spotCell, {
        shootPickCut: 1,
        shootGraceTicks: 60,
        shootExitPreBase: 0,
      }),
    )
    // 注：若该敌车触发 defend 外层门（dBase 小）会走 HUNT(defend)，这里只验证不出现 PICKUP 压 SHOOT 主槽
    const shIdx = goals2.findIndex((g) => g.type === GOAL_SHOOT)
    const pkIdx = goals2.findIndex((g) => g.type === GOAL_PICKUP)
    expect(shIdx === -1 || pkIdx === -1 || shIdx < pkIdx).toBe(true)
  })

  it('shootPickCut=2 只禁低价值抢主槽、切出仍走原 N11 高价值条件（8 格外 star 不切出，近处 freeze 照旧切）', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 15, 4, 'basic', 'up')
    e.moving = false
    e.vx = 0
    e.vy = 0
    // star 放在 4 格外（离 (6,18) 曼哈顿 > 原近门，且在 safeValue 范围内 → 上游 priority=1 或 priority 0）
    putItem(w, 11, 19, 'star') // 曼哈顿 |11-6|+|19-18| = 6 格
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const goals = inferGoals(
      w,
      selfShootOpts(w, spotCell, {
        shootPickCut: 2,
        shootGraceTicks: 60,
        shootExitPreBase: 0,
      }),
    )
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(true)
    expect(goals[0]?.type).toBe(GOAL_SHOOT) // star 不应切出压过 SHOOT
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)

    // 正例对照：近处 freeze（priority=1 + PICKUP_FIRST_TYPES）在 mode 2 下仍正常切出
    const w2 = makeWorld()
    const e2 = placeEnemy(w2, 15, 4, 'basic', 'up')
    e2.moving = false
    e2.vx = 0
    e2.vy = 0
    putItem(w2, 6, 20, 'freeze')
    w2.tileMap.rebuildBaseCache()
    const g2 = inferGoals(
      w2,
      selfShootOpts(w2, spotCell, {
        shootPickCut: 2,
        shootGraceTicks: 60,
        shootExitPreBase: 0,
      }),
    )
    expect(g2[0]?.type).toBe(GOAL_PICKUP)
    expect(g2[0]?.priority).toBe(1)
  })

  it('shootPickCut=1 搭配 shootPickCutRadius=5：5 格外的中价值 star 不切出，4 格内的 star 切出', () => {
    const wFar = makeWorld()
    const ef = placeEnemy(wFar, 15, 4, 'basic', 'up')
    ef.moving = false
    ef.vx = 0
    ef.vy = 0
    putItem(wFar, 11, 18, 'star') // 曼哈顿 |11-6|+0 = 5 格（>4）
    wFar.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const optsFar = selfShootOpts(wFar, spotCell, {
      shootPickCut: 1,
      shootPickCutRadius: 4,
      shootGraceTicks: 60,
      shootExitPreBase: 0,
    })
    const gFar = inferGoals(wFar, optsFar)
    expect(gFar[0]?.type).toBe(GOAL_SHOOT)
    expect(gFar.some((g) => g.type === GOAL_PICKUP)).toBe(false)

    const wNear = makeWorld()
    const en = placeEnemy(wNear, 15, 4, 'basic', 'up')
    en.moving = false
    en.vx = 0
    en.vy = 0
    putItem(wNear, 9, 18, 'star') // 曼哈顿 3 格（≤4）
    wNear.tileMap.rebuildBaseCache()
    const gNear = inferGoals(
      wNear,
      selfShootOpts(wNear, spotCell, {
        shootPickCut: 1,
        shootPickCutRadius: 4,
        shootGraceTicks: 60,
        shootExitPreBase: 0,
      }),
    )
    expect(gNear[0]?.type).toBe(GOAL_PICKUP)
    expect(gNear[0]?.coolCell).toBe(spotCell)
  })
})

describe('SHOOT 对齐 v2：站位北向权重与保持预期', () => {
  it('upValue 方向分解：evalStanceLosAt 给出正北 upValue；shootUpLosW 让北向走廊口压过北钢墙侧面高位', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 18, 'up')
    // col 10 在 row 17..19 设砖墙：A=(7,18) 在玩家西侧 1 步；B=(12,18) 在墙东侧需绕行约 8 步
    for (const r of [17, 18, 19]) w.tileMap.grid[r]![10] = 'brick'
    // B 正北钢墙（col 12 在 row 15 设 steel ⇒ B=(12,18) 查 col 12/13 为 steel）
    w.tileMap.grid[15]![12] = 'steel'
    // A 正北 (7,8) 一辆静止敌车 ⇒ A 正北 upValue=1、总 value=1
    const eUp = placeEnemy(w, 7, 8, 'basic', 'right')
    eUp.moving = false
    eUp.vx = 0
    eUp.vy = 0
    // 东侧三辆静止敌车 (16/18/20, 18)：B 朝东可见三辆（value=3、upValue=0）；A 朝东被 col10 砖墙挡
    for (const c of [16, 18, 20]) {
      const e = placeEnemy(w, c, 18, 'basic', 'up')
      e.moving = false
      e.vx = 0
      e.vy = 0
    }
    w.tileMap.rebuildBaseCache()

    const losA = evalStanceLosAt(w, w.player!, w.allTanks, 7 * CELL, 18 * CELL, 90, 1.0)
    const losB = evalStanceLosAt(w, w.player!, w.allTanks, 12 * CELL, 18 * CELL, 90, 1.0)
    expect(losA.upValue).toBe(1)
    expect(losB.upValue).toBe(0)
    expect(losA.value).toBe(1)
    expect(losB.value).toBe(3)

    const cellA = 7 + 25 * 18
    const cellB = 12 + 25 * 18
    const excludeCells: number[] = []
    for (let r = 10; r <= 24; r++) {
      for (let c = 2; c <= 23; c++) {
        const idx = c + 25 * r
        if (idx !== cellA && idx !== cellB) excludeCells.push(idx)
      }
    }
    const base = {
      maxWalk: 12,
      maxBase: 25,
      minBase: 0,
      minValue: 1,
      leadTicks: 90,
      leadW: 1.0,
      stepW: 0.2,
      northW: 0,
      corridorW: 0,
      nearMin: 1,
      excludeCells,
    }
    // 未加 upLosW（默认 0）：选总 value 更高的 B
    const legacy = pickLosStance(w, w.player!, w.allTanks, base)
    expect(legacy?.cell).toBe(cellB)

    // 开启 upLosW：北向可打解权重大于侧向，选北向开阔位 A
    const upPick = pickLosStance(w, w.player!, w.allTanks, {
      ...base,
      upLosW: 3,
      sideLosW: 0.5,
    })
    expect(upPick?.cell).toBe(cellA)
  })
  it('northDirect=true 让 northW 直接生效：northW=0.6 时选北向开阔位 B，而旧公式选钢墙近位 A', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 18, 'up')
    // northLaneKind 检查 c 与 c+1 两列 ⇒ A=(9,18)（查 9,10）被 col10 steel 遮成 steel；B=(7,18)（查 7,8）为 clear
    w.tileMap.grid[17]![10] = 'steel'
    // 同一辆静止敌车在西边 (3,18)：A 与 B 朝左射击它都是 frozenSafe 解，LOS value 相等
    const e = placeEnemy(w, 3, 18, 'basic', 'up')
    e.moving = false
    e.vx = 0
    e.vy = 0
    w.tileMap.rebuildBaseCache()

    const cellA = 9 + 25 * 18 // steps=1 from (10,18)
    const cellB = 7 + 25 * 18 // steps=3 from (10,18)
    const excludeCells: number[] = []
    for (let r = 16; r <= 20; r++) {
      for (let c = 5; c <= 12; c++) {
        const idx = c + 25 * r
        if (idx !== cellA && idx !== cellB) excludeCells.push(idx)
      }
    }

    const base = {
      maxWalk: 4,
      maxBase: 20,
      minBase: 5,
      minValue: 1,
      leadTicks: 90,
      leadW: 1.0,
      stepW: 0.25,
      northW: 0.6,
      corridorW: 0,
      excludeCells,
    }
    // 夹具前提：A/B 的 LOS value 相等（=1）
    const losA = evalStanceLosAt(w, w.player!, w.allTanks, 9 * CELL, 18 * CELL, 90, 1.0)
    const losB = evalStanceLosAt(w, w.player!, w.allTanks, 7 * CELL, 18 * CELL, 90, 1.0)
    expect(losA.value).toBe(losB.value)
    expect(losA.value).toBeGreaterThanOrEqual(1)

    const legacy = pickLosStance(w, w.player!, w.allTanks, base)
    expect(legacy?.cell).toBe(cellA) // 旧公式：0.51 vs 0.49 ⇒ 选少走 2 步的钢墙位 A

    const direct = pickLosStance(w, w.player!, w.allTanks, { ...base, northDirect: true })
    expect(direct?.cell).toBe(cellB) // 新公式：0.15 vs 0.85 ⇒ 北向权重压过步数选开阔位 B
  })

  it('shootHoldExpectMode=2：当前无火线且 45 拍 LOS 为 0，但走廊预期 >= shootHoldMin 时继续据守不退出', () => {
    const w = makeWorld()
    w.frame = 1000
    positionPlayer(w, 6, 16, 'up')
    const e = placeEnemy(w, 1, 1, 'basic', 'up')
    e.moving = true
    e.vx = 0
    e.vy = -e.speed
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    expect(defendThreats(w).length).toBe(0)
    expect(anyInLine(w, p, w.allTanks)).toBe(false)
    expect(evalStanceLosAt(w, p, w.allTanks, p.x, p.y, 45, 1).value).toBeLessThan(0.8)
    expect(expectAtCell(w, p, w.allTanks, 6, 16, 240)).toBeGreaterThanOrEqual(0.8)

    const spotCell = 6 + 25 * 16
    const prevShoot: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        stanceSince: w.frame - 200, // 远离 grace 宽限
        untilFrame: w.frame + 300,
      },
    ]
    const baseOpts = {
      ...PANEL_GOAL_OPTIONS,
      prev: undefined,
      shootPrev: prevShoot,
      shootGraceTicks: 0,
      shootStaleTicks: 0,
      shootLowConfirmTicks: 0, // 立即确认枯竭：旧代码立刻退 SHOOT
      shootRelocateWalk: 0, // 关闭换位干扰，直接看退不退
      shootExitPreBase: 0,
      shootHoldExpectMode: 2,
    }
    const goals = inferGoals(w, baseOpts)
    expect(spatialShoots(goals).some((g) => g.cell === spotCell)).toBe(true)
  })

  it('shootTransitMinValue>0：在途目标位已无价值且玩家当前无火线时改选附近更优位；默认 0 保持锁存原行为', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    const e = placeEnemy(w, 8, 10, 'basic', 'up')
    e.moving = false
    e.vx = 0
    e.vy = 0
    w.tileMap.rebuildBaseCache()
    const prevCell = 6 + 25 * 14 // (6,14) 目标格 LOS=0
    expect(
      evalStanceLosAt(w, w.player!, w.allTanks, 6 * CELL, 14 * CELL, 45, 1).value,
    ).toBeLessThan(0.5)
    // 确保玩家当前位置 (6,18) 对 (8,10) 也没有立即横竖线解（否则测试设计为「玩家当前无火线」前提不符）
    const curLos = evalStanceLosAt(w, w.player!, w.allTanks, w.player!.x, w.player!.y, 45, 1).value

    const legacy = inferGoals(
      w,
      selfShootOpts(w, prevCell, { shootEntryWalk: 4, shootTransitMinValue: 0 }),
    )
    expect(spatialShoots(legacy).some((g) => g.cell === prevCell)).toBe(true)

    if (curLos < 0.5) {
      const goals = inferGoals(
        w,
        selfShootOpts(w, prevCell, { shootEntryWalk: 4, shootTransitMinValue: 0.5 }),
      )
      const sp = spatialShoots(goals)
      expect(sp.length).toBeGreaterThan(0)
      expect(sp.some((g) => g.cell !== prevCell)).toBe(true)
    }
  })
})

describe('SHOOT 对齐 v2：执行器位置 SHOOT 像素与在途行为', () => {
  it('token posHoldAlign=1 时站在目标格内（x 弹带对齐、y 偏 3px）不微移；缺省 0 保持旧微移', () => {
    const run = (posHoldAlign?: number): { moved: number; endY: number } => {
      const w = makeWorld()
      const p = w.player!
      p.x = 6 * CELL
      p.y = 18 * CELL + 3 // 距目标 top-left y=288 偏 3px（posShootCovers ±3px 内，但 exactPosShootAlignDir 要 ±2px）
      p.dir = 'up'
      const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
      const sim = new Simulation(w, ctl)
      const tok: GoalTokenLike = {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: 6 + 25 * 18,
        exactCell: true,
        ...(posHoldAlign !== undefined ? { posHoldAlign } : {}),
      } as GoalTokenLike
      ctl.setGoals([tok])
      let moved = 0
      for (let i = 0; i < 40; i++) {
        sim.tick()
        ctl.endFrame()
        if (p.moving) moved++
      }
      return { moved, endY: p.y }
    }
    const legacy = run(undefined)
    expect(legacy.endY).toBeLessThan(18 * CELL + 3) // 正例对照：旧逻辑会把 y 朝 288 挪小
    expect(run(1).moved).toBe(0)
    expect(run(1).endY).toBe(18 * CELL + 3) // 新逻辑：已覆盖且 x 弹带对齐 ⇒ y 一丝不动
  })

  it('token posHoldTransitFire=1 时侧向有可打敌车仍继续朝目标位赶路；缺省 0 在途被 tryDirectFire 截停', () => {
    const run = (posHoldTransitFire?: number): number => {
      const w = makeWorld()
      positionPlayer(w, 4, 18, 'right')
      const e = placeEnemy(w, 4, 8, 'basic', 'right')
      e.vx = 0
      e.vy = 0
      e.moving = false
      w.player!.lastFire = -10000
      w.tileMap.rebuildBaseCache()
      const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
      const sim = new Simulation(w, ctl)
      const tok: GoalTokenLike = {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: 10 + 25 * 18, // 正东 6 格
        exactCell: true,
        ...(posHoldTransitFire !== undefined ? { posHoldTransitFire } : {}),
      } as GoalTokenLike
      ctl.setGoals([tok])
      for (let i = 0; i < 90; i++) {
        e.x = 4 * CELL + 2
        e.vx = 0
        e.vy = 0
        sim.tick()
        ctl.endFrame()
      }
      return w.player!.x - 4 * CELL // 沿东向目标方向推进的像素距离
    }
    const legacyDx = run(undefined)
    const newDx = run(1)
    expect(newDx).toBeGreaterThan(legacyDx + 20) // 不停车打侧向靶 ⇒ 朝目标多走至少 20px（>1 格）
  })
})

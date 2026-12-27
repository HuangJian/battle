/**
 * rule-ai-shoot-hold-stability.test.ts — 位置型 SHOOT「驻留稳定」状态机契约（2026-12-24）。
 *
 * 满池取证发现的位置 SHOOT 极限环根因（逐条对应回归）：
 * 1) 高价值道具切出分支把 PICKUP 写成了 HUNT（`pickupFirstSafe` 推 hunt），原 SHOOT 位也没带回路；
 * 2) `shootIdleExitTicks` 一身二职（既是 `inGrace` 宽限长度又是 idle 超时阈值），导致宽限期挡不住
 *    无开火超时，驻留第 N+1 拍必被踢（`inGrace` 形同虚设）；另设纯宽限期 `shootGraceTicks` 隔离；
 * 3) `shootReentry` 发出的位置 SHOOT 不带 `stanceSince` 与 `exactCell` ⇒ 下一拍 `localTracked=false`
 *    回退全局 `lastShotFrame` 立即 stale，且执行器跳过精确对齐与走廊凿砖；
 * 4) 护盾期（无敌）无当前火线被 `shieldCamp` 强制踢出 SHOOT（`shootShieldCampExit` 可关）；
 * 5) 退出冷却只锁 `coolCell` 精确一格 ⇒ 挪一格就绕过冷却原地重开（`shootCooldownRadius` 封邻格爬格）；
 * 6) 执行器位置 SHOOT 在 `tryDirectFire` 无精确解时走 `blindScoreFor` 四向低门槛盲射泼水/乱转头，
 *    而不是朝走廊主向（优先北向）安静持火等精确解。
 */
import { describe, expect, it } from 'bun:test'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { PowerUp, StageData } from '../../src/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { basePressure } from '../../src/ai/rule/goal-shoot'
import { tankCell } from '../../src/ai/rule/core/grid'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'
import { evalStanceLosAt } from '../../src/ai/rule/goals/shoot-stance'
import { enemyLaneCoversBox } from '../../src/ai/rule/predict/threat'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT, type GoalTokenLike } from '../../src/ai/rule/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9978, name: 'shoot stability arena', tiles, enemies: ['basic'] }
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

function putItem(w: World, col: number, row: number, type: PowerUp['type'], id = 9101): PowerUp {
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

describe('Rule AI 位置型 SHOOT 驻留稳定契约', () => {
  it('契约③修复：安全高价值道具（freeze）切出必须发 priority=1 的 PICKUP，而不是纯 HUNT，并记下原 SHOOT 位', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 5, 'basic', 'right')
    placeEnemy(w, 7, 3, 'basic', 'left')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const prev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        untilFrame: w.frame + 300,
        stanceSince: w.frame - 20,
      },
    ]
    const baseOpts = { ...PANEL_GOAL_OPTIONS, shootGraceTicks: 0, shootStaleTicks: 0 }
    const before = inferGoals(w, { ...baseOpts, prev })
    expect(spatialShoots(before).length).toBeGreaterThan(0) // 夹具前提：无道具时确实在据守

    putItem(w, 6, 20, 'freeze')
    const goals = inferGoals(w, { ...baseOpts, prev })
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    // 原 SHOOT 位保留：作为随行的位置 SHOOT 副槽带回，或记在 PICKUP.coolCell 供捡完回原位。
    const homeInShoot = spatialShoots(goals).some((g) => g.cell === spotCell)
    expect(homeInShoot || pk!.coolCell === spotCell).toBe(true)
  })

  it('shootGraceTicks 是纯宽限期：宽限内压住无开火 stale 退出；出宽限后按本位局部 stale 正常退出', () => {
    const w = makeWorld()
    w.frame = 1000
    placeEnemy(w, 20, 4, 'basic', 'up')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: true, // 隔离炮口退出
      shootHoldMin: 0, // 隔离 expect 枯竭
      shootGraceTicks: 120,
      shootStaleTicks: 60,
      shootStaleByHit: false,
      shootRelocateWalk: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
      lastShotFrame: 800,
      lastHitFrame: 800,
    }
    // 到位 100 拍（< grace 120），但距上次开火已 200 拍（> stale 60）：宽限内必须继续据守。
    const inGrace = inferGoals(w, {
      ...opts,
      prev: [
        { type: GOAL_SHOOT, targetKind: 1, cell: spotCell, untilFrame: 2000, stanceSince: 900 },
      ],
    })
    expect(spatialShoots(inGrace).length).toBe(1)

    // 正例对照：同一无开火历史，但到位已 150 拍（> grace 120）⇒ 宽限不再包庇，按 stale 退出 HUNT。
    const outGrace = inferGoals(w, {
      ...opts,
      prev: [
        { type: GOAL_SHOOT, targetKind: 1, cell: spotCell, untilFrame: 2000, stanceSince: 850 },
      ],
    })
    expect(spatialShoots(outGrace).length).toBe(0)
    expect(outGrace.some((g) => g.type === GOAL_HUNT)).toBe(true)
  })

  it('planner 自产的位置 SHOOT token 必带 stanceSince 与 exactCell（shootReentry 与 picker 一致）', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 5, 'basic', 'right')
    placeEnemy(w, 7, 3, 'basic', 'left')
    w.tileMap.rebuildBaseCache()
    const reentry = inferGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      shootEntryPick: false,
      shootReentry: true,
      shootDuel: true,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
      shootStaleTicks: 0,
    })
    const rp = spatialShoots(reentry)
    expect(rp.length).toBeGreaterThan(0)
    expect(typeof rp[0]!.stanceSince).toBe('number')
    expect(rp[0]!.exactCell).toBe(true)
  })

  it('shootShieldCampExit=false 时护盾期无火线也留在 SHOOT 预占；默认 true 保留旧退出契约', () => {
    const w = makeWorld()
    w.player!.shieldTimer = 2000
    placeEnemy(w, 20, 4, 'basic', 'up')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootGraceTicks: 120,
      shootStaleTicks: 240,
      lastShotFrame: w.frame,
      lastHitFrame: w.frame,
    }
    const prev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        untilFrame: w.frame + 300,
        stanceSince: w.frame,
      },
    ]
    const keepShield = inferGoals(w, { ...opts, shootShieldCampExit: false, prev })
    expect(spatialShoots(keepShield).length).toBe(1)

    const legacy = inferGoals(w, { ...opts, shootShieldCampExit: true, prev })
    expect(spatialShoots(legacy).length).toBe(0)
    expect(legacy.some((g) => g.type === GOAL_HUNT)).toBe(true)
  })

  it('shootCooldownRadius 封住退出死位的邻格爬格（挪一格不能绕过冷却立刻重开 SHOOT）', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 5, 'basic', 'right')
    placeEnemy(w, 7, 3, 'basic', 'left')
    // 玩家刚离开死位 (6,18)，挪到了相邻格 (6,17)。
    positionPlayer(w, 6, 17, 'up')
    w.tileMap.rebuildBaseCache()
    const coolCell = 6 + 25 * 18
    const prev: GoalTokenLike[] = [
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: 6 + 25 * 5,
        untilFrame: w.frame + 120,
        coolCell,
      },
    ]
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootCooldown: 120,
      shootCooldownRadius: 1,
      shootGraceTicks: 0,
      shootStaleTicks: 0,
      shootEntryWalk: 4,
    }
    const goals = inferGoals(w, { ...opts, prev })
    for (const g of spatialShoots(goals)) {
      const c = g.cell! % 25
      const r = (g.cell! / 25) | 0
      const cheb = Math.max(Math.abs(c - 6), Math.abs(r - 18))
      expect(cheb).toBeGreaterThan(1)
    }
  })

  it('执行器位置型 SHOOT：无精确射击解时对齐朝北走廊安静持火（不乱转侧向、不盲射泼水）', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'right')
    // 北向 col 6/7 畅通到顶；远处放一辆斜后方横走敌车（不在玩家任一射线或松枪邻域内）。
    placeEnemy(w, 21, 3, 'basic', 'right')
    w.tileMap.rebuildBaseCache()

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    const cell = 6 + 25 * 18
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell, exactCell: true, stanceSince: 0 }])
    let standTicks = 0
    let upTicks = 0
    for (let i = 0; i < 200; i++) {
      sim.tick()
      ctl.endFrame()
      const p = w.player!
      const tc = Math.floor(p.x / CELL)
      const tr = Math.floor(p.y / CELL)
      if (6 >= tc && 6 <= tc + 1 && 18 >= tr && 18 <= tr + 1) {
        standTicks++
        if (p.dir === 'up') upTicks++
      }
    }
    expect(standTicks).toBeGreaterThan(150)
    expect(upTicks / standTicks).toBeGreaterThanOrEqual(0.85)
    expect(w.fireDone).toBe(0)
  })
  it('压力门 shootPressureMax 只拦新段不杀已站定位：GoalFeed 走 shootPrev（prev 为 undefined）也能识别 holding', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    // 远处北侧有车（不构成基地威胁/安静门破坏），但设极小的 pressureMax 与宽带让 basePressure 超过阈值。
    placeEnemy(w, 6, 8, 'basic', 'left')
    placeEnemy(w, 8, 9, 'basic', 'right')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const press = basePressure(w, w.allTanks, 24)
    expect(press).toBeGreaterThan(0.01)
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootPressureMax: 0.01,
      shootPressureBand: 24,
      shootGraceTicks: 120,
      shootStaleTicks: 0,
      prev: undefined,
    }
    const shootPrev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: w.frame + 300,
        stanceSince: w.frame,
      },
    ]
    // 玩家在 2×2 覆盖内（(6,18) 精确）但传入 shootPrev 而非 prev ⇒ 已站定 holding，压力门不应把这段 SHOOT 掐掉。
    const held = inferGoals(w, { ...opts, shootPrev })
    expect(spatialShoots(held).length).toBe(1)
    expect(spatialShoots(held)[0]!.cell).toBe(spotCell)

    // 正例对照：新段开段（shootPrev 无 SHOOT）在压力超阈值时不被压力门放行裸站。
    const fresh = inferGoals(w, { ...opts, shootPrev: [] })
    expect(spatialShoots(fresh).length).toBe(0)
  })

  it('位置 SHOOT 到位吸收集：覆盖目标格后站定不频繁微移（不再为凑 ±3px 反复 A* 挪动）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 10 * CELL + 2
    p.y = 12 * CELL + 2
    p.dir = 'up'
    placeEnemy(w, 21, 3, 'basic', 'right')
    w.tileMap.rebuildBaseCache()

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: 10 + 25 * 12, exactCell: true }])
    let covers = 0
    for (let i = 0; i < 200; i++) {
      sim.tick()
      ctl.endFrame()
      const tc = Math.floor(p.x / CELL),
        tr = Math.floor(p.y / CELL)
      if (10 >= tc && 10 <= tc + 1 && 12 >= tr && 12 <= tr + 1) covers++
    }
    expect(covers).toBeGreaterThanOrEqual(190)
    expect(ctl.activeGoal?.type).toBe(GOAL_SHOOT)
  })

  it('evalStanceLosAt 只计真实可发射解（提前量拦截或 frozenSafe 位移≤8px），不把移动中敌人的静态框重叠当能命中', () => {
    const w = makeWorld()
    // 敌车在玩家正北 10 格、朝右高速移动：子弹飞到时要走出弹带，且超出小 leadTicks 窗口 ⇒ 静态重叠有、可发射解无。
    const e = placeEnemy(w, 6, 8, 'basic', 'right')
    e.moving = true
    e.vx = 4
    e.vy = 0
    e.speed = 4
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    const tx = 6 * CELL
    const ty = 18 * CELL
    // 独立前提：纯静态几何（frozen=true）确实有重叠（旧口径会把它计成 nowGeo=1）。
    const staticHit = predictHitTickAt(w, tx, ty, p.w, p.h, p.bulletSpeed, e, 'up', true)
    expect(staticHit).toBeGreaterThanOrEqual(0)

    const los = evalStanceLosAt(w, p, w.allTanks, tx, ty, 10, 0.8)
    // 可发射口径：leadTicks=10 内无拦截解，且静态重叠位移超 8px 非 frozenSafe ⇒ value 必须为 0。
    expect(los.value).toBe(0)
  })
  it('shootMuzzleExitTicks 炮口持续确认：单拍炮口扫过不秒退（>N 拍才退），0 保持旧即时退出', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 10, 'basic', 'down')
    // 隔离 southStrikeThreat（用户 2026-12-27 有 southStrikeThreat 立即中止 SHOOT）：玩家在 row18（y288..320），
    // 在玩家以南 row21 放钢墙使 downLaneFiringThreat=false，但正北炮口弹线仍先命中玩家盒（muzzledBox 不变）。
    w.tileMap.grid[21]![6] = 'steel' // 正北同列朝下炮口扫到玩家盒
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const p = w.player!
    const muzzledBox = w.allTanks.some(
      (t) => t.alive && t.allegiance === 'enemy' && enemyLaneCoversBox(w, t, p.x, p.y, p.w, p.h),
    )
    expect(muzzledBox).toBe(true)
    expect(defendThreats(w).length).toBe(0)
    const prev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: w.frame + 300,
        stanceSince: w.frame - 40,
      },
    ]
    const baseOpts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: false,
      shootGraceTicks: 120,
      shootStaleTicks: 0,
      shootRelocateWalk: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
    }
    const imm = inferGoals(w, { ...baseOpts, shootMuzzleExitTicks: 0, prev })
    expect(spatialShoots(imm).length).toBe(0) // 旧即时退出对照（应已在当前代码通过）

    const grace = inferGoals(w, { ...baseOpts, shootMuzzleExitTicks: 24, prev })
    expect(spatialShoots(grace).length).toBe(1)
    expect(spatialShoots(grace)[0]!.muzzleSince).toBeDefined()
  })

  it('shootLowConfirmTicks 预期低谷连续确认：刚跌破 holdMin 几拍不立刻换位/退 HUNT，持续超阈值才退出', () => {
    const w = makeWorld()
    w.frame = 1000
    positionPlayer(w, 6, 18, 'up')
    // 北向钢墙挡死 → 本位可发射 LOS 预期为 0；远处敌车不在行列上。
    w.tileMap.grid[17]![6] = 'steel'
    w.tileMap.grid[17]![7] = 'steel'
    placeEnemy(w, 20, 4, 'basic', 'up')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: true, // 隔离炮口门
      shootGraceTicks: 0, // 关到位宽限，专测低谷确认窗
      shootStaleTicks: 0, // 关 stale 超时
      shootRelocateWalk: 0, // 无内部换位，low 确认后应直接退 HUNT
      shootHoldMin: 0.5,
      shootLowConfirmTicks: 48,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
    }
    const justDipped: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: w.frame + 300,
        stanceSince: 800,
        lowSince: w.frame - 10,
      },
    ]
    const keepG = inferGoals(w, { ...opts, prev: justDipped })
    expect(spatialShoots(keepG).length).toBe(1)

    const longDipped: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: w.frame + 300,
        stanceSince: 800,
        lowSince: w.frame - 60,
      },
    ]
    const exitG = inferGoals(w, { ...opts, prev: longDipped })
    expect(spatialShoots(exitG).length).toBe(0)
    expect(exitG.some((g) => g.type === GOAL_HUNT)).toBe(true)
  })

  it('shootLosPick 下压力门不杀在途位置 SHOOT（未覆盖格但在 shootPrev 锁存中的段不被 pressureMax 打断）', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    // 目标位在正北 3 格（玩家未覆盖该格 = 在途）；压力门阈值设极小触发压力超阈。
    placeEnemy(w, 6, 5, 'basic', 'right')
    placeEnemy(w, 8, 6, 'basic', 'left')
    w.tileMap.rebuildBaseCache()
    const targetCell = 6 + 25 * 15
    expect(Math.abs(15 - tankCell(w.player!).row)).toBeGreaterThan(1) // 目标格不在玩家 2×2 覆盖内（确为在途）
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootLosPick: true,
      shootPressureMax: 0.001,
      shootPressureBand: 24,
      shootGraceTicks: 120,
      shootStaleTicks: 0,
      shootCooldown: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
      shootAlignV3: 0,
      prev: undefined,
    }
    const shootPrev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: targetCell,
        exactCell: true,
        untilFrame: w.frame + 300,
      },
    ]
    const goals = inferGoals(w, { ...opts, shootPrev })
    const pos = spatialShoots(goals)
    expect(pos.length).toBe(1)
    expect(pos[0]!.cell).toBe(targetCell)
  })
  it('在途位置 SHOOT（posShootTransit）赶路途中遇到火线可打敌车会用 tryDirectFire 顺路开火，不闭眼走到位', () => {
    const w = makeWorld()
    // 玩家 (4,18) 朝右（去正东目标位 (10,18)）；正北同列 (4,8) 放一辆静止敌车横走但火线可打（给静止 vx=0 确保弹道解确定）。
    positionPlayer(w, 4, 18, 'right')
    const e = placeEnemy(w, 4, 8, 'basic', 'right')
    e.vx = 0
    e.vy = 0
    e.moving = false
    w.player!.lastFire = -10000 // 避开引擎 lastFire=0 带来的开局 825ms 初始冷却（测试枪立即就绪）
    w.tileMap.rebuildBaseCache()
    const targetCell = 10 + 25 * 18
    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: targetCell, exactCell: true }])
    let firedBeforeArrive = 0
    const fire0 = w.fireDone
    for (let i = 0; i < 70; i++) {
      e.x = 4 * CELL + 2 // 钉住敌车 x，确保在玩家朝北弹带内（防测试期 AI 自行游走跑出弹带造成假阴性）
      e.vx = 0
      e.vy = 0
      sim.tick()
      ctl.endFrame()
      const tc = tankCell(w.player!)
      const covers = 10 >= tc.col && 10 <= tc.col + 1 && 18 >= tc.row && 18 <= tc.row + 1
      if (!covers) firedBeforeArrive = w.fireDone - fire0
    }
    // 未到位前的 70 拍在途窗口里应当已经打出子弹（正北火线有车可打）。
    expect(firedBeforeArrive).toBeGreaterThan(0)
  })
  it('在途炮口宽限不被预写冷却架空：shootMuzzleExitTicks 宽限内（未退出）不得在 spotCell 上预写 cooldownUntil 打断在途锁', () => {
    const w = makeWorld()
    // 玩家 (6,18) 朝北炮口被 (6,10) 朝下敌车扫到（spotMuzzled=true），目标位在正北 4 格 (6,14)（玩家未覆盖 = 在途）。
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 10, 'basic', 'down')
    // 隔离 southStrikeThreat（用户 2026-12-27 有 southStrikeThreat 立即中止 SHOOT）：玩家在 row18（y288..320），
    // 在玩家以南 row21 放钢墙使 downLaneFiringThreat=false，但正北炮口弹线仍先命中玩家盒（muzzledBox 不变）。
    w.tileMap.grid[21]![6] = 'steel'
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    const muzzledBox = w.allTanks.some(
      (t) => t.alive && t.allegiance === 'enemy' && enemyLaneCoversBox(w, t, p.x, p.y, p.w, p.h),
    )
    expect(muzzledBox).toBe(true)
    expect(defendThreats(w).length).toBe(0)
    const targetCell = 6 + 25 * 14
    const shootPrev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: targetCell,
        exactCell: true,
        untilFrame: w.frame + 300,
      },
    ]
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: false,
      shootMuzzleExitTicks: 24,
      shootExitPreBase: 0,
      shootEntryPick: false, // 关掉 picker 兜底，专测在途锁是否被预写冷却打掉
      shootReentry: false,
      shootGraceTicks: 0,
      shootStaleTicks: 0,
      shootCooldown: 120,
      shootAlignV3: 0,
      prev: undefined,
    }
    const goals = inferGoals(w, { ...opts, shootPrev })
    const pos = spatialShoots(goals)
    expect(pos.length).toBe(1)
    expect(pos[0]!.cell).toBe(targetCell)
    // 且不能附带刚退出的冷却标记（本段根本没有退出）。
    const coolHunt = goals.find((g) => g.type === GOAL_HUNT && (g.untilFrame ?? 0) > w.frame)
    expect(coolHunt).toBeUndefined()
  })
  it('到位据守时 planner 写入 stanceSince 并在同格续段保留不重置（本位局部计时基准）', () => {
    const w = makeWorld()
    w.frame = 500
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 6, 'basic', 'right')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: true,
      shootStaleTicks: 0,
      shootLowConfirmTicks: 0,
      shootGraceTicks: 120,
      shootRelocateWalk: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
      lastShotFrame: w.frame,
      lastHitFrame: w.frame,
    }
    const first = spatialShoots(
      inferGoals(w, {
        ...opts,
        prev: [
          { type: GOAL_SHOOT, targetKind: 1, cell: spotCell, exactCell: true, untilFrame: 900 },
        ],
      }),
    )
    expect(first.length).toBe(1)
    expect(first[0]!.stanceSince).toBe(500)
    w.frame = 560
    const next = spatialShoots(inferGoals(w, { ...opts, prev: [first[0]!] }))
    expect(next.length).toBe(1)
    expect(next[0]!.stanceSince).toBe(500)
  })

  it('exactCell 位置 SHOOT 弹带未精确对齐时不丢在途锁：planner 仍续发同一 spotCell（不走 HUNT/不重挑格）', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    // 目标格 (6,15) 在正北 3 格（不在玩家 2×2 内）；精确弹带对齐契约由 covered 分支与执行器对齐保证。
    placeEnemy(w, 6, 5, 'basic', 'right')
    w.tileMap.rebuildBaseCache()
    const targetCell = 6 + 25 * 15
    const shootPrev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: targetCell,
        exactCell: true,
        untilFrame: w.frame + 300,
      },
    ]
    const goals = inferGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      shootPrev,
      prev: undefined,
      shootEntryPick: false,
      shootReentry: false,
      shootCooldown: 0,
      shootAlignV3: 0,
    })
    const pos = spatialShoots(goals)
    expect(pos.length).toBe(1)
    expect(pos[0]!.cell).toBe(targetCell)
    expect(pos[0]!.exactCell).toBe(true)
  })

  it('换位死位避让记忆 coolCell 在同格续段中保留且不阻断当前据守', () => {
    const w = makeWorld()
    w.frame = 500
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 6, 'basic', 'right')
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const deadCell = 4 + 25 * 15
    const prev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: 900,
        stanceSince: 490,
        coolCell: deadCell,
      },
    ]
    const goals = inferGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      prev,
      shootDuel: true,
      shootGraceTicks: 120,
      shootStaleTicks: 0,
      shootLowConfirmTicks: 0,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
    })
    const pos = spatialShoots(goals)
    expect(pos.length).toBe(1)
    expect(pos[0]!.cell).toBe(spotCell)
    expect(pos[0]!.coolCell).toBe(deadCell)
  })

  it('炮口持续覆盖闭环：未满 shootMuzzleExitTicks 保持据守，满确认窗后真退 HUNT 并写 spotCell 冷却', () => {
    const w = makeWorld()
    w.frame = 500
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 10, 'basic', 'down')
    // 隔离 southStrikeThreat（用户 2026-12-27 有 southStrikeThreat 立即中止 SHOOT）：玩家在 row18（y288..320），
    // 在玩家以南 row21 放钢墙使 downLaneFiringThreat=false，但正北炮口弹线仍先命中玩家盒（muzzledBox 不变）。
    w.tileMap.grid[21]![6] = 'steel'
    w.tileMap.rebuildBaseCache()
    const spotCell = 6 + 25 * 18
    const baseOpts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: false,
      shootMuzzleExitTicks: 24,
      shootExitPreBase: 0,
      shootGraceTicks: 0,
      shootLowConfirmTicks: 0,
      shootStaleTicks: 0,
      shootRelocateWalk: 0,
      shootCooldown: 120,
    }
    const shortPrev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: 900,
        stanceSince: 400,
        muzzleSince: 490,
      },
    ]
    expect(spatialShoots(inferGoals(w, { ...baseOpts, prev: shortPrev })).length).toBe(1)

    const fullPrev: GoalTokenLike[] = [
      { ...shortPrev[0]!, muzzleSince: 470 }, // 已持续被炮口覆盖 30 拍 ≥ 24
    ]
    const exited = inferGoals(w, { ...baseOpts, prev: fullPrev })
    expect(spatialShoots(exited).length).toBe(0)
    const coolHunt = exited.find((g) => g.type === GOAL_HUNT && (g.untilFrame ?? 0) > w.frame)
    expect(coolHunt).toBeDefined()
    expect(coolHunt!.coolCell).toBe(spotCell)
  })
  it('切出正确口径（用户 2026-12-24 更正）：SHOOT 段中安全中价值道具（star）允许切出且含 PICKUP，同时保留原 SHOOT 位可回；低价值（shield）不挤掉 SHOOT', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 5, 'basic', 'right')
    placeEnemy(w, 7, 3, 'basic', 'left')
    w.tileMap.rebuildBaseCache()
    putItem(w, 6, 12, 'star', 9201)
    w.tileMap.rebuildBaseCache()

    const spotCell = 6 + 25 * 18
    const shPrev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: spotCell,
        exactCell: true,
        untilFrame: w.frame + 300,
        stanceSince: w.frame - 10,
      },
    ]
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootDuel: true,
      shootGraceTicks: 120,
      shootStaleTicks: 0,
      shootLowConfirmTicks: 48,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
    }
    // 中价值道具值得切出 SHOOT 去捡：输出必须含 GOAL_PICKUP（真切去捡），且原 SHOOT 位在目标集里保留（捡完可回）。
    const viaPrev = inferGoals(w, { ...opts, prev: shPrev })
    expect(viaPrev.some((g) => g.type === GOAL_PICKUP)).toBe(true)
    expect(spatialShoots(viaPrev).some((g) => g.cell === spotCell)).toBe(true)

    // 低价值道具（shield）不挤掉 SHOOT：保留位置 SHOOT 据守。
    const w2 = makeWorld()
    positionPlayer(w2, 6, 18, 'up')
    placeEnemy(w2, 6, 5, 'basic', 'right')
    w2.tileMap.rebuildBaseCache()
    putItem(w2, 5, 19, 'shield', 9202)
    w2.tileMap.rebuildBaseCache()
    const lowGoals = inferGoals(w2, { ...opts, prev: [{ ...shPrev[0]!, cell: 6 + 25 * 18 }] })
    expect(spatialShoots(lowGoals).length).toBeGreaterThan(0)
  })
})

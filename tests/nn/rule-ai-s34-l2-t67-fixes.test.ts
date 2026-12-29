/**
 * hard-s34-base-l2-t67 录像回归（2026-12-29 用户口径，四个问题）：
 *   ① t514 自由 HUNT 选位进入东北敌车群前进线：应侧翼等待（向东开墙等中路 #21 南下侧击），
 *      不进入敌车当前/预测前进火线；
 *   ② t1849 已覆盖站位格却对移动目标拒绝像素对齐 ⇒ 原地发呆并误朝北墙开火：
 *      足迹覆盖站位格 + 目标与站位同列/同行时允许对齐（旧 g196 的 noSolRun<20 仍不对齐）；
 *   ③ t1968 中路无钢、非环墙砖 ≤2 且有敌车纵向移动时，该敌车 hunt 优先级与 southStrikeThreat
 *      相当（可越过更远的 defend ST 按就近选择）；
 *   ④ t3753 南下敌车与底行仅隔砖墙、按开火频率能无停顿拆墙到底 ⇒ 作为 southStrikeThreat，
 *      且自由 HUNT 不因路人横穿当前射线而原地冻结。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld, positionPlayer } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { drive } from '../../src/ai/rule/exec/drive'
import { centerCell, tankCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { midLaneNoSteel } from '../../src/ai/rule/goals/mid-lane'
import { southBrickBreachStrike, southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9970, name: 's34-l2-t67 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895735): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = 120
  world.frame = 0
  world.rules = { ...world.rules, turnCooldownMs: 200 }
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastTurnMs = -1_000_000
  p.prevMoveDir = 'up'
  p.moving = false
  p.vx = 0
  p.vy = 0
  p.speed = 1.6
  p.bulletSpeed = 4.2
  p.damage = 105
  p.fireCooldown = 820
  p.nextFireInterval = 800
  p.lastFire = -1e6
  p.hp = 150
  p.maxHp = 150
  p.dir = 'up'
  return world
}

function huntToken(enemy: Tank) {
  const c = centerCell(enemy)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(enemy.aiState?.level, false, c.col, c.row),
    trackId: enemy.id,
  }
}

function movingEnemy(
  w: World,
  col: number,
  row: number,
  dir: 'up' | 'down' | 'left' | 'right',
  kind: 'basic' | 'fast' | 'power' | 'armor' = 'fast',
): Tank {
  const e = placeEnemy(w, col, row, kind, dir)
  e.vx = dir === 'left' ? -e.speed : dir === 'right' ? e.speed : 0
  e.vy = dir === 'up' ? -e.speed : dir === 'down' ? e.speed : 0
  e.moving = true
  e.lastFire = -1e6
  return e
}

function walkOf(player: Tank, target: Tank): number {
  const pc = tankCell(player)
  const tc = tankCell(target)
  return Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
}

// ───────────────────────────────────────────────────────── 问题 1：t514 ──

describe('问题1 t514：自由 HUNT 不选进敌车前进火线，改侧翼等待', () => {
  function setup() {
    const w = makeWorld()
    // t514 关键砖块（cols 12/13 中路上方打开，玩家东侧有 (10,8) 砖，北侧有围挡）。
    for (const [c, r] of [
      [8, 6],
      [9, 6],
      [10, 8],
      [16, 8],
      [17, 8],
      [16, 9],
      [17, 9],
      [10, 11],
      [11, 11],
      // 环墙顶完好 + 中路走廊有 1 块砖（对应录像 t514 的 pick-stance 自由 HUNT 常态，
      // 避免简化布景误触 mid-lane-guard/post 守位）。
      [11, 23],
      [12, 23],
      [13, 23],
      [14, 23],
      [12, 12],
    ] as const) {
      w.tileMap.set(c, r, 'brick')
    }
    // 中路深处钢块（仅让简化布景走 pick-stance 通用链，不触发 mid-lane-guard/post）。
    w.tileMap.set(12, 22, 'steel')
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    p.x = 8 * CELL
    p.y = 7 * CELL
    p.dir = 'up'
    const e21 = movingEnemy(w, 12, 1, 'down')
    e21.speed = 1.19
    e21.vy = 1.19
    e21.x = 12 * CELL + 0.5
    movingEnemy(w, 14, 1, 'down')
    movingEnemy(w, 15, 5, 'right')
    movingEnemy(w, 24, 0, 'down')
    return { w, p, e21 }
  }

  it('t514 布景：pickStance 选中侧翼等待格（东侧 (10,7)）而非敌车南下火线内的正面位', () => {
    const { w, p, e21 } = setup()
    const ctl = new GoalController(w, { huntPixelAlign: true })
    ctl.setGoals([huntToken(e21)])
    const stance = ctl.chooseStance(p, e21)
    expect(stance).not.toBeNull()
    expect(stance!.col).toBe(10)
    expect(stance!.row).toBe(7)
    expect(ctl.stanceSelector.state.lastStrategy).toBe('advance-side-wait')
  })

  it('t514 布景：执行器先向东开墙，不朝北开墙/北移进入包围圈', () => {
    const { w, p, e21 } = setup()
    const ctl = new GoalController(w, { huntPixelAlign: true })
    ctl.setGoals([huntToken(e21)])
    const sim = new Simulation(w, ctl)
    let northShots = 0
    let eastShots = 0
    for (let i = 0; i < 24; i++) {
      sim.tick()
      if (ctl.isFiring()) {
        if (ctl.fireAimDir === 'up') northShots += 1
        if (ctl.fireAimDir === 'right') eastShots += 1
      }
      ctl.endFrame()
      w.consumeEvents()
    }
    expect(w.tileMap.get(10, 8)).toBe('empty')
    expect(eastShots).toBeGreaterThan(0)
    expect(northShots).toBe(0)
    expect(p.y).toBeGreaterThanOrEqual(7 * CELL)
  })
})

// ───────────────────────────────────────────────────────── 问题 2：t1849 ──

describe('问题2 t1849：移动目标覆盖站位格像素对齐，不发呆、不朝北墙打', () => {
  function setup() {
    const w = makeWorld()
    // t1849：row16 是砖墙带；北向炮口在 x≈207.9 时打 col14 砖 (14,16)，左移对齐到 col12/13 才能打 #6。
    for (const c of [3, 4, 5, 10, 11, 14, 18, 20]) w.tileMap.set(c, 16, 'brick')
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    p.x = 207.9
    p.y = 17 * CELL
    p.dir = 'left'
    const e6 = movingEnemy(w, 12, 9, 'up')
    e6.speed = 1.1
    e6.vy = -1.1
    e6.hp = 150
    e6.maxHp = 150
    const ctl = new GoalController(w, { huntPixelAlign: true })
    ctl.setGoals([huntToken(e6)])
    ctl.goalCell = { col: 12, row: 18 }
    ctl.path = []
    ctl.replanTimer = 999
    ctl.lastCell = tankCell(p)
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.noSolRun = 21
    ctl.alignRun = 0
    ctl.stanceCell = { col: 12, row: 18 }
    return { w, p, e6, ctl }
  }

  it('足迹覆盖站位格、目标与站位同列 ⇒ noSolRun≥20 允许向左像素对齐（不空等）', () => {
    const { w, p, ctl } = setup()
    const before = p.x
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(1)
    expect(ctl.moveDir).toBe('left')
    expect(p.x).toBe(before)
    expect(w.tileMap.get(14, 16)).toBe('brick')
  })

  it('对照：目标与站位既不同列也不同行 ⇒ 不对齐（sameLaneCell 收窄）', () => {
    const { w, p, ctl } = setup()
    const e6 = w.allTanks.find((t) => t.id === ctl.trackedId)!
    e6.x = 6 * CELL
    e6.y = 4 * CELL
    ctl.noSolRun = 21
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
  })
})

// ───────────────────────────────────────────────────────── 问题 3：t1968 ──

describe('问题3 t1968：中路无钢+≤2砖+纵向敌车 ⇒ hunt 优先级与 southStrikeThreat 相当', () => {
  function setup(opts: { bricks?: number; steel?: boolean; mid?: boolean } = {}) {
    const w = makeWorld()
    const count = opts.bricks ?? 1
    for (let i = 0; i < count; i++) w.tileMap.set(13, 20 - i * 2, 'brick')
    if (opts.steel) w.tileMap.set(13, 18, 'steel')
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    positionPlayer(w, 12, 14, 'up')
    // 中路纵向移动的 #6（朝上，row2）
    const eMid = movingEnemy(w, 12, 2, 'up', 'fast')
    eMid.speed = 1.1
    eMid.vy = -1.1
    // southStrikeThreat / defend 的远侧 #269（右下，朝下）
    const eSt = movingEnemy(w, 24, 10, 'down', 'armor')
    const out: TargetCandidate[] = []
    const ctx = {
      defending: true,
      defendIds: new Set([eSt.id]),
      baseNow: true,
      prevHuntId: eSt.id,
    }
    return { w, p, eMid, eSt, out, ctx }
  }

  it('中路无钢、非环墙砖 1 块、有纵向敌车 ⇒ midLaneNoSteel=true 且该车被排到第 1（同 south_lane、就近压过更远 defend ST）', () => {
    const { w, p, eMid, eSt, out, ctx } = setup()
    expect(midLaneNoSteel(w)).toBe(true)
    expect(southStrikeThreat(w, eMid)).toBe(false) // 旧口径不认它
    rankTargets(w, p, ctx, out)
    const cand = out.find((c) => c.tank.id === eMid.id)!
    expect(cand).toBeDefined()
    expect(cand.tier).toBe('south_lane')
    expect(out[0]!.tank.id).toBe(eMid.id)
    expect(walkOf(p, eMid)).toBeLessThan(walkOf(p, eSt))
  })

  it('对照：中路砖 3 块 ⇒ 不提升（仍由 defend ST 坐第一）', () => {
    const { w, p, eMid, out, ctx } = setup({ bricks: 3 })
    rankTargets(w, p, ctx, out)
    expect(out[0]!.tank.id).not.toBe(eMid.id)
  })

  it('对照：中路有钢 ⇒ 不提升', () => {
    const { w, p, eMid, out, ctx } = setup({ steel: true })
    rankTargets(w, p, ctx, out)
    expect(out[0]!.tank.id).not.toBe(eMid.id)
  })
})

// ───────────────────────────────────────────────────────── 问题 4：t3753 ──

describe('问题4 t3753：可无停顿拆砖下底的南下车按 southStrikeThreat 处理，且不因路人横穿冻结', () => {
  function setup() {
    const w = makeWorld()
    // #444-like A：col21 南下，仅 (22,23) 一块砖阻隔。
    w.tileMap.set(22, 23, 'brick')
    // #579-like B：col8 南下，走廊 7 块砖（无法无停顿拆完）。
    for (const [c, r] of [
      [9, 18],
      [9, 19],
      [8, 20],
      [9, 20],
      [8, 21],
      [8, 22],
      [8, 23],
    ] as const) {
      w.tileMap.set(c, r, 'brick')
    }
    // 挡住玩家到 A 的直线，使 B 的步行距离更近（复现录像 multi-ST nearest 选 B）。
    for (let r = 13; r <= 16; r++) for (let c = 14; c <= 20; c++) w.tileMap.set(c, r, 'brick')
    // 玩家与目标之间的通路保留：玩家在 (12,16)，A 在 (21,15)，B 在 (8,9)。
    w.tileMap.set(12, 16, 'empty')
    w.tileMap.set(13, 16, 'empty')
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    positionPlayer(w, 12, 16, 'up')
    const a = movingEnemy(w, 21, 15, 'down', 'armor')
    a.speed = 0.82
    a.vy = 0.82
    a.bulletSpeed = 3.6
    a.fireCooldown = 963
    a.nextFireInterval = 951.4
    a.lastFire = w.frame * TICK_MS - 2000
    const b = movingEnemy(w, 8, 9, 'down', 'armor')
    b.speed = 0.85
    b.vy = 0.85
    b.bulletSpeed = 3.6
    b.fireCooldown = 1009
    b.nextFireInterval = 1009
    b.lastFire = w.frame * TICK_MS - 2000
    return { w, p, a, b }
  }

  it('A：仅隔 1 块砖且开火频率足够无停顿拆完 ⇒ 作为 southStrikeThreat / 多 ST 时优先于近处砖海阻隔的 B', () => {
    const { w, p, a, b } = setup()
    expect(southStrikeThreat(w, a)).toBe(true)
    expect(southStrikeThreat(w, b)).toBe(true)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { baseNow: true }, out)
    expect(out.length).toBeGreaterThanOrEqual(2)
    expect(out[0]!.tank.id).toBe(a.id)
  })

  it('旧 southStrikeThreat 不认的远侧列：1 块砖可无停顿拆完 ⇒ 新口径认作 ST；2 块砖/开火太慢 ⇒ 不认', () => {
    const w = makeWorld()
    positionPlayer(w, 12, 16, 'up')
    const e = movingEnemy(w, 2, 13, 'down', 'armor')
    e.speed = 1.2
    e.vy = 1.2
    e.bulletSpeed = 3.6
    e.nextFireInterval = 800
    e.fireCooldown = 800
    e.lastFire = -1e6
    w.tileMap.set(3, 18, 'brick')
    w.tileMap.rebuildBaseCache()
    expect(southBrickBreachStrike(w, e)).toBe(true)
    // 同一位置多一块砖且慢射：一发间隔内到不了/拆不完 ⇒ 不算无停顿 ST
    w.tileMap.set(2, 18, 'brick')
    e.nextFireInterval = 5000
    e.fireCooldown = 5000
    w.tileMap.rebuildBaseCache()
    expect(southBrickBreachStrike(w, e)).toBe(false)
    e.nextFireInterval = 800
    e.fireCooldown = 800
    w.tileMap.set(2, 18, 'empty')
    // 远处第二块砖：快射击（0.8s）能在抵达前拆完，慢射击（6s）拆不完
    w.tileMap.set(3, 22, 'brick')
    w.tileMap.rebuildBaseCache()
    expect(southBrickBreachStrike(w, e)).toBe(true)
    e.nextFireInterval = 6000
    e.fireCooldown = 6000
    expect(southBrickBreachStrike(w, e)).toBe(false)
  })

  it('自由 HUNT 跟踪 t3753 场景：路人 #524 横穿朝上射线但非当前追踪目标 ⇒ 不原地冻结', () => {
    // t3753 真实地形（Battlement 当时）：只保留砖格。
    const MP = [
      '',
      '',
      'b.b.b..b..b.....b.b.......',
      'b.b.b..b..........b.......',
      'b.b.b.bb..........bbb.....',
      'b.b.b.bb..................',
      '.b.b..bb..................',
      '.b.b..b...................',
      '..b...b...................',
      '..b...bb..........bbbb....',
      '..b.................bb....',
      '..b.................bb....',
      '',
      '',
      '...b......b...b...b.bb....',
      '...b......b...b...b.b.....',
      '...bbb....b.......b.b.....',
      '...b......bb........b.....',
      '...b.....bb...............',
      '...b.....bb....b..........',
      '....b...bb.b..bb..........',
      '....b...b.................',
      '....b..bb.................',
      '....b..bb..b..b..b....b...',
      '....b......b..............',
      '....b......b..............',
    ]
    const w = makeWorld()
    for (let r = 0; r < MP.length; r++) {
      const row = MP[r]!
      for (let c = 0; c < row.length; c++) if (row[c] === 'b') w.tileMap.set(c, r, 'brick')
    }
    w.tileMap.rebuildBaseCache()
    w.frame = 3752
    w.baseHp = 48
    w.lives = 2
    const p = w.player!
    p.x = 192
    p.y = 255.9536323757237
    p.dir = 'up'
    p.hp = 47
    p.bulletSpeed = 4.333333333333333
    p.nextFireInterval = 813.8463747998078
    p.lastFire = 61083.333333333336
    const e429 = movingEnemy(w, 24, 8, 'up', 'fast')
    e429.x = 384
    e429.y = 130.1387
    e429.speed = 1.16
    e429.vy = -1.16
    const e444 = movingEnemy(w, 21, 15, 'down', 'armor')
    e444.x = 336
    e444.y = 253.1233
    e444.speed = 0.82
    e444.vy = 0.82
    e444.bulletSpeed = 3.6
    e444.fireCooldown = 963
    e444.nextFireInterval = 951.4193
    e444.lastFire = 62500
    const e524 = movingEnemy(w, 4, 0, 'right', 'power')
    e524.x = 78.693
    e524.y = 0
    e524.speed = 0.96
    e524.vx = 0.959670785231283
    e524.fireCooldown = 788
    e524.nextFireInterval = 775.9960533190293
    e524.lastFire = 61966.66666666667
    ;(e524 as unknown as { aiState: unknown }).aiState = { level: 'commander' }
    const e579 = movingEnemy(w, 8, 9, 'down', 'armor')
    e579.x = 128
    e579.y = 154.1
    e579.speed = 0.85
    e579.vy = 0.85
    e579.bulletSpeed = 3.6
    e579.fireCooldown = 963
    e579.nextFireInterval = 1009.335
    e579.lastFire = 62000
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e444)])
    ctl.trackedId = e444.id
    ctl.goalCell = { col: 12, row: 12 }
    ctl.stanceCell = { col: 12, row: 12 }
    ctl.stanceSelector.state.lastStrategy = 'south-intercept'
    // 旧口径：全敌人池做 crossWaitBest 能找到横穿路人 #524（旧代码因此原地持火冻结）
    expect(ctl.crossWaitBest(p, ctl.liveEnemies())).not.toBeNull()
    const sim = new Simulation(w, ctl)
    sim.tick()
    const held = ctl.getMoveDirection() === null && !ctl.isFiring()
    expect(held).toBe(false)
  })
})

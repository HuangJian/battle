/**
 * hard-s03-base-l3-t91-seed43895746 回放两问题回归（stage 2 Steel Fortress / hard / seed 43895746，满池 id=912）。
 *
 * ① t2170 / t2230：自由 HUNT 期间 tracking 目标为 southStrikeThreat 时，旧 `laneEntryGuard`
 *    被整段豁免，player 横向进入 #194 / #326 的纵向炮口火线交换伤害；且转身时引擎会先把
 *    垂直轴 snap 到 16 倍数，旧的线性火线预测漏掉 snap 后进入弹带。
 *    口径：SHOOT / 自由 HUNT 移动期间不进入敌车当前炮口火线，改走安全方向，等敌人经过侧击。
 *    修正（用户 2026-12-28）：自由 HUNT 且跟踪目标为 southStrikeThreat、目标开火频率低于
 *    player（基础射击间隔 fireCooldown 更长）且能安全切入时，允许进入目标火线但必须对齐弹道
 *    对枪（错开半格/不安全仍拦）；
 *    已在其火线内错开且即将对枪时先对齐禁火。
 * ② t2155：≥2 辆敌车朝下且沿当前列可顺畅进入下半区，player 却在上半区追 #150；
 *    口径：提前回到下半区据守，选可横向 shoot 南下敌车的位置，或与某敌车错开半格且有
 *    障碍物挡住敌火的位置做北向 shoot。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { RULES } from '../../src/config/rules'
import { GoalController } from '../../src/ai/rule'
import { GOAL_HUNT } from '../../src/ai/rule/contracts/types'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { tankCell } from '../../src/ai/rule/core/grid'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'
import {
  enemyLaneCoversBox,
  laneAlignDir,
  stepEntersEnemyFireLane,
  stepWouldBeHit,
} from '../../src/ai/rule/predict/threat'
import { driveImpl } from '../../src/ai/rule/exec/drive'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { LOWER_HALF_ROW } from '../../src/ai/rule/goals/goal-pickup'

function openArena(id = 9991): StageData {
  return {
    id,
    name: 's03-t91 regression arena',
    tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
    enemies: ['basic'],
  }
}

function makeOpenWorld(seed = 43895746): ReturnType<typeof seedWorld> {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.rules = { ...RULES.hard }
  w.difficultyKey = 'hard'
  w.loadStageData(openArena(), 0)
  clearArena(w)
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 16
  w.baseMaxHp = 120
  w.baseHp = 120
  w.frame = 2155
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 163
  p.maxHp = 263
  p.speed = 1.14
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 820
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return w
}

function huntToken(e: Tank) {
  const c = tankCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, false, c.col, c.row),
    trackId: e.id,
  }
}

function placeDownEnemy(
  w: ReturnType<typeof seedWorld>,
  col: number,
  row: number,
  x: number,
  y: number,
  hp: number,
  kind: 'basic' | 'armor' | 'power' = 'basic',
): Tank {
  const e = placeEnemy(w, col, row, kind, 'down')
  e.x = x
  e.y = y
  e.hp = hp
  e.vx = 0
  e.vy = e.speed
  e.moving = true
  e.spawnTimer = 0
  e.lastFire = -1_000_000
  return e
}

function convertProbeMap(rows: readonly string[]): string[] {
  return rows.map((line) => line.replace(/#/g, 'b').replace(/S/g, 's').replace(/B/g, 'E'))
}

/** t2155 动态地图（reports/replays/hard-s03-base-l3-t91-seed43895746.replay）。 */
const T2155_MAP = convertProbeMap([
  '.........#....##..........',
  '.........#....##..........',
  '..ffffff.#................',
  '..ffffff.#..........SSSSSS',
  '..ffffff..................',
  '..ffffff..................',
  'ffffffff......##....#####.',
  'ffffffff......##.....###..',
  'ffffffff.#................',
  'ffffffff.#................',
  'ffffffff..................',
  'ffffffff..................',
  '..ff........SSSSSS....ff..',
  '..ff........SSSSSS....ff..',
  '..................ffffffff',
  '......#...........ffffffff',
  '......###....####.ffffffff',
  '..................ffffffff',
  '..................ffffffff',
  '...........#..####ffffffff',
  '......S.......####ffffff..',
  '......S...........ffffff..',
  '......S...........ffffff..',
  '......S....####...ffffff..',
  'SS..##.....#BB#...#.......',
  'SS..##.....#BB#...#.......',
])

function makeT2155World(): ReturnType<typeof seedWorld> {
  const w = seedWorld(43895746)
  w.state = 'playing'
  w.rules = { ...RULES.hard }
  w.difficultyKey = 'hard'
  w.loadStageData(
    {
      id: 2002,
      name: 'Steel Fortress t2155 regression',
      tiles: T2155_MAP,
      enemies: ['basic'],
    },
    2,
  )
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 16
  w.baseMaxHp = 120
  w.baseHp = 120
  w.frame = 2155
  const p = w.player!
  p.x = 32
  p.y = 180.8
  p.dir = 'up'
  p.prevMoveDir = 'up'
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 163
  p.maxHp = 263
  p.speed = 1.14
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 820
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return w
}

describe('s03-t91 ①：SHOOT / 自由 HUNT 不进入敌车火线（含 ST tracking 与转向 snap）', () => {
  function makeLaneWorld(px: number, py: number): ReturnType<typeof seedWorld> {
    const w = makeOpenWorld(43895746)
    const p = w.player!
    p.x = px
    p.y = py
    p.dir = 'right'
    p.prevMoveDir = 'right'
    // #194 同几何：col4,row7 朝下；弹带 x=77..83。
    const lane = placeDownEnemy(w, 4, 7, 64, 112, 40)
    // 跟踪目标 #150：band 内 ST（southLanePriorityThreat + downLaneFiringThreat）。
    const tracked = placeDownEnemy(w, 10, 8, 160, 128, 40)
    expect(southStrikeThreat(w, tracked)).toBe(true)
    expect(enemyLaneCoversBox(w, lane, p.x, p.y, p.w, p.h)).toBe(false)
    expect(enemyLaneCoversBox(w, lane, p.x + 16, p.y, p.w, p.h)).toBe(true)
    return w
  }

  function makeDrive(w: ReturnType<typeof seedWorld>, tracked: Tank) {
    const p = w.player!
    const ctl = new GoalController(w, { replanEvery: 30, crossWait: false })
    ctl.setGoals([huntToken(tracked)])
    ctl.goalCell = { col: 10, row: 8 }
    ctl.stanceCell = { col: 10, row: 8 }
    ctl.path = ['right', 'right', 'right']
    ctl.lastCell = tankCell(p)
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.replanTimer = 25
    return ctl
  }

  it('t2170 同几何：tracking=ST 时自由 HUNT 路径右移进 #194 火线 ⇒ 改走安全方向（不向右）', () => {
    const w = makeLaneWorld(43.9, 176)
    const tracked = w.tanks.find((t) => t.id !== w.player!.id && t.x === 160)!
    const ctl = makeDrive(w, tracked)
    driveImpl(ctl, w.player!)
    expect(ctl.moveDir).not.toBe('right')
    expect(ctl.moveDir).toBe('left')
  })

  it('t2230 同几何：玩家 x=75.9,y=144 右移会进 #326 纵向火线 ⇒ 不向右（改走安全方向）', () => {
    const w = makeOpenWorld(43895746)
    const p = w.player!
    p.x = 75.9
    p.y = 144
    p.dir = 'right'
    p.prevMoveDir = 'right'
    const lane = placeDownEnemy(w, 6, 5, 96, 80, 250)
    const tracked = placeDownEnemy(w, 10, 0, 160, 0, 40)
    expect(southStrikeThreat(w, tracked)).toBe(true)
    expect(enemyLaneCoversBox(w, lane, p.x, p.y, p.w, p.h)).toBe(false)
    expect(enemyLaneCoversBox(w, lane, p.x + 16, p.y, p.w, p.h)).toBe(true)
    const ctl = makeDrive(w, tracked)
    driveImpl(ctl, p)
    expect(ctl.moveDir).not.toBe('right')
    expect(ctl.moveDir).toBe('left')
  })

  it('转向 snap：x=43.9 从横向转上/下会 snap 到 x=48 进入 #194 火线；左移安全', () => {
    const w = makeLaneWorld(43.9, 176)
    const p = w.player!
    // 左移一步不在 #194 弹带 x=77..83；转上/下 snap 到 x=48 后车身 [48..80] 会擦到弹带。
    expect(stepEntersEnemyFireLane(w, p, 'left', 28, null, true)).toBe(false)
    expect(stepEntersEnemyFireLane(w, p, 'up', 28, null, true)).toBe(true)
    expect(stepEntersEnemyFireLane(w, p, 'down', 28, null, true)).toBe(true)
    // 落点实际按引擎 snap 后判定：up/down 从 x43.9 出发会落在 x48。
    const snappedX = Math.round(p.x / CELL) * CELL
    expect(snappedX).toBe(48)
    expect(
      enemyLaneCoversBox(
        w,
        w.tanks.find((t) => t.x === 64)!,
        snappedX,
        p.y,
        p.w,
        p.h,
      ),
    ).toBe(true)
  })
})

describe('s03-t91 ①b：自由 HUNT tracking ST 的开火频率不慢于玩家时对齐对枪（修正口径 2026-12-28）', () => {
  function makeStDuelWorld(row: number, kind: 'basic' | 'power', readyNow: boolean) {
    const w = makeOpenWorld(43895746)
    const p = w.player!
    p.x = 72
    p.y = 176
    p.dir = 'right'
    p.prevMoveDir = 'right'
    const target = placeDownEnemy(w, 6, row, 96, row * CELL, kind === 'power' ? 250 : 40, kind)
    target.lastFire = readyNow ? -1_000_000 : w.frame * TICK_MS
    if (readyNow && target.aiState) target.aiState.fireTimer = 0
    return { w, p, target }
  }

  function makeDrive(
    w: ReturnType<typeof seedWorld>,
    target: Tank,
    path: Array<'up' | 'down' | 'left' | 'right'>,
  ) {
    const p = w.player!
    const ctl = new GoalController(w, { replanEvery: 30, crossWait: false })
    ctl.setGoals([huntToken(target)])
    ctl.goalCell = { col: 6, row: 2 }
    ctl.stanceCell = { col: 6, row: 2 }
    ctl.path = path
    ctl.lastCell = tankCell(p)
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.replanTimer = 25
    // 隔离火线守门本身：强制常规 HUNT 站位（避免 selectStance 在近列 ST 时切到豁免守门的
    // south-backstab，t2170 实况站位为 pick-stance）。
    ctl.stanceSelector.state.lastStrategy = 'pick-stance'
    return ctl
  }

  it('目标开火频率低于玩家 + 安全切入 + 朝对齐方向 ⇒ 允许进入目标火线（不阻断对齐机动）', () => {
    const { w, p, target } = makeStDuelWorld(2, 'basic', false)
    expect(southStrikeThreat(w, target)).toBe(true)
    expect(target.fireCooldown).toBeGreaterThan(p.fireCooldown)
    expect(enemyLaneCoversBox(w, target, p.x, p.y, p.w, p.h)).toBe(false)
    expect(enemyLaneCoversBox(w, target, p.x + 16, p.y, p.w, p.h)).toBe(true)
    expect(laneAlignDir(p, target)).toBe('right')
    expect(stepWouldBeHit(w, p, 'right')).toBe(false)
    expect(stepEntersEnemyFireLane(w, p, 'right', 28, target)).toBe(false)
    const ctl = makeDrive(w, target, ['right', 'right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('right')
  })

  it('目标开火频率低于玩家但切入方向不朝对齐（错开半格）⇒ 不进入目标火线', () => {
    const { w, p, target } = makeStDuelWorld(2, 'basic', false)
    // 上移会把 x snap 到 80：与目标列 x=96 错开 16px，仍是错位弹带换血。
    expect(stepEntersEnemyFireLane(w, p, 'up', 28, target, true)).toBe(true)
    const ctl = makeDrive(w, target, ['up'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).not.toBe('up')
  })

  it('目标开火频率不低于玩家（power）⇒ 不允许进入目标火线', () => {
    const { w, p, target } = makeStDuelWorld(2, 'power', false)
    expect(southStrikeThreat(w, target)).toBe(true)
    expect(target.fireCooldown).toBeLessThan(p.fireCooldown)
    expect(stepEntersEnemyFireLane(w, p, 'right', 28, null)).toBe(true)
    const ctl = makeDrive(w, target, ['right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).not.toBe('right')
  })

  it('目标开火频率低于玩家但切入会被击中（不安全）⇒ 不进入目标火线', () => {
    const { w, p, target } = makeStDuelWorld(4, 'basic', true)
    expect(target.fireCooldown).toBeGreaterThan(p.fireCooldown)
    expect(stepWouldBeHit(w, p, 'right')).toBe(true)
    const ctl = makeDrive(w, target, ['right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).not.toBe('right')
  })

  it('判据是开火频率不是伤害：目标伤害更高但开火更慢 ⇒ 允许对齐切入', () => {
    const { w, p, target } = makeStDuelWorld(2, 'basic', false)
    target.damage = p.damage + 60
    expect(target.fireCooldown).toBeGreaterThan(p.fireCooldown)
    expect(stepEntersEnemyFireLane(w, p, 'right', 28, target)).toBe(false)
    const ctl = makeDrive(w, target, ['right', 'right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('right')
  })

  it('判据是开火频率不是伤害：目标伤害更低但开火更快 ⇒ 不进入目标火线', () => {
    const { w, p, target } = makeStDuelWorld(2, 'basic', false)
    target.damage = p.damage - 60
    target.fireCooldown = p.fireCooldown - 100
    expect(target.fireCooldown).toBeLessThan(p.fireCooldown)
    expect(stepEntersEnemyFireLane(w, p, 'right', 28, null)).toBe(true)
    const ctl = makeDrive(w, target, ['right', 'right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).not.toBe('right')
  })

  it('开火频率相同（基础间隔相等）⇒ 不慢于玩家，允许对齐切入', () => {
    const { w, p, target } = makeStDuelWorld(2, 'basic', false)
    target.fireCooldown = p.fireCooldown
    expect(stepEntersEnemyFireLane(w, p, 'right', 28, target)).toBe(false)
    const ctl = makeDrive(w, target, ['right', 'right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('right')
  })

  it('已在目标火线内但弹道错开 16px ⇒ 先对齐弹道再对枪，不隔着错位弹带开火', () => {
    const { w, p, target } = makeStDuelWorld(2, 'basic', true)
    p.x = 80
    p.dir = 'up'
    p.prevMoveDir = 'up'
    // 玩家足迹 [80..112] 已压在目标下行弹带 x=109..115 上，但与目标列 x=96 错开 16px。
    expect(enemyLaneCoversBox(w, target, p.x, p.y, p.w, p.h)).toBe(true)
    expect(laneAlignDir(p, target)).toBe('right')
    const ctl = makeDrive(w, target, ['up'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('right')
    expect(ctl.firing).toBe(false)
  })
})

describe('s03-t91 ②：≥2 辆南下可顺畅进入下半区 ⇒ 提前占下半区据守位', () => {
  it('t2155 同图同拍：四辆南下可入下半区，HUNT #150 时站位必须落在下半区（横向 shoot 位）', () => {
    const w = makeT2155World()
    const e150 = placeDownEnemy(w, 10, 2, 160, 39.1, 40)
    placeDownEnemy(w, 4, 6, 64, 99.7, 40)
    placeDownEnemy(w, 18, 7, 288, 112.1, 250)
    placeDownEnemy(w, 6, 0, 96, 3.9, 250)
    expect(southStrikeThreat(w, e150)).toBe(true)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([huntToken(e150)])
    const cell = ctl.goalCell
    expect(cell).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('lower-half-guard')
    // 2×2 足迹左上格 row=12 ⇒ 中心行 13 = 下半区起始行。
    expect(cell!.row + 1).toBeGreaterThanOrEqual(LOWER_HALF_ROW)
    // 该格选在西南侧横向射界：可横向打到 #194/#326/#150 三辆南下车的行 12/13。
    expect(cell!).toEqual({ col: 2, row: 12 })
  })

  it('北向 fallback：无横向射界时选错开半格 + 障碍挡敌火的南侧北向 shoot 位', () => {
    const w = makeOpenWorld(43895747)
    // 钢墙围出竖井：open cols3..5 rows0..20；走廊 rows11..12 cols3..10；玩家室 cols9..11 rows7..12。
    // row14 col5 砖挡敌车纵向弹带（x=77..83），玩家在 col3 的向上弹带（x=61..67）可擦中敌车右半边。
    const lines = Array.from({ length: GRID }, () => Array.from({ length: GRID }, () => 's'))
    for (let r = 0; r <= 20; r++) {
      for (let c = 3; c <= 5; c++) lines[r]![c] = '.'
    }
    for (let r = 11; r <= 12; r++) {
      for (let c = 3; c <= 10; c++) lines[r]![c] = '.'
    }
    for (let r = 7; r <= 12; r++) {
      for (let c = 9; c <= 11; c++) lines[r]![c] = '.'
    }
    lines[14]![5] = 'b'
    for (const r of [24, 25]) {
      lines[r]![12] = 'E'
      lines[r]![13] = 'E'
    }
    w.loadStageData(
      {
        id: 9992,
        name: 's03-t91 north fallback shaft',
        tiles: lines.map((row) => row.join('')),
        enemies: ['basic'],
      },
      0,
    )
    w.spawnQueue = []
    w.tanks = []
    w.bullets = []
    w.powerUps = []
    w.baseMaxHp = 120
    w.baseHp = 120
    w.frame = 2155
    const p = w.player!
    p.x = 9 * CELL
    p.y = 11 * CELL
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.spawnTimer = 0
    p.shieldTimer = 0
    p.speed = 1.14
    p.bulletSpeed = 4.2
    p.damage = 105
    p.nextFireInterval = 820
    p.lastFire = -1_000_000
    p.lastTurnMs = -1_000_000
    p.vx = 0
    p.vy = 0
    p.moving = false
    const front = placeDownEnemy(w, 4, 6, 64, 96, 250)
    const rear = placeDownEnemy(w, 4, 2, 64, 32, 40)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([huntToken(front)])
    const cell = ctl.goalCell
    expect(cell).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('lower-half-guard')
    expect(cell!.row + 1).toBeGreaterThanOrEqual(LOWER_HALF_ROW)
    expect(cell!.col).toBe(3)
    const x = cell!.col * CELL
    const y = cell!.row * CELL
    // 与敌车错开半格（16px > CELL/2）：向上能命中，敌向下弹带被 (5,14) 砖挡住。
    expect(Math.abs(x + CELL - (front.x + front.w / 2))).toBeGreaterThan(CELL / 2)
    expect(enemyLaneCoversBox(w, front, x, y, CELL * 2, CELL * 2)).toBe(false)
    expect(
      predictHitTickAt(w, x, y, p.w, p.h, p.bulletSpeed, front, 'up', false, 0, 0, front.vy),
    ).toBeGreaterThanOrEqual(0)
    // 只数“可顺畅进入下半区”的南下敌车：两辆都在同一竖井且可达 row12，满足 ≥2。
    expect(rear.alive).toBe(true)
  })

  it('负例：仅 1 辆可顺畅进入下半区（另一辆被钢墙挡住）⇒ 不触发下半区据守', () => {
    const w = makeOpenWorld(43895748)
    const p = w.player!
    p.x = 10 * CELL
    p.y = 8 * CELL
    p.dir = 'up'
    const clear = placeDownEnemy(w, 4, 2, 64, 32, 250)
    placeDownEnemy(w, 16, 2, 256, 32, 250)
    // col16 竖井 row10-11 钢墙挡住第二辆南下通路。
    for (const c of [16, 17]) {
      w.tileMap.grid[10]![c] = 'steel'
      w.tileMap.grid[11]![c] = 'steel'
    }
    w.tileMap.rebuildBaseCache()
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([huntToken(clear)])
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('lower-half-guard')
  })
})

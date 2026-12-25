/**
 * g196-t2000-rule-takeoff 录像回归（2026-12-20 用户口径）：
 *   ① 0:02 原地发呆：玩家贴在底边（y=367.2，炮口带压着 row 24 自家基地）朝上，
 *      本可北上半格对齐到 row 22 后向东打装甲车 27039，却原地发呆两秒。两个机制 bug：
 *      · `driveImpl` 像素对齐只认「目标基本静止」（`alignTargetStill`）——目标在动但
 *        2×2 足迹已覆盖站位格（`coversStanceA`）、连续无解 ≥20 拍、目标与站位格同行/同列
 *        （`sameLaneCell`）、且对齐后能让某方向脱离自家基地弹道（`clearsOwnBaseLine`）时
 *        也允许对齐（满池验证：放宽到任意移动目标会掉 17–21 胜）；
 *      · `alignedShotExists` 用对齐**前**的玩家位置判 `baseInLine` ⇒ right 被误判成
 *        打自家基地（对齐到 row 22 后弹带只覆盖 row 22/23，并不碰 base），对齐验证恒 false；
 *        假想车体只在上述移动目标放宽路径启用（`alignedGhost=true`），静止目标旧口径不变。
 *   ② 0:10 南下回防振荡：南下直击威胁在追（`southNoTurn`），但旧口径只在
 *      `playerEnemyDist >= 20` 时生效；回防策略（`bottom-row-priority` 等）下距离 < 20
 *      且基地已受损（baseHp ≤70）也要生效，且低概率 `frozen` 兜底枪（无匀速解）不得为它
 *      转头离开回防路线（旧版 `dir !== player.dir` 门挂在 dir 循环顶部，既没覆盖 frozen 兜底，
 *      还会误杀真实提前量解）；真实提前量解（`live>=0`）仍可转头开火；远距追击
 *      （≥20）保持旧契约：任何方向都不为其它无基地威胁车转头。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { baseInLine, centerCell, tankCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { alignedShotExists, tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { drive } from '../../src/ai/rule/exec/drive'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9961, name: 'g196 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 196): World {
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
  world.baseHp = 34
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.nextFireInterval = 400
  p.lastFire = -9999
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

describe('g196 0:02 对齐开火（alignedShotExists 用对齐后假想车体判 baseInLine）', () => {
  it('玩家贴底边 y=367.2 朝上：right 旧口径误判打自家基地，对齐后 ghost 不压 base ⇒ 对齐验证通过', () => {
    const w = makeWorld()
    const p = w.player!
    // g196 k=100 几何：玩家 x=128（col 8）、y=22.95*16=367.2，朝上。
    p.x = 128
    p.y = 367.2
    p.dir = 'up'
    // 27039 装甲车在 row 22 向东行驶（k=102 时 x≈12.69*16）。
    const e = placeEnemy(w, 12, 22, 'armor', 'right')
    e.x = 12.3 * 16
    e.vx = 1
    e.vy = 0
    e.moving = true
    const ctl = new GoalController(w)

    // 旧口径：对齐前玩家弹带（row 23..24）扫到 row 24 基地格 ⇒ right 被跳过。
    expect(baseInLine(w, p, 'right')).toBe(true)
    // 新口径：对齐到 row 22 后（y=352）弹带只覆盖 row 22/23，不碰基地。
    const ghost = { x: p.x, y: 22 * CELL, w: p.w, h: p.h, id: p.id } as Tank
    expect(baseInLine(w, ghost, 'right')).toBe(false)
    // 移动目标放宽路径（alignedGhost=true）：对齐验证通过（旧版用对齐前位置 ⇒ 恒 false ⇒ 原地发呆）。
    expect(alignedShotExists(ctl, p, e, 'up', true)).toBe(true)
    // 静止目标旧路径保持旧口径（不启用假想车体），避免改变既有对齐判定。
    expect(alignedShotExists(ctl, p, e, 'up')).toBe(false)
  })
})

describe('g196 0:02 发呆（driveImpl 像素对齐：足迹覆盖站位格时移动目标也允许对齐）', () => {
  function alignSetup(opts: { stance?: { col: number; row: number } } = {}) {
    const w = makeWorld()
    const p = w.player!
    p.x = 128
    p.y = 367.2
    p.dir = 'up'
    p.speed = 1
    const e = placeEnemy(w, 12, 22, 'armor', 'right')
    e.x = 12.3 * 16
    e.vx = 1
    e.vy = 0
    e.moving = true
    const ctl = new GoalController(w, { huntPixelAlign: true })
    ctl.setGoals([huntToken(e)])
    ctl.goalCell = centerCell(e)
    ctl.path = []
    ctl.replanTimer = 999
    ctl.lastCell = tankCell(p)
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    // g196 k=100：连续无解 43 拍（tryDirectFire 每拍累加）；夹具给 42，drive 内再 +1。
    ctl.noSolRun = 42
    ctl.alignRun = 0
    ctl.stanceCell = opts.stance ?? { col: 8, row: 22 }
    return { w, p, e, ctl }
  }

  it('目标在动（|v|>0.3）但 2×2 足迹已覆盖站位格 (8,22) ⇒ 朝站位格 1px 对齐一步（up）', () => {
    const { p, ctl } = alignSetup()
    expect(Math.hypot(p.x - 8 * CELL, p.y - 22 * CELL)).toBeGreaterThan(4)
    const out = drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(1)
    expect(ctl.alignRun).toBe(1)
    expect(ctl.moveDir).toBe('up')
    expect(out.dir).toBe('up')
  })

  it('站位格未被足迹覆盖（不在脚下）且目标在动 ⇒ 仍不对齐（不放宽为「任意移动目标都对位」）', () => {
    const { p, ctl } = alignSetup({ stance: { col: 20, row: 5 } })
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
    expect(ctl.alignRun).toBe(0)
  })

  it('目标在动 + 足迹覆盖站位格但连续无解 <20 拍 ⇒ 不对齐（普通追击不钉住目标）', () => {
    const { p, ctl } = alignSetup()
    ctl.noSolRun = 6
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
    expect(ctl.alignRun).toBe(0)
  })

  it('目标与站位格既不同行也不同列（不同车道）⇒ 不对齐（sameLaneCell 收窄）', () => {
    const { w, p, ctl } = alignSetup()
    // 把目标挪到 row 10（站位格 (8,22) 与目标 (12,10) 不同行不同列）。
    const e = w.allTanks.find((t) => t.id === ctl.trackedId)!
    e.x = 12 * CELL
    e.y = 10 * CELL
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
    expect(ctl.alignRun).toBe(0)
  })
})

describe('g196 0:10 南下回防（southNoTurn：回防策略生效 + frozen 兜底枪不转头）', () => {
  function southSetup(opts: { farRow?: number; farDir?: 'right' | 'down' } = {}) {
    const w = makeWorld()
    const p = w.player!
    p.x = 8 * CELL
    p.y = 22 * CELL
    p.dir = 'left'
    // 跟踪目标：power 在 (6,16) 南下直击（southLanePriorityThreat=true），距玩家 < 20。
    const tr = placeEnemy(w, 6, 16, 'power', 'down')
    tr.vx = 0
    tr.vy = tr.speed
    tr.moving = true
    // 非跟踪敌车：远处 basic，不在基地威胁里（isDefendThreat=false）。
    const farDir = opts.farDir ?? 'right'
    const far = placeEnemy(w, 8, opts.farRow ?? 2, 'basic', farDir)
    far.vx = farDir === 'right' ? far.speed : 0
    far.vy = farDir === 'down' ? far.speed : 0
    far.moving = true
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(tr)])
    return { w, p, tr, far, ctl }
  }

  it('回防策略（bottom-row-priority）+ 距离 < 20：对非跟踪车只有 frozen 兜底枪（0.3）⇒ 不转头开火', () => {
    const { p, tr, ctl } = southSetup()
    expect(ctl.playerEnemyDist(p, tr)).toBeLessThan(20)
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-priority'
    // 旧口径 noTurn=false ⇒ 会转头朝北打 0.3 概率兜底枪（g196 k=633 振荡来源）。
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
    expect(ctl.moveDir).toBeNull()
  })

  it('对照：非回防策略（sticky）且距离 < 20 ⇒ 旧口径仍允许转头开这一枪（确认上面门来自 southReturnStrat）', () => {
    const { p, ctl } = southSetup()
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.fireAimDir).toBe('up')
    expect(ctl.moveDir).toBe('up')
  })

  it('真实提前量解（live>=0）：即使回防策略生效，仍可转头开火（不误杀）', () => {
    const { p, ctl } = southSetup({ farRow: 8, farDir: 'down' })
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-priority'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.fireAimDir).toBe('up')
    expect(ctl.moveDir).toBe('up')
  })

  it('基地满血（baseHp=120）：回防策略下不禁 frozen 兜底枪（血量门收窄，满池验证）', () => {
    const { w, p, ctl } = southSetup()
    w.baseHp = 120
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-priority'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.fireAimDir).toBe('up')
  })
})

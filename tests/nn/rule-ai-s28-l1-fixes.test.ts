/**
 * hard-s28-base-l1-t53-seed43895761.replay 四问题回归（stage 27 Thicket / seed 43895761）。
 *
 * ① t351 暴露炮口下不闪避：`muzzlePocketEscapeDir` 轴向过滤反了（纵向炮口应横向找安全口袋），
 *    且到口袋后的护栏只认热炮口，不认敌车刚开火后仍在飞的弹带。
 * ② t516 追击 southStrikeThreat 转向必空枪：HUNT 跟踪目标 + 无匀速解 + frozen 不安全时跳过。
 * ③ t1710 冰面转向过早错开半格：`planBaseIntercept` 像素级对齐弹带（滑到最近重叠像素点，
 *    命中前留一拍开火对消）。
 * ④ t2938 北面南下威胁下横向摇摆：有在飞弹可横向切出时规则 4 对齐不得抢占闪避；无闪躲位置时
 *    `planDuelShotCancel` 给出对枪对消计划，由 controller 保持弹带等待/到点开火。
 *
 * 满池 2100（--seed0 43895720，基线 1855）：P1+P2+P3+P4C = **1871（+16）**。
 * 消融：P1 1863 / P2 1861 / P3 1855 / 旧宽口径 P4 1848 / 全旧 1843 / P4C 无闪避门修复前 1858。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, seedWorld } from '../helpers'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell } from '../../src/ai/rule/core/grid'
import { planBaseIntercept } from '../../src/ai/rule/core/base-intercept'
import { planDuelShotCancel } from '../../src/ai/rule/core/bullet-intercept'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { existingBulletWouldHitStep } from '../../src/ai/rule/predict/threat'
import { muzzlePocketEscapeDir } from '../../src/ai/rule/predict/duel-timing'
import { baseInterceptProposal } from '../../src/ai/rule/survival/base-intercept'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  SURVIVAL_REASON,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { TURN_HOLD_TICKS } from '../../src/ai/rule/contracts/tuning'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: 's28-l1 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895761): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(9921), 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.bullets = []
  world.powerUps = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 263
  p.maxHp = 263
  p.speed = 1.08
  p.bulletSpeed = 4
  p.damage = 105
  p.nextFireInterval = 825
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return world
}

function makeConfig(): SurvivalContext['config'] {
  return {
    baseIntercept: false,
    baseSeal: false,
    baseSealCells: 6,
    baseSealRing: 0,
    baseSealNear: 0,
    baseSealMaxRun: 0,
    huntEvade: true,
    huntEvadeClearance: 32,
    huntEvadeMinTicks: 8,
    huntEvadeMuzzle: true,
    huntEvadeMuzzleReady: 6,
    huntEvadeMuzzleCd: 45,
    huntEvadeMuzzleMode: 'any',
    huntEvadeMuzzleMinDist: 0,
    huntEvadeMuzzleCells: 8,
    huntEvadeMuzzleHold: 4,
    huntIceCommit: true,
    dodge: false,
    baseFlatFace: 0,
  } as SurvivalContext['config']
}

function makeCtx(over: Partial<SurvivalContext> = {}): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: { col: 12, row: 19 },
    stanceCell: null,
    goalType: GOAL_HUNT,
    goalTargetKind: 2,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: false,
    config: makeConfig(),
    state: emptySurvivalState(),
    ...over,
  }
}

function runEvade(world: World, baseDir: Direction | null, ctx: SurvivalContext): MoveProposal {
  const out: MoveProposal = {
    source: 'evade',
    triggered: false,
    dir: null,
    priority: 20,
    gate: 'force',
    holdTicks: TURN_HOLD_TICKS,
    replan: false,
    cancelFire: false,
  }
  evadeProposal(out, world, world.player!, { dir: baseDir, moveSrc: 'drive' }, ctx)
  return out
}

function huntToken(enemy: ReturnType<typeof placeEnemy>) {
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

// ---------------------------------------------------------------- ① P1 炮口口袋

describe('s28-l1 ①：暴露炮口下逃到 0 覆盖口袋 + 回踩护栏', () => {
  it('纵向炮口（朝下）只允许沿横向（left/right）逃出炮口弹带，不沿弹带轴躲', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 6, 6, 'basic', 'down')
    e.x = 96
    e.y = 96
    e.vx = 0
    e.vy = 0
    const p = w.player!
    p.x = 96
    p.y = 192
    const dir = muzzlePocketEscapeDir(w, p, 8, 80, () => true)
    expect(dir === 'left' || dir === 'right').toBe(true)
  })

  it('HUNT 触发时按住脱离方向到 0 覆盖，clearHeld=true；到口袋后阻止走回热炮口弹带', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 96
    p.y = 192
    const e = placeEnemy(w, 6, 6, 'basic', 'down')
    e.x = 96
    e.y = 96
    e.lastFire = w.frame * TICK_MS - 2000 // 就绪（热炮口）
    const ctx = makeCtx()
    const first = runEvade(w, 'down', ctx)
    expect(first.triggered).toBe(true)
    expect(first.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
    expect(first.dir === 'left' || first.dir === 'right').toBe(true)
    expect(first.clearHeld).toBe(true)
    expect(ctx.state.muzzleEvadeDir).toBe(first.dir)
    expect(ctx.state.muzzleSafeUntil).toBeGreaterThan(w.frame)

    // 进入左侧 0 覆盖口袋（x=64，车体 [64,96] 远离弹带 [109,115]），drive 想走回 right。
    p.x = 64
    w.frame += 1
    const guard = runEvade(w, 'right', ctx)
    expect(guard.triggered).toBe(true)
    expect(guard.dir).toBeNull()
    expect(guard.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
  })

  it('敌车刚开火冷却重置（hot 失效）但弹带里已有在飞弹：护栏仍拦住回踩', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 64 // 车体 [64,96] 远离弹带 [109,115]：原地安全，向右一步进入弹带
    p.y = 192
    // 左侧贴墙：evadeDir 的远离侧（left）不可走且 noInward 不回退 right ⇒ 只剩 P1 护栏。
    for (const r of [12, 13]) w.tileMap.set(3, r, 'brick')
    const e = placeEnemy(w, 6, 6, 'basic', 'down')
    e.x = 96
    e.y = 96
    e.lastFire = w.frame * TICK_MS // 刚开火 ⇒ 下一发很远，热炮口为 0
    w.bullets.push(makeBullet({ x: 109, y: 130, dir: 'down', speed: 4, alive: true }))
    const ctx = makeCtx()
    ctx.state.muzzleSafeUntil = w.frame + 45
    expect(existingBulletWouldHitStep(w, p, 'right', 20)).toBe(true)
    const out = runEvade(w, 'right', ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir).toBeNull()
    expect(out.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
  })
})

// ---------------------------------------------------------------- ② P2 必空枪

describe('s28-l1 ②：追击 southStrikeThreat 无拦截解时不浪费时机', () => {
  it('跟踪南下目标、仅 frozen 兜底且 frozenSafe=false/live<0 ⇒ tryDirectFire 不开空枪', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 32
    p.y = 256
    p.dir = 'right'
    const e = placeEnemy(w, 16, 16, 'basic', 'down')
    e.x = 256
    e.y = 256
    e.dir = 'down'
    e.speed = 1.04
    e.vx = 0
    e.vy = e.speed
    e.moving = true
    expect(southStrikeThreat(w, e)).toBe(true)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
  })

  it('对照：目标同样南下但不属于 southStrikeThreat 时，frozen 兜底仍可开火', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 288
    p.y = 64
    p.dir = 'left'
    const e = placeEnemy(w, 3, 4, 'basic', 'down')
    e.x = 48
    e.y = 64
    e.dir = 'down'
    e.speed = 1.04
    e.vx = 0
    e.vy = e.speed
    e.moving = true
    expect(southStrikeThreat(w, e)).toBe(false)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
  })
})

// ---------------------------------------------------------------- ③ P3 像素对齐

describe('s28-l1 ③：冰面/像素级弹带对齐（不提前错开半格）', () => {
  function baseSetup(): { w: World; p: World['player'] } {
    const w = makeWorld()
    const p = w.player!
    p.x = 189.329
    p.y = 304
    p.speed = 1.08
    p.dir = 'right'
    w.bullets.push(makeBullet({ x: 221, y: 240, dir: 'down', speed: 4, alive: true }))
    return { w, p }
  }

  it('已在弹道路径上但错开半格：pixelAlignPlan 滑到弹带重叠 ≥0.2px 的最近像素点', () => {
    const { w, p } = baseSetup()
    const plan = planBaseIntercept(w, p!)
    expect(plan).not.toBeNull()
    expect(plan!.faceDir).toBe('up')
    expect(plan!.alignedNow).toBe(false)
    expect(plan!.pixelAlign).toBe(true)
    expect(plan!.pixelX).toBeCloseTo(202.2, 2)
    expect(plan!.pixelY).toBeCloseTo(304, 2)
    // survival 层按像素落点选 right 方向滑行（而非无解硬扛）
    const out: MoveProposal = {
      source: 'base-intercept',
      triggered: false,
      dir: null,
      priority: 45,
      gate: 'force',
      holdTicks: TURN_HOLD_TICKS,
      replan: false,
      cancelFire: false,
    }
    baseInterceptProposal(
      out,
      w,
      p!,
      { dir: null, moveSrc: '' },
      makeCtx({
        config: { ...makeConfig(), baseIntercept: true },
      }),
    )
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('right')
  })

  it('滑到像素重叠点后：alignedNow=true / arrived=true（controller 可立即转向开火对消）', () => {
    const { w, p } = baseSetup()
    p!.x = 202.3
    const plan = planBaseIntercept(w, p!)
    expect(plan).not.toBeNull()
    expect(plan!.pixelAlign).toBe(false)
    expect(plan!.alignedNow).toBe(true)
    expect(plan!.arrived).toBe(true)
    expect(plan!.alignedNow).toBe(true)
  })

  it('冰面滑行朝对齐方向（全速且朝向一致）同样给出像素对齐；反向滑行不给（避免把减速估成瞬时）', () => {
    const { w, p } = baseSetup()
    for (const c of [11, 12, 13]) {
      w.tileMap.set(c, 19, 'ice')
      w.tileMap.set(c, 20, 'ice')
    }
    p!.vx = p!.speed * 1.08
    p!.vy = 0
    expect(planBaseIntercept(w, p!)?.pixelAlign).toBe(true)
    p!.vx = -p!.speed
    p!.dir = 'left'
    expect(planBaseIntercept(w, p!)?.pixelAlign ?? false).toBe(false)
  })
})

// ---------------------------------------------------------------- ④ P4 对枪对消

describe('s28-l1 ④：无闪躲位置时对齐对枪；有闪避时规则 4 让位闪避', () => {
  it('横向切出可行的在飞弹：planDuelShotCancel 返回 null（交给 evade，不冻结横移）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 160
    p.y = 160
    p.dir = 'left'
    p.prevMoveDir = 'up'
    p.lastTurnMs = -1_000_000
    w.bullets.push(makeBullet({ x: 80, y: 173, dir: 'right', speed: 4, alive: true }))
    expect(planDuelShotCancel(w, p)).toBeNull()
  })

  it('横向切不出（上下被砖堵住）：给出等冷却/到点开火对消计划', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 160
    p.y = 160
    p.dir = 'left'
    p.prevMoveDir = 'up'
    p.lastTurnMs = -1_000_000
    for (const c of [10, 11]) {
      w.tileMap.set(c, 9, 'brick')
      w.tileMap.set(c, 12, 'brick')
    }
    w.bullets.push(makeBullet({ x: 80, y: 173, dir: 'right', speed: 4, alive: true }))
    const plan = planDuelShotCancel(w, p)
    expect(plan).not.toBeNull()
    expect(plan!.faceDir).toBe('left')
    expect(plan!.fireInTicks).toBe(0)
    expect(plan!.cancelAfter).toBeGreaterThan(0)
    expect(plan!.cancelAfter).toBeLessThan(plan!.hitTick)
  })

  it('有在飞弹可横向切出时：规则 4 横向对齐不得抢占闪避（t2965 横摆根因）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 96
    p.y = 160
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.lastTurnMs = -1_000_000
    // 单辆非 power 敌车朝下压低玩家，且列偏移 4px ⇒ rule4 会把车往 right 对齐。
    const e = placeEnemy(w, 6, 2, 'basic', 'down')
    e.x = 100
    e.y = 32
    e.lastFire = w.frame * TICK_MS - 2000
    // 水平在飞弹从左侧飞来：off=-6 ⇒ 可横向切出方向 = up（与 rule4 的 right 相反）。
    w.bullets.push(makeBullet({ x: 30, y: 179, dir: 'right', speed: 4, alive: true }))
    const out = runEvade(w, null, makeCtx({ standingAtGoal: true }))
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('up')
    expect(out.reasonCode).toBe(SURVIVAL_REASON.EVADE)
  })
})

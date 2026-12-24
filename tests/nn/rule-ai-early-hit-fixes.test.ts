/**
 * 前 800 ticks 受击规则的逻辑修复回归（2026-12-24，满池 2100 局取证驱动）：
 *  ① 横移躲避判定用像素级物理可走（`pixelMoveBlocked(…, 2)` 含砖 + `turnWillCommit`），不被
 *     16px 整格 `stepStatus === 'free'` 误杀只剩 2–4px 就能清出的弹带；
 *  ② `evadeDir` 的 `noInward`：远离弹心侧走不了时不回退到朝弹心侧（避免把车拉深进弹带）；
 *     底层 `evadeDir` 缺省仍保留原 `second` 契约（`goal-evade.test.ts` ②）；
 *  ③ `planPlayerBulletIntercept` 的横向切出 `lateralEscapeFeasible` 同样用含砖像素级可走判定，
 *     避免误判切不出来而在 `g100` 门压掉本可生效的躲避；
 *  ④ 站定原地会被在飞弹命中（`stayHit`）、本拍冷却就绪且转向可提交时，即使
 *     `committedMoveDir === null` 也执行 `applyPlayerBulletIntercept` 转向开枪对消；
 *  ⑤ 同上但开火冷却未就绪时不做本项无效对消接管（守窄门）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makeBullet, positionPlayer, seedWorld } from '../helpers'
import { pixelMoveBlocked, stepStatus } from '../../src/ai/rule/core/grid'
import { planPlayerBulletIntercept } from '../../src/ai/rule/core/bullet-intercept'
import { evadeDir } from '../../src/ai/rule/predict/threat'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { GOAL_HUNT, GOAL_NAVIGATE, GoalController } from '../../src/ai/rule'
import { TURN_HOLD_TICKS } from '../../src/ai/rule/contracts/tuning'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9951, name: 'early hit fix arena', tiles, enemies: ['basic'] }
}

function makeWorld(frame = 200): World {
  const world = seedWorld(24)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.frame = frame
  world.spawnQueue = []
  world.tanks = []
  world.bullets = []
  world.powerUps = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.vx = 0
  p.vy = 0
  p.moving = false
  p.hp = 263
  p.lastFire = -100_000
  p.nextFireInterval = 800
  p.bulletSpeed = 6
  p.lastTurnMs = 0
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
    goalCell: { col: 16, row: 12 },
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

function runEvade(
  world: World,
  baseDir: 'up' | 'down' | 'left' | 'right' | null,
  ctx: SurvivalContext,
): MoveProposal {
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

function standstillController(w: World): GoalController {
  const ctl = new GoalController(w, {
    huntEvade: false,
    baseIntercept: false,
    dodge: false,
    threatStep: false,
    safeEntry: false,
  } as never)
  ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 10 + 12 * 16 }])
  // 强制 drive 本拍草稿为站定（dir=null），精确复现 `committedMoveDir === null` 前提。
  const mutable = ctl as unknown as { currentBaseMove: () => { dir: null; moveSrc: string } }
  mutable.currentBaseMove = () => {
    const inner = ctl as unknown as { draftGateActive: boolean; draftGateDir: unknown }
    inner.draftGateActive = false
    inner.draftGateDir = null
    return { dir: null, moveSrc: 'drive' }
  }
  return ctl
}

describe('前 800 拍受击规则逻辑回归（满池验证保留项）', () => {
  it('① 距脱离弹带只差几像素、16px 外有砖：像素物理可走 ⇒ 横移躲避判 `down`，不被整格探测挡掉', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 80
    p.y = 49
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.speed = 1.6
    // 第 6 行（y∈[96,112)）铺砖：像素移动 2px 完全无阻挡，16px 整格 stepStatus 却判 brick。
    for (let c = 4; c <= 8; c++) w.tileMap.set(c, 6, 'brick')
    expect(stepStatus(w, p, 'down')).not.toBe('free')
    expect(pixelMoveBlocked(w, p, 'down', 2)).toBe(false)
    // 砖同样物理挡车：贴近砖顶边（y=64，盒底 95）再往下挪 2px 会进砖 ⇒ pixelMoveBlocked 必须为 true。
    p.y = 64
    expect(pixelMoveBlocked(w, p, 'down', 2)).toBe(true)
    p.y = 49
    // 水平弹沿 y=45..51 向左飞：玩家中心 y=65，弹中心 y=48 ⇒ off=+17，往 down 挪几像素即出重叠。
    w.bullets.push(makeBullet({ x: 150, y: 45, dir: 'left', speed: 4, alive: true }))

    const out = runEvade(w, 'up', makeCtx({ standingAtGoal: false }))
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('down')
  })

  it('② 远离弹心侧像素不可走时不横穿弹心：`evadeDir(noInward)` 返回 null，`evadeProposal` 同样不回退朝弹心方向', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 160
    p.y = 64 // 车中心 y=80，占第 4–5 行（64..95）
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.speed = 1.6
    // 正下方第 6 行（y=96）铺砖：像素 down 2px 即被砖挡（first='down' 不可走），up 侧开阔。
    for (let c = 9; c <= 12; c++) w.tileMap.set(c, 6, 'brick')
    expect(pixelMoveBlocked(w, p, 'down', 2)).toBe(true)
    expect(pixelMoveBlocked(w, p, 'up', 2)).toBe(false)
    // 水平向右弹中心 by+3=72 ⇒ off = 80 - 72 = +8（弹心偏上，up 是朝弹心方向）。
    const opts = {
      clearancePx: 32,
      minTicks: 8,
      canStep: (d: 'up' | 'down' | 'left' | 'right') => d === 'up',
    }
    w.bullets.push(makeBullet({ x: 90, y: 69, dir: 'right', speed: 4, alive: true }))

    expect(evadeDir(w, p, opts)).toBe('up') // 底层旧缺省契约保留
    expect(evadeDir(w, p, { ...opts, noInward: true })).toBeNull()

    const cfg = makeConfig()
    cfg.huntEvadeMuzzle = false // 隔离枪口预判分支，只测在飞弹 evadeDir 路径
    const out = runEvade(w, 'right', makeCtx({ config: cfg, standingAtGoal: false }))
    expect(out.triggered).toBe(false)
    expect(out.dir).not.toBe('up')
  })

  it('③ 横向切出可行性同用含砖像素判定：整格判砖但像素可切出 ⇒ 交 evade（plan 返回 null）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 80
    p.y = 49
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.speed = 1.6
    // 上下 16px 整格探测都被砖判非 free；但 down 像素移动 2px 无阻挡（弹在 y=50..56 第 3 行，不压第 2 行砖）。
    for (let c = 4; c <= 8; c++) {
      w.tileMap.set(c, 6, 'brick')
      w.tileMap.set(c, 2, 'brick')
    }
    expect(stepStatus(w, p, 'down')).not.toBe('free')
    expect(stepStatus(w, p, 'up')).not.toBe('free')
    expect(pixelMoveBlocked(w, p, 'down', Math.max(2, p.speed))).toBe(false)
    // 弹中心 y=53 ⇒ off = 65 - 53 = 12，need = 19-12 = 7px（5 拍内清出），弹约 13 拍后命中 ⇒ 切出可行。
    w.bullets.push(makeBullet({ x: 25, y: 50, dir: 'right', speed: 4, alive: true }))

    expect(planPlayerBulletIntercept(w, p)).toBeNull()
  })

  it('④ 站定原地中在飞弹且冷却就绪/转向可提交：即使本拍移动方向为 null 也转向开枪对消', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 12, 'up')
    p.x = 160
    p.y = 192
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.speed = 1.6
    p.lastFire = -100_000 // 开火冷却就绪
    p.lastTurnMs = 0
    w.bullets.push(makeBullet({ x: 212, y: 202, dir: 'left', speed: 4, alive: true }))
    const plan = planPlayerBulletIntercept(w, p)
    expect(plan).not.toBeNull()
    expect(plan!.escape).toBe(false)
    expect(plan!.fireTick).toBeGreaterThan(0)

    const ctl = standstillController(w)
    const dir = ctl.getMoveDirection()
    expect(dir).toBe('right')
    expect(ctl.isFiring()).toBe(true)
  })

  it('⑤ 站定原地中在飞弹但开火冷却未就绪：不触发本项站定对消接管', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 12, 'up')
    p.x = 160
    p.y = 192
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.speed = 1.6
    p.lastFire = w.frame * TICK_MS // 冷却刚用掉，本拍 fireReady=false
    p.nextFireInterval = 800
    p.lastTurnMs = 0
    w.bullets.push(makeBullet({ x: 212, y: 202, dir: 'left', speed: 4, alive: true }))

    const ctl = standstillController(w)
    const dir = ctl.getMoveDirection()
    expect(dir).not.toBe('right')
    expect(ctl.isFiring()).toBe(false)
  })
})

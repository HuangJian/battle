/**
 * 满池命尽局三类共同问题的确定性回归（2026-12-24）：
 *   ① 非 DEFEND 移动 HUNT 切入 ≥2 敌车火线覆盖区域；
 *   ② 非 DEFEND 背对/侧对/错身停留在单敌车火线且正在射击提交时仍应脱离；
 *   ③ 引擎转向垂直轴 snap 把本拍落点送进已有在飞弹路径时，在飞弹门必须拦住。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import {
  existingBulletWouldHitStay,
  existingBulletWouldHitStep,
  laneCoverCountOnBox,
  stepEntersMultiLane,
} from '../../src/ai/rule/predict/threat'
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
  return { id: 9943, name: 'lives fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(24)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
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

function moveOneTick(controller: GoalController, world: World): string | null {
  const sim = new Simulation(world, controller)
  sim.tick()
  return controller.peekMoveDirection()
}

describe('满池命尽局三类问题回归', () => {
  it('问题3：移动沿 y 轴时 x 轴 snap 进入已有敌弹路径 ⇒ 在飞弹门拦住（原地安全）', () => {
    const w = makeWorld()
    const p = w.player!
    // 玩家 x=203：原地 x∈[203,235] 避开弹道 x=237；向下移动引擎把 x snap 到 208 ⇒ x∈[208,240] 命中。
    p.x = 203.1
    p.y = 208
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.speed = 1.6
    w.bullets.push(makeBullet({ x: 237, y: 235, dir: 'down', speed: 4, alive: true }))
    expect(existingBulletWouldHitStay(w, p)).toBe(false)
    expect(existingBulletWouldHitStep(w, p, 'down')).toBe(true)

    const ctl = new GoalController(w, { threatStep: false, safeEntry: false, dodge: false })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 12 + 25 * 16 }])
    expect(moveOneTick(ctl, w)).toBeNull()
  })

  it('问题1：已不是多火线覆盖时，移动目标格进入 ≥2 敌车火线 ⇒ 改走不切入多火线的方向', () => {
    const w = makeWorld()
    positionPlayer(w, 7, 12, 'up')
    const p = w.player!
    // 两辆敌车在玩家右前方并排向下：当前足迹 x∈[112,144) 不在任一弹带；
    // 向右一格的落点 x∈[128,160) 同时被两条弹带（146..152 / 154..160）覆盖。
    const e1 = placeEnemy(w, 0, 2, 'basic', 'down')
    const e2 = placeEnemy(w, 0, 2, 'basic', 'down')
    e1.x = 133
    e1.y = 32
    e2.x = 141
    e2.y = 32
    for (const e of [e1, e2]) {
      // 还差 ~200ms（12 拍）开火 ⇒ 属于「即将开火」的热多火线，入口门应拦。
      e.lastFire = w.frame * (1000 / 60) - 600
      e.nextFireInterval = 800
    }
    expect(laneCoverCountOnBox(w, p.x, p.y, p.w, p.h)).toBeLessThan(2)
    expect(laneCoverCountOnBox(w, p.x + CELL, p.y, p.w, p.h)).toBeGreaterThanOrEqual(2)
    expect(stepEntersMultiLane(w, p, 'right')).toBe(true)
    expect(stepEntersMultiLane(w, p, 'up')).toBe(false)

    const out = runEvade(w, 'right', makeCtx({ goalCell: { col: 16, row: 12 } }))
    expect(out.triggered).toBe(true)
    expect(out.dir).not.toBeNull()
    expect(out.dir).not.toBe('right')
  })

  it('问题2：非 DEFEND 单非 power 敌车火线内、玩家侧对且正在射击提交 ⇒ 脱离弹道而非对齐/站定', () => {
    const w = makeWorld()
    positionPlayer(w, 0, 10, 'right')
    const p = w.player!
    // 玩家与敌车 x 对齐（duelAlignDir 无需对齐），但侧对（朝右）且在敌车向下弹带内。
    p.x = 82
    p.y = 160
    p.dir = 'right'
    const e = placeEnemy(w, 5, 4, 'basic', 'down')
    e.lastFire = w.frame * (1000 / 60) - 10000
    e.nextFireInterval = 800
    expect(laneCoverCountOnBox(w, p.x, p.y, p.w, p.h)).toBe(1)
    // 残血（再中一发即死）且已有敌弹沿同一弹带飞来，原地不动会被命中。
    p.hp = 100
    w.bullets.push(makeBullet({ x: 90, y: 80, dir: 'down', speed: 4, alive: true }))
    expect(existingBulletWouldHitStay(w, p)).toBe(true)

    const out = runEvade(
      w,
      null,
      makeCtx({
        firing: true,
        opfireFired: false,
        standingAtGoal: true,
        goalCell: { col: 5, row: 14 },
      }),
    )
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('right')
  })
})

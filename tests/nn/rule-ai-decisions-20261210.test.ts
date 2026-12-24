/**
 * rule-ai-decisions-20261210.test.ts — DECISIONS.md 五条 2026-12-10 条目的「当前代码行为」回归测试。
 *
 * 覆盖（正文见 DECISIONS.md）：
 *   §2026-12-10-turnfire-two-shot        转向开火对齐 + 下一发预判视野（1.2 × KEEP/TAKE）
 *   §2026-12-10-lead-shot-probability    leadProbability 单调不增 / keepDirWeight 归一 / 撞墙上界
 *   §2026-12-10-pickup-long-range-alignment 3 列足迹直接步 hard ⇒ 先横移对齐，再前进
 *   §2026-12-10-item-countdown-gate      道具余量 ≤150 拍 ⇒ 放弃回头开火、沿路径全速赶路
 *   §2026-12-10-pixel-probe-equals-step  驱动微移探针实参 = Math.max(0.5, player.speed)
 *
 * 口径说明：夹具全部确定性（seedWorld + 手工铺地形），断言只钉当前实现的真实行为。
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL, GRID, POWERUP_TIMEOUT_MS, TICK_MS, type Direction } from '../../src/constants'
import { World } from '../../src/game/World'
import type { StageData, Tank, TankKind } from '../../src/types'
import { clearArena, makePowerUp, placeEnemy, seedWorld } from '../helpers'
import { GOAL_PICKUP, GOAL_SHOOT, GoalController } from '../../src/ai/rule'
import { driveImpl } from '../../src/ai/rule/exec/drive'
import { beginTurnFire } from '../../src/ai/rule/exec/fire-control'
import { slideAlongWall } from '../../src/ai/rule/nav/motion'
import { pixelStepBlocked, stepStatus, tankCell } from '../../src/ai/rule/core/grid'
import {
  keepDirWeight,
  leadProbability,
  openDirs,
  straightRunTicks,
} from '../../src/ai/rule/predict/lead'
import {
  SHOOT_NEXT_LEAD_KEEP,
  SHOOT_NEXT_LEAD_TAKE,
  SHOOT_TURN_ADVANTAGE,
  SLACK_COMBAT_TICKS,
} from '../../src/ai/rule/contracts/tuning'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9920, name: 'Decisions 20261210 Arena', tiles, enemies: [] }
}

/** 空场 + 基地；玩家已落地（spawn/shield 清零）。enemiesTotal=1 防止判 stageclear。 */
function makeWorld(seed = 21): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

/** 手动给定目标/路径/重规划哨兵，绕开 A* 与站位选择（与 rule-ai-edge-quality 同法）。 */
function manualGoal(
  w: World,
  type: number,
  goal: { col: number; row: number },
  path: Direction[],
): GoalController {
  const ctl = new GoalController(w, {})
  ctl.setGoals([{ type, targetKind: 1, cell: goal.col + 25 * goal.row }])
  ctl.goalCell = { ...goal }
  ctl.path = [...path]
  ctl.replanTimer = 999
  ctl.lastCell = tankCell(w.player!)
  ctl.plannedGoalSeq = ctl.goalSeq
  ctl.plannedRevision = w.tileMap.revision
  return ctl
}

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-turnfire-two-shot
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-turnfire-two-shot（转向优势 × 两发视野）', () => {
  function fixture() {
    const w = makeWorld(11)
    const p = w.player!
    p.x = 3 * CELL
    p.y = 10 * CELL
    p.dir = 'up'
    p.nextFireInterval = 800
    p.lastFire = -9999
    p.speed = 1
    return { w, p }
  }

  /**
   * blindScore(up)=1.0、left=1.3，四向可开火；nextLeadElsewhere 由参数控制。
   * tryDirectFire 短路成 false，保证本拍进入 SHOOT 的转向裁决分支。
   */
  function shootCtl(w: World, nextLeadElsewhere: number): GoalController {
    // 目标格取玩家当前格 (3,10)：本组测的是站定 SHOOT 的转向优势数学，非在途走位。
    const ctl = manualGoal(w, GOAL_SHOOT, { col: 3, row: 10 }, [])
    ctl.tryDirectFire = () => false
    ctl.blindScoreFor = (_p: Tank, _e: Tank[], dir: Direction): number =>
      dir === 'up' ? 1.0 : dir === 'left' ? 1.3 : 0
    ctl.futureLeadScore = (): number => nextLeadElsewhere
    return ctl
  }

  it('当前方向无下一发预判解 ⇒ 门槛 1.0×1.2×0.9=1.08：left=1.3 过门 ⇒ 先转向 left', () => {
    // 常量钉住当前值（与任务描述的 ≈1.2 对齐，两发视野档为 1.25/0.9）。
    expect(SHOOT_TURN_ADVANTAGE).toBe(1.2)
    expect(SHOOT_NEXT_LEAD_KEEP).toBe(1.25)
    expect(SHOOT_NEXT_LEAD_TAKE).toBe(0.9)
    const { w, p } = fixture()
    const ctl = shootCtl(w, 0)
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('left')
  })

  it('另一方向仍有下一发预判解 ⇒ 门槛 1.0×1.2×1.25=1.5：left=1.3 不过门 ⇒ 不转、原地打当前朝向', () => {
    const { w, p } = fixture()
    const ctl = shootCtl(w, 1)
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBeNull()
    expect(ctl.peekFiring()).toBe(true)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-lead-shot-probability
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-lead-shot-probability（提前量概率模型）', () => {
  function leadWorld(seed = 31): World {
    return makeWorld(seed)
  }

  function noneLevel(enemy: Tank): Tank {
    enemy.aiState = { ...enemy.aiState!, level: 'none' }
    enemy.vx = 0
    enemy.vy = 0
    return enemy
  }

  it('keepDirWeight 在 open dirs 上归一；被堵方向为 0，剩余方向重新归一', () => {
    // 开放四向：各方向权重和 = 1，down = 3/(3+1+1+0.35)。
    const w = leadWorld()
    const e = noneLevel(placeEnemy(w, 5, 5, 'basic' as TankKind, 'down'))
    expect(openDirs(w, e)).toEqual(['up', 'down', 'left', 'right'])
    let sum = 0
    for (const d of openDirs(w, e)) sum += keepDirWeight(w, { ...e, dir: d })
    expect(sum).toBeCloseTo(1, 10)
    expect(keepDirWeight(w, e)).toBeCloseTo(3 / (3 + 1 + 1 + 0.35), 10)

    // 钢墙堵死 up/down（row4/row7），只留 left/right（权重各 1 ⇒ 各 0.5）。
    const w2 = leadWorld(32)
    const e2 = noneLevel(placeEnemy(w2, 5, 5, 'basic' as TankKind, 'right'))
    for (const c of [5, 6]) {
      w2.tileMap.grid[4]![c] = 'steel'
      w2.tileMap.grid[7]![c] = 'steel'
    }
    expect(openDirs(w2, e2)).toEqual(['left', 'right'])
    expect(keepDirWeight(w2, { ...e2, dir: 'up' })).toBe(0)
    expect(keepDirWeight(w2, e2)).toBeCloseTo(0.5, 10)
    expect(keepDirWeight(w2, { ...e2, dir: 'left' })).toBeCloseTo(0.5, 10)
  })

  it('leadProbability 随 tHit 单调不增；直行撞墙后为硬上界（tHit>wall+1 ⇒ 0）', () => {
    const w = leadWorld(33)
    const e = noneLevel(placeEnemy(w, 8, 10, 'basic' as TankKind, 'right'))
    e.vx = 1 // 1px/拍向右
    // 砖墙在 col16（rows 10..11）：x=128 出发，x+t+31 ≥ 256 ⇒ t=97 撞墙 ⇒ wall=96。
    w.tileMap.grid[10]![16] = 'brick'
    w.tileMap.grid[11]![16] = 'brick'
    const horizon = 200
    const wall = straightRunTicks(w, e, horizon)
    expect(wall).toBe(96)
    // 静止敌人没有提前量可言。
    const still = noneLevel(placeEnemy(w, 8, 12, 'basic' as TankKind, 'right'))
    expect(leadProbability(w, still, 5)).toBe(0)
    const seq = [0, 10, 40, 80, wall, wall + 1, wall + 2, horizon].map((t) =>
      leadProbability(w, e, t),
    )
    for (let i = 1; i < seq.length; i++) {
      expect(seq[i]!).toBeLessThanOrEqual(seq[i - 1]!)
    }
    expect(seq[0]).toBe(1) // rolls=0 ⇒ keep^0
    expect(seq[seq.length - 2]).toBe(0) // wall+2 > wall+1
    expect(seq[seq.length - 1]).toBe(0)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-pickup-long-range-alignment
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-pickup-long-range-alignment（非对齐足迹先横移再前进）', () => {
  /**
   * g46 几何：x=104 时 2×2 足迹横跨 col6..8（3 列），向上整步被第 3 列的水判 hard；
   * 左右两侧 free 但都会 +1 曼哈顿 ⇒ 旧逻辑两边被拒、原地冻结。
   */
  function corridor() {
    const w = makeWorld(12)
    w.tileMap.grid[9]![8] = 'water'
    const p = w.player!
    p.x = 104
    p.y = 10 * CELL
    p.dir = 'up'
    p.speed = 1
    return { w, p }
  }

  it('直接步 hard + 侧向 free ⇒ slideAlongWall 先横移（left）；对齐后 drive 前进（up）', () => {
    const { w, p } = corridor()
    const goal = { col: 6, row: 5 }
    expect(stepStatus(w, p, 'up')).toBe('hard')

    const moves: Direction[] = []
    const io = {
      world: w,
      firing: false,
      replanTimer: 99,
      stats: { carves: 0 },
      setMove: (d: Direction | null) => {
        if (d !== null) moves.push(d)
      },
    }
    const handled = slideAlongWall(io, p, tankCell(p), 'up', goal)
    expect(handled).toBe(true)
    expect(moves).toEqual(['left'])
    expect(io.replanTimer).toBe(0)

    // 横向走够（引擎 1px/拍；x=104→97 后 snap 窗口回到 col6/7 两列）⇒ 直接步恢复 free。
    p.x -= 7
    expect(tankCell(p)).toEqual({ col: 6, row: 10 })
    expect(stepStatus(w, p, 'up')).toBe('free')

    // 对齐后由 drive 提交向前的路径首步。
    const ctl = manualGoal(w, GOAL_PICKUP, goal, ['up'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('up')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-item-countdown-gate
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-item-countdown-gate（道具倒计时闸）', () => {
  /**
   * 玩家 (3,10) 朝右，左侧 (1,10) 有静止敌人（侧向冻结解 prob=1）；
   * 路径 4 步向右；PICKUP 目标格 (3,5) 旁放一个寿命可调的道具。
   */
  function fixture(lifeMs: number) {
    const w = makeWorld(13)
    const p = w.player!
    p.x = 3 * CELL
    p.y = 10 * CELL
    p.dir = 'right'
    p.nextFireInterval = 400
    p.lastFire = -9999
    placeEnemy(w, 1, 10, 'basic' as TankKind, 'up')
    const goal = { col: 3, row: 5 }
    const ctl = manualGoal(w, GOAL_PICKUP, goal, ['right', 'right', 'right', 'right'])
    const pu = makePowerUp(3, 5, 'star')
    pu.lifeTimer = lifeMs
    w.powerUps.push(pu)
    return { w, p, ctl }
  }

  /** lifeMs → slack：lifeTicks = (POWERUP_TIMEOUT_MS − lifeMs)/TICK_MS；slack = lifeTicks − 4×20。 */
  const slackOf = (lifeMs: number): number => (POWERUP_TIMEOUT_MS - lifeMs) / TICK_MS - 4 * 20

  it('SLACK_COMBAT_TICKS=150：slack≤150 ⇒ beginTurnFire 不触发；slack>150 ⇒ 触发（转头 left）', () => {
    expect(SLACK_COMBAT_TICKS).toBe(150)
    const low = fixture(16200)
    // itemSlackTicks = 剩余寿命 − 沿路线耗时（path.length × 20）。
    expect(low.ctl.itemSlackTicks()).toBeCloseTo(slackOf(16200), 6)
    expect(low.ctl.itemSlackTicks()).toBeLessThanOrEqual(150)
    expect(beginTurnFire(low.ctl, low.p, 'right')).toBe(false)
    expect(low.ctl.turnFireDir).toBeNull()

    const high = fixture(0)
    expect(high.ctl.itemSlackTicks()).toBeCloseTo(slackOf(0), 6)
    expect(high.ctl.itemSlackTicks()).toBeGreaterThan(150)
    expect(beginTurnFire(high.ctl, high.p, 'right')).toBe(true)
    expect(high.ctl.turnFireDir).toBe('left')
  })

  it('drive：低 slack 全速赶路（moveDir 沿路径 right）；高 slack 才转头 left', () => {
    const low = fixture(16200)
    driveImpl(low.ctl, low.p)
    expect(low.ctl.moveDir).toBe('right')

    const high = fixture(0)
    driveImpl(high.ctl, high.p)
    expect(high.ctl.moveDir).toBe('left')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-10-pixel-probe-equals-step
// ────────────────────────────────────────────────────────────────────────────

describe('§2026-12-10-pixel-probe-equals-step（微移探针 = 本拍真实位移）', () => {
  const driveSrc = readFileSync(join(import.meta.dir, '../../src/ai/rule/exec/drive.ts'), 'utf8')

  it('驱动调用实参钉住：step hard 的微移探针是 Math.max(0.5, player.speed)，不是固定 2px', () => {
    expect(driveSrc).toContain('pixelStepBlocked(world, player, dir, Math.max(0.5, player.speed))')
    // 网格默认值仍是 2px（该默认保留，只有驱动调用点改了）。
    const gridSrc = readFileSync(join(import.meta.dir, '../../src/ai/rule/core/grid.ts'), 'utf8')
    expect(gridSrc).toContain('px = 2')
  })

  /**
   * x=223（足迹右缘 254，跨 col13..15）朝右，前方 col16 rows10..11 是水：
   *  - 整格步（16px）右缘 270 ⇒ 压到 col16 ⇒ hard；
   *  - 旧固定 2px 探针右缘 256 ⇒ 恰好压到 col16 ⇒ 误判堵；
   *  - speed=1 的真实位移探针右缘 255 ⇒ 仍在 col14..15 ⇒ free。
   */
  it('speed=1 时驱动放行 1px 微移（moveDir=right）；探针距离随 player.speed', () => {
    const w = makeWorld(14)
    w.tileMap.grid[10]![16] = 'water'
    w.tileMap.grid[11]![16] = 'water'
    const p = w.player!
    p.x = 223
    p.y = 10 * CELL
    p.dir = 'right'
    p.speed = 1

    expect(stepStatus(w, p, 'right')).toBe('hard')
    expect(pixelStepBlocked(w, p, 'right', 2)).toBe(true) // 旧 2px 会误判
    expect(pixelStepBlocked(w, p, 'right', Math.max(0.5, p.speed))).toBe(false)

    const ctl = manualGoal(w, GOAL_PICKUP, { col: 9, row: 10 }, ['right'])
    driveImpl(ctl, p)
    expect(ctl.moveDir).toBe('right')

    // speed=2 ⇒ Math.max(0.5, speed)=2，同一个位置探针转为阻塞。
    p.speed = 2
    expect(pixelStepBlocked(w, p, 'right', Math.max(0.5, p.speed))).toBe(true)
  })
})

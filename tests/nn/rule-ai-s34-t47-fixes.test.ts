/**
 * hard-s34-base-l2-t47-seed43895734.replay 两问题回归（stage 33 Battlement / seed 43895734，满池 id=523）。
 *
 * ① 近距对枪错开半格：玩家转北朝目标 fast 开火时 x 与敌车错开 16px，敌弹压住玩家右缘
 *    ⇒ 交换伤害。近距（≤5 格）非 power 对峙应先沿垂直轴对齐弹道（对齐后再对枪）。
 * ② 南下 power：玩家在 power 火线边缘，HUNT 口袋逃脱只挪 3px 到「0 覆盖但一转向 snap
 *    就回到火线」的位置，护栏过期后又走回火线对枪掉血。对 power 应横向切到≥clearance
 *    的安全口袋，并在它仍在自己前方时禁止走回其火线，等其南下越过后再侧击。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell } from '../../src/ai/rule/core/grid'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  SURVIVAL_REASON,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { TURN_HOLD_TICKS } from '../../src/ai/rule/contracts/tuning'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9933, name: 's34-t47 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895734): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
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
  p.speed = 1
  p.bulletSpeed = 4.38
  p.damage = 105
  p.nextFireInterval = 825
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  // 挡住向下直击基地的弹道，确保靶车火线不是 laneAhead='base' 的裸奔弹道。
  for (const c of [11, 12, 13, 14]) world.tileMap.set(c, 22, 'brick')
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

describe('s34-t47 ①：近距对峙错开半格 ⇒ 先横向对齐弹道再开火', () => {
  function setup(): { w: World; ctl: GoalController; e: ReturnType<typeof placeEnemy> } {
    const w = makeWorld()
    const p = w.player!
    p.x = 176
    p.y = 143
    p.dir = 'right'
    p.prevMoveDir = 'right'
    const e = placeEnemy(w, 12, 5, 'fast', 'down')
    e.x = 192
    e.y = 88
    e.hp = 150
    e.maxHp = 150
    e.speed = 1.2
    e.vx = 0
    e.vy = 1.2
    e.moving = true
    e.lastFire = w.frame * TICK_MS - 2000
    e.nextFireInterval = 800
    if (e.aiState) e.aiState.fireTimer = 150 // 真实 AI 计时：下一发约 9 拍内开火
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    return { w, ctl, e }
  }

  it('错开 16px 且敌车朝下弹带压住玩家右缘：不转北开火，先向右对齐到敌车 x', () => {
    const { w, ctl } = setup()
    const p = w.player!
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
    expect(ctl.moveDir).toBe('right')
  })

  it('已对齐 x=192：照常转北开火（正例对照）', () => {
    const { w, ctl } = setup()
    const p = w.player!
    p.x = 192
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(true)
    expect(ctl.moveDir).toBe('up')
  })

  it('目标超过 5 格：不强制先对齐，照常开火（正例对照）', () => {
    const { w, ctl, e } = setup()
    const p = w.player!
    e.y = 32
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(true)
    expect(ctl.moveDir).toBe('up')
  })

  it('敌方下一发还要 >12 拍才开火：不浪费对齐步，照常转向开火（正例对照）', () => {
    const { w, ctl, e } = setup()
    const p = w.player!
    if (e.aiState) e.aiState.fireTimer = 800
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(true)
    expect(ctl.moveDir).toBe('up')
  })

  it('转向 snap 后本来就会与敌车同 x（188→192）：直接转北开火，不横向对齐', () => {
    const { w, ctl } = setup()
    const p = w.player!
    p.x = 188
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(true)
    expect(ctl.moveDir).toBe('up')
  })
})

describe('s34-t47 ②：南下 power 应横向切出火线并等其越过，不回到火线对枪', () => {
  function setup(): {
    w: World
    p: NonNullable<World['player']>
    e: ReturnType<typeof placeEnemy>
    ctx: SurvivalContext
  } {
    const w = makeWorld()
    const p = w.player!
    p.x = 176
    p.y = 144
    p.dir = 'up'
    p.prevMoveDir = 'up'
    const e = placeEnemy(w, 12, 1, 'power', 'down')
    e.x = 192
    e.y = 16
    e.hp = 200
    e.maxHp = 200
    e.speed = 0.955
    e.vx = 0
    e.vy = 0.955
    e.moving = true
    e.lastFire = w.frame * TICK_MS - 2000
    e.nextFireInterval = 800
    const ctx = makeCtx()
    return { w, p, e, ctx }
  }

  it('火线边缘触发口袋逃脱后：按住 left 直到移出 ≥32px clearance（x≤160），不在 x=173 就松手', () => {
    const { w, p, ctx } = setup()
    const first = runEvade(w, 'up', ctx)
    expect(first.triggered).toBe(true)
    expect(first.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
    expect(first.dir).toBe('left')
    p.dir = 'left'
    p.prevMoveDir = 'left'
    for (let x = 175; x >= 160; x--) {
      p.x = x
      w.frame += 1
      const out = runEvade(w, 'up', ctx)
      if (x > 160) expect(out.dir).toBe('left')
      else expect(out.dir).not.toBe('left')
    }
  })

  it('已切到安全口袋（x=160）且 power 仍在前方：baseMove 向右回火线被拦住', () => {
    const { w, p, e, ctx } = setup()
    // 先在火线边缘触发撤出（建立 power 等待护栏），再模拟已撤到 x=160 安全口袋。
    const first = runEvade(w, 'up', ctx)
    expect(first.dir).toBe('left')
    p.x = 160
    p.dir = 'left'
    p.prevMoveDir = 'left'
    w.frame += 1
    // 即使旧 muzzleSafeUntil 窗口已过，只要 power 还在前方，也不得走回它的弹带。
    ctx.state.muzzleSafeUntil = -1
    const guard = runEvade(w, 'right', ctx)
    expect(guard.triggered).toBe(true)
    expect(guard.dir).toBeNull()
    expect(guard.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
    // 对照：power 已南下越过玩家（y=170，炮口射线从玩家下方开始）⇒ 放行，可进入侧击位。
    e.y = 170
    e.vx = 0
    e.vy = 0
    e.moving = false
    w.frame += 1
    const passed = runEvade(w, 'right', ctx)
    expect(passed.triggered).toBe(false)
  })
})

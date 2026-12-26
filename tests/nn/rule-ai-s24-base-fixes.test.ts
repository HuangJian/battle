/**
 * hard-s24-base-l2-t51-seed43895740.replay 两问题回归
 * （stage 23 Labyrinth / hard / seed 43895740，满池 id=723）。
 *
 * ① t353–355 东向空枪：敌车全在玩家北侧，玩家在冰面顶北砖蓄冷却，被 power 弹闪避转向 right 后，
 *    路径首步改回 left；drive 尾部「顺手凿砖」用外层 `frontIsBrick(dir=left)` + 内层
 *    `shootClassAt(committed=right)==='carve'`（东向 9 格外的远端砖也算 carve）置 `firing=true, fireAimDir=right`，
 *    随后反步护栏把 `moveDir` 抹成 null ⇒ 最终沿 `player.dir=right` 空放一发。
 *    契约（drive.ts 注释原文）是「旧朝向自己前缘也有砖（且不在基地弹道）时才允许顺手凿砖」。
 * ② t1490 西钻环墙/受阻开火：
 *   2a `iceCommitProposal` 在横向轴锁早已赢下、横向速度足以扛住垂直按向后，仍按 `iceCommitDir`
 *      继续 force 横向 40+ 拍（不检查 baseMove 已改垂直），把车沿底行 y=384 硬推撞上基地东侧。
 *   2b `commitSurvival` 在判断 `decision.gate` 前无条件对 drive 草稿调 `applyHoldGateRule`
 *      （该函数有副作用改写 `heldDir/heldTicks`）：既污染 `ice-commit`（preserveIceHeld）想保留的
 *      held 状态，又在 `gate==='hold'` 时让 `heldTicks` 一拍累加两次。
 *   2c `tryDirectFire` 尾段在换向冷却未过（`!turnWillCommit`）时仍 `forceMove(bestDir)+firing=true`
 *      （上方注释承诺「走 setMove 的 deferTurn，把这一枪留到下一拍」），引擎回退朝向并把 `moving`
 *      清零、触发 `fireBlockedTurn` ⇒ 玩家僵在原地既不转也不射也不走。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, ICE_ACCEL_TRACTION, ICE_DECEL_TRACTION, TICK_MS } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import type { InputLike } from '../../src/game/Input'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_ATTACK, GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { tankCell } from '../../src/ai/rule/core/grid'
import { driveImpl } from '../../src/ai/rule/exec/drive'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { carvePlan } from '../../src/ai/rule/nav/motion'
import {
  existingBulletWouldHitStay,
  existingBulletWouldHitStep,
} from '../../src/ai/rule/predict/threat'
import type { Tank } from '../../src/types'
import { genId } from '../../src/game/World'
import { iceCommitProposal } from '../../src/ai/rule/survival/ice-commit'
import {
  emptySurvivalState,
  resetProposalSlot,
  SURVIVAL_REASON,
  type BaseMove,
  type SurvivalContext,
  type SurvivalDecision,
} from '../../src/ai/rule/survival/proposal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9924, name: 's24 base fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895740): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']!
  world.rules = RULES['hard']!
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
  p.speed = 1.1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 820
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  return world
}

function huntToken(e: ReturnType<typeof placeEnemy>) {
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

describe('s24 ①：尾部顺手凿砖在 committed≠dir 时必须按 committed 自己前缘有砖判', () => {
  function setupTailCarve(putFrontBrickOnRight: boolean): { w: World; ctl: GoalController } {
    const w = makeWorld()
    const p = w.player!
    // 与录像 t353 同构：车体 (114.7,176)，朝右（刚闪避转向 right，turn 冷却中），
    // 左侧前缘 (6,11) 有砖，东边远端 (18,11) 有砖（shootClassAt(right)==='carve'），右前缘贴鼻无砖。
    p.x = 114.7
    p.y = 176
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.lastTurnMs = w.frame * TICK_MS // 换向冷却未过 ⇒ deferTurn('left') = 'right'
    // 中路放钢使 midLaneNoSteel=false（与 Labyrinth 一致，drive.ts 尾凿分支不被关）。
    w.tileMap.set(12, 4, 'steel')
    w.tileMap.set(13, 4, 'steel')
    // 北侧 (7,10)/(8,10) 砖挡住正北 LOS（同录像 t353），使 tryDirectFire 不提前截胡。
    w.tileMap.set(7, 10, 'brick')
    w.tileMap.set(8, 10, 'brick')
    w.tileMap.set(6, 11, 'brick')
    w.tileMap.set(18, 11, 'brick')
    if (putFrontBrickOnRight) {
      w.tileMap.set(10, 11, 'brick')
      w.tileMap.set(10, 12, 'brick')
    }
    // 敌车全在北侧远处，东向弹道内无敌车。
    placeEnemy(w, 7, 5, 'basic', 'up')
    placeEnemy(w, 14, 2, 'fast', 'right')
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.setGoals([huntToken(w.tanks[0]!)])
    ctl.path = ['left', 'up']
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.replanTimer = 30
    ctl.lastCell = tankCell(p)
    return { w, ctl }
  }

  it('右前缘无砖且东向无敌（仅 9 格外远端砖）：不置 firing、不沿 right 空凿', () => {
    const { ctl } = setupTailCarve(false)
    ctl.driving = true
    try {
      driveImpl(ctl, ctl.selfTank()!)
    } finally {
      ctl.driving = false
    }
    expect(ctl.firing).toBe(false)
  })

  it('正例对照：committed 右前缘确有砖 ⇒ 沿 right 顺手凿砖开火（证明夹具确实走到尾凿分支）', () => {
    const { ctl } = setupTailCarve(true)
    ctl.driving = true
    try {
      driveImpl(ctl, ctl.selfTank()!)
    } finally {
      ctl.driving = false
    }
    expect(ctl.firing).toBe(true)
    expect(ctl.fireAimDir).toBe('right')
  })
})

describe('s24 ②a：ice-commit 横向轴锁已赢下后不再对抗垂直 baseMove 硬推', () => {
  function setupIce(latVxRatio: number): {
    w: World
    p: NonNullable<World['player']>
    ctx: SurvivalContext
    move: BaseMove
  } {
    const w = makeWorld(101)
    positionPlayer(w, 12, 20, 'left')
    w.tileMap.set(13, 21, 'ice')
    const p = w.player!
    const ctx: SurvivalContext = {
      firing: false,
      opfireFired: false,
      turnFireDir: null,
      carveCell: null,
      goalCell: { col: 7, row: 20 },
      stanceCell: { col: 7, row: 20 },
      goalType: GOAL_HUNT,
      goalTargetKind: 2,
      standingAtGoal: false,
      baseFallbackActive: true,
      fenceActive: false,
      defendPeriod: true,
      config: {
        baseIntercept: false,
        baseSeal: false,
        baseSealCells: 0,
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
      },
      state: emptySurvivalState(),
    }
    ctx.state.iceCommitDir = 'left'
    ctx.state.iceCommitUntil = w.frame + 180
    // vx 沿 left 为负；latVxRatio 为横向速率占 speed 比例。
    p.vx = -p.speed * latVxRatio
    p.vy = 0
    const move: BaseMove = { dir: 'up', moveSrc: 'drive' }
    return { w, p, ctx, move }
  }

  it('横向速度已能扛住一次垂直按向（|vx|*(1-decel) ≥ speed*accel）⇒ 释放提交、不覆盖 path 的 up', () => {
    // 物理阈值：|vx| ≥ speed * 0.35 / 0.95 ≈ 0.368*speed；取 0.6*speed（真实满速滑行态）必释放。
    const { w, p, ctx, move } = setupIce(0.6)
    const out = resetProposalSlot([], 0, 'ice-commit')
    iceCommitProposal(out, w, p, move, ctx)
    expect(out.triggered).toBe(false)
    expect(ctx.state.iceCommitDir).toBeNull()
  })

  it('对照：横向速度尚未建立（0.2*speed，一按 up 必被翻回 y 轴）⇒ 继续按 left 完成换轴', () => {
    const { w, p, ctx, move } = setupIce(0.2)
    expect(p.vx * -1 * (1 - ICE_DECEL_TRACTION)).toBeLessThan(p.speed * ICE_ACCEL_TRACTION)
    const out = resetProposalSlot([], 0, 'ice-commit')
    iceCommitProposal(out, w, p, move, ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('left')
    expect(out.reasonCode).toBe(SURVIVAL_REASON.ICE_COMMIT)
  })
})

describe('s24 ②b：commitSurvival 只让真正采用的闸改写 heldDir/heldTicks', () => {
  function makeDecision(over: Partial<SurvivalDecision>): SurvivalDecision {
    return {
      moveDir: 'left',
      source: 'ice-commit',
      moveSrc: 'force',
      heldDir: null,
      heldTicks: 0,
      replan: false,
      cancelFire: false,
      gate: 'force',
      holdTicks: 0,
      applyHoldGate: false,
      clearHeld: false,
      ...over,
    }
  }

  it('ice-commit（preserveIceHeld）胜出：输掉的 driveGate=up 不得把 heldDir 改写成 up', () => {
    const w = makeWorld(102)
    const p = w.player!
    positionPlayer(w, 10, 10, 'left')
    p.prevMoveDir = 'left'
    p.lastTurnMs = -1_000_000
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.survivalState.heldDir = 'left'
    ctl.survivalState.heldTicks = 13
    // 模拟 drive 已产出 setMove('up') 草稿（draftGateDir='up'）。
    ctl.driving = true
    ctl.setMove('up')
    ctl.driving = false
    ctl.draftGateActive = true
    ctl.draftGateDir = 'up'

    ctl.commitSurvival(makeDecision({ moveDir: 'left', gate: 'force', source: 'ice-commit' }))

    expect(ctl.moveDir).toBe('left')
    expect(ctl.survivalState.heldDir).toBe('left')
    expect(ctl.survivalState.heldTicks).toBe(13)
  })

  it('gate=hold 的 survival 赢家：heldTicks 每拍只累加一次（不被 driveGate 预跑多计一次）', () => {
    const w = makeWorld(103)
    const p = w.player!
    positionPlayer(w, 10, 10, 'up')
    p.prevMoveDir = 'up'
    p.lastTurnMs = -1_000_000
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.survivalState.heldDir = 'up'
    ctl.survivalState.heldTicks = 5
    ctl.driving = true
    ctl.setMove('up')
    ctl.driving = false
    ctl.draftGateActive = true
    ctl.draftGateDir = 'up'

    ctl.commitSurvival(
      makeDecision({
        moveDir: 'up',
        gate: 'hold',
        source: 'dodge',
        moveSrc: 'dodge',
        holdTicks: 13,
      }),
    )

    expect(ctl.moveDir).toBe('up')
    expect(ctl.survivalState.heldDir).toBe('up')
    expect(ctl.survivalState.heldTicks).toBe(6)
  })
})

describe('s24 ②c：HUNT tryDirectFire 在换向冷却未过时不再 forceMove+firing 硬撞冷却', () => {
  function setupShot(cooldownActive: boolean) {
    const w = makeWorld(104)
    const p = w.player!
    positionPlayer(w, 10, 15, 'right')
    p.prevMoveDir = 'right'
    p.lastTurnMs = cooldownActive ? w.frame * TICK_MS : -1_000_000
    const e = placeEnemy(w, 10, 9, 'basic', 'up')
    e.moving = false
    e.vx = 0
    e.vy = 0
    e.speed = 0
    e.aiState && (e.aiState.fireTimer = 500)
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.setGoals([huntToken(e)])
    return { w, p, e, ctl }
  }

  it('冷却未过（!turnWillCommit up）：不置 firing、moveDir 为 deferTurn 可提交的 right（不朝 up 僵住）', () => {
    const { w, p, ctl } = setupShot(true)
    expect(ctl.moveDir).toBeNull()
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
    // moveDir 必须是本拍引擎真能接受的方向（right），而不是被冷却拒绝的 up。
    expect(ctl.moveDir).toBe('right')

    // 喂给真实 Simulation 验证：不触发 fireBlockedTurn、不发出任何子弹，且本拍沿 right 移动。
    const input: InputLike = {
      getMoveDirection: () => ctl.peekMoveDirection(),
      isFiring: () => ctl.peekFiring(),
      wasItemPressed: () => false,
      endFrame: () => {},
      reset: () => {},
    }
    const sim = new Simulation(w, input)
    const x0 = p.x
    sim.tick()
    expect(w.fireBlockedTurn).toBe(0)
    expect(w.bullets.filter((b) => b.isPlayer)).toHaveLength(0)
    expect(p.x).toBeGreaterThan(x0)
  })

  it('正例对照：冷却已过时正常转北开火并发出朝上的子弹', () => {
    const { w, p, ctl } = setupShot(false)
    const handled = tryDirectFire(ctl, p, GOAL_HUNT)
    expect(handled).toBe(true)
    expect(ctl.firing).toBe(true)
    expect(ctl.fireAimDir).toBe('up')
    expect(ctl.moveDir).toBe('up')

    const input: InputLike = {
      getMoveDirection: () => ctl.peekMoveDirection(),
      isFiring: () => ctl.peekFiring(),
      wasItemPressed: () => false,
      endFrame: () => {},
      reset: () => {},
    }
    const sim = new Simulation(w, input)
    sim.tick()
    const shots = w.bullets.filter((b) => b.isPlayer)
    expect(shots).toHaveLength(1)
    expect(shots[0]!.dir).toBe('up')
  })

  it('GOAL_ATTACK 与 GOAL_HUNT 同口径（!turnWillCommit 时不硬置 firing）', () => {
    const { p, ctl } = setupShot(true)
    expect(tryDirectFire(ctl, p, GOAL_ATTACK)).toBe(true)
    expect(ctl.firing).toBe(false)
    expect(ctl.moveDir).toBe('right')
  })
})

describe('s24 ①补：carvePlan 凿砖枪必须记录 fireAimDir，后置门抹掉 moveDir 时不得改朝 player.dir 乱放', () => {
  it('carvePlan 三处开火分支都把 fireAimDir 设为凿砖方向 dir', () => {
    const w = makeWorld(105)
    const p = w.player!
    positionPlayer(w, 10, 10, 'right')
    // tankCell(p) = (10,10)；dir='left' ⇒ frontCol=9, centerRow=11；中心砖 (9,11) 命中第一分支。
    w.tileMap.set(9, 11, 'brick')
    const io = {
      world: w,
      firing: false,
      fireAimDir: null as Direction | null,
      replanTimer: 10,
      stats: { carves: 0 },
      setMove: (_d: Direction | null) => {},
    }
    const cell = tankCell(p)
    expect(carvePlan(io, p, cell, 'left', true)).toBe(true)
    expect(io.firing).toBe(true)
    expect(io.fireAimDir).toBe('left')
  })

  it('carvePlan 想向左凿砖，但在飞弹移动硬门把 moveDir 抹成 null ⇒ 不沿 player.dir(right) 放枪', () => {
    const w = makeWorld(106)
    const p = w.player!
    positionPlayer(w, 10, 10, 'right')
    p.x = 160
    p.y = 160
    p.prevMoveDir = 'right'
    p.lastTurnMs = -1_000_000
    p.vx = 0
    p.vy = 0
    // tankCell(p)=(10,10)，dir='left' ⇒ frontCol=9，砖放 (9,10)/(9,11)（不挡向东的 player.dir 弹道）。
    w.tileMap.set(9, 10, 'brick')
    w.tileMap.set(9, 11, 'brick')
    // 在飞敌弹：位于玩家左移一步（x→144 覆盖 col9/10）会撞上、原地（x=160 起）不会撞上的竖直弹带。
    const e = placeEnemy(w, 2, 2, 'basic', 'down')
    const bullet = {
      id: genId(),
      x: 140,
      y: 130,
      w: 6,
      h: 6,
      dir: 'down' as Direction,
      speed: 4,
      alive: true,
      ownerId: e.id,
      ownerKind: 'basic' as const,
      isPlayer: false,
      allegiance: 'enemy' as const,
      damage: 10,
      power: 1,
    }
    w.bullets.push(bullet as unknown as World['bullets'][number])

    const ctl = new GoalController(w, {
      turnDefer: true,
      huntEvade: false,
      threatStep: false,
      threatAvoid: false,
      dodge: false,
      baseIntercept: false,
      baseSeal: false,
    })
    ctl.setGoals([huntToken(e)])
    Object.assign(ctl, {
      drive: (pl: Tank) => {
        ctl.moveSrc = 'drive'
        carvePlan(ctl, pl, tankCell(pl), 'left', true)
        return ctl.currentBaseMove()
      },
    })

    expect(existingBulletWouldHitStep(w, p, 'left')).toBe(true)
    expect(existingBulletWouldHitStay(w, p)).toBe(false)

    // refresh 完整跑一遍 drive → survival → applyExistingBulletGate → 开火一致性硬门。
    const dirOut = ctl.getMoveDirection()
    const fireOut = ctl.isFiring()
    expect(dirOut).toBeNull()
    expect(fireOut).toBe(false)
  })
})

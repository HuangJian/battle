/**
 * rule-ai-fire-contracts.test.ts — 历史 DECISIONS 条目的「当前代码行为」回归钉。
 *
 * 覆盖条目（正文稍后删除，本文件保留行为契约）：
 *   §2026-12-13-rule-ai-hunt-definition（46）：replanPending/consumeReplan；PICKUP 优先规则 4/5
 *   §2026-12-13-rule-ai-multihunt-band（47）：multiHunt=2 + multiHuntBand(6) 排队口径
 *   §2026-12-13-rule-ai-opfire-hunt（60）：opfireHunt 缺省开；只有定点射击 firingCommit 不躲弹
 *   §2026-12-13-rule-ai-opfire-lateral（62）：横向容差缺省 1.0 格；turnFireHunt 死支已删
 *   §2026-12-13-rule-ai-bullet-order（66）：碰撞顺序越界→地形→坦克；leadReachCheck 缺省开；
 *     HOLD_REINJECT_TICKS=24；fireBox 不设缺省
 *
 * 纪律：只断言当前真实行为；夹具用 tests/helpers.ts，全程确定性（种子固定、零 RNG）。
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { GRID, CELL, FIELD, TICK_MS, BASE_POS } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import {
  clearArena,
  makeBullet,
  makePowerUp,
  placeEnemy,
  positionPlayer,
  seedWorld,
} from '../helpers'
import { GoalController, GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/goals/goal-planner'
import { PICKUP_FIRST_TYPES } from '../../src/ai/rule/goals/goal-pickup'
import { advanceGoal, type TrackingIO } from '../../src/ai/rule/exec/tracking'
import {
  cellCanShoot,
  footprintBlocked,
  opportunisticFire,
  tryDirectFire,
} from '../../src/ai/rule/exec/fire-control'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import {
  DEFAULT_GOAL_CONTROLLER_OPTIONS,
  DEFAULT_GOAL_OPTIONS,
} from '../../src/ai/rule/contracts/options'
import { HOLD_REINJECT_TICKS, OPFIRE_LATERAL_CELLS } from '../../src/ai/rule/contracts/tuning'
import { emptyStats, GOAL_HUNT as GOAL_HUNT_CONST } from '../../src/ai/rule/contracts/types'
import { createShotTrace, nextShotSpeed, predictShotAt } from '../../src/ai/rule/core/shot-model'
import { matchKeyOf } from '../../src/ai/rule/goal-set'

// ---------------------------------------------------------------- 夹具

function stage(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9977, name: 'fire contracts arena', tiles, enemies: ['basic'] }
}

/** 空场（基地鹰由 clearArena 放回）、state=playing、敌人计数非零（避免 stageclear 停机）。 */
function newWorld(seed = 7): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(stage(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 9
  w.enemiesRemaining = 9 // > ENDGAME_ENEMIES(3) ⇒ 目标层走 normal 分支
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1e9
  p.nextFireInterval = 400
  return w
}

function centerColRow(t: Tank): { col: number; row: number } {
  return { col: Math.floor((t.x + t.w / 2) / CELL), row: Math.floor((t.y + t.h / 2) / CELL) }
}

function dBaseOf(t: Tank): number {
  const c = centerColRow(t)
  return Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
}

function huntGoalOf(e: Tank) {
  const { col, row } = centerColRow(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: row * 25 + col,
    matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, col, row),
    trackId: e.id,
  }
}

/** 追踪层最小 stub：`advanceGoal` 只用到这些字段（弹完槽即止，不再解析）。 */
function trackingStub(goal: { type: number; targetKind?: number }): TrackingIO {
  return {
    world: newWorld(3),
    a1: true,
    relaxMatch: false,
    stats: emptyStats(),
    goals: [goal] as never,
    goalIdx: 0,
    goalCell: null,
    path: [],
    goalSeq: 0,
    carveCell: null,
    replanTimer: 0,
    replanPending: false,
    lastCell: null,
    leadPending: false,
    trackedId: null,
    trackedHp: 0,
    trackedHitCount: 0,
    lastKnownCell: null,
    mismatchStreak: 0,
    goalsFrame: 0,
    lastMatchFrame: -1,
    stanceTick: 0,
    stanceCell: null,
    stanceFace: 0,
    stanceEnemyCol: -1,
    stanceEnemyRow: -1,
    stanceEnemyDir: 'up' as Direction,
    chooseStance: () => null,
  } as unknown as TrackingIO
}

// ---------------------------------------------------------------- §46 hunt-definition

describe('§46 HUNT 定义：立刻重规划（replanPending/consumeReplan）', () => {
  it('实体目标弹槽置 replanPending；空间目标弹槽不置', () => {
    const entity = trackingStub({ type: GOAL_HUNT, targetKind: 2 })
    advanceGoal(entity)
    expect(entity.replanPending).toBe(true)

    const spatial = trackingStub({ type: GOAL_HUNT, targetKind: 1 })
    advanceGoal(spatial)
    expect(spatial.replanPending).toBe(false)
  })

  it('consumeReplan 只取一次（取完即清，不等 every 周期）', () => {
    const ctl = new GoalController(newWorld())
    ctl.replanPending = true
    expect(ctl.consumeReplan()).toBe(true)
    expect(ctl.consumeReplan()).toBe(false)
  })
})

describe('§46 规则 4/5：高价值道具拾取优先与并存', () => {
  it('规则 4：freeze 近处（≤pickupFirstRadius=6）⇒ PICKUP priority=1，排 HUNT 前', () => {
    const w = newWorld()
    positionPlayer(w, 5, 5, 'right')
    placeEnemy(w, 20, 5, 'basic', 'down') // 远离基地 ⇒ 基地安静
    w.powerUps.push(makePowerUp(7, 5, 'freeze')) // 玩家中心格 (6,6) ⇒ d=2
    const goals = inferGoals(w, {})
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
  })

  it('规则 4（2026-12-22 hard-s34 修订）：基地安静时 freeze 在 6–pickupWide(16) 格 priority=1；无 DEFEND 目标时基地受威胁也必捡 priority=1', () => {
    const safe = newWorld()
    positionPlayer(safe, 5, 5, 'right')
    placeEnemy(safe, 20, 5, 'basic', 'down')
    safe.powerUps.push(makePowerUp(14, 5, 'freeze')) // d=9 > 6，≤16
    const safePickup = inferGoals(safe, {}).find((g) => g.type === GOAL_PICKUP)
    expect(safePickup!.priority).toBe(1)

    // 基地受威胁但无 DEFEND 目标（新增 dBase≤pickupQuietBase 的敌车 ⇒ baseSafe=false）：
    // 用户口径 2026-12-22（hard-s34 0:33）「无 defend 目标时 freeze 必须要捡」⇒ priority=1。
    const threat = newWorld()
    positionPlayer(threat, 5, 5, 'right')
    placeEnemy(threat, 20, 5, 'basic', 'down')
    const near = placeEnemy(threat, 16, 18, 'basic', 'up')
    expect(dBaseOf(near)).toBeLessThanOrEqual(12)
    threat.powerUps.push(makePowerUp(14, 5, 'freeze'))
    const threatGoals = inferGoals(threat, {})
    expect(threatGoals.some((g) => g.type === GOAL_DEFEND)).toBe(false)
    const threatPickup = threatGoals.find((g) => g.type === GOAL_PICKUP)
    expect(threatPickup).toBeDefined()
    expect(threatPickup!.priority).toBe(1)
    expect(threatGoals[0]!.type).toBe(GOAL_PICKUP)
  })

  it('规则 5：非极高价值道具不置 priority，PICKUP 与 HUNT 同集并存（先顺路拿再回 HUNT）', () => {
    const w = newWorld()
    positionPlayer(w, 5, 5, 'right')
    placeEnemy(w, 20, 5, 'basic', 'down')
    w.powerUps.push(makePowerUp(7, 5, 'star')) // star 不在 PICKUP_FIRST_TYPES
    const goals = inferGoals(w, {})
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority ?? 0).toBe(0)
    expect(goals.some((g) => g.type === GOAL_HUNT)).toBe(true)
    expect(PICKUP_FIRST_TYPES.has('freeze')).toBe(true)
    expect(PICKUP_FIRST_TYPES.has('star')).toBe(false)
  })
})

// ---------------------------------------------------------------- §47 multihunt-band

describe('§47 multiHunt 带门：只给「要拆家」的车排队', () => {
  it('缺省 multiHunt=0 / multiHuntBand=0（当前缺省关；历史曾为 2/6，以当前为准）', () => {
    expect(DEFAULT_GOAL_OPTIONS.multiHunt).toBe(0)
    expect(DEFAULT_GOAL_OPTIONS.multiHuntBand).toBe(0)
    const w = newWorld()
    positionPlayer(w, 5, 5, 'right')
    const a = placeEnemy(w, 14, 22, 'basic', 'up')
    const b = placeEnemy(w, 15, 21, 'basic', 'up')
    const far = placeEnemy(w, 20, 5, 'basic', 'down')
    Boolean(a)
    Boolean(b)
    Boolean(far)
    // 缺省关：只有主 HUNT 一个槽
    expect(inferGoals(w, {}).filter((g) => g.type === GOAL_HUNT)).toHaveLength(1)
  })

  it('multiHunt=2 + multiHuntBand=6：追加槽只含 dBase≤6 的车，带外车被过滤', () => {
    const w = newWorld()
    positionPlayer(w, 5, 5, 'right')
    // 全部 dir=up 且在基地区列之外 ⇒ 不触发 DEFEND（isRetreatingHarmlessDefendTarget）
    const inBand = [
      placeEnemy(w, 14, 22, 'basic', 'up'), // dBase 4
      placeEnemy(w, 15, 21, 'basic', 'up'), // dBase 6
      placeEnemy(w, 16, 22, 'basic', 'up'), // dBase 6
    ]
    const outBand = placeEnemy(w, 20, 5, 'basic', 'down') // dBase 27
    for (const t of inBand) expect(dBaseOf(t)).toBeLessThanOrEqual(6)
    expect(dBaseOf(outBand)).toBeGreaterThan(6)

    const hunts = inferGoals(w, { multiHunt: 2, multiHuntBand: 6 }).filter(
      (g) => g.type === GOAL_HUNT,
    )
    // 主目标 + 2 个追加槽 = 3；带外车不得进队列
    expect(hunts).toHaveLength(3)
    const ids = new Set(hunts.map((g) => g.trackId))
    for (const t of inBand) expect(ids.has(t.id)).toBe(true)
    expect(ids.has(outBand.id)).toBe(false)
  })
})

// ---------------------------------------------------------------- §60 opfire-hunt

describe('§60 HUNT 顺路开火与躲弹解耦', () => {
  it('opfireHunt 缺省开；HUNT 走位期间顺路开火置 firing 且 opfireFired=true，关掉则从不触发', () => {
    const run = (opfireHunt: boolean): { opfireTicks: number; fireTicks: number } => {
      const w = newWorld()
      positionPlayer(w, 3, 20, 'right')
      w.player!.lastFire = w.frame * TICK_MS // 刚开火 ⇒ 直射（tryDirectFire）冷却中，只剩顺路开火
      const e = placeEnemy(w, 8, 20, 'basic', 'up') // 正前方 5 格、横向 0
      const ctl = new GoalController(w, { opfireHunt })
      ctl.setGoals([huntGoalOf(e)])
      const sim = new Simulation(w, ctl)
      let opfireTicks = 0
      let fireTicks = 0
      for (let t = 0; t < 80; t++) {
        sim.tick()
        if (ctl.opfireFired) opfireTicks += 1
        if (ctl.firing) fireTicks += 1
        ctl.endFrame()
      }
      return { opfireTicks, fireTicks }
    }
    const on = run(true)
    expect(on.opfireTicks).toBeGreaterThan(0)
    expect(on.fireTicks).toBeGreaterThan(0)
    const off = run(false)
    expect(off.opfireTicks).toBe(0)
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.opfireHunt).toBe(true)
  })

  it('只有定点射击（firing && !opfireFired）才压掉躲弹；顺路开火仍照常躲弹', () => {
    const w = newWorld()
    positionPlayer(w, 10, 10, 'right')
    const p = w.player!
    const pcx = p.x + p.w / 2
    const pcy = p.y + p.h / 2
    // 敌方子弹沿轴线从上方落下（arrival 10 拍 ≥ EVADE_MIN_TICKS=8），左右可横移
    w.bullets.push(
      makeBullet({
        x: pcx - 3,
        y: pcy - 40,
        w: 6,
        h: 6,
        dir: 'down',
        speed: 4,
        allegiance: 'enemy',
        isPlayer: false,
        ownerId: 5,
        alive: true,
      }),
    )
    const config = {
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
      huntEvadeMuzzleMode: 'any' as const,
      huntEvadeMuzzleMinDist: 0,
      huntEvadeMuzzleCells: 8,
      huntEvadeMuzzleHold: 4,
      huntIceCommit: true,
      dodge: false,
      baseFlatFace: 0,
    }
    const mkCtx = (firing: boolean, opfireFired: boolean): SurvivalContext => ({
      firing,
      opfireFired,
      turnFireDir: null,
      carveCell: null,
      goalCell: { col: 20, row: 10 },
      stanceCell: null,
      goalType: GOAL_HUNT_CONST,
      goalTargetKind: 2,
      standingAtGoal: false,
      baseFallbackActive: false,
      fenceActive: false,
      defendPeriod: false,
      config: config as SurvivalContext['config'],
      state: emptySurvivalState(),
    })
    const probe = (firing: boolean, opfireFired: boolean): MoveProposal => {
      const out: MoveProposal = {
        source: 'evade',
        triggered: false,
        dir: null,
        priority: 20,
        gate: 'force',
        holdTicks: 0,
        replan: false,
        cancelFire: false,
      }
      evadeProposal(out, w, p, { dir: 'right', moveSrc: 'drive' }, mkCtx(firing, opfireFired))
      return out
    }
    // 不开火：照常躲
    const idle = probe(false, false)
    expect(idle.triggered).toBe(true)
    expect(idle.dir).not.toBeNull()
    // 顺路开火（opfireFired）：仍然躲弹
    const opfire = probe(true, true)
    expect(opfire.triggered).toBe(true)
    expect(opfire.dir).not.toBeNull()
    // 定点射击提交（firing && !opfireFired）：不躲弹
    const commit = probe(true, false)
    expect(commit.triggered).toBe(false)
    expect(commit.dir).toBeNull()
  })
})

// ---------------------------------------------------------------- §62 opfire-lateral

describe('§62 顺路开火横向容差与死支清理', () => {
  it('缺省 opfireLateral=1.0：横向 ≤1.0 格可打、>1.0 格不打；OPFIRE_LATERAL_CELLS 保持 0.75（cellCanShoot 旧口径）', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.opfireLateral).toBe(1.0)
    expect(OPFIRE_LATERAL_CELLS).toBe(0.75)

    const mk = (offCells: number): { ctl: GoalController; p: Tank } => {
      const w = newWorld()
      positionPlayer(w, 3, 20, 'right')
      const e = placeEnemy(w, 8, 20, 'basic', 'up')
      // 以玩家中心为基准偏移（opportunisticFire 用中心差）
      e.y = w.player!.y + w.player!.h / 2 - e.h / 2 + offCells * CELL
      const stub = {
        world: w,
        opfireLateral: 1.0,
        opfireMaxCells: 5,
        shootMinScore: 0.02,
        breachFire: false,
        breachWorthwhile: () => false,
        futureLeadScore: () => 0,
        dodgedShotHitsBase: () => false,
      } as unknown as GoalController
      return { ctl: stub, p: w.player! }
    }
    expect(opportunisticFire(mk(0).ctl, mk(0).p)).toBe(true)
    expect(opportunisticFire(mk(0.9).ctl, mk(0.9).p)).toBe(true)
    expect(opportunisticFire(mk(1.0).ctl, mk(1.0).p)).toBe(true)
    expect(opportunisticFire(mk(1.1).ctl, mk(1.1).p)).toBe(false)

    // cellCanShoot / fire-route 仍用 0.75 旧口径：0.6 格可、0.9 格不可
    const cellCase = (offCells: number): boolean => {
      const w = newWorld()
      positionPlayer(w, 3, 20, 'right')
      const e = placeEnemy(w, 7, 20, 'basic', 'up')
      const cellCenterY = (20 + 0.5) * CELL
      e.y = cellCenterY - e.h / 2 + offCells * CELL
      return cellCanShoot(new GoalController(w, {}), { col: 3, row: 20 }, 'right')
    }
    expect(cellCase(0.6)).toBe(true)
    expect(cellCase(0.9)).toBe(false)
  })

  it('turnFireHunt 死支已删：src/ai/rule 全量不含该标识符', () => {
    const root = join(import.meta.dir, '../../src/ai/rule')
    const walk = (d: string, out: string[] = []): string[] => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, ent.name)
        if (ent.isDirectory()) walk(full, out)
        else if (ent.name.endsWith('.ts')) out.push(full)
      }
      return out
    }
    const files = walk(root).map((full) => ({
      rel: relative(root, full).split('\\').join('/'),
      src: readFileSync(full, 'utf8'),
    }))
    expect(files.length).toBeGreaterThan(0)
    for (const { rel, src } of files) {
      expect(src.includes('turnFireHunt'), `${rel} 仍含 turnFireHunt`).toBe(false)
    }
    expect(Object.hasOwn(DEFAULT_GOAL_CONTROLLER_OPTIONS, 'turnFireHunt')).toBe(false)
  })
})

// ---------------------------------------------------------------- §66 bullet-order

describe('§66 弹道模型：碰撞顺序与提前量可达性', () => {
  it('碰撞顺序 = 越界 → 地形 → 坦克：同拍越界与坦克重叠判 oob；同拍地形与坦克重叠判地形', () => {
    // 越界先于坦克：子弹飞出右边界的那一拍正好与界外敌车重叠
    const w = newWorld()
    const p = w.player!
    p.x = 24 * CELL
    p.y = 10 * CELL
    p.dir = 'right'
    const bv = 3
    const sx = p.x + p.w / 2 - 3 + p.w / 2
    const trace = createShotTrace()
    // 敌车放在界外（x > FIELD），第 2 拍子弹 x=419 > FIELD 时与车体重叠
    const ex = FIELD + 4
    const ey = p.y
    predictShotAt(w, p.x, p.y, p.w, p.h, bv, { x: ex, y: ey } as Tank, 'right', true, trace)
    expect(trace.blockKind).toBe('oob')
    expect(trace.hitTick).toBe(-1)
    expect(sx).toBeGreaterThan(FIELD - 10) // 构造确实贴着右界

    // 地形先于坦克：钢与敌车在同一拍被弹带覆盖 ⇒ blocked(steel)，不算命中
    const w2 = newWorld()
    const p2 = w2.player!
    p2.x = 8 * CELL
    p2.y = 12 * CELL
    p2.dir = 'right'
    const bv2 = 3
    const sx2 = p2.x + p2.w / 2 - 3 + p2.w / 2
    const sy2 = p2.y + p2.h / 2 - 3
    // 第 1 拍弹带 x∈[sx2+3, sx2+9]，取该带覆盖的一格放钢，敌车同拍与之重叠
    const t1x = sx2 + bv2
    const col = Math.floor((t1x + 3) / CELL)
    const row = Math.floor(sy2 / CELL)
    w2.tileMap.grid[row]![col] = 'steel'
    const hitX = t1x + 6 - 0.5
    const trace2 = createShotTrace()
    predictShotAt(
      w2,
      p2.x,
      p2.y,
      p2.w,
      p2.h,
      bv2,
      { x: hitX, y: sy2 - 2 } as Tank,
      'right',
      true,
      trace2,
    )
    expect(trace2.blockKind).toBe('steel')
    expect(trace2.hitTick).toBe(-1)
  })

  it('leadReachCheck 缺省开：外推命中位置 2×2 足迹落在砖上 ⇒ 该提前量解被否决（开关翻转）', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.leadReachCheck).toBe(true)
    expect(new GoalController(newWorld()).leadReachCheck).toBe(true)

    // 几何：玩家 (10,10) 朝右；敌车 (14,8) 以 vy=2 下移穿越弹道；
    // 命中拍 t=8 时敌车 2×2 足迹覆盖第 9 行 —— 在第 9 行铺砖。
    const mk = (): { w: World; p: Tank; e: Tank } => {
      const w = newWorld()
      positionPlayer(w, 10, 10, 'right')
      const e = placeEnemy(w, 14, 8, 'basic', 'down')
      e.vy = 2
      e.moving = true
      w.tileMap.grid[9]![14] = 'brick'
      w.tileMap.grid[9]![15] = 'brick'
      return { w, p: w.player!, e }
    }
    const reach = mk()
    const bv = nextShotSpeed(reach.w, reach.p)
    const reachTrace = createShotTrace()
    predictShotAt(
      reach.w,
      reach.p.x,
      reach.p.y,
      reach.p.w,
      reach.p.h,
      bv,
      reach.e,
      'right',
      false,
      reachTrace,
    )
    const live = reachTrace.hitTick
    expect(live).toBeGreaterThan(0)
    const ctlProbe = new GoalController(reach.w, {})
    expect(footprintBlocked(ctlProbe, reach.e, live)).toBe(true)

    const run = (leadReachCheck: boolean): boolean => {
      const { w, p, e } = mk()
      const ctl = new GoalController(w, { leadReachCheck })
      ctl.setGoals([huntGoalOf(e)])
      ctl.trackedId = e.id
      ctl.trackedHp = e.hp
      return tryDirectFire(ctl, p, GOAL_HUNT)
    }
    expect(run(true)).toBe(false) // 足迹被砖挡 ⇒ 否决
    expect(run(false)).toBe(true) // 旧臂：照常给这一枪
  })

  it('HOLD_REINJECT_TICKS=24（驱动层重注入阈值；消费方在 tools/ 面板，src 内只钉常量）', () => {
    expect(HOLD_REINJECT_TICKS).toBe(24)
  })

  it('fireBox 不设缺省：src/ai/rule 无 fireBox，也没有 RULE_FIRE_BOX 环境旋钮', () => {
    const root = join(import.meta.dir, '../../src/ai/rule')
    const walk = (d: string, out: string[] = []): string[] => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, ent.name)
        if (ent.isDirectory()) walk(full, out)
        else if (ent.name.endsWith('.ts')) out.push(full)
      }
      return out
    }
    for (const full of walk(root)) {
      const src = readFileSync(full, 'utf8')
      expect(src.includes('fireBox'), `${relative(root, full)} 仍含 fireBox`).toBe(false)
      expect(src.includes('RULE_FIRE_BOX'), `${relative(root, full)} 仍含 RULE_FIRE_BOX`).toBe(
        false,
      )
    }
  })
})

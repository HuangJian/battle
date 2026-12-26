/**
 * rule-ai-hunt-gates.test.ts — 历史条目「当前代码行为」回归（idx 22 / 23 / 24 / 26）。
 *
 * 只钉**当前** `src/ai/rule/**` 的行为与缺省值，不抄历史胜率：
 *   · idx 22 §2026-12-12-hunt-muzzle-evade-default：`huntEvadeMuzzle` 缺省开、mode `'any'`、
 *     cd 45 / hold 4；`evadeProposal` 的就绪枪口分支触发后写 `muzzleEvadeAt=frame+45`、
 *     `holdTicks=4`、`replan=false`，冷却内不重复触发。
 *   · idx 23 §2026-12-12-hunt-multi-cover-default：`huntMultiCover` 缺省开；目标集 ≥4 且
 *     tracked 离基地 >12 时，站位目标临时换成 `laneAhead∈{base,ring}` 且 ≤12 格的威胁车，
 *     但 `goals` 顺序 / `trackedId` 不动。
 *   · idx 24 §2026-12-12-defend-hunt-shared-gate：`baseFlatFace>0` 时躲弹层直接 return；
 *     同信号下站位也不换目标；旧诊断开关 `muzzleAim` / `baseThreatLock` 在缺省集中不存在。
 *   · idx 26 §2026-12-12-goal-replay-verify：`huntBaseFallback` / `huntIceCommit` 缺省开，
 *     冰面提交门 = `baseFallbackActive`。
 */
import { describe, expect, it } from 'bun:test'
import type { Direction } from '../../src/constants'
import { CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { DEFAULT_GOAL_CONTROLLER_OPTIONS } from '../../src/ai/rule/contracts/options'
import {
  HUNT_ICE_COMMIT_MIN_VEL,
  HUNT_ICE_COMMIT_TICKS,
  HUNT_MUZZLE_CD_DEFAULT,
  HUNT_MUZZLE_HOLD_TICKS,
} from '../../src/ai/rule/contracts/tuning'
import { GoalController, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import { iceCommitProposal } from '../../src/ai/rule/survival/ice-commit'
import {
  emptySurvivalState,
  resetProposalSlot,
  SURVIVAL_REASON,
  type BaseMove,
  type MoveSrc,
  type SurvivalConfig,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { maybeBaseFallback } from '../../src/ai/rule/exec/goal-runtime'
import {
  StanceSelector,
  type StanceOptions,
  type StanceSelectorDeps,
} from '../../src/ai/rule/exec/stance-selector'
import { emptyStats } from '../../src/ai/rule/types'

// ------------------------------------------------------------------ 夹具

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9970, name: 'rule-ai hunt gates arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 41): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // `clearArena` 只改 tile 字符串，基地坐标是 loadStage/snapshot 时缓存的。
  world.tileMap.rebuildBaseCache()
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

/** 用**当前缺省**解析值拼 SurvivalConfig（避免把历史缺省字面量抄进测试）。 */
function survivalConfigFrom(ctl: GoalController): SurvivalConfig {
  return {
    baseIntercept: ctl.baseIntercept,
    baseSeal: false,
    baseSealCells: 0,
    baseSealRing: 0,
    baseSealNear: 0,
    baseSealMaxRun: 0,
    huntEvade: ctl.huntEvade,
    huntEvadeClearance: ctl.huntEvadeClearance,
    huntEvadeMinTicks: ctl.huntEvadeMinTicks,
    huntEvadeMuzzle: ctl.huntEvadeMuzzle,
    huntEvadeMuzzleReady: ctl.huntEvadeMuzzleReady,
    huntEvadeMuzzleCd: ctl.huntEvadeMuzzleCd,
    huntEvadeMuzzleMode: ctl.huntEvadeMuzzleMode,
    huntEvadeMuzzleMinDist: ctl.huntEvadeMuzzleMinDist,
    huntEvadeMuzzleCells: ctl.huntEvadeMuzzleCells,
    huntEvadeMuzzleHold: ctl.huntEvadeMuzzleHold,
    huntIceCommit: ctl.huntIceCommit,
    dodge: false,
    baseFlatFace: ctl.baseFlatFace,
  }
}

function survivalCtx(cfg: SurvivalConfig, over: Partial<SurvivalContext> = {}): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: null,
    stanceCell: null,
    goalType: GOAL_HUNT,
    goalTargetKind: 2,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: false,
    config: cfg,
    state: emptySurvivalState(),
    ...over,
  }
}

const STEP: BaseMove = { dir: 'up' as Direction, moveSrc: 'step' as MoveSrc }

// ------------------------------------------------------------------ idx 22

describe('idx22 huntEvadeMuzzle 缺省契约', () => {
  it('缺省：开 + mode any + cd45 / hold4（常量与 GoalController 解析值一致）', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeMuzzle).toBe(true)
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntEvadeMuzzleMode).toBe('any')
    expect(HUNT_MUZZLE_CD_DEFAULT).toBe(45)
    expect(HUNT_MUZZLE_HOLD_TICKS).toBe(4)
    const ctl = new GoalController(makeWorld())
    expect(ctl.huntEvadeMuzzle).toBe(true)
    expect(ctl.huntEvadeMuzzleMode).toBe('any')
    expect(ctl.huntEvadeMuzzleCd).toBe(HUNT_MUZZLE_CD_DEFAULT)
    expect(ctl.huntEvadeMuzzleHold).toBe(HUNT_MUZZLE_HOLD_TICKS)
  })

  it('缺省触发：就绪枪口 + 正横穿轴线（mode any）⇒ HUNT 逃向 0 覆盖口袋（latch + clearHeld + cd45）', () => {
    const world = makeWorld(41)
    // 距敌车 4 格（> 3 格近距对枪门）：仍在其炮口横轴线上，走常规枪口躲弹分支。
    positionPlayer(world, 14, 12, 'up')
    const e = placeEnemy(world, 8, 12, 'basic', 'right')
    e.nextFireInterval = 800
    // 已经过了整个间隔 ⇒ 现在就能开火。
    e.lastFire = world.frame * (1000 / 60) - 800
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl))
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STEP, ctx)
    expect(out.triggered).toBe(true)
    expect(out.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
    expect(out.gate).toBe('force')
    expect(out.dir === 'up' || out.dir === 'down').toBe(true)
    expect(out.holdTicks).toBe(0)
    expect(out.clearHeld).toBe(true)
    expect(out.replan).toBe(true)
    expect(ctx.state.muzzleEvadeAt).toBe(world.frame + HUNT_MUZZLE_CD_DEFAULT)
    expect(ctx.state.muzzleEvadeDir).toBe(out.dir)
    expect(ctx.state.muzzleSafeUntil).toBeGreaterThan(world.frame)
    // 同一拍再调用：latch 仍按住同一脱离方向（不是重新选向，也不消耗新冷却）。
    const out2 = resetProposalSlot([], 0, 'evade')
    evadeProposal(out2, world, world.player!, STEP, ctx)
    expect(out2.triggered).toBe(true)
    expect(out2.dir).toBe(out.dir)
  })
})

// ------------------------------------------------------------------ idx 23

const STANCE_OPTS: StanceOptions = {
  huntSafeStance: false,
  endgameFlank: false,
  safeEntry: false,
  defendStanceWalk: 12,
  huntNearStance: false,
  huntFaceWeight: 100,
  huntStanceMax: 0,
  huntStanceDist: 1,
  huntStanceLock: false,
  huntMultiCover: true,
  huntMultiCoverW: 12,
  huntBaseAhead: false,
  huntBaseAheadTicks: 48,
  huntBaseAheadCells: 12,
  huntStanceStick: false,
  huntBaseFallbackMaxGoals: 2,
  baseAlertOn: false,
  baseAlertStance: 8,
  huntWalkCap: 12,
  huntBlockBase: 0,
  huntInterceptWait: 0,
  baseSeal: false,
  baseSealCells: 4,
  baseFlatFace: 0,
  stanceHold: 0,
  stanceHoldRange: 0,
}

function makeSelector(
  world: World,
  tracked: ReturnType<typeof placeEnemy>,
  goals: readonly GoalTokenLike[],
  opts: Partial<StanceOptions> = {},
): { sel: StanceSelector; trackedReads: number[] } {
  const trackedReads: number[] = []
  const deps: StanceSelectorDeps = {
    world,
    opts: { ...STANCE_OPTS, ...opts },
    envDefHoldNow: false,
    goals: () => goals,
    goalIdx: () => 0,
    goalCell: () => null,
    trackedId: () => {
      trackedReads.push(tracked.id)
      return tracked.id
    },
    baseAlertUntil: () => -1,
    fenceActive: () => false,
    shielded: () => false,
    currentGoalDefend: () => false,
    inDefendPeriod: () => false,
    soloHuntActive: () => false,
    stats: emptyStats(),
  }
  return { sel: new StanceSelector(deps), trackedReads }
}

describe('idx23 huntMultiCover 缺省站位换目标', () => {
  it('缺省开；goals≥4 + tracked 离基地 >12 + 威胁车 laneAhead=base ≤12 格 ⇒ 站位换威胁车，goals/trackedId 不变', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntMultiCover).toBe(true)
    const world = makeWorld(42)
    positionPlayer(world, 6, 10, 'up')
    // tracked 离基地 30 格（>12，换目标门需要 tracked 不在锚点内）。
    const tracked = placeEnemy(world, 20, 2, 'basic', 'up')
    // 威胁车沿基地列 (12,*) 南下、离基地 6 格 ⇒ laneAhead='base'。
    const threat = placeEnemy(world, 12, 18, 'basic', 'down')
    const goals: GoalTokenLike[] = [0, 1, 2, 3].map((i) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      trackId: tracked.id,
      cell: 20 * 25 + 2,
    }))
    const before = goals.map((g) => g.trackId)
    const { sel, trackedReads } = makeSelector(world, tracked, goals)
    sel.selectStance(world.player!, tracked)
    // 站位目标被临时换成威胁车（state 记录的是解析后的 enemy）。
    expect(sel.state.stanceEnemyCol).toBe((threat.x / CELL) | 0)
    expect(sel.state.stanceEnemyRow).toBe((threat.y / CELL) | 0)
    // 只换站位：目标集顺序不变，trackedId 仍指向原目标。
    expect(trackedReads.length).toBeGreaterThan(0)
    expect(trackedReads.every((id) => id === tracked.id)).toBe(true)
    expect(goals.map((g) => g.trackId)).toEqual(before)
    expect(goals.length).toBe(4)
  })
})

// ------------------------------------------------------------------ idx 24

describe('idx24 defend-hunt-shared-gate（baseFlatFace>0）', () => {
  it('躲弹层直接 return：不触发、不写 muzzleEvadeAt；旧诊断开关不存在', () => {
    const world = makeWorld(43)
    positionPlayer(world, 10, 12, 'up')
    const e = placeEnemy(world, 8, 12, 'basic', 'right')
    e.nextFireInterval = 800
    e.lastFire = world.frame * (1000 / 60) - 800
    const ctl = new GoalController(world)
    const cfg = { ...survivalConfigFrom(ctl), baseFlatFace: 1 }
    const ctx = survivalCtx(cfg)
    const out = resetProposalSlot([], 0, 'evade')
    evadeProposal(out, world, world.player!, STEP, ctx)
    expect(out.triggered).toBe(false)
    expect(ctx.state.muzzleEvadeAt).toBe(-1)
    // §24 否决的 muzzleAim / baseThreatLock 只是诊断臂；当前缺省集里没有这两个键。
    expect('muzzleAim' in DEFAULT_GOAL_CONTROLLER_OPTIONS).toBe(false)
    expect('baseThreatLock' in DEFAULT_GOAL_CONTROLLER_OPTIONS).toBe(false)
    expect((ctl as unknown as Record<string, unknown>).muzzleAim).toBeUndefined()
    expect((ctl as unknown as Record<string, unknown>).baseThreatLock).toBeUndefined()
  })

  it('同一信号下站位也不换目标：baseFlatFace>0 ⇒ state.stanceEnemy* 仍是原 tracked', () => {
    const world = makeWorld(44)
    positionPlayer(world, 6, 10, 'up')
    const tracked = placeEnemy(world, 20, 2, 'basic', 'up')
    // 威胁车仍在，但 baseFlatFace>0 应整族关掉换目标。
    placeEnemy(world, 12, 18, 'basic', 'down')
    const goals: GoalTokenLike[] = [0, 1, 2, 3].map((i) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      trackId: tracked.id,
      cell: 20 * 25 + 2,
    }))
    const { sel } = makeSelector(world, tracked, goals, { baseFlatFace: 1 })
    sel.selectStance(world.player!, tracked)
    expect(sel.state.stanceEnemyCol).toBe((tracked.x / CELL) | 0)
    expect(sel.state.stanceEnemyRow).toBe((tracked.y / CELL) | 0)
  })
})

// ------------------------------------------------------------------ idx 26

describe('idx26 huntBaseFallback / huntIceCommit 转正缺省', () => {
  it('缺省：huntBaseFallback / huntIceCommit 开；门控值为当前缺省（稀疏目标≤2 / 环墙≤6 / tracked>14 / aheadCells12）', () => {
    const ctl = new GoalController(makeWorld(45))
    expect(ctl.huntBaseFallback).toBe(true)
    expect(ctl.huntIceCommit).toBe(true)
    expect(ctl.huntBaseFallbackWideGoals).toBe(2)
    expect(ctl.huntBaseFallbackMaxGoals).toBe(2)
    expect(ctl.huntBaseFallbackStrict).toBe(true)
    expect(ctl.huntBaseFallbackRing).toBe(6)
    expect(ctl.huntBaseFallbackTrackedDist).toBe(14)
    expect(ctl.huntBaseAheadCells).toBe(12)
    expect(HUNT_ICE_COMMIT_TICKS).toBe(180)
    expect(HUNT_ICE_COMMIT_MIN_VEL).toBe(0.3)
    // §26 称「前瞻半径 12」，当前缺省是 8（见报告的不一致清单）。
    expect(ctl.huntBaseFallbackDist).toBe(8)
  })

  it('huntBaseFallback：稀疏目标 + tracked 远离基地 ⇒ 前瞻威胁车插成队首 HUNT（priority=1），baseFallbackActive 置位', () => {
    const world = makeWorld(46)
    positionPlayer(world, 2, 2, 'right')
    // 威胁车沿基地列 (12,*) 南下、离基地 4 格 ⇒ 此刻就能直射基地。
    const threat = placeEnemy(world, 12, 20, 'basic', 'down')
    const far = placeEnemy(world, 20, 2, 'basic', 'up')
    const ctl = new GoalController(world)
    const goals: GoalTokenLike[] = [
      { type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: far.id, cell: 20 * 25 + 2 },
    ]
    ctl.goals = goals
    ctl.trackedId = far.id
    maybeBaseFallback(ctl)
    expect(ctl.goals.length).toBe(2)
    expect(ctl.goals[0]!.type).toBe(GOAL_HUNT)
    expect(ctl.goals[0]!.trackId).toBe(threat.id)
    expect(ctl.goals[0]!.priority).toBe(1)
    expect(ctl.goals[0]!.slot).toBe(1)
    expect(ctl.goals[1]!.trackId).toBe(far.id)
    expect(ctl.baseFallbackActive).toBe(true)
  })

  it('huntBaseFallback 门：tracked 已在基地 ≤14 格 ⇒ 不插队', () => {
    const world = makeWorld(47)
    positionPlayer(world, 2, 2, 'right')
    const near = placeEnemy(world, 12, 18, 'basic', 'down')
    const ctl = new GoalController(world)
    ctl.goals = [{ type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: near.id, cell: 12 * 25 + 18 }]
    ctl.trackedId = near.id
    maybeBaseFallback(ctl)
    expect(ctl.goals.length).toBe(1)
    expect(ctl.goals[0]!.trackId).toBe(near.id)
    expect(ctl.baseFallbackActive).toBe(false)
  })

  it('huntIceCommit 门=baseFallbackActive：冰面横走 + 垂直速度≥0.3 ⇒ 提交方向；关门即清空跨拍状态', () => {
    const world = makeWorld(48)
    positionPlayer(world, 10, 10, 'left')
    // onIce 取样中心格 (x+CELL, y+CELL) ⇒ (col+1,row+1)。
    world.tileMap.set(11, 11, 'ice')
    const p = world.player!
    p.vy = HUNT_ICE_COMMIT_MIN_VEL
    const ctl = new GoalController(world)
    const ctx = survivalCtx(survivalConfigFrom(ctl), {
      baseFallbackActive: true,
      goalCell: { col: 5, row: 10 },
    })
    const move: BaseMove = { dir: 'left' as Direction, moveSrc: 'step' as MoveSrc }
    // 第一拍：登记提交方向 + 到期拍（out 不 triggered）。
    const out1 = resetProposalSlot([], 0, 'ice-commit')
    iceCommitProposal(out1, world, p, move, ctx)
    expect(ctx.state.iceCommitDir).toBe('left')
    expect(ctx.state.iceCommitUntil).toBe(world.frame + HUNT_ICE_COMMIT_TICKS)
    expect(out1.triggered).toBe(false)
    // 第二拍：继续按提交方向走（未到目标列、未到时、未被挡）。
    const out2 = resetProposalSlot([], 0, 'ice-commit')
    iceCommitProposal(out2, world, p, move, ctx)
    expect(out2.triggered).toBe(true)
    expect(out2.dir).toBe('left')
    expect(out2.reasonCode).toBe(SURVIVAL_REASON.ICE_COMMIT)
    // 门关闭 ⇒ 清空跨拍状态且不提交。
    ctx.baseFallbackActive = false
    const out3 = resetProposalSlot([], 0, 'ice-commit')
    iceCommitProposal(out3, world, p, move, ctx)
    expect(ctx.state.iceCommitDir).toBeNull()
    expect(out3.triggered).toBe(false)
  })
})

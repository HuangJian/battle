/**
 * rule-ai-stance-selector.test.ts — P4 站位选择收敛单测（plan P4）。
 *
 * 钉：
 *   · `StanceSelector` 策略链可单独测试（冰期炮位 / 锁定门 / 通用选位 + lastStrategy）；
 *   · `goal-shoot.ts` 兼容门面保留选位器重导出（旧 tools/tests import 不变）；
 *   · `predict/safe-entry.ts` 安全切入共享谓词。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import {
  StanceSelector,
  emptyStanceState,
  type StanceOptions,
  type StanceSelectorDeps,
} from '../../src/ai/rule/exec/stance-selector'
import { emptyStats, GOAL_HUNT } from '../../src/ai/rule/types'
import * as goalShoot from '../../src/ai/rule/goal-shoot'
import * as shootStance from '../../src/ai/rule/goals/shoot-stance'
import { pickSafeEntryDir, safeStep, stanceCellUnsafe } from '../../src/ai/rule/predict/safe-entry'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9939, name: 'stance selector arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(41)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  positionPlayer(world, 6, 10, 'up')
  return world
}

const OPTS: StanceOptions = {
  huntSafeStance: false,
  endgameFlank: false,
  safeEntry: false,
  defendStanceStick: false,
  defendStanceLock: false,
  defendStanceWalk: 12,
  defendFarFallback: false,
  huntNearStance: false,
  huntFaceWeight: 100,
  huntStanceMax: 0,
  huntStanceDist: 1,
  huntHoldCell: false,
  huntStanceLock: false,
  huntStanceEta: false,
  huntStancePath: false,
  huntMultiCover: false,
  huntMultiCoverW: 0,
  huntBaseAhead: false,
  huntBaseAheadTicks: 30,
  huntBaseAheadCells: 12,
  huntStanceStick: false,
  huntBaseFallbackMaxGoals: 2,
  baseAlertOn: false,
  baseAlertStance: 8,
  huntSideSwitch: false,
  huntWalkStance: false,
  huntWalkCap: 12,
  huntBlockBase: 0,
  huntIntercept: false,
  huntInterceptWait: 0,
  baseSeal: false,
  baseSealStance: false,
  baseSealCells: 4,
  baseFlatFace: 0,
  stanceHold: 0,
  stanceHoldRange: 0,
}

function makeSelector(
  world: World,
  enemy: ReturnType<typeof placeEnemy>,
  opts: Partial<StanceOptions> = {},
): StanceSelector {
  const deps: StanceSelectorDeps = {
    world,
    opts: { ...OPTS, ...opts },
    envDefHoldNow: false,
    goals: () => [
      {
        type: GOAL_HUNT,
        targetKind: 2,
        cell: enemy.x / CELL + 25 * (enemy.y / CELL),
        trackId: enemy.id,
      },
    ],
    goalIdx: () => 0,
    goalCell: () => ({ col: (enemy.x / CELL) | 0, row: (enemy.y / CELL) | 0 }),
    trackedId: () => enemy.id,
    baseAlertUntil: () => -1,
    fenceActive: () => false,
    shielded: () => false,
    currentGoalDefend: () => false,
    inDefendPeriod: () => false,
    soloHuntActive: () => false,
    stats: emptyStats(),
  }
  return new StanceSelector(deps)
}

describe('StanceSelector 策略链（可单测）', () => {
  it('emptyStanceState 初值与旧 controller 字段口径一致', () => {
    const st = emptyStanceState()
    expect(st.stanceCell).toBeNull()
    expect(st.stanceFace).toBe(0)
    expect(st.lastStrategy).toBe('')
    expect(st.coverFrame).toBe(-999999)
    expect(st.baseAheadFrame).toBe(-999999)
  })

  it('冰期炮位策略命中并写 lastStrategy=freeze', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    w.freezeTimer = 100
    const sel = makeSelector(w, e)
    const d = sel.selectStance(w.player!, e)
    expect(d.cell).not.toBeNull()
    expect(d.face).toBe(0)
    expect(sel.state.lastStrategy).toBe('freeze')
    expect(sel.state.stanceCell).toEqual(d.cell)
  })

  it('通用选位命中且状态提交一致；开启时间锁后第二拍走 lock 门', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    const sel = makeSelector(w, e)
    const first = sel.selectStance(w.player!, e)
    expect(first.cell).not.toBeNull()
    expect(sel.state.lastStrategy).toBe('pick-stance')
    expect(sel.state.stanceCell).toEqual(first.cell)
    expect(sel.state.stanceFace).toBe(first.face)

    const locked = makeSelector(w, e, { huntStanceLock: true })
    const d1 = locked.selectStance(w.player!, e)
    expect(d1.cell).not.toBeNull()
    const d2 = locked.selectStance(w.player!, e)
    expect(d2.cell).toEqual(d1.cell)
    expect(locked.state.lastStrategy).toBe('lock')
    expect(locked.state.stanceLockEnemy).toBe(e.id)
  })
})

describe('goal-shoot 兼容重导出与 safe-entry 谓词', () => {
  it('goal-shoot 仍导出原选位器（与 goals/shoot-stance 同引用）', () => {
    expect(goalShoot.pickStanceCell).toBe(shootStance.pickStanceCell)
    expect(goalShoot.pickInterceptSpot).toBe(shootStance.pickInterceptSpot)
    expect(goalShoot.pickSnipeSpot).toBe(shootStance.pickSnipeSpot)
    expect(goalShoot.pickHopCellEV).toBe(shootStance.pickHopCellEV)
    expect(goalShoot.predictCoverageAt).toBe(shootStance.predictCoverageAt)
    expect(goalShoot.uncoveredMuzzles).toBe(shootStance.uncoveredMuzzles)
    expect(goalShoot.expectAtCell).toBe(shootStance.expectAtCell)
    expect(typeof goalShoot.basePressure).toBe('function')
    expect(typeof goalShoot.shootTickAt).toBe('function')
    expect(typeof goalShoot.pickShootTarget).toBe('function')
  })

  it('safe-entry：无威胁时 safeStep 走原方向、安全格判定为 false、可给侧移方向', () => {
    const w = makeWorld()
    const p = w.player!
    const goal = { col: 6, row: 5 }
    expect(stanceCellUnsafe(w, p, { col: 6, row: 5 })).toBe(false)
    const st = safeStep(w, p, 'up', {
      goalCell: goal,
      threatStepWindow: 8,
      muzzleGate: false,
      muzzleGateMinRing: 0,
      muzzleGateTicks: 0,
      muzzleGateAllowBaseLane: false,
      shielded: false,
    })
    expect(st).toBe('up')
    // 无威胁时仍可按目标方位给出一个合法侧移候选（或 null），不抛错。
    const dir = pickSafeEntryDir(w, p, 'up', goal)
    expect(dir === null || ['left', 'right', 'down', 'up'].includes(dir)).toBe(true)
  })
})

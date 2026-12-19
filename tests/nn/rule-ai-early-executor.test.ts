/**
 * rule-ai-early-executor.test.ts — DECISIONS.md 2026-12-11 早期条目的「当前代码行为」回归钉。
 *
 * 这些条目正文稍后会从 DECISIONS.md 删除，本文件是它们唯一的知识载体：
 *   · E1  §2026-12-11-turn-defer：换向冷却内沿用 prevMoveDir（turnDefer 缺省开）。
 *   · E6  §2026-12-11-tick-aligned-fire-step：fireStepToward 缺省开，邻格开火只接受
 *         「不倒退、不增加曼哈顿距离」。
 *   · E17 §2026-12-11-hunt-parity-push：huntAnyTarget / huntRelaxMatch 缺省开；
 *         relax 收紧到带 trackId 的目标集；huntNearStance solo 门控。
 *   · E26 §2026-12-11-long-hunt：弹道按弹丸矩形覆盖的格判砖/钢；unblockStep 缺省开。
 *   · E30 §2026-12-11-entry-gate：入口门 = threatStep + threatStepWindow 的 safeStep 语义
 *         （`--gate-window 7` 是 tools/sim/human-replay 的 opt-in 映射，见报告）。
 *
 * 口径纪律：只断言**当前代码真实行为**（不抄历史胜率）；确定性夹具（seedWorld + 空场），
 * 无 Math.random。每项最多两种做法。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, TICK_MS } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import type { Cell } from '../../src/utils/pathfind'
import { clearArena, makeBullet, makeEmptyStage, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT, GOAL_NAVIGATE, emptyStats } from '../../src/ai/rule'
import { DEFAULT_GOAL_CONTROLLER_OPTIONS } from '../../src/ai/rule/contracts/options'
import { packMatchKey } from '../../src/ai/rule/goal-set'
import { THREAT_STEP_WINDOW_TICKS } from '../../src/ai/rule/predict/threat'
import { safeStep as safeStepOf } from '../../src/ai/rule/predict/safe-entry'
import { drive } from '../../src/ai/rule/exec/drive'
import { createShotTrace, predictShotAt } from '../../src/ai/rule/shot-model'
import {
  StanceSelector,
  type StanceOptions,
  type StanceSelectorDeps,
} from '../../src/ai/rule/exec/stance-selector'

// ────────────────────────────────────────────────────────────────────────────
// 夹具
// ────────────────────────────────────────────────────────────────────────────

/** 空场（只留基地鹰），无生成队列：确定性地只看执行器自身行为。 */
function makeWorld(seed = 21): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(makeEmptyStage(), 0)
  clearArena(w)
  // `clearArena` 只改 tile 字符串，基地坐标是 loadStage/snapshot 时缓存的。
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 1
  w.enemiesRemaining = 1
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return w
}

/** 把玩家放到 cell(col,row)（top-left 口径），清计时器，给确定速度/弹速。 */
function placePlayer(
  w: World,
  col: number,
  row: number,
  dir: Direction,
  over: Partial<Tank> = {},
): Tank {
  const p = w.player!
  p.x = col * CELL
  p.y = row * CELL
  p.dir = dir
  p.prevMoveDir = dir
  p.speed = 1
  p.bulletSpeed = 4
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1e9
  p.nextFireInterval = 400
  p.lastTurnMs = -1e9
  Object.assign(p, over)
  return p
}

// ────────────────────────────────────────────────────────────────────────────
// E1 §2026-12-11-turn-defer
// ────────────────────────────────────────────────────────────────────────────

describe('E1 turnDefer：换向冷却内沿用 prevMoveDir', () => {
  it('缺省开；冷却未过 deferTurn 返回已提交方向，冷却过了才换向', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.turnDefer).toBe(true)
    const w = makeWorld(1)
    const p = w.player!
    p.dir = 'right'
    p.prevMoveDir = 'right'
    const ctl = new GoalController(w)
    expect(ctl.turnDefer).toBe(true)

    // 5 拍前刚换过向（hard 冷却 200ms ≈ 12 拍）⇒ 仍处冷却。
    p.lastTurnMs = w.frame * TICK_MS - 5 * TICK_MS
    expect(ctl.deferTurn('up')).toBe('right')
    // 请求同向：永远直接返回。
    expect(ctl.deferTurn('right')).toBe('right')
    // 13 拍前换的 ⇒ 冷却已过，允许换向。
    p.lastTurnMs = w.frame * TICK_MS - 13 * TICK_MS
    expect(ctl.deferTurn('up')).toBe('up')
    // cd<=0：不做任何拦截。
    p.lastTurnMs = w.frame * TICK_MS
    w.rules = { ...w.rules, turnCooldownMs: 0 }
    expect(ctl.deferTurn('up')).toBe('up')
  })

  it('驾驶态 setMove：被退回的方向进 draftPreview（这一拍仍发旧方向）', () => {
    const w = makeWorld(2)
    const p = w.player!
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.lastTurnMs = w.frame * TICK_MS - 2 * TICK_MS

    const on = new GoalController(w, { turnDefer: true })
    on.driving = true
    on.setMove('up')
    expect(on.draftDir).toBe('up')
    expect(on.moveDir).toBe('right')

    const off = new GoalController(w, { turnDefer: false })
    off.driving = true
    off.setMove('up')
    expect(off.moveDir).toBe('up')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// E6 §2026-12-11-tick-aligned-fire-step
// ────────────────────────────────────────────────────────────────────────────

describe('E6 fireStepToward：邻格开火只接受「不倒退、不增加距离」', () => {
  it('缺省 fireStep / fireStepToward 均开，控制器解析一致', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.fireStep).toBe(true)
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.fireStepToward).toBe(true)
    const ctl = new GoalController(makeWorld(3))
    expect(ctl.fireStep).toBe(true)
    expect(ctl.fireStepToward).toBe(true)
  })

  it('唯一可打的邻格是 pref 反方向 ⇒ 缺省 null；旧臂（fireStepToward:false）才走', () => {
    // 玩家朝右，唯一能打的邻格在正下方（enemy 在下方、横向 0.5 格内）。
    const w = makeWorld(4)
    const p = placePlayer(w, 10, 10, 'right')
    placeEnemy(w, 10, 14, 'basic', 'left')

    const def = new GoalController(w, { fireStepToward: true })
    expect(def.fireStepDir(p, 'up')).toBeNull()

    const old = new GoalController(w, { fireStepToward: false })
    expect(old.fireStepDir(p, 'up')).toBe('down')
  })

  it('唯一可打的邻格比当前格离目标更远 ⇒ 缺省 null；旧臂才走', () => {
    // 目标在正上方 4 格；唯一能打的邻格在左侧（+1 格横向）。
    const w = makeWorld(5)
    const p = placePlayer(w, 10, 10, 'right')
    placeEnemy(w, 6, 10, 'basic', 'up')

    const def = new GoalController(w, { fireStepToward: true })
    def.goalCell = { col: 10, row: 6 }
    expect(def.fireStepDir(p, 'up')).toBeNull()

    const old = new GoalController(w, { fireStepToward: false })
    old.goalCell = { col: 10, row: 6 }
    expect(old.fireStepDir(p, 'up')).toBe('left')
  })
})

// ────────────────────────────────────────────────────────────────────────────
// E17 §2026-12-11-hunt-parity-push
// ────────────────────────────────────────────────────────────────────────────

describe('E17 hunt parity：anyTarget / relaxMatch / nearStance', () => {
  it('缺省 huntAnyTarget / huntRelaxMatch 均开', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntAnyTarget).toBe(true)
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntRelaxMatch).toBe(true)
    const ctl = new GoalController(makeWorld(6))
    expect(ctl.huntAnyTarget).toBe(true)
    expect(ctl.relaxMatch).toBe(true)
  })

  it('huntAnyTarget：HUNT 直接开火覆盖非跟踪敌车；关闭后只打跟踪车', () => {
    // 跟踪目标 T 在正上方、被钢墙挡住（四向无解）；另一辆 O 在正右方可打。
    function setup() {
      const w = makeWorld(7)
      const p = placePlayer(w, 10, 10, 'right', { bulletSpeed: 4 })
      const t = placeEnemy(w, 10, 6, 'basic', 'down')
      t.vx = 0
      t.vy = 0
      t.moving = false
      w.tileMap.grid[8]![10] = 'steel'
      const o = placeEnemy(w, 15, 10, 'basic', 'down')
      o.vx = 0
      o.vy = 0
      o.moving = false
      return { w, p, t, o }
    }

    const on = setup()
    const ctlOn = new GoalController(on.w, { crossWait: false })
    ctlOn.trackedId = on.t.id
    expect(ctlOn.tryDirectFire(on.p, GOAL_HUNT)).toBe(true)
    expect(ctlOn.firing).toBe(true)
    expect(ctlOn.stats.shots).toBe(1)

    const off = setup()
    const ctlOff = new GoalController(off.w, { crossWait: false, huntAnyTarget: false })
    ctlOff.trackedId = off.t.id
    expect(ctlOff.tryDirectFire(off.p, GOAL_HUNT)).toBe(false)
    expect(ctlOff.firing).toBe(false)
    expect(ctlOff.stats.blockedShots).toBe(1)
  })

  it('huntRelaxMatch：失配只在本任务 trackId 集合内退化，不抓场上其它车', () => {
    const token = (trackId: number, seedCol: number, seedRow: number) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      trackId,
      // tier=7 与任何敌人都不相等 ⇒ matchEntity 必然失配。
      matchKey: packMatchKey(7, false, seedRow * 26 + seedCol),
    })

    // 正例：trackId 指向存活敌车 ⇒ 退化到它。
    const w1 = makeWorld(8)
    const a = placeEnemy(w1, 8, 8, 'basic', 'down')
    const ctl1 = new GoalController(w1) // 缺省 relaxMatch=true
    ctl1.setGoals([token(a.id, 20, 20)])
    expect(ctl1.trackedId).toBe(a.id)

    // 反例：trackId 不在场上，近处有别的敌车 ⇒ 不抓它，驾驶格退回 matchKey 的种子格。
    const w2 = makeWorld(9)
    placeEnemy(w2, 8, 8, 'basic', 'down')
    const ctl2 = new GoalController(w2)
    ctl2.setGoals([token(9999, 8, 8)])
    expect(ctl2.trackedId).toBeNull()
    expect(ctl2.goalCell).toEqual({ col: 8, row: 8 })

    // 旧臂对照：relaxMatch=false 时正例也不退化。
    const w3 = makeWorld(10)
    const a3 = placeEnemy(w3, 8, 8, 'basic', 'down')
    const ctl3 = new GoalController(w3, { huntRelaxMatch: false })
    ctl3.setGoals([token(a3.id, 20, 20)])
    expect(ctl3.trackedId).toBeNull()
  })

  it('huntNearStance：solo 门控——1 个 HUNT 目标允许近开火位，2 个回落 3..5 格', () => {
    const OPTS: StanceOptions = {
      huntSafeStance: false,
      endgameFlank: false,
      safeEntry: false,
      defendStanceWalk: 12,
      huntNearStance: true,
      huntFaceWeight: 100,
      huntStanceMax: 0,
      huntStanceDist: 1,
      huntStanceLock: false,
      huntMultiCover: false,
      huntMultiCoverW: 0,
      huntBaseAhead: false,
      huntBaseAheadTicks: 30,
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

    function selector(
      w: World,
      goals: () => Array<{ type: number; targetKind: number; cell: number; trackId: number }>,
      trackedId: number,
      extra: Partial<StanceOptions> = {},
    ): StanceSelector {
      const deps: StanceSelectorDeps = {
        world: w,
        opts: { ...OPTS, ...extra },
        envDefHoldNow: false,
        goals,
        goalIdx: () => 0,
        goalCell: () => ({ col: 10, row: 10 }),
        trackedId: () => trackedId,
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

    type GeneralPickFn = (
      p: Tank,
      e: Tank,
      flank: boolean,
      safety: boolean,
      soloDuel?: boolean,
    ) => { picked: { cell: Cell | null; face: number }; plate: Cell[] | null }
    const pickGeneral = (sel: StanceSelector, p: Tank, e: Tank) =>
      (sel as unknown as { pickGeneralStance: GeneralPickFn }).pickGeneralStance(
        p,
        e,
        false,
        false,
        false,
      )

    const w = makeWorld(11)
    const p = placePlayer(w, 10, 11, 'up')
    const e1 = placeEnemy(w, 10, 10, 'basic', 'up')
    const e2 = placeEnemy(w, 20, 20, 'basic', 'down')
    const one = [{ type: GOAL_HUNT, targetKind: 2, cell: 0, trackId: e1.id }]
    const two = [one[0]!, { type: GOAL_HUNT, targetKind: 2, cell: 0, trackId: e2.id }]

    const distToEnemy = (cell: Cell | null): number => {
      if (!cell) return Infinity
      return Math.abs(cell.col - 10) + Math.abs(cell.row - 10)
    }

    const solo = pickGeneral(
      selector(w, () => one, e1.id),
      p,
      e1,
    )
    expect(solo.picked.cell).not.toBeNull()
    expect(distToEnemy(solo.picked.cell)).toBeLessThanOrEqual(2)

    const multi = pickGeneral(
      selector(w, () => two, e1.id),
      p,
      e1,
    )
    expect(multi.picked.cell).not.toBeNull()
    expect(distToEnemy(multi.picked.cell)).toBeGreaterThanOrEqual(3)

    // huntNearStance:false：即使 solo 也保持 3..5 的旧口径。
    const off = pickGeneral(
      selector(w, () => one, e1.id, { huntNearStance: false }),
      p,
      e1,
    )
    expect(off.picked.cell).not.toBeNull()
    expect(distToEnemy(off.picked.cell)).toBeGreaterThanOrEqual(3)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// E26 §2026-12-11-long-hunt
// ────────────────────────────────────────────────────────────────────────────

describe('E26 long-hunt：弹丸矩形判地形 + unblockStep', () => {
  /** 玩家 (8,12) 朝右、弹速 8；弹带 y∈[205,210] 跨 rows 12..13，x 每拍 +8。 */
  function rectWorld(tile: 'steel' | 'brick'): World {
    const w = makeWorld(12)
    placePlayer(w, 8, 12, 'right', { bulletSpeed: 8 })
    if (tile === 'steel') w.tileMap.grid[12]![11] = 'steel'
    else w.tileMap.grid[12]![11] = 'brick'
    return w
  }

  it('弹道按弹丸矩形覆盖的格判钢：中心格 empty、仅弹带外缘压钢也 blocked', () => {
    const w = rectWorld('steel')
    const p = w.player!
    const dummy = placeEnemy(w, 20, 12, 'basic', 'up')
    const trace = createShotTrace()
    predictShotAt(w, p.x, p.y, p.w, p.h, 8, dummy, 'right', true, trace)

    expect(trace.hitTick).toBe(-1)
    expect(trace.blockKind).toBe('steel')
    expect(trace.blockCol).toBe(11)
    expect(trace.blockRow).toBe(12)
    // 证据：阻挡拍子弹中心仍在 col 10（empty），只有 6px 弹带外缘进入 col 11。
    const centerCol = Math.floor((p.x + p.w / 2 - 3 + p.w / 2 + 8 * trace.blockTick) / CELL)
    expect(centerCol).toBe(10)
  })

  it('砖同理；在途玩家弹 clearAt 豁免 ⇒ 仍命中', () => {
    const w = rectWorld('brick')
    const p = w.player!
    const target = placeEnemy(w, 20, 12, 'basic', 'up')
    const trace = createShotTrace()
    predictShotAt(w, p.x, p.y, p.w, p.h, 8, target, 'right', true, trace)
    expect(trace.blockKind).toBe('brick')
    expect(trace.blockCol).toBe(11)
    expect(trace.hitTick).toBe(-1)

    // 在途玩家弹第 1 拍清掉 (11,12) 的砖 ⇒ 这次射击不再被砖挡，命中后方目标。
    w.bullets.push(
      makeBullet({
        x: 170,
        y: 205,
        w: 6,
        h: 6,
        dir: 'right',
        speed: 8,
        isPlayer: true,
        allegiance: 'player',
        ownerId: -999,
        alive: true,
      }),
    )
    const cleared = createShotTrace()
    predictShotAt(w, p.x, p.y, p.w, p.h, 8, target, 'right', true, cleared)
    expect(cleared.blockKind).toBe('none')
    expect(cleared.hitTick).toBeGreaterThan(0)
  })

  it('unblockStep 缺省开：挡路且四向无解 ⇒ 侧移；关闭则原地开火顶住', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.unblockStep).toBe(true)

    function setup(unblock: boolean) {
      const w = makeWorld(13)
      const p = placePlayer(w, 9, 9, 'right')
      // 像素级错位：敌车 2×2 与「右移一格」的足迹相交（tankBlockingStep 判挡路），
      // 但四向炮口都擦不到它（弹带 y∈[157,163) vs 车体 y∈[163,195)）。
      const blocker = placeEnemy(w, 11, 10, 'basic', 'up')
      blocker.x = 176
      blocker.y = 163
      blocker.vx = 0
      blocker.vy = 0
      blocker.moving = false
      const ctl = new GoalController(w, { unblockStep: unblock, turnFire: false, replanEvery: 30 })
      ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: 9 * 25 + 16 }])
      drive(ctl, p)
      return { ctl, p, blocker }
    }

    const on = setup(true)
    expect(on.ctl.moveDir).toBe('up')

    const off = setup(false)
    expect(off.ctl.moveDir).toBe('right')
    expect(off.ctl.firing).toBe(true)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// E30 §2026-12-11-entry-gate
// ────────────────────────────────────────────────────────────────────────────

describe('E30 entry-gate：threatStep 窗口语义与当前缺省', () => {
  it('当前缺省：threatStep 开、window=THREAT_STEP_WINDOW_TICKS(5)、threatStepHunt 关', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.threatStep).toBe(true)
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.threatStepHunt).toBe(false)
    expect(THREAT_STEP_WINDOW_TICKS).toBe(5)
    const w = makeWorld(14)
    expect(new GoalController(w).threatStepWindow).toBe(THREAT_STEP_WINDOW_TICKS)
    expect(new GoalController(w, { threatStepWindow: 7 }).threatStepWindow).toBe(7)
  })

  it('safeStep 窗口语义：敌弹晚 6 拍到达落点 ⇒ window 7 绕行、window 5 直走', () => {
    const w = makeWorld(15)
    // 玩家速度 1.6 ⇒ 到相邻落点需 10 拍；敌弹速度 1，采样每 16 拍一次，
    // 落点处采样 tick=16 ⇒ 晚 6 拍（在 window 7 内、window 5 外）。
    const p = placePlayer(w, 10, 10, 'right', { speed: 1.6 })
    w.bullets.push(
      makeBullet({
        x: 165,
        y: 165,
        w: 6,
        h: 6,
        dir: 'right',
        speed: 1,
        isPlayer: false,
        allegiance: 'enemy',
        ownerId: -1,
        alive: true,
      }),
    )
    const ctx = (window: number) => ({
      goalCell: { col: 16, row: 10 },
      threatStepWindow: window,
      muzzleGate: false,
      muzzleGateMinRing: 0,
      muzzleGateTicks: 0,
      shielded: false,
    })

    // 窗口 7（--entry-gate --gate-window 7 的映射）：6 拍差在窗内 ⇒ 换安全步。
    expect(safeStepOf(w, p, 'right', ctx(7))).toBe('down')
    // 缺省窗口 5：6 拍差在窗外 ⇒ 照原方向走。
    expect(safeStepOf(w, p, 'right', ctx(5))).toBe('right')
  })
})

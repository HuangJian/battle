/**
 * rule-ai-drive-contracts.test.ts — 历史决策条目的「当前代码行为」回归钉。
 *
 * 覆盖 DECISIONS 四节（正文稍后删除，行为以此为准）：
 *   §2026-12-14-rule-ai-tail700（idx 72）
 *     · drive 反步护栏：路径首步与 moveDir 相反且反步会拉远目标 ⇒ 本拍 moveDir=null；
 *       只拦相反方向（垂直首步 + 横移不拦）。
 *     · 低/中价值拾取分档：low = 基地安全 + ≤4 格 + 绕路 ≤2（decoy 归 low）；
 *       mid = 非 DEFEND + ≤10 格 + 绕路 ≤3。
 *   §2026-12-14-rule-ai-stance-stick-lowhp（idx 76）
 *     · huntStanceStick 粘滞门：贴位 ≤2 或敌车 ≤3；粘滞位下一拍挨实弹 ⇒ 不粘；
 *     · 两套缺省（src DEFAULT_* vs tools 面板 defaultGameTask/buildRuleController）分别钉住；
 *     · lowHpRetreat 缺省与触发阈值。
 *   §2026-12-14-rule-ai-unlock-step（idx 85）
 *     · 擦边枪 1px 解锁步窄门：目标 ≤6 格、同列/同行（±1）、该轴炮口擦砖、整格 free；
 *       斜向/超距/无擦砖的宽触发一律不生效。
 *   §2026-12-14-rule-ai-hold-reinject（idx 87）
 *     · HOLD_REINJECT_TICKS=24 与「兜底窗口内连续 24 拍无目标 ⇒ 允许重注入」的门形状。
 *
 * 全部确定性（seedWorld 固定种子；断言真实分支结果，不抄历史胜率）。
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { CELL, GRID } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { PowerUp, StageData, Tank } from '../../src/types'
import { World } from '../../src/game/World'
import {
  GoalController,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  type GoalTokenLike,
} from '../../src/ai/rule'
import {
  DEFAULT_GOAL_CONTROLLER_OPTIONS,
  DEFAULT_GOAL_OPTIONS,
} from '../../src/ai/rule/contracts/options'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'
import { HOLD_REINJECT_TICKS } from '../../src/ai/rule/tuning'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { bestPickup, LOW_VALUE_PICKUPS, MEDIUM_VALUE_PICKUPS } from '../../src/ai/rule/goal-pickup'
import { stepStatus, tankCell } from '../../src/ai/rule/core/grid'
import { threatAt, THREAT_BULLET_PENALTY } from '../../src/ai/rule/predict/threat'
import { emptyStats } from '../../src/ai/rule/types'
import {
  StanceSelector,
  type StanceOptions,
  type StanceSelectorDeps,
} from '../../src/ai/rule/exec/stance-selector'
import type { BaseMove, MoveSrc } from '../../src/ai/rule/survival/survival'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import {
  defaultGameTask,
  goalOptionsOf,
  makeCtl,
} from '../../tools/sim/human-replay/auto-goal-game-run'
import { buildRuleController, ruleGoalOptions } from '../../tools/sim/export-eval-game'

// ---------------------------------------------------------------- 公共夹具

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9972, name: 'drive contracts arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 72): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

function placeItem(w: World, col: number, row: number, id: number, type: PowerUp['type']): PowerUp {
  const pu: PowerUp = {
    id,
    type,
    x: col * CELL,
    y: row * CELL,
    w: CELL,
    h: CELL,
    alive: true,
    blinkTimer: 0,
    lifeTimer: 0,
  }
  w.addPowerUp(pu)
  return pu
}

function repoFile(rel: string): string {
  return readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
}

// ------------------------------------------------- idx 72：drive 反步护栏

/** 用可预测的 drive 草稿探测 refresh 里的反步护栏（不改 src，只在测试里替换草稿来源）。 */
class GuardProbe extends GoalController {
  probeDir: Direction | null = 'up'
  probeSrc: MoveSrc = 'drive'
  override drive(_player: Tank): BaseMove {
    this.driving = true
    this.draftDir = this.probeDir
    this.draftPreview = this.probeDir
    this.draftMoveSrc = this.probeSrc
    return {
      dir: this.probeDir,
      moveSrc: this.probeSrc,
      applyHoldGate: false,
      force: false,
    }
  }
}

function guardController(w: World): GuardProbe {
  return new GuardProbe(w, {
    dodge: false,
    safeEntry: false,
    threatStep: false,
  })
}

function navGoal(col: number, row: number): GoalTokenLike {
  return { type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: row * 25 + col }
}

describe('idx72 §rule-ai-tail700 — drive 反步护栏', () => {
  it('路径首步 down、草稿输出 up 且 up 会拉远目标 ⇒ 本拍 moveDir=null', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'down')
    const ctl = guardController(w)
    ctl.setGoals([navGoal(10, 20)])
    const gc = ctl.goalCell!
    const c0 = Math.floor(w.player!.x / CELL)
    const r0 = Math.floor(w.player!.y / CELL)
    const before = Math.abs(gc.col - c0) + Math.abs(gc.row - r0)
    expect(before).toBe(10)
    // 向上一步离目标格更远（10 → 11）。
    expect(Math.abs(gc.col - c0) + Math.abs(gc.row - (r0 - 1))).toBeGreaterThan(before)

    ctl.path = ['down']
    ctl.probeDir = 'up'
    ctl.probeSrc = 'drive'
    expect(ctl.getMoveDirection()).toBeNull()
  })

  it('反步但不拉远目标（像素级对齐微移）⇒ 保留该方向', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'down')
    const ctl = guardController(w)
    ctl.setGoals([navGoal(10, 5)])
    const gc = ctl.goalCell!
    const c0 = Math.floor(w.player!.x / CELL)
    const r0 = Math.floor(w.player!.y / CELL)
    const before = Math.abs(gc.col - c0) + Math.abs(gc.row - r0)
    expect(before).toBe(5)
    expect(Math.abs(gc.col - c0) + Math.abs(gc.row - (r0 - 1))).toBeLessThan(before)

    ctl.path = ['down']
    ctl.probeDir = 'up'
    ctl.probeSrc = 'drive'
    expect(ctl.getMoveDirection()).toBe('up')
  })

  it('moveSrc 不是 drive（align）⇒ 护栏不生效，反步方向保留', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'down')
    const ctl = guardController(w)
    ctl.setGoals([navGoal(10, 20)])
    ctl.path = ['down']
    ctl.probeDir = 'up'
    ctl.probeSrc = 'align'
    expect(ctl.getMoveDirection()).toBe('up')
  })

  it('垂直首步 up + 横移 right（拉远目标）⇒ 不拦（已否决的扩范围不生效）', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'down')
    const ctl = guardController(w)
    ctl.setGoals([navGoal(5, 10)]) // 目标在左侧；向右拉远
    const gc = ctl.goalCell!
    const c0 = Math.floor(w.player!.x / CELL)
    const r0 = Math.floor(w.player!.y / CELL)
    expect(Math.abs(gc.col - (c0 + 1)) + Math.abs(gc.row - r0)).toBeGreaterThan(
      Math.abs(gc.col - c0) + Math.abs(gc.row - r0),
    )
    ctl.path = ['up']
    ctl.probeDir = 'right'
    ctl.probeSrc = 'drive'
    expect(ctl.getMoveDirection()).toBe('right')
  })
})

// ------------------------------------------- idx 72：低/中价值拾取分档

describe('idx72 §rule-ai-tail700 — 低/中价值拾取分档', () => {
  it('分档集合：decoy 归 low；boat/repair/mine 也在 low；mid 不含 decoy', () => {
    expect(LOW_VALUE_PICKUPS.has('decoy')).toBe(true)
    expect(LOW_VALUE_PICKUPS.has('boat')).toBe(true)
    expect(LOW_VALUE_PICKUPS.has('repair')).toBe(true)
    expect(LOW_VALUE_PICKUPS.has('mine')).toBe(true)
    expect(MEDIUM_VALUE_PICKUPS.has('decoy')).toBe(false)
    expect(MEDIUM_VALUE_PICKUPS.has('star')).toBe(true)
  })

  it('low（inferGoals）：基地安全时 ≤8 格不要求顺路（decoy）；>8 不捡（2026-12-24 口径）', () => {
    const mk = (col: number, row: number): World => {
      const w = makeWorld()
      const p = w.player!
      p.x = 5 * CELL
      p.y = 5 * CELL
      // 主目标在 (2,2)：离基地 >12 格 ⇒ 基地安静（baseSafe），dest=(3,3)、direct=6。
      placeEnemy(w, 2, 2, 'basic', 'down')
      placeItem(w, col, row, 9001, 'decoy')
      return w
    }
    const opts = {
      pickupValueBonus: 4,
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      ringDanger: -1,
    }
    // (5,5)：d=2、绕路 0 ⇒ 捡。
    expect(inferGoals(mk(5, 5), opts).some((g) => g.type === GOAL_PICKUP)).toBe(true)
    // (11,6)：d=5 ≤ 8，基地无威胁 ⇒ 不再要求顺路，捡（g24-t2500 0:34 口径）。
    expect(inferGoals(mk(11, 6), opts).some((g) => g.type === GOAL_PICKUP)).toBe(true)
    // (14,6)：d=8 ≤ 8 ⇒ 仍在放宽半径内，捡。
    expect(inferGoals(mk(14, 6), opts).some((g) => g.type === GOAL_PICKUP)).toBe(true)
    // (8,4)：d=4 但绕路 4 > 2 ⇒ 基地无威胁免除顺路门，捡。
    expect(inferGoals(mk(8, 4), opts).some((g) => g.type === GOAL_PICKUP)).toBe(true)
    // (15,6)：d=9 > 8 ⇒ 太远，不捡。
    expect(inferGoals(mk(15, 6), opts).some((g) => g.type === GOAL_PICKUP)).toBe(false)
  })

  it('分档接线（goal-planner）：lowRadius=lowFree?8:4 / mediumRadius=12 / mediumDetour=3，mid 只在非 DEFEND', () => {
    const src = repoFile('src/ai/rule/goals/goal-planner.ts')
    expect(src).toContain('lowRadius: lowFree ? 8 : 4')
    expect(src).toContain('mediumRadius: 12')
    expect(src).toContain('mediumDetour: 3')
    expect(src).toContain('lowTypes: baseSafe ? LOW_VALUE_PICKUPS : NO_PICKUPS')
    expect(src).toContain('mediumTypes: baseSafe && !defending ? MEDIUM_VALUE_PICKUPS : NO_PICKUPS')
  })

  it('bestPickup 直钉：低/中价值各自半径门 + 顺路宽半径（16 格、绕路 ≤6）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 5 * CELL
    p.y = 5 * CELL
    const dest = { col: 6, row: 21 } // direct=15；横向偏 2 ⇒ 绕路 4
    const call = (type: PowerUp['type'], col: number, row: number) => {
      w.powerUps.length = 0
      placeItem(w, col, row, 9005, type)
      return bestPickup(w, p, {
        near: 8,
        far: 16,
        dest,
        maxDetour: 6,
        valueBonus: 4,
        highRadius: 16,
        highTypes: new Set(['bomb']),
        lowTypes: LOW_VALUE_PICKUPS,
        lowRadius: 4,
        mediumTypes: MEDIUM_VALUE_PICKUPS,
        mediumRadius: 10,
        mediumDetour: 3,
      })
    }
    // low：d=4、绕路 0 ⇒ 收（低价值半径内）。
    expect(call('decoy', 6, 10)?.type).toBe('decoy')
    // low：d=5 超低价值半径，但在去战斗目标的顺路宽半径内（绕路 0）⇒ 收。
    expect(call('decoy', 6, 11)?.type).toBe('decoy')
    // low：d=4 但绕路 4，仍在宽半径顺路门（≤6）内 ⇒ 收。
    expect(call('decoy', 8, 8)?.type).toBe('decoy')
    // low：d=17 > far(16) ⇒ 不收。
    expect(call('decoy', 6, 23)).toBeNull()
    // mid：d=10、绕路 0 ⇒ 收。
    expect(call('star', 6, 16)?.type).toBe('star')
    // mid：d=11 超中价值半径，但顺路宽半径内（绕路 0）⇒ 收。
    expect(call('star', 6, 17)?.type).toBe('star')
    // mid：d=17 > far(16) ⇒ 不收。
    expect(call('star', 6, 23)).toBeNull()
  })
})

// ------------------------------------- idx 76：站位粘滞门与两套缺省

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
  huntMultiCover: false,
  huntMultiCoverW: 0,
  huntBaseAhead: false,
  huntBaseAheadTicks: 30,
  huntBaseAheadCells: 12,
  huntStanceStick: true,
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
  enemy: ReturnType<typeof placeEnemy>,
  opts: Partial<StanceOptions> = {},
): StanceSelector {
  const deps: StanceSelectorDeps = {
    world,
    opts: { ...STANCE_OPTS, ...opts },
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

describe('idx76 §rule-ai-stance-stick-lowhp — huntStanceStick 粘滞门', () => {
  it('贴位 ≤2 且仍能打中同一目标 ⇒ 沿用上一拍站位（lastStrategy=sticky）', () => {
    const w = makeWorld(76)
    positionPlayer(w, 6, 10, 'up')
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    const sel = makeSelector(w, e)
    const first = sel.selectStance(w.player!, e)
    expect(first.cell).not.toBeNull()
    const st = sel.state.stanceCell!
    const pc = tankCell(w.player!)
    expect(Math.abs(st.col - pc.col) + Math.abs(st.row - pc.row)).toBeLessThanOrEqual(2)

    const second = sel.selectStance(w.player!, e)
    expect(sel.state.lastStrategy).toBe('sticky')
    expect(second.cell).toEqual(st)
  })

  it('远粘滞位（贴位 >2 且敌车 >3）⇒ 不粘，重新选位', () => {
    const w = makeWorld(76)
    positionPlayer(w, 6, 10, 'up')
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    const sel = makeSelector(w, e)
    sel.selectStance(w.player!, e)
    const st = sel.state.stanceCell!
    // 强制一个离玩家 4 格、离敌车 9 格的「远位」。
    sel.state.stanceCell = { col: st.col, row: st.row + 4 }
    const pc = tankCell(w.player!)
    const ec = tankCell(e)
    const moved = sel.state.stanceCell
    expect(Math.abs(moved.col - pc.col) + Math.abs(moved.row - pc.row)).toBeGreaterThan(2)
    expect(Math.abs(moved.col - ec.col) + Math.abs(moved.row - ec.row)).toBeGreaterThan(3)

    sel.selectStance(w.player!, e)
    expect(sel.state.lastStrategy).not.toBe('sticky')
  })

  it('敌车 ≤3 时即使贴位 >2 也粘（OR 门）', () => {
    const w = makeWorld(76)
    positionPlayer(w, 6, 10, 'up')
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    const sel = makeSelector(w, e)
    sel.selectStance(w.player!, e)
    const pc = tankCell(w.player!)
    const ec = tankCell(e)
    // 摆到敌车旁（dEnemy=2）、离玩家 3 格。
    sel.state.stanceCell = { col: ec.col, row: ec.row + 2 }
    const st = sel.state.stanceCell
    expect(Math.abs(st.col - pc.col) + Math.abs(st.row - pc.row)).toBeGreaterThan(2)
    expect(Math.abs(st.col - ec.col) + Math.abs(st.row - ec.row)).toBeLessThanOrEqual(3)

    const d = sel.selectStance(w.player!, e)
    expect(sel.state.lastStrategy).toBe('sticky')
    expect(d.cell).toEqual(st)
  })

  it('粘滞位下一拍会挨实弹 ⇒ 不粘（threatAt ≥ THREAT_BULLET_PENALTY）', () => {
    const w = makeWorld(76)
    positionPlayer(w, 6, 10, 'up')
    const e = placeEnemy(w, 6, 5, 'basic', 'down')
    const sel = makeSelector(w, e)
    sel.selectStance(w.player!, e)
    const st = sel.state.stanceCell!

    // 摆一颗沿列 6 飞向粘滞位的敌弹，使子弹到达拍 ≈ 玩家走到该格的拍。
    const p = w.player!
    const pc = tankCell(p)
    const cells = Math.abs(st.col - pc.col) + Math.abs(st.row - pc.row)
    p.speed = 4
    // 子弹以 speed=4 走 cells*CELL px ⇒ cells*4 拍；玩家 speed=4 走 cells 格也是 cells*4 拍。
    const dist = cells * CELL
    const speed = 4
    // 从 st 正下方 dist px 处向上飞（列与 st 同列）。
    w.bullets.push({
      id: 123456,
      x: st.col * CELL + 5,
      y: st.row * CELL + dist,
      w: 6,
      h: 6,
      dir: 'up',
      alive: true,
      ownerId: -1,
      ownerKind: 'basic',
      isPlayer: false,
      allegiance: 'enemy',
      speed,
      power: 1,
      damage: 1,
    })
    expect(threatAt(w, st, tankCell(p))).toBeGreaterThanOrEqual(THREAT_BULLET_PENALTY)

    sel.selectStance(w.player!, e)
    expect(sel.state.lastStrategy).not.toBe('sticky')
  })
})

describe('idx76 §rule-ai-stance-stick-lowhp — 两套缺省与 lowHpRetreat', () => {
  it('src 缺省：DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceStick=false、DEFAULT_GOAL_OPTIONS.lowHpRetreat=0', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntStanceStick).toBe(false)
    expect(DEFAULT_GOAL_OPTIONS.lowHpRetreat).toBe(0)
  })

  it('面板缺省：makeCtl/defaultGameTask 开启 huntStanceStick、lowHpRetreat=75', () => {
    const w = makeWorld(76)
    const task = defaultGameTask(0, '')
    expect(task.lowHpRetreat).toBe(75)
    expect(goalOptionsOf(task)!.lowHpRetreat!).toBe(75)
    const ctl = makeCtl(w, task)
    expect(ctl.huntStanceStick).toBe(true)
  })

  it('export-eval-game 缺省：buildRuleController 开粘滞、ruleGoalOptions lowHpRetreat=75', () => {
    const w = makeWorld(76)
    expect(buildRuleController(w).huntStanceStick).toBe(true)
    expect(ruleGoalOptions()!.lowHpRetreat!).toBe(75)
  })

  it('lowHpRetreat 触发：hp≤75 + 5 格内有敌 + 无对枪优势 ⇒ 前置 NAVIGATE；hp=76 不触发', () => {
    const mk = (): World => {
      const w = makeWorld(76)
      positionPlayer(w, 5, 10, 'up')
      const p = w.player!
      p.maxHp = 200
      p.hp = 75
      placeEnemy(w, 5, 6, 'power', 'down') // power ⇒ 无对枪优势；距离 4 ≤5
      return w
    }
    const opts = { lowHpRetreat: 75, pickupRadius: 0, ringDanger: -1 }
    expect(inferGoals(mk(), opts).some((g) => g.type === GOAL_NAVIGATE)).toBe(true)
    const w = mk()
    w.player!.hp = 76
    expect(inferGoals(w, opts).some((g) => g.type === GOAL_NAVIGATE)).toBe(false)
  })

  it('lowHpRetreat 缺省（src）=0：不传选项时低血也不后置 NAVIGATE', () => {
    const w = makeWorld(76)
    positionPlayer(w, 5, 10, 'up')
    const p = w.player!
    p.maxHp = 200
    p.hp = 20
    placeEnemy(w, 5, 6, 'power', 'down')
    expect(
      inferGoals(w, { pickupRadius: 0, ringDanger: -1 }).some((g) => g.type === GOAL_NAVIGATE),
    ).toBe(false)
  })
})

// ------------------------------------- idx 85：擦边枪 1px 解锁步窄门

describe('idx85 §rule-ai-unlock-step — unlockStep 窄门', () => {
  /** g111 几何：玩家 x=格点+14，敌车同列在下方；炮口 6px 带擦到右侧砖。 */
  function clipWorld(): { w: World; ctl: GoalController; enemy: Tank } {
    const w = makeWorld(85)
    const p = w.player!
    p.x = 10 * CELL + 14
    p.y = 10 * CELL
    p.dir = 'down'
    // 炮口（down）6px 带 x=187..192 覆盖 col11/col12；在 col12 放砖制造「擦砖」。
    w.tileMap.grid[11]![12] = 'brick'
    w.tileMap.grid[12]![12] = 'brick'
    const enemy = placeEnemy(w, 11, 14, 'basic', 'up')
    enemy.vx = 0
    enemy.vy = 0
    const ctl = new GoalController(w)
    return { w, ctl, enemy }
  }

  it('同列（±1）+ 擦砖 + 整格 free + ghost 有解 ⇒ 返回横挪 1px 方向', () => {
    const { ctl, enemy } = clipWorld()
    // 前置：炮口 6px 弹丸带确实擦到 col12 的砖。
    expect(ctl.muzzleClipDir(ctl.world.player!, 'down')).toBe(true)
    const step = ctl.unlockStep(ctl.world.player!, enemy)
    expect(step).toBe('left')
    // 整格判定（left）为 free。
    expect(stepStatus(ctl.world, ctl.world.player!, 'left')).toBe('free')
  })

  it('宽触发不生效：斜向（|dc|>1 且 |dr|>1）⇒ null', () => {
    const { w, ctl } = clipWorld()
    const p = w.player!
    p.x = 10 * CELL
    p.y = 10 * CELL
    const diag = placeEnemy(w, 13, 13, 'basic', 'up')
    diag.vx = 0
    diag.vy = 0
    expect(ctl.unlockStep(p, diag)).toBeNull()
  })

  it('宽触发不生效：目标 >6 格 ⇒ null', () => {
    const { w, ctl } = clipWorld()
    const p = w.player!
    const far = placeEnemy(w, 11, 20, 'basic', 'up')
    far.vx = 0
    far.vy = 0
    expect(ctl.unlockStep(p, far)).toBeNull()
  })

  it('宽触发不生效：无炮口擦砖（空地）⇒ null（即便有射线解）', () => {
    const w = makeWorld(85)
    const p = w.player!
    p.x = 10 * CELL + 14
    p.y = 10 * CELL
    p.dir = 'down'
    const e = placeEnemy(w, 11, 14, 'basic', 'up')
    e.vx = 0
    e.vy = 0
    const ctl = new GoalController(w)
    expect(ctl.unlockStep(p, e)).toBeNull()
  })

  it('整格 free 门：左挪被钢堵成 hard ⇒ 不返回 left', () => {
    const { w, ctl, enemy } = clipWorld()
    // stepStatus(left) 足迹 cols 9..11 / rows 10..12；在 (9,10) 放钢 ⇒ left=hard。
    w.tileMap.grid[10]![9] = 'steel'
    expect(stepStatus(w, w.player!, 'left')).toBe('hard')
    expect(ctl.unlockStep(w.player!, enemy)).toBeNull()
  })
})

// ------------------------------------- idx 87：兜底窗口内 HOLD 重注入

describe('idx87 §rule-ai-hold-reinject — 24 拍重注入门', () => {
  it('HOLD_REINJECT_TICKS = 24', () => {
    expect(HOLD_REINJECT_TICKS).toBe(24)
  })

  it('last100-cmp-run：兜底窗口内连续 24 拍无执行目标 ⇒ 允许注入', () => {
    const src = repoFile('tools/sim/human-replay/last100-cmp-run.ts')
    expect(src).toContain('(!ctl.baseFallbackActive || frozenLoose)')
    expect(src).toContain('(sig !== lastSig || frozen)')
    expect(src).toContain('holdRun = ctl.activeGoal === null ? holdRun + 1 : 0')
  })

  it('auto-goal-game-run：兜底窗口内连续 24 拍无执行目标 ⇒ 允许注入', () => {
    const src = repoFile('tools/sim/human-replay/auto-goal-game-run.ts')
    expect(src).toContain('(!ctl.baseFallbackActive || looseRun)')
    expect(src).toContain('(sig !== lastSig || k === 1 || frozen)')
  })

  it('满池 GoalFeed：baseFallbackActive 期间硬门不抢方向盘（与满池基线一致），兜底结束后允许重注入', () => {
    const w = makeWorld(88)
    w.state = 'playing'
    placeEnemy(w, 3, 4, 'basic', 'down')
    const ctl = new GoalController(w)
    const feed = new GoalFeed()
    // 先正常注入一次（非 baseFallback），再清空执行器目标并打开 baseFallbackActive 窗口。
    feed.step(w, ctl, 12, { pickupRadius: 0, shoot: false })
    expect(ctl.goals.length).toBeGreaterThan(0)
    ctl.goals = []
    ctl.goalIdx = 0
    ctl.goalCell = null
    ctl.baseFallbackAt = w.frame + 120
    expect(ctl.baseFallbackActive).toBe(true)
    // 兜底窗口内即使连续 24+ 拍 HOLD 也不注入：满池基线 `!ctl.baseFallbackActive` 是无条件硬门。
    for (let i = 0; i < 26; i++) {
      w.frame += 1
      feed.step(w, ctl, 12, { pickupRadius: 0, shoot: false })
    }
    expect(ctl.goals.length).toBe(0)
    // 兜底窗口结束后：holdRun 已满 HOLD_REINJECT_TICKS ⇒ 允许重注入恢复执行目标。
    ctl.baseFallbackAt = w.frame - 1
    expect(ctl.baseFallbackActive).toBe(false)
    w.frame += 1
    feed.step(w, ctl, 12, { pickupRadius: 0, shoot: false })
    expect(ctl.goals.length).toBeGreaterThan(0)
  })

  it('原语：baseFallbackActive 是纯时间窗；activeGoal=null 即 HOLD', () => {
    const w = makeWorld(87)
    const ctl = new GoalController(w)
    expect(ctl.baseFallbackActive).toBe(false)
    ctl.baseFallbackAt = w.frame + 120
    expect(ctl.baseFallbackActive).toBe(true)
    ctl.baseFallbackAt = w.frame - 1
    expect(ctl.baseFallbackActive).toBe(false)

    ctl.setGoals([{ type: GOAL_HUNT, targetKind: 2, slot: 1, cell: 5 + 25 * 5 }])
    // 无 matchKey/trackId 的 HUNT 解析不出实体格 ⇒ activeGoal=null（HOLD 口径）。
    expect(ctl.activeGoal).toBeNull()
  })
})

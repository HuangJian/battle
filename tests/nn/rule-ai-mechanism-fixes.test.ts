/**
 * 机制类 bug 回归测试（2026-12-24 用户口径：确认的机制 bug 即使胜率微降也必须修）：
 *
 * 1. `goals/goal-planner.ts::leashHold`：非冰冻期玩家 2×2 已覆盖守位格时仍发 `GOAL_NAVIGATE`，
 *    执行器在注入当拍 `completeGoal` 弹空槽、队列越过队尾 ⇒ `goalCell=null` 只跑 `runDodgeOnly`；
 *    主循环签名不变，只能等 `ruleHoldRun>=24` 再重注入同一个已覆盖 NAVIGATE ⇒ 每 24 拍停摆 23 拍。
 *    S34 实证 id=2098 连续 132 拍、id=1258 连续 117 拍停摆。
 * 2. `exec/stance-selector.ts::edgeInterceptCell`：`walkDistField` 是 25×25（步长 25），
 *    原用 `row * GRID(26) + ec` 索引，读错右下偏移格（越界时 `undefined < 0` 为 false 还会误判可达）。
 * 3. `exec/stance-selector.ts::finalizeStance` `defend-fallback`：`wf[alt.row * GRID + alt.col]` 同样
 *    把 25×25 场当 26 步长索引，把真实可达且 `cellCanHit` 的 `defendCell` 兜底守位错杀，
 *    退回 `pickStance` 的通用追车格（远离基地/无敌线）。修复须同时 stride=25 且要求 `alt`
 *    `cellCanHit || sealsLaneAt`（与 `defendStanceCell` 契约一致，不让无射击/封弹作用的格覆盖射击格）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID, type Direction } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import type { Cell } from '../../src/utils/grid-search'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { walkDistField } from '../../src/ai/rule/core/distance-field'
import { tankCell } from '../../src/ai/rule/core/grid'
import { cellCanHit } from '../../src/ai/rule/core/goal-geom'
import { defendCell, defendStanceCell, bottomRowInterceptCell } from '../../src/ai/rule/goal-defend'
import { bottomRowPrecursor } from '../../src/ai/rule/goals/defend-threat'
import { dBaseOf } from '../../src/ai/rule/core/goal-geom'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import {
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../../src/ai/rule/contracts/types'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: `mech-bug-${id}`, tiles, enemies: ['basic'] }
}

function makeWorld(id: number, seed: number): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(arena(id), 0)
  clearArena(w)
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.player!.spawnTimer = 0
  w.player!.shieldTimer = 0
  w.baseMaxHp = 120
  w.baseHp = 120
  return w
}

function brick2x2(w: World, c0: number, r0: number): void {
  for (let dr = 0; dr < 2; dr++) {
    for (let dc = 0; dc < 2; dc++) {
      const c = c0 + dc
      const r = r0 + dr
      if (c >= 0 && c < GRID && r >= 0 && r < GRID && w.tileMap.get(c, r) !== 'base') {
        w.tileMap.set(c, r, 'brick')
      }
    }
  }
  w.tileMap.rebuildBaseCache()
}

function coversPlayer(p: { x: number; y: number }, cell: number): boolean {
  const col = Math.floor(p.x / CELL)
  const row = Math.floor(p.y / CELL)
  const c = cell % 25
  const r = (cell / 25) | 0
  return c >= col && c <= col + 1 && r >= row && r <= row + 1
}

function goalSig(goals: readonly GoalTokenLike[]): string {
  return goals
    .map(
      (g) =>
        `${g.type}:${g.trackId ?? g.cell ?? -2147483648}:${g.priority ?? 0}:${g.defend ? 1 : 0}`,
    )
    .join('|')
}

/** 与 export-eval-game 主循环同一注入口径（签名不变则 24 拍 HOLD 重注入）；世界静止以纯钉死弹槽停摆机制。 */
function runInjectionLoop(w: World, ctl: GoalController, ticks: number): number {
  let nullGoalTicks = 0
  let sigPrev = ''
  let holdRun = 0
  let lastDecision = -12
  for (let t = 0; t < ticks; t++) {
    w.frame += 1
    if (t - lastDecision >= 12) {
      const goals = inferGoals(w, { ringDanger: -1 })
      const sig = goalSig(goals)
      if (goals.length > 0 && (sig !== sigPrev || t === 0 || holdRun >= 24)) {
        ctl.setGoals(goals)
        sigPrev = sig
        lastDecision = t
        holdRun = 0
      }
    }
    ctl.refresh()
    if (ctl.goalCell === null) nullGoalTicks += 1
    holdRun = ctl.goalCell === null || ctl.goals[ctl.goalIdx] === undefined ? holdRun + 1 : 0
    ctl.endFrame()
  }
  return nullGoalTicks
}

describe('机制类 bug 必须修复：leashHold 自弹空停摆 + walkDistField stride 25', () => {
  it('M1：玩家 2×2 已覆盖 leashHold 守位格时不得发会当拍弹空的 NAVIGATE，须交可执行目标', () => {
    const w = makeWorld(9961, 51)
    positionPlayer(w, 10, 16, 'up')
    const threat = placeEnemy(w, BASE_POS.col, 2, 'basic', 'down')
    w.baseHp = 70 // baseLeash 剂量门：baseHp*100 <= baseMaxHp*60
    const hold = bottomRowInterceptCell(w, w.player!, threat)!
    expect(w.baseHp * 100 <= w.baseMaxHp * 60).toBe(true)
    expect(bottomRowPrecursor(w, threat)).toBe(true)
    expect(dBaseOf(threat)).toBeGreaterThanOrEqual(18)
    expect(dBaseOf(w.player!)).toBeLessThanOrEqual(10)
    expect(coversPlayer(w.player!, hold.col + 25 * hold.row)).toBe(true)

    const goals = inferGoals(w, { ringDanger: -1 })
    const coveredNav = goals.filter(
      (g) =>
        g.type === GOAL_NAVIGATE &&
        g.exactCell !== true &&
        g.cell !== undefined &&
        coversPlayer(w.player!, g.cell),
    )
    expect(coveredNav).toEqual([])
    expect(
      goals.some(
        (g) =>
          g.type === GOAL_HUNT ||
          g.type === GOAL_SHOOT ||
          g.type === GOAL_PICKUP ||
          (g.type === GOAL_NAVIGATE && g.cell !== undefined && !coversPlayer(w.player!, g.cell)),
      ),
    ).toBe(true)
  })

  it('M2（闭环）：仿主循环 12 拍重算/24 拍 HOLD 重注入，已站守位时不得陷入 >75% 拍 goalCell=null', () => {
    const w = makeWorld(9962, 52)
    positionPlayer(w, 10, 16, 'up')
    placeEnemy(w, BASE_POS.col, 2, 'basic', 'down')
    w.baseHp = 70
    const ctl = new GoalController(w, { replanEvery: 12 })
    // 修复前：每轮 NAVIGATE 注入当拍弹空，72 拍里 72 拍 goalCell=null。
    expect(runInjectionLoop(w, ctl, 72)).toBeLessThanOrEqual(18)
  })

  it('M3（正例对照）：玩家未站到守位（2×2 未覆盖拦截格）⇒ leash 仍发未覆盖 NAVIGATE、不追远前驱', () => {
    const w = makeWorld(9963, 53)
    positionPlayer(w, 7, 20, 'up')
    placeEnemy(w, BASE_POS.col, 2, 'basic', 'down')
    w.baseHp = 70
    const goals = inferGoals(w, { ringDanger: -1 })
    const nav = goals.find((g) => g.type === GOAL_NAVIGATE)
    expect(nav).toBeDefined()
    expect(coversPlayer(w.player!, nav!.cell!)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_HUNT)).toBe(false)
  })

  it('M4：edgeInterceptCell 按 stride 25 判可达——真目标格 19 步可达不得因异格 -1 被拒', () => {
    const w = makeWorld(9964, 54)
    positionPlayer(w, 3, 20, 'up')
    const enemy = placeEnemy(w, 20, 6, 'basic', 'down')
    w.baseHp = 40 // edgeGateOpen: baseHp<=50 且 clearArena 无环墙砖
    // 错读索引 20*26+20 = 540 在步长 25 下对应 (col=15,row=21)，封死该格。
    brick2x2(w, 15, 21)
    const pc = tankCell(w.player!)
    const ec = Math.floor(enemy.x / CELL)
    const row = Math.max(pc.row, Math.floor(enemy.y / CELL) + 4)
    expect({ ec, row }).toEqual({ ec: 20, row: 20 })
    const walk = walkDistField(w.tileMap, pc, 24)
    expect(walk[row * 25 + ec]).toBeGreaterThanOrEqual(0)
    expect(walk[row * 26 + ec]).toBe(-1)

    const ctl = new GoalController(w, {})
    const sel = ctl.stanceSelector as unknown as {
      edgeInterceptCell(p: Tank, e: Tank): Cell | null
    }
    expect(sel.edgeInterceptCell(w.player!, enemy)).toEqual({ col: ec, row })
  })

  it('M5：finalizeStance defend-fallback 按 stride 25 且 alt 须 cellCanHit/sealsLaneAt', () => {
    const w = makeWorld(9965, 55)
    positionPlayer(w, 8, 20, 'up')
    const enemy = placeEnemy(w, 10, 21, 'basic', 'down')
    w.baseHp = 120 // edgeGateOpen 关闭 ⇒ edgeInterceptCell 不影响本测试

    const ctl = new GoalController(w, {})
    const st = ctl.stanceSelector as unknown as {
      opts: { defendStanceWalk: number }
      deps: { envDefHoldNow: boolean; currentGoalDefend(): boolean }
    }
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        trackId: enemy.id,
        cell: 10 + 25 * 21,
        matchKey: matchKeyOf(enemy.aiState?.level, !!enemy.bonus, 10, 21),
        defend: true,
      },
    ])
    expect(st.deps.currentGoalDefend()).toBe(true)
    const alt = defendCell(w, enemy)!
    expect(alt).toEqual({ col: 11, row: 22 })
    expect(
      defendStanceCell(w, w.player!, enemy, st.opts.defendStanceWalk, st.deps.envDefHoldNow),
    ).toBeNull()

    // 错读索引 22*26+11 = 583 在步长 25 下对应 (col=8,row=23)，用砖封死该格。
    brick2x2(w, 8, 23)
    const wf = walkDistField(w.tileMap, tankCell(w.player!), 12)
    expect(wf[alt.row * 25 + alt.col]).toBe(5) // 真兜底守位 5 步可达
    expect(wf[22 * 26 + 11]).toBe(-1) // 旧错读位置不可达
    expect(cellCanHit(w, w.player!, alt.col, alt.row, enemy)).toBe(true)
    expect(
      defendStanceCell(w, w.player!, enemy, st.opts.defendStanceWalk, st.deps.envDefHoldNow),
    ).toBeNull()

    const sel = ctl.stanceSelector as unknown as {
      finalizeStance(
        p: Tank,
        e: Tank,
        flank: boolean,
        safety: boolean,
        ec: number,
        er: number,
        eDir: Direction,
        picked: { cell: Cell | null; face: number },
      ): { cell: Cell | null }
    }
    const res = sel.finalizeStance(w.player!, enemy, false, false, 10, 21, 'down', {
      cell: { col: 2, row: 4 },
      face: 0,
    })
    expect(res.cell).toEqual(alt)
  })
})

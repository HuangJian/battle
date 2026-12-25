/**
 * rule-ai-base-fallback-prio.test.ts — 执行器守家急救 `maybeBaseFallback` 的优先级插队有效性（2026-12-24）。
 *
 * 取证 bug：`maybeBaseFallback` 注释声明「兜底必须抢在 SHOOT/HUNT 前面」，给兜底 HUNT 写 `priority: 1` 后
 * 调 `override([goal, ...ctl.goals])`；但 `goals` 里已有 `priority: 1` 的 PICKUP 时，`normalizeGoals` 同 priority
 * 按 `canonicalRank` 排（PICKUP 3 < HUNT 8）→ **PICKUP 仍排槽位 0 先执行**，而急救已设 `baseFallbackAt` 120 拍锁
 * 挡住 planner 重注入 ⇒ 基地被拆期间玩家顶着「急救中」去捡道具（N11 负翻转实证：id=1699 t=2120 基地血 77→34 时
 * `goals=[t3:p1:541, t8D:p1:425, ...]`、`active=3`）。
 * 本测试验证新参数 `baseFallbackPriority`（默认 1 保旧口径/守卫不变）：自跑设 2 时急救 HUNT 真正排槽位 0 执行。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { GoalController } from '../../src/ai/rule'
import { PANEL_EXECUTOR_OPTIONS } from '../../src/ai/rule/panel'
import { maybeBaseFallback } from '../../src/ai/rule/exec/goal-runtime'
import { GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import type { GoalControllerOptions } from '../../src/ai/rule/contracts/options'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function makeArenaWorld(): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9981, name: 'fallback prio arena', tiles, enemies: ['basic'] }
  const w = seedWorld(71)
  w.state = 'playing'
  w.loadStageData(stage, 0)
  clearArena(w)
  // 只留 4 块环墙砖（≤ huntBaseFallbackRing=6 门），正面 row23 col12/13 打开使正北威胁能直射基地。
  for (const r of [23, 24, 25]) {
    w.tileMap.grid[r]![BASE_POS.col - 1] = 'brick'
    w.tileMap.grid[r]![BASE_POS.col + 2] = 'brick'
  }
  // 拆掉 (BASE_POS.col, 23) 与 (BASE_POS.col+1, 23) 两块顶砖，环墙砖数 = 4 ≤ 6，正面裸线到基地。
  w.spawnQueue = []
  w.tanks = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.enemiesSpawned = 0
  w.freezeTimer = 0
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  positionPlayer(w, 12, 16, 'left')
  w.tileMap.rebuildBaseCache()
  return w
}

function runFallback(prio?: number): GoalController {
  const w = makeArenaWorld()
  // 正北 4 格威胁车朝下直冲基地（环墙正面已开洞，laneAhead='base' / cellShootsBase 成立）。
  placeEnemy(w, BASE_POS.col, 20, 'basic', 'down')
  // 玩家当前正在追另一辆远离基地的敌车 / 去捡 priority=1 道具。
  placeEnemy(w, 3, 10, 'basic', 'left')
  w.tileMap.rebuildBaseCache()

  const opts: GoalControllerOptions = {
    ...PANEL_EXECUTOR_OPTIONS,
    huntBaseFallback: true,
    huntBaseFallbackDist: 16,
    huntBaseAheadCells: 16,
    huntBaseFallbackRing: 6,
    huntBaseFallbackWideGoals: 4,
    huntBaseFallbackMaxGoals: 4,
    ...({ baseFallbackPriority: prio } as Partial<GoalControllerOptions>),
  }
  const ctl = new GoalController(w, opts)
  ctl.setGoals([{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: 18 + 25 * 20, priority: 1 }])
  expect(ctl.activeGoal?.type).toBe(GOAL_PICKUP) // 夹具前提：初始主目标是道具
  maybeBaseFallback(ctl)
  // 夹具非空断言：急救层确实触发（写了 120 拍兜底锁）。
  expect(ctl.baseFallbackAt).toBeGreaterThan(w.frame)
  return ctl
}

describe('守家急救 maybeBaseFallback 不被同 priority PICKUP 顶在队尾', () => {
  it('显式 baseFallbackPriority=2（自跑口径）⇒ 急救 HUNT 排槽位 0 且成为 activeGoal，而不是 PICKUP', () => {
    const ctl = runFallback(2)
    expect(ctl.goals[0]!.type).toBe(GOAL_HUNT)
    expect(ctl.goals[0]!.trackId).toBeDefined() // 兜底目标绑定威胁敌车 trackId
    expect(ctl.activeGoal?.type).toBe(GOAL_HUNT)
  })

  it('缺省（不传 baseFallbackPriority）保持旧 priority=1 兼容行为（守卫逐字节不变锚点）', () => {
    const ctl = runFallback(undefined)
    // 旧口径 priority=1 与 PICKUP p1 并列 → canonicalRank PICKUP 在前（仅证明旧行为未被偷偷全局改动）。
    expect(ctl.goals[0]!.type).toBe(GOAL_PICKUP)
  })
})

/**
 * rule-ai-edge-quality.test.ts — 三条历史条目（§91 / §107 / §114）在**当前代码**上的行为回归。
 *
 * 只钉当前实现，不抄历史胜率：
 *   §91 贴边南下车拦截：`downLaneFiringThreat` / `edgeInterceptThreat` / `edgeGateOpen`
 *      的纯几何与剂量门；站位层 tracked 合格优先、否则「全场最贴基地的合格车」。
 *      当前代码已删除 `RULE_EDGE_HOLD/DISCOVER` 等开关（§115 简化），发现半是唯一路径。
 *   §107 SHOOT 质量门：硬门现状是 `nowW>0 && maxHitW < gateW` 淘汰（预测覆盖，
 *      不是历史上的 `nowHits===0`）；缺省值以 `DEFAULT_GOAL_OPTIONS` 与 runner 缺省为准。
 *   §114 HUNT 路径砖步：`drive` 的 `step==='brick'` 对 GOAL_HUNT 也传 bandFire=true；
 *      GOAL_SHOOT 走独立分支，永不进 carvePlan。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import {
  GoalController,
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
} from '../../src/ai/rule'
import {
  downLaneFiringThreat,
  edgeGateOpen,
  edgeInterceptThreat,
} from '../../src/ai/rule/goals/defend-threat'
import {
  buildStanceContext,
  futureCoverageAt,
  stanceCandidateScore,
} from '../../src/ai/rule/predict/stance-eval'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { DEFAULT_GOAL_OPTIONS } from '../../src/ai/rule/contracts/options'
import { spatialGoal } from '../../src/ai/rule/exec/stance-selector'
import { driveImpl } from '../../src/ai/rule/exec/drive'
import { defaultGameTask, goalOptionsOf } from '../../tools/sim/human-replay/auto-goal-game-run'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: `edge quality arena ${id}`, tiles, enemies: ['basic'] }
}

/** 空场 + 基地（clearArena 放回 BASE_POS 2×2），无队列、无敌人账。 */
function makeWorld(id: number, seed = 42, counters = true): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(arena(id), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  if (counters) {
    w.enemiesTotal = 1
    w.enemiesRemaining = 1
  }
  w.player!.spawnTimer = 0
  w.player!.shieldTimer = 0
  return w
}

/** auto-goal 系测试口径的世界：基地受损，玩家 (3,20)，终局计数保持 20（与 loadStageData 同）。 */
function makeGoalWorld(id: number, seed = 11): World {
  const w = makeWorld(id, seed, false)
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.player!.x = 3 * CELL
  w.player!.y = 20 * CELL
  w.baseMaxHp = 120
  w.baseHp = 70
  return w
}

type PrivateCtl = { trackedId: number | null }

describe('§91 贴边南下车拦截（当前代码行为）', () => {
  it('判据：steel 才是绝对阻挡；列差≥5、行≤16；环墙≤4 且基地 hp≤50 才开门', () => {
    const w = makeWorld(9901)
    const e = placeEnemy(w, 5, 10, 'basic', 'down')
    // 空场：南下到底行后横向可进基地列。
    expect(downLaneFiringThreat(w, e)).toBe(true)
    // 砖可打掉 ⇒ 不挡「长驱直入」判据。
    w.tileMap.set(5, 15, 'brick')
    expect(downLaneFiringThreat(w, e)).toBe(true)
    // 钢挡在该列 ⇒ 判据不成立。
    w.tileMap.set(5, 15, 'steel')
    expect(downLaneFiringThreat(w, e)).toBe(false)
    w.tileMap.set(5, 15, 'empty')
    // 底行朝基地方向有钢 ⇒ 判据不成立；拿掉又成立。
    const left = placeEnemy(w, 1, 20, 'basic', 'down')
    w.tileMap.set(8, BASE_POS.row, 'steel')
    expect(downLaneFiringThreat(w, left)).toBe(false)
    w.tileMap.set(8, BASE_POS.row, 'empty')
    expect(downLaneFiringThreat(w, left)).toBe(true)
    // 非朝下方向不算「南下」。
    left.dir = 'up'
    expect(downLaneFiringThreat(w, left)).toBe(false)

    // edgeInterceptThreat：列差 ≥5 且车已压到基地行上方 8 行内（er ≤ 24-8=16）。
    positionPlayer(w, 12, 20, 'right')
    e.y = 10 * CELL
    e.dir = 'down'
    expect(edgeInterceptThreat(w, w.player!, e)).toBe(true)
    positionPlayer(w, 5, 20, 'right') // 同列 ⇒ 不是拦截而是追车
    expect(edgeInterceptThreat(w, w.player!, e)).toBe(false)
    positionPlayer(w, 12, 20, 'right')
    e.y = 17 * CELL // er=17 > 16 ⇒ 还太远，不值得提前转场
    expect(edgeInterceptThreat(w, w.player!, e)).toBe(false)

    // edgeGateOpen：环墙剩 ≤4 且基地 hp ≤50。
    w.baseHp = 50
    expect(edgeGateOpen(w)).toBe(true)
    w.baseHp = 51
    expect(edgeGateOpen(w)).toBe(false)
    w.baseHp = 50
    const ring: Array<[number, number]> = [
      [BASE_POS.col - 1, BASE_POS.row - 1],
      [BASE_POS.col, BASE_POS.row - 1],
      [BASE_POS.col + 1, BASE_POS.row - 1],
      [BASE_POS.col + 2, BASE_POS.row - 1],
      [BASE_POS.col - 1, BASE_POS.row],
    ]
    for (const [c, r] of ring) w.tileMap.set(c, r, 'brick')
    expect(edgeGateOpen(w)).toBe(false) // 5 块 > 4
    w.tileMap.set(ring[4]![0], ring[4]![1], 'empty')
    expect(edgeGateOpen(w)).toBe(true) // 降回 4 块
  })

  it('站位层：tracked 合格优先；不合格且不是一枪可收 ⇒ 发现最贴基地的合格车；无开关即默认执行', () => {
    const mk = (
      trackedQualifying: boolean,
      trackedHp = 1000,
    ): { col: number; row: number } | null => {
      const w = makeWorld(9902, 12)
      w.baseHp = 20 // 门开（环墙为空、hp≤50）
      w.enemiesTotal = 99 // 关闭终局侧翼（flank），让 edgeInterceptCell 分支可到达
      w.enemiesRemaining = 99
      positionPlayer(w, 12, 20, 'down')
      const tracked = placeEnemy(
        w,
        trackedQualifying ? 5 : 12,
        trackedQualifying ? 8 : 5,
        'basic',
        trackedQualifying ? 'down' : 'up',
      )
      tracked.hp = trackedHp
      // 另一辆合格车（col22,row8）：dBase=26，比 tracked 的 dBase=23 更远。
      placeEnemy(w, 22, 8, 'basic', 'down')
      const ctl = new GoalController(w, { huntBaseAhead: false, safeEntry: false })
      ctl.setGoals([{ type: GOAL_HUNT, targetKind: 2, cell: 12 + 25 * 20, trackId: tracked.id }])
      ;(ctl as unknown as PrivateCtl).trackedId = tracked.id
      // setGoals 内部 resolveGoal 已跑过一次 chooseStance，清掉粘滞缓存再显式决策。
      const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
        .stanceSelector.state
      st.stanceCell = null
      st.stanceLockEnemy = -1
      st.stanceLockUntil = -1
      st.stanceEnemyCol = -1
      st.stanceEnemyRow = -1
      return ctl.chooseStance(w.player!, tracked)
    }

    // tracked 自己合格（col5,row8）⇒ 接它：拦截位 = 敌车列 + max(玩家行, 敌车行+4)。
    const held = mk(true)
    expect(held).not.toBeNull()
    expect(held).toEqual({ col: 5, row: 20 })

    // tracked 不合格（朝上、不在南下判据里）且不是一枪可收 ⇒ 发现半接管（col22）。
    const found = mk(false)
    expect(found).not.toBeNull()
    expect(found!.col).toBe(22)

    // 一发可收的 tracked（hp ≤ player.damage）⇒ 不放远处预威胁抢站位（§116 保留门）。
    const wounded = mk(false, 1)
    expect(wounded).not.toBeNull()
    expect(wounded!.col).not.toBe(22)
  })
})

describe('§107 SHOOT 质量门（当前代码行为）', () => {
  it('硬门现状 = nowW>0 时按预测覆盖 maxHitW<gateW 淘汰；缺省 gateW=0.5，未来-only 候选在 0.2 可过', () => {
    expect(DEFAULT_GOAL_OPTIONS.shootPickNowW).toBe(2.0)
    expect(DEFAULT_GOAL_OPTIONS.shootPickGateW).toBe(0.5)

    const mk = (enemyCol: number, enemyRow: number): World => {
      const w = makeWorld(9903, 13)
      positionPlayer(w, 3, 20, 'right')
      w.player!.speed = 1
      w.player!.bulletSpeed = 4
      const e = placeEnemy(w, enemyCol, enemyRow, 'basic', 'up')
      e.speed = 1
      return w
    }

    // 现在不同线（off-ray 1 格）、但 1 格可走进火线 ⇒ nowHits=0、maxHitW=0.2。
    // 弹带横跨 col3/col4：敌车在 col5（车体 x=80..111，弹带 x=61..67）才是 off-ray；
    // 走进 col4（车体 64..95，与弹带 64..67 擦 3px）才入线。
    const off = mk(5, 10)
    const ctxOff = buildStanceContext(
      off,
      [off.allTanks.find((t) => t.allegiance === 'enemy')!],
      1.6,
      1.0,
      0.8,
      0,
      1.2,
      2.0,
      0,
      0.2,
      1,
    )
    const covOff = futureCoverageAt(off, off.player!, ctxOff, 3, 20, 0)
    expect(covOff.nowHits).toBe(0)
    expect(covOff.maxHitW).toBeCloseTo(0.2, 5)
    // gateW=0.2：预测可达即放行（历史 nowHits===0 硬拒口径不会放行）。
    expect(stanceCandidateScore(off, off.player!, ctxOff, 3, 20, 0)).not.toBe(-Infinity)
    // gateW=0.5（缺省）：maxHitW=0.2 < 0.5 ⇒ 淘汰。
    const ctxStrict = buildStanceContext(
      off,
      [off.allTanks.find((t) => t.allegiance === 'enemy')!],
      1.6,
      1.0,
      0.8,
      0,
      1.2,
      2.0,
      0,
      0.5,
      1,
    )
    expect(stanceCandidateScore(off, off.player!, ctxStrict, 3, 20, 0)).toBe(-Infinity)

    // 当前同线 ⇒ maxHitW=1，缺省 0.5 也放行。
    const line = mk(3, 10)
    const ctxLine = buildStanceContext(
      line,
      [line.allTanks.find((t) => t.allegiance === 'enemy')!],
      1.6,
      1.0,
      0.8,
      0,
      1.2,
      2.0,
      0,
      0.5,
      1,
    )
    const covLine = futureCoverageAt(line, line.player!, ctxLine, 3, 20, 0)
    expect(covLine.nowHits).toBeGreaterThanOrEqual(1)
    expect(stanceCandidateScore(line, line.player!, ctxLine, 3, 20, 0)).not.toBe(-Infinity)
  })

  it('covered 短门与当前缺省：entryNoLine=false；src max/stale=0；runner stale=300+byHit', () => {
    // 当前缺省（两处口径都要钉，历史 60/60 已被后续条目改掉）。
    expect(DEFAULT_GOAL_OPTIONS.shootEntryNoLine).toBe(false)
    expect(DEFAULT_GOAL_OPTIONS.shootMaxTicks).toBe(0)
    expect(DEFAULT_GOAL_OPTIONS.shootStaleTicks).toBe(0)
    const task = defaultGameTask(0, '')
    expect(task.shootEntryNoLine).toBe(false)
    expect(task.shootMaxTicks).toBe(0)
    expect(task.shootStaleTicks).toBe(300)
    expect(task.shootStaleByHit).toBe(true)
    expect(goalOptionsOf(task)?.shootPickGateW).toBe(0)

    const opts = (w: World, over: Record<string, unknown> = {}) => ({
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootStaleTicks: 300,
      shootStaleByHit: true,
      shootStaleMaxEnemies: 999,
      // lastShotFrame 很新，但 byHit=true 只看 lastHitFrame（旧）。
      lastShotFrame: w.frame - 10,
      lastHitFrame: w.frame - 400,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20, untilFrame: w.frame }],
      ...over,
    })

    // 无当前火线 + 超过 stale 窗口 ⇒ covered 段退出，交回 HUNT。
    const staleW = makeGoalWorld(9904)
    placeEnemy(staleW, 8, 8, 'basic', 'up')
    staleW.frame = 1000
    expect(inferGoals(staleW, opts(staleW)).map((g) => g.type)).toEqual([GOAL_HUNT])

    // 命中新鲜 ⇒ 续段。
    const freshW = makeGoalWorld(9905)
    placeEnemy(freshW, 8, 8, 'basic', 'up')
    freshW.frame = 1000
    const fresh = inferGoals(freshW, opts(freshW, { lastHitFrame: freshW.frame - 10 }))
    expect(fresh.map((g) => g.type)).toEqual([GOAL_SHOOT])

    // 有当前火线 ⇒ 不因计时退出。
    const combatW = makeGoalWorld(9906)
    placeEnemy(combatW, 3, 14, 'basic', 'right')
    combatW.frame = 1000
    const combat = inferGoals(combatW, opts(combatW))
    expect(combat.map((g) => g.type)).toEqual([GOAL_SHOOT])

    // entryNoLine=false：没有当前火线时不重开新段（entryPick=false 隔离 picker）。
    const quietW = makeGoalWorld(9907)
    placeEnemy(quietW, 8, 8, 'basic', 'up')
    quietW.frame = 1000
    const noEntry = inferGoals(quietW, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootEntryPick: false,
      shootEntryNoLine: false,
    })
    expect(noEntry.map((g) => g.type)).toEqual([GOAL_HUNT])
  })
})

describe('§114 HUNT 路径砖步 bandFire（当前代码行为）', () => {
  it('drive：HUNT/在途位置 SHOOT 路径砖步用 6px 子弹带凿前缘；站定 SHOOT 不进 carvePlan；spatialGoal 分类未变', () => {
    // 空间目标（PICKUP/NAVIGATE/DEFEND）仍算 spatial；SHOOT/HUNT 不算。
    expect(spatialGoal(undefined as never, GOAL_PICKUP)).toBe(true)
    expect(spatialGoal(undefined as never, GOAL_NAVIGATE)).toBe(true)
    expect(spatialGoal(undefined as never, GOAL_DEFEND)).toBe(true)
    expect(spatialGoal(undefined as never, GOAL_HUNT)).toBe(false)
    expect(spatialGoal(undefined as never, GOAL_SHOOT)).toBe(false)

    /**
     * 同一几何跑一拍：玩家 (3,17) 朝右，col5 rows14..17 是砖（front 列 BrickA、
     * 中线 row18 空）⇒ bandFire=true 时子弹带盖住 row17 砖直接开火；
     * bandFire=false 只会横移。手动铺路径/重规划状态，直接落到 step==='brick' 分支。
     */
    const run = (goalType: number): { carves: number; firing: boolean } => {
      const w = makeWorld(9908, 14)
      const p = w.player!
      p.x = 3 * CELL
      p.y = 17 * CELL
      p.dir = 'right'
      w.tanks.push(p)
      for (let r = 14; r <= 17; r++) w.tileMap.set(5, r, 'brick')
      const ctl = new GoalController(w, { threatStepHunt: false })
      ctl.setGoals([{ type: goalType, targetKind: 1, cell: 9 + 25 * 17 }])
      // 绕开 resolveGoal/chooseStance/A*：直接给目标格、路径首步与重规划哨兵。
      ctl.goalCell = { col: 9, row: 17 }
      ctl.path = ['right']
      ctl.plannedGoalSeq = ctl.goalSeq
      ctl.plannedRevision = w.tileMap.revision
      ctl.replanTimer = 999
      ctl.lastCell = { col: 3, row: 17 }
      driveImpl(ctl, p)
      return { carves: ctl.stats.carves, firing: ctl.peekFiring() }
    }

    const hunt = run(GOAL_HUNT)
    expect(hunt.carves).toBeGreaterThan(0) // HUNT 路径砖步：bandFire 清前缘
    expect(hunt.firing).toBe(true)
    const shoot = run(GOAL_SHOOT)
    // 2026-12-24 位置 SHOOT 契约演进：未到位在途的位置型 SHOOT 会沿路径开砖前进（carvePlan bandFire）；
    // 已到位站定的 SHOOT 才走独立扫射分支、永不进 carvePlan。
    expect(shoot.carves).toBeGreaterThan(0)
    // 站定（玩家已覆盖目标格）的位置型 SHOOT 走独立扫射分支，不进 carvePlan：
    const wStill = makeWorld(9908, 14)
    const ps = wStill.player!
    ps.x = 3 * CELL
    ps.y = 17 * CELL
    ps.dir = 'right'
    wStill.tanks.push(ps)
    for (let r = 14; r <= 17; r++) wStill.tileMap.set(5, r, 'brick')
    const ctlS = new GoalController(wStill, { threatStepHunt: false })
    ctlS.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 17 }])
    driveImpl(ctlS, ps)
    expect(ctlS.stats.carves).toBe(0)
  })
})

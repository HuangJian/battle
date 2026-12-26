/**
 * hard-s28-base-l3-t35-seed43895771.replay 两问题回归
 * （stage 27 Thicket / hard / seed 43895771，满池 id=1812；HEAD c4ac3c0b 基线 gameover@2107 k2 base0）。
 *
 * ① t1524 西侧无效晃动：追踪目标 `#2` 在基地东侧，玩家在基地西侧防守站位间来回晃、守家被拆。
 *    同世界回放接管（t0=1450）验证：修复后统一高价值竞速让其在竞速赢时义无反顾去拿 EMP/价值道具、
 *    脱离西侧站位死循环并转向清敌（接管后基地 70 血全程不掉、零西晃、零掉头、击杀 2→5 并捡到 EMP/freeze）。
 * ② t2006 北向 EMP 反复掉头（历史改过多次仍复发）：
 *    - `mandatoryFreezePickup` 硬编码只认 `freeze`，`emp/bomb/fence` 不在强制竞速内；
 *    - `GoalFeed` 给 planner 传 `prev: undefined`，`goal-planner.ts` 读 `opts.prev` 的「PICKUP 锁存」
 *      在自跑与游戏代驾里从未生效；非 freeze 高价值只能靠每 12 拍无锁存重算的 `defendPick`/`d<=8` 窄门，
 *      优先级在 `p1 ↔ p-1` 间跳（t2006 p1→p-1 掉头向南，t2064 又 p-1→p1 掉头向北）；
 *    - `highPriorityPickupBeforeBaseBreak` 用全坦克 + 非精确 `enemyBaseKillTicks`，远端侧向打墙敌车把
 *      基地击毁耗时严重低估为 wall(approach=0)，错误否决竞速；
 *    - 自跑 `baseFallbackPriority` 从未按注释接线设 2（仍为 1）：t2066 基地急救 HUNT（p1）与旧 PICKUP（p1）
 *      同 priority，canonicalRank PICKUP < HUNT ⇒ 旧 PICKUP 仍排槽位 0，同时 `baseFallbackAt` 锁死 planner
 *      重注入，玩家顶着「急救中」走向 EMP 看着基地 70→20→0。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID, type Direction } from '../../src/constants'
import type { PowerUp, StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_HUNT, GOAL_PICKUP, GoalController } from '../../src/ai/rule'
import { planGoals } from '../../src/ai/rule/goals/goal-planner'
import {
  enemyBaseKillTicks,
  highPriorityPickupBeforeBaseBreak,
  pickupReachTicks,
  safeDefendPickup,
} from '../../src/ai/rule/goals/goal-pickup'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { maybeBaseFallback } from '../../src/ai/rule/exec/goal-runtime'
import { PANEL_EXECUTOR_OPTIONS, PANEL_EVERY, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'
import { RuleAIInput } from '../../src/ai/RuleAIInput'
import { buildRuleController } from '../../tools/sim/export-eval-game'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9928, name: 's28 l3 fixes arena', tiles, enemies: ['basic'] }
}

function buildRing(w: World): void {
  for (const c of [BASE_POS.col - 1, BASE_POS.col, BASE_POS.col + 1, BASE_POS.col + 2]) {
    w.tileMap.set(c, 23, 'brick')
  }
  for (const r of [24, 25]) {
    w.tileMap.set(BASE_POS.col - 1, r, 'brick')
    w.tileMap.set(BASE_POS.col + 2, r, 'brick')
  }
  w.tileMap.rebuildBaseCache()
}

function makeWorld(seed = 43895771): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES['hard']!
  w.rules = RULES['hard']!
  w.loadStageData(arena(), 0)
  clearArena(w)
  buildRing(w)
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.bullets = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = 120
  w.freezeTimer = 0
  const p = w.player!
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
  return w
}

function makePowerUpAt(centerCol: number, centerRow: number, type: PowerUp['type']): PowerUp {
  return {
    id: 990000 + centerCol * 100 + centerRow,
    type,
    x: centerCol * CELL - CELL,
    y: centerRow * CELL - CELL,
    w: 32,
    h: 32,
    alive: true,
    blinkTimer: 0,
    lifeTimer: 0,
  }
}

describe('s28-1812 ②根因C：自跑玩家 baseFallbackPriority 接线设 2（守卫保持 1）', () => {
  function seedFallbackScene(w: World): void {
    // 拆掉正面顶砖两块使环墙砖数 = 4 ≤ 6（触发急救门；同 rule-ai-base-fallback-prio 夹具）。
    w.tileMap.set(BASE_POS.col, 23, 'empty')
    w.tileMap.set(BASE_POS.col + 1, 23, 'empty')
    placeEnemy(w, BASE_POS.col, 20, 'basic', 'down')
    placeEnemy(w, 3, 10, 'basic', 'left')
    w.tileMap.rebuildBaseCache()
  }

  it('buildRuleController（满池自跑）baseFallbackPriority=2，急救 HUNT 挤掉已有 priority=1 PICKUP 排槽位 0', () => {
    const w = makeWorld(101)
    seedFallbackScene(w)
    const ctl = buildRuleController(w)
    expect(ctl.baseFallbackPriority).toBe(2)
    ctl.setGoals([{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: 18 + 25 * 20, priority: 1 }])
    expect(ctl.activeGoal?.type).toBe(GOAL_PICKUP)
    maybeBaseFallback(ctl)
    expect(ctl.baseFallbackAt).toBeGreaterThan(w.frame)
    expect(ctl.goals[0]!.type).toBe(GOAL_HUNT)
    expect(ctl.activeGoal?.type).toBe(GOAL_HUNT)
  })

  it('RuleAIInput 玩家代驾 baseFallbackPriority=2；守卫（第 3 参 controlledTank）保持 1（正例对照）', () => {
    const w = makeWorld(102)
    seedFallbackScene(w)
    const playerRule = new RuleAIInput(w)
    const guardTank = w.tanks.find((t) => t.allegiance === 'enemy')!
    const guardRule = new RuleAIInput(w, undefined, () => guardTank)
    const getCtl = (r: RuleAIInput) =>
      (r as unknown as { ctl: GoalController }).ctl.baseFallbackPriority
    expect(getCtl(playerRule)).toBe(2)
    expect(getCtl(guardRule)).toBe(1)
  })
})

describe('s28-1812 ②根因A/B：defend 期全部 DEFEND_VALUE_PICKUPS 竞速必捡 + 锁存不反复掉头', () => {
  /** 守家威胁在基地列上方直冲基地（精确 kill 大）；远处另一辆朝砖墙打的车让非精确全坦克 baseKill 被低估。 */
  function makeWinningEmpRaceWorld(itemType: 'emp' | 'bomb' | 'fence'): {
    w: World
    threat: ReturnType<typeof placeEnemy>
    pu: PowerUp
  } {
    const w = makeWorld(201)
    const p = w.player!
    // 玩家在基地东南下方（镜像 t2006 一带），道具在基地东北方向 ~13 子格外（超出旧 ≤12 / d≤8 窄门）。
    positionPlayer(w, BASE_POS.col + 1, 21, 'up')
    p.vx = 0
    p.vy = 0
    const pu = makePowerUpAt(16, 7, itemType) // 中心格 (16,7)，距玩家中心格 ~(14,22) 约 17 格
    // 调整到约 13–14 格处：中心 (14,8) 距玩家 (14,22) 为 14 格，BFS 直达。
    pu.x = 14 * CELL - CELL
    pu.y = 8 * CELL - CELL
    w.powerUps.push(pu)

    // 真守家威胁：基地列偏北（第 2 行）朝下直冲基地，单发低伤/长装填 ⇒ 精确 killDefend ≈ 412 拍（远大于捡道具）。
    const threat = placeEnemy(w, BASE_POS.col, 2, 'basic', 'down')
    threat.x = BASE_POS.col * CELL
    threat.y = 2 * CELL
    threat.damage = 20
    threat.nextFireInterval = 900
    threat.moving = true
    threat.speed = 1.0
    threat.vy = 1.0
    threat.vx = 0
    threat.lastFire = -1_000_000

    // 非守家的远侧打墙车：朝右贴砖打墙（wall 非精确 approach=0），高单发 ⇒ shots=1 ⇒ 全坦克非精确 kill 仅 ~173 拍。
    const far = placeEnemy(w, 2, 3, 'basic', 'right')
    far.x = 2 * CELL
    far.y = 3 * CELL
    far.dir = 'right'
    far.moving = false
    far.vx = 0
    far.vy = 0
    far.damage = 120
    far.bulletSpeed = 4
    far.lastFire = -1_000_000
    w.tileMap.set(4, 3, 'brick')
    w.tileMap.set(4, 4, 'brick')
    w.tileMap.rebuildBaseCache()
    return { w, threat, pu }
  }

  it('emp/bomb/fence 在「守家敌击毁基地耗时 > 捡道具耗时」时都给 priority=1 的 PICKUP，不被远墙车/满血/12格门否决', () => {
    for (const itemType of ['emp', 'bomb', 'fence'] as const) {
      const { w, threat } = makeWinningEmpRaceWorld(itemType)
      const p = w.player!
      const tcol = 14
      const trow = 8
      const pickTicks = pickupReachTicks(w, p, tcol, trow)
      const killDefend = enemyBaseKillTicks(w, [threat], true)
      const killAll = enemyBaseKillTicks(w)

      // 夹具前提自验：必须确实是「全坦克非精确 kill 低估否决、而守家敌精确 kill 竞速赢」的场景。
      expect(defendThreats(w).map((t) => t.id)).toContain(threat.id)
      expect(killAll).toBeLessThan(pickTicks)
      expect(pickTicks).toBeLessThan(killDefend)
      expect(highPriorityPickupBeforeBaseBreak(w, p)).toBeNull()
      expect(safeDefendPickup(w, p, 12, 12)).toBeNull()

      const out = planGoals(w, { ...PANEL_GOAL_OPTIONS }, { planner: 'auto', tank: p })
      const pk = out.goals.find((g) => g.type === GOAL_PICKUP)
      expect(pk, `${itemType} 应输出 PICKUP`).toBeDefined()
      expect(pk!.priority).toBe(1)
      // 目标顶点须落在该道具的可达站位内（cell = row*25 + col，中心 (14,8) 覆盖邻格）。
      const col = pk!.cell! % 25
      const row = Math.floor(pk!.cell! / 25)
      expect(Math.abs(col - tcol) <= 1 && Math.abs(row - trow) <= 1).toBe(true)
      expect(out.goals[0]!.type).toBe(GOAL_PICKUP)
    }
  })

  it('竞速承诺窗口只走 `GoalPlan.racePickup` 元数据，对外 `goals` 的 PICKUP 不得携带 `untilFrame`（防 SHOOT 冷却污染）', () => {
    const { w } = makeWinningEmpRaceWorld('emp')
    const p = w.player!
    const out = planGoals(w, { ...PANEL_GOAL_OPTIONS }, { planner: 'auto', tank: p })
    expect(out.racePickup).toBeDefined()
    expect(out.racePickup!.untilFrame).toBeGreaterThan(w.frame)
    for (const g of out.goals) {
      expect(g.untilFrame).toBeUndefined()
    }
  })

  it('守家竞速锁存在敌车原地掉头时不撤：dir=left/right 下 planner 都保持同一格 PICKUP（基线无锁存/有朝向锯齿）', () => {
    const w = makeWorld(205)
    // 清出东侧环墙横向破洞，使 col24 朝左沿 row 24 能直接射到基地线；EMP 放在玩家北约 12 格。
    w.tileMap.set(14, 23, 'empty')
    w.tileMap.set(14, 24, 'empty')
    w.tileMap.set(13, 23, 'empty')
    w.baseHp = 70
    w.baseMaxHp = 120
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    positionPlayer(w, 14, 20, 'up')
    w.powerUps.push(makePowerUpAt(14, 8, 'emp'))
    const e = placeEnemy(w, 24, 23, 'basic', 'left')
    e.x = 24 * CELL
    e.y = 23 * CELL
    e.nextFireInterval = 880
    e.bulletSpeed = 4
    e.lastFire = -1_000_000
    w.tileMap.rebuildBaseCache()

    // 玩家中心格 (14,20) 到 EMP 中心格 (14,8) 的最近顶点 (14,7) 等 4 顶点：取能稳定复用的 cell。
    const empCol = 14
    const empRow = 8
    const vCell = (empRow - 1) * 25 + (empCol - 1)
    const prevToken = {
      type: GOAL_PICKUP,
      targetKind: 1,
      slot: 0,
      cell: vCell,
      priority: 1,
      untilFrame: w.frame + 200,
    }
    const run = (dir: 'left' | 'right') => {
      e.dir = dir
      const out = planGoals(
        w,
        { ...PANEL_GOAL_OPTIONS, prevRacePickup: prevToken },
        { planner: 'auto', tank: p },
      )
      return out.goals.find((g) => g.type === GOAL_PICKUP)
    }
    const pkL = run('left')
    const pkR = run('right')
    expect(pkL).toBeDefined()
    expect(pkR).toBeDefined()
    expect(pkL!.priority).toBe(1)
    expect(pkR!.priority).toBe(1)
    expect(pkL!.cell).toBe(vCell)
    expect(pkR!.cell).toBe(vCell)
  })

  it('负向边界对照：当捡道具耗时明显 ≥ 敌车击毁基地耗时（且非已锁存继续情形）时不抢捡，交给守家', () => {
    const { w, threat } = makeWinningEmpRaceWorld('emp')
    const p = w.player!
    // 把守家威胁放到基地近前、朝基地直线可射、且基地残血 ⇒ kill 极小（基地马上就要没）。
    w.baseHp = 20
    threat.x = BASE_POS.col * CELL
    threat.y = 20 * CELL
    threat.dir = 'down'
    threat.lastFire = -1_000_000
    const kill = enemyBaseKillTicks(w, [threat], true)
    const pickTicks = pickupReachTicks(w, p, 14, 8)
    expect(kill).toBeLessThan(pickTicks)

    const out = planGoals(w, { ...PANEL_GOAL_OPTIONS }, { planner: 'auto', tank: w.player! })
    // 不能把去远端 EMP 的 PICKUP 放在 priority>=1 的主执行位抢掉守家。
    const urgentPk = out.goals.find((g) => g.type === GOAL_PICKUP && (g.priority ?? 0) >= 1)
    expect(urgentPk).toBeUndefined()
  })

  it('GoalFeed 闭环锁存：竞速赢下后的高价值 PICKUP 不被后续重算推翻，零南掉头并捡到 EMP', () => {
    const { w, pu } = makeWinningEmpRaceWorld('emp')
    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS, baseFallbackPriority: 2 })
    const feed = new GoalFeed()
    const sim = new Simulation(w, ctl)
    let collectedEmp = false
    let southReversals = 0
    let prevMv: Direction | null = null

    for (let t = 0; t < 480; t++) {
      feed.step(w, ctl, PANEL_EVERY, { ...PANEL_GOAL_OPTIONS })
      sim.tick()
      ctl.endFrame()
      for (const ev of w.consumeEvents()) {
        if (ev.type === 'powerup_collected' && ev.id === pu.id) collectedEmp = true
      }
      const mv = ctl.peekMoveDirection()
      if (prevMv === 'up' && mv === 'down') southReversals++
      prevMv = mv
      if (collectedEmp || w.state !== 'playing') break
    }
    expect(southReversals).toBe(0)
    expect(collectedEmp).toBe(true)
  })

  it('竞速生命周期契约：竞速赢时输出 racePickup 承诺元数据；道具拾取消失后承诺正常释放', () => {
    const { w, pu } = makeWinningEmpRaceWorld('emp')
    const p = w.player!
    const out1 = planGoals(w, { ...PANEL_GOAL_OPTIONS }, { planner: 'auto', tank: p })
    expect(out1.racePickup).toBeDefined()
    expect(out1.racePickup!.type).toBe(GOAL_PICKUP)
    expect(out1.racePickup!.priority).toBe(1)
    expect(out1.racePickup!.untilFrame).toBeGreaterThan(w.frame)
    for (const g of out1.goals) expect(g.untilFrame).toBeUndefined()

    // 道具被捡走（alive=false）⇒ 承诺立即释放，不残留旧锁存。
    pu.alive = false
    const out2 = planGoals(
      w,
      { ...PANEL_GOAL_OPTIONS, prevRacePickup: out1.racePickup! },
      { planner: 'auto', tank: p },
    )
    expect(out2.racePickup).toBeUndefined()
    for (const g of out2.goals) expect(g.untilFrame).toBeUndefined()
  })
})

/**
 * hard-s03-base-l3-t77-seed43895772.replay（stage 2 Steel Fortress / seed 43895772 / 满池 id=1822）回归：
 *
 * 问题①（t4300）：东侧敌车 `#523` 远程南下（southStrikeThreat / south-intercept），player 却停在西边远格
 *   射击，等敌车越过玩家行后策略失效才回防，截击不及基地被毁。
 *   用户口径：southStrikeThreat 敌车从远端南下时，player 应提前移动到其南下路径附近，等其经过时先侧击再并道背击。
 *
 * 问题②（t3097）：player 持有道具护盾，却在无敌车的东南角 SHOOT 位空站几百拍。
 *   用户口径：有 shield 且基地无威胁时应到地图中部游猎敌车（②a shieldDwellExit）；有 shield hunt
 *   与敌车正面对峙时，尽量错开半格与敌车交换伤害保证杀伤（②b shieldHalfOffsetStep）。
 *
 * 纯手工固定 seed 布景（无 Math.random()、不读本地未跟踪录像），只 import 基线已有导出符号。
 */
import { describe, expect, it } from 'bun:test'
import { BULLET, GRID, RESPAWN_SHIELD_MS, TICK_MS } from '../../src/constants'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_HUNT, GOAL_SHOOT, GoalController } from '../../src/ai/rule'
import { planGoals } from '../../src/ai/rule/goals/goal-planner'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { southLaneInterceptCell } from '../../src/ai/rule/predict/predict'
import { shotSpawnAtX } from '../../src/ai/rule/core/shot-model'
import { centerCell, tankCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'

function makeWorld(seed: number, baseHp: number): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES.hard!
  w.rules = RULES.hard!
  w.loadStageData(
    {
      id: 2,
      name: 's03-t77 fixes arena',
      tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
      enemies: ['basic'],
    } as never,
    0,
  )
  clearArena(w)
  w.tileMap.rebuildBaseCache()
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.spawnQueue = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 18
  w.baseMaxHp = 120
  w.baseHp = baseHp
  w.lives = 3
  positionPlayer(w, 5, 15, 'up')
  const p = w.player!
  w.tanks.push(p)
  p.hp = 263
  p.maxHp = 263
  p.shieldTimer = 0
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.damage = 105
  p.bulletSpeed = 4.2
  p.speed = 1.1
  p.nextFireInterval = 820
  return w
}

function huntToken(enemy: ReturnType<typeof placeEnemy>) {
  const c = centerCell(enemy)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: c.col + 25 * c.row,
    matchKey: matchKeyOf(enemy.aiState?.level, false, c.col, c.row),
    trackId: enemy.id,
  }
}

function runSouthIntercept(px: number, py: number, ex: number, ey: number, enemyVyZero = false) {
  const w = makeWorld(99, 70)
  const p = w.player!
  p.x = px
  p.y = py
  p.dir = 'up'
  const e = placeEnemy(w, Math.floor(ex / 16), Math.floor(ey / 16), 'basic', 'down')
  e.x = ex
  e.y = ey
  e.vx = 0
  e.vy = enemyVyZero ? 0 : e.speed
  e.moving = true
  e.spawnTimer = 0
  const def = southLaneInterceptCell(w, p, e)
  const ctl = new GoalController(w, { turnDefer: true })
  ctl.setGoals([huntToken(e)])
  const cell = ctl.chooseStance(p, e)
  return { w, p, e, ctl, cell, def, pc: tankCell(p), eTopCol: Math.floor(ex / 16) }
}

describe('① 远端 southStrikeThreat 南下：south-intercept 提前靠南下路径选位（近侧击/背击走廊）', () => {
  for (const [label, px, ex] of [
    ['东侧敌车南下（x=288），玩家在西边（x=80）', 80, 288],
    ['西侧镜像：敌车 x=96，玩家在东边 x=336', 336, 96],
  ] as const) {
    it(`${label}：拦截格落在敌车南下路径 ±2 列内且不被拉向北`, () => {
      const r = runSouthIntercept(px, 240, ex, 192)
      expect(r.ctl.stanceSelector.state.lastStrategy).toBe('south-intercept')
      expect(r.cell).not.toBeNull()
      const cell = r.cell!
      expect(Math.abs(cell.col - r.eTopCol)).toBeLessThanOrEqual(2)
      expect(Math.abs(cell.col - r.eTopCol)).toBeLessThan(Math.abs(r.pc.col - r.eTopCol))
      expect(cell.row).toBeGreaterThanOrEqual(r.pc.row)
    })
  }

  it('正例对照：玩家本就在敌车南下路径 7 列内时，保持原 southLaneInterceptCell 选格不变', () => {
    const r = runSouthIntercept(192, 208, 288, 192)
    expect(r.ctl.stanceSelector.state.lastStrategy).toBe('south-intercept')
    expect(Math.abs(r.pc.col - r.eTopCol)).toBeLessThan(7)
    expect(r.cell).toEqual(r.def ?? southLaneInterceptCell(r.w, r.p, r.e))
  })

  it('正例对照：敌车未实际向下移动（vy=0）时不启用近路径护航选格', () => {
    const r = runSouthIntercept(80, 240, 288, 192, true)
    expect(r.ctl.stanceSelector.state.lastStrategy).toBe('south-intercept')
    expect(r.cell).toEqual(r.def ?? southLaneInterceptCell(r.w, r.p, r.e))
  })
})

function runShieldDwell(mod: (w: World, shootTok: { stanceSince: number }) => void): boolean {
  const w = makeWorld(42, 120)
  w.frame = 500
  const p = w.player!
  p.x = 160
  p.y = 192
  p.shieldTimer = 15000
  p.lastFire = -1_000_000
  const e = placeEnemy(w, 23, 2, 'basic', 'right')
  e.x = 368
  e.y = 32
  e.vx = 1
  e.vy = 0
  e.dir = 'right'
  e.moving = true
  e.spawnTimer = 0
  e.lastFire = -1_000_000
  if (e.aiState) e.aiState.fireTimer = 800
  const pc = tankCell(p)
  const shootTok = {
    type: GOAL_SHOOT,
    targetKind: 1,
    slot: 0,
    cell: pc.col + 25 * pc.row,
    stanceSince: w.frame - 70,
  }
  mod(w, shootTok)
  const res = planGoals(w, {
    ...PANEL_GOAL_OPTIONS,
    shoot: true,
    prev: [shootTok],
    shootPrev: [shootTok],
  } as never)
  return res.goals.some((g) => g.type === GOAL_HUNT)
}

describe('②a 道具护盾远角 SHOOT 空站退出：无火线 + 驻留超时 + 久未开火 ⇒ 转 HUNT 游猎', () => {
  it('远角真空快线：道具护盾 + 干站 ≥60 拍 + 无敌车火线 + 敌距 ≥18 格 + ≥0.9s 未开火 ⇒ 退出转 HUNT', () => {
    expect(runShieldDwell(() => {})).toBe(true)
  })

  it('正例对照：近 200ms 内有真实开火（正在射击的狙击位）不踢出', () => {
    expect(
      runShieldDwell((w) => {
        w.player!.lastFire = w.frame * TICK_MS - 200
      }),
    ).toBe(false)
  })

  it('正例对照：仅出生保护盾（≤ RESPAWN_SHIELD_MS）不触发护盾游猎退出', () => {
    expect(
      runShieldDwell((w) => {
        w.player!.shieldTimer = RESPAWN_SHIELD_MS - 1000
      }),
    ).toBe(false)
  })

  it('正例对照：无护盾时不触发护盾驻留退出', () => {
    expect(
      runShieldDwell((w) => {
        w.player!.shieldTimer = 0
      }),
    ).toBe(false)
  })

  it('正例对照：刚据守 20 拍（远未到 60 拍快道干站窗口）不提前踢出', () => {
    expect(
      runShieldDwell((w, tok) => {
        tok.stanceSince = w.frame - 20
      }),
    ).toBe(false)
  })

  it('正例对照：近处 4 格内已有敌车（敌距 <5 格，anyInLine 虽为 false）快慢门均不踢出', () => {
    expect(
      runShieldDwell((w) => {
        const e2 = placeEnemy(w, 8, 10, 'basic', 'up')
        e2.x = 128
        e2.y = 160
        e2.vx = 0
        e2.vy = 0
        e2.spawnTimer = 0
      }),
    ).toBe(false)
  })

  it('正例对照：敌距 17 格（在 5–18 格之间）且仅驻留 70 拍时，快线（≥18 格）与慢门（≥120 拍）均不触发', () => {
    expect(
      runShieldDwell((w) => {
        const e2 = placeEnemy(w, 17, 2, 'basic', 'up')
        e2.x = 272
        e2.y = 32
        e2.vx = 0
        e2.vy = 0
        e2.spawnTimer = 0
      }),
    ).toBe(false)
  })
})

function runDuelOffBand(shieldMs: number): { shots: number; offBandHits: number } {
  const w = makeWorld(777, 120)
  w.tanks = []
  positionPlayer(w, 10, 8, 'down')
  const p = w.player!
  w.tanks.push(p)
  p.shieldTimer = shieldMs
  const e = placeEnemy(w, 10, 14, 'power', 'up')
  e.x = p.x
  e.y = p.y + 5 * 16
  e.hp = 400
  e.maxHp = 400
  e.spawnTimer = 0
  if (e.aiState) e.aiState.fireTimer = 0
  e.lastFire = -1e6
  e.nextFireInterval = 600
  const ctl = new GoalController(w, { turnDefer: true })
  ctl.setGoals([huntToken(e)])
  const sim = new Simulation(w, ctl)
  sim.input = ctl
  let shots = 0
  let offBandHits = 0
  for (let i = 0; i < 240 && w.state === 'playing'; i++) {
    sim.tick()
    ctl.endFrame()
    for (const ev of w.consumeEvents()) {
      if (ev.type !== 'bullet_fired' || !ev.bullet.isPlayer) continue
      shots++
      const bx = ev.bullet.x
      const ebX = shotSpawnAtX(e.x, e.w, 'up')
      const hitsHull = bx < e.x + e.w && bx + BULLET > e.x
      const clearOfEnemyBand = bx + BULLET <= ebX || bx >= ebX + BULLET
      if (hitsHull && clearOfEnemyBand) offBandHits++
    }
  }
  return { shots, offBandHits }
}

describe('②b 道具护盾 HUNT 正面对峙：错开半格使自弹命中车体且避开敌弹带', () => {
  it('道具护盾对峙：240 拍内至少打出 1 发「落在敌车体上且与敌弹流不相撞」的炮弹', () => {
    const r = runDuelOffBand(30000)
    expect(r.shots).toBeGreaterThan(0)
    expect(r.offBandHits).toBeGreaterThanOrEqual(1)
  })

  it('正例对照：仅出生保护盾（非道具护盾）不强改半格错位站位', () => {
    expect(runDuelOffBand(RESPAWN_SHIELD_MS - 1000).offBandHits).toBe(0)
  })
})

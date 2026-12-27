/**
 * hard-s24-base-l2-t74-seed43895722.replay 三问题回归（stage 23 Labyrinth / hard / seed 43895722，
 * 满池 id=93；verify-replay OK / hash=ok；改前 gameover@4450 kills=10 lives=2 base=0）。
 *
 * 说明（用户提示④/⑤ tick 1710 / 2938 校准结论）：原录像逐拍开环重放（hash=ok）中玩家在 1710、2938
 * 两窗口 0 受击、0 死亡；全片玩家仅 t353/t405（被 #10 弹）、t935（被 #61 弹击毙）、t1230（被 #2 弹）
 * 四次受伤。t1710「雪地转向错半格」与 t2938「southStrikeThreat 横向摇摆」的 tick 数字与措辞与
 * `docs/rule-ai-decisions.md` 2026-12-26 hard-s28-base-l1-t53 条目 ③/④ 完全重合，对应 P3 像素对齐
 * 与 P4C 对消机制已在 HEAD（`pixelAlignPlan` / `lateralEscapeFeasible`）交付。本条只修本录像实证
 * 复现的三个问题（t328、t907、t1252），对应用户方案①②③：
 *
 * ① t328 非 DEFEND 段原地安全等线（`stance-selector.ts::trySafeHold`）：玩家当前站位未被炮口覆盖、
 *    无 20 拍内会命中的在飞弹，而目标敌车正沿其行进轴向朝玩家逼近（间隙 ≤5 格、侧向偏移 16..96px、
 *    侧击射线畅通、敌车炮口非直击基地/环墙）时，留在当前格等敌车进入侧击火线；带最长 24 拍保持与
 *    36 拍冷却，避免长站放走其它车拆家。
 * ② t907 紧急回防无视炮口威胁（`evade.ts::evadeProposal`）：玩家本人（`player.isPlayer`）守家期
 *    尚未到位（`defendPeriod && !standingAtGoal`）时不做炮口脱离（`muzzleAllowed` 关闭）；回防路上
 *    保留 `evadeDir` 已发出在飞弹闪避 `d`（兼容 s28-t16 ②b 在飞弹契约），AI 守卫不受影响（s34 guard）。
 * ③ t1252 后紧盯近身撤退敌车与后方背击（`defend-threat.ts` / `stance-selector.ts` / `target-priority.ts`）：
 *    近身、仍在下半基地带向北远离的敌车触发 `retreat-backstab` 站位（后方半带、朝上可命中，粘滞防抖），
 *    且 `rankTargets` 在队首仅为 close/general 非 defend 目标、存在步行更近的近身撤离车时优先锁定近身者，
 *    不再来回切远目标或并行北上远离基地。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { tankCell } from '../../src/ai/rule/core/grid'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  SURVIVAL_REASON,
  type MoveProposal,
} from '../../src/ai/rule/survival/proposal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9974, name: 's24 t74 regression arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895722): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES.hard!
  w.rules = RULES.hard ?? DEFAULT_RULES
  w.loadStageData(arena(), 0)
  clearArena(w)
  w.tileMap.set(12, 3, 'steel')
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesSpawned = 2
  w.enemiesTotal = 20
  w.enemiesRemaining = 18
  w.baseMaxHp = 120
  w.baseHp = 120
  w.lives = 3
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

function huntToken(e: ReturnType<typeof placeEnemy>) {
  const c = tankCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, false, c.col, c.row),
    trackId: e.id,
  }
}

// ── ① 原地安全等线夹具（同 t328 几何关系：玩家在敌车右下侧，敌车沿左邻线南下逼近） ──

function setupSafeHold(variant: 'ok' | 'bullet' | 'defend'): {
  ctl: GoalController
  cell: { col: number; row: number } | null
  pc: { col: number; row: number }
} {
  const w = makeWorld()
  const p = w.player!
  p.x = 128
  p.y = 144
  p.dir = 'up'
  p.prevMoveDir = 'up'
  const e = placeEnemy(w, 5, 6, 'power', 'down')
  e.x = 80
  e.y = 100
  e.hp = 200
  e.moving = true
  e.vx = 0
  e.vy = e.speed
  e.spawnTimer = 0
  e.lastFire = -1_000_000
  e.nextFireInterval = 850
  if (e.aiState) e.aiState.fireTimer = 500
  if (variant === 'bullet') {
    w.bullets.push(
      makeBullet({ x: p.x + 12, y: p.y - 40, dir: 'down', speed: 4, damage: 100, ownerId: e.id }),
    )
  }
  const ctl = new GoalController(w, { turnDefer: true })
  const tok = huntToken(e)
  ctl.setGoals(variant === 'defend' ? [{ ...tok, defend: true }] : [tok])
  const cell = ctl.chooseStance(p, e)
  return { ctl, cell, pc: tankCell(p) }
}

// ── ② evadeProposal 热炮口 / 在飞弹夹具（player x=80..112 压敌弹带 109..115 左缘） ──

function runMuzzleEvade(
  defendPeriod: boolean,
  baseDir: 'right' = 'right',
  asAlly = false,
): MoveProposal {
  const w = makeWorld(101)
  positionPlayer(w, 5, 11, 'right')
  const p = w.player!
  if (asAlly) {
    p.isPlayer = false
    p.allegiance = 'ally'
  }
  p.x = 80
  p.y = 176
  p.prevMoveDir = 'right'
  p.lastTurnMs = -1_000_000
  const e = placeEnemy(w, 6, 5, 'basic', 'down')
  e.x = 96
  e.y = 80
  e.moving = true
  e.lastFire = w.frame * TICK_MS - (800 - 4 * TICK_MS)
  e.nextFireInterval = 800
  if (e.aiState) e.aiState.fireTimer = 4 * TICK_MS

  const out: MoveProposal = {
    source: 'evade',
    triggered: false,
    dir: null,
    priority: 20,
    gate: 'force',
    holdTicks: 13,
    replan: false,
    cancelFire: false,
  }
  evadeProposal(
    out,
    w,
    p,
    { dir: baseDir, moveSrc: 'drive' },
    {
      firing: false,
      opfireFired: false,
      turnFireDir: null,
      carveCell: null,
      goalCell: { col: 15, row: 24 },
      stanceCell: { col: 15, row: 24 },
      goalType: GOAL_HUNT,
      goalTargetKind: 2,
      standingAtGoal: false,
      baseFallbackActive: false,
      fenceActive: false,
      defendPeriod,
      config: {
        baseIntercept: false,
        baseSeal: false,
        baseSealCells: 0,
        baseSealRing: 0,
        baseSealNear: 0,
        baseSealMaxRun: 0,
        huntEvade: true,
        huntEvadeClearance: 32,
        huntEvadeMinTicks: 8,
        huntEvadeMuzzle: true,
        huntEvadeMuzzleReady: 6,
        huntEvadeMuzzleCd: 45,
        huntEvadeMuzzleMode: 'any',
        huntEvadeMuzzleMinDist: 0,
        huntEvadeMuzzleCells: 8,
        huntEvadeMuzzleHold: 4,
        huntIceCommit: true,
        dodge: false,
        baseFlatFace: 0,
      },
      state: emptySurvivalState(),
    },
  )
  return out
}

function runBulletEvade(baseHp: number, baseDir: 'right' | null = 'right'): MoveProposal {
  const w = makeWorld(102)
  positionPlayer(w, 5, 11, 'right')
  const p = w.player!
  p.x = 80
  p.y = 176
  p.prevMoveDir = 'right'
  p.lastTurnMs = -1_000_000
  const e = placeEnemy(w, 6, 5, 'basic', 'down')
  e.x = 96
  e.y = 80
  e.lastFire = -1_000_000
  e.nextFireInterval = 800
  w.bullets.push(makeBullet({ x: 109, y: 96, dir: 'down', speed: 4, damage: 100, ownerId: e.id }))
  w.baseHp = baseHp

  const out: MoveProposal = {
    source: 'evade',
    triggered: false,
    dir: null,
    priority: 20,
    gate: 'force',
    holdTicks: 13,
    replan: false,
    cancelFire: false,
  }
  evadeProposal(
    out,
    w,
    p,
    { dir: baseDir, moveSrc: 'drive' },
    {
      firing: false,
      opfireFired: false,
      turnFireDir: null,
      carveCell: null,
      goalCell: { col: 15, row: 24 },
      stanceCell: { col: 15, row: 24 },
      goalType: GOAL_HUNT,
      goalTargetKind: 2,
      standingAtGoal: false,
      baseFallbackActive: false,
      fenceActive: false,
      defendPeriod: true,
      config: {
        baseIntercept: false,
        baseSeal: false,
        baseSealCells: 0,
        baseSealRing: 0,
        baseSealNear: 0,
        baseSealMaxRun: 0,
        huntEvade: true,
        huntEvadeClearance: 32,
        huntEvadeMinTicks: 8,
        huntEvadeMuzzle: true,
        huntEvadeMuzzleReady: 6,
        huntEvadeMuzzleCd: 45,
        huntEvadeMuzzleMode: 'any',
        huntEvadeMuzzleMinDist: 0,
        huntEvadeMuzzleCells: 8,
        huntEvadeMuzzleHold: 4,
        huntIceCommit: true,
        dodge: false,
        baseFlatFace: 0,
      },
      state: emptySurvivalState(),
    },
  )
  return out
}

// ── ③ 撤退敌车夹具（同 t1252 几何：#2 在右近处向上离底，#61 在左远处同向北撤） ──

function setupRetreatP3(): {
  w: World
  nearE: ReturnType<typeof placeEnemy>
  farE: ReturnType<typeof placeEnemy>
} {
  const w = makeWorld(103)
  w.baseHp = 70
  w.tileMap.set(11, 24, 'brick')
  w.tileMap.set(14, 24, 'brick')
  w.tileMap.rebuildBaseCache()
  positionPlayer(w, 16, 24, 'up')
  const p = w.player!
  p.x = 272
  p.y = 377
  p.lastTurnMs = -1_000_000
  const nearE = placeEnemy(w, 19, 23, 'basic', 'up')
  nearE.x = 304
  nearE.y = 382
  nearE.hp = 75
  nearE.vy = -1
  nearE.vx = 0
  nearE.moving = true
  nearE.spawnTimer = 0
  const farE = placeEnemy(w, 9, 21, 'basic', 'up')
  farE.x = 144
  farE.y = 348
  farE.hp = 250
  farE.vy = -1
  farE.vx = 0
  farE.moving = true
  farE.spawnTimer = 0
  return { w, nearE, farE }
}

describe('s24-l2-t74 ①：非 DEFEND HUNT 原地安全等线（站位不被诱入逼近敌车火线）', () => {
  it('当前站位安全且敌车沿邻线逼近 ⇒ 站位保持当前格（safe-hold）原地等线', () => {
    const { ctl, cell, pc } = setupSafeHold('ok')
    expect(cell).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('safe-hold')
    expect(cell).toEqual(pc)
  })

  it('正例对照：当前站位已有在飞弹将命中（非安全口袋）⇒ 不进入 safe-hold，保持正常选位/闪避', () => {
    const { ctl } = setupSafeHold('bullet')
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('safe-hold')
  })

  it('正例对照：当前目标为 defend（HUNT defend=true）⇒ 不走非 DEFEND 原地等线分支', () => {
    const { ctl } = setupSafeHold('defend')
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('safe-hold')
  })
})

describe('s24-l2-t74 ②：玩家紧急回防无视炮口威胁，保留已发出在飞弹闪避（守卫不受影响）', () => {
  it('紧急回防途中（defendPeriod 且未到位）被热炮口弹带覆盖 ⇒ 不触发炮口闪避提案', () => {
    const out = runMuzzleEvade(true)
    expect(out.triggered).toBe(false)
  })

  it('正例对照：同一热炮口几何在非 DEFEND 段 ⇒ 照常触发枪口脱离 MUZZLE_EVADE', () => {
    const out = runMuzzleEvade(false)
    expect(out.triggered).toBe(true)
    expect(out.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
  })

  it('紧急回防路上基地未残血可闪已发出敌弹、残血（≤70）不躲；站定射击位（baseMove.dir=null）仍按旧契约闪', () => {
    // runBulletEvade 以 baseDir='right' 行进调用
    const fullBase = runBulletEvade(120)
    expect(fullBase.triggered).toBe(true)
    expect(fullBase.dir).not.toBeNull()
    const lowBase = runBulletEvade(50)
    expect(lowBase.triggered).toBe(false)
    // 站定（baseMove.dir=null）时即使基地残血，在飞弹闪避仍不被紧急回防门关闭
    const stationaryLow = runBulletEvade(50, null)
    expect(stationaryLow.triggered).toBe(true)
  })

  it('正例对照：AI 守卫（isPlayer=false, allegiance=ally）紧急守家途中不受玩家枪口抑制影响', () => {
    const out = runMuzzleEvade(true, 'right', true)
    expect(out.triggered).toBe(true)
    expect(out.reasonCode).toBe(SURVIVAL_REASON.MUZZLE_EVADE)
  })
})

describe('s24-l2-t74 ③：紧盯近身撤退敌车并切入其后方背击，不并行北追', () => {
  it('rankTargets：一般 HUNT 候选中锁定步行更近的近身撤退敌车，而非离基地更近的远车', () => {
    const { w, nearE, farE } = setupRetreatP3()
    const out: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      { defendIds: new Set(), defending: false, nearBase: true, closeBonus: 0 },
      out,
    )
    expect(out.length).toBeGreaterThanOrEqual(2)
    expect(out[0]!.tank.id).toBe(nearE.id)
    expect(nearE.id).not.toBe(farE.id)
  })

  it('正例对照：队首已是真 defend 候选（tier=defend）⇒ 不被近身撤退车规则压过', () => {
    const { w, nearE, farE } = setupRetreatP3()
    const out: TargetCandidate[] = []
    rankTargets(
      w,
      w.player,
      { defendIds: new Set([farE.id]), defending: true, nearBase: true, closeBonus: 0 },
      out,
    )
    expect(out[0]!.tank.id).toBe(farE.id)
    expect(nearE.id).not.toBe(farE.id)
  })

  it('撤退敌车背击站位：切入后方半带（row 不低于敌车中心行）且朝上弹道可命中（retreat-backstab）', () => {
    const { w, nearE } = setupRetreatP3()
    const p = w.player!
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.setGoals([{ ...huntToken(nearE), defend: true }])
    const cell = ctl.chooseStance(p, nearE)
    expect(cell).not.toBeNull()
    expect(ctl.stanceSelector.state.lastStrategy).toBe('retreat-backstab')
    expect(cell!.row).toBeGreaterThanOrEqual(Math.floor((nearE.y + nearE.h / 2) / 16))
    const hit = predictHitTickAt(
      w,
      cell!.col * 16,
      cell!.row * 16,
      p.w,
      p.h,
      p.bulletSpeed,
      nearE,
      'up',
      false,
      0,
      nearE.vx,
      nearE.vy,
    )
    expect(hit).toBeGreaterThanOrEqual(0)
  })

  it('正例对照：敌车南下逼近基地（dir=down）时不进入撤退背击分支', () => {
    const { w, nearE } = setupRetreatP3()
    nearE.dir = 'down'
    nearE.vy = 1
    const ctl = new GoalController(w, { turnDefer: true })
    ctl.setGoals([{ ...huntToken(nearE), defend: true }])
    ctl.chooseStance(w.player!, nearE)
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('retreat-backstab')
  })
})

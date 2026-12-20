/**
 * g100-t2000-rule-takeoff 两个问题的确定性回归（2026-12-20 用户口径）：
 *   ① 0:27 敌车在基地列附近横向行驶且位置属于威胁位、横向行进路线上无障碍会卡住它
 *      ⇒ 排除出 defend 目标，HUNT 优先级低于「南下转直击」敌车。
 *   ② 0:31 玩家南方有敌弹逼近、横向躲避已经来不及且开火对消也来不及 ⇒ 不做躲避动作，
 *      继续按目标走位追击。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import {
  isDefendThreat,
  defendThreats,
  isHorizontalBaseColumnPasser,
} from '../../src/ai/rule/goals/defend-threat'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { GOAL_HUNT } from '../../src/ai/rule/contracts/types'

function baseArena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 99100, name: 'g100 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 70): World {
  const w = seedWorld(100)
  w.state = 'playing'
  w.loadStageData(baseArena(), 0)
  clearArena(w)
  // 与 g100 同构：基地正上方两块环墙砖（row23 cols12-13）；col12/13 形成可直射环墙的威胁列。
  w.tileMap.grid[23]![12] = 'brick'
  w.tileMap.grid[23]![13] = 'brick'
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 6
  w.baseMaxHp = 120
  w.baseHp = baseHp
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.0909073517692742
  p.bulletSpeed = 4.2
  p.nextFireInterval = 829.1079953859842
  return w
}

describe('g100 0:27 基地列附近横穿车不抢 defend 目标', () => {
  it('威胁位横车（路线畅通）排除出 defend，南下转直击车成为主 HUNT', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 13, 'left')
    // 横车：左上角 (11,9)（中心格 12,10 = 基地列），向右横穿；rows9-10 前方到基地列窗口无砖/钢/水。
    const horiz = placeEnemy(w, 11, 9, 'armor', 'right')
    horiz.speed = 0.89
    horiz.vx = 0.89
    horiz.vy = 0
    // 南下转直击车：左上角 (6,14)... 中心格 (7,15)，向下，列 6–7 到底行无钢且底行可横向直达基地。
    const south = placeEnemy(w, 6, 14, 'power', 'down')
    south.speed = 0.96
    south.vx = 0
    south.vy = 0.96

    expect(isDefendThreat(w, horiz)).toBe(true)
    expect(isHorizontalBaseColumnPasser(w, horiz)).toBe(true)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    // DEFEND 状态标记保留（仍是威胁位），但横穿车不进入 defend 目标队列 → 主 HUNT 是南下转直击车。
    expect(goals.some((g) => g.type === 1)).toBe(true)
    const hunts = goals.filter((g) => g.type === GOAL_HUNT)
    expect(hunts.length).toBeGreaterThan(0)
    expect(hunts[0]!.trackId).toBe(south.id)
    const passerHunt = hunts.find((g) => g.trackId === horiz.id)
    expect(passerHunt).toBeDefined()
    // 排除的是 defend 身份/优先级，不是把车从 HUNT 队列里抹掉。
    expect(passerHunt!.defend).not.toBe(true)
  })

  it('横穿路线被砖挡住 ⇒ 仍视为 defend 目标（不套用排除）', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 13, 'left')
    const horiz = placeEnemy(w, 11, 9, 'armor', 'right')
    horiz.speed = 0.89
    horiz.vx = 0.89
    horiz.vy = 0
    // 前方 (14,10) 放砖挡路 ⇒ 横向路线被卡住。
    w.tileMap.grid[10]![14] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(isDefendThreat(w, horiz)).toBe(true)
    expect(defendThreats(w).some((t) => t.id === horiz.id)).toBe(true)
  })

  it('底行横向直击基地的车不被排除（保留 c5 底行威胁）', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 13, 'left')
    const bottom = placeEnemy(w, 5, 24, 'armor', 'right')
    bottom.speed = 0.89
    bottom.vx = 0.89
    bottom.vy = 0
    expect(defendThreats(w).some((t) => t.id === bottom.id)).toBe(true)
  })
})

describe('g100 0:31 来不及躲避/对消时不再无效躲弹', () => {
  function mkCtx(): SurvivalContext {
    return {
      firing: false,
      opfireFired: false,
      turnFireDir: null,
      carveCell: null,
      goalCell: { col: 20, row: 17 },
      stanceCell: null,
      goalType: GOAL_HUNT,
      goalTargetKind: 2,
      standingAtGoal: false,
      baseFallbackActive: false,
      fenceActive: false,
      defendPeriod: false,
      config: {
        baseIntercept: false,
        baseSeal: false,
        baseSealCells: 6,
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
    }
  }

  function probe(w: World, baseDir: 'right' | 'left' | 'up' | 'down'): MoveProposal {
    const out: MoveProposal = {
      source: 'evade',
      triggered: false,
      dir: null,
      priority: 20,
      gate: 'force',
      holdTicks: 0,
      replan: false,
      cancelFire: false,
    }
    evadeProposal(out, w, w.player!, { dir: baseDir, moveSrc: 'drive' }, mkCtx())
    return out
  }

  it('0:31 几何：南方敌弹逼近、横向来不及清出命中框且冷却中无法开枪对消 ⇒ 不躲，保持 right 追击', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 17, 'right')
    const p = w.player!
    // 复刻 0:31 状态：玩家左上 (154.9,256)，朝右走；敌弹从下方沿 x≈172.8 向上飞。
    p.x = 154.9
    p.y = 256
    p.dir = 'right'
    // 刚开过火（冷却 ~37 拍），不可能在命中前开火对消。
    p.lastFire = w.frame * TICK_MS - 350
    w.bullets.push(
      makeBullet({
        x: 172.8,
        y: 310.4,
        w: 6,
        h: 6,
        dir: 'up',
        speed: 3.8,
        allegiance: 'enemy',
        isPlayer: false,
        ownerId: 14811,
        alive: true,
      }),
    )
    const out = probe(w, 'right')
    expect(out.triggered).toBe(false)
    expect(out.dir).toBeNull()
  })

  it('对照：同一来弹但距离足够横向切出 ⇒ 仍触发躲弹', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 17, 'right')
    const p = w.player!
    p.x = 154.9
    p.y = 256
    p.dir = 'right'
    p.lastFire = w.frame * TICK_MS - 350
    w.bullets.push(
      makeBullet({
        x: 172.8,
        y: 400,
        w: 6,
        h: 6,
        dir: 'up',
        speed: 3.8,
        allegiance: 'enemy',
        isPlayer: false,
        ownerId: 14811,
        alive: true,
      }),
    )
    const out = probe(w, 'right')
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('left')
  })
})

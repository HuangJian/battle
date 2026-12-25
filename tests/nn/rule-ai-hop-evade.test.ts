/**
 * SHOOT V3 在途小挪（`NAVIGATE` + `stanceHop`）的在飞弹闪避回归测试（2026-12-25）。
 *
 * 缺陷机制：V3 把 SHOOT 在途令牌从 `GOAL_SHOOT` 换成 `GOAL_NAVIGATE`（`stanceHop: true`）后，
 * 执行器在 `drive.ts` 用 `hopShootFire` 补了在途射击（`tryDirectFire(GOAL_SHOOT)`），
 * 但 `survival/evade.ts` 的 `evadeProposal` 只放行 `GOAL_HUNT` / `GOAL_SHOOT`，把在途闪避关在门外
 * （且 `PANEL_EXECUTOR_OPTIONS.dodge` 为 false）⇒ hop 在途 `evades/1k = 0`、非致命受击
 * 1.09/1k（占全游戏非致命受击约 20%，是站定 SHOOT 0.41 的 2.7 倍）。
 *
 * 交付契约（`PANEL_EXECUTOR_OPTIONS.hopEvade = true`）：hop 令牌按与 `GOAL_SHOOT` 相同口径评估
 * 在飞弹躲避；普通 `NAVIGATE` 与显式 `hopEvade: false` 保持旧行为。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  resetProposalSlot,
  type BaseMove,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'
import { GOAL_NAVIGATE, GOAL_SHOOT } from '../../src/ai/rule/types'
import { GoalController } from '../../src/ai/rule/exec/controller'
import { PANEL_EXECUTOR_OPTIONS } from '../../src/ai/rule/panel'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9979, name: 'hop evade arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(24)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.frame = 200
  world.spawnQueue = []
  world.tanks = []
  world.bullets = []
  world.powerUps = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.vx = 0
  p.vy = 0
  p.moving = false
  p.hp = 263
  p.lastFire = -100_000
  p.nextFireInterval = 800
  p.bulletSpeed = 6
  p.lastTurnMs = 0
  p.speed = 1.6
  return world
}

function makeConfig(hopEvade: boolean): SurvivalContext['config'] {
  return {
    baseIntercept: false,
    baseSeal: false,
    baseSealCells: 6,
    baseSealRing: 0,
    baseSealNear: 0,
    baseSealMaxRun: 0,
    huntEvade: true,
    huntEvadeClearance: 32,
    huntEvadeMinTicks: 8,
    huntEvadeMuzzle: false, // 隔离在飞弹 evadeDir 主分支
    huntEvadeMuzzleReady: 6,
    huntEvadeMuzzleCd: 45,
    huntEvadeMuzzleMode: 'any',
    huntEvadeMuzzleMinDist: 0,
    huntEvadeMuzzleCells: 8,
    huntEvadeMuzzleHold: 4,
    huntIceCommit: false,
    dodge: false,
    baseFlatFace: 0,
    hopEvade,
  }
}

function makeCtx(over: Partial<SurvivalContext>): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: null,
    stanceCell: null,
    goalType: GOAL_SHOOT,
    goalTargetKind: 1,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: false,
    config: makeConfig(true),
    state: emptySurvivalState(),
    ...over,
  }
}

/** 水平敌弹沿 y=45..51 向左逼近玩家 (80,49)，向下横移数像素即脱离（与 rule-ai-early-hit-fixes ① 同几何）。 */
function inFlightFixture() {
  const w = makeWorld()
  const p = w.player!
  p.x = 80
  p.y = 49
  p.dir = 'down'
  p.prevMoveDir = 'down'
  w.bullets.push(makeBullet({ x: 150, y: 45, dir: 'left', speed: 4, alive: true }))
  return w
}

const BASE_MOVE: BaseMove = { dir: 'up', moveSrc: 'drive' }

describe('SHOOT V3 hop 在途闪避（hopEvade）', () => {
  it('hop NAVIGATE（stanceHop=true）在飞弹逼近时与 SHOOT 同方向触发闪避；普通 NAVIGATE 与开关关闭时不触发', () => {
    const wShoot = inFlightFixture()
    const oShoot = resetProposalSlot([], 0, 'evade')
    evadeProposal(oShoot, wShoot, wShoot.player!, BASE_MOVE, makeCtx({ goalType: GOAL_SHOOT }))
    expect(oShoot.triggered).toBe(true)
    expect(oShoot.dir).toBe('down')

    const wHop = inFlightFixture()
    const oHop = resetProposalSlot([], 0, 'evade')
    evadeProposal(
      oHop,
      wHop,
      wHop.player!,
      BASE_MOVE,
      makeCtx({ goalType: GOAL_NAVIGATE, goalTargetKind: 1, stanceHop: true }),
    )
    expect(oHop.triggered).toBe(true)
    expect(oHop.dir).toBe('down')

    const wNav = inFlightFixture()
    const oNav = resetProposalSlot([], 0, 'evade')
    evadeProposal(
      oNav,
      wNav,
      wNav.player!,
      BASE_MOVE,
      makeCtx({ goalType: GOAL_NAVIGATE, stanceHop: false }),
    )
    expect(oNav.triggered).toBe(false)

    const wOff = inFlightFixture()
    const oOff = resetProposalSlot([], 0, 'evade')
    evadeProposal(
      oOff,
      wOff,
      wOff.player!,
      BASE_MOVE,
      makeCtx({ goalType: GOAL_NAVIGATE, stanceHop: true, config: makeConfig(false) }),
    )
    expect(oOff.triggered).toBe(false)
  })

  it('交付默认 PANEL_EXECUTOR_OPTIONS.hopEvade=true：GoalController 在 hop 令牌槽遇到在飞弹走出闪避步，显式 hopEvade:false 不走该步', () => {
    expect(PANEL_EXECUTOR_OPTIONS.hopEvade).toBe(true)

    const buildCtl = (opts: typeof PANEL_EXECUTOR_OPTIONS): GoalController => {
      const w = makeWorld()
      positionPlayer(w, 5, 3, 'down')
      const e = placeEnemy(w, 20, 20, 'basic', 'down')
      e.speed = 0
      e.moving = false
      e.vx = 0
      e.vy = 0
      e.hp = 99999
      e.maxHp = 99999
      e.fireCooldown = 999999
      const p = w.player!
      p.x = 80
      p.y = 49
      p.dir = 'down'
      p.prevMoveDir = 'down'
      p.lastTurnMs = w.frame * TICK_MS - 1000
      w.bullets.push(makeBullet({ x: 150, y: 45, dir: 'left', speed: 4, alive: true }))
      const ctl = new GoalController(w, opts)
      ctl.setGoals([
        {
          type: GOAL_NAVIGATE,
          targetKind: 1,
          slot: 0,
          cell: 5 + 25 * 1,
          stanceHop: true,
          exactCell: true,
        },
      ])
      return ctl
    }

    const ctlOn = buildCtl(PANEL_EXECUTOR_OPTIONS)
    const mvOn = ctlOn.getMoveDirection()
    expect(mvOn).toBe('down')

    const ctlOff = buildCtl({ ...PANEL_EXECUTOR_OPTIONS, hopEvade: false })
    expect(ctlOff.getMoveDirection()).not.toBe('down')
  })
})

/**
 * rule-ai-survival.test.ts — P5 机动仲裁单测（plan §3.2 / P5 测试）。
 *
 * 钉：独立 proposal 优先级投票、cancelFire OR、hold/force gate 语义、
 * 两条 !goalCell 早退只跑 dodge、snappedOverlapTank 仲裁后物理安全门、
 * cancelFire 不清 turnFire*、canStep 与 stepStatus+turnWillCommit 的已知差异。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import {
  applyHoldGate,
  emptySurvivalState,
  SURVIVAL_REASON,
  voteProposals,
  type MoveProposal,
} from '../../src/ai/rule/survival/survival'
import { snappedOverlapTank } from '../../src/ai/rule/grid'
import { canStep } from '../../src/ai/perception'
import { stepStatus } from '../../src/ai/rule/grid'
import { turnWillCommit } from '../../src/utils/turn-gate'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9940, name: 'survival arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(51)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 10 * CELL
  p.y = 12 * CELL
  p.dir = 'up'
  return world
}

function proposal(source: MoveProposal['source'], over: Partial<MoveProposal> = {}): MoveProposal {
  return {
    source,
    triggered: true,
    dir: null,
    priority:
      source === 'base-seal'
        ? 10
        : source === 'evade'
          ? 20
          : source === 'ice-commit'
            ? 30
            : source === 'dodge'
              ? 40
              : 50,
    gate: source === 'base-seal' ? 'hold' : 'force',
    holdTicks: 13,
    replan: false,
    cancelFire: false,
    ...over,
  }
}

describe('arbitrateSurvival 投票与 cancelFire', () => {
  it('高 priority 胜；同分后定义者胜；cancelFire 取所有 triggered 的 OR', () => {
    const st = emptySurvivalState()
    const base = { dir: null, moveSrc: 'drive' as const }
    const low = proposal('base-seal', { dir: null, cancelFire: true, replan: true })
    const mid = proposal('evade', { dir: 'left', gate: 'force', holdTicks: 13 })
    const high = proposal('dodge', { dir: 'right', gate: 'force', holdTicks: 13, replan: true })
    const d = voteProposals([low, mid, high], { dir: null, moveSrc: 'drive' }, st)
    expect(d.source).toBe('dodge')
    expect(d.moveDir).toBe('right')
    expect(d.replan).toBe(true)
    expect(d.cancelFire).toBe(true) // 来自被覆盖的低层 proposal
    expect(base.moveSrc).toBe('drive')

    // 同分：后定义者胜（稳定顺序）
    const a = proposal('evade', { priority: 25, dir: 'up' })
    const b = proposal('ice-commit', { priority: 25, dir: 'down' })
    expect(voteProposals([a, b], { dir: null, moveSrc: '' }, st).moveDir).toBe('down')

    // 无 triggered ⇒ base 来源，沿用 baseMove.dir/moveSrc
    const untrig = proposal('dodge', { triggered: false, cancelFire: true, dir: 'left' })
    const db = voteProposals([untrig], { dir: 'up', moveSrc: 'drive' }, st)
    expect(db.source).toBe('base')
    expect(db.moveDir).toBe('up')
    expect(db.cancelFire).toBe(false)
  })
})

describe('hold / force gate 语义', () => {
  it('applyHoldGate：首拍握住并累加；未满阈值换向被退回 heldDir；null 清空', () => {
    const w = makeWorld()
    const p = w.player!
    const st = emptySurvivalState()
    const defer = (d: 'up' | 'down' | 'left' | 'right') => d
    expect(applyHoldGate(w, p, 'up', st, false, defer, 13)).toBe('up')
    expect(st.heldDir).toBe('up')
    expect(st.heldTicks).toBe(1)
    // 换向但 heldTicks < 13 ⇒ 退回 up 且累加
    expect(applyHoldGate(w, p, 'down', st, false, defer, 13)).toBe('up')
    expect(st.heldTicks).toBe(2)
    // null ⇒ 清空
    expect(applyHoldGate(w, p, null, st, false, defer, 13)).toBeNull()
    expect(st.heldDir).toBeNull()
    expect(st.heldTicks).toBe(0)
    // 满阈值后放行新方向
    st.heldDir = 'up'
    st.heldTicks = 13
    expect(applyHoldGate(w, p, 'down', st, false, defer, 13)).toBe('down')
    expect(st.heldDir as string).toBe('down')
    expect(st.heldTicks).toBe(1)
  })

  it('force 绕过闸：heldDir=dir、heldTicks=holdTicks；cancelFire 只置 firing=false 不清 turnFire*', () => {
    const w = makeWorld()
    const p = w.player!
    const ctl = new GoalController(w, {})
    const priv = ctl as unknown as {
      firing: boolean
      turnFireDir: string | null
      turnFireTicks: number
      turnFireFired: boolean
      survivalState: ReturnType<typeof emptySurvivalState>
      survivalProposals: MoveProposal[]
      commitSurvival(d: unknown): void
    }
    priv.firing = true
    priv.turnFireDir = 'up'
    priv.turnFireTicks = 5
    priv.turnFireFired = true
    priv.survivalProposals.length = 0
    priv.survivalProposals.push(
      proposal('dodge', { dir: 'left', gate: 'force', reasonCode: SURVIVAL_REASON.DODGE_PERP }),
    )
    const decision = {
      moveDir: 'left' as const,
      source: 'dodge' as const,
      moveSrc: 'drive' as const,
      heldDir: null as null | 'up',
      heldTicks: 0,
      replan: false,
      cancelFire: true,
      gate: 'force' as const,
      holdTicks: 7,
      applyHoldGate: false,
      clearHeld: false,
      reasonCode: SURVIVAL_REASON.DODGE_PERP,
    }
    priv.commitSurvival(decision)
    expect(priv.survivalState.heldDir).toBe('left')
    expect(priv.survivalState.heldTicks).toBe(7) // force 写 holdTicks（非固定 TURN_HOLD_TICKS）
    expect(priv.firing).toBe(false)
    expect(priv.turnFireDir).toBe('up')
    expect(priv.turnFireTicks).toBe(5)
    expect(priv.turnFireFired).toBe(true)
    expect(ctl.stats.dodges).toBe(1)
    expect(ctl.stats.dodgePerp).toBe(1)
    Boolean(p)
    Boolean(TICK_MS)
  })
})

describe('两条 !goalCell 早退只跑 dodge 层', () => {
  it('无目标且 dodge 触发：只走 dodge proposal，提交 moveDir/heldTicks/统计', () => {
    const w = makeWorld()
    const p = w.player!
    // 玩家正上方 6 格一发向下敌弹，正对玩家中心
    w.bullets.push({
      alive: true,
      x: p.x + p.w / 2 - 3,
      y: p.y + p.h / 2 - 2 * CELL - 3,
      w: 6,
      h: 6,
      dir: 'down',
      allegiance: 'enemy',
      speed: 4,
      isPlayer: false,
      owner: 'enemy',
      tileHits: 0,
      pierce: 0,
    } as never)
    const ctl = new GoalController(w, { dodge: true })
    // goals 空 ⇒ goalCell 始终 null，refresh 走 !goalCell 早退
    expect(ctl.getMoveDirection()).not.toBeNull()
    expect(ctl.peekMoveDirection()).not.toBeNull()
    expect(ctl.stats.dodges).toBe(1)
    expect(ctl.moveSrc).toBe('')
  })
})

describe('snappedOverlapTank 仲裁后物理安全门', () => {
  it('dodge/evade 改出的垂直方向会 snap 进敌车边角 ⇒ 修正为脱离或刹停', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 80
    p.y = 154.9 // g93 几何：水平 left 转向会 snap 进敌车边角
    p.dir = 'down'
    p.prevMoveDir = 'down'
    const e = placeEnemy(w, 4, 11, 'basic', 'down')
    e.x = 64
    e.y = 188.4
    e.spawnTimer = 0
    expect(snappedOverlapTank(w, p, 'left')).not.toBeNull()
    const ctl = new GoalController(w, {})
    const priv = ctl as unknown as {
      applySnappedGate(player: typeof p, d: Record<string, unknown>): void
    }
    const decision: Record<string, unknown> = {
      moveDir: 'left',
      source: 'dodge',
      moveSrc: 'drive',
      heldDir: null,
      heldTicks: 0,
      replan: false,
      cancelFire: false,
      gate: 'force',
      holdTicks: 13,
      applyHoldGate: false,
      clearHeld: false,
      force: false,
    }
    priv.applySnappedGate(p, decision)
    // 命中物理门：要么改成安全脱离方向（force，不能仍为 left），要么刹停（null + clearHeld + cancelFire）
    if (decision.moveDir === null) {
      expect(decision.clearHeld).toBe(true)
      expect(decision.cancelFire).toBe(true)
    } else {
      expect(decision.moveDir).not.toBe('left')
      expect(decision.moveSrc).toBe('force')
      expect(decision.heldDirOverride).toBe(decision.moveDir)
    }
  })
})

describe('R7 dodge-l0 感知 parity（canStep vs stepStatus+turnWillCommit）', () => {
  it('对齐站位 + 地形：四向结论一致', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 10 * CELL
    p.y = 12 * CELL
    w.tileMap.set(12, 12, 'brick')
    w.tileMap.set(10, 14, 'brick')
    for (const d of ['up', 'down', 'left', 'right'] as const) {
      const a = canStep(w, p, d, true)
      const b = stepStatus(w, p, d) === 'free' && turnWillCommit(w, p, d)
      expect(a).toBe(b)
    }
  })

  it('已记录例外：canStep 不含转向冷却（turnWillCommit false 而 canStep true）；斜向漂移 snap 使 canStep 更保守', () => {
    // 例外 ①：转向冷却由 `dodge-l0` 的 allowed 过滤单独处理，不在 canStep 几何里。
    const w = makeWorld()
    const p = w.player!
    p.lastTurnMs = w.frame * TICK_MS
    p.prevMoveDir = 'up'
    p.dir = 'up'
    w.rules = { ...w.rules, turnCooldownMs: 200 }
    expect(canStep(w, p, 'down', true)).toBe(true)
    expect(turnWillCommit(w, p, 'down')).toBe(false)
    // 例外 ②：canStep 先 snap 到格点再扫矩形；斜向非对齐位置可能被预览成撞车
    // （stepStatus 以真实像素步进判 free）——dodge-l0 用 canStep 的保守口径，保持白名单不变。
    const w2 = makeWorld()
    const p2 = w2.player!
    p2.x = 10 * CELL + 7.3
    p2.y = 12 * CELL + 3.1
    p2.dir = 'left'
    placeEnemy(w2, 12, 12, 'basic', 'up')
    expect(canStep(w2, p2, 'right', true)).toBe(false)
    expect(stepStatus(w2, p2, 'right')).toBe('free')
  })
})

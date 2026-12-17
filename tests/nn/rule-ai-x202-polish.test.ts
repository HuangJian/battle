/**
 * x202 尾 1500 打磨遗留机制的回归测试（2026-12-16）。
 *
 * 钉六件事：
 *   ① GUARD：基地另一侧 + 来不及回防 ⇒ 按；已有友军守卫 ⇒ 不叠；
 *   ② FRENZY：火线 ≥2 个基地威胁敌 ⇒ 按（朝向不对先转，下一拍再按）；
 *   ③ FRENZY：会打到自家基地/环墙（含被敌车挡住后面的弹道）⇒ 绝不按；
 *   ④ FRENZY：残血 + 无对枪优势 ⇒ 单个直击基地敌也按；仅打环墙或敌火力更低 ⇒ 不按；
 *   ⑤ 高价值道具 6 格内取消基地兜底 120 拍锁；
 *   ⑥ DEFEND 底行横车禁 solo 80 拍 crossWait，残血一枪可收时保留。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { defaultGameTask, goalOptionsOf } from '../../tools/sim/human-replay/auto-goal-game-run'

type PrivateCtl = {
  updateSuperItems(player: NonNullable<World['player']>): void
  maybeBaseFallback(): void
  crossWaitFor(
    player: NonNullable<World['player']>,
    enemies: NonNullable<World['player']>[],
    dir: 'up' | 'down' | 'left' | 'right',
    limit?: number,
  ): number
  baseFallbackAt: number
  trackedId: number | null
}

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9916, name: 'x202 polish arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(16)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.tanks.push(world.player!)
  // 别让 kill 掉一个敌人就判 stageclear（控制器在非 playing 状态会停机）。
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  return world
}

/** 直接调私有决策函数：本轮机制都是「每拍先算标志，再由 Simulation 消费」的纯判据。 */
function superItems(world: World, ctl: GoalController, player = world.player!) {
  const priv = ctl as unknown as PrivateCtl & { moveDir: string | null }
  priv.updateSuperItems(player)
  return {
    guard: ctl.wasItemPressed('guard'),
    frenzy: ctl.wasItemPressed('frenzy'),
    dir: priv.moveDir,
  }
}

describe('x202 polish — super items', () => {
  it('GUARD：基地另一侧且有敌直击基地 ⇒ 按；来不及回防才按', () => {
    const w = makeWorld()
    positionPlayer(w, 2, 20, 'up') // 基地左侧、远离基地
    const e = placeEnemy(w, 20, 24, 'basic', 'left') // 基地右侧底行，炮口朝基地
    expect(e.alive).toBe(true)
    w.guardStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).guard).toBe(true)

    // 已有友军守卫存活 ⇒ 不叠加（叠加会多刷敌人）。
    w.allies.push({
      alive: true,
      isDecoy: false,
    } as unknown as NonNullable<World['allies'][number]>)
    expect(superItems(w, ctl).guard).toBe(false)
  })

  it('GUARD：玩家已能回防到位（守位 ≤8 格）⇒ 不按', () => {
    const w = makeWorld()
    positionPlayer(w, 12, 18, 'up') // 基地正上方，几格就能回防
    placeEnemy(w, 20, 24, 'basic', 'left')
    w.guardStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).guard).toBe(false)
  })

  it('FRENZY：火线 2 个直击基地/环墙车 ⇒ 按；朝向不对先转向，不按', () => {
    const w = makeWorld()
    positionPlayer(w, 5, 20, 'up') // 先朝上，面向右火线上的两辆基地威胁车
    w.tileMap.grid[23]![11] = 'brick' // 环墙砖：右侧车朝下打环墙
    placeEnemy(w, 10, 20, 'basic', 'down') // 只打环墙
    placeEnemy(w, 11, 20, 'basic', 'down') // 直击基地列
    w.frenzyStock = 1
    const ctl = new GoalController(w)
    const first = superItems(w, ctl)
    expect(first.frenzy).toBe(false)
    expect(first.dir).toBe('right') // 先转向

    w.player!.dir = 'right'
    const second = superItems(w, ctl)
    expect(second.frenzy).toBe(true)
  })

  it('FRENZY：射线会先撞自家基地 ⇒ 绝不按', () => {
    const w = makeWorld()
    // 玩家在基地左边同一行，朝右的射线先撞基地；敌人在基地右侧，仍是基地威胁车。
    positionPlayer(w, 11, 24, 'right')
    placeEnemy(w, 16, 24, 'basic', 'left')
    w.frenzyStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).frenzy).toBe(false)
  })

  it('FRENZY：弹道会击中自家环墙（即使先有敌车挡着）⇒ 绝不按', () => {
    const w = makeWorld()
    positionPlayer(w, 0, 24, 'right')
    placeEnemy(w, 4, 24, 'basic', 'right')
    placeEnemy(w, 8, 24, 'basic', 'right')
    // 环墙左列两块砖：敌方只打得到环墙，玩家朝右的连发同样会命中环墙。
    w.tileMap.grid[24]![11] = 'brick'
    w.tileMap.grid[25]![11] = 'brick'
    w.frenzyStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).frenzy).toBe(false)
  })

  it('FRENZY：残血且该方向无对枪优势 ⇒ 单个直击基地敌也按', () => {
    const w = makeWorld()
    positionPlayer(w, 5, 20, 'right')
    w.player!.hp = Math.floor(w.player!.maxHp * 0.5)
    // power 车 = 明确「无对枪优势」且开火频率高于玩家；在基地列上直击基地，但玩家右向弹道不经过基地/环墙。
    placeEnemy(w, 11, 20, 'power', 'down')
    w.frenzyStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).frenzy).toBe(true)

    // 满血时同一场景不放（残血门）。
    w.player!.hp = w.player!.maxHp
    expect(superItems(w, ctl).frenzy).toBe(false)
  })

  it('FRENZY：残血单敌只打得到环墙、打不到基地 ⇒ 不按', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 4, 'down')
    // 环墙格 (11,23) 的砖挡住基地：敌车沿该列只能打到环墙。
    w.tileMap.grid[23]![11] = 'brick'
    placeEnemy(w, 10, 6, 'power', 'down')
    w.player!.hp = Math.floor(w.player!.maxHp * 0.5)
    w.frenzyStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).frenzy).toBe(false)
  })

  it('FRENZY：残血单敌但开火频率低于玩家（玩家有对枪优势）⇒ 不按', () => {
    const w = makeWorld()
    positionPlayer(w, 5, 24, 'right')
    w.player!.hp = Math.floor(w.player!.maxHp * 0.5)
    // armor 0.90× 比玩家 1.05× 慢；朝右直行能打到基地。
    placeEnemy(w, 8, 24, 'armor', 'right')
    // 另一辆炮口压着玩家：让 duelAdvantage=false，隔离火力（开火频率）门。
    placeEnemy(w, 3, 24, 'basic', 'right')
    w.frenzyStock = 1
    const ctl = new GoalController(w)
    expect(superItems(w, ctl).frenzy).toBe(false)
  })
})

describe('x202 polish — 兜底 / crossWait / 默认口径', () => {
  it('高价值道具进入 6 格 ⇒ 取消基地兜底锁，让 PICKUP 接管', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 20)
    w.powerUps.push({
      alive: true,
      type: 'freeze',
      x: 12 * CELL,
      y: 21 * CELL,
      w: CELL,
      h: CELL,
    } as unknown as NonNullable<World['powerUps'][number]>)
    const ctl = new GoalController(w)
    const priv = ctl as unknown as PrivateCtl
    priv.baseFallbackAt = w.frame + 120
    priv.maybeBaseFallback()
    expect(priv.baseFallbackAt).toBeLessThan(w.frame)

    // 换成 7 格外的道具 ⇒ 锁保留。
    w.powerUps.length = 0
    w.powerUps.push({
      alive: true,
      type: 'freeze',
      x: 17 * CELL,
      y: 21 * CELL,
      w: CELL,
      h: CELL,
    } as unknown as NonNullable<World['powerUps'][number]>)
    priv.baseFallbackAt = w.frame + 120
    priv.maybeBaseFallback()
    expect(priv.baseFallbackAt).toBe(w.frame + 120)
  })

  it('DEFEND 底行横车禁 solo 80 拍 crossWait；非 DEFEND 保留长等', () => {
    const mk = (defend: boolean): number => {
      const w = makeWorld()
      positionPlayer(w, 10, 20, 'down')
      const e = placeEnemy(w, 6, 23, 'basic', 'right')
      e.vx = 1 // crossWait 读的是本拍速度（私有判据不跑 Simulation，得自己给）
      e.hp = 1000 // 排除「残血一枪可收」保留长等的分支
      w.guardStock = 0
      w.frenzyStock = 0
      const ctl = new GoalController(w, { crossWaitMax: 12 })
      const priv = ctl as unknown as PrivateCtl
      priv.trackedId = e.id
      const goal: GoalTokenLike = {
        type: GOAL_HUNT,
        defend,
        targetKind: 2,
        cell: 6 + 23 * GRID,
        trackId: e.id,
      }
      ctl.setGoals([goal])
      return priv.crossWaitFor(w.player!, [e], 'down')
    }
    const withDefend = mk(true)
    const withoutDefend = mk(false)
    expect(withoutDefend).toBeGreaterThan(12) // solo HUNT 的长等确实有效
    expect(withDefend).toBeLessThanOrEqual(12) // DEFEND 底行威胁不放长等
  })

  it('贴边拦截：一枪可收的跟踪目标不被远处预威胁抢走站位（g106）', () => {
    const mk = (woundHp: number): { col: number; row: number } | null => {
      const w = makeWorld()
      w.baseHp = 20 // edgeGateOpen：告急窗口才开发现条款
      positionPlayer(w, 5, 21, 'down')
      const near = placeEnemy(w, 5, 24, 'basic', 'down')
      near.hp = woundHp
      placeEnemy(w, 24, 11, 'basic', 'down') // 右侧远处的下行预威胁
      const ctl = new GoalController(w)
      ctl.setGoals([{ type: GOAL_HUNT, targetKind: 2, cell: 5 + 24 * GRID, trackId: near.id }])
      ;(ctl as unknown as PrivateCtl).trackedId = near.id
      return ctl.chooseStance(w.player!, near)
    }
    const healthy = mk(1000) // 远车值得提前拦 ⇒ 站位被拉到右侧
    const wounded = mk(1) // 一发就能收掉近车 ⇒ 不放远车抢站位
    expect(healthy).not.toBeNull()
    expect(wounded).not.toBeNull()
    expect(healthy!.col).toBeGreaterThan(wounded!.col + 5)
  })

  it('整局默认任务开启 shootStaleByHit（SHOOT 空转按上次命中算）', () => {
    const task = defaultGameTask(0, '')
    expect(task.shootStaleByHit).not.toBe(false)
    expect(goalOptionsOf(task)?.shootStaleByHit).toBe(true)
  })
})

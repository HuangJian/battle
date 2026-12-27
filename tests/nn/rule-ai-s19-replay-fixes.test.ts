/**
 * hard-s19-base-l3-t38-seed43895733 回放暴露的三个问题确定性回归（2026-12-22 用户口径）：
 *   ① 敌人全在北半区、基地无威胁 ⇒ 下半区道具（含远处 fence）应捡尽捡；
 *      8 格内高价值道具优先于 DEFEND，除非 defend 目标拆家耗时 < 玩家拣到道具耗时。
 *   ② southStrikeThreat 的 HUNT 优先级高于其它非 defend 目标（不 SHOOT 抢主目标）。
 *   ③ 紧急回防底行（defend target 或距底行 ≤3 行的 southStrikeThreat）时，
 *      非 defend / 非近底 southStrikeThreat 只能前向枪；其它转弯开火必须按弹速+敌速能命中；
 *      赶路途中向非捷径方向转弯开火后停住，等转向冷却结束再回原方向。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID, TICK_MS } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, type GoalTokenLike } from '../../src/ai/rule/types'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { vertexForCell } from '../../src/ai/rule/goals/freeze-goals'
import { allEnemiesNorthHalf, southHalfPickupWindow } from '../../src/ai/rule/goals/goal-pickup'
import { southRowsToBottom, southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { centerCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'

function arena(id: number): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name: 's19 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 19, baseHp = 120): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(9919), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = baseHp
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.nextFireInterval = 400
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

function addRingBricks(w: World): void {
  for (const c of [11, 12, 13, 14]) w.tileMap.grid[23]![c] = 'brick'
  w.tileMap.grid[24]![11] = 'brick'
  w.tileMap.grid[24]![14] = 'brick'
  w.tileMap.grid[25]![11] = 'brick'
  w.tileMap.grid[25]![14] = 'brick'
  w.tileMap.rebuildBaseCache()
}

function huntToken(e: Tank, defend = false): GoalTokenLike {
  const c = centerCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, c.col, c.row),
    trackId: e.id,
    ...(defend ? { defend: true } : {}),
  }
}

const PICKUP_OPTS = {
  pickupRadius: 8,
  pickupFirstRadius: 6,
  pickupWide: 16,
  pickupDetour: 6,
  pickupValueBonus: 4,
  ringDanger: -1,
  shoot: true,
  shootAfterTick: 0,
}

describe('s19 ① 下半区道具全拾取与高价值 vs DEFEND 竞速', () => {
  it('敌人全北半区 + 基地无威胁 + 玩家下半区：远处 fence（>6 格）也应 PICKUP priority=1', () => {
    const w = makeWorld(19, 120)
    addRingBricks(w)
    positionPlayer(w, 11, 21, 'up') // 中心 (12,22)
    placeEnemy(w, 10, 5, 'fast', 'right')
    placeEnemy(w, 17, 6, 'fast', 'left')
    w.powerUps.push(makePowerUp(23, 21, 'fence')) // 中心 (24,22)，距玩家 12 格
    expect(allEnemiesNorthHalf(w)).toBe(true)
    expect(southHalfPickupWindow(w)).toBe(true)
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(pk!.cell).toBe(vertexForCell(w, 23, 21))
  })

  it('DEFEND 期 8 格内高价值：defend 目标拆家更快（73 拍 < 拾取）⇒ 不升 priority=1，先守家', () => {
    const w = makeWorld(13, 34)
    positionPlayer(w, 10, 16, 'up') // 中心 (11,17)
    const e = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    // 新口径（s34-t75）：southStrikeThreat ≥1 时高价值防守道具优先；这里保留
    // “无 ST 且仅 1 辆下半区敌车”的旧竞速契约对照（钢墙挡住南下直击 ⇒ 不构成 ST；
    // 拆家估算多一发破墙 = 73 拍）。
    w.tileMap.grid[BASE_POS.row - 3]![BASE_POS.col] = 'steel'
    w.tileMap.rebuildBaseCache()
    expect(southStrikeThreat(w, e)).toBe(false)
    w.powerUps.push(makePowerUp(3, 17, 'emp')) // 距玩家中心 8 格
    const goals = inferGoals(w, PICKUP_OPTS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_PICKUP && g.priority === 1)).toBe(false)
    expect(goals[0]!.type).toBe(GOAL_DEFEND)
  })

  it('DEFEND 期 8 格内高价值：玩家先捡到（拾取 < 拆家）⇒ PICKUP priority=1 先于 DEFEND', () => {
    const w = makeWorld(101, 120)
    positionPlayer(w, 10, 15, 'right') // 中心 (11,16)
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 16, 'armor', 'down') // 拆家远慢于 1 格拾取
    w.powerUps.push(makePowerUp(11, 15, 'emp')) // 1 格
    const goals = inferGoals(w, PICKUP_OPTS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
  })
})

describe('s19 ② southStrikeThreat 的 HUNT 优先级高于其它非 defend 目标', () => {
  it('southStrikeThreat=true 且 southLanePriorityThreat=false 也进 south_lane 层并压过 close 目标', () => {
    const w = makeWorld(191)
    const p = w.player!
    positionPlayer(w, 12, 9, 'right') // 中心 (13,10)
    const south = placeEnemy(w, 6, 8, 'fast', 'down') // 中心 (7,9)：距底行 16、不在走廊
    const close = placeEnemy(w, 15, 9, 'basic', 'left') // 中心 (16,10)，秒距 3
    expect(southStrikeThreat(w, south)).toBe(true)
    expect(southStrikeThreat(w, close)).toBe(false)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(south.id)
    expect(out[0]!.tier).toBe('south_lane')
    expect(out.find((c) => c.tank.id === close.id)!.tier).toBe('close')
  })

  it('北端剂量门：中心行 < 8 的 southStrikeThreat 不进 south_lane，不把主 HUNT 从近处目标拉走', () => {
    const w = makeWorld(192)
    const p = w.player!
    positionPlayer(w, 12, 9, 'right') // 中心 (13,10)
    const far = placeEnemy(w, 16, 5, 'fast', 'down') // 中心 (17,6)：走廊 ±6 ⇒ southStrikeThreat，但 row<8
    const close = placeEnemy(w, 15, 9, 'basic', 'left') // 中心 (16,10)，距玩家 3
    expect(southStrikeThreat(w, far)).toBe(true)
    expect(southStrikeThreat(w, close)).toBe(false)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(close.id)
    expect(out.find((c) => c.tank.id === far.id)!.tier).not.toBe('south_lane')
  })
})

describe('s19 ③ 回防赶路中的转弯开火', () => {
  function defendTravelSetup() {
    const w = makeWorld(193, 120)
    addRingBricks(w)
    const p = w.player!
    positionPlayer(w, 11, 12, 'down') // 中心 (12,13)
    const tracked = placeEnemy(w, 8, 24, 'armor', 'left') // 底行直击位 defend target
    expect(southStrikeThreat(w, tracked)).toBe(true)
    const east = placeEnemy(w, 22, 12, 'armor', 'down') // 中心 (23,13)，距底行 12 (>3)
    east.vx = 0
    east.vy = east.speed
    east.moving = true
    expect(southStrikeThreat(w, east)).toBe(true)
    expect(southRowsToBottom(east)).toBeGreaterThan(3)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(tracked, true)])
    ctl.goalCell = { col: 12, row: 24 }
    ctl.path = []
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-lane'
    return { w, p, tracked, east, ctl }
  }

  it('紧急回防底行时东边远距 southStrikeThreat（非 defend/非 ≤3 行）只允许前向枪：不转向开火', () => {
    const { p, ctl } = defendTravelSetup()
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
    expect(ctl.moveDir).not.toBe('right')
  })

  it('普通 HUNT 对枪保留旧口径：frozen-only 转弯枪仍允许（严格命中门只收赶路/空间目标/守家）', () => {
    const w = makeWorld(194)
    const p = w.player!
    positionPlayer(w, 8, 18, 'left')
    const e = placeEnemy(w, 8, 8, 'basic', 'right') // 同列上方，横移
    e.vx = e.speed
    e.vy = 0
    e.moving = true
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    ctl.goalCell = { col: 8, row: 8 }
    ctl.path = []
    // 普通 HUNT 不在赶路/守家：全局收紧转弯枪实测满池 −36，保留既有 frozen 兜底。
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.fireAimDir).toBe('up')
  })

  it('守家期（目标集含 DEFEND）转弯开火必须按弹速+敌速能命中：frozen-only 移动目标被拒', () => {
    const w = makeWorld(196)
    const p = w.player!
    positionPlayer(w, 8, 18, 'left')
    const e = placeEnemy(w, 8, 8, 'basic', 'right')
    e.vx = e.speed
    e.vy = 0
    e.moving = true
    const ctl = new GoalController(w)
    ctl.setGoals([{ type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 }, huntToken(e)])
    ctl.goalCell = { col: 8, row: 8 }
    ctl.path = []
    // 朝上冻结解存在，但敌人横移、匀速解无命中 ⇒ 守家期不得转向开火。
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
  })

  it('赶路途中向非捷径方向（右≠下）转弯开火：开一枪后停住，等转向冷却结束再转回原方向', () => {
    const w = makeWorld(195, 120)
    addRingBricks(w)
    const p = w.player!
    positionPlayer(w, 11, 21, 'down') // 中心 (12,22)，尚在守位北侧
    p.prevMoveDir = 'down'
    const tracked = placeEnemy(w, 8, 24, 'armor', 'left')
    const east = placeEnemy(w, 22, 21, 'armor', 'down') // 距底行 3 (≤3)，可转弯开火
    expect(southRowsToBottom(east)).toBe(3)
    expect(southStrikeThreat(w, east)).toBe(true)
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(tracked, true)])
    ctl.goalCell = { col: 12, row: 24 }
    ctl.path = []
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-lane'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.fireAimDir).toBe('right')
    expect(ctl.moveDir).toBe('right')
    expect(ctl.travelTurnFireDir).toBe('right')
    expect(ctl.travelTurnFireReturnDir).toBe('down')
    // 模拟引擎接受了转向 right：转向冷却内只能原地停住（不得继续向东/转回）。
    p.dir = 'right'
    p.prevMoveDir = 'right'
    p.lastTurnMs = w.frame * TICK_MS
    let stopped = true
    let ticks = 0
    while (stopped && ticks < 30) {
      w.frame += 1
      ticks += 1
      stopped = tryDirectFire(ctl, p, GOAL_HUNT)
      if (stopped) {
        expect(ctl.moveDir).toBeNull()
        expect(ctl.fireAimDir).toBeNull()
      }
    }
    // 转向冷却期满：清停住状态并进入冷却，放开赶路（由 drive 请求原方向 down）。
    expect(stopped).toBe(false)
    expect(ticks).toBeGreaterThan(0)
    expect(ctl.travelTurnFireDir).toBeNull()
    expect(ctl.travelTurnFireReturnDir).toBeNull()
    expect(ctl.travelTurnFireCd).toBeGreaterThan(0)
  })
})

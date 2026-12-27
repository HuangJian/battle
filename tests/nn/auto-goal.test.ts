/**
 * auto-goal.test.ts — 纯规则目标识别（`src/ai/rule/auto-goal.ts`）的契约测试。
 *
 * 钉这几件事：
 *   ① 无敌人 ⇒ 空目标集（清场/等刷新，HOLD 由执行器负责）；
 *   ② 基地裸奔弹道上的车 ⇒ `[DEFEND, HUNT]`，HUNT 的 trackId 就是这辆车；
 *   ③ 多车时选**离基地最近**的那辆（人类口径），而不是离玩家最近的；
 *   ④ 顺路拾取：最近道具 ≤8 格 ⇒ PICKUP 排在 HUNT 前；远道具 / 关闭选项不给；
 *      freeze/bomb/fence ⇒ PICKUP 先于 DEFEND（priority=1），其它类型 DEFEND 先；
 *   ⑤ SHOOT（v11 用户口径）：**无距离限制**，打「第一个进入火线的敌人」；多个近乎同时进入
 *      火线时按价值选（基地威胁 > 能掉落道具 > 残血 > 其它）；对枪无优势（power 车 /
 *      目标炮口压着玩家 / ≥2 个炮口对着玩家）或有 DEFEND 守位 ⇒ HUNT；
 *   ⑥ DEFEND 新口径（2026-12-13）：四条判据的并集（见 `defend-threat.ts`），没有环墙急救门；
 *      目标集 = 无格标记 + 每个威胁一个带 `defend` 的 HUNT；守位由 `defendStanceCell` 约束。
 *      整局面板缺省 `nearBaseDist=16`；开局哨位 `opening` 缺省关。
 * 另断言纯函数不改世界（AGENTS §2.1：执行器/目标层只读 World）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { PowerUp, StageData } from '../../src/types'
import { inferGoals, mergeBaseThreat } from '../../src/ai/rule/auto-goal'
import { HIGH_VALUE_PICKUPS, bestPickup } from '../../src/ai/rule/goal-pickup'
import { bottomRowInterceptCell, defendStanceCell } from '../../src/ai/rule/goal-defend'
import { expectAtCell, pickHopCellEV, pickStanceCell } from '../../src/ai/rule/goal-shoot'
import { GoalController } from '../../src/ai/rule'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
} from '../../src/ai/rule/types'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9902, name: 'auto-goal arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(11)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  world.player!.x = 3 * CELL
  world.player!.y = 20 * CELL
  // 与 hard 难度 / g36 接管点同口径：DEFEND 期拾取门要求基地已受损。
  world.baseMaxHp = 120
  world.baseHp = 70
  return world
}

/** 在道具格放一个存活道具（玩家在 (3,20)）。 */
function placeItem(
  w: World,
  col: number,
  row: number,
  id = 9001,
  type: PowerUp['type'] = 'star',
): PowerUp {
  const pu: PowerUp = {
    id,
    type,
    x: col * CELL,
    y: row * CELL,
    w: CELL,
    h: CELL,
    alive: true,
    blinkTimer: 0,
    lifeTimer: 0,
  }
  w.addPowerUp(pu)
  return pu
}

describe('auto-goal 纯规则目标识别', () => {
  it('无敌人 ⇒ 空目标集', () => {
    const w = makeWorld()
    expect(inferGoals(w)).toEqual([])
  })

  it('清场后的 bonus window：场上还剩道具 ⇒ PICKUP（捡完立刻 stageclear）', () => {
    const w = makeWorld()
    w.enemiesRemaining = 0
    w.pickupWindowEntered = true
    placeItem(w, 18, 3, 9101, 'star') // 远离玩家、超出普通拾取半径
    const goals = inferGoals(w)
    expect(goals.map((g) => g.type)).toEqual([GOAL_PICKUP])
    expect(goals[0]!.targetKind).toBe(1)
    expect(goals[0]!.cell).toBeGreaterThanOrEqual(0)
  })

  it('expectAtCell：数「走进我的火线要走几格」（BFS），被封死的车不算', () => {
    const w = makeWorld()
    const p = w.player!
    // 玩家 (3,20)、孤车 (8,8)：横着 5 格进我的列；120 拍 ≈ 7 格 ⇒ 算 1 辆。
    placeEnemy(w, 8, 8)
    expect(expectAtCell(w, p, w.allTanks, 3, 20, 120)).toBe(1)
    // 把敌车用钢墙围死（人走不过来，子弹也打不穿）⇒ 不计。
    for (let k = 6; k <= 10; k++) {
      w.tileMap.grid[6]![k] = 'steel'
      w.tileMap.grid[10]![k] = 'steel'
      w.tileMap.grid[k]![6] = 'steel'
      w.tileMap.grid[k]![10] = 'steel'
    }
    // 直接改写 grid 绕过了 TileMap 写入口：rebuildBaseCache 同步 bump revision（派生缓存契约）。
    w.tileMap.rebuildBaseCache()
    expect(expectAtCell(w, p, w.allTanks, 3, 20, 120)).toBe(0)
  })

  it('expectAtCell：已经绕过我（比我更靠近基地）的车不算「会进我火线」', () => {
    const w = makeWorld()
    const p = w.player!
    // 玩家 (3,20) dBase 13；敌车 (16,22) dBase 6 —— 已经在我和基地之间。
    placeEnemy(w, 16, 22)
    expect(expectAtCell(w, p, w.allTanks, 3, 20, 120)).toBe(0)
  })

  it('expectAtCell：冰冻期静止车不算「会进我火线」；现在已在火线上的仍算', () => {
    const w = makeWorld()
    const p = w.player!
    // 敌车 (8,8) 不在玩家当前火线上：平时 BFS 5 格 ⇒ 1；冰冻期不会走过来 ⇒ 0。
    placeEnemy(w, 8, 8)
    expect(expectAtCell(w, p, w.allTanks, 3, 20, 120)).toBe(1)
    w.freezeTimer = 5000
    expect(expectAtCell(w, p, w.allTanks, 3, 20, 120)).toBe(0)
    // 已在同一列射线上的冰期敌车：hitNow 为真 ⇒ 仍计 1（SHOOT 可继续打它）。
    const w2 = makeWorld()
    placeEnemy(w2, 3, 8)
    w2.freezeTimer = 5000
    expect(expectAtCell(w2, w2.player!, w2.allTanks, 3, 20, 120)).toBe(1)
  })

  it('基地裸奔弹道上的车 ⇒ [DEFEND, HUNT]，HUNT 指向这辆车', () => {
    const w = makeWorld()
    // 基地 (12,24)；车在 (12,18) 朝下，整列无砖 ⇒ 下一枪就拆家。
    const enemy = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    const goals = inferGoals(w)
    expect(goals.length).toBe(2)
    expect(goals[0]!.type).toBe(GOAL_DEFEND)
    expect(goals[1]!.type).toBe(GOAL_HUNT)
    expect(goals[1]!.trackId).toBe(enemy.id)
  })

  it('基地压力门只拦开新段：已有 SHOOT 位不被远车压力掐断', () => {
    const w = makeWorld()
    // 两辆远车把压力推到 0.2 以上（一辆在玩家外侧列、一辆朝基地走），但没有一辆压家。
    placeEnemy(w, 4, 8, 'basic', 'up')
    placeEnemy(w, 0, 2, 'basic', 'right')
    const p = w.player!
    const cell = p.x / CELL + 25 * (p.y / CELL)
    const opts = {
      shoot: true,
      shootStand: true,
      shootPressureMax: 0.2,
      shootPressureBand: 40,
      shootAfterTick: 0,
      shootEndgameOff: 0,
      shootQuietBase: 12,
      shootStandMaxBase: 16,
    }
    expect(inferGoals(w, opts).map((g) => g.type)).not.toContain(GOAL_SHOOT)
    const goals = inferGoals(w, { ...opts, prev: [{ type: GOAL_SHOOT, targetKind: 1, cell }] })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
  })

  it('SHOOT（缺省 spot 模式）：目标是狙击位，不绑具体敌人', () => {
    const w = makeWorld()
    // 玩家 (3,20) 正上方 6 格、朝右游荡（炮口不压玩家）
    placeEnemy(w, 3, 14, 'basic', 'right')
    const goals = inferGoals(w, { ringDanger: -1, shoot: true })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
    expect(goals[0]!.targetKind).toBe(1) // 空间目标 = 格
    expect(goals[0]!.trackId).toBeUndefined()
    expect(goals[0]!.matchKey).toBeUndefined()
    // 狙击位必须与敌车同行或同列（敌车中心格 col 4 / row 15）
    const cell = goals[0]!.cell!
    const col = cell % 25
    const row = Math.floor(cell / 25)
    expect(col === 4 || row === 15).toBe(true)
  })

  it('SHOOT（spot）：敌人不在火线上也给位，站点在它的行列上', () => {
    const w = makeWorld()
    placeEnemy(w, 10, 14, 'basic', 'right') // 不在玩家火线上（不同行列）
    const goals = inferGoals(w, { ringDanger: -1, defendDist: -1, shoot: true })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
    const cell = goals[0]!.cell!
    const col = cell % 25
    const row = Math.floor(cell / 25)
    // 敌车中心格 row 15（col 由 2×2 车身决定）；站点在玩家搜索半径（12 格）内
    expect(col === 10 || col === 11 || row === 15).toBe(true)
    // 位置由基地带主导（dBase 6–20），不再受「玩家身边 12 格」限制
    const dBase = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
    expect(dBase >= 6 && dBase <= 20).toBe(true)
  })

  it('SHOOT（spot）：开局段要求朝北的长射界（能打到地图最北端）', () => {
    const w = makeWorld()
    placeEnemy(w, 10, 14, 'basic', 'right')
    // 把北边大部分列封成砖，只留 col 10 一直通到 row 0。
    // 6px 弹带横跨 col 与 col+1：朝北射界要求 col10 与 col11 两列都通到顶。
    for (let row = 0; row < 14; row++) {
      for (let col = 1; col <= 23; col++) {
        if (col !== 10 && col !== 11) w.tileMap.grid[row]![col] = 'brick'
      }
    }
    const goals = inferGoals(w, { ringDanger: -1, defendDist: -1, shoot: true })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
    const cell = goals[0]!.cell!
    expect(cell % 25).toBe(10) // 开放列
  })

  it('SHOOT（enemy 臂）：目标 = 火线上第一个进入的敌人', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 3, 6, 'basic', 'right') // 14 格 ⇒ 命中拍大
    const near = placeEnemy(w, 3, 16, 'basic', 'right') // 4 格 ⇒ 命中拍小
    const goals = inferGoals(w, { ringDanger: -1, shoot: true, shootMode: 'enemy' })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
    expect(goals[0]!.targetKind).toBe(2)
    expect(goals[0]!.trackId).toBe(near.id)
    expect(goals[0]!.trackId).not.toBe(far.id)
  })

  it('SHOOT（enemy 臂）：近乎同时进线 ⇒ 能掉落道具 / 残血优先', () => {
    const w = makeWorld()
    w.player!.y = 10 * CELL
    placeEnemy(w, 3, 4, 'basic', 'left')
    const bonus = placeEnemy(w, 8, 10, 'basic', 'up')
    bonus.bonus = true
    let goals = inferGoals(w, { ringDanger: -1, shoot: true, shootMode: 'enemy' })
    expect(goals[0]!.trackId).toBe(bonus.id)
    const w2 = makeWorld()
    w2.player!.y = 10 * CELL
    placeEnemy(w2, 3, 4, 'basic', 'left')
    const weak = placeEnemy(w2, 8, 10, 'basic', 'up')
    weak.hp = 90
    goals = inferGoals(w2, { ringDanger: -1, shoot: true, shootMode: 'enemy' })
    expect(goals[0]!.trackId).toBe(weak.id)
  })

  it('SHOOT（enemy 臂）：没有距离限制——贴身与全场最远都给 SHOOT', () => {
    const near = makeWorld()
    placeEnemy(near, 3, 18, 'basic', 'right') // 2 格
    expect(
      inferGoals(near, { ringDanger: -1, shoot: true, shootMode: 'enemy' }).map((g) => g.type),
    ).toEqual([GOAL_SHOOT])
    const far = makeWorld()
    placeEnemy(far, 3, 1, 'basic', 'right') // 19 格
    expect(
      inferGoals(far, { ringDanger: -1, shoot: true, shootMode: 'enemy' }).map((g) => g.type),
    ).toEqual([GOAL_SHOOT])
  })

  it('SHOOT：目标炮口压着玩家（无对枪优势）⇒ 换安全狙击位，不站原地', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'down') // 朝下 = 玩家在它的火线上
    w.tileMap.grid[23]![3] = 'steel' // 底行被钢挡住 ⇒ 不算南下转直击威胁（本用例只测选位）
    const goals = inferGoals(w, { ringDanger: -1, shoot: true })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
    // 新位置不是玩家当前格（当前格被压着）
    expect(goals[0]!.cell).not.toBe(21 * 25 + 4)
  })

  it('SHOOT：多个敌人炮口朝向玩家 ⇒ HUNT', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'right')
    // 左、右各一辆，炮口都顺着玩家所在行 ⇒ 两个炮口对着玩家
    placeEnemy(w, 1, 20, 'basic', 'right')
    placeEnemy(w, 8, 20, 'basic', 'left')
    // 右侧那辆 A* 距环墙 6 ⇒ 新口径下同时是 DEFEND 威胁；本用例只测「不给 SHOOT」。
    const types = inferGoals(w, { shoot: true }).map((g) => g.type)
    expect(types).not.toContain(GOAL_SHOOT)
    expect(types).toContain(GOAL_HUNT)
  })

  it('SHOOT：power 敌人（对枪无优势）⇒ 不站原地，换安全位', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'power', 'right')
    const goals = inferGoals(w, { ringDanger: -1, shoot: true })
    expect(goals.map((g) => g.type)).toEqual([GOAL_SHOOT])
    expect(goals[0]!.cell).not.toBe(21 * 25 + 4)
  })

  // ---- 2026-12-13 x202 接管对齐：对枪 / 自选重入 / 清火线 ----
  /** 玩家 (3,20) 正在据守这一格（`prev` 里的 SHOOT 位置目标）。 */
  const holdPrev = (): { type: number; targetKind: number; cell: number }[] => [
    { type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 },
  ]

  it('SHOOT 对枪（shootDuel）：炮口压着我的车我也能打中它 ⇒ 继续据守', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'down') // 朝下 = 压着我的格；同列 ⇒ 我这一拍也能打中它
    w.tileMap.grid[23]![3] = 'steel' // 底行钢挡 ⇒ 非南下直击威胁
    const off = inferGoals(w, { ringDanger: -1, shoot: true, shootStand: true, prev: holdPrev() })
    expect(off.map((g) => g.type)).toEqual([GOAL_HUNT]) // 旧口径：任何炮口压着就撤
    const on = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
      prev: holdPrev(),
    })
    expect(on.map((g) => g.type)).toEqual([GOAL_SHOOT])
    expect(on[0]!.cell).toBe(3 + 25 * 20) // 还是这一格
  })

  it('SHOOT 非防御出场①：敌车进 dBase≤24 且朝基地横移 ⇒ 提前退 SHOOT 回 HUNT', () => {
    const w = makeWorld()
    // (2,18) 朝右：approachingBaseColumn 几何（dBase 14 > shootQuietBase 12，不走 baseQuiet 门）
    placeEnemy(w, 2, 18, 'basic', 'right')
    const pre = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootExitPreBase: 24,
      shootExitDrainHorizon: 0,
      prev: holdPrev(),
    })
    expect(pre.map((g) => g.type)).toEqual([GOAL_HUNT])
    const off = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootExitPreBase: 0,
      shootExitDrainHorizon: 0,
      prev: holdPrev(),
    })
    expect(off.map((g) => g.type)).toEqual([GOAL_SHOOT])
  })

  it('SHOOT 非防御出场②：无当前火线且短窗 expect<0.9 ⇒ 主动退 SHOOT 回 HUNT', () => {
    const w = makeWorld()
    placeEnemy(w, 24, 1, 'basic', 'up') // 不在玩家当前火线且很远
    w.frame = 1000
    const drain = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootExitDrainHorizon: 120,
      shootExitDrainMin: 0.9,
      shootExitPreBase: 0,
      shootHoldMin: 0,
      shootStaleTicks: 0,
      lastShotFrame: 990,
      prev: holdPrev(),
    })
    expect(drain.map((g) => g.type)).toEqual([GOAL_HUNT])
    const off = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootExitDrainHorizon: 0,
      shootExitPreBase: 0,
      shootHoldMin: 0,
      shootStaleTicks: 0,
      lastShotFrame: 990,
      prev: holdPrev(),
    })
    expect(off.map((g) => g.type)).toEqual([GOAL_SHOOT])
  })

  it('SHOOT 对枪：power 车不算对枪（弹能穿砖，站定就是挨打）⇒ 撤', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'power', 'down')
    const goals = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      prev: holdPrev(),
    })
    expect(goals.map((g) => g.type)).toEqual([GOAL_HUNT])
  })

  it('SHOOT 小挪在路上（stanceHop）：prev 的 NAVIGATE 位还没到 ⇒ 原样续发，不重挑', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'right')
    // 上一段小挪的目标位在正上方 4 格（还没走到）
    const prev = [{ type: GOAL_NAVIGATE, targetKind: 1, cell: 3 + 25 * 16, stanceHop: true }]
    const goals = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootHop: 12,
      shootReentry: false,
      prev,
    })
    expect(goals.map((g) => g.type)).toEqual([GOAL_NAVIGATE])
    expect(goals[0]!.cell).toBe(3 + 25 * 16)
    expect(goals[0]!.stanceHop).toBe(true)
  })

  it('pickHopCellEV：时间预算内、基地带内、不被炮口压着，且收益率严格更高才给格子', () => {
    const w = makeWorld()
    placeEnemy(w, 20, 18, 'basic', 'right') // 在 row 18 的车：我这条 row 20 的线离它 2 格
    const p = w.player!
    // 手给 stay=0（模拟「当前位没仗打」）⇒ 邻居 row 18 应被选中
    const cell = pickHopCellEV(w, p, w.allTanks, 3 + 25 * 20, 4, 16, 240, 0, 0, 60)
    expect(cell).toBeGreaterThanOrEqual(0)
    const c = cell % 25
    const r = (cell / 25) | 0
    expect(Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)).toBeLessThanOrEqual(16)
    // 没有敌车 ⇒ 收益率恒 0 ⇒ 不挪
    const empty = makeWorld()
    expect(
      pickHopCellEV(empty, empty.player!, empty.allTanks, 3 + 25 * 20, 4, 16, 240, 0, 0, 60),
    ).toBe(-1)
    // 时间预算不够（T 太小）⇒ 不挪
    expect(pickHopCellEV(w, p, w.allTanks, 3 + 25 * 20, 4, 16, 40, 0, 0, 90)).toBe(-1)
  })

  it('SHOOT 自选重入（shootReentry=false，面板缺省）：没站在位上就不自己开新段', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'right') // 火线上有车、也不压我
    const goals = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootReentry: false,
    })
    expect(goals.map((g) => g.type)).toEqual([GOAL_HUNT])
    // 旧口径（缺省 true）会自己站一段
    const old = inferGoals(w, { ringDanger: -1, shoot: true, shootStand: true })
    expect(old.map((g) => g.type)).toEqual([GOAL_SHOOT])
  })

  it('SHOOT 单段承诺上限（shootMaxTicks）：无当前火线到期交回 HUNT；交火中不因计时退出', () => {
    const w = makeWorld()
    placeEnemy(w, 8, 8, 'basic', 'up') // 当前火线无车，但未来会走进火线
    const active = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootMaxTicks: 240,
      shootCooldown: 120,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20, untilFrame: 9999 }],
    })
    expect(active.map((g) => g.type)).toEqual([GOAL_SHOOT])
    expect(active[0]!.untilFrame).toBe(9999) // 续约不改段尾承诺期
    const expired = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootMaxTicks: 240,
      shootCooldown: 120,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20, untilFrame: w.frame }],
    })
    expect(expired.map((g) => g.type)).toEqual([GOAL_HUNT])
    expect(expired[0]!.untilFrame).toBe(w.frame + 120) // 退出口也进冷却（此前只有 muzzled/离位才有）

    const combat = makeWorld()
    placeEnemy(combat, 3, 14, 'basic', 'right') // 当前就能直射
    const held = inferGoals(combat, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootMaxTicks: 240,
      shootCooldown: 120,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20, untilFrame: combat.frame }],
    })
    expect(held.map((g) => g.type)).toEqual([GOAL_SHOOT])
  })

  it('SHOOT 时间门（shootStaleTicks）：无当前火线才退出；交火中不因 stale 退出', () => {
    const w = makeWorld()
    placeEnemy(w, 8, 8, 'basic', 'up')
    placeEnemy(w, 10, 2, 'basic', 'up')
    w.frame = 1000
    const stale = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootStaleTicks: 180,
      shootStaleMaxEnemies: 999,
      lastShotFrame: 500,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 }],
    })
    expect(stale.map((g) => g.type)).toEqual([GOAL_HUNT])
    const fresh = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootStaleTicks: 180,
      shootStaleMaxEnemies: 999,
      lastShotFrame: 990,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 }],
    })
    expect(fresh.map((g) => g.type)).toEqual([GOAL_SHOOT])
    const combat = makeWorld()
    placeEnemy(combat, 3, 14, 'basic', 'right')
    combat.frame = 1000
    const held = inferGoals(combat, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootStaleTicks: 180,
      shootStaleMaxEnemies: 999,
      lastShotFrame: 500,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 }],
    })
    expect(held.map((g) => g.type)).toEqual([GOAL_SHOOT])
  })

  it('SHOOT：有 DEFEND 守位（非 defend 场景才用 SHOOT）⇒ HUNT', () => {
    const w = makeWorld()
    // 目标在 (12,12) 朝下：不压玩家火线，但 dBase 12 ≤ defendDist ⇒ 给守位
    placeEnemy(w, BASE_POS.col, 12, 'basic', 'down')
    w.player!.x = BASE_POS.col * CELL
    w.player!.y = 18 * CELL
    expect(inferGoals(w, { shoot: true }).map((g) => g.type)).toEqual([GOAL_DEFEND, GOAL_HUNT])
  })

  it('SHOOT 与 DEFEND 严格互斥：基地受压进入 DEFEND 时已激活的 SHOOT 段也自动退出', () => {
    const w = makeWorld()
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    const goals = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootEntryPick: true,
      shootEntryNoLine: true,
      shootEntryWalk: 1,
      shootPickStepW: 1.4,
      shootPickNorthW: 0.7,
      shootPickBaseW: 1.5,
      shootPickForwardW: 1.5,
      shootPickNearW: 2.5,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20, untilFrame: 9999 }],
    })
    const types = goals.map((g) => g.type)
    expect(types).not.toContain(GOAL_SHOOT)
    expect(types).toContain(GOAL_DEFEND)
    expect(types).toContain(GOAL_HUNT)
  })

  it('SHOOT：基地安静门按几何威胁判 —— 路过基地 12 格内但不威胁基地的敌车不掐 SHOOT 段', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'right') // 只是在基地 12 格内横穿，不朝基地来
    const goals = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootQuietBase: 30,
      shootCooldown: 120,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20, untilFrame: 9999 }],
    })
    expect(goals.map((g) => g.type)).toContain(GOAL_SHOOT)
  })

  it('SHOOT：DEFEND 结束的 180 拍窗口同样受基地安静门/基地威胁门约束', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 24, 'basic', 'right') // 底行朝右可打到基地：按几何威胁触发基地安静门
    const goals = inferGoals(w, {
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootQuietBase: 30,
      lastDefendFrame: w.frame - 10,
    })
    expect(goals.map((g) => g.type)).not.toContain(GOAL_SHOOT)
    expect(goals.map((g) => g.type)).toContain(GOAL_HUNT)
  })

  it('pickStanceCell：几何选位器按车头/朝北/近敌挑一步内安全格，且确定性', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'right') // 与玩家同列朝右，玩家朝上
    const p = w.player!
    const pick = () => pickStanceCell(w, p, w.allTanks, 1, 40, 240, 0.2, 1.4, 0.7, 1.5, 1.5, 2.5)
    const cell = pick()
    expect(cell).toBe(3 + 25 * 19) // 前进一步（朝上）且更近敌车
    expect(pick()).toBe(cell) // 同世界同参数逐位一致
    // 候选格确定性：玩家格仍在可站集合内但被移动成本/权重判低。
    expect(pick()).not.toBe(3 + 25 * 20)
    // `preferCurrent`：当前格本身合格时先占当前格，不为了邻格分差多走一步。
    const stay = pickStanceCell(w, p, w.allTanks, 1, 40, 240, 0.2, 1.4, 0.7, 1.5, 1.5, 2.5, true)
    expect(stay).toBe(3 + 25 * 20)
    // 新权重（nowW>0）硬门：没有当前直射火线的候选格全部拒绝。
    const noLine = makeWorld()
    placeEnemy(noLine, 8, 8, 'basic', 'up')
    expect(
      pickStanceCell(
        noLine,
        noLine.player!,
        noLine.allTanks,
        1,
        16,
        240,
        0.2,
        1.6,
        1.0,
        0.8,
        0,
        1.2,
        false,
        2.0,
        0.8,
      ),
    ).toBe(-1)
  })

  it('pickStanceCell：预测火线覆盖按 N 拍后敌车可达站位（当前不同线也能选中未来火线）', () => {
    const w = makeWorld()
    // 敌车 (8,18) 与玩家 (3,20) 及一步内候选格都不同行/列；
    // 但走到 (3,19)（1 步 ≈15 拍）+ 子弹飞 5 格 ≈19 拍 = 34 拍内，
    // 敌车只需 1 格（≈16 拍）就能下到第 19 行进入火线。
    placeEnemy(w, 8, 18, 'basic', 'left')
    const cell = pickStanceCell(
      w,
      w.player!,
      w.allTanks,
      1,
      16,
      240,
      0.2,
      1.6,
      1.0,
      0.8,
      0,
      1.2,
      false,
      2.0,
      0.8,
    )
    expect(cell).toBe(3 + 25 * 19)
  })

  it('pickStanceCell：火线畅通项压过车头邻格（旧权重选离列一步、新权重选当前能直射的格）', () => {
    const w = makeWorld()
    // 敌车左上角在 (1,0)（2×2 车体占 col1–2）：玩家 (3,20) 朝上时，旧权重因车头邻格加分选
    // (3,19)（列 3，当前打不到 col1–2 的敌车），新权重以 nowHits 为主选 (2,20)（列 2 当前直射）。
    placeEnemy(w, 1, 0, 'basic', 'up')
    const p = w.player!
    const oldPick = pickStanceCell(
      w,
      p,
      w.allTanks,
      1,
      40,
      240,
      0.2,
      1.6,
      1.0,
      0.8,
      1.5,
      1.8,
      false,
      0,
      0,
    )
    expect(oldPick).toBe(3 + 25 * 19)
    const newPick = pickStanceCell(
      w,
      p,
      w.allTanks,
      1,
      40,
      240,
      0.2,
      1.6,
      1.0,
      0.8,
      0,
      1.2,
      false,
      2.0,
      0.4,
    )
    expect(newPick).toBe(2 + 25 * 20)
    // 即使保留旧车头/近敌权重，nowHits 足够大也能压过车头邻格。
    const nowWins = pickStanceCell(
      w,
      p,
      w.allTanks,
      1,
      40,
      240,
      0.2,
      1.6,
      1.0,
      0.8,
      1.5,
      1.8,
      false,
      2.0,
      0.4,
    )
    expect(nowWins).toBe(2 + 25 * 20)
  })

  it('SHOOT（enemy 臂）：没目标（缺省）⇒ 退回 HUNT 追近', () => {
    const w = makeWorld()
    placeEnemy(w, 10, 14, 'basic', 'right')
    expect(
      inferGoals(w, {
        ringDanger: -1,
        defendDist: -1,
        shoot: true,
        shootMode: 'enemy',
      }).map((g) => g.type),
    ).toEqual([GOAL_HUNT])
  })

  it('SHOOT（enemy 臂）：没目标 + `shootHold` ⇒ 转移狙击位 / 原地等', () => {
    const w = makeWorld()
    // 玩家 (3,20)；敌车在 (10,14) 朝右：不同行不同列（不在火线）
    placeEnemy(w, 10, 14, 'basic', 'right')
    const goals = inferGoals(w, {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootMode: 'enemy',
      shootHold: true,
    })
    expect(goals.map((g) => g.type)).toEqual([GOAL_NAVIGATE])
    const cell = goals[0]!.cell!
    const col = cell % 25
    const row = Math.floor(cell / 25)
    expect(col === 10 || col === 11 || row === 15).toBe(true)
    // 位置由基地带主导（dBase 6–20），不再受「玩家身边 12 格」限制
    const dBase = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
    expect(dBase >= 6 && dBase <= 20).toBe(true)
    // 远处敌人（整个 6 格邻域都不同行/列）⇒ NAVIGATE 自身格（原地观察）
    const w2 = makeWorld()
    placeEnemy(w2, 24, 1, 'basic', 'right')
    const goals2 = inferGoals(w2, {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootMode: 'enemy',
      shootHold: true,
    })
    expect(goals2.map((g) => g.type)).toEqual([GOAL_NAVIGATE])
    expect(goals2[0]!.cell).toBe(21 * 25 + 4)
  })

  it('SHOOT：关掉选项 / 没有可站的安全位 ⇒ 退回 HUNT', () => {
    const w = makeWorld()
    placeEnemy(w, 3, 14, 'basic', 'right')
    expect(inferGoals(w, { ringDanger: -1 }).map((g) => g.type)).toEqual([GOAL_HUNT])
    // 把玩家周围的同行/同列候选格全塞满砖 ⇒ 没有狙击位
    for (let row = 14; row <= 23; row++) {
      w.tileMap.grid[row]![3] = 'brick'
      w.tileMap.grid[row]![4] = 'brick'
      w.tileMap.grid[row]![5] = 'brick'
    }
    for (let col = 1; col <= 10; col++) {
      w.tileMap.grid[15]![col] = 'brick'
    }
    expect(inferGoals(w, { ringDanger: -1, shoot: true }).map((g) => g.type)).toEqual([GOAL_HUNT])
  })

  it('多车时选离基地最近的那辆（人类口径）', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 1, 1, 'basic', 'down')
    const near = placeEnemy(w, BASE_POS.col, BASE_POS.row - 5, 'basic', 'down')
    const goals = inferGoals(w)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)!
    expect(hunt.trackId).toBe(near.id)
    expect(hunt.trackId).not.toBe(far.id)
  })

  it('顺路道具：≤8 格 ⇒ PICKUP，排在 HUNT 前，格 = 道具顶点', () => {
    const w = makeWorld()
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeItem(w, 5, 20)
    // 空场地无环砖 ⇒ 关掉环墙门（本用例只测拾取），否则会额外给 DEFEND。
    const goals = inferGoals(w, { ringDanger: -1 })
    expect(goals.map((g) => g.type)).toEqual([GOAL_PICKUP, GOAL_HUNT])
    expect(goals[0]!.targetKind).toBe(1)
    // 玩家 (3,20)，道具 (5,20)：道具格自身可站 2×2 ⇒ 顶点 row*25+col。
    expect(goals[0]!.cell).toBe(20 * 25 + 5)
    expect(goals[0]!.priority).toBeUndefined()
  })

  it('DEFEND 期中价值道具不捡（守位优先：DEFEND → HUNT）', () => {
    const w = makeWorld()
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    placeItem(w, 5, 20)
    const goals = inferGoals(w)
    expect(goals.map((g) => g.type)).toEqual([GOAL_DEFEND, GOAL_HUNT])
  })

  it('freeze/bomb/fence 在半径内 ⇒ PICKUP 先于 DEFEND（priority=1）', () => {
    for (const type of ['freeze', 'bomb', 'fence'] as const) {
      const w = makeWorld()
      placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
      placeItem(w, 5, 20, 9004, type)
      const goals = inferGoals(w)
      expect(goals.map((g) => g.type)).toEqual([GOAL_PICKUP, GOAL_DEFEND, GOAL_HUNT])
      expect(goals[0]!.priority).toBe(1)
    }
  })

  it('DEFEND 期 6–12 格 freeze：无 ST 单辆压家且拆家更快（73 拍 < 拾取）⇒ 不升 priority=1，守完再捡（2026-12-22 口径）', () => {
    const w = makeWorld()
    const threat = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    // 新口径（s34-t75）：southStrikeThreat ≥1 时高价值防守道具优先；此处用钢墙
    // 挡住南下直击，保留“无 ST 且仅 1 辆下半区敌车”的旧竞速契约对照。
    w.tileMap.set(BASE_POS.col, BASE_POS.row - 3, 'steel')
    w.tileMap.rebuildBaseCache()
    expect(threat.alive).toBe(true)
    placeItem(w, 10, 20, 9004, 'freeze') // 玩家 (3,20) ⇒ 7 格
    const goals = inferGoals(w)
    expect(goals.map((g) => g.type)).toEqual([GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP])
    expect(goals[2]!.priority).toBe(-1)
  })

  it('DEFEND 期中价值（star）不捡 ⇒ 只剩 DEFEND + HUNT', () => {
    const w = makeWorld()
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    placeItem(w, 5, 20, 9004, 'star')
    const goals = inferGoals(w)
    expect(goals.map((g) => g.type)).toEqual([GOAL_DEFEND, GOAL_HUNT])
  })

  it('GoalController：priority 让 PICKUP 先于 DEFEND 执行', () => {
    const w = makeWorld()
    const ctl = new GoalController(w)
    ctl.setGoals([
      { type: GOAL_DEFEND, targetKind: 1, cell: 20 * 25 + 2 },
      { type: GOAL_PICKUP, targetKind: 1, cell: 20 * 25 + 5, priority: 1 },
    ])
    expect(ctl.activeGoal?.type).toBe(GOAL_PICKUP)
  })

  it('GoalController：集合含 DEFEND 时自动移除 SHOOT 段', () => {
    const w = makeWorld()
    const ctl = new GoalController(w)
    ctl.setGoals([
      { type: GOAL_DEFEND, targetKind: 0, cell: -1 },
      { type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 },
    ])
    expect(ctl.activeGoal?.type).not.toBe(GOAL_SHOOT)
    expect(ctl.activeGoal).toBeNull()
  })

  it('远道具不给 PICKUP；pickupRadius:0 关闭顺路拾取', () => {
    const w = makeWorld()
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeItem(w, 20, 1)
    expect(inferGoals(w, { ringDanger: -1 }).map((g) => g.type)).toEqual([GOAL_HUNT])
    w.powerUps.length = 0
    placeItem(w, 5, 20)
    expect(inferGoals(w, { pickupRadius: 0, ringDanger: -1 }).map((g) => g.type)).toEqual([
      GOAL_HUNT,
    ])
  })

  it('顺路拾取：宽 16 格内、绕路 ≤6 才捡', () => {
    const w = makeWorld()
    // 主目标 (1,1)：玩家在基地带，去那儿的直线上放一个 12 格外的道具 ⇒ 该捡。
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeItem(w, 7, 17)
    let goals = inferGoals(w, { ringDanger: -1 })
    expect(goals.map((g) => g.type)).toContain(GOAL_PICKUP)
    // 同样远、但绕路 16 格的道具 ⇒ 不捡（会为了它离开基地）。
    w.powerUps.length = 0
    placeItem(w, 20, 23)
    goals = inferGoals(w, { ringDanger: -1 })
    expect(goals.map((g) => g.type)).not.toContain(GOAL_PICKUP)
  })

  it('多个道具取离玩家最近的（平局取小 id）', () => {
    const w = makeWorld()
    placeEnemy(w, 1, 1, 'basic', 'up')
    const near = placeItem(w, 4, 20, 9002)
    placeItem(w, 9, 20, 9003)
    const pickup = inferGoals(w).find((g) => g.type === GOAL_PICKUP)!
    expect(pickup.cell).toBe(20 * 25 + 4)
    expect(near.alive).toBe(true)
  })

  it('价值优先拾取：近处的星 vs 5 格外的炸弹 ⇒ 炸弹（pickupValueBonus 4）', () => {
    const w = makeWorld()
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeItem(w, 5, 20, 9002, 'star')
    placeItem(w, 8, 20, 9003, 'bomb')
    const off = inferGoals(w, { ringDanger: -1 }).find((g) => g.type === GOAL_PICKUP)!
    expect(off.cell).toBe(20 * 25 + 5)
    const on = inferGoals(w, { ringDanger: -1, pickupValueBonus: 4 }).find(
      (g) => g.type === GOAL_PICKUP,
    )!
    expect(on.cell).toBe(20 * 25 + 8)
  })

  it('pickupRadius:0 + pickupValueBonus>0 ⇒ 不给 PICKUP（基地不安静也不回退高价值半径）', () => {
    const w = makeWorld()
    // 基地不安静：旧实现把 highRadius 回退到 pickupFirstRadius(6)，2 格内的炸弹会被捡。
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    placeItem(w, 5, 20, 9002, 'bomb')
    const types = inferGoals(w, { ringDanger: -1, pickupRadius: 0, pickupValueBonus: 4 }).map(
      (g) => g.type,
    )
    expect(types).not.toContain(GOAL_PICKUP)
  })

  it('DEFEND 期 8 格内高防守价值道具：拆家更快时不抢 priority=1；基地安静后常规高价值半径仍可捡', () => {
    const w = makeWorld()
    placeItem(w, 11, 20, 9002, 'bomb') // 玩家 (3,20) ⇒ 8 格内
    placeEnemy(w, 1, 1, 'basic', 'up') // 远车：基地安静时仍有主目标
    const threat = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    // 钢墙挡住南下直击 ⇒ 不构成 ST，验证“无 ST 且仅 1 辆下半区敌车”的旧竞速契约。
    w.tileMap.set(BASE_POS.col, BASE_POS.row - 3, 'steel')
    w.tileMap.rebuildBaseCache()
    const opts = {
      ringDanger: -1,
      pickupRadius: 4,
      pickupWide: 16,
      pickupDetour: 0,
      pickupValueBonus: 4,
    }
    const defended = inferGoals(w, opts)
    // 2026-12-22：defend 目标拆家 23 拍 < 10 格拾取，不抢 DEFEND/HUNT。
    expect(defended.some((g) => g.type === GOAL_PICKUP && g.priority === 1)).toBe(false)
    threat.alive = false // 基地安静 ⇒ 常规高价值半径仍可捡
    expect(inferGoals(w, opts).map((g) => g.type)).toContain(GOAL_PICKUP)
  })

  it('基地受威胁时 fence 按高价值计分（基地安静时不）', () => {
    // 受威胁（2026-12-22 竞速口径）：用远处压家威胁让 fence 拾取快于拆家 ⇒ fence 优先。
    const w = makeWorld()
    placeEnemy(w, BASE_POS.col, 0, 'fast', 'down')
    placeItem(w, 5, 20, 9002, 'star')
    placeItem(w, 8, 20, 9003, 'fence')
    const threat = inferGoals(w, { ringDanger: -1, pickupValueBonus: 4 }).find(
      (g) => g.type === GOAL_PICKUP,
    )!
    // 竞速拾取取最近可达顶点：fence 中心 (8,20) ⇒ 顶点 (7,20) 比 (8,20) 少走一格。
    expect(threat.cell).toBe(20 * 25 + 7)
    // 安静：fence 不进高价值集 ⇒ 取更近的星。
    const calm = makeWorld()
    placeEnemy(calm, 1, 1, 'basic', 'up')
    placeItem(calm, 5, 20, 9002, 'star')
    placeItem(calm, 8, 20, 9003, 'fence')
    const safe = inferGoals(calm, { ringDanger: -1, pickupValueBonus: 4 }).find(
      (g) => g.type === GOAL_PICKUP,
    )!
    expect(safe.cell).toBe(20 * 25 + 5)
  })

  it('价值优先拾取：折扣平局 ⇒ 高价值先拿', () => {
    const w = makeWorld()
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeItem(w, 7, 20, 9002, 'star') // 4 格 ⇒ 4 分
    placeItem(w, 11, 20, 9003, 'emp') // 8 格 ⇒ 8−4 = 4 分
    const pickup = inferGoals(w, { ringDanger: -1, pickupValueBonus: 4 }).find(
      (g) => g.type === GOAL_PICKUP,
    )!
    expect(pickup.cell).toBe(20 * 25 + 11)
  })

  it('bestPickup：maxDetour 0 与 nearestPickupOnWay 同义（顺路完全不捡）', () => {
    const w = makeWorld()
    const p = w.player!
    placeItem(w, 10, 20, 9002, 'bomb') // 玩家 (3,20) → (13,20) 的最短路径上
    const base = {
      near: 4,
      far: 16,
      dest: { col: 13, row: 20 },
      valueBonus: 4,
      highRadius: 0,
      highTypes: HIGH_VALUE_PICKUPS,
    }
    expect(bestPickup(w, p, { ...base, maxDetour: 0 })).toBeNull()
    expect(bestPickup(w, p, { ...base, maxDetour: 6 })?.cell).toBe(20 * 25 + 10)
  })

  it('woundedTargetW：粘滞比较用加权分，不把刚选的残血车拉回', () => {
    const w = makeWorld()
    w.enemiesRemaining = 10 // 非终局期：走普通目标层（终局期全 HUNT 排序不套 woundedTargetW）
    const near = placeEnemy(w, 3, 12, 'basic', 'up') // 离基地更近、非残血（不朝下，避免走南下直射优先）
    near.hp = 1000
    const hurt = placeEnemy(w, 1, 1, 'basic', 'down')
    hurt.hp = 1
    const goals = inferGoals(w, {
      ringDanger: -1,
      woundedTargetW: 10,
      stick: 4,
      prev: [{ type: GOAL_HUNT, targetKind: 2, slot: 0, trackId: near.id }],
    })
    expect(goals.find((g) => g.type === GOAL_HUNT)!.trackId).toBe(hurt.id)
  })

  it('mergeBaseThreat：没有基地威胁 ⇒ 外部顺序原样返回', () => {
    const w = makeWorld()
    const a = placeEnemy(w, 1, 1, 'basic', 'down')
    const b = placeEnemy(w, 3, 2, 'basic', 'down')
    const ext = [
      { type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: a.id },
      { type: GOAL_HUNT, targetKind: 2, slot: 2, trackId: b.id },
    ]
    expect(mergeBaseThreat(w, ext)).toEqual(ext)
  })

  it('mergeBaseThreat：把裸奔弹道上的车提到队首（只重排，不新增）', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 1, 1, 'basic', 'down')
    const lane = placeEnemy(w, BASE_POS.col, 12, 'basic', 'down')
    const ext = [far, lane].map((t, i) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      trackId: t.id,
    }))
    const merged = mergeBaseThreat(w, ext)
    expect(merged.length).toBe(2)
    expect(merged[0]!.trackId).toBe(lane.id)
    expect(merged[1]!.trackId).toBe(far.id)
  })

  it('mergeBaseThreat：能直射基地的车不分远近（没有半径门）', () => {
    const w = makeWorld()
    const near = placeEnemy(w, 2, 2, 'basic', 'down')
    const farLane = placeEnemy(w, BASE_POS.col, 1, 'basic', 'down')
    const ext = [near, farLane].map((t, i) => ({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      trackId: t.id,
    }))
    expect(mergeBaseThreat(w, ext)[0]!.trackId).toBe(farLane.id)
  })

  it('mergeBaseThreat：外部集合没覆盖威胁车 ⇒ 插一个 HUNT 队首', () => {
    const w = makeWorld()
    const far = placeEnemy(w, 1, 1, 'basic', 'down')
    const lane = placeEnemy(w, BASE_POS.col, 12, 'basic', 'down')
    const merged = mergeBaseThreat(w, [
      { type: GOAL_HUNT, targetKind: 2, slot: 1, trackId: far.id },
    ])
    expect(merged.length).toBe(2)
    expect(merged[0]!.trackId).toBe(lane.id)
    expect(merged[0]!.type).toBe(GOAL_HUNT)
    expect(merged[1]!.trackId).toBe(far.id)
  })

  it('纯函数：不改世界（地形 / 坦克位置 / 玩家位置）', () => {
    const w = makeWorld()
    placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'fast', 'down')
    const before = {
      grid: w.tileMap.grid.map((r) => r.join('')).join('\n'),
      tanks: w.allTanks.map((t) => `${t.id}:${t.x},${t.y}`).join('|'),
    }
    inferGoals(w, { shoot: true })
    const after = {
      grid: w.tileMap.grid.map((r) => r.join('')).join('\n'),
      tanks: w.allTanks.map((t) => `${t.id}:${t.x},${t.y}`).join('|'),
    }
    expect(after).toEqual(before)
  })

  it('缺省 nearBaseDist=16：不为了眼前这辆放弃正在压向基地的车', () => {
    const w = makeWorld()
    w.player!.x = 10 * CELL
    w.player!.y = 8 * CELL // 中心 (11,9)
    const nearPlayer = placeEnemy(w, 10, 4, 'basic', 'right') // 中心 (11,5) dBase 20，距玩家 4
    const nearBase = placeEnemy(w, 8, 12, 'basic', 'right') // 中心 (9,13) dBase 14，距玩家 6
    const huntOf = (opts: Parameters<typeof inferGoals>[1]) =>
      inferGoals(w, { ringDanger: -1, defendDist: -1, ...opts }).find((g) => g.type === GOAL_HUNT)!
    // 缺省：14 在「基地附近」门内 ⇒ 主目标 = 离基地最近那辆。
    expect(huntOf(undefined).trackId).toBe(nearBase.id)
    // 旧口径（12）：两辆都在门外 ⇒ 先打眼前这辆。
    expect(huntOf({ nearBaseDist: 12 }).trackId).toBe(nearPlayer.id)
  })

  it('新口径：环墙空了但车离得远 ⇒ 不切 DEFEND（不再有环墙急救门）', () => {
    const w = makeWorld()
    placeEnemy(w, 1, 2, 'basic', 'right') // 中心 (2,3) dBase 31，不在四条判据内
    expect(inferGoals(w).map((g) => g.type)).toEqual([GOAL_HUNT])
  })

  it('defendStanceCell：守位在基地带里，且不比威胁更远离基地', () => {
    const w = makeWorld()
    // 玩家在 (9,20)：守位要在 8 步步行范围内（太远 = 到了基地已被拆，g154 的教训）。
    w.player!.x = 9 * CELL
    w.player!.y = 20 * CELL
    const e = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'basic', 'down') // dBase 6
    const post = defendStanceCell(w, w.player!, e)
    expect(post).not.toBeNull()
    if (!post) return
    const dPost = Math.abs(post.col - BASE_POS.col) + Math.abs(post.row - BASE_POS.row)
    const ec = { col: Math.floor(e.x / CELL), row: Math.floor(e.y / CELL) }
    const dEnemy = Math.abs(ec.col - BASE_POS.col) + Math.abs(ec.row - BASE_POS.row)
    expect(dPost).toBeLessThanOrEqual(dEnemy)
    expect(dPost).toBeLessThanOrEqual(8) // 基地带内
  })

  it('开局哨位（opening）：无活敌 ⇒ NAVIGATE 到基地带（朝北有通路），缺省关', () => {
    const w = makeWorld()
    const spawning = placeEnemy(w, 20, 1, 'basic', 'right')
    spawning.spawnTimer = 500 // 首车还在出生保护 ⇒ 没有「活敌」
    w.frame = 100
    expect(inferGoals(w)).toEqual([]) // 缺省关：保持 HOLD
    const goals = inferGoals(w, { opening: true })
    expect(goals.map((g) => g.type)).toEqual([GOAL_NAVIGATE])
    const cell = goals[0]!.cell!
    const col = cell % 25
    const row = Math.floor(cell / 25)
    const dBase = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
    expect(dBase >= 9 && dBase <= 17).toBe(true)
    expect(row).toBeLessThanOrEqual(18) // 玩家中心 row 21，至少上移 3 行
    // 朝北一条通路（敌人从北边下来）：空场地恒真，这里断言没有砖挡住。
    for (let r = row - 1; r >= 0; r--) {
      expect(w.tileMap.grid[r]![col] === 'brick').toBe(false)
    }
  })

  it('DEFEND 目标集：所有威胁都排 HUNT（带 defend），非威胁不排', () => {
    const w = makeWorld()
    const a = placeEnemy(w, BASE_POS.col, BASE_POS.row - 6, 'basic', 'down') // dBase 6
    const b = placeEnemy(w, BASE_POS.col - 1, BASE_POS.row - 3, 'basic', 'right') // dBase 4
    const c = placeEnemy(w, BASE_POS.col + 2, BASE_POS.row - 3, 'basic', 'left') // dBase 4
    const far = placeEnemy(w, 20, 2, 'basic', 'right') // dBase 30，不在四条判据内
    const goals = inferGoals(w)
    const def = goals.find((g) => g.type === GOAL_DEFEND)!
    expect(def.targetKind).toBe(0) // 无格标记：不是可驾驶的空间目标
    expect(def.cell).toBe(-1)
    const hunts = goals.filter((g) => g.type === GOAL_HUNT)
    expect(hunts.length).toBe(3)
    expect(hunts.every((g) => g.defend === true)).toBe(true)
    expect(hunts.map((g) => g.slot)).toEqual([1, 2, 3])
    expect(hunts.map((g) => g.trackId).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual(
      [a.id, b.id, c.id].sort((x, y) => (x ?? 0) - (y ?? 0)),
    )
    expect(hunts.some((g) => g.trackId === far.id)).toBe(false)
  })

  it('shootEntryMinHp / shootEntryMaxRow：低血或玩家行超限时不新开 SHOOT（picker 入口）', () => {
    const pickerOpts = {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootEntryPick: true,
      shootEntryWalk: 1,
      shootReentry: false,
      shootPickGateW: 0,
      shootPickBaseW: 0,
      shootPickNearW: 0,
      shootPickStepW: 2.5,
      shootPickNowW: 2.0,
      shootPickLaneW: 0.8,
      shootPickForwardW: 0,
      shootPickNorthW: 1.0,
      shootPickMinScore: 0.2,
      shootExpectMin: 0.5,
    }
    const pickerFired = (goals: ReturnType<typeof inferGoals>): boolean =>
      goals.some((g) => g.type === GOAL_SHOOT || g.type === GOAL_NAVIGATE)
    // 满血、row 20 ⇒ picker 正常给出 SHOOT/NAVIGATE（非 HUNT 兜底）
    const ok = makeWorld()
    placeEnemy(ok, 3, 10, 'basic', 'up')
    ok.player!.hp = 263
    expect(pickerFired(inferGoals(ok, { ...pickerOpts, shootEntryMinHp: 200 }))).toBe(true)
    // 残血（hp 63 < 200）⇒ 不开新段，退回 HUNT
    const lowHp = makeWorld()
    placeEnemy(lowHp, 3, 10, 'basic', 'up')
    lowHp.player!.hp = 63
    const lowHpGoals = inferGoals(lowHp, { ...pickerOpts, shootEntryMinHp: 200 })
    expect(lowHpGoals.map((g) => g.type)).toEqual([GOAL_HUNT])
    // 玩家在 row 24 > shootEntryMaxRow 23 ⇒ 不开新段
    const lowRow = makeWorld()
    lowRow.player!.y = 24 * CELL
    placeEnemy(lowRow, 3, 10, 'basic', 'up')
    lowRow.player!.hp = 263
    expect(inferGoals(lowRow, { ...pickerOpts, shootEntryMaxRow: 23 }).map((g) => g.type)).toEqual([
      GOAL_HUNT,
    ])
    expect(pickerFired(inferGoals(lowRow, { ...pickerOpts, shootEntryMaxRow: 24 }))).toBe(true)
  })

  it('shootPostDefMinHp：DEFEND 结束窗口内低血不新开 SHOOT，血量够才开', () => {
    const baseOpts = {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootReentry: false,
      shootPostDefMinHp: 50,
      lastDefendFrame: 0,
    }
    const w = makeWorld()
    w.frame = 10
    placeEnemy(w, 3, 10, 'basic', 'up') // 同列可直射；dBase 23 > shootQuietBase
    w.player!.hp = 263
    expect(inferGoals(w, { ...baseOpts, lastDefendFrame: 0 }).map((g) => g.type)).toEqual([
      GOAL_SHOOT,
    ])
    const low = makeWorld()
    low.frame = 10
    placeEnemy(low, 3, 10, 'basic', 'up')
    low.player!.hp = 7
    const lowGoals = inferGoals(low, { ...baseOpts, lastDefendFrame: 0 })
    expect(lowGoals.map((g) => g.type)).toEqual([GOAL_HUNT])
  })

  it('shootEntryMaxRemaining / shootEntryMinKills：按剩余敌 / 已击杀限制新开 SHOOT', () => {
    const opts = {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootReentry: true,
    }
    const mk = () => {
      const w = makeWorld()
      w.frame = 100
      w.enemiesTotal = 20
      w.enemiesRemaining = 8 // 已击杀 12
      placeEnemy(w, 3, 10, 'basic', 'up')
      w.player!.hp = 263
      return w
    }
    const types = (o: Record<string, number>) =>
      inferGoals(mk(), { ...opts, ...o }).map((g) => g.type)
    expect(types({ shootEntryMaxRemaining: 10 })).toEqual([GOAL_SHOOT])
    expect(types({ shootEntryMaxRemaining: 6 })).toEqual([GOAL_HUNT])
    expect(types({ shootEntryMinKills: 12 })).toEqual([GOAL_SHOOT])
    expect(types({ shootEntryMinKills: 13 })).toEqual([GOAL_HUNT])
  })

  it('shootPickNeedLine：picker 入口要求当前有火线（否则不空开 SHOOT 段）', () => {
    const pickerOpts = {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootEntryPick: true,
      shootEntryWalk: 5,
      shootReentry: false,
      shootPickGateW: 0,
      shootPickBaseW: 0,
      shootPickNearW: 0,
      shootPickStepW: 2.5,
    }
    const fired = (goals: ReturnType<typeof inferGoals>): boolean =>
      goals.some((g) => g.type === GOAL_SHOOT || g.type === GOAL_NAVIGATE)
    // 敌车在左上角、玩家在左下角且不同列 ⇒ 当前无火线；picker 仍可能给 NAVIGATE
    const w = makeWorld()
    w.player!.hp = 263
    placeEnemy(w, 18, 4, 'basic', 'right')
    expect(fired(inferGoals(w, { ...pickerOpts, shootPickNeedLine: false }))).toBe(true)
    expect(fired(inferGoals(w, { ...pickerOpts, shootPickNeedLine: true }))).toBe(false)
  })

  it('shootPickMinExpect：选位格未来预期不足时不开段', () => {
    const pickerOpts = {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootEntryPick: true,
      shootEntryWalk: 1,
      shootReentry: false,
      shootPickGateW: 0,
      shootPickBaseW: 0,
      shootPickNearW: 0,
      shootPickStepW: 2.5,
    }
    const fired = (goals: ReturnType<typeof inferGoals>): boolean =>
      goals.some((g) => g.type === GOAL_SHOOT || g.type === GOAL_NAVIGATE)
    const w = makeWorld()
    w.player!.hp = 263
    placeEnemy(w, 3, 10, 'basic', 'up')
    expect(fired(inferGoals(w, { ...pickerOpts, shootPickMinExpect: 0 }))).toBe(true)
    expect(fired(inferGoals(w, { ...pickerOpts, shootPickMinExpect: 99 }))).toBe(false)
  })

  it('shootAlignTakeoverOnly：非接管上下文（从开局自跑）回落默认门，接管上下文保留对齐参数', () => {
    const alignOpts = {
      ringDanger: -1,
      defendDist: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
      shootEntryPick: true,
      shootEntryWalk: 1,
      shootReentry: false,
      shootPickGateW: 0,
      shootPickBaseW: 0,
      shootPickNearW: 0,
      shootPickStepW: 2.5,
      shootPressureMax: 0,
      shootAfterTick: 0,
      shootStandMaxBase: 40,
      shootAlignTakeoverOnly: true,
    }
    const mk = () => {
      const w = makeWorld()
      w.frame = 100 // < 默认 shootAfterTick 600
      w.player!.hp = 263
      placeEnemy(w, 3, 10, 'basic', 'up')
      return w
    }
    const fired = (goals: ReturnType<typeof inferGoals>): boolean =>
      goals.some((g) => g.type === GOAL_SHOOT || g.type === GOAL_NAVIGATE)
    // 接管上下文（takeover=true）⇒ 对齐参数生效（frame 100 也允许开段）
    expect(fired(inferGoals(mk(), { ...alignOpts, takeover: true }))).toBe(true)
    // 非接管上下文 ⇒ 回落 shootAfterTick=600 / picker 关 ⇒ 本拍不开 SHOOT
    expect(fired(inferGoals(mk(), { ...alignOpts, takeover: false }))).toBe(false)
  })

  it('closeBaseSlack：眼前这辆不能比主威胁远离基地太多', () => {
    const w = makeWorld()
    w.player!.x = 10 * CELL
    w.player!.y = 8 * CELL
    const nearPlayer = placeEnemy(w, 10, 4, 'basic', 'right') // dBase 20，距玩家 4
    placeEnemy(w, 8, 12, 'basic', 'right') // dBase 14，距玩家 6
    const huntOf = (slack: number) =>
      inferGoals(w, {
        ringDanger: -1,
        defendDist: -1,
        nearBaseDist: 12,
        closeBaseSlack: slack,
      }).find((g) => g.type === GOAL_HUNT)!
    // 20 − 14 = 6：余量 6 时抢，余量 4 时不抢。
    expect(huntOf(6).trackId).toBe(nearPlayer.id)
    expect(huntOf(4).trackId).not.toBe(nearPlayer.id)
  })

  it('基地带 leash：基地受损 + 玩家在带内 + 远前驱 ⇒ NAVIGATE 守位（不追出去）', () => {
    const w = makeWorld()
    w.baseMaxHp = 120
    w.baseHp = 70
    // 玩家须在守位格之外（旧取 (10,20)，但 bottomRowInterceptCell 对此场景返回 (11,20)，
    // 已被 (10,20) 的 2×2 覆盖 ⇒ 钉成了「注入当拍即弹空 NAVIGATE」而非「赶去守位」）。
    w.player!.x = 7 * CELL
    w.player!.y = 20 * CELL
    // 基地列南下前驱：远处（dBase 22）但底行可横向打基地。
    placeEnemy(w, BASE_POS.col, 2, 'basic', 'down')
    const goals = inferGoals(w, { ringDanger: -1 })
    expect(goals.some((g) => g.type === GOAL_NAVIGATE)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_HUNT)).toBe(false)
    const nav = goals.find((g) => g.type === GOAL_NAVIGATE)!
    const col = nav.cell! % 25
    const row = (nav.cell! / 25) | 0
    expect(col).toBeGreaterThanOrEqual(5)
    expect(col).toBeLessThanOrEqual(17)
    expect(row).toBeGreaterThanOrEqual(17)
    expect(row).toBeLessThanOrEqual(24)
  })

  it('基地带 leash 剂量门：基地满血或玩家不在带内 ⇒ 仍 HUNT 追出去', () => {
    const full = makeWorld()
    full.baseMaxHp = 120
    full.baseHp = 120
    full.player!.x = 10 * CELL
    full.player!.y = 20 * CELL
    const e1 = placeEnemy(full, BASE_POS.col, 2, 'basic', 'down')
    const g1 = inferGoals(full, { ringDanger: -1 })
    expect(g1.some((g) => g.type === GOAL_HUNT)).toBe(true)
    expect(g1.some((g) => g.type === GOAL_NAVIGATE)).toBe(false)
    expect(g1.find((g) => g.type === GOAL_HUNT)!.trackId).toBe(e1.id)

    const far = makeWorld()
    far.baseMaxHp = 120
    far.baseHp = 70
    far.player!.x = 2 * CELL
    far.player!.y = 8 * CELL
    placeEnemy(far, BASE_POS.col, 2, 'basic', 'down')
    const g2 = inferGoals(far, { ringDanger: -1 })
    expect(g2.some((g) => g.type === GOAL_HUNT)).toBe(true)
    expect(g2.some((g) => g.type === GOAL_NAVIGATE)).toBe(false)
  })

  it('bottomRowInterceptCell：底行横车在威胁与环墙之间、真实弹丸行 row24 选拦截格', () => {
    const w = makeWorld()
    w.player!.x = 10 * CELL
    w.player!.y = 20 * CELL
    const threat = placeEnemy(w, 2, 24, 'basic', 'right')
    const cell = bottomRowInterceptCell(w, w.player!, threat)!
    expect(cell).not.toBeNull()
    expect(cell.row).toBe(24)
    expect(cell.col).toBeGreaterThanOrEqual(4)
    expect(cell.col).toBeLessThanOrEqual(9)
  })

  it('终局期（剩余敌 ≤3）：所有存活敌车（含闪烁期）都挂 HUNT，不设 SHOOT/NAVIGATE', () => {
    const w = makeWorld()
    w.enemiesRemaining = 3
    const e1 = placeEnemy(w, 20, 3, 'basic', 'left')
    e1.spawnTimer = 500
    const e2 = placeEnemy(w, 8, 8, 'basic', 'down')
    const e3 = placeEnemy(w, 15, 15, 'basic', 'up')
    const goals = inferGoals(w, { shoot: true, shootStand: true, ringDanger: -1 })
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_NAVIGATE)).toBe(false)
    const ids = goals
      .filter((g) => g.type === GOAL_HUNT)
      .map((g) => g.trackId)
      .sort((a, b) => (a ?? 0) - (b ?? 0))
    expect(ids).toEqual([e1.id, e2.id, e3.id].sort((a, b) => a - b))
  })

  it('终局期：boat/decoy/mine/repair/shield 只在严格顺路时拾取，其它道具照常', () => {
    const mk = (type: PowerUp['type'], col: number, row: number): World => {
      const w = makeWorld()
      w.enemiesRemaining = 3
      // s36：满血不捡 repair；此处测顺路门时让玩家处于残血。
      if (type === 'repair') w.player!.hp = Math.max(1, w.player!.maxHp - 10)
      placeEnemy(w, 18, 20, 'basic', 'right') // 主目标中心 (19,21)；玩家中心 (4,21) ⇒ 直线 15 格（远离基地，非 DEFEND）
      placeItem(w, col, row, 9001, type)
      return w
    }
    for (const type of ['boat', 'decoy', 'mine', 'repair', 'shield'] as const) {
      // 绕路（不在玩家→主目标的直线上）⇒ 不捡
      expect(
        inferGoals(mk(type, 7, 18))
          .map((g) => g.type)
          .includes(GOAL_PICKUP),
      ).toBe(false)
      // 严格顺路（同一行上，玩家→道具→目标 距离 = 直达距离）⇒ 捡
      expect(
        inferGoals(mk(type, 7, 21))
          .map((g) => g.type)
          .includes(GOAL_PICKUP),
      ).toBe(true)
    }
    // 清单外的道具绕路仍照常捡
    expect(
      inferGoals(mk('star', 7, 18))
        .map((g) => g.type)
        .includes(GOAL_PICKUP),
    ).toBe(true)
    // s36：满血时不绕路捡 repair（off-path 不捡；最短路径顺路经过另论）。
    const full = makeWorld()
    full.enemiesRemaining = 3
    placeEnemy(full, 18, 20, 'basic', 'right')
    placeItem(full, 7, 18, 9001, 'repair')
    expect(
      inferGoals(full)
        .map((g) => g.type)
        .includes(GOAL_PICKUP),
    ).toBe(false)
  })

  it('冰冻期：所有存活敌车都挂 HUNT（含闪烁期），不设 SHOOT/NAVIGATE，保留 PICKUP', () => {
    const w = makeWorld()
    w.freezeTimer = 5000
    const e1 = placeEnemy(w, 20, 3, 'basic', 'left')
    e1.spawnTimer = 500 // 出生闪烁期也纳入全 HUNT 目标
    const e2 = placeEnemy(w, 8, 8, 'basic', 'down')
    const e3 = placeEnemy(w, 15, 15, 'basic', 'up')
    placeItem(w, 3, 20, 9001, 'emp')
    const goals = inferGoals(w, {
      shoot: true,
      shootStand: true,
      pickupRadius: 8,
    })
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_NAVIGATE)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(true)
    const ids = goals
      .filter((g) => g.type === GOAL_HUNT)
      .map((g) => g.trackId)
      .sort((a, b) => (a ?? 0) - (b ?? 0))
    expect(ids).toEqual([e1.id, e2.id, e3.id].sort((a, b) => a - b))
  })
})

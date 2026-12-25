/**
 * Rule AI 2026-12-22 新增规则确定性回归（s36）：
 *   ① 可拆钢（bulletPower≥2）与砖同等开路；三车道最南钢、中路无钢图下半区砖不可拆；
 *   ② 满血不捡 repair；
 *   ③ 寻路时己方守卫（guard 召唤，非诱饵）当硬障碍；
 *   ④ 冰期必捡：任意 freeze / 最后 3 秒列表道具（含 tank+star 等中价值）；去捡时可顺路开火；
 *      （2026-12-25 hard-s08 口径修订：非冰末 hunt 优先于中低价值 pickup，撤销 10 格内 tank/star 立即必捡）
 *   ⑤ 清场 bonus time 拾取优先级 tank ≥ star > guard ≥ frenzy > rewind > sacrifice > others。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { PowerUp, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import {
  clearArena,
  makeEmptyStage,
  makePowerUp,
  placeEnemy,
  positionPlayer,
  seedWorld,
} from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { freezeAllHuntGoals, planFreezeGoals, vertexForCell } from '../../src/ai/rule/freeze'
import { nearestPickup } from '../../src/ai/rule/goals/goal-pickup'
import { Navigation, planPath } from '../../src/ai/rule/nav/navigation'
import { shootClassAt } from '../../src/ai/rule/predict/lead'
import { frontIsBrick, stepStatus } from '../../src/ai/rule/core/grid'
import { appendProtectedBreakCells, isProtectedSteelCell } from '../../src/ai/rule/core/breakable'
import { GoalController } from '../../src/ai/rule'
import { GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'
import { DIR_VECTORS } from '../../src/utils/direction'

function makeWorld(seed = 36): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(makeEmptyStage(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = 120
  w.freezeTimer = 0
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.alive = true
  p.level = 0
  p.hp = p.maxHp
  p.bulletPower = 1
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.speed = 1.1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 800
  return w
}

/** 把 32×32 道具中心放在格 (centerCol, centerRow) 上（makePowerUp 以左上角为参数）。 */
function addItemCenter(
  w: World,
  centerCol: number,
  centerRow: number,
  type: PowerUp['type'],
  id: number,
): PowerUp {
  const pu = makePowerUp(centerCol - 1, centerRow - 1, type, { id })
  w.addPowerUp(pu)
  return pu
}

function pathCells(
  from: { col: number; row: number },
  path: readonly string[],
): Array<{ col: number; row: number }> {
  const out = [{ col: from.col, row: from.row }]
  let col = from.col
  let row = from.row
  for (const d of path) {
    const v = DIR_VECTORS[d as keyof typeof DIR_VECTORS]!
    col += v.dx
    row += v.dy
    out.push({ col, row })
  }
  return out
}

/** 2×2 足迹（左上角 foot）是否与格 cell 重叠。 */
function overlapsCell(
  foot: { col: number; row: number },
  cell: { col: number; row: number },
): boolean {
  return (
    foot.col <= cell.col + 1 &&
    foot.col + 1 >= cell.col &&
    foot.row <= cell.row + 1 &&
    foot.row + 1 >= cell.row
  )
}

describe('s36 ① 可拆钢与保护壁', () => {
  it('bulletPower≥2：普通钢可作砖开路（stepStatus=brick / shootClassAt=carve / A* 穿钢）', () => {
    const w = makeWorld(3601)
    const p = w.player!
    p.bulletPower = 2
    // 横贯全图的钢墙（rows10-11）——在每条车道最南钢（rows24-25）以北且不连通 ⇒ 非保护。
    for (let c = 0; c < GRID; c++) {
      w.tileMap.grid[10]![c] = 'steel'
      w.tileMap.grid[11]![c] = 'steel'
    }
    // 三条纵向路（西 0..1 / 中 12..13 / 东 24..25）南端各放一块最南钢（保护）。
    for (const c of [0, 1, 12, 13, 24, 25]) {
      w.tileMap.grid[24]![c] = 'steel'
      w.tileMap.grid[25]![c] = 'steel'
    }
    w.tileMap.rebuildBaseCache()

    // 玩家在 (6,8) 向下迈一步：足迹 rows9-10 压到 row10 钢 ⇒ 可拆钢当砖。
    const probeAt = (): Tank => ({ ...p, x: 6 * CELL, y: 8 * CELL }) as Tank
    expect(stepStatus(w, probeAt(), 'down')).toBe('brick')
    expect(frontIsBrick(w, probeAt(), 'down')).toBe(true)
    expect(shootClassAt(w, 6 * CELL, 9 * CELL, 'down')).toBe('carve')

    // 无穿钢能力：同一面钢墙 = hard / blocked / A* 不可达。
    p.bulletPower = 1
    expect(stepStatus(w, probeAt(), 'down')).toBe('hard')
    expect(frontIsBrick(w, probeAt(), 'down')).toBe(false)
    expect(shootClassAt(w, 6 * CELL, 9 * CELL, 'down')).toBe('blocked')
    const noPierce = planPath(
      w,
      { from: { col: 6, row: 2 }, to: { col: 6, row: 20 }, mode: 'normal' },
      {},
      p,
    )
    expect(noPierce.cost).toBe(Infinity)

    // 可穿钢：A* 直接穿过横墙（全图宽墙，无绕路）。
    p.bulletPower = 2
    const from = { col: 6, row: 2 }
    const to = { col: 6, row: 20 }
    const pierce = planPath(w, { from, to, mode: 'normal' }, {}, p)
    expect(pierce.cost).not.toBe(Infinity)
    const cells = pathCells(from, pierce.path)
    expect(cells.some((c) => overlapsCell(c, { col: 6, row: 10 }))).toBe(true)

    const nav = new Navigation({ threatAvoid: false })
    const res = nav.replan(w, { from, to, cellGoal: true, goalType: GOAL_HUNT, shielded: false })
    expect(res.path).not.toBeNull()
  })

  it('三车道最南钢保护：只保护该路从南向北第一行 steel，不做连通性扩张', () => {
    const w = makeWorld(3602)
    const p = w.player!
    p.bulletPower = 3
    // 西边路 cols 0..1：上方孤立钢 (1,15) 非最南；南端块 cols0-1 rows24-25。
    w.tileMap.grid[15]![1] = 'steel'
    for (const r of [24, 25]) {
      w.tileMap.grid[r]![0] = 'steel'
      w.tileMap.grid[r]![1] = 'steel'
    }
    // 中路 cols 12..13：上方孤立钢 (12-13,10) 非最南；南端块 rows24-25。
    w.tileMap.grid[10]![12] = 'steel'
    w.tileMap.grid[10]![13] = 'steel'
    for (const r of [24, 25]) {
      w.tileMap.grid[r]![12] = 'steel'
      w.tileMap.grid[r]![13] = 'steel'
    }
    // 东边路 cols 24..25：上方孤立钢 (24,15) 非最南；南端块 rows24-25。
    w.tileMap.grid[15]![24] = 'steel'
    for (const r of [24, 25]) {
      w.tileMap.grid[r]![24] = 'steel'
      w.tileMap.grid[r]![25] = 'steel'
    }
    w.tileMap.rebuildBaseCache()

    // 最南一行 row25 protected。
    expect(isProtectedSteelCell(w, 0, 25)).toBe(true)
    expect(isProtectedSteelCell(w, 1, 25)).toBe(true)
    expect(isProtectedSteelCell(w, 12, 25)).toBe(true)
    expect(isProtectedSteelCell(w, 13, 25)).toBe(true)
    expect(isProtectedSteelCell(w, 24, 25)).toBe(true)
    expect(isProtectedSteelCell(w, 25, 25)).toBe(true)
    // 同一块上方 row24 不连通扩张，且上方孤立钢仍可拆。
    expect(isProtectedSteelCell(w, 0, 24)).toBe(false)
    expect(isProtectedSteelCell(w, 12, 24)).toBe(false)
    expect(isProtectedSteelCell(w, 24, 24)).toBe(false)
    expect(isProtectedSteelCell(w, 1, 15)).toBe(false)
    expect(isProtectedSteelCell(w, 12, 10)).toBe(false)
    expect(isProtectedSteelCell(w, 24, 15)).toBe(false)

    // 最南行 = blocked / hard；同一块上方 row24 仍可拆（brick/carve）。
    expect(shootClassAt(w, 0, 25 * CELL + 8, 'right', p)).toBe('blocked')
    expect(shootClassAt(w, 0, 24 * CELL + 8, 'right', p)).toBe('carve')
    expect(stepStatus(w, { ...p, x: 0, y: 23 * CELL } as Tank, 'down')).toBe('hard')
    expect(stepStatus(w, { ...p, x: 12 * CELL, y: 23 * CELL } as Tank, 'down')).toBe('hard')
    expect(stepStatus(w, { ...p, x: 24 * CELL, y: 23 * CELL } as Tank, 'down')).toBe('hard')
    expect(stepStatus(w, { ...p, x: 0, y: 22 * CELL } as Tank, 'down')).toBe('brick')
    // 上方孤立钢仍可拆。
    expect(stepStatus(w, { ...p, x: 24 * CELL, y: 13 * CELL } as Tank, 'down')).toBe('brick')

    // A* 硬障碍表只收最南一行，不含同块上方 row24。
    const hard: Array<{ col: number; row: number }> = []
    appendProtectedBreakCells(w, p, hard)
    for (const c of [0, 1, 12, 13, 24, 25]) {
      expect(hard.some((x) => x.col === c && x.row === 25)).toBe(true)
      expect(hard.some((x) => x.col === c && x.row === 24)).toBe(false)
    }
  })

  it('Checkers 左下阶梯：只保护西边路 cols0..1 最南一行 steel；不按对角连通扩张', () => {
    const w = makeWorld(3604)
    const p = w.player!
    p.bulletPower = 2
    // Checkers 快照：左下块 A (0..1,20..21)，对角块 B (2..3,22..23)，上方孤立钢 (6,10)。
    for (const r of [20, 21]) {
      w.tileMap.grid[r]![0] = 'steel'
      w.tileMap.grid[r]![1] = 'steel'
    }
    for (const r of [22, 23]) {
      w.tileMap.grid[r]![2] = 'steel'
      w.tileMap.grid[r]![3] = 'steel'
    }
    w.tileMap.grid[10]![6] = 'steel'
    w.tileMap.rebuildBaseCache()

    // 西边路 cols0..1 从南向北第一行 steel = row21（只此一行受保护）。
    expect(isProtectedSteelCell(w, 0, 21)).toBe(true)
    expect(isProtectedSteelCell(w, 1, 21)).toBe(true)
    // 同块上方 row20 不算最南端，不扩张。
    expect(isProtectedSteelCell(w, 0, 20)).toBe(false)
    expect(isProtectedSteelCell(w, 1, 20)).toBe(false)
    // 对角块 B 在 cols2..3，不属于西边路；上方孤立钢也不受保护。
    expect(isProtectedSteelCell(w, 2, 22)).toBe(false)
    expect(isProtectedSteelCell(w, 3, 23)).toBe(false)
    expect(isProtectedSteelCell(w, 6, 10)).toBe(false)

    // 从下方沿 col0 向上撞 row21 = 硬墙；向它开火 = blocked（不是 carve）。
    expect(stepStatus(w, { ...p, x: 0, y: 22 * CELL } as Tank, 'up')).toBe('hard')
    expect(shootClassAt(w, 13, 23 * CELL, 'up', p)).toBe('blocked')
    // row20 与上方孤立钢仍按砖处理（可拆）。
    expect(stepStatus(w, { ...p, x: 0, y: 18 * CELL } as Tank, 'down')).toBe('brick')
    expect(stepStatus(w, { ...p, x: 6 * CELL, y: 8 * CELL } as Tank, 'down')).toBe('brick')
  })

  it('中路无钢图：中路（基地两列）下半区砖不可拆；有钢图则可拆', () => {
    const w = makeWorld(3603)
    const p = w.player!
    p.bulletPower = 3
    // 中路（基地两列 12/13）下半区 rows13-20 砖墙。
    for (let r = 13; r <= 20; r++) {
      w.tileMap.grid[r]![12] = 'brick'
      w.tileMap.grid[r]![13] = 'brick'
    }
    w.tileMap.rebuildBaseCache()

    expect(stepStatus(w, { ...p, x: 11 * CELL, y: 12 * CELL } as Tank, 'down')).toBe('hard')
    expect(shootClassAt(w, 10 * CELL, 14 * CELL, 'right')).toBe('blocked')

    // A* 必须绕开受保护砖墙（不能穿 cols12-13 rows13-20）。
    const from = { col: 8, row: 14 }
    const to = { col: 16, row: 14 }
    const path = planPath(w, { from, to, mode: 'normal' }, {}, p)
    expect(path.cost).not.toBe(Infinity)
    for (const c of pathCells(from, path.path)) {
      expect(overlapsCell(c, { col: 12, row: 14 })).toBe(false)
      expect(overlapsCell(c, { col: 13, row: 20 })).toBe(false)
    }

    // 中路出现钢 ⇒ 不再满足「中路无钢图」，同一块砖恢复可拆。
    w.tileMap.grid[0]![12] = 'steel'
    w.tileMap.rebuildBaseCache()
    expect(stepStatus(w, { ...p, x: 11 * CELL, y: 12 * CELL } as Tank, 'down')).toBe('brick')
    expect(shootClassAt(w, 10 * CELL, 14 * CELL, 'right')).toBe('carve')
  })
})

describe('s36 ② 满血不捡 repair', () => {
  it('nearestPickup / 普通规划 / 清场 bonus / 冰期编排都跳过满血 repair；残血仍可捡', () => {
    const w = makeWorld(3610)
    const p = w.player!
    positionPlayer(w, 2, 10, 'up') // 中心 (3,11)
    addItemCenter(w, 4, 11, 'repair', 36101)
    expect(nearestPickup(w, p, 5)).toBeNull()

    // 普通规划（基地安全、远处有敌车）：满血不捡 repair。
    placeEnemy(w, 20, 2, 'basic', 'down')
    const opts = { pickupRadius: 8, pickupValueBonus: 4, shoot: false }
    expect(inferGoals(w, opts).some((g) => g.type === GOAL_PICKUP)).toBe(false)

    // 清场 bonus window：满血不捡。
    w.tanks = []
    w.enemiesRemaining = 0
    w.pickupWindowEntered = true
    expect(inferGoals(w).some((g) => g.type === GOAL_PICKUP)).toBe(false)

    // 冰期两条编排路径：满血不捡 repair。
    w.freezeTimer = 10_000
    expect(planFreezeGoals(w).goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    expect(freezeAllHuntGoals(w, {}, [], p).some((g) => g.type === GOAL_PICKUP)).toBe(false)

    // 残血：repair 仍正常可选。
    w.freezeTimer = 0
    p.hp = Math.max(1, p.maxHp - 10)
    expect(nearestPickup(w, p, 5)?.type).toBe('repair')
    const bonus = inferGoals(w).find((g) => g.type === GOAL_PICKUP)
    expect(bonus).toBeDefined()
    expect(bonus!.cell).toBe(vertexForCell(w, 4, 11))
  })
})

describe('s36 ③ 寻路把己方守卫当障碍', () => {
  it('普通/冰期 A* 都绕开 ally 守卫 2×2 足迹；诱饵不算障碍', () => {
    const w = makeWorld(3620)
    const p = w.player!
    positionPlayer(w, 2, 10)
    const guard = placeEnemy(w, 5, 10, 'basic', 'up')
    guard.allegiance = 'ally'
    guard.isDecoy = false

    const from = { col: 2, row: 10 }
    const to = { col: 10, row: 10 }
    const guardFoot = { col: 5, row: 10 }
    const normal = planPath(w, { from, to, mode: 'normal' }, {}, p)
    expect(normal.cost).not.toBe(Infinity)
    expect(normal.path.length).toBeGreaterThan(8)
    for (const c of pathCells(from, normal.path)) {
      expect(overlapsCell(c, guardFoot)).toBe(false)
    }

    const frozen = planPath(w, { from, to, mode: 'freeze' }, {}, p)
    expect(frozen.cost).not.toBe(Infinity)
    expect(frozen.path.length).toBeGreaterThan(8)
    for (const c of pathCells(from, frozen.path)) {
      expect(overlapsCell(c, guardFoot)).toBe(false)
    }

    const nav = new Navigation({ threatAvoid: false })
    const replanned = nav.replan(w, {
      from,
      to,
      cellGoal: true,
      goalType: GOAL_HUNT,
      shielded: false,
    })
    expect(replanned.path).not.toBeNull()
    expect(replanned.path!.length).toBeGreaterThan(8)

    // 诱饵不是障碍。
    guard.isDecoy = true
    const decoy = planPath(w, { from, to, mode: 'normal' }, {}, p)
    expect(decoy.path.length).toBe(8)
  })
})

describe('s36 ④ 冰期必捡与顺路开火', () => {
  it('任意位置 freeze 必捡（两条冰期编排路径）', () => {
    const w = makeWorld(3630)
    const p = w.player!
    positionPlayer(w, 2, 2, 'up') // 中心 (3,3)
    addItemCenter(w, 23, 3, 'freeze', 36301) // 距玩家中心 20 格
    w.freezeTimer = 12_000

    const expected = vertexForCell(w, 23, 3)
    const all = freezeAllHuntGoals(w, {}, [], p)
    const pk = all.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeDefined()
    expect(pk!.cell).toBe(expected)
    expect(pk!.priority).toBe(1)

    const single = planFreezeGoals(w)
    expect(single.goals[0]?.type).toBe(GOAL_PICKUP)
    expect(single.goals[0]?.cell).toBe(expected)
  })

  it('10 格内 tank / star（中价值）：2026-12-25 起冰期非末段让位 HUNT，最后 3 秒才必捡压过 HUNT', () => {
    for (const type of ['tank', 'star'] as const) {
      const w = makeWorld(3631)
      const p = w.player!
      positionPlayer(w, 2, 2, 'up') // 中心 (3,3)
      const e = placeEnemy(w, 4, 2, 'basic', 'down') // 中心 (5,3)
      addItemCenter(w, 11, 3, type, type === 'tank' ? 36311 : 36312) // 中心距 8 ≤ 10
      w.freezeTimer = 12_000
      // 用户口径 2026-12-25（hard-s08）：「freeze 期间 hunt 优先级高于中低价值 pickup」——
      // 非冰末 10 格内 tank/star 不再以 priority=1 压过 HUNT（修订 s36 规则 7 旧口径）。
      const all = freezeAllHuntGoals(w, {}, [], p)
      expect(all.some((g) => g.type === GOAL_PICKUP)).toBe(false)
      expect(all.some((g) => g.type === GOAL_HUNT && g.trackId === e.id)).toBe(true)

      // freeze 最后 3 秒（既有机制）：中价值恢复必捡，priority=1 压过 HUNT。
      w.freezeTimer = 2_800
      const expected = vertexForCell(w, 11, 3)
      const late = freezeAllHuntGoals(w, {}, [], p)
      const pickup = late.find((g) => g.type === GOAL_PICKUP)
      expect(pickup).toBeDefined()
      expect(pickup!.cell).toBe(expected)
      expect(pickup!.priority).toBe(1)

      const single = planFreezeGoals(w)
      expect(single.goals[0]?.type).toBe(GOAL_PICKUP)
      expect(single.goals[0]?.cell).toBe(expected)
    }

    // 10 格外（距离 11）的 tank 非冰末同样不强制。
    const w = makeWorld(3632)
    const p = w.player!
    positionPlayer(w, 2, 2, 'up') // 中心 (3,3)
    addItemCenter(w, 14, 3, 'tank', 36313) // 中心距 11
    w.freezeTimer = 12_000
    expect(freezeAllHuntGoals(w, {}, [], p).some((g) => g.type === GOAL_PICKUP)).toBe(false)
  })

  it('冰期最后 3 秒：列表内任意道具都必捡（远距离也捡）；>3 秒或列表外不强制', () => {
    const types: PowerUp['type'][] = [
      'bomb',
      'fence',
      'emp',
      'shield',
      'tank',
      'star',
      'guard',
      'frenzy',
      'rewind',
      'sacrifice',
    ]
    for (const type of types) {
      const w = makeWorld(3633)
      const p = w.player!
      positionPlayer(w, 2, 2, 'up') // 中心 (3,3)
      const e = placeEnemy(w, 4, 2, 'basic', 'down') // 近处敌车（非必捡时会被 HUNT）
      // 基地安全（血量厚）⇒ 必捡不受「基地竞速安全门」影响。
      w.baseMaxHp = 12_000
      w.baseHp = 12_000
      addItemCenter(w, 22, 3, type, 36320) // 中心距 19
      w.freezeTimer = 2800 // ≤ 3000ms
      const all = freezeAllHuntGoals(w, {}, [], p)
      const pickup = all.find((g) => g.type === GOAL_PICKUP)
      expect(pickup).toBeDefined()
      expect(pickup!.cell).toBe(vertexForCell(w, 22, 3))
      expect(pickup!.priority).toBe(1)
      expect(all.some((g) => g.type === GOAL_HUNT && g.trackId === e.id)).toBe(true)

      const single = planFreezeGoals(w)
      expect(single.goals[0]?.type).toBe(GOAL_PICKUP)
      expect(single.goals[0]?.cell).toBe(vertexForCell(w, 22, 3))
    }

    // >3 秒：远距离 bomb 不强制（只剩近敌 HUNT）。
    {
      const w = makeWorld(3634)
      const p = w.player!
      positionPlayer(w, 2, 2, 'up')
      placeEnemy(w, 4, 2, 'basic', 'down')
      w.baseMaxHp = 12_000
      w.baseHp = 12_000
      addItemCenter(w, 22, 3, 'bomb', 36321)
      w.freezeTimer = 3100
      expect(freezeAllHuntGoals(w, {}, [], p).some((g) => g.type === GOAL_PICKUP)).toBe(false)
      expect(planFreezeGoals(w).goals[0]?.type).toBe(GOAL_HUNT)
    }
    // 最后 3 秒：列表外（boat / mine）不强制。
    for (const type of ['boat', 'mine'] as const) {
      const w = makeWorld(3635)
      const p = w.player!
      positionPlayer(w, 2, 2, 'up')
      placeEnemy(w, 4, 2, 'basic', 'down')
      w.baseMaxHp = 12_000
      w.baseHp = 12_000
      addItemCenter(w, 22, 3, type, 36322)
      w.freezeTimer = 2800
      expect(freezeAllHuntGoals(w, {}, [], p).some((g) => g.type === GOAL_PICKUP)).toBe(false)
      expect(planFreezeGoals(w).goals[0]?.type).toBe(GOAL_HUNT)
    }
  })

  it('冰期去捡必捡道具时仍可顺路开火（PICKUP 不哑火）', () => {
    const w = makeWorld(3636)
    positionPlayer(w, 2, 10, 'down') // 中心 (3,11)
    const e = placeEnemy(w, 2, 13, 'basic', 'up') // 正下方 3 格
    e.speed = 0
    e.vx = 0
    e.vy = 0
    addItemCenter(w, 3, 17, 'tank', 36341) // 中心距 6（≤10）
    // 2026-12-25 口径：中价值 tank 在 freeze 最后 3 秒才必捡（非冰末让位 HUNT）。
    w.freezeTimer = 2_800
    const goals = inferGoals(w, { shoot: false })
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority).toBe(1)
    expect(pickup!.cell).toBe(vertexForCell(w, 3, 17))

    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const sim = new Simulation(w, ctl)
    let fired = 0
    let damaged = false
    for (let i = 0; i < 40; i++) {
      sim.tick()
      ctl.endFrame()
      for (const ev of w.consumeEvents()) {
        if (ev.type === 'bullet_fired') fired += 1
      }
      if (!e.alive || e.hp < e.maxHp) {
        damaged = true
        break
      }
    }
    expect(fired).toBeGreaterThan(0)
    expect(damaged).toBe(true)
  })
})

describe('s36 ⑤ 清场 bonus time 拾取优先级', () => {
  const pairs: Array<[PowerUp['type'], PowerUp['type']]> = [
    ['tank', 'star'],
    ['star', 'guard'],
    ['guard', 'frenzy'],
    ['frenzy', 'rewind'],
    ['rewind', 'sacrifice'],
    ['sacrifice', 'boat'],
  ]

  it('tank ≥ star > guard ≥ frenzy ≥ rewind ≥ sacrifice > others；同级取近', () => {
    for (const [high, low] of pairs) {
      const w = makeWorld(3640)
      positionPlayer(w, 2, 10, 'up') // 中心 (3,11)
      w.enemiesRemaining = 0
      w.pickupWindowEntered = true
      addItemCenter(w, 5, 11, low, 36401) // 近（2 格）
      addItemCenter(w, 13, 11, high, 36402) // 远（10 格）
      const goals = inferGoals(w)
      const pickup = goals.find((g) => g.type === GOAL_PICKUP)
      expect(pickup).toBeDefined()
      expect(pickup!.cell).toBe(vertexForCell(w, 13, 11))
    }

    // 同级取近：两个 guard，取更近者。
    {
      const w = makeWorld(3641)
      positionPlayer(w, 2, 10, 'up') // 中心 (3,11)
      w.enemiesRemaining = 0
      w.pickupWindowEntered = true
      addItemCenter(w, 9, 11, 'guard', 36411) // 6 格
      addItemCenter(w, 5, 11, 'guard', 36412) // 2 格
      const pickup = inferGoals(w).find((g) => g.type === GOAL_PICKUP)
      expect(pickup?.cell).toBe(vertexForCell(w, 5, 11))
    }

    // 满血 repair 即使最近也不抢走；只有满血 repair 时不捡。
    {
      const w = makeWorld(3642)
      positionPlayer(w, 2, 10, 'up')
      w.enemiesRemaining = 0
      w.pickupWindowEntered = true
      addItemCenter(w, 4, 11, 'repair', 36421)
      addItemCenter(w, 13, 11, 'tank', 36422)
      const pickup = inferGoals(w).find((g) => g.type === GOAL_PICKUP)
      expect(pickup?.cell).toBe(vertexForCell(w, 13, 11))

      const w2 = makeWorld(3643)
      positionPlayer(w2, 2, 10, 'up')
      w2.enemiesRemaining = 0
      w2.pickupWindowEntered = true
      addItemCenter(w2, 4, 11, 'repair', 36423)
      expect(inferGoals(w2).some((g) => g.type === GOAL_PICKUP)).toBe(false)

      // 残血时 repair 仍可捡。
      w2.player!.hp = Math.max(1, w2.player!.maxHp - 10)
      expect(inferGoals(w2).some((g) => g.type === GOAL_PICKUP)).toBe(true)

      // bonus time 中 freeze 属于 others：即使更近，也让位给 tank。
      const w3 = makeWorld(3644)
      positionPlayer(w3, 2, 10, 'up')
      w3.enemiesRemaining = 0
      w3.pickupWindowEntered = true
      addItemCenter(w3, 4, 11, 'freeze', 36431)
      addItemCenter(w3, 13, 11, 'tank', 36432)
      expect(inferGoals(w3).find((g) => g.type === GOAL_PICKUP)?.cell).toBe(
        vertexForCell(w3, 13, 11),
      )
    }
  })
})

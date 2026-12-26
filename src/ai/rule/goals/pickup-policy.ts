/**
 * pickup-policy.ts — 拾取过滤、清场 bonus 优先级与拆家耗时估算的纯策略（s36 规则 2026-12-22）。
 *
 *   · 满血不捡 `repair`（`player.hp >= player.maxHp`）；
 *   · 清场 bonus time 拾取优先级：tank ≥ star > guard ≥ frenzy > rewind > sacrifice > others；
 *   · `enemyBaseKillTicks`：敌方最早可能击毁基地的拍数估算（供高价值拾取竞速 / 冰期必捡
 *     的「基地将先被毁则让位守家」安全门复用）。
 */
import { BASE_POS, CELL, TICK_MS, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { resolveProfile } from '../../../config/combat'
import { centerCell } from '../core/grid'
import { laneAhead } from '../core/seal'

const KILL_DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']

/**
 * 低价值道具集合（与 `goal-pickup.ts` 原定义同源集中在此，避免 `freeze-goals` 反向 import
 * 已 import `freeze-goals` 的 `goal-pickup` 造成循环依赖）。
 */
export const LOW_VALUE_PICKUPS: ReadonlySet<string> = new Set(['boat', 'repair', 'mine', 'decoy'])

/** 中价值道具集合（用户口径 2026-12-14；2026-12-25 冰期口径引用同一来源）。 */
export const MEDIUM_VALUE_PICKUPS: ReadonlySet<string> = new Set([
  'frenzy',
  'guard',
  'rewind',
  'sacrifice',
  'shield',
  'star',
  'tank',
])

/** 是否为「中/低价值」拾取（freeze/bomb/fence/emp 等战略/高价值道具返回 false）。 */
export function isMediumOrLowValuePickup(type: string): boolean {
  return LOW_VALUE_PICKUPS.has(type) || MEDIUM_VALUE_PICKUPS.has(type)
}

/** 该道具对该玩家是否有拾取意义（当前仅过滤满血 repair）。 */
export function pickupAllowedForTank(player: Tank, type: string): boolean {
  if (type === 'repair' && player.hp >= player.maxHp) return false
  return true
}

/** 清场 bonus time 拾取档位（越小越优先；others = 6）。 */
export const BONUS_PICKUP_RANK: Readonly<Record<string, number>> = {
  tank: 0,
  star: 1,
  guard: 2,
  frenzy: 3,
  rewind: 4,
  sacrifice: 5,
}

export function bonusPickupRank(type: string): number {
  return BONUS_PICKUP_RANK[type] ?? 6
}

/**
 * 敌方最早可能击毁基地的拍数估算（g101 0:02 用户口径 2026-12-20）：
 *   · 炮口已直击基地（`laneAhead === 'base'`）：首发子弹飞行 + 后续 `shots-1` 发装填；
 *   · 已直击环墙/普通墙：加一发破墙弹；
 *   · 其他：按中心格到基地的曼哈顿距离 / 敌车速度估走到位时间 + 首发飞行 + 装填。
 * 纯只读、零 RNG、不分配（除 `laneAhead` 内部）。
 */
export function enemyBaseKillTicks(
  world: World,
  only?: readonly Tank[] | null,
  accurate = false,
): number {
  if (world.baseHp <= 0) return 0
  const freezeTicks = accurate && world.freezeTimer > 0 ? Math.ceil(world.freezeTimer / TICK_MS) : 0
  const list = only ?? world.allTanks
  let soonest = Infinity
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!
    if (!e.alive || e.allegiance !== 'enemy') continue
    const damage = Math.max(1, e.damage || 1)
    let shots = Math.max(1, Math.ceil(world.baseHp / damage))
    const fireTicks = Math.max(1, Math.ceil((e.nextFireInterval || 0) / TICK_MS))
    const bulletSpeed = Math.max(0.5, e.bulletSpeed || 1)
    const spawnTicks = Math.ceil((e.spawnTimer || 0) / TICK_MS)
    const c = centerCell(e)
    const lane = laneAhead(world, e)
    const flightTicks = Math.max(
      1,
      Math.ceil(
        ((Math.abs(c.col - (BASE_POS.col + 0.5)) + Math.abs(c.row - (BASE_POS.row + 0.5))) * CELL) /
          bulletSpeed,
      ),
    )
    let approachTicks
    // 2026-12-22 修正（`accurate` 模式，仅 DEFEND 期 8 格高价值竞速使用）：`laneAhead` 对
    // 「朝向正前方任意砖/钢」都返回 wall，远在地图上半区、朝侧面打墙的车也会落进 wall
    // 分支并被当成「一发破墙就能打基地」（approach=0），使拆家耗时被严重低估（#2081：
    // row15 左行的装甲车估 174 拍，实际基地 900 拍后才掉血）。只有炮口轴线与基地对齐
    // （纵向车道在基地列、横向车道在基地行）时，挡路的墙才等价于「破一发就直击」；
    // #1696：row23 col1 朝下的车旧口径因 row>=BASE_POS.row-1 被误判对齐。环墙本身由
    // `lane==='ring'` 分支覆盖。默认模式保持既有 `highPriorityPickupBeforeBaseBreak`
    // 口径（改口径会让赛跑拾取过度触发，满池实测 −2）。
    const wallLeadsToBase = accurate
      ? e.dir === 'up' || e.dir === 'down'
        ? c.col >= BASE_POS.col - 1 && c.col <= BASE_POS.col + 1
        : c.row >= BASE_POS.row && c.row <= BASE_POS.row + 1
      : true
    if (lane === 'base') {
      approachTicks = 0
    } else if (lane === 'ring' || (lane === 'wall' && wallLeadsToBase)) {
      // 先打掉挡路的墙（环墙/砖）
      shots += 1
      approachTicks = 0
    } else {
      const speed = Math.max(0.3, e.speed || 1)
      approachTicks = Math.ceil(
        ((Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)) * CELL) / speed,
      )
    }
    const eta = spawnTicks + freezeTicks + approachTicks + flightTicks + (shots - 1) * fireTicks
    if (eta < soonest) soonest = eta
  }
  return soonest
}

/**
 * DEFEND 期高价值竞速专用拆家耗时估算（`selectDefendHighValueRace` 使用；独立函数不动旧
 * `enemyBaseKillTicks`，避免连带改变 `mandatoryFreezePickup` 的既有 A/B 行为）：
 *   ① `shots` 按子弹对基地真实火力 `resolveProfile(e.kind, 0).firepower`（与引擎 `bulletFirePower`
 *      同源）计算，不用坦克对坦克的 `e.damage`（曾把对基地 50 火力的车按 `e.damage=100` 算成 1 发拆家，
 *      漏掉换弹间隔，把 70 HP 基地拆毁估成一发飞行 36 拍）；
 *   ② 原地转向代价 `turnTicks` 只算一次转向冷却，不按当前背向 `e.dir` 收整段曼哈顿行程费，消除
 *      「背向 kill=260 / 原地掉头朝基 kill=48」的朝向锯齿；含 `freezeTimer` 冻结时长。
 * 纯只读（同步临时改 `dir` 计算后立即恢复，`laneAhead` 不持有对象引用）、零 RNG。
 */
export function enemyDefendKillTicks(world: World, only: readonly Tank[]): number {
  if (world.baseHp <= 0) return 0
  const freezeTicks = world.freezeTimer > 0 ? Math.ceil(world.freezeTimer / TICK_MS) : 0
  const turnMs = world.rules.turnCooldownMs > 0 ? world.rules.turnCooldownMs : 200
  const turnTicks = Math.max(1, Math.ceil(turnMs / TICK_MS))
  let soonest = Infinity
  for (let i = 0; i < only.length; i++) {
    const e = only[i]!
    if (!e.alive || e.allegiance !== 'enemy') continue
    const baseShots = Math.max(
      1,
      Math.ceil(world.baseHp / Math.max(1, resolveProfile(e.kind, 0).firepower)),
    )
    const fireTicks = Math.max(1, Math.ceil((e.nextFireInterval || 0) / TICK_MS))
    const bulletSpeed = Math.max(0.5, e.bulletSpeed || 1)
    const spawnTicks = Math.ceil((e.spawnTimer || 0) / TICK_MS)
    const c = centerCell(e)
    const flightTicks = Math.max(
      1,
      Math.ceil(
        ((Math.abs(c.col - (BASE_POS.col + 0.5)) + Math.abs(c.row - (BASE_POS.row + 0.5))) * CELL) /
          bulletSpeed,
      ),
    )
    const speed = Math.max(0.3, e.speed || 1)
    const travelTicks = Math.ceil(
      ((Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)) * CELL) / speed,
    )
    const lane = laneAhead(world, e)
    let tankMin = Infinity
    for (let di = 0; di < KILL_DIRS.length; di++) {
      const d = KILL_DIRS[di]!
      let lD = lane
      if (d !== e.dir) {
        const prevDir = e.dir
        try {
          e.dir = d
          lD = laneAhead(world, e)
        } finally {
          e.dir = prevDir
        }
      }
      const wallLeadsD =
        lD !== 'wall'
          ? false
          : d === 'up' || d === 'down'
            ? c.col >= BASE_POS.col - 1 && c.col <= BASE_POS.col + 1
            : c.row >= BASE_POS.row && c.row <= BASE_POS.row + 1
      const wallShot = lD === 'ring' || wallLeadsD
      const direct = lD === 'base' || wallShot
      const turnAdd = d === e.dir ? 0 : turnTicks
      const approachD = direct ? turnAdd : travelTicks + turnAdd
      const sShots = baseShots + (wallShot ? 1 : 0)
      const etaD = spawnTicks + freezeTicks + approachD + flightTicks + (sShots - 1) * fireTicks
      if (etaD < tankMin) tankMin = etaD
    }
    if (tankMin < soonest) soonest = tankMin
  }
  return soonest
}

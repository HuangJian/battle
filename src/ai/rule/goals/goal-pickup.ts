/**
 * goal-pickup.ts — 顺路拾取（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * v9 依据：1019 个非冰冻期掉落里人类拾取 85.9%；掉落→首个 PICKUP 标签的距离 p50=6 / p75=9；
 * 80.7% 的切换发生在 HUNT/SHOOT 标签仍活跃时（人类会从 4 格外的目标身边转身拿道具）。
 * v9.1（用户）：**freeze/bomb/fence 在近处时 PICKUP 先于 DEFEND**（`priority=1`），
 * 近处 = `pickupFirstRadius`（缺省 6 = 人类切换距离 p50）。
 *
 * 纯函数、只读 `World`、零 RNG。
 */
import { BASE_POS, CELL, GRID, POWERUP_TIMEOUT_MS, TICK_MS } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { walkDistField } from '../core/distance-field'
import { vertexForCell } from './freeze-goals'
import { centerCell, centerRow, tankCell, tankLaneCoversCellAt } from '../core/grid'
import { laneAhead, sealsLane } from '../core/seal'
import { laneCoverCountOnBox } from '../predict/threat'
import { southRowsToBottom, southStrikeThreat } from './south-strike'
import { predictEnemyPath } from '../predict/predict'
import { resolveRuleEnv } from '../contracts/options'
import type { GoalTokenLike } from '../contracts/types'
import { isPassable } from '../../../utils/grid-search'
import { planPath } from '../nav/navigation'
import { isCarveableCell } from '../core/breakable'
import {
  bonusPickupRank,
  enemyBaseKillTicks,
  enemyDefendKillTicks,
  pickupAllowedForTank,
  LOW_VALUE_PICKUPS,
  MEDIUM_VALUE_PICKUPS,
} from './pickup-policy'
export { enemyBaseKillTicks, LOW_VALUE_PICKUPS, MEDIUM_VALUE_PICKUPS } from './pickup-policy'

/** 近距离时优先于 DEFEND 的道具类型（用户 2026-12-12 口径）。 */
export const PICKUP_FIRST_TYPES: ReadonlySet<string> = new Set(['freeze', 'bomb', 'fence'])

/**
 * 「战斗转化」类道具（价值优先拾取用，2026-12-14）：炸弹直接清场、EMP / 冻结创造安全输出窗口。
 * 依据（末 500 拍 x202，同窗）：人类拾取 bomb 37 / emp 24 / freeze 21，规则 20 / 16 / 12；
 * 人类同窗 18.7% 的击杀（78/417）是炸弹这类**非子弹击杀**，而规则拾取箱子优先看「最近」，
 * 近处有星/地雷时远处的炸弹不会被选中。
 */
export const HIGH_VALUE_PICKUPS: ReadonlySet<string> = new Set(['bomb', 'emp', 'freeze'])

/**
 * 基地**受威胁**时的高价值集（用户口径 2026-12-14）：`fence` 也按高价值计分——它直接给基地
 * 加墙，基地受压时的价值与炸弹/EMP/冻结同级。基地安静时不加：不值得为一道墙离开守位。
 */
/**
 * 低价值道具（用户口径 2026-12-21，g24-t2500）：`boat` / `repair` / `mine` / `decoy` 也是有用道具；
 * 基地无威胁时 ≤5 格内应捡尽捡（不再要求顺路）。SHOOT 在场时仍走 SHOOT 分支旧口径，
 * 避免打断当前拍必中的射击。
 */
// LOW_VALUE_PICKUPS 由 ./pickup-policy 单一来源定义并在上方重导出。

/** 下半区起始中心行（与 `freeze-goals.ts::FREEZE_LOWER_HALF_ROW` 同口径）。 */
export const LOWER_HALF_ROW = Math.ceil(GRID / 2)

/** 存活敌车是否全部在北半区（中心行 < LOWER_HALF_ROW）；无活敌返回 false。 */
export function allEnemiesNorthHalf(world: World): boolean {
  let any = false
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    any = true
    if (centerRow(t) >= LOWER_HALF_ROW) return false
  }
  return any
}

/**
 * 中路未被打穿：基地两列（`BASE_POS.col..col+1`）在南半区到基地之间（行
 * `LOWER_HALF_ROW..BASE_POS.row-1`）每列至少还有一块砖/钢挡住纵向弹道；并且没有
 * 敌车当前弹道直达基地（`laneAhead === 'base'`）。
 */
export function midLaneIntact(world: World): boolean {
  const grid = world.tileMap.grid
  for (let dc = 0; dc <= 1; dc++) {
    const c = BASE_POS.col + dc
    let blocked = false
    for (let r = LOWER_HALF_ROW; r < BASE_POS.row; r++) {
      const tt = grid[r]![c]!
      if (tt === 'brick' || tt === 'steel') {
        blocked = true
        break
      }
    }
    if (!blocked) return false
  }
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (laneAhead(world, t) === 'base') return false
  }
  return true
}

/**
 * 下半区全拾取窗口（用户口径 2026-12-21，g24-t2500 0:15/0:34）：敌人全在北半区、
 * 中路未被打穿 ⇒ 基地无威胁，下半区出现的道具都应捡掉，PICKUP 优先级高于 SHOOT/HUNT。
 */
export function southHalfPickupWindow(world: World): boolean {
  return allEnemiesNorthHalf(world) && midLaneIntact(world)
}

/** 下半区（道具中心行 ≥ `LOWER_HALF_ROW`）最近且可达的可拾取道具；平局取小 id。 */
export function nearestLowerHalfPickup(
  world: World,
  player: Tank,
  maxDist = Infinity,
  types?: ReadonlySet<string>,
): PickupTarget | null {
  if (!player.alive || maxDist <= 0) return null
  const pc = centerCell(player)
  const walk = walkDistField(world.tileMap, tankCell(player), 40)
  let best: PickupTarget | null = null
  let bestWd = Infinity
  let bestD = Infinity
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    if (types && !types.has(pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    if (row < LOWER_HALF_ROW) continue
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > maxDist) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    const vr = (v / (GRID - 1)) | 0
    const vc = v % (GRID - 1)
    const wd = walk[vr * 25 + vc]!
    if (wd < 0) continue
    const better = wd < bestWd || (wd === bestWd && (d < bestD || (d === bestD && pu.id < bestId)))
    if (!better) continue
    bestWd = wd
    bestD = d
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}

/**
 * 中价值（用户口径 2026-12-14）：`frenzy/guard/rewind/sacrifice/shield/star/tank`。
 * **非 DEFEND**（基地安全）且安全可达时优先捡；否则不管（不穿火线去拿）。
 */
// MEDIUM_VALUE_PICKUPS 由 ./pickup-policy 单一来源定义并在上方重导出。

/**
 * DEFEND 期允许捡的「高防守价值」道具（用户口径 2026-12-17，g36 0:04）：
 * 冻结/炸弹/铁墙/EMP —— 守家时直接改变攻防态势。其它（星/盾/坦克/加速等）在 DEFEND 期
 * 一律不捡，避免玩家离开守位去 6 格外拿 star、放走 5–6 格外的压家敌车。
 */
export const DEFEND_VALUE_PICKUPS: ReadonlySet<string> = new Set(['freeze', 'bomb', 'fence', 'emp'])

/**
 * 底行截击竞速拾取允许的「直接火力增益」道具（`frenzy` 狂暴射速 / `star` 升星火力）：
 * 满池消融显示 `tank` / `guard` 等非火力增益离开截击位只带来守位节奏扰动负翻转（1430/1482/1549），0 正翻转。
 */
export const BOTTOM_RACE_PICKUPS: ReadonlySet<string> = new Set(['frenzy', 'star'])

/** 空集合（“不捡低价值”分支用，避免每拍 new Set）。 */
export const NO_PICKUPS: ReadonlySet<string> = new Set()

export const HIGH_VALUE_PICKUPS_ALERT: ReadonlySet<string> = new Set([
  'bomb',
  'emp',
  'freeze',
  'fence',
])

/** 价值优先拾取的参数（`bestPickup`）。 */
export interface PickupChoice {
  /** 近半径：任何道具 ≤ 它都可选。 */
  near: number
  /** 顺路宽半径：只有「去目标路上」且绕路 ≤ `maxDetour` 才可选。 */
  far: number
  dest: { col: number; row: number }
  maxDetour: number
  /** 高价值道具的「距离折扣」（格）：score = d − valueBonus。 */
  valueBonus: number
  /** 高价值道具的独立放宽半径（基地安静时 = `far`）。 */
  highRadius: number
  /** 计为高价值的类型：基地安静 = `HIGH_VALUE_PICKUPS`；基地受威胁 = `HIGH_VALUE_PICKUPS_ALERT`。 */
  highTypes: ReadonlySet<string>
  /** 低价值类型（boat/repair/mine）；只按 `lowRadius` 捡。缺省 = 无。 */
  lowTypes?: ReadonlySet<string>
  /** 低价值的半径（格，缺省 0 = 不捡）。 */
  lowRadius?: number
  /** 低价值是否免除「顺路（绕路 ≤2）」门（缺省 false；基地无威胁时传 true）。 */
  lowNoDetour?: boolean
  /** 中价值类型（frenzy/star/tank 等）；只在非 DEFEND 时传入。 */
  mediumTypes?: ReadonlySet<string>
  /**
   * 当前是否 DEFEND（用户口径「中价值只在非 DEFEND」）。为真时**近半径不得顺捡中价值**：
   * 否则 `mediumTypes=NO_PICKUPS` 只关掉中价值自己的分支，兜底 `d<=near` 仍会把它收走。
   */
  defending?: boolean
  /** 中价值的半径（格）与绕路上限。 */
  mediumRadius?: number
  mediumDetour?: number
  /** 可走距离上限（格，缺省 12 = 关；>0 时按真实 BFS 距离过滤，避开“直线近、实际要绕 20 格”）。 */
  maxWalk?: number
  /** 规则环境门（缺省 `resolveRuleEnv().pickupTierGate`：`RULE_PICKUP_TIER_GATE !== '0'`）。 */
  tierGate?: boolean
  /** 基地濒危阈值（缺省 `resolveRuleEnv().pickupCritBase`：`RULE_PICKUP_CRIT_BASE ?? 10`）。 */
  critBase?: number
}

/**
 * 价值优先的拾取选择（A/B `pickupValueBonus`，缺省关）：在「近半径 / 高价值放宽半径 /
 * 去目标路上」三类候选里取 `d − 高价值加成` 最小者（平局取更近、再取小 id）。
 * 与 `nearestPickup` 的差别只有一个：`highTypes` 里的距离被折算掉 `valueBonus` 格，
 * 所以「近处一颗星 vs 6 格外一个炸弹」会去拿炸弹（人类 2026-12-13 口径：从 4 格外的
 * 目标身边转身拿道具）。
 *
 * 半径/绕路语义与 `nearestPickupOnWay` 一致：`maxDetour <= 0` = **不捡顺路道具**（严格在最短
 * 路径上的也不捡），否则两者对 `pickupDetour: 0` 的解释会漂移。纯只读、零 RNG。
 */
export function bestPickup(world: World, player: Tank, o: PickupChoice): PickupTarget | null {
  // 全关（`pickupRadius: 0`）时不再有任何候选：防御性早退，调用方门之外的第二道保险。
  if (o.near <= 0 && o.highRadius <= 0 && o.far <= 0) return null
  const tierGate = o.tierGate ?? resolveRuleEnv().pickupTierGate
  const critBase = o.critBase ?? resolveRuleEnv().pickupCritBase
  const pc = centerCell(player)
  const direct = Math.abs(o.dest.col - pc.col) + Math.abs(o.dest.row - pc.row)
  // 真实可走距离（g158 清场后要走 20 格去捡 mine）：直线距离骗人时在这里拦住。
  const walk = o.maxWalk ? walkDistField(world.tileMap, tankCell(player), o.maxWalk + 4) : null
  let best: PickupTarget | null = null
  let bestScore = Infinity
  let bestD = Infinity
  let bestId = Infinity
  let bestHigh = false
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    const high = o.highTypes.has(pu.type)
    // **DEFEND 期的低价值也不得靠近半径绕过节门**（g61 2026-12-14）：低价值自己的分支
    // 要求 `d ≤ 4 且绕路 ≤ 2`，但兜底 `d <= near(8)` 会把它重新放行；g61 在基地 77 血、
    // 1025 走廊装甲压下时，仍去 6 格外拿 `repair@9,3`，被拖走后基地归零。DEFEND 期把
    // 低价值按它自己的 4 格 / 绕路 ≤2 口径收口（≤4 格的顺手捡仍允许，避免误伤 g154 那类
    // 贴身的 `repair`）。
    if (
      tierGate &&
      o.defending &&
      LOW_VALUE_PICKUPS.has(pu.type) &&
      !HIGH_VALUE_PICKUPS.has(pu.type)
    ) {
      // 口径 = 「不离开基地带」：**又远又偏**才不捡——离基地 >8 格且离玩家 >5 格。
      // g61 的 `repair@9,3`：离基地 24 / 离玩家 6 ⇒ 拦；g40 的 `mine@7,25`：离基地 6 /
      // 离玩家 5 ⇒ 放（它是守家时顺手的雷，拦了会掉胜）。
      const bp = world.tileMap.getBasePos()
      // 只在**基地已受损**时收口：满血基地的守家期仍按旧口径（整局面板实测满血期收口会掉胜）。
      if (bp && d > 5 && world.baseHp < world.baseMaxHp) {
        const bc = Math.floor(bp.x / CELL)
        const br = Math.floor(bp.y / CELL)
        if (Math.abs(col - bc) + Math.abs(row - br) > 8) continue
      }
    }
    // **基地濒危时不为道具离开守位**（g178 2026-12-14）：DEFEND 期且 `baseHp ≤
    // RULE_PICKUP_CRIT_BASE`（缺省 10）时，低/中价值的近半径顺捡全部无效——g178 基地
    // 只剩 6 血，规则仍切去 5 格外拿 `tank`，基地归零。高价值（炸弹/EMP/冻结）仍可捡。
    // 门刻意窄（只卡濒危）：整档禁 DEFEND 期的中价值在整局面板上 −4 胜。
    if (tierGate && o.defending) {
      if ((world.baseHp ?? 999) <= critBase) {
        if (LOW_VALUE_PICKUPS.has(pu.type) || MEDIUM_VALUE_PICKUPS.has(pu.type)) continue
      }
    }
    // **基地残血（≤50）的 DEFEND 期：中价值不离开守位**（2026-12-16）——只允许 d≤4 的脚边顺手，
    // 且必须是「朝基地/守位方向」的道具；背着基地往外跑（g13 去 5 格外 star@3,21，基地被底行
    // 45血车拆掉）才拦。满血/半血时不拦（g35/g99/g120/g191 的顺手 star/shield/tank 是赢局组成）。
    if (o.defending && world.baseHp <= 50 && d > 4 && MEDIUM_VALUE_PICKUPS.has(pu.type)) {
      const bp = world.tileMap.getBasePos()
      if (bp) {
        const bc = Math.floor(bp.x / CELL)
        const br = Math.floor(bp.y / CELL)
        const dPuBase = Math.abs(col - bc) + Math.abs(row - br)
        const dPBase = Math.abs(pc.col - bc) + Math.abs(pc.row - br)
        if (dPuBase > dPBase) continue
      }
    }
    // 可走距离上限只拦**非高价值**：炸弹/EMP/冻结值得多走几步（高价值不拦）。
    if (walk && o.maxWalk && !high) {
      const wd = walk[row * 25 + col]!
      if (wd < 0 || wd > o.maxWalk) continue
    }
    // 低价值：不参与常规近半径/绕路，只在自己低价值半径内；基地无威胁时免除顺路门。
    // 超出低价值半径时仍可走下方「顺路宽半径」分支：人类会一边打一边向道具靠拢，
    // 掉落时远不代表战斗移动后仍远；旧实现这里 `continue` 让 far/on-way 成了死代码。
    let lowOwn = false
    const low = o.lowTypes !== undefined && o.lowTypes.has(pu.type) && !high
    if (low) {
      const lr = o.lowRadius ?? 0
      if (lr > 0 && d <= lr) {
        if (o.lowNoDetour) {
          lowOwn = true
        } else {
          // “顺路”只算绕路 ≤2 格（g40：放宽到“4 格内”会为它拐出去，丢一局）。
          const rest = Math.abs(o.dest.col - col) + Math.abs(o.dest.row - row)
          if (o.maxDetour > 0 && d + rest - direct <= 2) lowOwn = true
        }
      }
    }
    // 中价值：非 DEFEND 且安全可达（半径 + 绕路）才参与；否则直接忽略（不穿火线）。
    // 已是高价值的类型（tank 2026-12-24 起）不再被中价值绕路门提前踢掉：
    // 高价值分支有自己的 `highRadius` 与距离折扣，重叠时以高价值口径为准。
    // 和低价值一样：超出中价值半径/绕路门时不 `continue`，交给下方顺路宽半径分支。
    const med = o.mediumTypes !== undefined && o.mediumTypes.has(pu.type) && !high
    let medOk = false
    if (med) {
      const mr = o.mediumRadius ?? 0
      const restM = Math.abs(o.dest.col - col) + Math.abs(o.dest.row - row)
      if (mr > 0 && d <= mr && o.maxDetour > 0 && d + restM - direct <= (o.mediumDetour ?? 3))
        medOk = true
    }
    // DEFEND 期低价值不得借通用近半径离开守位（用户口径 2026-12-21 g183 1:23）：
    // defend target 优先级远高于低价值拾取。例外只有「贴身（≤lowRadius）」与
    // 「落点在基地带 ≤8 格（守家顺手）」；其余（含满血基地）一律不捡。
    if (o.defending && LOW_VALUE_PICKUPS.has(pu.type) && !HIGH_VALUE_PICKUPS.has(pu.type)) {
      const lrDef = o.lowRadius ?? 0
      const closeOk = lrDef > 0 && d <= lrDef
      let baseOk = false
      const bp = world.tileMap.getBasePos()
      if (bp) {
        const bc = Math.floor(bp.x / CELL)
        const br = Math.floor(bp.y / CELL)
        baseOk = Math.abs(col - bc) + Math.abs(row - br) <= 8
      }
      if (!closeOk && !baseOk) continue
    }
    // 低/中价值只认各自门或顺路宽半径分支；普通道具仍走 near；高价值走 highRadius。
    let ok = low ? lowOwn : med ? medOk : d <= o.near || (high && d <= o.highRadius)
    if (!ok && !low && !med && o.maxDetour > 0 && o.far > o.near) {
      const rest = Math.abs(o.dest.col - col) + Math.abs(o.dest.row - row)
      ok = d <= o.far && d + rest - direct <= o.maxDetour
    }
    if (!ok && (low || med) && o.maxDetour > 0 && o.far > 0) {
      // 边打边靠拢：低/中价值在宽半径内、绕路 ≤ pickupDetour 即可选（顺路去战斗目标）。
      const rest = Math.abs(o.dest.col - col) + Math.abs(o.dest.row - row)
      ok = d <= o.far && d + rest - direct <= o.maxDetour
    }
    if (!ok) continue
    const score = d - (high ? o.valueBonus : 0)
    // 平局：高价值优先（同样的路程先拿炸弹）→ 更近 → 小 id。
    const better =
      score < bestScore ||
      (score === bestScore &&
        (high !== bestHigh ? high : d < bestD || (d === bestD && pu.id < bestId)))
    if (!better) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    bestScore = score
    bestD = d
    bestId = pu.id
    bestHigh = high
    best = { cell: v, type: pu.type, d }
  }
  return best
}

export interface PickupTarget {
  /** 25×25 顶点（`vertexForCell`）。 */
  cell: number
  type: string
  /** 玩家中心格→道具格曼哈顿距离。 */
  d: number
}

/**
 * 敌人未来轨迹缓存：按当前朝向/速度直线外推（撞墙停在原地），出生闪烁期内的车在落地前不能开火。
 * 用于「到达每一格时」的时间对齐火线覆盖判断（用户口径 2026-12-17：此刻的敌人火线不一定是
 * 经过时的火线，需要预测路线上到达每一格时所有敌人的可能火线覆盖程度）。
 */
interface EnemyFuture {
  e: Tank
  path: ReadonlyArray<{ x: number; y: number }>
  spawnTicks: number
}

function enemyFutures(world: World, horizonTicks: number): EnemyFuture[] {
  const out: EnemyFuture[] = []
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy') continue
    const spawnTicks = Math.ceil((e.spawnTimer ?? 0) / TICK_MS)
    if (spawnTicks > horizonTicks) continue
    out.push({ e, path: predictEnemyPath(e, horizonTicks + 1, world), spawnTicks })
  }
  return out
}

/** `tick` 拍时有多少辆敌车（按预测位置+当前朝向的 6px 弹丸带）能覆盖该 2×2 足迹。 */
function futureLaneCoverage(
  world: World,
  futures: readonly EnemyFuture[],
  col: number,
  row: number,
  tick: number,
): number {
  let count = 0
  for (let i = 0; i < futures.length; i++) {
    const f = futures[i]!
    if (tick < f.spawnTicks) continue
    const idx = Math.max(0, Math.min(f.path.length - 1, tick - f.spawnTicks))
    const p = f.path[idx]!
    let hit = false
    for (let dr = 0; dr <= 1 && !hit; dr++) {
      for (let dc = 0; dc <= 1; dc++) {
        if (tankLaneCoversCellAt(world, p.x, p.y, f.e.w, f.e.h, f.e.dir, col + dc, row + dr)) {
          hit = true
          break
        }
      }
    }
    if (hit) count += 1
  }
  return count
}

/**
 * 从目标顶点沿 `walkDistField` 最短路回推，检查**到达每一格的那一拍**所有敌车预测位置
 * 的可能火线覆盖程度（不含玩家起点）：任何一格被覆盖 ⇒ 不安全。
 */
function pathSafeToPickup(
  world: World,
  player: Tank,
  walk: Int16Array,
  col: number,
  row: number,
): boolean {
  let c = col
  let r = row
  let dist = walk[r * 25 + c]!
  if (dist < 0) return false
  const speed = player.speed > 0.5 ? player.speed : 1
  const ticksPerCell = CELL / speed
  const horizon = Math.ceil(dist * ticksPerCell) + 2
  const futures = enemyFutures(world, horizon)
  if (futures.length === 0) return true
  if (futureLaneCoverage(world, futures, c, r, Math.ceil(dist * ticksPerCell)) > 0) return false
  while (dist > 0) {
    let nc = -1
    let nr = -1
    if (c > 0 && walk[r * 25 + (c - 1)] === dist - 1) {
      nc = c - 1
      nr = r
    } else if (c < 24 && walk[r * 25 + (c + 1)] === dist - 1) {
      nc = c + 1
      nr = r
    } else if (r > 0 && walk[(r - 1) * 25 + c] === dist - 1) {
      nc = c
      nr = r - 1
    } else if (r < 24 && walk[(r + 1) * 25 + c] === dist - 1) {
      nc = c
      nr = r + 1
    }
    if (nc < 0) return false
    if (dist > 1) {
      const arrive = Math.ceil((dist - 1) * ticksPerCell)
      if (futureLaneCoverage(world, futures, nc, nr, arrive) > 0) return false
    }
    c = nc
    r = nr
    dist -= 1
  }
  return true
}

/**
 * **无 DEFEND 时的安全价值拾取**（用户口径 2026-12-17，g13 0:04）：高/中价值道具
 * （`HIGH_VALUE_PICKUPS` / `MEDIUM_VALUE_PICKUPS`）在 `radius` 的曼哈顿距离内、真实可走距离
 * 不超过 `walkMax`、且最短路全程不在敌人炮口射线上 ⇒ 取最近的一个（同距高价值优先）。
 * 不要求「顺路去 HUNT 目标」（旧 medium 分支的绕路 ≤3 会漏掉 g13 的 star@3,21）。
 */
export function safeValuePickup(
  world: World,
  player: Tank,
  radius: number,
  walkMax: number,
): PickupTarget | null {
  return safePickupOfTypes(
    world,
    player,
    (t) => HIGH_VALUE_PICKUPS.has(t) || MEDIUM_VALUE_PICKUPS.has(t),
    (t) => HIGH_VALUE_PICKUPS.has(t),
    radius,
    walkMax,
  )
}

/**
 * **SHOOT 期间的安全近距拾取**（用户口径 2026-12-19，g17 0:19）：
 * 当前拍开火不是必中时，优先捡取 ≤`radius` 格（玩家中心到道具中心欧氏，≤4 格）
 * 且安全可达（真实走格 ≤`walkMax`，最短路全程不在敌人炮口射线）的**任意**道具（含低价值）。
 * 与 `safeValuePickup` 不同：不用中心格曼哈顿距离（g17 mine 中心格曼哈顿 5 格、实际仅 3.45 格），
 * 并按道具实际 32×32 像素矩形枚举可重叠的 2×2 站位。
 */
export function safeShootPickup(
  world: World,
  player: Tank,
  radius = 4,
  walkMax = 4,
): PickupTarget | null {
  if (radius <= 0) return null
  const maxPx = radius * CELL
  const maxPx2 = maxPx * maxPx
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const tm = world.tileMap
  const walk = walkDistField(tm, tankCell(player), Math.max(1, walkMax) + 1)
  let best: PickupTarget | null = null
  let bestWd = Infinity
  let bestHigh = false
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const dx = pu.x + pu.w / 2 - pcx
    const dy = pu.y + pu.h / 2 - pcy
    const dist2 = dx * dx + dy * dy
    if (dist2 > maxPx2) continue
    const high = HIGH_VALUE_PICKUPS.has(pu.type)
    const cMin = Math.max(0, Math.floor(pu.x / CELL) - 1)
    const cMax = Math.min(GRID - 2, Math.floor((pu.x + pu.w - 1) / CELL))
    const rMin = Math.max(0, Math.floor(pu.y / CELL) - 1)
    const rMax = Math.min(GRID - 2, Math.floor((pu.y + pu.h - 1) / CELL))
    let foundCell = -1
    let foundWd = Infinity
    for (let r = rMin; r <= rMax; r++) {
      for (let c = cMin; c <= cMax; c++) {
        if (!(c * CELL < pu.x + pu.w && c * CELL + CELL * 2 > pu.x)) continue
        if (!(r * CELL < pu.y + pu.h && r * CELL + CELL * 2 > pu.y)) continue
        if (!isPassable(tm, c, r, false, true)) continue
        const wd = walk[r * 25 + c]!
        if (wd < 0 || wd > walkMax || wd > foundWd) continue
        if (!pathSafeToPickup(world, player, walk, c, r)) continue
        foundWd = wd
        foundCell = r * 25 + c
      }
    }
    if (foundCell < 0) continue
    const d = Math.ceil(Math.sqrt(dist2) / CELL)
    const better =
      foundWd < bestWd || (foundWd === bestWd && (high !== bestHigh ? high : pu.id < bestId))
    if (!better) continue
    bestWd = foundWd
    bestHigh = high
    bestId = pu.id
    best = { cell: foundCell, type: pu.type, d }
  }
  return best
}

/**
 * 基地残血一发即死 + 敌车正沿裸奔弹道直击基地 + 玩家 2×2 足迹挡在敌车与基地之间。
 * 这是 DEFEND 期“先拾取 ≤4 格高防守价值道具”的唯一例外（用户口径 2026-12-19，g13 0:07）：
 * 此刻先对枪/挡枪，不为道具离开弹道。
 */
export function isCriticalBaseDuel(world: World, player: Tank): boolean {
  if (!player.alive || world.baseHp <= 0) return false
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
    if (world.baseHp > Math.max(1, e.damage)) continue
    if (laneAhead(world, e) !== 'base') continue
    if (sealsLane(world, player, e)) return true
  }
  return false
}

/**
 * **DEFEND 期的安全高防守价值拾取**（用户口径 2026-12-17，g36 0:04）：
 * 只在 `DEFEND_VALUE_PICKUPS`（freeze / bomb / fence / emp）里选，距离 ≤ `radius`（缺省 12 格）、
 * 真实走格距离 ≤ `walkMax`、最短路全程不在敌人炮口射线上。其它道具 DEFEND 期一律不捡。
 * 站位候选与 `vertexForCell` 同序（4 个象限都压住道具格）；首选格在敌火线上时改试其它候选，
 * 避免“道具明明能从安全一侧捡，却因首选格被弹丸边缘擦到而放弃”（g13 0:07 两个 EMP）。
 */
export function safeDefendPickup(
  world: World,
  player: Tank,
  radius = 12,
  walkMax = 12,
): PickupTarget | null {
  return safePickupOfTypes(
    world,
    player,
    (t) => DEFEND_VALUE_PICKUPS.has(t),
    (t) => DEFEND_VALUE_PICKUPS.has(t),
    radius,
    walkMax,
  )
}

/** 与 `vertexForCell` 同序的 2×2 左上角候选偏移（4 个象限均与道具 32×32 重叠）。 */
const PICKUP_VERTEX_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [-1, 0],
  [0, -1],
  [-1, -1],
]

/** 高优先级（守家价值）道具在敌方拆家前可赶到的路线。 */
export function highPriorityPickupBeforeBaseBreak(world: World, player: Tank): PickupTarget | null {
  if (!player.alive) return null
  const baseKill = enemyBaseKillTicks(world)
  if (!Number.isFinite(baseKill) || baseKill <= 0) return null
  let any = false
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (pu.alive && DEFEND_VALUE_PICKUPS.has(pu.type)) {
      any = true
      break
    }
  }
  if (!any) return null
  const maxWalk = GRID * 2
  const walk = walkDistField(world.tileMap, tankCell(player), maxWalk)
  const speed = player.speed > 0.2 ? player.speed : 1
  const pc = centerCell(player)
  let best: PickupTarget | null = null
  let bestTicks = Infinity
  let bestD = Infinity
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive || !DEFEND_VALUE_PICKUPS.has(pu.type)) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    let v = -1
    let wd = Infinity
    for (let vi = 0; vi < PICKUP_VERTEX_OFFSETS.length; vi++) {
      const off = PICKUP_VERTEX_OFFSETS[vi]!
      const vc = col + off[0]
      const vr = row + off[1]
      if (vc < 0 || vr < 0 || vc >= GRID - 1 || vr >= GRID - 1) continue
      if (!isPassable(world.tileMap, vc, vr, false, true)) continue
      const dWalk = walk[vr * 25 + vc]!
      if (dWalk < 0 || dWalk >= wd) continue
      wd = dWalk
      v = vr * 25 + vc
    }
    if (v < 0) continue
    const ticks = Math.ceil((wd * CELL) / speed)
    if (ticks >= baseKill) continue
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    const better =
      ticks < bestTicks || (ticks === bestTicks && (d < bestD || (d === bestD && pu.id < bestId)))
    if (!better) continue
    bestTicks = ticks
    bestD = d
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}

/**
 * 玩家拾取某个道具的估算耗时（拍，2026-12-22）：允许拆砖的 A* 路径长度 + 每段砖墙
 * 一次开火装填耗时；取 4 个可重叠 2×2 顶点中最小者。用于 DEFEND 期高价值道具与
 * 「defend 目标拆家耗时」竞速（旧 `walkDistField` 把砖当不可走 ⇒ 砖后道具恒判不可达）。
 */
interface PickupRoute {
  cell: number
  ticks: number
  d: number
}

/** 某个道具中心格的最近可达顶点与拾取耗时（拍）；完全不可达返回 null。 */
function bestPickupRoute(world: World, player: Tank, col: number, row: number): PickupRoute | null {
  if (!player.alive) return null
  const speed = player.speed > 0.2 ? player.speed : 1
  const from = tankCell(player)
  const fireTicks = Math.max(1, Math.ceil((player.nextFireInterval || 500) / TICK_MS))
  const pc = centerCell(player)
  const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
  let bestCell = -1
  let bestTicks = Infinity
  for (let vi = 0; vi < PICKUP_VERTEX_OFFSETS.length; vi++) {
    const off = PICKUP_VERTEX_OFFSETS[vi]!
    const vc = col + off[0]
    const vr = row + off[1]
    if (vc < 0 || vr < 0 || vc >= GRID - 1 || vr >= GRID - 1) continue
    // 走 nav 唯一入口（module-boundary 哨兵：findPath 只允许 nav/navigation.ts 调用）；
    // freeze 口径 = breakBrick + 船期压水 + 顶点夹边，正是拆砖可达性估算所需。
    const pr = planPath(world, { from, to: { col: vc, row: vr }, mode: 'freeze' }, {}, player)
    if (!Number.isFinite(pr.cost)) continue
    const path = pr.path
    let c = from.col
    let r = from.row
    let brickSegs = 0
    let prevBrick = false
    for (let i = 0; i < path.length; i++) {
      const v = DIR_VECTORS[path[i]!]!
      c += v.dx
      r += v.dy
      let hasBrick = false
      for (let rr = r; rr <= r + 1 && !hasBrick; rr++) {
        for (let cc = c; cc <= c + 1; cc++) {
          if (isCarveableCell(world, player, cc, rr)) {
            hasBrick = true
            break
          }
        }
      }
      if (hasBrick && !prevBrick) brickSegs += 1
      prevBrick = hasBrick
    }
    const ticks = Math.ceil((path.length * CELL) / speed) + brickSegs * fireTicks
    if (ticks < bestTicks) {
      bestTicks = ticks
      bestCell = vr * 25 + vc
    }
  }
  if (bestCell < 0) return null
  return { cell: bestCell, ticks: bestTicks, d }
}

export function pickupReachTicks(world: World, player: Tank, col: number, row: number): number {
  const route = bestPickupRoute(world, player, col, row)
  return route ? route.ticks : Infinity
}

/**
 * 用户口径 2026-12-27（hard-s03-base-l1-t45 t1679）：玩家**在底行等待截击** `southStrikeThreat` 目标敌车时，
 * 若**来回捡取道具的时间 ≤ 目标敌车潜入底行的时间**（且站位本身安全、去程最短路安全可达），应捡尽捡
 * （限直接火力增益 `BOTTOM_RACE_PICKUPS`=`frenzy/star`，且目标估计到底行行程 ≥120 拍的从容截击窗口，
 * 不被 ST 降级为 priority=-1 压死）。
 *
 * 往返耗时取 `2 * pickupReachTicks`（当前位置到可拾取格单程耗时 ×2）：玩家朝道具走近时该估值单调减小，
 * 因此目标发出后**天然自锁不会中途折返**；道具拾取后 `pu.alive=false`，下一轮规划自动回到 HUNT 截击。
 * 纯只读、零 RNG。
 */
export function bottomWaitRacePickup(
  world: World,
  player: Tank,
  threat: Tank | null,
): PickupTarget | null {
  if (!player.alive || southRowsToBottom(player) > 0) return null
  if (
    !threat ||
    !threat.alive ||
    !southStrikeThreat(world, threat) ||
    southRowsToBottom(threat) <= 0
  )
    return null
  // 当前截击站位本身必须安全（不被敌车火线覆盖）
  if (laneCoverCountOnBox(world, player.x, player.y, player.w, player.h) > 0) return null
  const reachBottomTicks = (BASE_POS.row * CELL - threat.y) / Math.max(0.3, threat.speed)
  // 从容截击窗口：目标估计潜入底行行程 <120 拍（2 秒）时已在底行临界区，直线速度估值误差占比大，
  // 不再为道具离开守位（满池 id=352 在 reach≤103.7 触发致负翻转，而 457/908/t1679 触发点 reach 均 ≥200）。
  if (!(reachBottomTicks >= 120)) return null

  const tm = world.tileMap
  const maxWalk = 8
  const walk = walkDistField(tm, tankCell(player), maxWalk + 1)
  let bestTarget: PickupTarget | null = null
  let bestRoundTrip = Infinity
  const pc = centerCell(player)
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive || !pickupAllowedForTank(player, pu.type)) continue
    // 只抢直接火力增益（frenzy/star）：低价值与非火力中价值（tank/guard 等）不值得离开截击位
    if (!BOTTOM_RACE_PICKUPS.has(pu.type)) continue
    // 近旁搜索保护（像素中心距 ≤ 8 格），主要仍由下面的往返时间竞速不等式裁决
    const dx = pu.x + pu.w / 2 - (player.x + player.w / 2)
    const dy = pu.y + pu.h / 2 - (player.y + player.h / 2)
    if (Math.hypot(dx, dy) > maxWalk * CELL) continue
    const cMin = Math.max(0, Math.floor(pu.x / CELL) - 1)
    const cMax = Math.min(GRID - 2, Math.floor((pu.x + pu.w - 1) / CELL))
    const rMin = Math.max(0, Math.floor(pu.y / CELL) - 1)
    const rMax = Math.min(GRID - 2, Math.floor((pu.y + pu.h - 1) / CELL))
    let bestCellC = -1
    let bestCellR = -1
    let bestOneWay = Infinity
    for (let r = rMin; r <= rMax; r++) {
      for (let c = cMin; c <= cMax; c++) {
        if (!(c * CELL < pu.x + pu.w && c * CELL + CELL * 2 > pu.x)) continue
        if (!(r * CELL < pu.y + pu.h && r * CELL + CELL * 2 > pu.y)) continue
        if (!isPassable(tm, c, r, false)) continue
        const wd = walk[r * 25 + c]!
        if (wd < 0 || wd > maxWalk) continue
        if (!pathSafeToPickup(world, player, walk, c, r)) continue
        const oneWay = pickupReachTicks(world, player, c, r)
        if (oneWay < bestOneWay) {
          bestOneWay = oneWay
          bestCellC = c
          bestCellR = r
        }
      }
    }
    if (bestCellC < 0 || !(bestOneWay < Infinity)) continue
    const roundTrip = 2 * bestOneWay
    if (roundTrip > reachBottomTicks) continue
    if (roundTrip < bestRoundTrip) {
      bestRoundTrip = roundTrip
      const ld = Math.abs(bestCellC - pc.col) + Math.abs(bestCellR - pc.row)
      bestTarget = { cell: vertexForCell(world, bestCellC, bestCellR), type: pu.type, d: ld }
    }
  }
  return bestTarget
}

/**
 * 用户口径 2026-12-22（hard-s34 0:33）：freeze 强制拾取。
 *   · 无 DEFEND 目标（`defending=false`）：任何能赶在消失前拿到的 freeze 都必须捡，
 *     不受 `pickupWide` / `pickupFirstRadius` / 基地安静门 / `rushDash` 限制；
 *   · 有 DEFEND 目标：仅当 `pickupReachTicks < enemyBaseKillTicks(defendTanks, accurate)`
 *     时必捡（严格小于；拆家更快则让位守家）。
 * 纯只读、零 RNG；`pickupRadius: 0`（战斗期拾取全关）由调用方守门。
 */
export function mandatoryFreezePickup(
  world: World,
  player: Tank,
  defendTanks: readonly Tank[] | null,
  defending: boolean,
): PickupTarget | null {
  if (!player.alive) return null
  let kill = Infinity
  if (defending) {
    kill = enemyBaseKillTicks(world, defendTanks, true)
    if (!Number.isFinite(kill) || kill <= 0) return null
  }
  let best: PickupTarget | null = null
  let bestTicks = Infinity
  let bestD = Infinity
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive || pu.type !== 'freeze') continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const route = bestPickupRoute(world, player, col, row)
    if (!route) continue
    const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS)
    if (route.ticks >= lifeTicks) continue
    if (defending && route.ticks >= kill) continue
    const better =
      route.ticks < bestTicks ||
      (route.ticks === bestTicks && (route.d < bestD || (route.d === bestD && pu.id < bestId)))
    if (!better) continue
    bestTicks = route.ticks
    bestD = route.d
    bestId = pu.id
    best = { cell: route.cell, type: pu.type, d: route.d }
  }
  return best
}

export interface DefendHighRaceSelection {
  target: PickupTarget
  untilFrame: number
}

/**
 * DEFEND 期高防守价值道具竞速必捡 + 承诺窗口锁存（用户口径：捡道具耗时 < 敌车击毁基地耗时就义无反顾去捡）。
 *
 * 针对反复改仍复发的根因：
 *   1. 不像 `mandatoryFreezePickup` 只认 `freeze`，覆盖全部 `DEFEND_VALUE_PICKUPS`（含 emp）；
 *   2. `kill` 用专用物理估算 `enemyDefendKillTicks`（真实对基地 `firepower` 算发数含装填、含原地转向代价、
 *      只在真正守家敌 `raceTanks` 上取最小），不被远端侧向打墙车拉低的全坦克非精确估算否决，也不受
 *      ≤12 / `d≤8` / 基地必须已掉血窄门限制；
 *   3. 用 `prevRace.untilFrame` 承诺窗口维持同格同优先级（锁存期内不因 `kill` 估计随敌车转头跳变而撤下，
 *      也不换 2×2 顶点 `cell` ⇒ 不触发 `setGoals` 清路径掉头）；窗口到期且未捡到才重新竞速评估。
 *
 * 纯只读、零 RNG。承诺期内的真正基地急救由执行器 `baseFallbackPriority=2` HUNT 接管。
 */
export function selectDefendHighValueRace(
  world: World,
  player: Tank,
  raceTanks: readonly Tank[],
  prevRace: GoalTokenLike | null | undefined,
): DefendHighRaceSelection | null {
  if (!player.alive || world.baseHp <= 0 || raceTanks.length === 0) return null

  // ① 承诺窗口锁存：窗口未到期且道具仍存活、仍能在过期前赶到 ⇒ 沿用原 token.cell 与原 untilFrame。
  if (
    prevRace &&
    prevRace.cell !== undefined &&
    prevRace.cell >= 0 &&
    prevRace.untilFrame !== undefined &&
    world.frame < prevRace.untilFrame
  ) {
    const vc = prevRace.cell % 25
    const vr = Math.floor(prevRace.cell / 25)
    for (let i = 0; i < world.powerUps.length; i++) {
      const pu = world.powerUps[i]!
      if (!pu.alive || !DEFEND_VALUE_PICKUPS.has(pu.type)) continue
      if (!pickupAllowedForTank(player, pu.type)) continue
      const col = Math.floor((pu.x + pu.w / 2) / CELL)
      const row = Math.floor((pu.y + pu.h / 2) / CELL)
      if (col !== vc && col !== vc + 1) continue
      if (row !== vr && row !== vr + 1) continue
      const route = bestPickupRoute(world, player, col, row)
      if (route === null) break
      const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS)
      if (route.ticks >= lifeTicks) break
      return {
        target: { cell: prevRace.cell, type: pu.type, d: route.d },
        untilFrame: prevRace.untilFrame,
      }
    }
  }

  // ② 新竞速：守家敌精确击毁基地耗时 > 赶路拾取耗时（严格小于），且道具在到达前不过期。
  const kill = enemyDefendKillTicks(world, raceTanks)
  if (!Number.isFinite(kill) || kill <= 0) return null
  let best: PickupTarget | null = null
  let bestTicks = Infinity
  let bestD = Infinity
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive || !DEFEND_VALUE_PICKUPS.has(pu.type)) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const route = bestPickupRoute(world, player, col, row)
    if (!route) continue
    const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS)
    if (route.ticks >= lifeTicks) continue
    if (route.ticks >= kill) continue
    const better =
      route.ticks < bestTicks ||
      (route.ticks === bestTicks && (route.d < bestD || (route.d === bestD && pu.id < bestId)))
    if (!better) continue
    bestTicks = route.ticks
    bestD = route.d
    bestId = pu.id
    best = { cell: route.cell, type: pu.type, d: route.d }
  }
  if (best === null) return null
  const commitTicks = Math.ceil(bestTicks * 1.15) + 15
  return { target: best, untilFrame: world.frame + commitTicks }
}

function safePickupOfTypes(
  world: World,
  player: Tank,
  wanted: (type: string) => boolean,
  high: (type: string) => boolean,
  radius: number,
  walkMax: number,
): PickupTarget | null {
  if (radius <= 0) return null
  const pc = centerCell(player)
  let any = false
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive || !wanted(pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    if (Math.abs(col - pc.col) + Math.abs(row - pc.row) <= radius) {
      any = true
      break
    }
  }
  if (!any) return null
  const maxWalk = Math.max(1, walkMax)
  const walk = walkDistField(world.tileMap, tankCell(player), maxWalk + 1)
  let best: PickupTarget | null = null
  let bestD = Infinity
  let bestHigh = false
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive || !wanted(pu.type)) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const isHigh = high(pu.type)
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    let v = -1
    for (let vi = 0; vi < PICKUP_VERTEX_OFFSETS.length; vi++) {
      const off = PICKUP_VERTEX_OFFSETS[vi]!
      const vc = col + off[0]
      const vr = row + off[1]
      if (vc < 0 || vr < 0 || vc >= GRID - 1 || vr >= GRID - 1) continue
      if (!isPassable(world.tileMap, vc, vr, false, true)) continue
      const wd = walk[vr * 25 + vc]!
      if (wd < 0 || wd > maxWalk) continue
      if (!pathSafeToPickup(world, player, walk, vc, vr)) continue
      v = vr * 25 + vc
      break
    }
    if (v < 0) continue
    const better = d < bestD || (d === bestD && (isHigh !== bestHigh ? isHigh : pu.id < bestId))
    if (!better) continue
    bestD = d
    bestHigh = isHigh
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}

/**
 * 最近的可拾取道具：玩家中心格到道具格曼哈顿 ≤ `radius`（平局取小 id）。
 * 只读、零 RNG；道具格必须能站 2×2 车身（`vertexForCell`）。
 */
/**
 * 顺路拾取：半径更大（`radius`），但要求**绕路代价** ≤ `maxDetour`（曼哈顿多走的格数）。
 * 依据（同世界对比，命尽局）：人类有目标标签的拍里 22% 在捡道具，我们的 8 格半径漏掉大半；
 * 直接放大半径（10 格 = 90 胜）会为了道具离开基地，所以只收「去目标路上顺手」的。
 */
export function nearestPickupOnWay(
  world: World,
  player: Tank,
  radius: number,
  dest: { col: number; row: number },
  maxDetour: number,
): PickupTarget | null {
  if (radius <= 0 || maxDetour <= 0) return null
  const pc = centerCell(player)
  const direct = Math.abs(dest.col - pc.col) + Math.abs(dest.row - pc.row)
  let best: PickupTarget | null = null
  let bestD = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    const rest = Math.abs(dest.col - col) + Math.abs(dest.row - row)
    const detour = d + rest - direct
    if (detour > maxDetour) continue
    // s36 规则 4：满血不主动绕路捡 repair；仅当它就在最短路上（绕路 ≤ 0）才顺带经过。
    if (!pickupAllowedForTank(player, pu.type) && detour > 0) continue
    if (d < bestD) {
      const v = vertexForCell(world, col, row)
      if (v < 0) continue
      bestD = d
      best = { cell: v, type: pu.type, d }
    }
  }
  return best
}

export function nearestPickup(world: World, player: Tank, radius: number): PickupTarget | null {
  if (radius <= 0) return null
  const pc = centerCell(player)
  let bestId = -1
  let best: PickupTarget | null = null
  let bestD = radius + 1
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    if (d > bestD) continue
    if (d === bestD && bestId >= 0 && pu.id > bestId) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    bestD = d
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}

/**
 * 清场 bonus time 拾取（s36 规则 2026-12-22）：
 * 优先级 `tank ≥ star > guard ≥ frenzy > rewind > sacrifice > others`；同档取更近（平局小 id）。
 * 满血跳过 repair。
 */
export function bonusPickup(world: World, player: Tank, radius = Infinity): PickupTarget | null {
  if (!player.alive || radius <= 0) return null
  const pc = centerCell(player)
  let best: PickupTarget | null = null
  let bestRank = Infinity
  let bestD = Infinity
  let bestId = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    if (!pickupAllowedForTank(player, pu.type)) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    const rank = bonusPickupRank(pu.type)
    const better =
      rank < bestRank || (rank === bestRank && (d < bestD || (d === bestD && pu.id < bestId)))
    if (!better) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    bestRank = rank
    bestD = d
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}

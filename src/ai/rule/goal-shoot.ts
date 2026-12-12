/**
 * goal-shoot.ts — SHOOT 目标（「站定狙击」与「狙击位」）的全部规则（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * 用户口径（2026-12-12，三段）：
 *   · SHOOT 没有距离限制，目标随时切换——「开火冷却就绪后第一个进入火线的敌人」；多个敌人近乎同时
 *     进入火线时按价值选：**最可能威胁基地 > 能掉落道具 > 残血 > 其它**。
 *   · `shootMode='spot'`（缺省）时**目标不是一个敌人，而是一个狙击位**：观察哪辆车即将进/停在火线上，
 *     预判开火，打到就是赚到；开火由执行器 SHOOT 分支自己扫四向。
 *   · 对枪有优势才站定：`power` 车 / 目标炮口压着玩家 / ≥2 个炮口对着玩家 ⇒ 不站（切 HUNT 或换位）。
 *
 * 纯函数、只读 `World`、零 RNG。所有数值 A/B 记录见 `DECISIONS.md §2026-12-12-auto-goal`。
 */
import { BASE_POS, CELL } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { interceptTickAt, walkDistField } from './aim'
import { cellShootsBase } from './base-threat'
import { vertexForCell } from './freeze'
import { baseInLine, centerCell, tankCell } from './grid'
import { SHOOT_DIRS, cellCanHit, dBaseOf, northLaneClear } from './goal-geom'
import { laneAhead } from './seal'
import { enemyLaneCovers } from './threat'

/**
 * SHOOT「近乎同时进入火线」的窗口（拍）：比最早那一辆晚 ≤ 该值的候选算同时，
 * 改按价值选；更晚的不抢（先到先打）。
 */
const SHOOT_TIE_TICKS = 12

/** 玩家当前所在格（25×25 顶点）。 */
export function pcCell(player: Tank): number {
  const c = centerCell(player)
  return c.row * 25 + c.col
}

/**
 * 这一辆现在是否在玩家的火线上、几拍后命中（无距离限制）。无解 / 先撞墙 ⇒ -1。
 * 用 `interceptTickAt` 的动目标口径（敌人按当前速度外推），不是「格对齐」几何。
 */
export function shootTickAt(world: World, player: Tank, t: Tank): number {
  const px = player.x + player.w / 2
  const py = player.y + player.h / 2
  let best = -1
  for (let i = 0; i < SHOOT_DIRS.length; i++) {
    const dir = SHOOT_DIRS[i]!
    // 朝基地的那一枪不在这条规则里（拆家是 HUNT/DEFEND 的事）。
    if (baseInLine(world, player, dir)) continue
    const tick = interceptTickAt(world, px, py, player.bulletSpeed, t, dir, false)
    if (tick < 0) continue
    if (best < 0 || tick < best) best = tick
  }
  return best
}

/** SHOOT 目标价值（用户口径，越小越优先）：0 最可能威胁基地 · 1 能掉落道具 · 2 残血 · 3 其它。 */
export function shootValue(world: World, t: Tank): number {
  const c = centerCell(t)
  if (cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base' || dBaseOf(t) <= 8)
    return 0
  if (t.bonus) return 1
  if (t.hp <= 150) return 2
  return 3
}

/**
 * 对枪有优势吗（用户 2026-12-12 口径）：`power` 车不打、目标炮口压着玩家不打、
 * 两个以上炮口对着玩家不打——这三种情况站定就是挨打，应该切 HUNT。
 */
export function duelAdvantage(
  world: World,
  player: Tank,
  t: Tank,
  tanks: readonly Tank[],
): boolean {
  if (t.kind === 'power') return false
  const pc = centerCell(player)
  if (enemyLaneCovers(world, t, pc)) return false
  let muzzles = 0
  for (let i = 0; i < tanks.length; i++) {
    const o = tanks[i]!
    if (o === player || !o.alive || o.allegiance !== 'enemy' || (o.spawnTimer ?? 0) > 0) continue
    if (enemyLaneCovers(world, o, pc)) muzzles += 1
  }
  // 0 个炮口指着我才站定（人类 SHOOT 站位 87–96% 不在任何敌车炮口射线上；允许 1 个炮口
  // 的「互射」在整局面板上实测掉胜率：站定挨打的代价 > 多打一枪）。
  return muzzles === 0
}

/**
 * SHOOT 目标（`shootMode='enemy'` 臂）：**第一个进入火线的敌人**，多个近乎同时进入时按价值选
 * （基地威胁 > 道具 > 残血 > 其它）。无距离限制、零 RNG、只读；没有可打的车 ⇒ null（退回 HUNT）。
 */
export function pickShootTarget(world: World, player: Tank, tanks: readonly Tank[]): Tank | null {
  // ① 最早能打中的那一拍（= 第一个进入火线）。
  let first = -1
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!duelAdvantage(world, player, t, tanks)) continue
    const tick = shootTickAt(world, player, t)
    if (tick < 0) continue
    if (first < 0 || tick < first) first = tick
  }
  if (first < 0) return null
  // ② 窗口内（近乎同时）按价值选；同价值先到先打，再平局取小 id。
  let pick: Tank | null = null
  let pickVal = 99
  let pickTick = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!duelAdvantage(world, player, t, tanks)) continue
    const tick = shootTickAt(world, player, t)
    if (tick < 0 || tick > first + SHOOT_TIE_TICKS) continue
    const val = shootValue(world, t)
    if (
      val < pickVal ||
      (val === pickVal &&
        (tick < pickTick || (tick === pickTick && pick !== null && t.id < pick.id)))
    ) {
      pick = t
      pickVal = val
      pickTick = tick
    }
  }
  return pick
}

/**
 * 火线上有没有「不值得站定对枪」的车（power / 炮口压着玩家 / ≥2 炮口对着玩家）。
 * 有 ⇒ 不站定：换安全狙击位，或切 HUNT（用户口径）。
 */
export function duelBlocked(world: World, player: Tank, tanks: readonly Tank[]): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (shootTickAt(world, player, t) < 0) continue
    if (!duelAdvantage(world, player, t, tanks)) return true
  }
  return false
}

/** 火线上（现在就能命中）有没有任意敌车——不看对枪优势。 */
export function anyInLine(world: World, player: Tank, tanks: readonly Tank[]): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (shootTickAt(world, player, t) >= 0) return true
  }
  return false
}

/**
 * 狙击位的两个口径（用户 2026-12-12）：
 *   · **位置由基地带主导**：不再只在玩家身边找——在「基地区间」（`dBase 6–20`，人类 p50 12–13）里挑，
 *     玩家先去那儿站（人类从出生点走 12–13 格）。
 *   · **开局优先朝北的长射界**：开局段（`world.frame ≤ shootOpening`）必须有一列「从这一格往北打到
 *     地图最北端」的通路（砖/钢/基地挡，水不挡），因为敌人会从北边下来、在这条线上暴露。
 *   · **可以在敌车火线上**（用户更正）：不再把「在炮口射线上」当硬过滤，改用对枪优势判断——
 *     0 个炮口对着我 = 安全；1 个且那辆车不是 power、我也能从这格打它 = 互射，可以站；≥2 个 = 不站。
 */
const SPOT_BAND_MIN = 6
const SPOT_BAND_MAX = 20
const SPOT_NEAR_MIN = 4
const SPOT_NEAR_MAX = 15
const SPOT_DBASE_TARGET = 13
/** 去狙击位的可走步数上限（BFS 步数；要能从远处走回基地带）。 */
const SHOOT_SPOT_WALK_CAP = 14

/**
 * 站这一格的对枪优势（用户口径）：0 个炮口对着我 ⇒ 安全；1 个且不是 power、且我能从这格打它 ⇒
 * 互射可接受；≥2 个 / power 车 / 打不到它 ⇒ 不站。
 */
function duelOkAtCell(
  world: World,
  player: Tank,
  col: number,
  row: number,
  tanks: readonly Tank[],
): boolean {
  const cell = { col, row }
  let muzzles = 0
  let covering: Tank | null = null
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!enemyLaneCovers(world, t, cell)) continue
    muzzles += 1
    covering = t
  }
  if (muzzles === 0) return true
  if (muzzles > 1) return false
  if (!covering || covering.kind === 'power') return false
  return cellCanHit(world, player, col, row, covering)
}

/**
 * 人类狙击位的读数（185 局 1705 段，2026-12-12）——站位选择的模仿目标：
 *   · **开局第一个 SHOOT 段**（180 局）：离最近敌 p25 6 / p50 10 / p75 15；与最近敌同行/同列 51.7%；
 *     同行/列敌车数 ≥2 只有 6.7%；dBase p50 13；不在敌车炮口射线 96.1%；起点对齐 39.4%；
 *     离出生点 p50 12（96.7% 站到 ≥5 格外）。
 *   · **HUNT→SHOOT 切换**（846 段、跳过 freeze）：离最近敌 p25 4 / p50 7 / p75 11；同行/同列 69.7%；
 *     ≥2 辆 14.8%；dBase p50 12；不在炮口射线 87.1%；起点对齐 58.2%；离出生点 p50 13。
 */
export function pickSnipeSpot(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  opening: boolean,
): { cell: number; hits: number } | null {
  const pc = centerCell(player)
  const bv = player.bulletSpeed
  // 最近敌（人类 94% 的 SHOOT 打的就是这辆）：站位优先对齐它。
  let nearCol = -1
  let nearRow = -1
  let nearD = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < nearD) {
      nearD = d
      nearCol = c.col
      nearRow = c.row
    }
  }
  const walk = walkDistField(world.tileMap, tankCell(player), SHOOT_SPOT_WALK_CAP)
  let bestCell = -1
  let bestHits = 0
  let bestNorth = false
  let bestNearAlign = false
  let bestBand = 0
  let bestBaseGap = Infinity
  let bestWalk = Infinity
  let bestCol = 0
  let bestRow = 0
  // 全图扫「基地带」：位置由基地附近主导，而不是玩家身边。
  for (let row = 1; row <= 23; row++) {
    for (let col = 1; col <= 23; col++) {
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (dBaseCell < SPOT_BAND_MIN || dBaseCell > SPOT_BAND_MAX) continue
      const steps = walk[row * 25 + col]!
      if (steps < 0) continue
      let hits = 0
      let nearestToCell = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        const c = centerCell(t)
        const dc = Math.abs(c.col - col) + Math.abs(c.row - row)
        if (dc < nearestToCell) nearestToCell = dc
        if (c.col === col || c.row === row) hits += 1
      }
      if (hits === 0) continue
      const north = northLaneClear(world, col, row)
      // 开局：必须有朝北的长射界（敌人从北边下来）。
      if (opening && !north) continue
      const nearAlign = nearCol >= 0 && (nearCol === col || nearRow === row)
      const band =
        nearestToCell >= SPOT_NEAR_MIN &&
        nearestToCell <= SPOT_NEAR_MAX &&
        dBaseCell >= SPOT_BAND_MIN + 2 &&
        dBaseCell <= SPOT_BAND_MAX - 2
          ? 1
          : 0
      const baseGap = Math.abs(dBaseCell - SPOT_DBASE_TARGET)
      const better =
        north !== bestNorth
          ? north
          : nearAlign !== bestNearAlign
            ? nearAlign
            : hits !== bestHits
              ? hits > bestHits
              : band !== bestBand
                ? band > bestBand
                : baseGap !== bestBaseGap
                  ? baseGap < bestBaseGap
                  : steps < bestWalk
      if (!better) continue
      if (vertexForCell(world, col, row) < 0) continue
      if (!duelOkAtCell(world, player, col, row, tanks)) continue
      bestCell = row * 25 + col
      bestHits = hits
      bestNorth = north
      bestNearAlign = nearAlign
      bestBand = band
      bestBaseGap = baseGap
      bestWalk = steps
      bestCol = col
      bestRow = row
    }
  }
  if (bestCell < 0) return null
  // 验证：这个位真的能打到至少一辆车（否则是个看着好、实际上被墙堵死的位）。
  const px = bestCol * CELL + CELL / 2
  const py = bestRow * CELL + CELL / 2
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    if (c.col !== bestCol && c.row !== bestRow) continue
    for (let k = 0; k < SHOOT_DIRS.length; k++) {
      if (interceptTickAt(world, px, py, bv, t, SHOOT_DIRS[k]!, true) >= 0) {
        return { cell: bestCell, hits: bestHits }
      }
    }
  }
  return null
}

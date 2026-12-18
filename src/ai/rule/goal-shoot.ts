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
import { shootClassAt } from './lead'
import { BASE_POS, CELL, DIR_VECTORS, GRID, type Direction } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { isPassable } from '../../utils/grid-search'
import { walkDistField } from './core/distance-field'
import { predictHitTickAt } from './shot-model'
import { cellShootsBase } from './base-threat'
import { vertexForCell } from './freeze'
import { baseInLine, centerCell, isShielded, tankCell } from './grid'
import { SHOOT_DIRS, cellCanHit, dBaseOf, northLaneClear } from './goal-geom'
import { laneAhead } from './seal'
import { enemyLaneCovers } from './threat'

/**
 * **基地受威胁压力**（`shootPressureMax` 的判据）：不再用「还剩几辆车」这种代理变量，
 * 直接量「基地现在有多危险」——只看会威胁基地的车：
 *
 *   · `dBase ≤ band` 才计分，权重随距离线性衰减（1 at 1 格 → 1/band at band 格）；
 *   · **已经架到基地射界**（`cellShootsBase` / `laneAhead==='base'`）×3 —— 这一辆随时能拆家；
 *   · 其余车按「朝基地走」×1.5 / 「背离基地」×0.4 区分意图。
 *
 * 用户口径（2026-12-13）：SHOOT 是「基地无威胁、安全位置上的远程狙击」；该不该开段要看
 * 基地压力，不是看剩余敌人数（20 辆时也可能没人压家，3 辆时也可能一辆已经在基地射界）。
 * 纯函数、只读 World、零 RNG。
 */
export function basePressure(world: World, tanks: readonly Tank[], band = 16): number {
  const b = Math.max(1, band)
  let score = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    // 出生闪烁期同样计入基地压力：出生位已能直射基地的车落地就是威胁（与 DEFEND 同口径）。
    if (!t.alive || t.allegiance !== 'enemy') continue
    const d = dBaseOf(t)
    if (d < 1 || d > b) continue
    let w = (b - d + 1) / b
    const c = centerCell(t)
    if (cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base') {
      w *= 3
    } else {
      const v = DIR_VECTORS[t.dir]
      const toward = v.dx * (BASE_POS.col - c.col) + v.dy * (BASE_POS.row - c.row)
      w *= toward > 0 ? 1.5 : 0.4
    }
    score += w
  }
  return score
}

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
 * 用 `shot-model` 的动目标口径（敌人按当前速度外推），不是「格对齐」几何。
 */
export function shootTickAt(world: World, player: Tank, t: Tank): number {
  let best = -1
  for (let i = 0; i < SHOOT_DIRS.length; i++) {
    const dir = SHOOT_DIRS[i]!
    // 朝基地的那一枪不在这条规则里（拆家是 HUNT/DEFEND 的事）。
    if (baseInLine(world, player, dir)) continue
    const tick = predictHitTickAt(
      world,
      player.x,
      player.y,
      player.w,
      player.h,
      player.bulletSpeed,
      t,
      dir,
      false,
    )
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
  // 护盾期（用户口径 2026-12-17）：子弹打不穿盾，不需要躲敌人火线 —— 可以站定交换伤害。
  if (isShielded(player)) return true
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
/**
 * 敌车走一格要多少拍：3.75 格/秒 ÷ 60 拍/秒 ⇒ 16 拍/格（`config/speed.ts` 的 balanced 敌车）。
 * `expectAtCell` 的 `horizon` 是拍，BFS 出来的是格，用这个常量换算。
 */
const SHOOT_WALK_TICKS_PER_CELL = 16

/** BFS 的格数（坦克左上角位置 0..24：2×2 足迹要 col+1 < GRID）。 */
const LANE_BFS_N = 25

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
  // 护盾期不需要躲炮口火线（子弹被盾弹开）。
  if (isShielded(player)) return true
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
 * 一条行/列的可用性（用户口径 2026-12-13「shoot 开始阶段可能要持续开枪清出火线」）：
 *   · `null` = 打不通（钢/基地挡，或砖太远不值得凿）；
 *   · `{ carve: true, cell }` = 只隔着一格**砖**（`cell` 是那块砖的 25×25 顶点）⇒ 先凿开就能打；
 *   · `{ carve: false }` = 一路打到底（水/草/冰不挡弹）。
 * `maxCarve` = 允许凿的距离上限（格）。
 */
export interface LaneUse {
  carve: boolean
  cell: number
}

export function laneUse(
  world: World,
  col: number,
  row: number,
  dir: Direction,
  maxCarve = 4,
): LaneUse | null {
  const v = DIR_VECTORS[dir]
  if (v.dx === 0 && v.dy === 0) return null
  let c = col
  let r = row
  for (let k = 1; k <= 24; k++) {
    c += v.dx
    r += v.dy
    if (c < 0 || r < 0 || c >= GRID || r >= GRID) return null
    const tile = world.tileMap.grid[r]![c]!
    if (tile === 'steel' || tile === 'base') return null
    if (tile === 'brick') {
      if (k > maxCarve) return null
      if (c > 24 || r > 24) return null
      return { carve: true, cell: r * 25 + c }
    }
  }
  return { carve: false, cell: -1 }
}

/**
 * **我的火线格**（用户口径 2026-12-13）：从我这一格起，四个方向直射能打到的**坦克左上角格**。
 *   · 钢/基地 ⇒ 那个方向到此为止（子弹打不穿，敌车站在那里也不在我的火线上）；
 *   · 砖 ⇒ 只隔 `maxCarve` 格内可凿（`allowCarve`），凿开后那一侧仍是我的火线，权重 **0.5**
 *     （开段要先花几发出手，见 `docs/rule-ai.md §SHOOT 定位`）；
 *   · 自身格权重 1（贴脸车）。
 * 返回多源 BFS 的 `dist`（敌车走到最近火线格要走几格，-1 = 走不到）与每格权重 `w`。
 */
function laneWalkDist(
  world: World,
  col: number,
  row: number,
  allowCarve: boolean,
  maxCarve: number,
): { dist: Int16Array; w: Float32Array } {
  const n = LANE_BFS_N
  const dist = new Int16Array(n * n).fill(-1)
  const w = new Float32Array(n * n)
  const q: number[] = []
  const seed = (c: number, r: number, weight: number): void => {
    if (c < 0 || r < 0 || c >= n || r >= n) return
    const i = r * n + c
    if (dist[i] === 0) {
      if (weight > w[i]!) w[i] = weight
      return
    }
    dist[i] = 0
    w[i] = weight
    q.push(i)
  }
  seed(col, row, 1)
  const grid = world.tileMap.grid
  for (let d = 0; d < SHOOT_DIRS.length; d++) {
    const v = DIR_VECTORS[SHOOT_DIRS[d]!]
    let carved = false
    for (let k = 1; k <= 24; k++) {
      const c = col + v.dx * k
      const r = row + v.dy * k
      if (c < 0 || r < 0 || c >= GRID || r >= GRID) break
      const tile = grid[r]![c]!
      if (tile === 'steel' || tile === 'base') break
      if (tile === 'brick') {
        if (!allowCarve || k > maxCarve) break
        carved = true
      }
      seed(c, r, carved ? 0.5 : 1)
    }
  }
  // 多源 BFS：敌车按 4 邻域走，砖/钢/水/基地挡（与 `isPassable` 的坦克足迹同口径）。
  for (let head = 0; head < q.length; head++) {
    const idx = q[head]!
    const d = dist[idx]!
    const c = idx % n
    const r = (idx / n) | 0
    for (let k = 0; k < 4; k++) {
      const v = DIR_VECTORS[SHOOT_DIRS[k]!]
      const nc = c + v.dx
      const nr = r + v.dy
      if (nc < 0 || nr < 0 || nc >= n || nr >= n) continue
      const ni = nr * n + nc
      if (dist[ni] >= 0) continue
      if (!isPassable(world.tileMap, nc, nr, false)) continue
      dist[ni] = d + 1
      w[ni] = w[idx]!
      q.push(ni)
    }
  }
  return { dist, w }
}

/**
 * **未来 `horizon` 拍这一格的火线会进多少敌车**（用户口径 2026-12-13：换位要看预期，不是发呆计时）。
 *
 * 口径（用户两次纠正后的版本）：
 *   · **不数直线距离，数敌车「走进我的火线」要走的格数**：`laneWalkDist` 的多源 BFS 从我的
 *     火线格出发，砖/钢/水都按敌车的实际路径算（曼哈顿距离会把「隔一堵钢墙的 3 格」算成能来）；
 *   · 走 ≤ `horizon` 拍（÷ `SHOOT_WALK_TICKS_PER_CELL` 拍/格）能进火线 = 计 1 辆；只隔着砖的
 *     火线格按 **0.5** 折算（开段要先凿开）；
 *   · 现在就能打中（`shot-model` 有解）= 1.0（量的是「马上能开火」的机会，不是距离）；
 *   · **只数还在我外侧的车**（用户 2026-12-13 更正：「『之间』就相当于已经绕过了我」）：一辆车如果
 *     已经比我更靠近基地，它是在往里打，应该走 DEFEND/HUNT，不会再「走进我的火线」让我狙击——
 *     把它算进预期会让 AI 对着一个正在拆家的方向站桩。
 * 「超过窗口才到」的车不计：换位判据是「这个位接下来还有没有仗打」，不是「整局还有没有车」。
 */
export function expectAtCell(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  col: number,
  row: number,
  horizon = 40,
  allowCarve = true,
): number {
  const bv = player.bulletSpeed
  const { dist, w } = laneWalkDist(world, col, row, allowCarve, 4)
  const maxCells = Math.floor(horizon / SHOOT_WALK_TICKS_PER_CELL)
  const pd = dBaseOf(player)
  let score = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    // 现在就能打中：满权。
    let hitNow = false
    for (let k = 0; k < SHOOT_DIRS.length; k++) {
      if (
        predictHitTickAt(
          world,
          col * CELL,
          row * CELL,
          player.w,
          player.h,
          bv,
          t,
          SHOOT_DIRS[k]!,
          true,
        ) >= 0
      ) {
        hitNow = true
        break
      }
    }
    if (hitNow) {
      score += 1
      continue
    }
    // 冰冻期敌人原地不动：不在当前火线上的车不会「走进火线」（g151/g185 冰期 SHOOT 站桩
    // 289/277 拍 0 枪就是把这批静止车算成了未来进线）。
    if (world.freezeTimer > 0) continue
    // 已经绕过我（比我更靠近基地）：那一辆归 DEFEND/HUNT，不算「会进我火线」。
    if (dBaseOf(t) < pd) continue
    const tc = tankCell(t)
    if (tc.col < 0 || tc.row < 0 || tc.col >= LANE_BFS_N || tc.row >= LANE_BFS_N) continue
    const idx = tc.row * LANE_BFS_N + tc.col
    const d = dist[idx]!
    if (d < 0 || d > maxCells) continue
    score += w[idx]!
  }
  return score
}

/**
 * **段尾小挪的候选位：按「收益率」比较，不是按格子数拍脑袋**（用户口径 2026-12-13）。
 *
 * 人类实测（x202 201 局，`tmp/human-stance-move.ts`）：段结束后 100% 会动，首次换格 p50 **6 拍**，
 * 位移 p50 **3 格** / p90 8 / p95 11，**78% 边走边开火**；下一段站位距旧位 p50 4 / p90 12。
 * 所以「≤4 格」是拍脑袋——真正的约束是**时间预算**：走过去 t1 拍不开火，t1 太长就不值。
 *
 * 收益率口径（用户要求的两项比较）：
 *   · 原地站满 `T` 拍：`stayYield = expectAtCell(A, T)`（含「现在就能打」的 1.0 权重）；
 *   · 走过去再打：`moveYield = expectAtCell(B, T − t1)`，`t1 = 走格数 × 每格拍数`
 *     （每格拍数 = `CELL / player.speed`，与执行器 `walkTicks` 同口径）。
 * 只有 `moveYield ≥ stayYield + margin` 且 `t1 ≤ T − minShootTicks`（到地方至少还能打 1.5 秒）才挪；
 * 并列取 t1 更小的。**不设固定半径**：`maxD` 只用来截 BFS，真正的门是时间预算。
 */
export function pickHopCellEV(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  fromCell: number,
  maxD: number,
  maxBase: number,
  T: number,
  stayYield: number,
  margin: number,
  minShootTicks: number,
): number {
  const fc = fromCell % 25
  const fr = (fromCell / 25) | 0
  if (fc < 0 || fr < 0 || fc >= 25 || fr >= 25) return -1
  const ticksPerCell = CELL / Math.max(0.5, player.speed)
  const dist = walkDistField(world.tileMap, { col: fc, row: fr }, maxD)
  let best = -1
  let bestYield = -1
  let bestT1 = Infinity
  for (let r = 0; r < 25; r++) {
    for (let c = 0; c < 25; c++) {
      const d = dist[r * 25 + c]!
      if (d < 1 || d > maxD) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      if (Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row) > maxBase) continue
      const t1 = d * ticksPerCell
      if (t1 > T - minShootTicks) continue
      const cell = { col: c, row: r }
      let covered = false
      for (let i = 0; i < tanks.length; i++) {
        const e = tanks[i]!
        if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
        if (enemyLaneCovers(world, e, cell)) {
          covered = true
          break
        }
      }
      if (covered) continue
      const moveYield = expectAtCell(world, player, tanks, c, r, T - t1)
      // 必须**严格**更好，且新位真有仗打（0 > 0 不算收益，否则空旷局会在空格之间瞎挪）。
      if (moveYield <= 0 || moveYield <= stayYield + margin) continue
      if (moveYield > bestYield || (moveYield === bestYield && t1 < bestT1)) {
        bestYield = moveYield
        bestT1 = t1
        best = r * 25 + c
      }
    }
  }
  return best
}

/**
 * **选位器**（用户口径 2026-12-15）：不看人类选的格，也不记忆上一段格；用当前世界几何
 * 计算最佳据守格：
 *   · 敌人出生点：火线沿着可走地图到各出生点的距离（`walkDistField`），靠近出生点/走廊加分；
 *   · 敌人分布重心：火线到当前存活敌车分布重心 + 每辆敌车到火线的距离（越近越高）；
 *   · 火线覆盖区域：四向射线（钢/基地挡、≤4 格砖可凿折半）的面积与开敞车道数；
 *   · **预测火线覆盖（2026-12-15 修正）**：不再只看当前是否直射敌车（敌车会走，走过去再开火
 *     子弹飞到时人可能已不在）。按「玩家走到候选格的拍数 + 子弹飞到该格的拍数」算 N ticks 后
 *     敌车可达站位（BFS 走格），只有可达站位落在候选格无遮挡火线上才计分（`shootPickNowW`），
 *     并随敌车需走的拍数衰减；四向可用车道数 `usableDirs`（`shootPickLaneW`）单独计分；
 *   · 安全性：不允许 ≥2 个炮口压着 / power 压着，单炮口须能互射；近敌风险扣分；
 *   · 移动成本：`walk` 步数扣分，避免舍近求远。
 * 纯函数、只读 World、零 RNG；返回 25×25 顶点格号 `r*25+c`，无合格格返回 -1。
 */
interface StanceContext {
  enemyRefs: Tank[]
  ex: Int16Array
  ey: Int16Array
  enemyWalk: Int16Array[]
  nEnemy: number
  cx: number
  cy: number
  spawnFields: Int16Array[]
  mark: Uint32Array
  light: Float32Array
  stamp: number
  seeds: number[]
  stepW: number
  northW: number
  baseW: number
  forwardW: number
  nearW: number
  nowW: number
  laneW: number
  gateW: number
  futureW: number
  muzAllow: number
}

function buildStanceContext(
  world: World,
  tanks: readonly Tank[],
  stepW = 1.6,
  northW = 1.0,
  baseW = 0.8,
  forwardW = 1.5,
  nearW = 1.8,
  nowW = 0,
  laneW = 0,
  gateW = 0.2,
  futureW = 1,
  muzAllow = 0,
): StanceContext {
  const enemyRefs: Tank[] = []
  const ex = new Int16Array(16)
  const ey = new Int16Array(16)
  const enemyWalk: Int16Array[] = []
  let sx = 0
  let sy = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const tc = tankCell(t)
    const k = enemyRefs.length
    if (k >= ex.length) break
    enemyRefs.push(t)
    ex[k] = tc.col
    ey[k] = tc.row
    enemyWalk.push(walkDistField(world.tileMap, tc, 24))
    sx += tc.col
    sy += tc.row
  }
  const spawnFields: Int16Array[] = []
  const spawnCols: number[] = []
  const spawnRows: number[] = []
  const spawnPoints = world.enemySpawnPoints
  for (let i = 0; i < spawnPoints.length; i++) {
    const sp = spawnPoints[i]!
    const c = Math.floor(sp.x / CELL)
    const r = Math.floor(sp.y / CELL)
    if (!isPassable(world.tileMap, c, r, false)) continue
    spawnCols.push(c)
    spawnRows.push(r)
    spawnFields.push(walkDistField(world.tileMap, { col: c, row: r }, 24))
  }
  if (spawnCols.length === 0) {
    // 出生点被地形挡时仍保留其位置（生成系统会跳过；候选评分给弱引导）。
    for (let i = 0; i < spawnPoints.length; i++) {
      const sp = spawnPoints[i]!
      const c = Math.floor(sp.x / CELL)
      const r = Math.floor(sp.y / CELL)
      spawnCols.push(c)
      spawnRows.push(r)
      spawnFields.push(walkDistField(world.tileMap, { col: c, row: r }, 24))
    }
  }
  let cx = BASE_POS.col
  let cy = BASE_POS.row
  if (enemyRefs.length > 0) {
    cx = sx / enemyRefs.length
    cy = sy / enemyRefs.length
  } else if (spawnCols.length > 0) {
    let tx = 0
    let ty = 0
    for (let i = 0; i < spawnCols.length; i++) {
      tx += spawnCols[i]!
      ty += spawnRows[i]!
    }
    cx = tx / spawnCols.length
    cy = ty / spawnCols.length
  }
  return {
    enemyRefs,
    ex,
    ey,
    enemyWalk,
    nEnemy: enemyRefs.length,
    cx,
    cy,
    spawnFields,
    mark: new Uint32Array(625),
    light: new Float32Array(625),
    stamp: 0,
    seeds: [],
    stepW,
    northW,
    baseW,
    forwardW,
    nearW,
    nowW,
    laneW,
    gateW,
    futureW,
    muzAllow,
  }
}

/**
 * 预测火线覆盖（用户 2026-12-15）：按「玩家走 `steps` 格 + 子弹飞到射线第 k 格」的时间，
 * 数敌车沿地图 BFS 在该时间内能否把 **2×2 车体** 挪到候选格四向无遮挡火线上。
 *
 * 车体占 2×2 格：敌车左上角落在 `(cc-1|cc, rr-1|rr)` 任一格时，车体都覆盖射线格 `(cc, rr)`。
 * 旧实现只取 `field[cc,rr]`（要求左上角正踩射线格），把实际已同线/擦线的车多算 1–2 拍，
 * 导致 `ed=1` 的权重从 1 掉到 0.2、`ed=2` 掉到 0.11，被硬门误杀（380 段人类切入快照上
 * `pickStanceCell` 无解 199 段，而旧 `nowHits` 口径无解仅 7 段）。
 *
 * 权重：当前车体已压在线上（ed=0）为 1；需走 ed 格为 1 / (1 + 4·ed)。
 */
function futureCoverageAt(
  world: World,
  player: Tank,
  ctx: StanceContext,
  col: number,
  row: number,
  steps: number,
): { futureHits: number; maxHitW: number; nowHits: number } {
  let futureHits = 0
  let maxHitW = 0
  let nowHits = 0
  if (ctx.nEnemy === 0) return { futureHits, maxHitW, nowHits }
  const grid = world.tileMap.grid
  const blockedTile = (t: string): boolean => t === 'brick' || t === 'steel' || t === 'base'
  const walkTicks = (steps * CELL) / Math.max(0.25, player.speed)
  const bulletSpeed = Math.max(0.5, player.bulletSpeed)
  for (let i = 0; i < ctx.nEnemy; i++) {
    const field = ctx.enemyWalk[i]
    if (!field) continue
    const eTicksPerCell = CELL / Math.max(0.25, ctx.enemyRefs[i]!.speed)
    let bestW = 0
    for (let d = 0; d < SHOOT_DIRS.length; d++) {
      const v = DIR_VECTORS[SHOOT_DIRS[d]!]
      for (let k = 1; k <= 24; k++) {
        const cc = col + v.dx * k
        const rr = row + v.dy * k
        if (cc < 0 || rr < 0 || cc >= GRID || rr >= GRID) break
        if (blockedTile(grid[rr]![cc]!)) break
        // 敌车 2×2 车体覆盖射线格 (cc, rr)：左上角可以是 (cc|cc-1, rr|rr-1)。
        let ed = 99
        for (let dy = 0; dy >= -1; dy--) {
          const tr = rr + dy
          if (tr < 0 || tr >= 25) continue
          for (let dx = 0; dx >= -1; dx--) {
            const tc = cc + dx
            if (tc < 0 || tc >= 25) continue
            const f = field[tr * 25 + tc]!
            if (f >= 0 && f < ed) ed = f
          }
        }
        if (ed === 99) continue
        const travel = walkTicks + (k * CELL) / bulletSpeed
        if (ed * eTicksPerCell > travel) continue
        const w = ed === 0 ? 1 : 1 / (1 + 4 * ed)
        if (w > bestW) bestW = w
      }
    }
    futureHits += bestW
    if (bestW > maxHitW) maxHitW = bestW
    if (bestW === 1) nowHits += 1
  }
  return { futureHits, maxHitW, nowHits }
}

/** 选位器之外（目标层续约 / 评估）复用同一预测口径：当前格（或走 `steps` 格后）的覆盖。 */
export function predictCoverageAt(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  col: number,
  row: number,
  steps = 0,
): { futureHits: number; maxHitW: number; nowHits: number } {
  const ctx = buildStanceContext(world, tanks, 1.6, 1.0, 0.8, 0, 1.2, 2.0, 0, 0.2, 1)
  return futureCoverageAt(world, player, ctx, col, row, steps)
}

/** 给单个候选格打分（ctx 复用 scratch；纯函数语义，只改 ctx 的临时数组）。 */
function stanceCandidateScore(
  world: World,
  player: Tank,
  ctx: StanceContext,
  col: number,
  row: number,
  steps: number,
): number {
  const mark = ctx.mark
  const light = ctx.light
  const seeds = ctx.seeds
  ctx.stamp += 1
  if (ctx.stamp >= 0x7fffffff) {
    mark.fill(0)
    ctx.stamp = 1
  }
  const stamp = ctx.stamp
  seeds.length = 0
  let fireArea = 0
  const add = (cc: number, rr: number, w: number): void => {
    const idx = rr * 25 + cc
    if (mark[idx] !== stamp) {
      mark[idx] = stamp
      light[idx] = w
      seeds.push(idx)
      fireArea += w
    } else if (w > light[idx]!) {
      fireArea += w - light[idx]!
      light[idx] = w
    }
  }
  add(col, row, 1)
  let openLanes = 0
  const grid = world.tileMap.grid
  for (let d = 0; d < SHOOT_DIRS.length; d++) {
    const v = DIR_VECTORS[SHOOT_DIRS[d]!]
    let carved = false
    let laneOpen = true
    for (let k = 1; k <= 24; k++) {
      const cc = col + v.dx * k
      const rr = row + v.dy * k
      if (cc < 0 || rr < 0 || cc >= GRID || rr >= GRID) break
      const tile = grid[rr]![cc]!
      if (tile === 'steel' || tile === 'base') {
        laneOpen = false
        break
      }
      if (tile === 'brick') {
        laneOpen = false
        if (k > 4) break
        carved = true
      }
      add(cc, rr, carved ? 0.5 : 1)
    }
    if (laneOpen) openLanes += 1
  }
  let eCov = 0
  let near = 99
  let muz = 0
  let covering: Tank | null = null
  for (let i = 0; i < ctx.nEnemy; i++) {
    const ec = ctx.ex[i]!
    const er = ctx.ey[i]!
    const de = Math.abs(ec - col) + Math.abs(er - row)
    if (de < near) near = de
    let dmin = 99
    for (let s = 0; s < seeds.length; s++) {
      const si = seeds[s]!
      const sc = si % 25
      const sr = (si / 25) | 0
      const dd = Math.abs(sc - ec) + Math.abs(sr - er)
      if (dd < dmin) dmin = dd
    }
    if (dmin < 8) eCov += (8 - dmin) / 8
    const e = ctx.enemyRefs[i]!
    if (!isShielded(player) && enemyLaneCovers(world, e, { col, row })) {
      muz += 1
      covering = e
    }
  }
  if (ctx.muzAllow === 0) {
    if (muz > 1) return -Infinity
    if (
      muz === 1 &&
      (!covering || covering.kind === 'power' || !cellCanHit(world, player, col, row, covering))
    ) {
      return -Infinity
    }
  } else if (muz > ctx.muzAllow) {
    return -Infinity
  }
  let cenMin = 99
  for (let s = 0; s < seeds.length; s++) {
    const si = seeds[s]!
    const sc = si % 25
    const sr = (si / 25) | 0
    const d = Math.abs(sc - ctx.cx) + Math.abs(sr - ctx.cy)
    if (d < cenMin) cenMin = d
  }
  const cenAlign = 1 / (1 + cenMin)
  let spawnCov = 0
  for (let sp = 0; sp < ctx.spawnFields.length; sp++) {
    const f = ctx.spawnFields[sp]!
    let minD = 99
    for (let s = 0; s < seeds.length; s++) {
      const d = f[seeds[s]!]!
      if (d >= 0 && d < minD) minD = d
    }
    if (minD <= 12) spawnCov += (13 - minD) / 13
  }
  // 预测火线覆盖（用户 2026-12-15 修正）：旧判据只看「现在」是否同行/同列无遮挡，
  // 但玩家要走 `steps` 格、开火后子弹还要飞 k 格才到，敌车早就不在原格位了。
  // 口径统一在 `futureCoverageAt`（含 2×2 车体占位修正），这里只做硬门与打分。
  const { futureHits, maxHitW, nowHits } = futureCoverageAt(world, player, ctx, col, row, steps)
  if (ctx.nowW > 0 && maxHitW < ctx.gateW) return -Infinity
  let usableDirs = 0
  if (ctx.laneW !== 0) {
    for (let d = 0; d < SHOOT_DIRS.length; d++) {
      if (laneUse(world, col, row, SHOOT_DIRS[d]!, 4) !== null) usableDirs += 1
    }
  }
  const north = northLaneClear(world, col, row) ? 1 : 0
  const closeRisk = near < 4 ? (4 - near) / (1 + eCov) : 0
  let forward = 0
  const pcNow = tankCell(player)
  if (ctx.forwardW !== 0) {
    const pv = DIR_VECTORS[player.dir]
    if (col === pcNow.col + pv.dx && row === pcNow.row + pv.dy) forward = 1
  }
  let nearNow = 99
  if (ctx.nearW !== 0) {
    for (let i = 0; i < ctx.nEnemy; i++) {
      const d = Math.abs(ctx.ex[i]! - pcNow.col) + Math.abs(ctx.ey[i]! - pcNow.row)
      if (d < nearNow) nearNow = d
    }
  }
  return (
    0.15 * openLanes +
    ctx.northW * north +
    0.05 * spawnCov +
    0.05 * cenAlign +
    0.1 * eCov +
    0.045 * fireArea +
    ctx.baseW * (Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)) +
    ctx.forwardW * forward +
    ctx.nearW * (nearNow - near) -
    ctx.stepW * steps -
    2.5 * muz -
    0.35 * closeRisk +
    ctx.nowW * (nowHits + ctx.futureW * futureHits) +
    ctx.laneW * usableDirs
  )
}

/** 当前据守格的多因素分数（续段兜底：expect 低时仍按几何判断是否值得站）。 */
export function stanceCellScoreAt(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  col: number,
  row: number,
): number {
  if (col < 0 || row < 0 || col >= 25 || row >= 25) return -Infinity
  if (!isPassable(world.tileMap, col, row, false)) return -Infinity
  const ctx = buildStanceContext(world, tanks)
  return stanceCandidateScore(world, player, ctx, col, row, 0)
}

export function pickStanceCell(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  maxWalk: number,
  maxBase: number,
  _horizon: number,
  minScore: number,
  stepW = 1.6,
  northW = 1.0,
  baseW = 0.8,
  forwardW = 1.5,
  nearW = 1.8,
  preferCurrent = false,
  nowW = 0,
  laneW = 0,
  gateW = 0.2,
  futureW = 1,
  muzAllow = 0,
): number {
  const from = tankCell(player)
  const walk = walkDistField(world.tileMap, from, Math.max(1, maxWalk))
  const ctx = buildStanceContext(
    world,
    tanks,
    stepW,
    northW,
    baseW,
    forwardW,
    nearW,
    nowW,
    laneW,
    gateW,
    futureW,
    muzAllow,
  )
  // 已在合格据守格上 ⇒ 原地选它（人类 SHOOT 段 91% 一格不动；邻格分差不足以换位）。
  if (preferCurrent) {
    const dbFrom = Math.abs(from.col - BASE_POS.col) + Math.abs(from.row - BASE_POS.row)
    if (dbFrom <= maxBase && isPassable(world.tileMap, from.col, from.row, false)) {
      const score = stanceCandidateScore(world, player, ctx, from.col, from.row, 0)
      if (score >= minScore) return from.row * 25 + from.col
    }
  }
  let best = -1
  let bestScore = -Infinity
  let bestSteps = Infinity
  for (let r = 0; r < 25; r++) {
    for (let c = 0; c < 25; c++) {
      const steps = walk[r * 25 + c]!
      if (steps < 0 || steps > maxWalk) continue
      const db = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
      if (db > maxBase) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      const score = stanceCandidateScore(world, player, ctx, c, r, steps)
      if (!(score >= minScore)) continue
      if (
        score > bestScore ||
        (score === bestScore && (steps < bestSteps || (steps === bestSteps && r * 25 + c < best)))
      ) {
        bestScore = score
        bestSteps = steps
        best = r * 25 + c
      }
    }
  }
  return best
}

/**
 * **拦截位**（用户口径 2026-12-13「按敌人→基地走廊选位」）：不选「预期最高的格」，
 * 选**站在敌车回基地的走廊上、且这条走廊我能打穿**的格。
 *
 * 判据（全部是几何，不是打分玄学）：
 *   · 候选格在玩家 `maxWalk` 步内、2×2 可站、`dBase ∈ [6, maxBase]`、不在任何敌车炮口射线上；
 *   · 对四个方向各看一次「车道是否可用」（`laneUse` 非空：通，或只隔 ≤4 格砖）；
 *   · 车道带（2 格宽、2–16 格远）里数**朝基地走的外侧敌车**（`dBase(敌) > dBase(格)`）；
 *   · 分 = Σ (1 + (16 − 距离)/16) × (1 通 / 0.6 隔砖)；**至少要有一辆**，否则不算拦截位。
 * 返回 `{ cell, hits }`；`hits` = 覆盖到的外侧来车数（供出段判据用）。
 */
export interface InterceptSpot {
  cell: number
  hits: number
}

export function pickInterceptSpot(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  maxWalk: number,
  maxBase: number,
  maxEnemyDist = 16,
  outerOnly = false,
): InterceptSpot | null {
  const from = tankCell(player)
  const walk = walkDistField(world.tileMap, from, Math.max(1, maxWalk))
  let best: InterceptSpot | null = null
  let bestScore = 0
  let bestWalk = Infinity
  for (let r = 0; r < 25; r++) {
    for (let c = 0; c < 25; c++) {
      const steps = walk[r * 25 + c]!
      if (steps < 0 || steps > maxWalk) continue
      const dbCell = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
      if (dbCell < 6 || dbCell > maxBase) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      let muzzled = false
      if (!isShielded(player)) {
        for (let i = 0; i < tanks.length; i++) {
          const e = tanks[i]!
          if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
          if (enemyLaneCovers(world, e, { col: c, row: r })) {
            muzzled = true
            break
          }
        }
      }
      if (muzzled) continue
      let score = 0
      let hits = 0
      for (let d = 0; d < SHOOT_DIRS.length; d++) {
        const dir = SHOOT_DIRS[d]!
        // 用 `shootClassAt`（通 / 只隔砖 / 被钢挡）而不是 `laneUse`（只认 4 格内的单砖）：
        // 人类站的走廊很多是「隔一排砖」的，`laneUse` 会把它们全判成不可用。
        const cls = shootClassAt(world, c * CELL + CELL / 2, r * CELL + CELL / 2, dir)
        // 被钢/基地挡死的方向不算火线（g3 0:15：钢墙后打不到人）。
        if (cls === 'blocked') continue
        const v = DIR_VECTORS[dir]
        // 通的车道远优于「隔砖」：人类站的位 56% 拍有车在带里、且枪能直接打过去。
        const weight = cls === 'carve' ? 0.2 : 1
        for (let i = 0; i < tanks.length; i++) {
          const e = tanks[i]!
          if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
          const ec = centerCell(e)
          const along = v.dx !== 0 ? (ec.col - c) * v.dx : (ec.row - r) * v.dy
          const across = v.dx !== 0 ? ec.row - r : ec.col - c
          if (along < 4 || along > maxEnemyDist) continue
          if (across < -1 || across > 1) continue
          // 「外侧」车（比我更远离基地）权重大：拦截位的本质是**站在敌人回基地的走廊上**；
          // 已经绕过我的车只给 0.3（打了也救不了基地）。`outerOnly` 保留成硬过滤做 A/B。
          const outer = dBaseOf(e) > dbCell
          if (outerOnly && !outer) continue
          // 距离 4–12 格最值钱（人类开段时最近敌 p50 ~10），更近/更远都衰减。
          const band = along >= 4 && along <= 12 ? 1 : 0.5
          score += (1 + (maxEnemyDist - along) / maxEnemyDist) * weight * band * (outer ? 1 : 0.3)
          hits += 1
        }
      }
      if (hits === 0) continue
      if (score > bestScore || (score === bestScore && steps < bestWalk)) {
        bestScore = score
        bestWalk = steps
        best = { cell: r * 25 + c, hits }
      }
    }
  }
  return best
}

/** 当前位置「外侧来车覆盖数」（出段判据：走廊空了就走）。 */
export function interceptHitsAt(
  world: World,
  _player: Tank,
  tanks: readonly Tank[],
  cell: number,
  maxEnemyDist = 16,
  outerOnly = false,
): number {
  const c = cell % 25
  const r = (cell / 25) | 0
  const dbCell = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
  let hits = 0
  for (let d = 0; d < SHOOT_DIRS.length; d++) {
    const dir = SHOOT_DIRS[d]!
    shootClassAt(world, c * CELL + CELL / 2, r * CELL + CELL / 2, dir)
    const v = DIR_VECTORS[dir]
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
      const ec = centerCell(e)
      const along = v.dx !== 0 ? (ec.col - c) * v.dx : (ec.row - r) * v.dy
      const across = v.dx !== 0 ? ec.row - r : ec.col - c
      if (along < 2 || along > maxEnemyDist) continue
      if (across < -1 || across > 1) continue
      if (outerOnly && dBaseOf(e) <= dbCell) continue
      hits += 1
    }
  }
  return hits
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
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    if (c.col !== bestCol && c.row !== bestRow) continue
    for (let k = 0; k < SHOOT_DIRS.length; k++) {
      if (
        predictHitTickAt(
          world,
          bestCol * CELL,
          bestRow * CELL,
          player.w,
          player.h,
          bv,
          t,
          SHOOT_DIRS[k]!,
          true,
        ) >= 0
      ) {
        return { cell: bestCell, hits: bestHits }
      }
    }
  }
  return null
}

/**
 * **压着我的炮口里，有几门我当场回不了击**（用户口径 2026-12-13「对枪」）。
 *
 * 旧的 `duelAdvantage` 要求「0 个炮口对着我」才站——但在狙击位上，正对着我的那辆敌车
 * 往往正是我要打的那辆：两发炮弹在中间对撞（引擎里子弹相撞互消），这不是挨打，**是对枪**。
 * 人类的 SHOOT 段里就有 6.9% 的拍被炮口压着（`tmp/human-shoot-struct.ts`，201 局）。
 * 所以这里只数「我这一拍打不到它」的炮口（含 power 车：一炮破墙/连穿，不能对枪）。
 *
 * 与 `duelAdvantage` 的关系：`uncoveredMuzzles() === 0` 时才对枪有优势；`shootDuel` 关时
 * 仍按旧的「任何炮口压着就撤」。
 */
export function uncoveredMuzzles(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  alignedOnly = false,
): number {
  const pc = centerCell(player)
  const tc = tankCell(player)
  const v = DIR_VECTORS[player.dir]
  let n = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!enemyLaneCovers(world, t, pc)) continue
    // power 车不打（A/B 2026-12-13：把它算成对枪，接管臂 75→66 胜、命尽 20→27）。
    if (t.kind === 'power') {
      n += 1
      continue
    }
    if (shootTickAt(world, player, t) >= 0) {
      if (!alignedOnly) continue
      // 只有「正对着我的朝向」才算对枪：斜向的炮口我的弹不会和它对撞，站定就是白挨。
      const ec = centerCell(t)
      const along = v.dx !== 0 ? (ec.col - tc.col) * v.dx : (ec.row - tc.row) * v.dy
      const across = v.dx !== 0 ? ec.row - tc.row : ec.col - tc.col
      if (along >= 1 && across >= -1 && across <= 1) continue
    }
    n += 1
  }
  return n
}

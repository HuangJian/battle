/**
 * predict/stance-eval.ts — 站位选择共享的纯预测/评分原语（plan P4）。
 *
 * 被 `goals/shoot-stance.ts`（目标层选位器）与 `exec/stance-selector.ts`（运行期站位策略链）
 * 共同 import；纯函数、只读 World、零 RNG、不依赖 goals/exec（避免 goals → exec 倒置）。
 */
import { BASE_POS, BULLET, CELL, FIELD, GRID, type Direction } from '../../../constants'
import { DIR_DX, DIR_DY, DIR_VECTORS, dirIdx } from '../../../utils/direction'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isPassable } from '../../../utils/grid-search'
import { SlotMemo, SlotMemo2 } from '../core/memo'
import { walkDistField } from '../core/distance-field'
import { predictHitTickAt, shotSpawnAtX, shotSpawnAtY } from '../core/shot-model'
import { cellShootsBase } from '../core/base-threat'
import { isRingCell } from '../core/seal'
import { baseInLine, centerCell, isShielded, tankCell } from '../core/grid'
import { canBreakSteel, isProtectedBrickCell, isProtectedSteelCell } from '../core/breakable'
import { SHOOT_DIRS, cellCanHit, dBaseOf, northLaneKind } from '../core/goal-geom'
import { laneAhead } from '../core/seal'
import { enemyLaneCoversBox, laneCoverCountOnBox, singleNonPowerLaneCover } from './threat'
import { predictEnemyPath } from './predict'
import {
  AIM_DIRS,
  AIM_HORIZON_TICKS,
  ENDGAME_ENEMIES,
  HUNT_BASE_THREAT_MAX_CELLS,
} from '../contracts/tuning'

/**
 * 这一辆现在是否在玩家的火线上、几拍后命中（无距离限制）。无解 / 先撞墙 ⇒ -1。
 * 用 `shot-model` 的动目标口径（敌人按当前速度外推），不是「格对齐」几何。
 */
export function shootBaseFlags(world: World, player: Tank): number {
  let flags = 0
  for (let i = 0; i < SHOOT_DIRS.length; i++) {
    if (baseInLine(world, player, SHOOT_DIRS[i]!)) flags |= 1 << i
  }
  return flags
}

export function shootTickAt(world: World, player: Tank, t: Tank, baseFlags?: number): number {
  let best = -1
  for (let i = 0; i < SHOOT_DIRS.length; i++) {
    const dir = SHOOT_DIRS[i]!
    // 朝基地的那一枪不在这条规则里（拆家是 HUNT/DEFEND 的事）。
    if (baseFlags !== undefined ? (baseFlags & (1 << i)) !== 0 : baseInLine(world, player, dir))
      continue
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

/**
 * 敌车走一格要多少拍：3.75 格/秒 ÷ 60 拍/秒 ⇒ 16 拍/格（`config/speed.ts` 的 balanced 敌车）。
 * `expectAtCell` 的 `horizon` 是拍，BFS 出来的是格，用这个常量换算。
 */
const SHOOT_WALK_TICKS_PER_CELL = 16

/** BFS 的格数（坦克左上角位置 0..24：2×2 足迹要 col+1 < GRID）。 */
const LANE_BFS_N = 25

/**
 * 站这一格的对枪优势（用户口径）：0 个炮口对着我 ⇒ 安全；1 个且不是 power、且我能从这格打它 ⇒
 * 互射可接受；≥2 个 / power 车 / 打不到它 ⇒ 不站。
 */
export function duelOkAtCell(
  world: World,
  player: Tank,
  col: number,
  row: number,
  tanks: readonly Tank[],
): boolean {
  // 护盾期不需要躲炮口火线（子弹被盾弹开）。
  if (isShielded(player)) return true
  let muzzles = 0
  let covering: Tank | null = null
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!enemyLaneCoversBox(world, t, col * CELL, row * CELL, CELL * 2, CELL * 2)) continue
    muzzles += 1
    covering = t
  }
  if (muzzles === 0) return true
  if (muzzles > 1) return false
  if (!covering) return false
  // 判据是开火频率而非「power 类型」（用户口径 2026-12-28）：覆盖我、且开火不慢于我的
  // 单炮口目标可对枪；更快的（power / 高 level fast 精英）由下面频速门排除。
  if (!fireRateNotSlower(player, covering)) return false
  return cellCanHit(world, player, col, row, covering)
}

/**
 * 候选 2×2 足迹 `(x,y,w,h)` 是否位于某辆存活敌车沿其当前朝向 `dir` 的前进方向走廊上
 * （横向足迹与该敌车 2×2 走廊相交，且候选中心严格位于敌车中心沿 heading 的前方）。纯几何、零分配。
 */
export function inEnemyAdvancePath(
  x: number,
  y: number,
  w: number,
  h: number,
  tanks: readonly Tank[],
): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
    if (e.dir === 'down' || e.dir === 'up') {
      // 与敌车行进轴对齐（横向偏差 ≤4px）才算在正前进线上；仅边缘擦碰 1px 的侧翼位不算。
      if (Math.abs(x - e.x) > 4) continue
      const ahead = (y + h / 2 - (e.y + e.h / 2)) * (e.dir === 'down' ? 1 : -1)
      if (ahead > 0) return true
    } else {
      if (Math.abs(y - e.y) > 4) continue
      const ahead = (x + w / 2 - (e.x + e.w / 2)) * (e.dir === 'right' ? 1 : -1)
      if (ahead > 0) return true
    }
  }
  return false
}

/**
 * 目标开火频率不慢于玩家（用户口径 2026-12-28）：基础射击间隔 `fireCooldown` 不短于玩家即
 * 「不慢于」，相同间隔视为可对枪（对齐后玩家先手可取消敌弹）。开火更快的目标（power / 高
 * level fast 精英）会在两次对消间隙多打一发，交换伤害必亏，不算对枪优势。
 */
export function fireRateNotSlower(player: Tank, target: Tank): boolean {
  const pc =
    Number.isFinite(player.fireCooldown) && player.fireCooldown > 0 ? player.fireCooldown : Infinity
  const tc =
    Number.isFinite(target.fireCooldown) && target.fireCooldown > 0 ? target.fireCooldown : 0
  return tc >= pc
}

/**
 * 规则 4（用户口径）：玩家对除 power 外、且开火频率不慢于自己的单个敌车有对枪优势；
 * 目标非 power、`target.fireCooldown >= player.fireCooldown`，且玩家足迹当前最多被一个
 * 非 power 炮口覆盖（0 个或 1 个）⇒ 可对齐行/列对枪。damage/hp 不参与判据（对枪时双方
 * 弹丸对消，决定胜负的是开火频率与炮口数量）。
 */
export function soloDuelAdvantage(
  world: World,
  player: Tank,
  target: Tank | null | undefined,
): boolean {
  if (isShielded(player)) return true
  if (!target || !target.alive || target.allegiance !== 'enemy') return false
  // 判据是开火频率而非「power 类型」（用户口径 2026-12-28）：更快的目标（power /
  // 未来新敌车 / 高 level fast 精英）一律不算优势。
  if (!fireRateNotSlower(player, target)) return false
  const muzzles = laneCoverCountOnBox(world, player.x, player.y, player.w, player.h)
  if (muzzles === 0) return true
  if (muzzles > 1) return false
  return singleNonPowerLaneCover(world, player)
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
  player?: Tank | null,
): LaneUse | null {
  const self = player !== undefined ? player : world.player
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return null
  let c = col
  let r = row
  for (let k = 1; k <= 24; k++) {
    c += dx
    r += dy
    if (c < 0 || r < 0 || c >= GRID || r >= GRID) return null
    const tile = world.tileMap.grid[r]![c]!
    if (tile === 'base') return null
    if (tile === 'steel') {
      if (!canBreakSteel(self) || isProtectedSteelCell(world, c, r)) return null
      // s36：可拆钢与砖同等。
      if (k > maxCarve) return null
      if (c > 24 || r > 24) return null
      return { carve: true, cell: r * 25 + c }
    }
    if (tile === 'brick') {
      if (isProtectedBrickCell(world, c, r, self)) return null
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
const _laneWalkMemo = new SlotMemo2<{ dist: Int16Array; w: Float32Array }>(256)

function laneWalkDist(
  world: World,
  col: number,
  row: number,
  allowCarve: boolean,
  maxCarve: number,
  player: Tank,
): { dist: Int16Array; w: Float32Array } {
  const tm = world.tileMap
  const allow = allowCarve ? 1 : 0
  const canBreak = canBreakSteel(player) ? 1 : 0
  const k1 = ((row * 2 + allow) * 8 + maxCarve) * 2 + canBreak
  const slot = (col * 31 + row * 17 + maxCarve * 7 + allow * 3 + canBreak) & 255
  const hit = _laneWalkMemo.get(tm, slot, null, col, k1)
  if (hit !== undefined) return hit
  const res = computeLaneWalkDist(world, col, row, allowCarve, maxCarve, player)
  _laneWalkMemo.set(tm, slot, res, null, col, k1)
  return res
}

function computeLaneWalkDist(
  world: World,
  col: number,
  row: number,
  allowCarve: boolean,
  maxCarve: number,
  player: Tank,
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
    const di = dirIdx(SHOOT_DIRS[d]!)
    const dx = DIR_DX[di]!
    const dy = DIR_DY[di]!
    let carved = false
    for (let k = 1; k <= 24; k++) {
      const c = col + dx * k
      const r = row + dy * k
      if (c < 0 || r < 0 || c >= GRID || r >= GRID) break
      // 6px 弹带横跨两列/两行：竖射查 col/col+1，横射查 row/row+1。
      const cA = dx === 0 ? c : c
      const cB = dx === 0 ? Math.min(GRID - 1, c + 1) : c
      const rA = r
      const rB = dy === 0 ? Math.min(GRID - 1, r + 1) : r
      const tA = grid[rA]![cA]!
      const tB = grid[rB]![cB]!
      const steelBlocked =
        tA === 'base' ||
        tB === 'base' ||
        (tA === 'steel' && (!canBreakSteel(player) || isProtectedSteelCell(world, cA, rA))) ||
        (tB === 'steel' && (!canBreakSteel(player) || isProtectedSteelCell(world, cB, rB)))
      if (steelBlocked) break
      const brickBlocked =
        (tA === 'brick' && isProtectedBrickCell(world, cA, rA, player)) ||
        (tB === 'brick' && isProtectedBrickCell(world, cB, rB, player))
      if (brickBlocked) break
      const brick = tA === 'brick' || tB === 'brick' || tA === 'steel' || tB === 'steel'
      if (brick) {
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
      const di = dirIdx(SHOOT_DIRS[k]!)
      const nc = c + DIR_DX[di]!
      const nr = r + DIR_DY[di]!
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
  const { dist, w } = laneWalkDist(world, col, row, allowCarve, 4, player)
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
 * **选位器**（用户口径 2026-12-15）：不看人类选的格，也不记忆上一段格；用当前世界几何
 * 计算最佳据守格：
 *   · 敌人出生点：火线沿着可走地图到各出生点的距离（`walkDistField`），靠近出生点/走廊加分；
 *   · 敌人分布重心：火线到当前存活敌车分布重心 + 每辆敌车到火线的距离（越近越高）；
 *   · 火线覆盖区域：四向射线（钢/基地挡、≤4 格砖可凿折半）的面积与开敞车道数；
 *   · **预测火线覆盖（2026-12-15 修正）**：不再只看当前是否直射敌车（敌车会走，走过去再开火
 *     子弹飞到时人可能已不在）。按「玩家走到候选格的拍数 + 子弹飞到该格的拍数」算 N ticks 后
 *     敌车可达站位（BFS 走格），只有可达站位落在候选格无遮挡火线上才计分（历史权重字段已退役），
 *     并随敌车需走的拍数衰减；四向可用车道数 `usableDirs` 单独计分；
 *   · 安全性：不允许 ≥2 个炮口压着 / power 压着，单炮口须能互射；近敌风险扣分；
 *   · 移动成本：`walk` 步数扣分，避免舍近求远。
 * 纯函数、只读 World、零 RNG；返回 25×25 顶点格号 `r*25+c`，无合格格返回 -1。
 */
/**
 * 敌人出生后「在顶部走廊横向移动」能到达的列（0..25）：从各出生点 2×2 足迹出发，
 * 只在顶部 `TOP_CORRIDOR_ROWS` 行内走 4 邻域（砖可凿视为可通，钢/水/基地挡）。
 * 候选朝北火线（弹带横跨 col/col+1）覆盖出生点，或该火线顶部所在列位落在这个走廊里
 * ⇒ 敌人出生后横向移动会自己走进火线（用户 2026-12-21 口径）。
 */
const TOP_CORRIDOR_ROWS = 3

/** 顶部走廊可达列 memo（P10 性能）：键 = tileMap 身份 + revision + 出生点数组引用；只读结果。 */
const _spawnReachMemo = new SlotMemo<Uint8Array>(4, 0)

export function spawnTopReachCols(world: World): Uint8Array {
  const tm = world.tileMap
  const spawns = world.enemySpawnPoints
  const hit = _spawnReachMemo.get(tm, 0, spawns)
  if (hit !== undefined) return hit
  const reach = new Uint8Array(GRID)
  if (!spawns || spawns.length === 0) {
    _spawnReachMemo.set(tm, 0, reach, spawns)
    return reach
  }
  const seen = new Uint8Array(GRID * GRID)
  const q: number[] = []
  const push = (c: number, r: number): void => {
    if (!isPassable(tm, c, r, false, true)) return
    const idx = r * GRID + c
    if (seen[idx]) return
    seen[idx] = 1
    q.push(idx)
  }
  for (let i = 0; i < spawns.length; i++) {
    const s = spawns[i]!
    push(Math.floor(s.x / CELL), Math.floor(s.y / CELL))
  }
  for (let head = 0; head < q.length; head++) {
    const idx = q[head]!
    const c = idx % GRID
    const r = (idx / GRID) | 0
    if (r <= TOP_CORRIDOR_ROWS) {
      reach[c] = 1
      push(c + 1, r)
      push(c - 1, r)
    }
    if (r < TOP_CORRIDOR_ROWS) push(c, r + 1)
  }
  _spawnReachMemo.set(tm, 0, reach, spawns)
  return reach
}

interface StanceContext {
  enemyRefs: Tank[]
  ex: Int16Array
  ey: Int16Array
  enemyWalk: Int16Array[]
  nEnemy: number
  cx: number
  cy: number
  spawnFields: Int16Array[]
  /** 顶部走廊出生可达列（见 `spawnTopReachCols`）。 */
  spawnTopReach: Uint8Array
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
  northLaneW: number
  spawnCoverW: number
}

export function buildStanceContext(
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
  northLaneW = 0,
  spawnCoverW = 0,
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
    spawnTopReach: spawnCoverW !== 0 ? spawnTopReachCols(world) : new Uint8Array(0),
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
    northLaneW,
    spawnCoverW,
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
export function futureCoverageAt(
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
      const di = dirIdx(SHOOT_DIRS[d]!)
      const dx = DIR_DX[di]!
      const dy = DIR_DY[di]!
      for (let k = 1; k <= 24; k++) {
        const cc = col + dx * k
        const rr = row + dy * k
        if (cc < 0 || rr < 0 || cc >= GRID || rr >= GRID) break
        // 6px 弹带横跨两列/两行：竖射查 col/col+1，横射查 row/row+1；任一格挡弹即断。
        const c1 = Math.min(GRID - 1, col + 1)
        const r1 = Math.min(GRID - 1, row + 1)
        if (dy !== 0) {
          if (blockedTile(grid[rr]![col]!) || blockedTile(grid[rr]![c1]!)) break
        } else {
          if (blockedTile(grid[row]![cc]!) || blockedTile(grid[r1]![cc]!)) break
        }
        // 敌车 2×2 车体与弹带相交：竖射 ec∈{col-1,col,col+1}、er∈{rr-1,rr}；
        // 横射 er∈{row-1,row,row+1}、ec∈{cc-1,cc}。
        let ed = 99
        if (dy !== 0) {
          for (let tr = rr - 1; tr <= rr; tr++) {
            if (tr < 0 || tr >= 25) continue
            for (let tc = col - 1; tc <= col + 1; tc++) {
              if (tc < 0 || tc >= 25) continue
              const f = field[tr * 25 + tc]!
              if (f >= 0 && f < ed) ed = f
            }
          }
        } else {
          for (let tr = row - 1; tr <= row + 1; tr++) {
            if (tr < 0 || tr >= 25) continue
            for (let tc = cc - 1; tc <= cc; tc++) {
              if (tc < 0 || tc >= 25) continue
              const f = field[tr * 25 + tc]!
              if (f >= 0 && f < ed) ed = f
            }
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
export function stanceCandidateScore(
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
    const di = dirIdx(SHOOT_DIRS[d]!)
    const dx = DIR_DX[di]!
    const dy = DIR_DY[di]!
    let carved = false
    let laneOpen = true
    for (let k = 1; k <= 24; k++) {
      const cc = col + dx * k
      const rr = row + dy * k
      if (cc < 0 || rr < 0 || cc >= GRID || rr >= GRID) break
      const tile = grid[rr]![cc]!
      if (tile === 'base') {
        laneOpen = false
        break
      }
      if (tile === 'steel') {
        if (!canBreakSteel(player) || isProtectedSteelCell(world, cc, rr)) {
          laneOpen = false
          break
        }
        laneOpen = false
        if (k > 4) break
        carved = true
      } else if (tile === 'brick') {
        if (isProtectedBrickCell(world, cc, rr, player)) {
          laneOpen = false
          break
        }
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
    if (
      !isShielded(player) &&
      enemyLaneCoversBox(world, e, col * CELL, row * CELL, CELL * 2, CELL * 2)
    ) {
      muz += 1
      covering = e
    }
  }
  if (ctx.muzAllow === 0) {
    if (muz > 1) return -Infinity
    if (
      muz === 1 &&
      (!covering ||
        !fireRateNotSlower(player, covering) ||
        !cellCanHit(world, player, col, row, covering))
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
      if (laneUse(world, col, row, SHOOT_DIRS[d]!, 4, player) !== null) usableDirs += 1
    }
  }
  const laneKind = northLaneKind(world, col, row)
  // 上半区北向狙击模式（northLaneW/spawnCoverW > 0）：北向弹带被钢/基地挡死的格直接淘汰
  // ——「龟缩在打不到上半区的格 SHOOT」正是本次 g23 回放要消灭的行为。
  if ((ctx.northLaneW > 0 || ctx.spawnCoverW > 0) && laneKind === 'steel') return -Infinity
  const north = laneKind === 'clear' ? 1 : 0
  const northOpen = laneKind === 'clear' ? 1 : laneKind === 'brick' ? 0.45 : 0
  let spawnCover = 0
  if (ctx.spawnCoverW !== 0 && laneKind !== 'steel') {
    const reach = ctx.spawnTopReach
    if (
      (col > 0 && reach[col - 1] === 1) ||
      reach[col] === 1 ||
      (col + 1 < reach.length && reach[col + 1] === 1)
    ) {
      spawnCover = 1
    }
  }
  const closeRisk = near < 4 ? (4 - near) / (1 + eCov) : 0
  let forward = 0
  const pcNow = tankCell(player)
  if (ctx.forwardW !== 0) {
    const di = dirIdx(player.dir)
    if (col === pcNow.col + DIR_DX[di]! && row === pcNow.row + DIR_DY[di]!) forward = 1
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
    ctx.laneW * usableDirs +
    ctx.northLaneW * northOpen +
    ctx.spawnCoverW * spawnCover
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

/** 场上有没有**此刻就能打到基地**的车（`laneAhead==='base'` / 已架在射界）。 */
export function baseShooterNow(world: World): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (laneAhead(world, t) === 'base') return true
    const c = centerCell(t)
    if (cellShootsBase(world, c.col, c.row)) return true
  }
  return false
}

/**
 * 基地前瞻威胁（`huntBaseAhead` 纯几何部分）：按敌车当前速度再走 `ticks` 拍（撞墙即停），
 * 任一时刻站上「直射基地」的格、且离基地 ≤ `cells` ⇒ 判为威胁，取离基地最近的一辆。
 */
export function findBaseAheadThreat(world: World, cells: number, ticks: number): Tank | null {
  const bp = world.tileMap.getBasePos()
  if (!bp) return null
  const bc = (bp.x / CELL) | 0
  const br = (bp.y / CELL) | 0
  let best: Tank | null = null
  let bestD = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const ec = (e.x / CELL) | 0
    const er = (e.y / CELL) | 0
    const d0 = Math.abs(ec - bc) + Math.abs(er - br)
    if (d0 > cells) continue
    let threat = cellShootsBase(world, ec, er)
    if (!threat) {
      const path = predictEnemyPath(e, ticks, world)
      for (let k = 1; k < path.length; k++) {
        const p = path[k]!
        const pc = (p.x / CELL) | 0
        const pr = (p.y / CELL) | 0
        if (Math.abs(pc - bc) + Math.abs(pr - br) > cells) continue
        if (cellShootsBase(world, pc, pr)) {
          threat = true
          break
        }
      }
    }
    if (threat && d0 < bestD) {
      bestD = d0
      best = e
    }
  }
  return best
}

/**
 * 以 `(col,row)` 为中心格的坦克能否沿任一方向直射基地或环墙砖（g41 0:04）。
 * 口径同 `cellShootsBase`（中心格 + 四向首撞地形），但环墙砖也算直击位：
 * 把横车顶在环墙列也会让它就地拆环墙。
 */
export function cellFiresBaseOrRing(world: World, col: number, row: number): boolean {
  if (col < 0 || row < 0 || col >= GRID || row >= GRID) return false
  const grid = world.tileMap.grid
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const di = dirIdx(AIM_DIRS[i]!)
    const dx = DIR_DX[di]!
    const dy = DIR_DY[di]!
    let c = col + dx
    let r = row + dy
    for (let step = 0; step < GRID; step++, c += dx, r += dy) {
      if (c < 0 || c >= GRID || r < 0 || r >= GRID) break
      const t = grid[r]![c]!
      if (t === 'base') return true
      if (t === 'brick') {
        if (isRingCell(c, r)) return true
        break
      }
      if (t === 'steel') break
    }
  }
  return false
}

/**
 * 玩家站到 `(cell.col,cell.row)` 会不会把正在前行的敌车顶在「直击基地/环墙」位（g41 0:04）。
 *
 * 只见证敌车当前速度方向（静止车不触发）：玩家 2×2 足迹与敌车横向/纵向重叠且在其前方时，
 * 敌车会被挡在玩家车身前一格；算出那个被卡住的位置的中心格，再看它能否直射基地/环墙。
 * 若是直击位，就不该选这个站位——应放敌车继续前行、原位等侧击或换不卡在直击位的格。
 */
export function blocksEnemyIntoBaseLine(
  world: World,
  enemy: Tank,
  col: number,
  row: number,
): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy') return false
  const speedX = enemy.vx
  const speedY = enemy.vy
  const horizontal = Math.abs(speedX) > 0.05 && Math.abs(speedX) >= Math.abs(speedY)
  const vertical = !horizontal && Math.abs(speedY) > 0.05
  if (!horizontal && !vertical) return false
  const ec = Math.floor((enemy.x + enemy.w / 2) / CELL)
  const er = Math.floor((enemy.y + enemy.h / 2) / CELL)
  // 用户口径（g41 0:04）：只有「挡住之后才 newly 形成直击位」才算问题。
  // 敌车当前位置已能直射基地/环墙 ⇒ 它本就是基地攻击者，身体阻挡仍是有效防守，不触发避位。
  if (cellFiresBaseOrRing(world, ec, er)) return false
  const eRow = Math.floor(enemy.y / CELL)
  const eCol = Math.floor(enemy.x / CELL)
  if (horizontal) {
    // 敌车车体（2 行）与玩家候选格（2 行）要有重叠才能挡住它。
    if (Math.abs(row - eRow) > 1) return false
    const right = speedX > 0
    // 候选格在敌车前方；敌车还没被挡到就已经在格后 ⇒ 不算。
    if (right ? cellLeft(col) <= enemy.x : cellLeft(col) + CELL * 2 >= enemy.x + enemy.w)
      return false
    const blockedLeft = right ? cellLeft(col) - enemy.w : cellLeft(col) + CELL * 2
    if (right ? blockedLeft <= enemy.x : blockedLeft >= enemy.x) return false
    // 中间地形：敌车到被卡位之间必须一路可走，否则它会先撞墙，不是被玩家顶住。
    const to = Math.floor(blockedLeft / CELL)
    const step = right ? 1 : -1
    for (let c = eCol + step; step > 0 ? c <= to : c >= to; c += step) {
      if (!isPassable(world.tileMap, c, eRow, false)) return false
    }
    const centerCol = Math.floor((blockedLeft + enemy.w / 2) / CELL)
    return cellFiresBaseOrRing(world, centerCol, er)
  }
  if (Math.abs(col - eCol) > 1) return false
  const down = speedY > 0
  if (down ? cellTop(row) <= enemy.y : cellTop(row) + CELL * 2 >= enemy.y + enemy.h) return false
  const blockedTop = down ? cellTop(row) - enemy.h : cellTop(row) + CELL * 2
  if (down ? blockedTop <= enemy.y : blockedTop >= enemy.y) return false
  const to = Math.floor(blockedTop / CELL)
  const step = down ? 1 : -1
  for (let r = eRow + step; step > 0 ? r <= to : r >= to; r += step) {
    if (!isPassable(world.tileMap, eCol, r, false)) return false
  }
  const centerRow = Math.floor((blockedTop + enemy.h / 2) / CELL)
  return cellFiresBaseOrRing(world, ec, centerRow)
}

function cellLeft(col: number): number {
  return col * CELL
}

function cellTop(row: number): number {
  return row * CELL
}

/**
 * 站位专用的「基地威胁」纯几何扫描：敌车正沿基地列/行推进（`laneAhead ∈ {base,ring}`）、
 * 离基地 ≤ `HUNT_BASE_THREAT_MAX_CELLS`，且当前 tracked 目标不在 ≤12 格锚点内。
 */
export function findStanceBaseThreat(world: World, trackedId: number | null): Tank | null {
  const bp = world.tileMap.getBasePos()
  if (!bp) return null
  const bc = (bp.x / CELL) | 0
  const br = (bp.y / CELL) | 0
  const tanks = world.allTanks
  let tracked: Tank | undefined
  if (trackedId !== null) {
    for (let i = 0; i < tanks.length; i++) {
      if (tanks[i]!.id === trackedId) {
        tracked = tanks[i]
        break
      }
    }
  }
  if (tracked && tracked.alive && bp) {
    const tc = (tracked.x / CELL) | 0
    const tr = (tracked.y / CELL) | 0
    if (Math.abs(tc - bc) + Math.abs(tr - br) <= 12) return null
  }
  let best: Tank | null = null
  let bestD = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const lane = laneAhead(world, e)
    if (lane !== 'base' && lane !== 'ring') continue
    const ec = (e.x / CELL) | 0
    const er = (e.y / CELL) | 0
    const d = Math.abs(ec - bc) + Math.abs(er - br)
    if (d <= bestD && d <= HUNT_BASE_THREAT_MAX_CELLS) {
      bestD = d
      best = e
    }
  }
  return best
}

/**
 * 清场非 DEFEND：玩家位于敌车前进方向一侧且靠近其火线轴线 ⇒ 去背击位要横切正面，
 * 改选侧击位（g174：最后一辆 power 横穿中部时被“跟着敌人右移的背击格”牵着从
 * 正面穿过弹带）。只拦横向偏移 ≤ 2.5 格的前方位置；横向已拉开或已在敌后不拦。
 */
export function flankBackCrossesFireLane(player: Tank, enemy: Tank): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy') return false
  const eDir: Direction =
    enemy.vx > 0.01
      ? 'right'
      : enemy.vx < -0.01
        ? 'left'
        : enemy.vy > 0.01
          ? 'down'
          : enemy.vy < -0.01
            ? 'up'
            : enemy.dir
  const di = dirIdx(eDir)
  const vdx = DIR_DX[di]!
  const vdy = DIR_DY[di]!
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = enemy.x + enemy.w / 2
  const ecy = enemy.y + enemy.h / 2
  const dx = pcx - ecx
  const dy = pcy - ecy
  const fwd = dx * vdx + dy * vdy
  if (fwd <= 0) return false
  const perp = Math.abs(dx * vdy - dy * vdx)
  return perp <= 2.5 * CELL
}

/** 终局侧翼优先：清场阶段且目标未直射基地、非护盾/冰冻期。 */
export function endgameFlankActive(
  world: World,
  player: Tank,
  enemy: Tank | null | undefined,
  enabled: boolean,
): boolean {
  if (!enabled) return false
  if (world.enemiesRemaining <= 0 || world.enemiesRemaining > ENDGAME_ENEMIES) return false
  if (world.freezeTimer > 0 || isShielded(player)) return false
  if (!enemy || !enemy.alive) return false
  if (laneAhead(world, enemy) === 'base') return false
  const ec = (enemy.x / CELL) | 0
  const er = (enemy.y / CELL) | 0
  if (cellShootsBase(world, ec, er)) return false
  return true
}

/** 冰期炮口几何：给定坦克左上角位置，返回能命中冻住敌人的朝向与命中拍（含 6px 弹带地形）。 */
function freezeShotFrom(
  world: World,
  x: number,
  y: number,
  player: Tank,
  enemy: Tank,
  onlyDir?: Direction,
): { dir: Direction; tick: number } | null {
  if (!(player.bulletSpeed > 0)) return null
  const probe = { x, y, w: player.w, h: player.h } as Tank
  let best: { dir: Direction; tick: number } | null = null
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (onlyDir && dir !== onlyDir) continue
    if (baseInLine(world, probe, dir)) continue
    const tick = predictHitTickAt(
      world,
      x,
      y,
      player.w,
      player.h,
      player.bulletSpeed,
      enemy,
      dir,
      true,
    )
    if (tick >= 0 && (!best || tick < best.tick)) best = { dir, tick }
  }
  return best
}

/** 冰期当前位置（含转向 snap）能打到目标敌人的朝向。 */
interface FreezeCarveShot {
  dir: Direction
  tick: number
  bricks: number
  cost: number
}

/**
 * 冰期对齐炮位（允许 1–2 层普通砖墙先拆后打，用户口径 s28-t69 0:41）：
 * 从 `(x,y)` 出发逐方向模拟 6px 弹带，忽略普通砖（记录需几发清掉）但绝不打穿
 * 钢/基地/自家环墙；命中冻住的敌人时返回命中拍与拆砖层数。
 * `cost = bricks * shotIntervalTicks + tick`，供行/列对齐路线比较。
 */
export function freezeCarveShotFrom(
  world: World,
  x: number,
  y: number,
  player: Tank,
  enemy: Tank,
  onlyDir?: Direction,
  maxBricks = 2,
  shotIntervalTicks = 0,
): FreezeCarveShot | null {
  const bv = player.bulletSpeed
  if (!(bv > 0)) return null
  const grid = world.tileMap.grid
  let best: FreezeCarveShot | null = null
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    if (onlyDir && dir !== onlyDir) continue
    const probe = { x, y, w: player.w, h: player.h } as Tank
    if (baseInLine(world, probe, dir)) continue
    const v = DIR_VECTORS[dir]
    let bx = shotSpawnAtX(x, player.w, dir)
    let by = shotSpawnAtY(y, player.h, dir)
    let bricks = 0
    const cleared = new Set<number>()
    let hitTick = -1
    for (let t = 1; t <= AIM_HORIZON_TICKS; t++) {
      bx += v.dx * bv
      by += v.dy * bv
      if (bx < 0 || bx > FIELD || by < 0 || by > FIELD) break
      const c0 = Math.floor(bx / CELL)
      const r0 = Math.floor(by / CELL)
      const c1 = Math.floor((bx + BULLET - 1) / CELL)
      const r1 = Math.floor((by + BULLET - 1) / CELL)
      let blocked = false
      let needsClear = false
      for (let rr = r0; rr <= r1 && !blocked; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          if (rr < 0 || rr >= GRID || cc < 0 || cc >= GRID) {
            blocked = true
            break
          }
          const tile = grid[rr]![cc]!
          if (tile === 'base') {
            blocked = true
            break
          }
          if (tile === 'steel') {
            if (canBreakSteel(player) && !isProtectedSteelCell(world, cc, rr)) {
              const key = rr * GRID + cc
              if (!cleared.has(key)) {
                needsClear = true
                cleared.add(key)
              }
            } else {
              blocked = true
              break
            }
            continue
          }
          // 自家环墙砖与基地同等保护：绝不为清火线打自家环墙。
          if (
            tile === 'brick' &&
            (isRingCell(cc, rr) || isProtectedBrickCell(world, cc, rr, player))
          ) {
            blocked = true
            break
          }
          if (tile === 'brick') {
            const key = rr * GRID + cc
            if (!cleared.has(key)) {
              needsClear = true
              cleared.add(key)
            }
          }
        }
      }
      if (blocked) break
      if (needsClear) {
        bricks += 1
        if (bricks > maxBricks) break
      }
      if (
        bx < enemy.x + enemy.w &&
        bx + BULLET > enemy.x &&
        by < enemy.y + enemy.h &&
        by + BULLET > enemy.y
      ) {
        hitTick = t
        break
      }
    }
    if (hitTick < 0) continue
    const cost = bricks * shotIntervalTicks + hitTick
    if (!best || cost < best.cost || (cost === best.cost && hitTick < best.tick)) {
      best = { dir, tick: hitTick, bricks, cost }
    }
  }
  return best
}

export function freezeShotDir(
  world: World,
  player: Tank,
  enemy: Tank,
): { dir: Direction; tick: number } | null {
  let best: { dir: Direction; tick: number } | null = null
  // g185 0:13（用户口径）：冰面移动中旧轴惯性未消，转向拍不会先 snap 垂直轴，
  // 炮弹从当前实际像素位置射出；按实际位置判命中，不用 snap 假想位。
  const onIce = world.isTankOnIce(player)
  for (let i = 0; i < AIM_DIRS.length; i++) {
    const dir = AIM_DIRS[i]!
    const vertical = dir === 'up' || dir === 'down'
    const sx = vertical && !onIce ? Math.round(player.x / CELL) * CELL : player.x
    const sy = !vertical && !onIce ? Math.round(player.y / CELL) * CELL : player.y
    const shot = freezeShotFrom(world, sx, sy, player, enemy, dir)
    if (shot && (!best || shot.tick < best.tick)) best = shot
  }
  return best
}

/**
 * predict.ts — 敌车未来位置预测 + 「沿预测轨迹的最早命中拍」（2026-12-12）。
 *
 * 口径依据（引擎只读推理，不改 World）：
 *   · 敌车沿 `dir` 以 `speed` px/拍 直线前进（观察：无遮挡时不转向）；
 *   · 撞到不可通行格（brick/steel/water/base 或越界）就**停在原地**（g58 的 10 号车到 col 0 停住、方向不变）；
 *   · 我们**不预测撞墙后的转向**（那由敌 AI 决定，不可算），只用「撞墙即停」这一条。
 *
 * 用途：站位决策要回答「站这儿/走一两格，什么时候能真正打中」，而不是「按匀速外推算出一个
 * 飞行期就作废的解」（`hunt1-g58-t854`：frozen 57.5 拍 vs 目标 65px 位移）。
 */
import { CELL, TICK_MS } from '../../../constants'
import type { Direction } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import { BULLET } from '../../../constants'
import { walkDistField } from '../core/distance-field'
import { tankBlockedTileMask } from '../../../utils/grid-search'
import { shotSpawnAtX, shotSpawnAtY } from '../core/shot-model'
import { inEnemyLane } from './threat'
import type { Cell } from '../../../utils/pathfind'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'

const GRID = 26
const AIM_DIRS4: readonly Direction[] = ['up', 'down', 'left', 'right']

const tankCellOf = (t: Tank): Cell => ({ col: (t.x / CELL) | 0, row: (t.y / CELL) | 0 })

/** 候选格是否在基地列/行且朝基地方向（与 `grid.baseInLine` 同语义的格版本）。 */
function baseInLineCell(world: World, col: number, row: number, dir: Direction): boolean {
  const bp = world.tileMap.getBasePos()
  if (!bp) return false
  const b = { col: (bp.x / CELL) | 0, row: (bp.y / CELL) | 0 }
  if ((dir === 'up' || dir === 'down') && col !== b.col && col !== b.col + 1) return false
  if ((dir === 'left' || dir === 'right') && row !== b.row && row !== b.row + 1) return false
  const v = DIR_VECTORS[dir]
  if (v.dy < 0 && dir === 'up' && row < b.row) return true
  if (v.dy > 0 && dir === 'down' && row > b.row) return true
  if (v.dx < 0 && dir === 'left' && col < b.col) return true
  if (v.dx > 0 && dir === 'right' && col > b.col) return true
  return false
}

/** 2×2 足迹在该位置是否能站（与 `TileMap.blocksTank` 同口径：brick/steel/water/base 挡）。 */
function footprintBlocked(world: World, x: number, y: number, w: number, h: number): boolean {
  const c0 = Math.floor(x / CELL)
  const r0 = Math.floor(y / CELL)
  const c1 = Math.floor((x + w - 1) / CELL)
  const r1 = Math.floor((y + h - 1) / CELL)
  if (c0 < 0 || r0 < 0 || c1 >= GRID || r1 >= GRID) return true
  const blocked = tankBlockedTileMask(world.tileMap)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (blocked[r * GRID + c] !== 0) return true
    }
  }
  return false
}

export interface PathPoint {
  x: number
  y: number
}

/**
 * 敌人未来 `ticks` 拍的位置序列（第 0 项 = 当前）。撞墙后停在原地（后续项重复上一个可站位置）。
 */
const PEP_CACHE_SIZE = 64
interface PepEntry {
  e: Tank | null
  x: number
  y: number
  vx: number
  vy: number
  speed: number
  dir: string
  w: number
  h: number
  allegiance: string
  tm: World['tileMap'] | null
  rev: number
  freezeTimer: number
  ticks: number
  out: PathPoint[] | null
}
const _pepCache: PepEntry[] = Array.from({ length: PEP_CACHE_SIZE }, () => ({
  e: null,
  x: NaN,
  y: NaN,
  vx: NaN,
  vy: NaN,
  speed: NaN,
  dir: '',
  w: NaN,
  h: NaN,
  allegiance: '',
  tm: null,
  rev: -1,
  freezeTimer: 0,
  ticks: -1,
  out: null,
}))

export function predictEnemyPath(enemy: Tank, ticks: number, world: World): PathPoint[] {
  const tm = world.tileMap
  const slot = _pepCache[((enemy.id ?? 0) * 13 + ticks) & (PEP_CACHE_SIZE - 1)]!
  if (
    slot.e === enemy &&
    slot.x === enemy.x &&
    slot.y === enemy.y &&
    slot.vx === enemy.vx &&
    slot.vy === enemy.vy &&
    slot.speed === enemy.speed &&
    slot.dir === enemy.dir &&
    slot.w === enemy.w &&
    slot.h === enemy.h &&
    slot.allegiance === enemy.allegiance &&
    slot.tm === tm &&
    slot.rev === tm.revision &&
    slot.freezeTimer === world.freezeTimer &&
    slot.ticks === ticks
  ) {
    return slot.out!
  }
  const res = computePredictEnemyPath(enemy, ticks, world)
  slot.e = enemy
  slot.x = enemy.x
  slot.y = enemy.y
  slot.vx = enemy.vx
  slot.vy = enemy.vy
  slot.speed = enemy.speed
  slot.dir = enemy.dir
  slot.w = enemy.w
  slot.h = enemy.h
  slot.allegiance = enemy.allegiance
  slot.tm = tm
  slot.rev = tm.revision
  slot.freezeTimer = world.freezeTimer
  slot.ticks = ticks
  slot.out = res
  return res
}

function computePredictEnemyPath(enemy: Tank, ticks: number, world: World): PathPoint[] {
  const out: PathPoint[] = [{ x: enemy.x, y: enemy.y }]
  // 冰冻期敌车静止：预测轨迹在冻结剩余拍数内原地不动（否则拦截站位会等一个「解冻后才会
  // 走进火线」的时机 —— g20 冰冻期玩家在 (8,8) 站桩 300+ 拍，基地被 thaw 后拆掉）。
  const frozenTicks =
    enemy.allegiance === 'enemy' && world.freezeTimer > 0
      ? Math.min(ticks, Math.floor(world.freezeTimer / TICK_MS))
      : 0
  for (let i = 1; i <= frozenTicks; i++) out.push({ x: enemy.x, y: enemy.y })
  if (frozenTicks >= ticks) return out
  const v = DIR_VECTORS[enemy.dir]
  // ⚠ 必须用**实际速度分量** `vx/vy`，不能用 `speed × dir`：两者差 10–14%（速度抖动），
  // 100+ 拍累积 15px 以上 —— `hunt1-g58-t854`：实测 t=66 发射、t=120 命中时敌车在 x=19.4，
  // 用 `speed` 预测会在 t≈117 就算它停在 x=0，整段「等它进列」的解全被判无解。
  const stepX = Math.abs(enemy.vx) > 0.05 ? enemy.vx : v.dx * (enemy.speed || 1)
  const stepY = Math.abs(enemy.vy) > 0.05 ? enemy.vy : v.dy * (enemy.speed || 1)
  let x = enemy.x
  let y = enemy.y
  const stopped = false
  for (let i = 1; i <= ticks - frozenTicks; i++) {
    if (!stopped) {
      const nx = x + stepX
      const ny = y + stepY
      if (footprintBlocked(world, nx, ny, enemy.w, enemy.h)) {
        // 撞墙**不再假装它停在墙边**：AI 每拍重选方向，撞砖后会转向（只有撞地图边界才真停）。
        // 按「停住」继续外推会造出 80 拍的假等待 —— 那正是「等一个永远不来的时机」的根因。
        break
      }
      x = nx
      y = ny
    }
    if (stopped) break
    out.push({ x, y })
  }
  return out
}

/**
 * 从 `(px,py)`（炮口口径会由调用方给）朝 `dir` 开火，沿敌人预测轨迹求**最早真实命中拍**。
 *
 * 与 `shot-model` 的区别：子弹位置按「每拍 bv px」推进，敌人位置读预测轨迹（含撞墙停住），
 * 而不是匀速外推；中途按子弹矩形判定 brick/steel/base 阻挡（水不挡弹）。
 */
export function earliestHitAlongPath(
  world: World,
  px: number,
  py: number,
  bv: number,
  dir: Direction,
  path: readonly PathPoint[],
  enemyW: number,
  enemyH: number,
  bulletSize: number,
  /**
   * 允许「**等 d 拍再开火**」的上限（拍，缺省 0 = 只算现在开火）。
   * 这一维是必须的：`hunt1-g58-t854` 人类在 t=70 才开火（目标当时在 col 4.6），
   * 子弹飞 50 拍，到达时目标正好走进子弹的列。只算「现在开火」会把这种解判成无解。
   */
  maxWait = 0,
  /** 等待步长（拍，缺省 4；纯为了省算力）。 */
  waitStep = 4,
  /** 从预测轨迹的哪一拍开始算（缺省 0；拦截站位用玩家到达拍做偏移，避免每格复制 slice）。 */
  startIndex = 0,
): number {
  if (!(bv > 0) || path.length === 0) return -1
  const v = DIR_VECTORS[dir]
  const half = bulletSize / 2
  let best = -1
  for (let fireAt = 0; fireAt <= Math.max(0, maxWait); fireAt += fireAt === 0 ? 1 : waitStep) {
    for (let t = 1; startIndex + fireAt + t < path.length; t++) {
      const e = path[startIndex + fireAt + t]!
      const bx = px + v.dx * bv * t
      const by = py + v.dy * bv * t
      if (bx < -half || by < -half || bx > GRID * CELL + half || by > GRID * CELL + half) break
      // 本拍子弹矩形覆盖的格：撞 brick/steel/base 就作废（水不挡子弹）
      const c0 = Math.floor((bx - half) / CELL)
      const c1 = Math.floor((bx - half + bulletSize - 1) / CELL)
      const r0 = Math.floor((by - half) / CELL)
      const r1 = Math.floor((by - half + bulletSize - 1) / CELL)
      let blocked = false
      for (let r = r0; r <= r1 && !blocked; r++) {
        for (let c = c0; c <= c1; c++) {
          if (r < 0 || r >= GRID || c < 0 || c >= GRID) {
            blocked = true
            break
          }
          const tile = world.tileMap.grid[r]![c]!
          if (tile === 'steel' || tile === 'base' || tile === 'brick') {
            blocked = true
            break
          }
        }
      }
      if (blocked) break
      // 命中判定：子弹矩形 ∩ 敌人矩形
      if (
        bx - half < e.x + enemyW &&
        bx + half > e.x &&
        by - half < e.y + enemyH &&
        by + half > e.y
      ) {
        const eta = fireAt + t
        if (best < 0 || eta < best) best = eta
        break // 这一发已是最早，换更晚的开火拍没有意义（fireAt 递增）
      }
    }
    if (best >= 0 && fireAt === 0) return best
  }
  return best
}

/** 引擎口径的炮口位置（左上角；与 `shot-model.shotSpawnAt*` 同一公式）。 */
export function muzzlePoint(
  x: number,
  y: number,
  w: number,
  h: number,
  dir: Direction,
): { x: number; y: number } {
  return {
    x: shotSpawnAtX(x, w, dir),
    y: shotSpawnAtY(y, h, dir),
  }
}

/**
 * 南下直射威胁的最佳拦截格（用户口径 2026-12-17）：按双方当前位置与速度预测敌车轨迹
 * （沿当前方向直行到底；撞底行后按基地所在侧沿底行横行预测），再用玩家实测速度 BFS
 * 找「到达后可最早真实命中」的格子；同命中拍优先路程短。返回坦克左上角格。
 */
export function southLaneInterceptCell(
  world: World,
  player: Tank,
  enemy: Tank,
  opts?: { horizon?: number; maxWalk?: number; waitAtDest?: number },
): Cell | null {
  const horizon = Math.max(40, opts?.horizon ?? 240)
  const maxWalk = Math.max(4, opts?.maxWalk ?? 24)
  const wait = Math.max(0, opts?.waitAtDest ?? 96)
  const raw = predictEnemyPath(enemy, horizon, world)
  if (raw.length === 0) return null
  const path = raw.slice()
  // 南下到底行后，按基地一侧补上沿底行的预测段（g0：右上角南下到底行再左行拆家）。
  if (enemy.dir === 'down' && path.length < horizon) {
    const last = path[path.length - 1]!
    const bottomY = (GRID - 2) * CELL
    if (last.y >= bottomY - CELL / 2) {
      const bp = world.tileMap.getBasePos()
      const goLeft = bp ? last.x + enemy.w / 2 > bp.x : true
      const sp = Math.hypot(enemy.vx, enemy.vy) || enemy.speed || 1
      let x = last.x
      const y = last.y
      while (path.length < horizon) {
        const nx = x + (goLeft ? -sp : sp)
        if (footprintBlocked(world, nx, y, enemy.w, enemy.h)) break
        x = nx
        path.push({ x, y })
      }
    }
  }
  const pc = tankCellOf(player)
  const walk = walkDistField(world.tileMap, pc, maxWalk)
  const ticksPerCell = Math.max(2, CELL / Math.max(0.5, player.speed > 0 ? player.speed : 1))
  // 轨迹经过的行/列预筛：只对同弹道行（横射）或同弹道列（竖射）的候选格算命中。
  const rowOk = new Uint8Array(25)
  const colOk = new Uint8Array(25)
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!
    const r0 = Math.max(0, Math.floor((p.y - 12) / CELL))
    const r1 = Math.min(24, Math.floor((p.y + enemy.h + 12) / CELL))
    for (let r = r0; r <= r1; r++) rowOk[r] = 1
    const c0 = Math.max(0, Math.floor((p.x - 12) / CELL))
    const c1 = Math.min(24, Math.floor((p.x + enemy.w + 12) / CELL))
    for (let c = c0; c <= c1; c++) colOk[c] = 1
  }
  let bestCell: Cell | null = null
  let bestScore = Infinity
  let bestArrive = Infinity
  const eCell = tankCellOf(enemy)
  for (let row = 0; row <= 24; row++) {
    for (let col = 0; col <= 24; col++) {
      if (!rowOk[row] && !colOk[col]) continue
      const d = walk[row * 25 + col]!
      if (d < 0) continue
      if (Math.abs(col - eCell.col) <= 1 && Math.abs(row - eCell.row) <= 1) continue
      if (footprintBlocked(world, col * CELL, row * CELL, player.w, player.h)) continue
      const arrive = Math.ceil(d * ticksPerCell)
      if (arrive >= path.length - 1) continue
      let hit = -1
      for (let i = 0; i < AIM_DIRS4.length; i++) {
        const dir = AIM_DIRS4[i]!
        if ((dir === 'left' || dir === 'right') && !rowOk[row]) continue
        if ((dir === 'up' || dir === 'down') && !colOk[col]) continue
        if (baseInLineCell(world, col, row, dir)) continue
        const m = muzzlePoint(col * CELL, row * CELL, player.w, player.h, dir)
        // muzzlePoint 给的是子弹左上角；earliestHitAlongPath 的 (px,py) 是**子弹中心**
        // （地形/命中均按 px±BULLET/2 判定）。少加这半颗子弹会把 4px 弹带整体左/上偏 2px，
        // 把弹带压到钢墙的站位误判成可开火（g13 0:06：站 (11,10) 向下被 col12 钢挡死）。
        const t = earliestHitAlongPath(
          world,
          m.x + BULLET / 2,
          m.y + BULLET / 2,
          player.bulletSpeed,
          dir,
          path,
          enemy.w,
          enemy.h,
          BULLET,
          wait,
          4,
          arrive,
        )
        if (t >= 0 && (hit < 0 || arrive + t < hit)) hit = arrive + t
      }
      if (hit < 0) continue
      // 最快路径优先：得分 = 最早命中拍 + 到达拍，避免为了早几拍命中横穿整张图。
      const score = hit + 1.0 * arrive
      if (score < bestScore || (score === bestScore && arrive < bestArrive)) {
        bestScore = score
        bestArrive = arrive
        bestCell = { col, row }
      }
    }
  }
  return bestCell
}

/**
 * 远端 `southStrikeThreat` 南下车南下路径近旁站位（用户口径 2026-12-29 hard-s03 t4300）：
 * 替代 south-intercept 选出的远端同排横射格，把候选限制在敌车南下路径邻近带（top-left 列 ±2 格）
 * 且「离路径比玩家当前位置更近、行不高于玩家当前行（不往北拉）」的格，优先「不迟到于敌车经过 +
 * 早命中」，供先侧击、再并道背击；只由 trySouthIntercept 在其原刷新节拍调用，不动其它站位分支。
 */
export function southPathEscortCell(
  world: World,
  player: Tank,
  enemy: Tank,
  opts?: { keep?: Cell | null },
): Cell | null {
  const horizon = 260
  const raw = predictEnemyPath(enemy, horizon, world)
  if (raw.length === 0) return null
  const path = raw.slice()
  if (path.length < horizon) {
    const last = path[path.length - 1]!
    const bottomY = (GRID - 2) * CELL
    if (last.y >= bottomY - CELL / 2) {
      const bp = world.tileMap.getBasePos()
      const goLeft = bp ? last.x + enemy.w / 2 > bp.x : true
      const sp = Math.hypot(enemy.vx, enemy.vy) || enemy.speed || 1
      let x = last.x
      const y = last.y
      while (path.length < horizon) {
        const nx = x + (goLeft ? -sp : sp)
        if (footprintBlocked(world, nx, y, enemy.w, enemy.h)) break
        x = nx
        path.push({ x, y })
      }
    }
  }
  const pc = tankCellOf(player)
  const walk = walkDistField(world.tileMap, pc, 24)
  const ticksPerCell = Math.max(2, CELL / Math.max(0.5, player.speed > 0 ? player.speed : 1))
  const rowOk = new Uint8Array(GRID)
  const colOk = new Uint8Array(GRID)
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!
    const r0 = Math.max(0, Math.floor((p.y - 12) / CELL))
    const r1 = Math.min(GRID - 1, Math.floor((p.y + enemy.h + 12) / CELL))
    for (let r = r0; r <= r1; r++) rowOk[r] = 1
    const c0 = Math.max(0, Math.floor((p.x - 12) / CELL))
    const c1 = Math.min(GRID - 1, Math.floor((p.x + enemy.w + 12) / CELL))
    for (let c = c0; c <= c1; c++) colOk[c] = 1
  }
  const eCell = tankCellOf(enemy)
  const mLeft = shotSpawnAtX(enemy.x, enemy.w, 'down')
  const mRight = mLeft + BULLET
  const minC = Math.max(0, eCell.col - 2)
  const maxC = Math.min(GRID - 1, eCell.col + 2)
  const minR = Math.max(0, eCell.row - 2)

  const scoreAt = (col: number, row: number): number => {
    if (col < minC || col > maxC || row < minR || row < pc.row || row > GRID - 2) return Infinity
    if (Math.abs(col - eCell.col) >= Math.abs(pc.col - eCell.col)) return Infinity
    const d = walk[row * 25 + col]!
    if (d < 0) return Infinity
    const arrive = Math.ceil(d * ticksPerCell)
    if (arrive >= path.length - 1) return Infinity
    if (Math.abs(col - eCell.col) <= 1 && Math.abs(row - eCell.row) <= 1) return Infinity
    const px = col * CELL
    const py = row * CELL
    if (footprintBlocked(world, px, py, player.w, player.h)) return Infinity
    if (py + player.h > enemy.y && px < mRight + 4 && px + player.w > mLeft - 4) return Infinity
    const cx = px + player.w / 2
    const cy = py + player.h / 2
    let bestIdx = 0
    let bestD2 = Infinity
    for (let i = 0; i < path.length; i++) {
      const dx = path[i]!.x + enemy.w / 2 - cx
      const dy = path[i]!.y + enemy.h / 2 - cy
      const d2 = dx * dx + dy * dy
      if (d2 < bestD2) {
        bestD2 = d2
        bestIdx = i
      }
    }
    const late = Math.max(0, arrive - bestIdx)
    let hit = -1
    for (let i = 0; i < AIM_DIRS4.length; i++) {
      const dir = AIM_DIRS4[i]!
      if ((dir === 'left' || dir === 'right') && !rowOk[row]) continue
      if ((dir === 'up' || dir === 'down') && !colOk[col]) continue
      if (baseInLineCell(world, col, row, dir)) continue
      const m = muzzlePoint(px, py, player.w, player.h, dir)
      const t = earliestHitAlongPath(
        world,
        m.x + BULLET / 2,
        m.y + BULLET / 2,
        player.bulletSpeed,
        dir,
        path,
        enemy.w,
        enemy.h,
        BULLET,
        90,
        3,
        arrive,
      )
      if (t >= 0 && (hit < 0 || arrive + t < hit)) hit = arrive + t
    }
    if (hit < 0) return Infinity
    return late * 4.0 + arrive * 0.6 + hit * 0.4
  }

  let bestCell: Cell | null = null
  let bestScore = Infinity
  for (let row = minR; row <= GRID - 2; row++) {
    for (let col = minC; col <= maxC; col++) {
      const s = scoreAt(col, row)
      if (s < bestScore) {
        bestScore = s
        bestCell = { col, row }
      }
    }
  }
  const keep = opts?.keep
  if (keep) {
    const ks = scoreAt(keep.col, keep.row)
    if (ks < Infinity && (bestCell === null || ks <= bestScore * 1.3 + 20)) return keep
  }
  return bestCell
}

/**
 * 「停 vs 移动一两格」的站位决策（用户口径 2026-12-12）：
 *
 * 对这一发**打不中的枪直接放弃**，转而算：
 *   · 留在原地要等多少拍才有能打中的时机；
 *   · 向 8 邻域移动一格（约 16 拍路程）后，能不能更早拿到命中时机；
 *   · 并且尽量选「不在敌方炮口轴线上」的格（`inEnemyLane`，避免拿命换输出）。
 * 所有时机都用**敌人撞墙即停**的预测轨迹算（`predictEnemyPath`），不是匀速外推。
 */
export function pickStanceByPath(
  world: World,
  player: Tank,
  enemy: Tank,
  opts?: {
    /** 每格路程折算拍数（缺省按玩家速度算）。 */
    ticksPerCell?: number
    /** 预测轨迹长度（拍，缺省 90）。 */
    horizon?: number
    /** 路程上限（拍，缺省 60 = 约 4 格）。 */
    maxArrive?: number
    /** 被敌方炮口覆盖的惩罚（拍，缺省 25）。 */
    lanePenalty?: number
    /** 「原地」允许等多少拍再开火（缺省 80）。 */
    maxWait?: number
    /** eta 上限（拍，缺省 80）：超过就不值得等（目标可能永远不进来）。 */
    etaCap?: number
    /** 额外候选（旧评分选出的「追」目标格）：放进**同一把 ETA 尺子**比较，避免两套尺度来回切。 */
    extra?: { col: number; row: number } | null
    /** 外部锁定的预测轨迹（缺省自己算）。锁定是为了避免「我一动、敌人就转向」的自激抖动。 */
    path?: readonly PathPoint[]
    /** 候选半径（缺省 1 = 9 邻域；2 = 25 邻域）。 */
    radius?: number
    /** 走到候选格后允许**等多少拍再开火**（缺省 0 = 只算落地即打）。 */
    waitAtDest?: number
    /** 额外把「敌人 `pathAt` 拍后的预测位置」周围 3×3 纳入候选（0 = 关）。 */
    pathAt?: number
  },
): { cell: { col: number; row: number }; eta: number } | null {
  const speed = player.speed > 0 ? player.speed : 1
  const ticksPerCell = opts?.ticksPerCell ?? Math.max(4, CELL / speed)
  const horizon = Math.max(20, opts?.horizon ?? 175)
  const maxArrive = Math.max(1, opts?.maxArrive ?? 60)
  const lanePenalty = opts?.lanePenalty ?? 25
  // 「原地等 d 拍再开火」的上限。预测轨迹默认 175 拍 = 等 80 拍 + 子弹飞 95 拍。
  const maxWait = Math.max(0, opts?.maxWait ?? 80)
  const etaCap = Math.max(1, opts?.etaCap ?? 30)
  const playerBulletSize = BULLET
  const pc = tankCellOf(player)
  const path = opts?.path ?? predictEnemyPath(enemy, horizon, world)

  let bestCol = -1
  let bestRow = -1
  let bestEta = Infinity
  let bestScore = -Infinity
  const consider = (col: number, row: number): void => {
    if (col < 0 || col >= 25 || row < 0 || row >= 25) return
    if (footprintBlocked(world, col * CELL, row * CELL, player.w, player.h)) return
    const arrive = (Math.abs(col - pc.col) + Math.abs(row - pc.row)) * ticksPerCell
    if (arrive > maxArrive || arrive >= path.length) return
    const isHere = col === pc.col && row === pc.row
    const sub = path.slice(arrive)
    let bestT = -1
    for (let i = 0; i < AIM_DIRS4.length; i++) {
      const dir = AIM_DIRS4[i]!
      if (baseInLineCell(world, col, row, dir)) continue
      // ⚠ 子弹从**炮口**出生（引擎 `tryFire`：中心 − BULLET/2 + dir·半格），不是坦克中心。
      // 用中心当起点会整整差 16px —— 远距命中会被系统性判成「差 1px 打不到」。
      const m = muzzlePoint(col * CELL, row * CELL, player.w, player.h, dir)
      // 「原地」允许等到目标走进子弹的列再开火（人就是这么打的）；移动过去的格默认只算落地即打。
      // `waitAtDest`（A/B）：允许在目的地等——「走到敌人前方等它进线」必须能表达，否则
      // 只能选「现在能打」的格 ⇒ 永远在追尾巴（玩家 1px/拍 < 敌车 1.5px/拍）。
      const wait = isHere ? maxWait : Math.max(0, opts?.waitAtDest ?? 0)
      const t = earliestHitAlongPath(
        world,
        m.x + playerBulletSize / 2,
        m.y + playerBulletSize / 2,
        player.bulletSpeed,
        dir,
        sub,
        enemy.w,
        enemy.h,
        playerBulletSize,
        wait,
      )
      if (t >= 0 && (bestT < 0 || t < bestT)) bestT = t
    }
    if (bestT < 0) return
    const eta = arrive + bestT
    if (eta > etaCap) return
    const seen = inEnemyLane(world, { col, row }, 6)
    const score = -eta - (seen ? lanePenalty : 0)
    if (score > bestScore) {
      bestScore = score
      bestEta = eta
      bestCol = col
      bestRow = row
    }
  }

  const radius = Math.max(1, Math.min(3, opts?.radius ?? 1))
  for (let dc = -radius; dc <= radius; dc++) {
    for (let dr = -radius; dr <= radius; dr++) consider(pc.col + dc, pc.row + dr)
  }
  if (opts?.pathAt && opts.pathAt < path.length) {
    // 「敌人 20 拍后会在哪」周围 3×3：拦截点只取一个（贪心），避免把整条轨迹铺成候选。
    const p = path[opts.pathAt]!
    const c = Math.floor(p.x / CELL)
    const r = Math.floor(p.y / CELL)
    for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) consider(c + dc, r + dr)
  }
  if (opts?.extra) consider(opts.extra.col, opts.extra.row)
  if (bestCol < 0) return null
  return { cell: { col: bestCol, row: bestRow }, eta: bestEta }
}

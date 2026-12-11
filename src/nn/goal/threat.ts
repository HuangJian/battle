/**
 * threat.ts — A* 每格威胁成本（用户 2026-12-10：把受击从「闪避层硬扛」改成「路线绕开」）。
 *
 * 背景：pickup 550 场景里执行器受击 4,928 / 人类 2,992，但 512/550 局零受击、
 * 前 14 局占一半伤害 —— 差距集中在「沿路走进敌人火线」。L0 dodge 只能在被瞄准后
 * 横移一拍，实测既躲不开（g21-t1555 那一拍正是 dodge 自己走进弹道的）又会
 * 强行换向 + 重规划，把路线拉长（g65-t5936 462→132 拍）。
 *
 * 做法：把 `utils/pathfind` 已经支持、但生产者被 M0.5 退休的 `threatCosts`
 * 重新接上（§69 基础设施保留）。两类威胁：
 *   ① **已在飞的敌弹**：沿弹道逐格投影，若「子弹到达拍 ≈ 玩家到达拍」（±窗口），
 *      该格记罚 —— A* 自然绕开「会和子弹同时到」的格子；
 *   ② **敌方炮口射线**（还没开的枪）：沿敌人当前朝向投影，按距离衰减记小罚 ——
 *      路线尽量别贴着别人的枪口走。
 *
 * 纯函数、无 RNG、每拍一次 O(弹数×格 + 敌数×格)，只在重规划时算。
 */
import { CELL, GRID, TICK_MS } from '../../constants'
import { DIR_VECTORS } from '../../utils/direction'
import type { Cell } from '../../utils/grid-search'
import type { Tank } from '../../types'
import { LANE_BULLET_TICKS, LANE_CROSS_TICKS } from './tuning'
import type { World } from '../../game/World'

/** 已飞敌弹的时间对齐窗口（拍）—— A* 每格成本用。 */
export const THREAT_WINDOW_TICKS = 8
/**
 * 「这一步要不要迈出去」的动态门窗口（拍）：比 A* 那个更紧，因为这里是**换一步走**，
 * 太松会把大量「擦身而过」的弹也当成拦路虎 ⇒ 频繁偏离、烧完成率。
 */
export const THREAT_STEP_WINDOW_TICKS = 5
/** 已飞敌弹的格罚（A* 步代价单位：空地=1）。 */
export const THREAT_BULLET_PENALTY = 3
/** 弹道投影长度（格）。 */
export const THREAT_BULLET_MAX_CELLS = 24

/**
 * 敌方射线（未开的枪）的格罚上限。
 *
 * **2026-12-11 强度扫描后缺省 0（关）**：修掉 `chooseAim` 的尺寸 bug 后这个旋钮第一次真正
 * 生效，550 pickup 片段上 0/1.2/3/6 的读数：受击 2,306 / 2,350 / 2,350 / 2,350，命中
 * 255 / 251 / 251 / 248 ⇒ 大于 1.2 完全无收益，而 1.2 本身比 0 **多 44 伤害 / 少 4 命中**
 * （与「沿途开火」选路叠加时互相抵消）。收路线的收益来自 `fire-route`，不是火线罚。
 * 保留旋钮供其它语料/关卡复用；`--lane-penalty N` 可重新打开。
 */
export const THREAT_LANE_PENALTY = 0
export const THREAT_LANE_FALLOFF = 0.12
/** 敌方射线投影长度（格）。 */
export const THREAT_LANE_MAX_CELLS = 14
/**
 * 「这一步要不要迈出去」动态门：目的地格与敌弹时间对齐就停一拍；
 * 连续停超过这个拍数就强制走（避免被一发给钉死）。
 */
export const THREAT_STEP_MAX_HOLDS = 16
/** 动态门认的「敌射线」距离上限（格）：再远就算被照也不值得停步。 */
export const THREAT_STEP_LANE_CELLS = 8

/**
 * 计算本拍 A* 每格威胁成本（`row*GRID+col`，与 `pathfind` 内部 cellKey 同约定）。
 * 返回全新数组；调用方（controller）按拍缓存。
 */
export function buildThreatCosts(
  world: World,
  fromCell: Cell,
  /** 敌方炮口射线的格罚上限（缺省 `THREAT_LANE_PENALTY`；A/B 扫描用）。 */
  lanePenalty = THREAT_LANE_PENALTY,
  /** 敌方炮口射线投影长度（格）。 */
  laneCells = THREAT_LANE_MAX_CELLS,
  /**
   * 定时定价（缺省关）：只罚「我到达时它正好在开枪窗口里」的火线格 —— 敌人刚开过枪
   * （cd 大）时火线格免费，A* 自然把跨线排进安全窗口，而不是到路口才判断。
   */
  laneTiming = false,
): Float64Array {
  const buf = new Float64Array(GRID * GRID)
  const p = world.player
  if (!p || !p.alive) return buf
  const ps = p.speed > 0.1 ? p.speed : 1

  // ① 已在飞的敌弹
  const bullets = world.bullets
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer) continue
    if (b.allegiance !== 'enemy') continue
    const v = DIR_VECTORS[b.dir]
    const speed = b.speed > 0.1 ? b.speed : 1
    const bcx = b.x + b.w / 2
    const bcy = b.y + b.h / 2
    for (let d = 0; d <= THREAT_BULLET_MAX_CELLS * CELL; d += CELL) {
      const fx = bcx + v.dx * d
      const fy = bcy + v.dy * d
      if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const terrain = world.tileMap.get(col, row)
      if (terrain === 'brick' || terrain === 'steel') break
      // 子弹到达该格还要 d/speed 拍；玩家从 fromCell 过去要 manhattan 格 ÷ 速度。
      const bulletTick = d / speed
      const playerTick = ((Math.abs(col - fromCell.col) + Math.abs(row - fromCell.row)) * CELL) / ps
      if (
        bulletTick >= playerTick - THREAT_WINDOW_TICKS &&
        bulletTick <= playerTick + THREAT_WINDOW_TICKS
      ) {
        const idx = row * GRID + col
        if (buf[idx]! < THREAT_BULLET_PENALTY) buf[idx] = THREAT_BULLET_PENALTY
      }
    }
  }

  // ② 敌方炮口射线（未开的枪）—— `lanePenalty <= 0` 时整段跳过（缺省关）。
  if (!(lanePenalty > 0)) return buf
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const v = DIR_VECTORS[e.dir]
    const m = muzzleOfTank(e)
    for (let step = 1; step <= laneCells; step++) {
      const fx = m.x + v.dx * step * CELL
      const fy = m.y + v.dy * step * CELL
      if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const terrain = world.tileMap.get(col, row)
      if (terrain === 'brick' || terrain === 'steel' || terrain === 'base') break
      const idx = row * GRID + col
      let cost = lanePenalty * Math.max(0, 1 - step * THREAT_LANE_FALLOFF)
      if (laneTiming && cost > 0) {
        // 我到达这一格 ≈ manhattan 格数 × 格宽 / 速度；跨过火线还要 ~2 格，
        // 子弹在火线里再飞 ~12 拍。敌人的开枪拍落进这个区间 ⇒ 危险，否则免费。
        const arrive = ((Math.abs(col - fromCell.col) + Math.abs(row - fromCell.row)) * CELL) / ps
        const iv = e.nextFireInterval ?? 0
        const since = world.frame * TICK_MS - (e.lastFire ?? -9999)
        const cd = iv > 0 ? Math.max(0, Math.ceil((iv - since) / TICK_MS)) : 0
        if (cd > arrive + LANE_CROSS_TICKS + LANE_BULLET_TICKS) cost = 0
      }
      if (cost > buf[idx]!) buf[idx] = cost
    }
  }

  return buf
}

/**
 * 单格威胁（每拍用，只看**已在飞的敌弹**）：子弹到达 `cell` 的拍数 ≈ 玩家从 `fromCell`
 * 过去的拍数（±窗口）时给 `THREAT_BULLET_PENALTY`。比 `buildThreatCosts` 便宜得多
 * （只算一格），供「这一步要不要迈出去」的动态门使用。
 */
export function threatAt(
  world: World,
  cell: Cell,
  fromCell: Cell,
  windowTicks = THREAT_STEP_WINDOW_TICKS,
): number {
  const p = world.player
  if (!p || !p.alive) return 0
  const ps = p.speed > 0.1 ? p.speed : 1
  // 坦克是 2×2 足迹：子弹只要穿过**落点足迹**的任一格都算「会落在前进位置」。
  // （按单格精确匹配会漏掉绝大多数真实命中 —— 坦克中心常压在格线上。）
  const foot: Cell[] = [cell]
  if (cell.col + 1 < GRID) foot.push({ col: cell.col + 1, row: cell.row })
  if (cell.row + 1 < GRID) foot.push({ col: cell.col, row: cell.row + 1 })
  if (cell.col + 1 < GRID && cell.row + 1 < GRID)
    foot.push({ col: cell.col + 1, row: cell.row + 1 })
  const tickOf = (c: Cell): number =>
    ((Math.abs(c.col - fromCell.col) + Math.abs(c.row - fromCell.row)) * CELL) / ps

  const bullets = world.bullets
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    const v = DIR_VECTORS[b.dir]
    const speed = b.speed > 0.1 ? b.speed : 1
    const bcx = b.x + b.w / 2
    const bcy = b.y + b.h / 2
    for (let d = 0; d <= THREAT_BULLET_MAX_CELLS * CELL; d += CELL) {
      const fx = bcx + v.dx * d
      const fy = bcy + v.dy * d
      if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const terrain = world.tileMap.get(col, row)
      if (terrain === 'brick' || terrain === 'steel') break
      const bulletTick = d / speed
      for (let k = 0; k < foot.length; k++) {
        const f = foot[k]!
        if (f.col !== col || f.row !== row) continue
        const playerTick = tickOf(f)
        if (bulletTick >= playerTick - windowTicks && bulletTick <= playerTick + windowTicks) {
          return THREAT_BULLET_PENALTY
        }
      }
    }
  }
  return 0
}

/**
 * 两格中心之间是否被砖/钢/基地挡住（Bresenham，端点不计）。
 * 只用于「敌人看不看得见我」：地形是唯一遮挡物（坦克不挡视线）。
 */
function lineBlocked(world: World, a: Cell, b: Cell): boolean {
  let x0 = a.col
  let y0 = a.row
  const x1 = b.col
  const y1 = b.row
  const dx = Math.abs(x1 - x0)
  const dy = Math.abs(y1 - y0)
  const sx = x0 < x1 ? 1 : -1
  const sy = y0 < y1 ? 1 : -1
  let err = dx - dy
  for (;;) {
    if (x0 === x1 && y0 === y1) return false
    const e2 = 2 * err
    if (e2 > -dy) {
      err -= dy
      x0 += sx
    }
    if (e2 < dx) {
      err += dx
      y0 += sy
    }
    if (x0 === x1 && y0 === y1) return false
    const t = world.tileMap.get(x0, y0)
    if (t === 'brick' || t === 'steel' || t === 'base') return true
  }
}

/**
 * 敌车 `e` 是否看得见玩家（中心到中心无地形遮挡）。
 * 用于「等窗口」：看得见时停下来等 = 给它 10+ 拍转身瞄准，必须禁止。
 */
export function enemySeesPlayer(world: World, e: Tank, player: Tank): boolean {
  const ec = {
    col: Math.floor((e.x + e.w / 2) / CELL),
    row: Math.floor((e.y + e.h / 2) / CELL),
  }
  const pc = {
    col: Math.floor((player.x + player.w / 2) / CELL),
    row: Math.floor((player.y + player.h / 2) / CELL),
  }
  return !lineBlocked(world, ec, pc)
}

/**
 * 是否**任何**敌车看得见玩家。等窗口只能用这个：只看「挡路那辆」不够 ——
 * 逐拍实测 171 个等待拍全部在**另一辆**车的视线里（`tmp/fire-gap-lw3`）。
 */
export function anyEnemySeesPlayer(world: World, player: Tank): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemySeesPlayer(world, e, player)) return true
  }
  return false
}

/** 2×2 足迹的四格（越界丢弃；与 `goal/grid.tankCell` 的左上角口径一致）。 */
export function footprintCells(cell: Cell): Cell[] {
  const out: Cell[] = [cell]
  if (cell.col + 1 < GRID) out.push({ col: cell.col + 1, row: cell.row })
  if (cell.row + 1 < GRID) out.push({ col: cell.col, row: cell.row + 1 })
  if (cell.col + 1 < GRID && cell.row + 1 < GRID) out.push({ col: cell.col + 1, row: cell.row + 1 })
  return out
}

/**
 * 敌车 `e` 是否看得见 2×2 足迹 `cell`（任一格中心无砖/钢/基地遮挡）。
 * 用**足迹**而不是中心格：坦克 32×32，子弹擦到任一角都算命中，只查中心会
 * 把「半个车身露在墙角外」误判成掩体后。
 */
export function enemySeesCell(world: World, e: Tank, cell: Cell): boolean {
  const ec = {
    col: Math.floor((e.x + e.w / 2) / CELL),
    row: Math.floor((e.y + e.h / 2) / CELL),
  }
  const cells = footprintCells(cell)
  for (let i = 0; i < cells.length; i++) {
    if (!lineBlocked(world, ec, cells[i]!)) return true
  }
  return false
}

/**
 * 路线层掩体的每格折扣（A* 步代价单位，值域 `[0, 1)`——必须小于 1，否则步代价会 ≤ 0）。
 * 冷却中折扣更重：这时「站在墙后」真的能省下一次挨打，而枪已就绪时站在墙后反而挡自己。
 */
export const COVER_ROUTE_BONUS_COOLING = 0.45
export const COVER_ROUTE_BONUS_READY = 0.2

/**
 * 每格掩体收益（`row*GRID+col`，与 `pathfind` 同约定）：**没有任何敌车看得见**的格记正收益，
 * 冷却中 `COVER_ROUTE_BONUS_COOLING`、枪已就绪 `COVER_ROUTE_BONUS_READY`。
 *
 * 与 `buildThreatCosts` 互补：威胁图是「别撞上已经瞄着我的东西」，掩体图是「提前走到
 * 敌人打不到我的位置」——后者才是人类「慢 + 站在安全处」的选路版本（R13）。
 * 纯函数、无 RNG；每格 O(敌数×LOS)，只在重规划时算一次（controller 按拍缓存）。
 */
export function buildCoverBonus(
  world: World,
  cooling = COVER_ROUTE_BONUS_COOLING,
  ready = COVER_ROUTE_BONUS_READY,
): Float64Array {
  const buf = new Float64Array(GRID * GRID)
  const p = world.player
  if (!p || !p.alive) return buf
  let enemies = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (e.alive && e.allegiance === 'enemy' && e.spawnTimer <= 0) enemies += 1
  }
  if (enemies === 0) return buf
  const iv = p.nextFireInterval ?? 0
  const since = world.frame * TICK_MS - (p.lastFire ?? -9999)
  const bonus = iv > 0 && since < iv ? cooling : ready
  for (let row = 0; row < GRID; row++) {
    for (let col = 0; col < GRID; col++) {
      if (!anyEnemySeesCell(world, { col, row })) buf[row * GRID + col] = bonus
    }
  }
  return buf
}

/** 是否有**任何**敌车看得见该 2×2 足迹（「停在掩体后」的唯一判据）。 */
export function anyEnemySeesCell(world: World, cell: Cell): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemySeesCell(world, e, cell)) return true
  }
  return false
}

/**
 * `cell` 是否处在**指定敌人**的当前炮口射线内（未开的枪）。逐格检查直到被墙挡。
 * 单独导出给「进火线前等安全窗口」用：需要知道是哪一辆车、它还有几拍开枪。
 */
export function enemyLaneCovers(
  world: World,
  e: { x: number; y: number; w: number; h: number; dir: 'up' | 'down' | 'left' | 'right' },
  cell: Cell,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  const v = DIR_VECTORS[e.dir]
  const m = muzzleOfTank(e)
  for (let step = 1; step <= maxCells; step++) {
    const fx = m.x + v.dx * step * CELL
    const fy = m.y + v.dy * step * CELL
    if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
    const col = Math.floor(fx / CELL)
    const row = Math.floor(fy / CELL)
    const terrain = world.tileMap.get(col, row)
    if (terrain === 'brick' || terrain === 'steel' || terrain === 'base') break
    if (col === cell.col && row === cell.row) return true
  }
  return false
}

/**
 * `cell` 是否处在某个敌人的当前炮口射线内（未开的枪）——「别贴着别人枪口走」。
 * 只认**正前方**射线（敌人想打就得先转向，转向要时间），逐格检查直到被墙挡。
 */
export function inEnemyLane(world: World, cell: Cell, maxCells = THREAT_LANE_MAX_CELLS): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemyLaneCovers(world, e, cell, maxCells)) return true
  }
  return false
}

/** 坦克炮口（与 `aim.muzzleOf` 同口径，避免反向依赖）。 */
function muzzleOfTank(t: {
  x: number
  y: number
  w: number
  h: number
  dir: 'up' | 'down' | 'left' | 'right'
}): {
  x: number
  y: number
} {
  const cx = t.x + t.w / 2
  const cy = t.y + t.h / 2
  switch (t.dir) {
    case 'up':
      return { x: cx, y: cy - t.h / 2 - 2 }
    case 'down':
      return { x: cx, y: cy + t.h / 2 + 2 }
    case 'left':
      return { x: cx - t.w / 2 - 2, y: cy }
    default:
      return { x: cx + t.w / 2 + 2, y: cy }
  }
}

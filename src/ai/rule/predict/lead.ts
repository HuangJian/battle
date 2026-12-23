/**
 * lead.ts — **提前开火时机的概率估算**（不模拟 AI，只用它公开的转向设置）。
 *
 * 用户口径（2026-12-10）：「全量前向模拟 = 作弊」；但可以根据敌人「撞墙会拐弯、到点会重掷方向」
 * 这套**设置**，估算它朝各方向拐弯的概率，从而算出提前开火的命中概率。
 *
 * 依据（`src/ai/TacticalIntelligence.ts` + `src/ai/config.ts` + `src/config/rules.ts`）：
 *   · `none` 档（classic 的 basic 敌）：`thinkTimer = NONE_TURN_MIN_MS + U(0, NONE_TURN_JITTER_MS)`
 *     ⇒ 每 700–1600 ms（42–96 拍）重掷一次方向；重掷时在**当前格可走的方向**上按
 *     `rules.classicDirWeights`（缺省 down 3 / left 1 / right 1 / up 0.35）加权抽；
 *   · 战术档（rookie…commander）：`thinkTimer = TACTICAL_INTERVAL_MS × (0.7…1.3)` = 3.5–6.5 s
 *     （210–390 拍）⇒ 任意 ≤90 拍的弹道内**基本不会重掷**，只有撞墙才拐；
 *   · 撞墙（前缘被地形/边界挡）会立刻重掷，所以「直行到撞墙的那一拍」是硬上界。
 *
 * 于是单发命中概率：
 *   `p = keepDirWeight ^ (期间平均重掷次数)`
 * 其中 `keepDirWeight` = 重掷时恰好又抽回原方向的概率（= 该方向在 open dirs 上的归一权重），
 * 平均重掷次数 = `max(0, (tHit − tMin) / meanInterval)`。直行会撞墙（`tHit > 直行拍数`）⇒ `p = 0`。
 *
 * 这套估算只读 `world.rules` / `aiState.level` / 坦克与地形，**零 RNG、零 AI 前向推演**，
 * 与 `docs/nn/p2-executor.md §4` 的「不做 forward model」口径一致。
 */
import { BULLET, CELL, TICK_MS } from '../../../constants'
import { NONE_TURN_JITTER_MS, NONE_TURN_MIN_MS, TACTICAL_INTERVAL_MS } from '../../config'
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { stepFreeAt } from '../core/grid'
import { muzzleOf } from '../core/shot-model'
import { canBreakSteel, isProtectedBrickCell, isProtectedSteelCell } from '../core/breakable'

export { muzzleOf }

const DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']

/**
 * 重决策窗口（拍）：`mean` = **从现在起**平均还要多久才重掷。
 *
 * 关键口径：`thinkTimer` 是在每次重掷时重置成「最小 + U(0, 抖动)」，而我们是在**任意**时刻
 * 观察敌人 ⇒ 剩余时间不是 [min, max]，而是「残值」：若一轮时长为 T，随机时刻的剩余时间
 * 期望 ≈ T/2。用 [700,1600] 当窗口会系统性高估「这一枪稳」，实测就是这么错的
 * （把 11–42 拍判成 p=1，然后 shoot t030 掉 2.8pp）。
 *
 * 不读 `thinkTimer`：读倒计时 = 知道未来（用户 2026-12-10 口径）。
 */
export function rerollWindowTicks(enemy: Tank): { mean: number } {
  const level = enemy.aiState?.level
  const cycleMs =
    level === undefined || level === 'none'
      ? (NONE_TURN_MIN_MS + NONE_TURN_MIN_MS + NONE_TURN_JITTER_MS) / 2
      : TACTICAL_INTERVAL_MS
  return { mean: cycleMs / 2 / TICK_MS }
}

/**
 * 当前格还能往哪走（与 `pickClassicDirFast` 的 openBuf 同口径：越界/硬障碍/别家坦克都不算）。
 * 用 `stepFreeAt` 探 2×2 足迹；敌车占位用矩形判（同 `tankBlocksStep` 语义，但只看地形那层）。
 */
export function openDirs(world: World, tank: Tank): Direction[] {
  const out: Direction[] = []
  for (const d of DIRS) {
    if (stepFreeAt(world, tank, tank.x, tank.y, d)) out.push(d)
  }
  return out
}

/**
 * 重掷时「又抽回原方向」的概率：`classicDirWeights` 在 open dirs 上归一后取当前方向的权重。
 * 战术档不按权重抽（按目标打分，`routeNoise` 只造成小概率次优）⇒ 用 `1 − routeNoise` 近似，
 * routeNoise 缺省 0.2（`src/ai/config.ts` 各档 0.05–0.4）。
 */
export function keepDirWeight(world: World, enemy: Tank): number {
  const open = openDirs(world, enemy)
  // 四个方向都摆不下 2×2 足迹 ⇒ 这车根本动不了（卡在窄缝里），「重掷后保持原向」无从谈起：
  // 返回 0，让上层退回「当面命中」判定（把敌人当静止目标算），而不是给一个虚高的提前量概率。
  if (open.length === 0) return 0
  const level = enemy.aiState?.level
  if (level === undefined || level === 'none') {
    const w = world.rules.classicDirWeights
    let total = 0
    for (const d of open) total += w[d]
    if (!(total > 0)) return 1 / open.length
    return w[enemy.dir] > 0 && open.includes(enemy.dir) ? w[enemy.dir] / total : 0
  }
  const noise =
    level === 'rookie' ? 0.4 : level === 'soldier' ? 0.22 : level === 'veteran' ? 0.12 : 0.05
  return open.includes(enemy.dir) ? 1 - noise : 0
}

/**
 * 敌人沿当前方向**直行到撞墙**的拍数（撞墙那一刻它会立刻重掷方向 ⇒ 之后不可知）。
 * 只模拟匀速平移 + 地形闸，不模拟 AI 决策。
 */
export function straightRunTicks(world: World, enemy: Tank, horizonTicks: number): number {
  const speed = Math.hypot(enemy.vx, enemy.vy)
  if (!(speed > 0)) return horizonTicks
  let x = enemy.x
  let y = enemy.y
  for (let t = 1; t <= horizonTicks; t++) {
    x += enemy.vx
    y += enemy.vy
    if (hitsTerrain(world, x, y, enemy.w, enemy.h)) return t - 1
  }
  return horizonTicks
}

/** 矩形是否压到砖/钢/水/基地或越界（与 `grid.stepStatus` 同一套硬障碍口径）。 */
function hitsTerrain(world: World, x: number, y: number, w: number, h: number): boolean {
  const c0 = Math.floor(x / CELL)
  const c1 = Math.floor((x + w - 1) / CELL)
  const r0 = Math.floor(y / CELL)
  const r1 = Math.floor((y + h - 1) / CELL)
  if (c0 < 0 || r0 < 0 || c1 >= 26 || r1 >= 26) return true
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const tile = world.tileMap.grid[r]![c]!
      // 水不挡子弹（引擎 `TileMap.blocksBullet`）。
      if (tile === 'brick' || tile === 'steel' || tile === 'base') return true
    }
  }
  return false
}

/**
 * 提前 `tHit` 拍开火、弹道在 `tHit` 拍到达的命中概率估算：
 *   · 直行会先撞墙（`tHit > 直行拍数`）⇒ 0（敌人会拐弯，弹道作废）；
 *   · 否则 `keepDirWeight ^ 期间平均重掷次数`（次数 = `tHit / 平均残值`）。
 */
export function leadProbability(world: World, enemy: Tank, tHit: number): number {
  // 静止的敌人没有「提前量」可言：只有它现在正好在火线上才算数（由 `frozen` 分支处理）。
  // 旧版把 speed=0 当「直行永不撞墙」，于是给了一堆 p≈1 的假提前量，实测 163 发 0 命中。
  if (!(Math.hypot(enemy.vx, enemy.vy) > 0.05)) return 0
  const wall = straightRunTicks(world, enemy, Math.ceil(tHit) + 2)
  if (tHit > wall + 1) return 0
  const { mean } = rerollWindowTicks(enemy)
  const rolls = tHit / Math.max(1, mean)
  return Math.pow(Math.max(0, keepDirWeight(world, enemy)), rolls)
}

/**
 * 弹丸带（6px 矩形）从炮口沿 dir 飞向敌人，到「敌人所在带」之前**最先撞到的地形**。
 * 口径与引擎 `SimulationCombat.bulletHitsTerrain` 一致：按 6px 矩形覆盖的所有格判，
 * 水不挡弹；越界按阻挡处理（旧 `laneClearTo` 同样返回 false）。
 * 返回 null = 一路无遮挡。
 *
 * 2026-12-17（g3 0:15）：旧版只看玩家中心那一条像素射线，且 `shootClassAt` 只查单列、
 * 只认砖 ⇒ 玩家贴着钢墙边缘朝北连打 11 发（弹带 3px 压在钢墙上）、被错开半身位的敌车打死。
 */
function firstFireBandBlock(
  world: World,
  player: Tank,
  enemy: Tank,
  dir: Direction,
): { kind: 'brick' | 'steel' | 'base'; col: number; row: number } | null {
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const m = muzzleOf(player, dir)
  const limit =
    dir === 'up'
      ? enemy.y - CELL
      : dir === 'down'
        ? enemy.y + enemy.h + CELL
        : dir === 'left'
          ? enemy.x - CELL
          : enemy.x + enemy.w + CELL
  const grid = world.tileMap.grid
  let x = m.x
  let y = m.y
  for (let i = 0; i < 400; i++) {
    x += dvx * 4
    y += dvy * 4
    if (
      dir === 'up'
        ? y <= limit
        : dir === 'down'
          ? y >= limit
          : dir === 'left'
            ? x <= limit
            : x >= limit
    ) {
      return null
    }
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) {
      return { kind: 'steel', col: -1, row: -1 }
    }
    const c0 = Math.floor(x / CELL)
    const c1 = Math.floor((x + BULLET - 0.001) / CELL)
    const r0 = Math.floor(y / CELL)
    const r1 = Math.floor((y + BULLET - 0.001) / CELL)
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (rr < 0 || rr >= 26 || cc < 0 || cc >= 26) {
          return { kind: 'steel', col: -1, row: -1 }
        }
        const tile = grid[rr]![cc]!
        // 水不挡子弹（引擎 `TileMap.blocksBullet`）。
        if (tile === 'brick' || tile === 'steel' || tile === 'base') {
          // s36：可拆钢与砖同等（rayBlocked 里按砖处理）；受保护砖按硬墙处理。
          if (tile === 'steel' && canBreakSteel(player) && !isProtectedSteelCell(world, cc, rr)) {
            return { kind: 'brick', col: cc, row: rr }
          }
          if (tile === 'brick' && isProtectedBrickCell(world, cc, rr, player)) {
            return { kind: 'steel', col: cc, row: rr }
          }
          return { kind: tile, col: cc, row: rr }
        }
      }
    }
  }
  return null
}

/**
 * 射线从炮口沿 dir 出发，到「敌人所在带」之前是否没有砖/钢/基地（6px 弹丸带口径）。
 * 用于「差半格也先打一枪」的判据（人类站定对枪时会朝大致方向连打，不要求精确拦截解）。
 */
export function laneClearTo(world: World, player: Tank, enemy: Tank, dir: Direction): boolean {
  const bv = player.bulletSpeed
  if (!(bv > 0)) return false
  return firstFireBandBlock(world, player, enemy, dir) === null
}

/**
 * 「差半格也打」：主轴方向上敌人与我的横向偏差 ≤ 1 格、且射线到敌人所在带无遮挡 ⇒ 可以开枪。
 * 返回开火方向与一个保守概率（人类这类机会球的实测命中率约三成）。
 */
export function looseShotDir(
  world: World,
  player: Tank,
  enemy: Tank,
  maxGapCells = 1,
): { dir: Direction; prob: number } | null {
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = enemy.x + enemy.w / 2
  const ecy = enemy.y + enemy.h / 2
  const vertical = Math.abs(ecy - pcy) >= Math.abs(ecx - pcx)
  const dir: Direction = vertical ? (ecy > pcy ? 'down' : 'up') : ecx > pcx ? 'right' : 'left'
  const gap = vertical ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
  if (gap > maxGapCells * CELL) return null
  if (!laneClearTo(world, player, enemy, dir)) return null
  return { dir, prob: 0.2 }
}

/**
 * 从炮口沿 dir 到「敌人所在带」是否先撞墙（砖在途可拆不算；钢/基地/越界一律挡死）。
 * 2026-12-17（g3 0:15）：旧版只查砖、只扫玩家中心那一条像素线 ⇒ 贴着钢墙的盲射一直开火。
 */
function rayBlocked(world: World, player: Tank, enemy: Tank, dir: Direction): boolean {
  const hit = firstFireBandBlock(world, player, enemy, dir)
  if (!hit) return false
  if (hit.kind !== 'brick') return true
  // 砖：有在途玩家弹会打碎它 ⇒ 可等，不算挡死
  for (const b of world.bullets) {
    if (!b.isPlayer) continue
    const bvx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
    const bvy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
    let bx = b.x
    let by = b.y
    for (let k = 0; k < 120; k++) {
      bx += bvx * b.speed
      by += bvy * b.speed
      if (Math.floor(bx / CELL) === hit.col && Math.floor(by / CELL) === hit.row) {
        return false
      }
      const tile = world.tileMap.grid[Math.floor(by / CELL)]?.[Math.floor(bx / CELL)]
      if (tile === 'brick' || tile === undefined || tile !== 'empty') break
    }
  }
  return true
}

/**
 * 盲射得分：没有精确拦截解时，这一发**值不值得打**（2026-12-10 用户裁定）。
 *
 * 只用世界数据：射线到敌人所在带是否通（含在途弹拆砖的预判）、玩家射轴与敌人的横向差、
 * 敌人是否沿这条轴移动。零 RNG、无 AI 前向模拟——shoot 不要求命中，但弹是稀缺资源
 * （冷却 48 拍），所以只打得分过门的那一发。
 */
export function blindShotScore(world: World, player: Tank, enemy: Tank, dir: Direction): number {
  // 火线被砖（可拆的等）、钢墙或自家基地挡死 ⇒ 这一枪打不到人，盲射分 0。
  // 2026-12-17（用户口径 0:15）：向敌人开火前必须先判断会不会被钢墙挡住；
  // 旧版只挡砖（把「打到钢/基地仍算 shoot」的分类口径当成了开火口径）⇒ 对着钢墙连射 11 发。
  if (rayBlocked(world, player, enemy, dir)) return 0
  const vertical = dir === 'up' || dir === 'down'
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = enemy.x + enemy.w / 2
  const ecy = enemy.y + enemy.h / 2
  // 敌人必须在射线前方
  const forward = vertical
    ? dir === 'down'
      ? ecy - pcy
      : pcy - ecy
    : dir === 'right'
      ? ecx - pcx
      : pcx - ecx
  if (forward <= 0) return 0
  const gap = vertical ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
  // 远程（16–25 格）也要能打：人类在同一射击位对 20 格外的敌人盲射，命中率仍 ~31%
  // （g55）。旧版把 gap>10 格直接判 0，是该类片段整段 0 枪的原因之一。
  const v = vertical ? Math.abs(enemy.vy) : Math.abs(enemy.vx)
  const along = vertical
    ? Math.abs(enemy.vx) < Math.abs(enemy.vy)
    : Math.abs(enemy.vy) < Math.abs(enemy.vx)
  const speedBoost = v > 0.01 && along ? 1.25 : 1
  return 0.35 * Math.exp(-gap / (2 * CELL)) * speedBoost
}

/**
 * 沿 dir 从玩家中心打到地图边界，路上没有砖（= 这一枪会被判 shoot，不是 carve）。
 * 用户口径：**只要不先撞砖就是 shoot**；所以「有没有敌人」不决定能不能开火，
 * 只决定打谁。
 */
export function rayBrickFreeToEdge(world: World, player: Tank, dir: Direction): boolean {
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  let x = player.x + player.w / 2
  let y = player.y + player.h / 2
  for (let i = 0; i < 200; i++) {
    x += dvx * 4
    y += dvy * 4
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return true
    const cc = Math.floor(x / CELL)
    const rr = Math.floor(y / CELL)
    const tile = world.tileMap.grid[rr]![cc]!
    const brickLike =
      tile === 'brick'
        ? !isProtectedBrickCell(world, cc, rr, player)
        : tile === 'steel' && canBreakSteel(player) && !isProtectedSteelCell(world, cc, rr)
    if (brickLike) {
      // 在途玩家弹会打碎它 ⇒ 之后就是通的
      for (const b of world.bullets) {
        if (!b.isPlayer) continue
        const bvx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
        const bvy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
        let bx = b.x
        let by = b.y
        for (let k = 0; k < 120; k++) {
          bx += bvx * b.speed
          by += bvy * b.speed
          if (Math.floor(bx / CELL) === cc && Math.floor(by / CELL) === rr) {
            return true
          }
          const t2 = world.tileMap.grid[Math.floor(by / CELL)]?.[Math.floor(bx / CELL)]
          if (t2 === 'brick' || t2 === undefined || t2 !== 'empty') break
        }
      }
      return false
    }
    // 受保护砖/不可拆钢按硬墙处理（返回 false：不是砖-free）。
    if (tile === 'steel' || tile === 'base') return false
  }
  return true
}

/**
 * 从 (bx,by) 沿 dir 打出这一发，会被判 `shoot` / `carve` / `blocked`：
 *   · 先够到敌车 ⇒ `shoot`；
 *   · 先撞砖 ⇒ `carve`（砖可拆）；
 *   · 先撞钢/基地 ⇒ `blocked`（打不穿；2026-12-17 用户口径 g3 0:15：钢墙挡住却开火）。
 * 判定按 **6px 弹丸带**（引擎 `bulletHitsTerrain` 的矩形覆盖格），不是单列像素线：
 * 玩家停在格边时弹丸跨两格，旧版只看 `floor(bx/CELL)` 那一列会把相邻格的钢墙判成通路。
 * 出界仍算 `shoot`（与 `classifyShot` 同口径）。
 *
 * 性能（2026-12-13，x202 profile：本函数 self ~9.4%）：沿轴解析求「最早命中步」，
 * 每行/列只查弹丸带覆盖的 1–2 格；不重建 `world.allTanks`。
 */
export type ShotClass = 'shoot' | 'carve' | 'blocked'

export function shootClassAt(
  world: World,
  bx: number,
  by: number,
  dir: Direction,
  /** 射击者（缺省 world.player）：s36 可拆钢/保护壁判定按它。 */
  player?: Tank | null,
): ShotClass {
  const self = player !== undefined ? player : world.player
  const canBreak = canBreakSteel(self)
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const W = 26 * CELL
  const H = 26 * CELL
  const STEP = 4
  const N = 26 * (CELL / 4)
  const grid = world.tileMap.grid

  // 弹丸带（6px 矩形）的横向覆盖格（与引擎 bulletHitsTerrain 同口径）。
  const cLo = Math.max(0, Math.floor(bx / CELL))
  const cHi = Math.min(25, Math.floor((bx + BULLET - 0.001) / CELL))
  const rLo = Math.max(0, Math.floor(by / CELL))
  const rHi = Math.min(25, Math.floor((by + BULLET - 0.001) / CELL))

  // 越界步 iOut：原实现在越界那一拍**先**返回 'shoot'（早于坦克/砖判定）。
  let iOut = N + 1
  if (dvx === 0) {
    if (bx < 0 || bx >= W) return 'shoot'
    if (dvy > 0) {
      const i = Math.ceil((H - by) / STEP)
      if (i >= 1 && by + STEP * i >= H) iOut = i
    } else if (dvy < 0) {
      const i = Math.floor(by / STEP) + 1
      if (i >= 1 && by - STEP * i < 0) iOut = i
    }
  } else {
    if (by < 0 || by >= H) return 'shoot'
    if (dvx > 0) {
      const i = Math.ceil((W - bx) / STEP)
      if (i >= 1 && bx + STEP * i >= W) iOut = i
    } else {
      const i = Math.floor(bx / STEP) + 1
      if (i >= 1 && bx - STEP * i < 0) iOut = i
    }
  }
  const iLast = Math.min(N, iOut - 1)

  // 最早命中敌车步（横向按弹丸带判重叠，纵向沿轴区间与旧口径一致）
  let iTank = Infinity
  const tanks = world.allTanks
  for (let ti = 0; ti < tanks.length; ti++) {
    const t = tanks[ti]!
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    let lo: number
    let hi: number
    if (dvx === 0) {
      if (bx + BULLET <= t.x || bx >= t.x + t.w) continue
      if (dvy > 0) {
        lo = Math.ceil((t.y - by) / STEP)
        hi = Math.floor((t.y + t.h - by) / STEP)
      } else if (dvy < 0) {
        lo = Math.ceil((by - t.y - t.h) / STEP)
        hi = Math.floor((by - t.y) / STEP)
      } else {
        continue
      }
    } else {
      if (by + BULLET <= t.y || by >= t.y + t.h) continue
      if (dvx > 0) {
        lo = Math.ceil((t.x - bx) / STEP)
        hi = Math.floor((t.x + t.w - bx) / STEP)
      } else {
        lo = Math.ceil((bx - t.x - t.w) / STEP)
        hi = Math.floor((bx - t.x) / STEP)
      }
    }
    if (lo < 1) lo = 1
    if (lo > hi) continue
    if (lo < iTank) iTank = lo
  }

  // 最早墙体步（砖/钢/基地）：沿射线逐行/列推进，弹丸带覆盖的格全查；
  // 行/列进入步随方向单调 ⇒ 首次命中即最早，找到即停。
  let iWall = Infinity
  let wallBlocked = false
  if (dvx === 0) {
    const rStart = dvy > 0 ? rLo : rHi
    const rEnd = dvy > 0 ? 25 : 0
    for (let r = rStart; dvy > 0 ? r <= rEnd : r >= rEnd; r += dvy > 0 ? 1 : -1) {
      const iLo =
        dvy > 0
          ? Math.floor((r * CELL - BULLET - by) / STEP) + 1
          : Math.floor((by - (r + 1) * CELL) / STEP) + 1
      const iHi =
        dvy > 0
          ? Math.ceil(((r + 1) * CELL - by) / STEP) - 1
          : Math.ceil((by + BULLET - r * CELL) / STEP) - 1
      const i = iLo < 1 ? 1 : iLo
      if (i > iHi) continue
      if (i > iLast) break
      let steel = false
      let brick = false
      for (let c = cLo; c <= cHi; c++) {
        const tile = grid[r]![c]!
        if (tile === 'base') steel = true
        else if (tile === 'steel') {
          if (canBreak && !isProtectedSteelCell(world, c, r)) brick = true
          else steel = true
        } else if (tile === 'brick') {
          if (isProtectedBrickCell(world, c, r, self)) steel = true
          else brick = true
        }
      }
      if (steel || brick) {
        iWall = i
        wallBlocked = steel
        break
      }
    }
  } else {
    const cStart = dvx > 0 ? cLo : cHi
    const cEnd = dvx > 0 ? 25 : 0
    for (let c = cStart; dvx > 0 ? c <= cEnd : c >= cEnd; c += dvx > 0 ? 1 : -1) {
      const iLo =
        dvx > 0
          ? Math.floor((c * CELL - BULLET - bx) / STEP) + 1
          : Math.floor((bx - (c + 1) * CELL) / STEP) + 1
      const iHi =
        dvx > 0
          ? Math.ceil(((c + 1) * CELL - bx) / STEP) - 1
          : Math.ceil((bx + BULLET - c * CELL) / STEP) - 1
      const i = iLo < 1 ? 1 : iLo
      if (i > iHi) continue
      if (i > iLast) break
      let steel = false
      let brick = false
      for (let r = rLo; r <= rHi; r++) {
        const tile = grid[r]![c]!
        if (tile === 'base') steel = true
        else if (tile === 'steel') {
          if (canBreak && !isProtectedSteelCell(world, c, r)) brick = true
          else steel = true
        } else if (tile === 'brick') {
          if (isProtectedBrickCell(world, c, r, self)) steel = true
          else brick = true
        }
      }
      if (steel || brick) {
        iWall = i
        wallBlocked = steel
        break
      }
    }
  }

  if (iWall <= iLast && (wallBlocked ? iWall <= iTank : iWall < iTank)) {
    return wallBlocked ? 'blocked' : 'carve'
  }
  return 'shoot'
}

/**
 * seal.ts — 基地裸奔时的「封路站位」几何（defend1 族，2026-12-11）。
 *
 * 为什么需要它（实测，`reports/base-defense-20261211.md` + `tools/sim/human-replay/defend-gap.ts`）：
 *   · 执行器（HUNT 锁目标）在全杀光率上已经压过人类（89.6% vs 86.3%）、墙损也更少，
 *     但**丢基地 8.0% vs 人类 3.1%**，在「环墙只剩 4–5 格」的场景里是 16–21% vs 6.9%。
 *   · 逐拍对账（g17-17-t1316，stage 5）：环墙上边已破两格，敌人沿炮口列直射基地；人类把车身
 *     停在 (12,17) —— **2×2 车身压住那条弹道**，那一发打进车身而不是基地；执行器停在 (11,17)
 *     （col 11 的车身 x∈[176,208] 盖不到 x≈222 的弹道），基地 73 拍被拆。
 *   · 全量：人类封路拍 12/段、挡弹 80 发；执行器 6 拍 / 48 发。
 *
 * ⚠ 口径坑（第一版写错过一次）：**弹道不是沿格心走的**。`SimulationCombat.tryFire` 的弹丸
 * 出生点是 `tank.x + w/2 - BULLET/2 + v.dx*(w/2)`，即 6px 宽的弹丸**跨在格边界上**
 * （例：x=222 → 同时压 col 13 与 col 14）。所以判定必须按**弹丸矩形扫过的格**来算，
 * 按 `floor((x+w/2)/CELL)` 取单列会漏判（把「已破洞」看成「还有砖」，机制直接空转）。
 *
 * 本模块只算几何，不做决策。
 */
import { BASE_POS, BULLET, CELL, GRID } from '../../../constants'
import { DIR_DX, DIR_DY, dirIdx } from '../../../utils/direction'
import { shotBandKey, shotSpawnAtX, shotSpawnAtY } from './shot-model'
import type { World } from '../../../game/World'
import type { Bullet, Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { isPassable } from '../../../utils/grid-search'

/**
 * 环墙格（`BASE_POS` 2×2 的上/左/右三边，共 8 格；底边出界）。
 * 与 `src/game/SimulationPowerUps.ts::baseRingPositions` 同口径（那边是私有的，不导出）。
 */
export function isRingCell(col: number, row: number): boolean {
  const bc = BASE_POS.col
  const br = BASE_POS.row
  if (row === br - 1 && col >= bc - 1 && col <= bc + 2) return true
  if (col === bc - 1 && (row === br || row === br + 1)) return true
  return col === bc + 2 && (row === br || row === br + 1)
}

export type LaneHit = 'base' | 'ring' | 'wall' | 'none'

/**
 * 这发在飞敌弹（不改变方向）若继续飞下去，是否会命中基地或环墙砖。
 * 用于「站定对枪护环墙/基地」：只躲开打在玩家身上的那一发，却让它飞进环墙 =
 * 丢了更贵的资产（s34-t87 t4780：东侧 armor 的炮弹穿过去打掉 (14,24) 环墙）。
 * 与 `laneAhead` 同口径按 6px 弹丸矩形扫格；只读、零分配。
 */
export function bulletAheadRingOrBase(world: World, b: Bullet): boolean {
  const di = dirIdx(b.dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return false
  const grid = world.tileMap.grid
  if (dy !== 0) {
    let row = Math.floor(b.y / CELL) + dy
    const col0 = Math.floor(b.x / CELL)
    const col1 = Math.floor((b.x + BULLET - 1) / CELL)
    for (let k = 0; k < 40 && row >= 0 && row < GRID; k++, row += dy) {
      for (let c = col0; c <= col1; c++) {
        if (c < 0 || c >= GRID) continue
        const tt = grid[row]![c]!
        if (tt === 'base') return true
        if (tt === 'brick' || tt === 'steel') return isRingCell(c, row)
      }
    }
    return false
  }
  let col = Math.floor(b.x / CELL) + dx
  const row0 = Math.floor(b.y / CELL)
  const row1 = Math.floor((b.y + BULLET - 1) / CELL)
  for (let k = 0; k < 40 && col >= 0 && col < GRID; k++, col += dx) {
    for (let r = row0; r <= row1; r++) {
      if (r < 0 || r >= GRID) continue
      const tt = grid[r]![col]!
      if (tt === 'base') return true
      if (tt === 'brick' || tt === 'steel') return isRingCell(col, r)
    }
  }
  return false
}

const hitRank = (h: LaneHit): number => (h === 'base' ? 3 : h === 'ring' ? 2 : h === 'wall' ? 1 : 0)

/**
 * 这一发炮（沿当前朝向）先撞到什么。按**弹丸矩形**扫格：
 *   · 同一行/列里只要有砖/钢 ⇒ 被挡住（`'ring'` = 环墙砖、`'wall'` = 别的墙）；
 *   · 没有任何砖而撞到基地格 ⇒ `'base'`（**裸奔**，一发就能拆家）；
 *   · 走到界外什么都没撞到 ⇒ `'none'`。
 */
/**
 * laneAhead 纯 memo：结果只取决于「出生点矩形覆盖的列/行格 + 方向 + 地形 revision」。
 * 用格键（而非像素坐标）⇒ 移动中的敌车只要还在同一格内即可跨拍命中（像素浮点不入键）。
 */
const LA_CACHE_SIZE = 256
const _laDi = new Int8Array(LA_CACHE_SIZE).fill(-1)
const _laBand = new Int32Array(LA_CACHE_SIZE)
const _laTm: Array<World['tileMap'] | null> = Array.from({ length: LA_CACHE_SIZE }, () => null)
const _laRev = new Int32Array(LA_CACHE_SIZE)
const _laHit = new Int8Array(LA_CACHE_SIZE)
const LA_HIT_NAMES: readonly LaneHit[] = ['none', 'base', 'ring', 'wall']
const LA_HIT_CODE: Record<string, number> = { none: 0, base: 1, ring: 2, wall: 3 }

export function laneAhead(world: World, enemy: Tank): LaneHit {
  const di = enemy.dir === 'up' ? 0 : enemy.dir === 'down' ? 1 : enemy.dir === 'left' ? 2 : 3
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return 'none'
  const band = shotBandKey(enemy.x, enemy.y, enemy.w, enemy.h, dx, dy)
  const tm = world.tileMap
  const i = (band * 13 + di * 17) & (LA_CACHE_SIZE - 1)
  if (_laTm[i] === tm && _laRev[i] === tm.revision && _laDi[i] === di && _laBand[i] === band) {
    return LA_HIT_NAMES[_laHit[i]!]!
  }
  const sc0 = ((band >> 15) & 31) - 4
  const sc1 = ((band >> 10) & 31) - 4
  const sr0 = ((band >> 5) & 31) - 4
  const sr1 = (band & 31) - 4
  const res = computeLaneAheadCells(world, enemy, di, dx, dy, sc0, sc1, sr0, sr1)
  _laTm[i] = tm
  _laRev[i] = tm.revision
  _laDi[i] = di
  _laBand[i] = band
  _laHit[i] = LA_HIT_CODE[res] ?? 0
  return res
}

function computeLaneAheadCells(
  world: World,
  _enemy: Tank,
  _di: number,
  dx: number,
  dy: number,
  col0: number,
  col1: number,
  sr0: number,
  sr1: number,
): LaneHit {
  const grid = world.tileMap.grid
  let verdict: LaneHit = 'none'
  if (dy !== 0) {
    let row = sr0 + dy
    for (let k = 0; k < 40 && row >= 0 && row < GRID; k++, row += dy) {
      let blocked: LaneHit = 'none'
      let base = false
      for (let c = col0; c <= col1; c++) {
        if (c < 0 || c >= GRID) continue
        const tt = grid[row]![c]!
        if (tt === 'brick' || tt === 'steel') blocked = isRingCell(c, row) ? 'ring' : 'wall'
        else if (tt === 'base') base = true
      }
      if (blocked !== 'none') {
        if (hitRank(blocked) > hitRank(verdict)) verdict = blocked
        break
      }
      if (base) return 'base'
    }
    return verdict
  }
  let col = col0 + dx
  const row0 = sr0
  const row1 = sr1
  for (let k = 0; k < 40 && col >= 0 && col < GRID; k++, col += dx) {
    let blocked: LaneHit = 'none'
    let base = false
    if (row0 >= 0 && row0 < GRID) {
      const tt0 = grid[row0]![col]!
      if (tt0 === 'brick' || tt0 === 'steel') blocked = isRingCell(col, row0) ? 'ring' : 'wall'
      else if (tt0 === 'base') base = true
    }
    if (row1 >= 0 && row1 < GRID) {
      const tt1 = grid[row1]![col]!
      if (tt1 === 'brick' || tt1 === 'steel') blocked = isRingCell(col, row1) ? 'ring' : 'wall'
      else if (tt1 === 'base') base = true
    }
    if (blocked !== 'none') {
      if (hitRank(blocked) > hitRank(verdict)) verdict = blocked
      break
    }
    if (base) return 'base'
  }
  return verdict
}

/**
 * 2×2 足迹（左上格 `col,row`）是否压在「敌车→基地」的裸奔弹道上 —— 与 `sealPlate` **同几何**
 * （同一 `bulletStart` / 弹丸 4px 副轴跨度 / 敌车与基地之间的主轴门 / 环墙豁免）。
 *
 * `sealPlate` 由「离基地第 k 格」枚举候选；这里反过来判**一个给定格**是否在那条走廊里。
 * 差异点：候选枚举按敌车**中心**列截止，而弹丸从车身**边缘**出生 —— 敌车开过之后，
 * 中心列以西的那一格可能已经在弹丸起点背后（g154：守位 (17,23) 对底行左行的 468，
 * 能蹭到但挡不住）。守位选择用它判「这个封路位还封不封路」。
 */
export function sealsLaneAt(world: World, col: number, row: number, enemy: Tank): boolean {
  if (laneAhead(world, enemy) !== 'base') return false
  const di = dirIdx(enemy.dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return false
  if (col < 0 || row < 0 || col + 1 >= GRID || row + 1 >= GRID) return false
  for (let dr = 0; dr <= 1; dr++) {
    for (let dc = 0; dc <= 1; dc++) if (isRingCell(col + dc, row + dr)) return false
  }
  if (!isPassable(world.tileMap, col, row, false)) return false
  const sx = shotSpawnAtX(enemy.x, enemy.w, enemy.dir)
  const sy = shotSpawnAtY(enemy.y, enemy.h, enemy.dir)
  const x0 = col * CELL
  const y0 = row * CELL
  // 副轴：足迹必须与弹丸的 4px 跨度相交（同 `sealPlate` 的候选区间）。
  // 主轴：足迹要**伸到弹丸出生点**（弹丸从车身边缘出生，不是中心）：包含出生点的足迹也算封路，
  // 但整块落在出生点背后的就不算 —— 这就是 `sealPlate` 按中心列枚举时漏掉的那段。
  if (dy !== 0) {
    if (x0 > sx + BULLET - 1 || x0 + 2 * CELL - 1 < sx) return false
    if (dy > 0) return row < BASE_POS.row && y0 + 2 * CELL - 1 >= sy
    return row >= BASE_POS.row + 2 && y0 <= sy
  }
  if (y0 > sy + BULLET - 1 || y0 + 2 * CELL - 1 < sy) return false
  if (dx > 0) return col < BASE_POS.col && x0 + 2 * CELL - 1 >= sx
  return col >= BASE_POS.col + 2 && x0 <= sx
}

/**
 * 封路站位候选：2×2 足迹**盖住弹丸经过的副轴范围**、且落在敌车与基地之间的格。
 *
 * 候选列的来源是弹丸矩形（`bulletStart` 的 x/y ± BULLET），不是格心：坦克左上角 col 必须满足
 * `col*CELL ≤ bulletEnd` 且 `col*CELL + 2*CELL ≥ bulletStart`，即
 * `col ∈ [⌈(bx−32)/16⌉, ⌊(bx+4−1)/16⌋]`，取其中能站的两三格。
 *
 * 只处理「裸奔」方向（`laneAhead === 'base'`）—— 还能被砖挡住时不需要肉盾。
 * 返回顺序：**离基地由近到远**（靠近基地的格先封住通道入口）。
 */
export function sealPlate(world: World, enemy: Tank, maxCells = 6, allowRing = false): Cell[] {
  const lane = laneAhead(world, enemy)
  if (lane !== 'base' && !(allowRing && lane === 'ring')) return []
  const di = dirIdx(enemy.dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return []
  const sx = shotSpawnAtX(enemy.x, enemy.w, enemy.dir)
  const sy = shotSpawnAtY(enemy.y, enemy.h, enemy.dir)
  const eCol = Math.floor((enemy.x + enemy.w / 2) / CELL)
  const eRow = Math.floor((enemy.y + enemy.h / 2) / CELL)

  const out: Cell[] = []
  const push = (col: number, row: number) => {
    if (col < 0 || row < 0 || col + 1 >= GRID || row + 1 >= GRID) return
    if (!isPassable(world.tileMap, col, row, false)) return
    // 足迹不能压环墙砖（别为了挡一发顺手把自家墙拆了）。
    for (let dr = 0; dr <= 1; dr++) {
      for (let dc = 0; dc <= 1; dc++) if (isRingCell(col + dc, row + dr)) return
    }
    for (const c of out) if (c.col === col && c.row === row) return
    out.push({ col, row })
  }

  if (dy !== 0) {
    // 垂直弹道：坦克左上角 col 让 [col*16, col*16+32] 与 [bx, bx+BULLET) 相交。
    const lo = Math.ceil((sx - 2 * CELL) / CELL)
    const hi = Math.floor((sx + BULLET - 1) / CELL)
    const cols: number[] = []
    for (let c = lo; c <= hi; c++) cols.push(c)
    for (let k = 1; k <= maxCells; k++) {
      const row = dy > 0 ? BASE_POS.row - k : BASE_POS.row + 2 + (k - 1)
      if (dy > 0 && row <= eRow) break
      if (dy < 0 && row >= eRow) break
      for (const col of cols) push(col, row)
    }
  } else {
    const lo = Math.ceil((sy - 2 * CELL) / CELL)
    const hi = Math.floor((sy + BULLET - 1) / CELL)
    const rows: number[] = []
    for (let r = lo; r <= hi; r++) rows.push(r)
    for (let k = 1; k <= maxCells; k++) {
      const col = dx > 0 ? BASE_POS.col - k : BASE_POS.col + 2 + (k - 1)
      if (dx > 0 && col <= eCol) break
      if (dx < 0 && col >= eCol) break
      for (const row of rows) push(col, row)
    }
  }
  return out
}

/** 玩家 2×2 足迹是否压在「敌车→基地」的裸奔弹道上（诊断口径，与 `runWindow` 的封路拍一致）。 */
export function sealsLane(world: World, player: Tank, enemy: Tank): boolean {
  if (laneAhead(world, enemy) !== 'base') return false
  const sx = shotSpawnAtX(enemy.x, enemy.w, enemy.dir)
  const sy = shotSpawnAtY(enemy.y, enemy.h, enemy.dir)
  const di = dirIdx(enemy.dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  const px = player.x
  const py = player.y
  const pw = player.w
  const ph = player.h
  if (dy !== 0) {
    const overlap = px <= sx + BULLET - 1 && px + pw >= sx
    const along = dy > 0 ? py >= enemy.y + enemy.h : py + ph <= enemy.y
    const beforeBase = dy > 0 ? py + ph <= BASE_POS.row * CELL : py >= (BASE_POS.row + 2) * CELL
    return overlap && along && beforeBase
  }
  const overlap = py <= sy + BULLET - 1 && py + ph >= sy
  const along = dx > 0 ? px >= enemy.x + enemy.w : px + pw <= enemy.x
  const beforeBase = dx > 0 ? px + pw <= BASE_POS.col * CELL : px >= (BASE_POS.col + 2) * CELL
  return overlap && along && beforeBase
}

/**
 * 最紧急的「裸奔」威胁：`laneAhead === 'base'` 且离基地最近的敌车。
 * `maxDist` 之外的不算（远车还要先走过来，先把眼前这辆挡住）。
 */
export function acuteSealTarget(
  world: World,
  maxDist = 10,
  allowRing = false,
  minDist = 0,
): Tank | null {
  const tanks = world.allTanks
  let best: Tank | null = null
  let bestDist = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const lane = laneAhead(world, t)
    if (lane !== 'base' && !(allowRing && lane === 'ring')) continue
    const d =
      Math.abs(Math.floor((t.x + t.w / 2) / CELL) - BASE_POS.col) +
      Math.abs(Math.floor((t.y + t.h / 2) / CELL) - BASE_POS.row)
    if (d > maxDist || d < minDist) continue
    if (d < bestDist) {
      bestDist = d
      best = t
    }
  }
  return best
}

/** 环墙上还剩几格砖/钢（0..8）。用于「环墙快打穿 ⇒ 提前封路」的门。 */
export function ringBricksLeft(world: World): number {
  const grid = world.tileMap.grid
  const bc = BASE_POS.col
  const br = BASE_POS.row
  let n = 0
  // 环墙 8 格（与 isRingCell 同几何）：上边 4 格 + 左右两侧各 2 格。
  for (let c = bc - 1; c <= bc + 2; c++) {
    const t = grid[br - 1]![c]!
    if (t === 'brick' || t === 'steel') n += 1
  }
  for (let r = br; r <= br + 1; r++) {
    const tl = grid[r]![bc - 1]!
    if (tl === 'brick' || tl === 'steel') n += 1
    const tr = grid[r]![bc + 2]!
    if (tr === 'brick' || tr === 'steel') n += 1
  }
  return n
}

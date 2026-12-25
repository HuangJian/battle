/**
 * export-goal-labels-v2.ts — v2 动作归因标签（用户 2026-12-06 规则）。
 *
 * 与 v1（export-goal-labels.ts）的区别：不再用“未来 2 秒发生了什么”反推动机，
 * 而是从人类动作/事件本身归因：
 *   PICKUP   拾取：从拾取拍往回追溯 A* 距离持续减少的 ticks（到停留/道具掉落/距离≤1）
 *   NAVIGATE 巡航：连续未开火的一段，长度 >=20 拍、其中未位移拍占比 <30%（HUNT 优先；含短转场）
 *   DEFEND   防守：敌人处于基地威胁区，玩家持续接近该敌或向其开火
 *   FREEZE   冰冻清场：freezeTimer>0 期间的所有 ticks
 *   CARVE    清墙：被玩家子弹破坏的砖/钢，回溯到开火拍
 *   SHOOT    狙击：同一格停留 >=60 拍、期间开火、至少一次非拆墙开火（与 DEFEND 同拍时归 HUNT）
 *   HUNT     缠斗：未拆墙/钢的玩家炮弹，回溯到开火拍，且不属于 SHOOT；
 *             DEFEND 同拍的 SHOOT 是标签错误，统一改写为 DEFEND+HUNT（用户口径 2026-12-16）；
 *             DEFEND 必须配一个指向威胁敌人的 HUNT（用户口径 2026-12-16，v2.12），
 *             不再产出裸 DEFEND+NAVIGATE；
 *            两段 HUNT 相隔 <=70 拍、间隔「整段没开火 ∨ 整段没位移 ∨ 期间有破墙」⇒ 合并为一段；
 *            合并拍的目标 = **该拍实时最近的活敌**（敌人会动、可能多个，不固定格子）
 *
 * 优先级/共存：主输出是变长集合，不截断；显示顺序 = 用户给定顺序
 *   PICKUP < NAVIGATE < DEFEND < FREEZE < CARVE < SHOOT < HUNT（数字越小越先显示）。
 * 兼容旧 4 槽视图时按该顺序取前 4，并统计截断。
 *
 * v2.10（2026-12-12，用户口径修正）：NAVIGATE 由「前视 74 拍」改为**段级口径**——
 *   连续未开火、长度 >=20、未位移占比 <30%，且不属于 HUNT（短转场/威胁在旁的转场也拿标签）；
 *   有开火的位移不再落入 NAVIGATE（本来就由 CARVE/HUNT 承载）。HUNT 新增**跨段合并**：
 *   两段相隔 <=70 拍、中间每拍满足“未开火 ∨ 未位移 ∨ 破墙”则并成一段。
 *
 * v2.9（2026-12-07）：IDLE 移出 goal 类型（DECISIONS §2026-12-07-idle-not-goal）；
 *   7 类 = PICKUP/NAVIGATE/DEFEND/FREEZE/CARVE/SHOOT/HUNT，无目标由全零 presence 表示。
 *
 * 口径常量（写进 manifest）：
 *   A* = 2×2 车身可覆盖格的 BFS；威胁区 = 敌中心格到 BASE_POS 曼哈顿 ≤12；
 *   DEFEND 接近窗 = 10 tick；NAVIGATE >=20 tick（未位移占比 <30%）；SHOOT 静止 = 60 tick。
 *
 * 用法：bun tools/nn/export-goal-labels-v2.ts [ndjson] --out tmp/goal-labels-v2 [--limit N] [--dump-bullets]
 *   --dump-bullets 额外写 bullets.ndjson（每发玩家子弹的出生像素状态 + 当时敌人快照 +
 *   实际命中敌人），供规则拦截对账使用，不影响标签。
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import { ReplayInput } from '../../src/replay/ReplayInput'
import { parseReplayFile } from '../../src/replay/file'
import { unpackFrames } from '../../src/replay/pack'
import { restoreWorld } from '../../src/snapshot/WorldSerializer'
import { isPassable } from '../../src/utils/grid-search'
import { RING_CELLS } from '../../src/utils/base-ring'
import { writeNpy } from '../../src/nn/npy'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import type { Tank } from '../../src/types'
import type { TileMap } from '../../src/game/TileMap'

const DEFAULT_FILE = resolve(import.meta.dir, '../../nn-demo/human-classic35-hard-x104.ndjson')
const DEFAULT_OUT = 'tmp/goal-labels-v2'
const LABEL_VERSION = 'v2.12'
const K_DECISION = 10
/** NAVIGATE：连续未开火段的最短长度（拍）。 */
const NAV_MIN_TICKS = 20
/** NAVIGATE：段内“未发生位移”拍占比上限（严格小于）。 */
const NAV_MAX_IDLE_FRAC = 0.3
/** HUNT：两段之间的可合并最大间隔（拍）。 */
const HUNT_MERGE_GAP = 70
const HUNT_AFTER_TICKS = 74
const SHOOT_MIN_TICKS = 60
const THREAT_RADIUS = 12

const V2_TYPE = {
  NONE: 0,
  PICKUP: 1,
  NAVIGATE: 2,
  DEFEND: 3,
  FREEZE: 4,
  CARVE: 5,
  SHOOT: 6,
  HUNT: 7,
} as const
const V2_NAMES = ['NONE', 'PICKUP', 'NAVIGATE', 'DEFEND', 'FREEZE', 'CARVE', 'SHOOT', 'HUNT']
/** 用户给定顺序：仅用于显示/旧 4 槽视图，不参与主输出的截断。 */
const DISPLAY_ORDER = [
  V2_TYPE.PICKUP,
  V2_TYPE.DEFEND,
  V2_TYPE.NAVIGATE,
  V2_TYPE.FREEZE,
  V2_TYPE.CARVE,
  V2_TYPE.SHOOT,
  V2_TYPE.HUNT,
]
const DISPLAY_RANK = new Map<number, number>(DISPLAY_ORDER.map((t, i) => [t, i]))

interface Cell {
  col: number
  row: number
}

interface EnemySnap extends Cell {
  id: number
  /** G3：执行器 A1 身份锚（tier/bonus）——供 SHOOT/HUNT 标签打包 matchKey。 */
  level: string
  bonus: boolean
}

interface PowerUpSnap extends Cell {
  id: number
}

export interface Label {
  type: number
  target: Cell
  meta: Record<string, number | string | boolean>
}

/**
 * 修正打标错误（用户口径 2026-12-16）：同一拍已有 DEFEND 与 SHOOT ⇒ 守家开火归 HUNT。
 * 已有 HUNT 只删 SHOOT；没有 HUNT 则把 SHOOT 改写成 HUNT（保留目标与 meta）。
 */
export function fixDefendShootLabels(byType: Map<number, Label>): void {
  if (!byType.has(V2_TYPE.DEFEND) || !byType.has(V2_TYPE.SHOOT)) return
  const shoot = byType.get(V2_TYPE.SHOOT)!
  if (!byType.has(V2_TYPE.HUNT)) byType.set(V2_TYPE.HUNT, { ...shoot, type: V2_TYPE.HUNT })
  byType.delete(V2_TYPE.SHOOT)
}

/**
 * 修 DEFEND 缺 HUNT 的打标错误（用户口径 2026-12-16）：DEFEND 必须对应一个威胁基地的敌人，
 * 并配上以该敌人为目标的 HUNT。旧版会产出裸 `DEFEND+NAVIGATE`；这里在去重后补 HUNT，
 * 无威胁敌人则删除 DEFEND。
 */
export function fixDefendThreatLabels(
  byType: Map<number, Label>,
  threat: { id: number; col: number; row: number; level: string; bonus: boolean } | null,
): void {
  if (!byType.has(V2_TYPE.DEFEND)) return
  if (!threat) {
    byType.delete(V2_TYPE.DEFEND)
    return
  }
  byType.set(V2_TYPE.HUNT, {
    type: V2_TYPE.HUNT,
    target: { col: threat.col, row: threat.row },
    meta: {
      targetEnemyId: threat.id,
      matchKey: matchKeyOf(threat.level, threat.bonus, threat.col, threat.row),
      defend: true,
    },
  })
}

interface PickupEvent {
  tick: number
  puId: number
  cell: Cell
  spawnTick: number
}

interface SpawnEnemySnap {
  id: number
  kind: string
  x: number
  y: number
  w: number
  h: number
  speed: number
  dir: string
  /** G3：执行器 A1 身份锚（tier/bonus）——与 `matchKeyOf` 同源，只在标签 meta 里用到。 */
  level: string
  bonus: boolean
}

interface BulletInfo {
  id: number
  spawnTick: number
  dir: string
  cells: Array<{ tick: number; cell: Cell }>
  endTick: number
  endCell: Cell
  wallBreak: boolean
  wallCell: Cell | null
  wallShot: boolean
  hitEnemy: Cell | null
  /** 诊断用（--dump-bullets）：这发子弹的最终标签目标（命中/最近路径格）。 */
  targetCell: { cell: Cell; enemyId: number | null } | null
  /** 诊断用（--dump-bullets）：子弹出生时的像素状态 + 当时的敌人快照。 */
  hitEnemyId: number | null
  spawnX: number
  spawnY: number
  spawnW: number
  spawnH: number
  spawnSpeed: number
  spawnEnemies: SpawnEnemySnap[]
}

interface UnlabeledStats {
  total: number
  byPhase: number[]
  byReason: Record<string, number>
  byFlag: Record<string, number>
  runs: Record<string, number>
  maxRun: number
}

interface ProbeDist {
  n: number
  prevFire: Record<string, number>
  nextFire: Record<string, number>
  prevBullet: Record<string, number>
  nextBullet: Record<string, number>
  withinAfterMovingShot: number
  withinBeforeMovingShot: number
  withinEitherMovingShot: number
}

interface UnlabeledProbe {
  cdTicks: number
  calmMoving: ProbeDist
  calmIdle: ProbeDist
  reasonRuns: Record<string, { runs: number; ticks: number; max: number }>
  calmFiringBreakdown: Record<string, number>
  threatBreakdown: Record<string, number>
}

export interface GameResult {
  game: number
  stage: number
  ticks: number
  playerCells: Array<Cell | null>
  labels: Label[][]
  defendCandidates: number[][]
  pickupEvents: PickupEvent[]
  unlabeled: UnlabeledStats
  unlabeledProbe: UnlabeledProbe
  bullets: BulletInfo[]
  wallBreaks: Array<{ tick: number; cell: Cell; steel: boolean; bulletId: number | null }>
  stats: {
    freezeTicks: number
    threatTicks: number
    defendRawTicks: number
    defendRuns: number
    shootRuns: number
    shootTicks: number
    navTicks: number
    navRuns: number
    huntMergeTicks: number
    huntMergeLiveTicks: number
    huntFallbackTicks: number
    pickupEvents: number
    pickupTraceTicks: number
    wallBreaks: number
    wallBreaksAttributed: number
    carveHoldTicks: number
    bullets: number
    fireTicks: number
    stationaryTicks: number
    huntBullets: number
    huntHitEnemy: number
    huntNoEnemy: number
    huntHoldTicks: number
    huntPreTicks: number
    noBulletHoldTicks: number
    carveTailTicks: number
    shootPreSpawnTicks: number
    wallShotBullets: number
  }
}

function parseArgs(): { file: string; out: string; limit: number; dumpBullets: boolean } {
  const argv = process.argv.slice(2)
  let file = DEFAULT_FILE
  let out = DEFAULT_OUT
  let limit = 0
  let dumpBullets = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') out = argv[++i] ?? out
    else if (a === '--limit') limit = Math.max(0, Number(argv[++i] ?? limit))
    else if (a === '--dump-bullets') dumpBullets = true
    else if (!a.startsWith('--')) file = a
  }
  return { file, out, limit, dumpBullets }
}

function cellOf(x: number, y: number, w: number, h: number): Cell {
  return { col: Math.floor((x + w / 2) / CELL), row: Math.floor((y + h / 2) / CELL) }
}

function manhattan(a: Cell, b: Cell): number {
  return Math.abs(a.col - b.col) + Math.abs(a.row - b.row)
}

function sameCell(a: Cell, b: Cell): boolean {
  return a.col === b.col && a.row === b.row
}

function pixelMoved(a: { x: number; y: number }, b: { x: number; y: number }, eps = 0.1): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y) > eps
}

function distBucket(d: number): string {
  if (d < 0) return 'none'
  if (d === 0) return '0'
  if (d <= 5) return '1-5'
  if (d <= 10) return '6-10'
  if (d <= 20) return '11-20'
  if (d <= 40) return '21-40'
  if (d <= 80) return '41-80'
  return '>80'
}

function prevDist(arr: number[], x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo > 0 ? x - arr[lo - 1] : -1
}

function nextDist(arr: number[], x: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo < arr.length ? arr[lo] - x : -1
}

function snapEnemies(world: World, player: Tank | null): EnemySnap[] {
  const px = player ? player.x + player.w / 2 : 0
  const py = player ? player.y + player.h / 2 : 0
  const out: EnemySnap[] = []
  for (const t of world.tanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    const c = cellOf(t.x, t.y, t.w, t.h)
    out.push({
      id: t.id,
      col: c.col,
      row: c.row,
      level: t.aiState?.level ?? 'none',
      bonus: !!t.bonus,
    })
  }
  out.sort((a, b) => {
    const ax = (a.col + 0.5) * CELL - px
    const ay = (a.row + 0.5) * CELL - py
    const bx = (b.col + 0.5) * CELL - px
    const by = (b.row + 0.5) * CELL - py
    return ax * ax + ay * ay - (bx * bx + by * by) || a.id - b.id
  })
  return out
}

function snapPowerUps(world: World): PowerUpSnap[] {
  const out: PowerUpSnap[] = []
  for (const pu of world.powerUps) {
    if (!pu.alive) continue
    // 与 obs ch12 对齐：obs 只标 floor(x/CELL), floor(y/CELL) 的左上格。
    out.push({ id: pu.id, col: Math.floor(pu.x / CELL), row: Math.floor(pu.y / CELL) })
  }
  return out
}

function wallMask(world: World): Uint8Array {
  const grid = world.tileMap.grid
  const mask = new Uint8Array(GRID * GRID)
  for (let r = 0; r < GRID; r++) {
    const row = grid[r]
    for (let c = 0; c < GRID; c++) {
      const t = row[c]
      mask[r * GRID + c] = t === 'brick' ? 1 : t === 'steel' ? 2 : 0
    }
  }
  return mask
}

function wallKindAt(world: World, c: Cell): 'brick' | 'steel' | null {
  if (c.col < 0 || c.col >= GRID || c.row < 0 || c.row >= GRID) return null
  const t = world.tileMap.grid[c.row][c.col]
  return t === 'brick' || t === 'steel' ? t : null
}

function maskEqual(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** 2×2 车身能否覆盖格 (col,row)：四个候选锚点里有一个整块可走即可。 */
function tankCanCoverCell(tm: TileMap, col: number, row: number): boolean {
  if (isPassable(tm, col, row, false)) return true
  if (col > 0 && isPassable(tm, col - 1, row, false)) return true
  if (row > 0 && isPassable(tm, col, row - 1, false)) return true
  return col > 0 && row > 0 && isPassable(tm, col - 1, row - 1, false)
}

const BASE_CELLS: ReadonlyArray<Cell> = [
  { col: BASE_POS.col, row: BASE_POS.row },
  { col: BASE_POS.col + 1, row: BASE_POS.row },
  { col: BASE_POS.col, row: BASE_POS.row + 1 },
  { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
]

/**
 * 可直射基地/环墙的站位 → 它能直射到的目标格（基地格或环墙格）。
 * 从每个基地格 + 当前仍是砖/钢的环墙格出发，沿 4 方向扫描；遇到砖/钢/基地
 * （首个遮挡）停止，之前的空格/水/森林/冰面都是可直射站位。
 */
function computeFiringPositions(tm: TileMap): Map<number, Cell> {
  const targets: Cell[] = [...BASE_CELLS]
  for (const c of RING_CELLS) {
    const t = tm.grid[c.row][c.col]
    if (t === 'brick' || t === 'steel') targets.push(c)
  }
  const map = new Map<number, Cell>()
  const dirs = [
    { dc: 0, dr: -1 },
    { dc: 0, dr: 1 },
    { dc: -1, dr: 0 },
    { dc: 1, dr: 0 },
  ]
  for (const t of targets) {
    for (const d of dirs) {
      let col = t.col + d.dc
      let row = t.row + d.dr
      while (col >= 0 && col < GRID && row >= 0 && row < GRID) {
        const tile = tm.grid[row][col]
        if (tile === 'brick' || tile === 'steel' || tile === 'base') break
        const idx = row * GRID + col
        if (!map.has(idx)) map.set(idx, t)
        col += d.dc
        row += d.dr
      }
    }
  }
  return map
}

function defendHits(
  enemies: EnemySnap[],
  firingMap: Map<number, Cell>,
): Array<{ enemy: Cell; target: Cell; score: number; rank: number }> {
  const out: Array<{ enemy: Cell; target: Cell; score: number; rank: number }> = []
  const dirs = [
    { dc: 0, dr: -1 },
    { dc: 0, dr: 1 },
    { dc: -1, dr: 0 },
    { dc: 1, dr: 0 },
  ]
  for (const e of enemies) {
    const idx = e.row * GRID + e.col
    let target: Cell | null = firingMap.get(idx) ?? null
    let score = target ? 0 : -1
    if (!target) {
      for (const d of dirs) {
        const c = e.col + d.dc
        const r = e.row + d.dr
        if (c < 0 || c >= GRID || r < 0 || r >= GRID) continue
        const t = firingMap.get(r * GRID + c)
        if (t) {
          target = t
          score = 1
          break
        }
      }
    }
    if (!target || score < 0) continue
    out.push({
      enemy: { col: e.col, row: e.row },
      target: { ...target },
      score,
      rank: score * 1000 + manhattan(e, BASE_POS),
    })
  }
  out.sort((a, b) => a.rank - b.rank)
  return out
}

function threatCase(enemy: Cell, tm: TileMap): string {
  const targets: Cell[] = [...BASE_CELLS]
  for (const c of RING_CELLS) {
    const t = tm.grid[c.row][c.col]
    if (t === 'brick' || t === 'steel') targets.push(c)
  }
  let sawAligned = false
  let blocker = ''
  for (const t of targets) {
    if (enemy.row !== t.row && enemy.col !== t.col) continue
    sawAligned = true
    const dc = Math.sign(t.col - enemy.col)
    const dr = Math.sign(t.row - enemy.row)
    let c = enemy.col + dc
    let r = enemy.row + dr
    let b = ''
    while (c !== t.col || r !== t.row) {
      const tile = tm.grid[r][c]
      if (tile === 'brick' || tile === 'steel') {
        b = tile
        break
      }
      if (tile === 'base') {
        b = 'base'
        break
      }
      c += dc
      r += dr
    }
    if (!b) return 'clear'
    if (b === 'brick' || b === 'steel') blocker = b
  }
  if (blocker) return `blocked_${blocker}`
  return sawAligned ? 'blocked_other' : 'not_aligned'
}

function nearestBaseCell(enemy: Cell): Cell {
  let best = BASE_CELLS[0]
  let bestD = Number.POSITIVE_INFINITY
  for (const c of BASE_CELLS) {
    const d = manhattan(enemy, c)
    if (d < bestD) {
      bestD = d
      best = c
    }
  }
  return best
}

function interceptCandidates(enemy: Cell, threatTarget: Cell, tm: TileMap): Cell[] {
  const fractions = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8]
  const out: Cell[] = []
  const seen = new Set<number>()
  for (const f of fractions) {
    const c = Math.max(
      0,
      Math.min(GRID - 1, Math.round(enemy.col + (threatTarget.col - enemy.col) * f)),
    )
    const r = Math.max(
      0,
      Math.min(GRID - 1, Math.round(enemy.row + (threatTarget.row - enemy.row) * f)),
    )
    const idx = r * GRID + c
    if (seen.has(idx)) continue
    if (!tankCanCoverCell(tm, c, r)) continue
    seen.add(idx)
    out.push({ col: c, row: r })
  }
  return out
}

function interceptMidpoint(enemy: Cell, threatTarget: Cell, tm: TileMap): Cell {
  return interceptCandidates(enemy, threatTarget, tm)[0] ?? { col: enemy.col, row: enemy.row }
}

/** 直射敌人与基地/环墙之间的所有可站立空位（不含两端）。 */
function lineCandidates(enemy: Cell, threatTarget: Cell, tm: TileMap): Cell[] {
  if (enemy.row !== threatTarget.row && enemy.col !== threatTarget.col) return []
  const dc = Math.sign(threatTarget.col - enemy.col)
  const dr = Math.sign(threatTarget.row - enemy.row)
  const out: Cell[] = []
  let c = enemy.col + dc
  let r = enemy.row + dr
  while (c !== threatTarget.col || r !== threatTarget.row) {
    if (tankCanCoverCell(tm, c, r)) out.push({ col: c, row: r })
    c += dc
    r += dr
  }
  return out
}

const BFS_DIST = new Int16Array(GRID * GRID)
const BFS_QUEUE = new Int32Array(GRID * GRID)
const STEP_COL = [0, 0, -1, 1]
const STEP_ROW = [-1, 1, 0, 0]

function bfsDist(tm: TileMap, start: Cell): Int16Array {
  BFS_DIST.fill(-1)
  if (start.col < 0 || start.col >= GRID || start.row < 0 || start.row >= GRID) return BFS_DIST
  const s = start.row * GRID + start.col
  BFS_DIST[s] = 0
  BFS_QUEUE[0] = s
  let head = 0
  let tail = 1
  while (head < tail) {
    const idx = BFS_QUEUE[head++]
    const col = idx % GRID
    const row = (idx / GRID) | 0
    const nd = BFS_DIST[idx] + 1
    for (let d = 0; d < 4; d++) {
      const nc = col + STEP_COL[d]
      const nr = row + STEP_ROW[d]
      if (nc < 0 || nc >= GRID || nr < 0 || nr >= GRID) continue
      const n = nr * GRID + nc
      if (BFS_DIST[n] !== -1) continue
      if (!tankCanCoverCell(tm, nc, nr)) continue
      BFS_DIST[n] = nd
      BFS_QUEUE[tail++] = n
    }
  }
  return BFS_DIST
}

function dirStep(dir: string): Cell {
  if (dir === 'up') return { col: 0, row: -1 }
  if (dir === 'down') return { col: 0, row: 1 }
  if (dir === 'left') return { col: -1, row: 0 }
  return { col: 1, row: 0 }
}

function playerBulletSnap(world: World): Map<number, { cell: Cell; dir: string }> {
  const out = new Map<number, { cell: Cell; dir: string }>()
  for (const b of world.bullets) {
    if (!b.alive || !b.isPlayer) continue
    out.set(b.id, { cell: cellOf(b.x, b.y, b.w, b.h), dir: b.dir })
  }
  return out
}

interface RunState {
  playerCells: Array<Cell | null>
  playerPos: Array<{ x: number; y: number } | null>
  fire: boolean[]
  freeze: boolean[]
  enemyTicks: EnemySnap[][]
  powerupTicks: PowerUpSnap[][]
  bulletCellsByTick: Cell[][]
  defendRaw: number[]
  defendCandidatesRaw: number[][]
  /** 每个 DEFEND tick 的威胁敌人 id；-1 = 无。 */
  defendEnemyRaw: number[]
  threatTicks: number
  threatCase: string[]
}

interface BulletTarget {
  cell: Cell
  /** 命中时=被命中敌人；未命中时=最近时刻的敌人；无敌人 null。 */
  enemyId: number | null
  /** G3：`packMatchKey(tier, bonus, cell26)`（子弹出生时的敌人快照）；无敌人 null。 */
  matchKey: number | null
}

/** 子弹目标：命中敌人 → 敌人格；未命中 → 飞行路径上离任意敌人最近的格；否则终点格。 */
function bulletTarget(bi: BulletInfo, rs: RunState): BulletTarget {
  // G3：用**该拍敌人快照**的 `(tier, bonus, 中心格 26)` 打包 matchKey（人类局真值）。
  // 不用 targetEnemyId 当身份：重放/执行器进程的 genId 会漂移（plan §2-G3 断层 ②）。
  const keyAt = (id: number | null, tick: number): number | null => {
    if (id === null) return null
    const e = rs.enemyTicks[tick]?.find((x) => x.id === id)
    return e ? matchKeyOf(e.level, e.bonus, e.col, e.row) : null
  }
  if (bi.hitEnemy)
    return {
      cell: { col: bi.hitEnemy.col, row: bi.hitEnemy.row },
      enemyId: bi.hitEnemyId,
      // 命中拍敌人已被移除时，往回调 1–2 拍（阵亡前最后一帧仍带着 tier/bonus）。
      matchKey:
        keyAt(bi.hitEnemyId, bi.endTick) ??
        keyAt(bi.hitEnemyId, bi.endTick - 1) ??
        keyAt(bi.hitEnemyId, bi.spawnTick),
    }
  let best: Cell = { col: bi.endCell.col, row: bi.endCell.row }
  let bestD = Number.POSITIVE_INFINITY
  let bestEnemyId: number | null = null
  let bestKey: number | null = null
  for (const rec of bi.cells) {
    const enemies = rs.enemyTicks[rec.tick]
    if (!enemies) continue
    for (const e of enemies) {
      const d = manhattan(rec.cell, e)
      if (d < bestD) {
        bestD = d
        best = { col: rec.cell.col, row: rec.cell.row }
        bestEnemyId = e.id
        bestKey = matchKeyOf(e.level, e.bonus, e.col, e.row)
      }
    }
  }
  return { cell: best, enemyId: bestEnemyId, matchKey: bestKey }
}

export function runGame(text: string, game: number): GameResult | null {
  const parsed = parseReplayFile(text)
  if ('error' in parsed) return null
  const replay = parsed.replay
  const meta = replay.metadata
  const world = new World()
  world.rng.reseed(replay.seed)
  const dkey = meta.difficulty || 'classic'
  world.difficultyKey = dkey
  world.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']
  world.rules = RULES[dkey] ?? DEFAULT_RULES
  world.loadStageData(STAGES[meta.stage] ?? STAGES[0], 0)
  restoreWorld(world, replay.initialSnapshot)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input = input
  sim.input2 = input.input2 ?? null
  world.state = 'playing'
  const frames1 = unpackFrames(replay.frames)?.p1 ?? []

  const cap = replay.totalTicks + 12
  const rs: RunState = {
    playerCells: Array.from({ length: cap }, () => null),
    playerPos: Array.from({ length: cap }, () => null),
    fire: Array.from({ length: cap }, () => false),
    freeze: Array.from({ length: cap }, () => false),
    enemyTicks: Array.from({ length: cap }, () => []),
    powerupTicks: Array.from({ length: cap }, () => []),
    bulletCellsByTick: Array.from({ length: cap }, () => []),
    defendRaw: Array.from({ length: cap }, () => -1),
    defendCandidatesRaw: Array.from({ length: cap }, () => []),
    defendEnemyRaw: Array.from({ length: cap }, () => -1),
    threatTicks: 0,
    threatCase: Array.from({ length: cap }, () => ''),
  }
  const bullets = new Map<number, BulletInfo>()
  const pickupEvents: PickupEvent[] = []
  const wallBreaks: Array<{ tick: number; cell: Cell; steel: boolean; bulletId: number | null }> =
    []
  const powerupSpawn = new Map<number, number>()
  const powerupCells = new Map<number, Cell>()
  const pathDist = new Map<number, Int16Array>()
  let prevPowerupIds = new Set<number>()
  let prevWall = wallMask(world)
  let firingMaskCache: Uint8Array | null = null
  let firingSet = new Map<number, Cell>()
  let t = 0

  while (!input.isFinished && t < replay.totalTicks + 10) {
    const p = world.player
    const player = p && p.alive ? p : null
    const pc = player ? cellOf(player.x, player.y, player.w, player.h) : null
    rs.playerCells[t] = pc
    rs.playerPos[t] = player ? { x: player.x + player.w / 2, y: player.y + player.h / 2 } : null
    rs.fire[t] = frames1[t]?.firing ?? false
    rs.freeze[t] = world.freezeTimer > 0
    rs.enemyTicks[t] = snapEnemies(world, player)
    rs.powerupTicks[t] = snapPowerUps(world)
    let nearestThreat: EnemySnap | null = null
    let nearestThreatD = Number.POSITIVE_INFINITY
    for (const e of rs.enemyTicks[t]) {
      const d = manhattan(e, BASE_POS)
      if (d <= THREAT_RADIUS && d < nearestThreatD) {
        nearestThreatD = d
        nearestThreat = e
      }
    }
    if (nearestThreat) rs.threatCase[t] = threatCase(nearestThreat, world.tileMap)
    if (rs.enemyTicks[t].length > 0) {
      if (!firingMaskCache || !maskEqual(firingMaskCache, prevWall)) {
        firingSet = computeFiringPositions(world.tileMap)
        firingMaskCache = prevWall.slice()
      }
      const hits = defendHits(rs.enemyTicks[t], firingSet)
      const cands: number[] = []
      const seen = new Set<number>()
      let primary = -1
      let primaryEnemyId = -1
      for (const hit of hits) {
        const cells =
          hit.score === 0
            ? lineCandidates(hit.enemy, hit.target, world.tileMap)
            : interceptCandidates(hit.enemy, hit.target, world.tileMap)
        const list = cells.length > 0 ? cells : [{ col: hit.enemy.col, row: hit.enemy.row }]
        if (primary < 0) {
          const mid = interceptMidpoint(hit.enemy, hit.target, world.tileMap)
          primary = mid.row * GRID + mid.col
          const snap = rs.enemyTicks[t].find(
            (e) => e.col === hit.enemy.col && e.row === hit.enemy.row,
          )
          primaryEnemyId = snap?.id ?? -1
        }
        for (const c of list) {
          const idx = c.row * GRID + c.col
          if (seen.has(idx)) continue
          seen.add(idx)
          cands.push(idx)
        }
      }
      if (primary >= 0 && cands.length > 0) {
        rs.defendRaw[t] = primary
        rs.defendCandidatesRaw[t] = cands.slice(0, 64)
        rs.defendEnemyRaw[t] = primaryEnemyId
        rs.threatTicks++
      }
    }
    // 不在任何直射线、但距基地 ≤6 格的敌人也归 DEFEND
    if (
      rs.defendRaw[t] < 0 &&
      nearestThreat &&
      nearestThreatD <= 6 &&
      rs.threatCase[t] === 'not_aligned'
    ) {
      const baseCell = nearestBaseCell(nearestThreat)
      const cells = interceptCandidates(nearestThreat, baseCell, world.tileMap)
      const list = cells.length > 0 ? cells : [{ col: nearestThreat.col, row: nearestThreat.row }]
      rs.defendRaw[t] = list[0].row * GRID + list[0].col
      rs.defendCandidatesRaw[t] = list.map((c) => c.row * GRID + c.col).slice(0, 64)
      rs.defendEnemyRaw[t] = nearestThreat.id
      rs.threatTicks++
    }

    const livePu = new Set<number>()
    for (const pu of rs.powerupTicks[t]) {
      livePu.add(pu.id)
      if (!powerupSpawn.has(pu.id)) {
        powerupSpawn.set(pu.id, t)
        powerupCells.set(pu.id, { col: pu.col, row: pu.row })
      }
    }
    // A* 距离：每个有道具的 tick 从玩家做一次 BFS，存该道具的逐 tick 距离。
    if (pc && rs.powerupTicks[t].length > 0) {
      const dist = bfsDist(world.tileMap, pc)
      for (const pu of rs.powerupTicks[t]) {
        let arr = pathDist.get(pu.id)
        if (!arr) {
          arr = new Int16Array(cap).fill(-1)
          pathDist.set(pu.id, arr)
        }
        arr[t] = dist[pu.row * GRID + pu.col]
      }
    }

    const preBullets = playerBulletSnap(world)
    sim.tick()
    input.advance()

    for (const e of world.consumeEvents()) {
      if (e.type !== 'powerup_collected') continue
      const live = new Set<number>()
      for (const pu of world.powerUps) if (pu.alive) live.add(pu.id)
      let chosen: number | null = null
      let bestDist = 999
      const pp = world.player
      const pcell = pp && pp.alive ? cellOf(pp.x, pp.y, pp.w, pp.h) : null
      for (const id of prevPowerupIds) {
        if (live.has(id)) continue
        const c = powerupCells.get(id)
        if (!c) continue
        const d = pcell ? manhattan(pcell, c) : 0
        if (d < bestDist) {
          bestDist = d
          chosen = id
        }
      }
      if (chosen !== null) {
        pickupEvents.push({
          tick: t,
          puId: chosen,
          cell: powerupCells.get(chosen) ?? { col: -1, row: -1 },
          spawnTick: powerupSpawn.get(chosen) ?? 0,
        })
      }
    }

    const postBullets = playerBulletSnap(world)
    const postIds = new Set<number>()
    for (const [id, info] of postBullets) {
      postIds.add(id)
      let bi = bullets.get(id)
      if (!bi) {
        const b = world.bullets.find((bb) => bb.id === id && bb.alive && bb.isPlayer)
        const spawnEnemies: SpawnEnemySnap[] = []
        for (const e of world.tanks) {
          if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
          spawnEnemies.push({
            id: e.id,
            kind: e.kind,
            x: e.x,
            y: e.y,
            w: e.w,
            h: e.h,
            speed: e.speed,
            dir: e.dir,
            level: e.aiState?.level ?? 'none',
            bonus: !!e.bonus,
          })
        }
        bi = {
          id,
          spawnTick: t,
          dir: info.dir,
          cells: [],
          endTick: -1,
          endCell: { ...info.cell },
          wallBreak: false,
          wallCell: null,
          wallShot: false,
          hitEnemy: null,
          targetCell: null,
          hitEnemyId: null,
          spawnX: b?.x ?? 0,
          spawnY: b?.y ?? 0,
          spawnW: b?.w ?? 0,
          spawnH: b?.h ?? 0,
          spawnSpeed: b?.speed ?? 0,
          spawnEnemies,
        }
        bullets.set(id, bi)
      }
      bi.cells.push({ tick: t, cell: info.cell })
      bi.endCell = { ...info.cell }
    }

    // 墙破坏归因：最近 4 拍玩家子弹轨迹（优先本拍刚消失的子弹） → 墙格
    const postWall = wallMask(world)
    const deadIds = new Set<number>()
    for (const id of preBullets.keys()) if (!postIds.has(id)) deadIds.add(id)
    for (let r = 0; r < GRID; r++) {
      for (let c = 0; c < GRID; c++) {
        const idx = r * GRID + c
        if (prevWall[idx] === 0 || postWall[idx] !== 0) continue
        const cell = { col: c, row: r }
        const steel = prevWall[idx] === 2
        let bestId: number | null = null
        let bestScore = 99
        for (const bi of bullets.values()) {
          for (const rec of bi.cells) {
            if (rec.tick < t - 4 || rec.tick > t) continue
            const d = manhattan(rec.cell, cell)
            if (d > 2) continue
            const score = d + (deadIds.has(bi.id) ? 0 : 1)
            if (score < bestScore) {
              bestScore = score
              bestId = bi.id
            }
          }
        }
        wallBreaks.push({ tick: t, cell, steel, bulletId: bestId })
        if (bestId !== null) {
          const bi = bullets.get(bestId)
          if (bi) {
            bi.wallBreak = true
            bi.wallCell = { ...cell }
            bi.endTick = t
            bi.endCell = { ...cell }
          }
        }
      }
    }

    // 死亡子弹：墙前/命中敌人判定
    for (const [id, info] of preBullets) {
      if (postIds.has(id)) continue
      const bi = bullets.get(id)
      if (!bi || bi.endTick >= 0) continue
      bi.endTick = t
      const last = bi.cells.length ? bi.cells[bi.cells.length - 1].cell : info.cell
      bi.endCell = { ...last }
      const step = dirStep(bi.dir)
      const ahead = { col: last.col + step.col, row: last.row + step.row }
      const w1 = wallKindAt(world, last)
      const w2 = wallKindAt(world, ahead)
      bi.wallShot = !bi.wallBreak && (w1 !== null || w2 !== null)
      let best: Cell | null = null
      let bestId: number | null = null
      let bestD = 3
      for (const list of [rs.enemyTicks[t], t > 0 ? rs.enemyTicks[t - 1] : []]) {
        for (const e of list) {
          const d = manhattan(last, e)
          if (d < bestD) {
            bestD = d
            best = { col: e.col, row: e.row }
            bestId = e.id
          }
        }
      }
      bi.hitEnemy = best
      bi.hitEnemyId = bestId
    }

    prevPowerupIds = livePu
    prevWall = postWall
    rs.bulletCellsByTick[t] = [...postBullets.values()].map((x) => x.cell)
    t++
    const st: string = world.state
    if (st === 'stageclear' || st === 'victory' || st === 'gameover') break
  }

  const ticks = t
  const labels: Label[][] = Array.from({ length: ticks }, () => [])
  const add = (
    tick: number,
    type: number,
    target: Cell,
    meta: Record<string, number | string | boolean>,
  ): void => {
    if (tick < 0 || tick >= ticks) return
    if (target.col < 0 || target.col >= GRID || target.row < 0 || target.row >= GRID) return
    labels[tick].push({ type, target: { ...target }, meta })
  }

  // ---- FREEZE ----
  let freezeTicks = 0
  for (let i = 0; i < ticks; i++) {
    if (!rs.freeze[i]) continue
    freezeTicks++
    const pc = rs.playerCells[i]
    const enemies = rs.enemyTicks[i]
    const target = enemies.length > 0 && pc ? enemies[0] : pc
    if (target) add(i, V2_TYPE.FREEZE, target, { timer: 1 })
  }

  // ---- PICKUP 回溯 ----
  let pickupTraceTicks = 0
  for (const ev of pickupEvents) {
    const dist = pathDist.get(ev.puId)
    if (!dist) continue
    let dNext = dist[ev.tick]
    if (dNext < 0) continue
    const start = Math.max(ev.spawnTick, 0)
    const trace: number[] = []
    let decreased = false
    for (let i = ev.tick - 1; i >= start; i--) {
      const d = dist[i]
      if (d < 0) break
      const p0 = rs.playerPos[i]
      const p1 = rs.playerPos[i + 1]
      if (!p0 || !p1) break
      if (!pixelMoved(p0, p1)) break // 玩家停留（像素级）
      if (dNext >= 0) {
        if (d < dNext) break // 距离变大 = 远离（往回看）
        if (d > dNext) decreased = true // 距离变小 = 接近（不再限制 >1 格）
      }
      dNext = d
      trace.push(i)
    }
    if (!decreased) continue
    for (const i of trace) {
      add(i, V2_TYPE.PICKUP, ev.cell, { puId: ev.puId, d: dist[i] })
      pickupTraceTicks++
    }
  }

  // ---- NAVIGATE（v2.10 段级口径）：推迟到 HUNT/SHOOT/CARVE 之后统一计算（需 HUNT 优先），见文件后部 ----

  // ---- DEFEND：敌人可直射基地/环墙或旁一格（冰冻期也保留）；所有 tick ----
  let defendRawTicks = 0
  let defendRuns = 0
  let defendRunOpen = false
  for (let i = 0; i < ticks; i++) {
    const raw = rs.defendRaw[i]
    if (raw < 0) {
      defendRunOpen = false
      continue
    }
    if (!defendRunOpen) {
      defendRuns++
      defendRunOpen = true
    }
    add(
      i,
      V2_TYPE.DEFEND,
      { col: raw % GRID, row: Math.floor(raw / GRID) },
      { firingPosition: true },
    )
    defendRawTicks++
  }

  // ---- 开火输入按住的连续期（CARVE / HUNT 共用）----
  const holdStart = new Int32Array(ticks).fill(-1)
  const holdEnd = new Int32Array(ticks).fill(-1)
  for (let i = 0; i < ticks;) {
    if (!rs.fire[i]) {
      i++
      continue
    }
    let j = i
    while (j + 1 < ticks && rs.fire[j + 1]) j++
    for (let k = i; k <= j; k++) {
      holdStart[k] = i
      holdEnd[k] = j
    }
    i = j + 1
  }
  const bulletsByHold = new Map<number, BulletInfo[]>()
  for (const bi of bullets.values()) {
    const hs = holdStart[bi.spawnTick]
    if (hs < 0) continue
    const list = bulletsByHold.get(hs) ?? []
    list.push(bi)
    bulletsByHold.set(hs, list)
  }

  // ---- CARVE：墙破坏 → 开火输入按住的连续期 ----
  let carveHoldTicks = 0
  for (const wb of wallBreaks) {
    if (wb.bulletId === null) continue
    const bi = bullets.get(wb.bulletId)
    if (!bi) continue
    const fireTick = bi.spawnTick
    const hs = holdStart[fireTick] >= 0 ? holdStart[fireTick] : fireTick
    const he = holdEnd[fireTick] >= 0 ? holdEnd[fireTick] : fireTick
    // CARVE 区间：开火输入按住起点 → 墙破坏拍（不把破墙后的持续开火算 CARVE）
    for (let i = hs; i <= Math.min(he, wb.tick); i++) {
      if (!rs.playerCells[i]) continue
      add(i, V2_TYPE.CARVE, wb.cell, {
        fireTick,
        breakTick: wb.tick,
        steel: wb.steel,
        flight: wb.tick - fireTick,
      })
      if (i !== fireTick) carveHoldTicks++
    }
  }

  // ---- SHOOT：静止 >=60 拍 + 开火 + 至少一次非拆墙 ----
  let shootRuns = 0
  let shootTicks = 0
  const shootTickSet = new Set<number>()
  const stationary60All = new Set<number>()
  for (let start = 0; start < ticks;) {
    const base = rs.playerPos[start]
    let end = start
    if (!base) {
      start++
      continue
    }
    while (end + 1 < ticks) {
      const c = rs.playerPos[end + 1]
      if (!c || Math.hypot(c.x - base.x, c.y - base.y) > 0.5) break
      end++
    }
    const len = end - start + 1
    if (len >= SHOOT_MIN_TICKS) {
      for (let i = start; i <= end; i++) stationary60All.add(i)
      let hasFire = false
      for (let i = start; i <= end; i++) if (rs.fire[i]) hasFire = true
      const runBullets = [...bullets.values()]
        .filter((b) => !b.wallBreak && !b.wallShot && b.spawnTick >= start && b.spawnTick <= end)
        .sort((a, b) => a.spawnTick - b.spawnTick)
      if (hasFire && runBullets.length > 0) {
        shootRuns++
        for (let i = start; i <= end; i++) {
          let chosen = runBullets.find((b) => b.spawnTick >= i)
          if (!chosen) for (const b of runBullets) if (b.spawnTick <= i) chosen = b
          const tgt: BulletTarget | null = chosen
            ? bulletTarget(chosen, rs)
            : rs.playerCells[start]
              ? { cell: rs.playerCells[start] as Cell, enemyId: null, matchKey: null }
              : null
          if (!tgt) continue
          add(i, V2_TYPE.SHOOT, tgt.cell, {
            run: shootRuns,
            len,
            hitEnemy: chosen ? chosen.hitEnemy !== null : false,
            targetEnemyId: tgt.enemyId ?? -1,
            matchKey: tgt.matchKey ?? 0,
            spawnTick: chosen?.spawnTick ?? -1,
          })
          shootTickSet.add(i)
          shootTicks++
        }
      }
    }
    start = end + 1
  }

  // ---- HUNT：未拆墙炮弹（含打墙不破）→ 开火输入按住的连续期，排除 SHOOT ----
  let huntBullets = 0
  let huntHitEnemy = 0
  let huntNoEnemy = 0
  let wallShotBullets = 0
  let huntHoldTicks = 0
  let huntPreTicks = 0
  for (const bi of bullets.values()) {
    if (bi.wallBreak) continue
    if (bi.wallShot) wallShotBullets++
    if (shootTickSet.has(bi.spawnTick)) continue
    const tgt = bulletTarget(bi, rs)
    const p0 = rs.playerPos[bi.spawnTick]
    const p1 = rs.playerPos[bi.spawnTick + 1]
    const movingShot = !!(p0 && p1 && pixelMoved(p0, p1))
    // 下一次“移动开火”前 74 拍也归 HUNT
    if (movingShot) {
      const preStart = Math.max(0, bi.spawnTick - HUNT_AFTER_TICKS)
      for (let i = preStart; i < bi.spawnTick; i++) {
        if (!rs.playerCells[i]) continue
        if (shootTickSet.has(i)) continue
        add(i, V2_TYPE.HUNT, tgt.cell, {
          hitEnemy: bi.hitEnemy !== null,
          targetEnemyId: tgt.enemyId ?? -1,
          matchKey: tgt.matchKey ?? 0,
          spawnTick: bi.spawnTick,
          pre: true,
        })
        huntPreTicks++
      }
    }
    const holdTo = holdEnd[bi.spawnTick] >= 0 ? holdEnd[bi.spawnTick] : bi.spawnTick
    const he = Math.min(ticks - 1, Math.max(holdTo, bi.spawnTick + HUNT_AFTER_TICKS))
    // HUNT 区间：开火拍 → max(按住结束, 开火+74拍)；SHOOT 期间除外
    for (let i = bi.spawnTick; i <= he; i++) {
      if (!rs.playerCells[i]) continue
      if (shootTickSet.has(i)) continue
      add(i, V2_TYPE.HUNT, tgt.cell, {
        hitEnemy: bi.hitEnemy !== null,
        targetEnemyId: tgt.enemyId ?? -1,
        matchKey: tgt.matchKey ?? 0,
        spawnTick: bi.spawnTick,
        wallShot: bi.wallShot,
        hold: i !== bi.spawnTick,
      })
      if (i !== bi.spawnTick) huntHoldTicks++
    }
    huntBullets++
    if (bi.hitEnemy) huntHitEnemy++
    else huntNoEnemy++
  }

  // ---- 开火按住期补标签：无弹按住→下一个 CARVE/SHOOT/HUNT；全拆墙→下一次开火前算上一次 CARVE；首发前静止→SHOOT ----
  let noBulletHoldTicks = 0
  let carveTailTicks = 0
  let shootPreSpawnTicks = 0
  const bulletSpawnSorted = [...bullets.values()].map((b) => b.spawnTick).sort((a, b) => a - b)
  const bySpawn = new Map<number, BulletInfo>()
  for (const bi of bullets.values()) bySpawn.set(bi.spawnTick, bi)
  const shotClass = (bi: BulletInfo): { type: number; target: Cell; matchKey: number } | null => {
    if (bi.wallBreak && bi.wallCell)
      return { type: V2_TYPE.CARVE, target: bi.wallCell, matchKey: 0 }
    const tgt = bulletTarget(bi, rs)
    if (shootTickSet.has(bi.spawnTick))
      return { type: V2_TYPE.SHOOT, target: tgt.cell, matchKey: tgt.matchKey ?? 0 }
    return { type: V2_TYPE.HUNT, target: tgt.cell, matchKey: tgt.matchKey ?? 0 }
  }
  const nextSpawnAfter = (t: number): number => {
    let lo = 0
    let hi = bulletSpawnSorted.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (bulletSpawnSorted[mid] <= t) lo = mid + 1
      else hi = mid
    }
    return lo < bulletSpawnSorted.length ? bulletSpawnSorted[lo] : -1
  }
  for (let hs = 0; hs < ticks;) {
    if (!rs.fire[hs]) {
      hs++
      continue
    }
    let he = hs
    while (he + 1 < ticks && rs.fire[he + 1]) he++
    const list = bulletsByHold.get(hs) ?? []
    if (list.length === 0) {
      const ns = nextSpawnAfter(he)
      const nbi = ns >= 0 ? bySpawn.get(ns) : undefined
      if (nbi) {
        const cls = shotClass(nbi)
        if (cls) {
          for (let i = hs; i <= he; i++) {
            if (!rs.playerCells[i]) continue
            add(i, cls.type, cls.target, { nextShot: true, matchKey: cls.matchKey })
            noBulletHoldTicks++
          }
        }
      }
    } else if (list.every((b) => b.wallBreak)) {
      let last: BulletInfo | null = null
      for (const b of list) if (b.endTick >= 0 && (!last || b.endTick > last.endTick)) last = b
      if (last && last.wallCell) {
        const carveEnd = Math.min(he, last.endTick)
        const ns = nextSpawnAfter(he)
        if (ns > carveEnd + 1) {
          for (let i = carveEnd + 1; i < ns && i < ticks; i++) {
            if (!rs.playerCells[i]) continue
            add(i, V2_TYPE.CARVE, last.wallCell, { tail: true })
            carveTailTicks++
          }
        }
      }
    } else {
      const first = Math.min(...list.map((b) => b.spawnTick))
      if (first > hs && shootTickSet.has(first)) {
        const firstBi = bySpawn.get(first)
        const tgt: BulletTarget | null = firstBi
          ? bulletTarget(firstBi, rs)
          : rs.playerCells[first]
            ? { cell: rs.playerCells[first] as Cell, enemyId: null, matchKey: null }
            : null
        if (tgt) {
          for (let i = hs; i < first; i++) {
            if (!rs.playerCells[i]) continue
            add(i, V2_TYPE.SHOOT, tgt.cell, {
              preSpawn: true,
              targetEnemyId: tgt.enemyId ?? -1,
              matchKey: tgt.matchKey ?? 0,
              spawnTick: firstBi?.spawnTick ?? -1,
            })
            shootPreSpawnTicks++
          }
        }
      }
    }
    hs = he + 1
  }

  // ---- NAVIGATE（v2.10 段级口径）：连续未开火段，len>=20 且未位移占比 <0.3；HUNT 优先 ----
  let navTicks = 0
  let navRuns = 0
  const hasHunt = (t: number): boolean => {
    for (const l of labels[t]) if (l.type === V2_TYPE.HUNT) return true
    return false
  }
  const idleAt = (t: number): boolean => {
    const a = rs.playerPos[t]
    const b = rs.playerPos[t + 1]
    return !a || !b || !pixelMoved(a, b)
  }
  for (let i = 0; i < ticks;) {
    if (rs.fire[i] || hasHunt(i)) {
      i++
      continue
    }
    // 硬边界 = 开火拍 或 HUNT 拍
    let j = i
    while (j + 1 < ticks && !rs.fire[j + 1] && !hasHunt(j + 1)) j++
    // 双指针取「最早可行的最长窗口」；占比用累计 idle 数，O(len)
    let a = i
    let idle = 0
    for (let b = i; b <= j; b++) {
      if (idleAt(b)) idle++
      while (a <= b && idle / (b - a + 1) >= NAV_MAX_IDLE_FRAC) {
        if (idleAt(a)) idle--
        a++
      }
      if (b - a + 1 >= NAV_MIN_TICKS) {
        const target = rs.playerCells[b]
        if (target) {
          const len = b - a + 1
          for (let k = a; k <= b; k++) {
            add(k, V2_TYPE.NAVIGATE, target, { horizon: len, idleFrac: +(idle / len).toFixed(3) })
          }
          navTicks += len
          navRuns++
        }
        a = b + 1
        idle = 0
      }
    }
    i = j + 1
  }

  // ---- 兜底（v2.10）：仍在按住开火、却未被 CARVE/SHOOT/HUNT 覆盖的拍 ⇒ 按最近子弹归 CARVE/HUNT ----
  // 场景：站定射击（SHOOT）后继续按住开火并开始移动——子弹归属被 SHOOT 排除，按住尾段会裸奔。
  let huntFallbackTicks = 0
  const hasTypeAt = (t: number, type: number): boolean => {
    for (const l of labels[t]) if (l.type === type) return true
    return false
  }
  for (let i = 0; i < ticks; i++) {
    if (!rs.fire[i]) continue
    if (hasTypeAt(i, V2_TYPE.CARVE) || hasTypeAt(i, V2_TYPE.SHOOT) || hasTypeAt(i, V2_TYPE.HUNT))
      continue
    let bi: BulletInfo | null = null
    const hs = holdStart[i]
    if (hs >= 0) {
      let bestD = Infinity
      for (const b of bulletsByHold.get(hs) ?? []) {
        const d = Math.abs(b.spawnTick - i)
        if (d < bestD) {
          bestD = d
          bi = b
        }
      }
    }
    if (!bi) {
      const ns = nextSpawnAfter(i)
      if (ns >= 0) bi = bySpawn.get(ns) ?? null
    }
    if (!bi) continue
    if (bi.wallBreak && bi.wallCell) {
      add(i, V2_TYPE.CARVE, bi.wallCell, { fallback: true })
    } else {
      const tgt = bulletTarget(bi, rs)
      if (tgt) add(i, V2_TYPE.HUNT, tgt.cell, { fallback: true, matchKey: tgt.matchKey ?? 0 })
    }
    huntFallbackTicks++
  }

  // ---- HUNT 合并（v2.10）：两段相隔 <=70 拍，且间隔「三选一」——整段没开过火 / 整段没位移 / 期间有破墙 ----
  // 目标不用固定格：HUNT 打的是会动的敌人（可能同时多个），合并拍按**该拍实时最近的活敌**取格；
  // 该拍无活敌时退化为后一段的目标格（meta.live=false）。
  let huntMergeTicks = 0
  let huntMergeLiveTicks = 0
  const huntRunList: Array<[number, number]> = []
  for (let t = 0; t < ticks;) {
    if (!hasHunt(t)) {
      t++
      continue
    }
    let e = t
    while (e + 1 < ticks && hasHunt(e + 1)) e++
    huntRunList.push([t, e])
    t = e + 1
  }
  /** 破墙拍的前缀计数：brickPre[i] = tick < i 的破墙次数。 */
  const brickPre = new Uint32Array(ticks + 1)
  for (const wb of wallBreaks) {
    if (wb.tick >= 0 && wb.tick <= ticks) brickPre[wb.tick + 1]++
  }
  for (let i = 1; i <= ticks; i++) brickPre[i]! += brickPre[i - 1]!
  /** 该拍实时最近的活敌（HUNT 的“当时在追谁”）；无则 null。 */
  const liveEnemyAt = (t: number): { cell: Cell; matchKey: number } | null => {
    const pc = rs.playerCells[t]
    const es = rs.enemyTicks[t]
    if (!pc || !es || es.length === 0) return null
    let best = es[0]!
    let bd = Infinity
    for (const e of es) {
      const d = Math.abs(e.col - pc.col) + Math.abs(e.row - pc.row)
      if (d < bd) {
        bd = d
        best = e
      }
    }
    return {
      cell: { col: best.col, row: best.row },
      matchKey: matchKeyOf(best.level, best.bonus, best.col, best.row),
    }
  }
  let lastHuntEnd = -1
  for (const [s, e] of huntRunList) {
    if (lastHuntEnd >= 0) {
      const gapLen = s - lastHuntEnd - 1
      if (gapLen > 0 && gapLen <= HUNT_MERGE_GAP) {
        let sawFire = false
        let sawMove = false
        for (let t = lastHuntEnd + 1; t < s; t++) {
          if (rs.fire[t]) sawFire = true
          const pa = rs.playerPos[t]
          const pb = rs.playerPos[t + 1]
          if (pa && pb && pixelMoved(pa, pb)) sawMove = true
        }
        const sawBrick = brickPre[s]! - brickPre[lastHuntEnd + 1]! > 0
        if (!sawFire || !sawMove || sawBrick) {
          let tgtCell: Cell | null = null
          for (const l of labels[s]) if (l.type === V2_TYPE.HUNT) tgtCell = l.target
          for (let t = lastHuntEnd + 1; t < s; t++) {
            if (!rs.playerCells[t]) continue
            const live = liveEnemyAt(t)
            if (live) {
              add(t, V2_TYPE.HUNT, live.cell, {
                merged: true,
                gap: gapLen,
                live: 1,
                matchKey: live.matchKey,
              })
              huntMergeLiveTicks++
            } else if (tgtCell) {
              add(t, V2_TYPE.HUNT, tgtCell, { merged: true, gap: gapLen, live: 0 })
            }
            huntMergeTicks++
          }
        }
      }
    }
    lastHuntEnd = e
  }

  // ---- 去重 + 排序：同一 tick 每种类型只保留一个目标（最近/最相关） ----
  for (let i = 0; i < ticks; i++) {
    const byType = new Map<number, Label>()
    const pc = rs.playerCells[i]
    for (const l of labels[i]) {
      const prev = byType.get(l.type)
      if (!prev) {
        byType.set(l.type, l)
        continue
      }
      if (!pc) continue
      const dp = Math.abs(prev.target.col - pc.col) + Math.abs(prev.target.row - pc.row)
      const dl = Math.abs(l.target.col - pc.col) + Math.abs(l.target.row - pc.row)
      if (dl < dp) byType.set(l.type, l)
    }
    // DEFEND 与 SHOOT 同拍是标签错误（用户口径 2026-12-16）：守家时开火打的是当前威胁，
    // 归 HUNT；已有 HUNT 则只删 SHOOT，没有则把 SHOOT 改写成 HUNT（保留原目标/命中元数据）。
    fixDefendShootLabels(byType)
    // DEFEND 必须配一个指向威胁敌人的 HUNT（用户口径 2026-12-16）：消除裸 DEFEND+NAVIGATE。
    const defId = rs.defendEnemyRaw[i] ?? -1
    const defThreat = defId >= 0 ? (rs.enemyTicks[i]?.find((e) => e.id === defId) ?? null) : null
    fixDefendThreatLabels(byType, defThreat)
    const out = [...byType.values()]
    out.sort((a, b) => (DISPLAY_RANK.get(a.type) ?? 99) - (DISPLAY_RANK.get(b.type) ?? 99))
    labels[i] = out
  }

  let fireTicks = 0
  let stationaryTicks = 0
  for (let i = 0; i < ticks; i++) {
    if (rs.fire[i]) fireTicks++
    const a = rs.playerCells[i]
    const b = rs.playerCells[i + 1]
    if (a && b && sameCell(a, b)) stationaryTicks++
  }

  // ---- 无标签 tick 分布 ----
  const unlabeled: UnlabeledStats = {
    total: 0,
    byPhase: [0, 0, 0, 0],
    byReason: {},
    byFlag: {
      dead: 0,
      moving: 0,
      firing: 0,
      hasEnemy: 0,
      hasThreat: 0,
      hasPowerup: 0,
      bulletInFlight: 0,
      freeze: 0,
    },
    runs: {},
    maxRun: 0,
  }
  const addReason = (k: string): void => {
    unlabeled.byReason[k] = (unlabeled.byReason[k] ?? 0) + 1
  }
  const addRun = (len: number): void => {
    const k =
      len <= 1
        ? '1'
        : len <= 5
          ? '2-5'
          : len <= 10
            ? '6-10'
            : len <= 20
              ? '11-20'
              : len <= 60
                ? '21-60'
                : len <= 120
                  ? '61-120'
                  : '>120'
    unlabeled.runs[k] = (unlabeled.runs[k] ?? 0) + 1
    if (len > unlabeled.maxRun) unlabeled.maxRun = len
  }
  let run = 0
  const fireTicksList: number[] = []
  for (let i = 0; i < ticks; i++) if (rs.fire[i]) fireTicksList.push(i)
  const bulletShots: number[] = []
  const movingBulletShots: number[] = []
  for (const bi of bullets.values()) {
    bulletShots.push(bi.spawnTick)
    const p0 = rs.playerPos[bi.spawnTick]
    const p1 = rs.playerPos[bi.spawnTick + 1]
    if (p0 && p1 && pixelMoved(p0, p1)) movingBulletShots.push(bi.spawnTick)
  }
  bulletShots.sort((a, b) => a - b)
  movingBulletShots.sort((a, b) => a - b)
  const CD_TICKS = 74 // 引擎基础冷却 1300ms / 1.05 ≈ 74 tick（星级更高更快）
  const emptyProbe = (): ProbeDist => ({
    n: 0,
    prevFire: {},
    nextFire: {},
    prevBullet: {},
    nextBullet: {},
    withinAfterMovingShot: 0,
    withinBeforeMovingShot: 0,
    withinEitherMovingShot: 0,
  })
  const probe: UnlabeledProbe = {
    cdTicks: CD_TICKS,
    calmMoving: emptyProbe(),
    calmIdle: emptyProbe(),
    reasonRuns: {},
    calmFiringBreakdown: {},
    threatBreakdown: {},
  }
  const bump = (m: Record<string, number>, k: string): void => {
    m[k] = (m[k] ?? 0) + 1
  }
  const updateProbe = (p: ProbeDist, i: number): void => {
    p.n++
    const pf = prevDist(fireTicksList, i)
    const nf = nextDist(fireTicksList, i)
    const pb = prevDist(bulletShots, i)
    const nb = nextDist(bulletShots, i)
    bump(p.prevFire, distBucket(pf))
    bump(p.nextFire, distBucket(nf))
    bump(p.prevBullet, distBucket(pb))
    bump(p.nextBullet, distBucket(nb))
    const after = prevDist(movingBulletShots, i)
    const before = nextDist(movingBulletShots, i)
    if (after >= 0 && after <= CD_TICKS) p.withinAfterMovingShot++
    if (before >= 0 && before <= CD_TICKS) p.withinBeforeMovingShot++
    if ((after >= 0 && after <= CD_TICKS) || (before >= 0 && before <= CD_TICKS))
      p.withinEitherMovingShot++
  }
  let reasonRun = ''
  let reasonRunLen = 0
  const finalizeReasonRun = (): void => {
    if (!reasonRun || reasonRunLen === 0) return
    const r = probe.reasonRuns[reasonRun] ?? { runs: 0, ticks: 0, max: 0 }
    r.runs++
    r.ticks += reasonRunLen
    if (reasonRunLen > r.max) r.max = reasonRunLen
    probe.reasonRuns[reasonRun] = r
    reasonRun = ''
    reasonRunLen = 0
  }
  for (let i = 0; i < ticks; i++) {
    if (labels[i].length > 0) {
      finalizeReasonRun()
      if (run > 0) {
        addRun(run)
        run = 0
      }
      continue
    }
    unlabeled.total++
    run++
    unlabeled.byPhase[Math.min(3, Math.floor((4 * i) / Math.max(1, ticks)))]++
    const pc = rs.playerCells[i]
    const pos = rs.playerPos[i]
    const posNext = rs.playerPos[i + 1]
    const moving = !!(pos && posNext && pixelMoved(pos, posNext))
    const firing = rs.fire[i]
    const enemies = rs.enemyTicks[i]
    const hasEnemy = enemies.length > 0
    const hasThreat = enemies.some((e) => manhattan(e, BASE_POS) <= THREAT_RADIUS)
    const hasPowerup = rs.powerupTicks[i].length > 0
    const bullet = rs.bulletCellsByTick[i].length > 0
    const dead = !pc
    const freeze = rs.freeze[i]
    if (dead) unlabeled.byFlag.dead++
    if (moving) unlabeled.byFlag.moving++
    if (firing) unlabeled.byFlag.firing++
    if (hasEnemy) unlabeled.byFlag.hasEnemy++
    if (hasThreat) unlabeled.byFlag.hasThreat++
    if (hasPowerup) unlabeled.byFlag.hasPowerup++
    if (bullet) unlabeled.byFlag.bulletInFlight++
    if (freeze) unlabeled.byFlag.freeze++
    let reason: string
    if (dead) reason = 'dead'
    else if (freeze) reason = 'freeze_no_label'
    else if (!hasEnemy && !hasPowerup) {
      reason =
        !moving && !firing
          ? 'quiet_empty_idle'
          : !firing
            ? 'quiet_empty_moving'
            : 'quiet_empty_firing'
    } else if (hasThreat) {
      reason = firing
        ? 'threat_firing_no_label'
        : moving
          ? 'threat_moving_no_label'
          : 'threat_idle_no_label'
    } else {
      reason = firing
        ? 'calm_firing_no_label'
        : moving
          ? 'calm_moving_no_label'
          : 'calm_idle_no_label'
    }
    addReason(reason)
    if (reason === reasonRun) reasonRunLen++
    else {
      finalizeReasonRun()
      reasonRun = reason
      reasonRunLen = 1
    }
    if (reason === 'calm_moving_no_label') updateProbe(probe.calmMoving, i)
    else if (reason === 'calm_idle_no_label') updateProbe(probe.calmIdle, i)
    if (reason === 'calm_firing_no_label') {
      const hs = holdStart[i]
      const list = hs >= 0 ? (bulletsByHold.get(hs) ?? []) : []
      let key: string
      if (hs < 0) key = 'no_hold'
      else if (list.length === 0) key = 'no_bullet_in_hold'
      else {
        const first = Math.min(...list.map((b) => b.spawnTick))
        const allWallBreak = list.every((b) => b.wallBreak)
        const anyHunt = list.some((b) => !b.wallBreak)
        if (i < first) key = 'pre_first_spawn'
        else if (allWallBreak) key = 'all_wall_break'
        else if (stationary60All.has(i) && !shootTickSet.has(i)) key = 'stationary60_unqualified'
        else if (anyHunt) key = 'has_hunt_but_unlabeled'
        else key = 'other'
      }
      const k = `${key}:${moving ? 'moving' : 'idle'}`
      probe.calmFiringBreakdown[k] = (probe.calmFiringBreakdown[k] ?? 0) + 1
    }
    if (reason.startsWith('threat_')) {
      const tc = rs.threatCase[i] || 'none'
      const action = reason.includes('moving')
        ? 'moving'
        : reason.includes('firing')
          ? 'firing'
          : 'idle'
      const k = `${tc}:${action}`
      probe.threatBreakdown[k] = (probe.threatBreakdown[k] ?? 0) + 1
    }
  }
  finalizeReasonRun()
  if (run > 0) addRun(run)
  for (const b of bullets.values()) b.targetCell = bulletTarget(b, rs)

  return {
    game,
    stage: meta.stage,
    ticks,
    playerCells: rs.playerCells.slice(0, ticks),
    labels,
    defendCandidates: rs.defendCandidatesRaw.slice(0, ticks),
    pickupEvents,
    unlabeled,
    unlabeledProbe: probe,
    bullets: [...bullets.values()],
    wallBreaks,
    stats: {
      freezeTicks,
      threatTicks: rs.threatTicks,
      defendRawTicks,
      defendRuns,
      shootRuns,
      shootTicks,
      navTicks,
      navRuns,
      huntMergeTicks,
      huntMergeLiveTicks,
      huntFallbackTicks,
      pickupEvents: pickupEvents.length,
      pickupTraceTicks,
      wallBreaks: wallBreaks.length,
      wallBreaksAttributed: wallBreaks.filter((w) => w.bulletId !== null).length,
      carveHoldTicks,
      bullets: bullets.size,
      fireTicks,
      stationaryTicks,
      huntBullets,
      huntHitEnemy,
      huntNoEnemy,
      huntHoldTicks,
      huntPreTicks,
      noBulletHoldTicks,
      carveTailTicks,
      shootPreSpawnTicks,
      wallShotBullets,
    },
  }
}

function main(): void {
  const args = parseArgs()
  const lines = readFileSync(args.file, 'utf8').trim().split(/\r?\n/)
  const limit = args.limit > 0 ? Math.min(args.limit, lines.length) : lines.length
  mkdirSync(args.out, { recursive: true })
  const labelsPath = `${args.out}/labels.ndjson`
  writeFileSync(labelsPath, '')
  const bulletsPath = `${args.out}/bullets.ndjson`
  if (args.dumpBullets) writeFileSync(bulletsPath, '')
  const typeCount = Array.from({ length: 8 }, () => 0)
  const ticksWithLabel = Array.from({ length: 8 }, () => 0)
  const setSizes = Array.from({ length: 16 }, () => 0)
  const co = new Map<string, number>()
  let totalTicks = 0
  let totalDecisions = 0
  let trunc4 = 0
  const gameStats: GameResult['stats'][] = []
  const unlabeledAgg = {
    total: 0,
    byPhase: [0, 0, 0, 0],
    byReason: {} as Record<string, number>,
    byFlag: {} as Record<string, number>,
    runs: {} as Record<string, number>,
    maxRun: 0,
  }
  const stageTicks = new Map<number, number>()
  const stageUnlabeled = new Map<number, number>()
  const probeAgg = {
    cdTicks: 74,
    calmMoving: {
      n: 0,
      prevFire: {} as Record<string, number>,
      nextFire: {} as Record<string, number>,
      prevBullet: {} as Record<string, number>,
      nextBullet: {} as Record<string, number>,
      withinAfterMovingShot: 0,
      withinBeforeMovingShot: 0,
      withinEitherMovingShot: 0,
    },
    calmIdle: {
      n: 0,
      prevFire: {} as Record<string, number>,
      nextFire: {} as Record<string, number>,
      prevBullet: {} as Record<string, number>,
      nextBullet: {} as Record<string, number>,
      withinAfterMovingShot: 0,
      withinBeforeMovingShot: 0,
      withinEitherMovingShot: 0,
    },
    reasonRuns: {} as Record<string, { runs: number; ticks: number; max: number }>,
    calmFiringBreakdown: {} as Record<string, number>,
    threatBreakdown: {} as Record<string, number>,
  }
  const mergeProbe = (
    target: typeof probeAgg.calmMoving,
    src: {
      n: number
      prevFire: Record<string, number>
      nextFire: Record<string, number>
      prevBullet: Record<string, number>
      nextBullet: Record<string, number>
      withinAfterMovingShot: number
      withinBeforeMovingShot: number
      withinEitherMovingShot: number
    },
  ): void => {
    target.n += src.n
    for (const [k, v] of Object.entries(src.prevFire))
      target.prevFire[k] = (target.prevFire[k] ?? 0) + v
    for (const [k, v] of Object.entries(src.nextFire))
      target.nextFire[k] = (target.nextFire[k] ?? 0) + v
    for (const [k, v] of Object.entries(src.prevBullet))
      target.prevBullet[k] = (target.prevBullet[k] ?? 0) + v
    for (const [k, v] of Object.entries(src.nextBullet))
      target.nextBullet[k] = (target.nextBullet[k] ?? 0) + v
    target.withinAfterMovingShot += src.withinAfterMovingShot
    target.withinBeforeMovingShot += src.withinBeforeMovingShot
    target.withinEitherMovingShot += src.withinEitherMovingShot
  }
  const decisionTypes: number[] = []
  const decisionCells: number[] = []
  const decisionValid: number[] = []
  const decisionTicks: number[] = []
  const decisionGame: number[] = []

  for (let game = 0; game < limit; game++) {
    const res = runGame(lines[game], game)
    if (!res) continue
    gameStats.push(res.stats)
    stageTicks.set(res.stage, (stageTicks.get(res.stage) ?? 0) + res.ticks)
    stageUnlabeled.set(res.stage, (stageUnlabeled.get(res.stage) ?? 0) + res.unlabeled.total)
    unlabeledAgg.total += res.unlabeled.total
    for (let p = 0; p < 4; p++) unlabeledAgg.byPhase[p] += res.unlabeled.byPhase[p]
    for (const [k, v] of Object.entries(res.unlabeled.byReason))
      unlabeledAgg.byReason[k] = (unlabeledAgg.byReason[k] ?? 0) + v
    for (const [k, v] of Object.entries(res.unlabeled.byFlag))
      unlabeledAgg.byFlag[k] = (unlabeledAgg.byFlag[k] ?? 0) + v
    for (const [k, v] of Object.entries(res.unlabeled.runs))
      unlabeledAgg.runs[k] = (unlabeledAgg.runs[k] ?? 0) + v
    if (res.unlabeled.maxRun > unlabeledAgg.maxRun) unlabeledAgg.maxRun = res.unlabeled.maxRun
    mergeProbe(probeAgg.calmMoving, res.unlabeledProbe.calmMoving)
    mergeProbe(probeAgg.calmIdle, res.unlabeledProbe.calmIdle)
    for (const [k, v] of Object.entries(res.unlabeledProbe.reasonRuns)) {
      const r = probeAgg.reasonRuns[k] ?? { runs: 0, ticks: 0, max: 0 }
      r.runs += v.runs
      r.ticks += v.ticks
      if (v.max > r.max) r.max = v.max
      probeAgg.reasonRuns[k] = r
    }
    for (const [k, v] of Object.entries(res.unlabeledProbe.calmFiringBreakdown)) {
      probeAgg.calmFiringBreakdown[k] = (probeAgg.calmFiringBreakdown[k] ?? 0) + v
    }
    for (const [k, v] of Object.entries(res.unlabeledProbe.threatBreakdown)) {
      probeAgg.threatBreakdown[k] = (probeAgg.threatBreakdown[k] ?? 0) + v
    }
    const linesOut: string[] = []
    for (let i = 0; i < res.ticks; i++) {
      totalTicks++
      const ls = res.labels[i]
      for (const l of ls) typeCount[l.type]++
      ticksWithLabel[Math.min(8, ls.length)]++
      setSizes[Math.min(15, ls.length)]++
      if (ls.length > 4) trunc4++
      const uniqTypes = [...new Set(ls.map((x) => x.type))].sort((a, b) => a - b)
      for (let a = 0; a < uniqTypes.length; a++) {
        for (let b = a + 1; b < uniqTypes.length; b++) {
          const key = `${V2_NAMES[uniqTypes[a]]}+${V2_NAMES[uniqTypes[b]]}`
          co.set(key, (co.get(key) ?? 0) + 1)
        }
      }
      linesOut.push(
        JSON.stringify({
          game,
          stage: res.stage,
          tick: i,
          player: res.playerCells[i] ?? null,
          // 仅在有候选时落盘，避免给每条 tick 行加空数组（~170k 行）。
          ...((res.defendCandidates[i]?.length ?? 0) > 0
            ? { defendCandidates: res.defendCandidates[i] }
            : {}),
          labels: ls.map((l) => ({
            type: l.type,
            typeName: V2_NAMES[l.type],
            targetCol: l.target.col,
            targetRow: l.target.row,
            meta: l.meta,
          })),
        }),
      )
      if (i % K_DECISION === 0) {
        totalDecisions++
        decisionTicks.push(i)
        decisionGame.push(game)
        // 兼容 4 槽视图：显示顺序取前 4
        const top = ls.slice(0, 4)
        for (let s = 0; s < 4; s++) {
          const l = top[s]
          decisionTypes.push(l ? l.type : 0)
          decisionCells.push(l ? l.target.row * GRID + l.target.col : 0xffff)
          decisionValid.push(l ? 1 : 0)
        }
      }
    }
    appendFileSync(labelsPath, linesOut.join('\n') + '\n')
    if (args.dumpBullets) {
      const bulletLines = res.bullets.map((b) =>
        JSON.stringify({
          game,
          stage: res.stage,
          id: b.id,
          spawnTick: b.spawnTick,
          dir: b.dir,
          x: b.spawnX,
          y: b.spawnY,
          w: b.spawnW,
          h: b.spawnH,
          speed: b.spawnSpeed,
          endTick: b.endTick,
          wallBreak: b.wallBreak,
          wallShot: b.wallShot,
          hitEnemy: b.hitEnemy,
          hitEnemyId: b.hitEnemyId,
          target: b.targetCell?.cell ?? null,
          targetEnemyId: b.targetCell?.enemyId ?? -1,
          cells: b.cells,
          enemies: b.spawnEnemies,
        }),
      )
      appendFileSync(bulletsPath, bulletLines.join('\n') + '\n')
    }
  }

  const probeOut = (p: typeof probeAgg.calmMoving): Record<string, unknown> => ({
    n: p.n,
    withinAfterMovingShot: p.n > 0 ? p.withinAfterMovingShot / p.n : NaN,
    withinBeforeMovingShot: p.n > 0 ? p.withinBeforeMovingShot / p.n : NaN,
    withinEitherMovingShot: p.n > 0 ? p.withinEitherMovingShot / p.n : NaN,
    prevFire: p.prevFire,
    nextFire: p.nextFire,
    prevBullet: p.prevBullet,
    nextBullet: p.nextBullet,
  })
  const summary = {
    file: args.file,
    labelVersion: LABEL_VERSION,
    games: gameStats.length,
    ticks: totalTicks,
    decisions: totalDecisions,
    rules: {
      pickup: '从拾取拍回溯：A* 距离非增（至少一次严格下降）、像素未停留、不早于道具出现拍',
      navigate: '连续未开火段：len>=20 且未位移占比 <0.3；HUNT 优先（v2.10）',
      defend:
        '敌人处于可直射基地/环墙的位置或其 4 邻格（冰冻期也保留）；目标=敌人与基地之间的中间可站立格；所有 tick',
      freeze: 'freezeTimer>0 的所有 tick（与 DEFEND 可共存）',
      carve: '砖/钢被玩家子弹破坏 → 该子弹开火拍所在按住连续期的起点→破坏拍',
      shoot: '像素停留 ≥60 拍、期间开火、至少一发非拆墙',
      hunt: '未拆墙（含打墙不破）的玩家炮弹 → 移动开火前74拍 + 开火拍→max(按住结束, 开火+74拍)；不属于 SHOOT；两段相隔<=70且间隔「整段没开火∨没位移∨有破墙」⇒ 合并（目标取该拍实时最近活敌）',
      idle: '（v2.9 起移出 goal；无目标由全零 presence 表示）',
      set: '变长集合，不截断；显示顺序 PICKUP/DEFEND/NAVIGATE/FREEZE/CARVE/SHOOT/HUNT',
    },
    typeCount: Object.fromEntries(V2_NAMES.map((n, i) => [n, typeCount[i]])),
    ticksWithLabels: Object.fromEntries(ticksWithLabel.map((n, i) => [String(i), n])),
    setSizeHistogram: Object.fromEntries(setSizes.map((n, i) => [String(i), n])),
    coverage: totalTicks > 0 ? 1 - ticksWithLabel[0] / totalTicks : 0,
    meanLabelsPerTick: totalTicks > 0 ? typeCount.reduce((a, b) => a + b, 0) / totalTicks : 0,
    fourSlotTruncationRate: totalTicks > 0 ? trunc4 / totalTicks : 0,
    unlabeled: {
      total: unlabeledAgg.total,
      rate: totalTicks > 0 ? unlabeledAgg.total / totalTicks : 0,
      byPhase: unlabeledAgg.byPhase,
      byReason: unlabeledAgg.byReason,
      byFlag: unlabeledAgg.byFlag,
      runs: unlabeledAgg.runs,
      maxRun: unlabeledAgg.maxRun,
      stageTop: [...stageTicks.entries()]
        .map(([stage, ticks]) => {
          const u = stageUnlabeled.get(stage) ?? 0
          return { stage, ticks, unlabeled: u, rate: ticks > 0 ? u / ticks : 0 }
        })
        .sort((a, b) => b.rate - a.rate)
        .slice(0, 12),
    },
    coOccurrenceTop: Object.fromEntries([...co.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)),
    unlabeledProbe: {
      cdTicks: probeAgg.cdTicks,
      calmMoving: probeOut(probeAgg.calmMoving),
      calmIdle: probeOut(probeAgg.calmIdle),
      reasonRuns: probeAgg.reasonRuns,
      calmFiringBreakdown: probeAgg.calmFiringBreakdown,
      threatBreakdown: probeAgg.threatBreakdown,
    },
    gameStats: {
      freezeTicks: gameStats.reduce((s, x) => s + x.freezeTicks, 0),
      threatTicks: gameStats.reduce((s, x) => s + x.threatTicks, 0),
      defendRawTicks: gameStats.reduce((s, x) => s + x.defendRawTicks, 0),
      defendRuns: gameStats.reduce((s, x) => s + x.defendRuns, 0),
      shootRuns: gameStats.reduce((s, x) => s + x.shootRuns, 0),
      shootTicks: gameStats.reduce((s, x) => s + x.shootTicks, 0),
      navTicks: gameStats.reduce((s, x) => s + x.navTicks, 0),
      navRuns: gameStats.reduce((s, x) => s + x.navRuns, 0),
      huntMergeTicks: gameStats.reduce((s, x) => s + x.huntMergeTicks, 0),
      huntMergeLiveTicks: gameStats.reduce((s, x) => s + x.huntMergeLiveTicks, 0),
      huntFallbackTicks: gameStats.reduce((s, x) => s + x.huntFallbackTicks, 0),
      pickupEvents: gameStats.reduce((s, x) => s + x.pickupEvents, 0),
      pickupTraceTicks: gameStats.reduce((s, x) => s + x.pickupTraceTicks, 0),
      wallBreaks: gameStats.reduce((s, x) => s + x.wallBreaks, 0),
      wallBreaksAttributed: gameStats.reduce((s, x) => s + x.wallBreaksAttributed, 0),
      carveHoldTicks: gameStats.reduce((s, x) => s + x.carveHoldTicks, 0),
      bullets: gameStats.reduce((s, x) => s + x.bullets, 0),
      fireTicks: gameStats.reduce((s, x) => s + x.fireTicks, 0),
      stationaryTicks: gameStats.reduce((s, x) => s + x.stationaryTicks, 0),
      huntBullets: gameStats.reduce((s, x) => s + x.huntBullets, 0),
      huntHitEnemy: gameStats.reduce((s, x) => s + x.huntHitEnemy, 0),
      huntNoEnemy: gameStats.reduce((s, x) => s + x.huntNoEnemy, 0),
      huntHoldTicks: gameStats.reduce((s, x) => s + x.huntHoldTicks, 0),
      huntPreTicks: gameStats.reduce((s, x) => s + x.huntPreTicks, 0),
      noBulletHoldTicks: gameStats.reduce((s, x) => s + x.noBulletHoldTicks, 0),
      carveTailTicks: gameStats.reduce((s, x) => s + x.carveTailTicks, 0),
      shootPreSpawnTicks: gameStats.reduce((s, x) => s + x.shootPreSpawnTicks, 0),
      wallShotBullets: gameStats.reduce((s, x) => s + x.wallShotBullets, 0),
    },
  }
  writeFileSync(`${args.out}/summary.json`, JSON.stringify(summary, null, 2))
  writeFileSync(
    `${args.out}/manifest.json`,
    JSON.stringify(
      {
        exporter: 'export-goal-labels-v2',
        labelVersion: LABEL_VERSION,
        file: args.file,
        games: gameStats.length,
        ticks: totalTicks,
        decisions: totalDecisions,
        constants: {
          K_DECISION,
          NAV_MIN_TICKS,
          NAV_MAX_IDLE_FRAC,
          HUNT_MERGE_GAP,
          HUNT_AFTER_TICKS,
          SHOOT_MIN_TICKS,
          THREAT_RADIUS,
        },
        types: V2_NAMES,
        displayOrder: DISPLAY_ORDER.map((t) => V2_NAMES[t]),
      },
      null,
      2,
    ),
  )
  writeNpy(
    `${args.out}/goal_type_v2.npy`,
    Uint8Array.from(decisionTypes),
    [totalDecisions, 4],
    'u1',
  )
  writeNpy(
    `${args.out}/goal_cell_v2.npy`,
    Uint16Array.from(decisionCells),
    [totalDecisions, 4],
    'u2',
  )
  writeNpy(
    `${args.out}/goal_valid_v2.npy`,
    Uint8Array.from(decisionValid),
    [totalDecisions, 4],
    'u1',
  )
  writeNpy(`${args.out}/decision_tick.npy`, Uint16Array.from(decisionTicks), [totalDecisions], 'u2')
  writeNpy(`${args.out}/decision_game.npy`, Uint8Array.from(decisionGame), [totalDecisions], 'u1')

  const md = [
    '# v2 动作归因标签 summary',
    '',
    `games=${summary.games} ticks=${summary.ticks} decisions=${summary.decisions} coverage=${summary.coverage.toFixed(3)} meanLabels=${summary.meanLabelsPerTick.toFixed(3)} 4slotTrunc=${summary.fourSlotTruncationRate.toFixed(3)}`,
    '',
    '| type | count |',
    '|---|---:|',
    ...V2_NAMES.map((n, i) => `| ${n} | ${typeCount[i]} |`),
    '',
    'game stats:',
    JSON.stringify(summary.gameStats, null, 2),
    '',
    'unlabeled:',
    JSON.stringify(
      {
        total: summary.unlabeled.total,
        rate: summary.unlabeled.rate,
        byPhase: summary.unlabeled.byPhase,
        byReason: summary.unlabeled.byReason,
        byFlag: summary.unlabeled.byFlag,
        runs: summary.unlabeled.runs,
        maxRun: summary.unlabeled.maxRun,
        stageTop: summary.unlabeled.stageTop,
      },
      null,
      2,
    ),
    '',
    'unlabeledProbe:',
    JSON.stringify(summary.unlabeledProbe, null, 2),
    '',
    'co-occurrence top:',
    JSON.stringify(summary.coOccurrenceTop, null, 2),
  ]
  writeFileSync(`${args.out}/summary.md`, md.join('\n'))
  console.log(md.join('\n'))
}

if (import.meta.main) main()

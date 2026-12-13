/**
 * defend-rule-probe.ts — 新 DEFEND 四条规则并集的离线体检（2026-12-13）。
 *
 * 只回答三个问题，不改 `src/`、不产出语料：
 *   ① **覆盖率**：四条规则并集在 185 局人类录像里占多少拍？每拍几辆威胁车？
 *   ② **差量**：相对现有 `isDefendThreat`（v2 标签口径）多了什么、少了什么？
 *   ③ **区分度**：DEFEND=on 的拍里，人类是否真的在看这些车（炮口对准 / 开火）？
 *      以及七个候选威胁因子各自对「人类选了哪辆车」的单变量 AUC。
 *
 * 四条规则（用户 2026-12-13 定义）：
 *   c1 直射位       站/压在 `computeFiringPositions` 的格子上（能直射基地或环墙）；
 *   c2 直射位旁一格 4 邻格里有直射位；
 *   c3 A* ≤6 格     从环墙出发的多源 BFS 走格数 ≤6（**不带** `not_aligned` 门）；
 *   c4 两块墙       沿当前朝向，到基地/环墙之间正好隔 2 块砖（钢 ⇒ 永远不可能）。
 *
 * 口径与已知偏差（都写在这里，避免以后当结论用）：
 *   · c4 走的是**格心射线**，不是 `seal.ts` 的 4px 弹丸带；跨格边界会差一格。
 *   · A* 距离 = 多源 BFS（源 = 8 个环墙格，dist 0）走空格；砖/钢/水/基地不可走。
 *     所以「贴着环墙站」= 1，不是 0；和 `dBaseOf` 的曼哈顿不是同一原点。
 *   · c3 同时算曼哈顿版（c3m）做对照，用来分离「换 A*」本身的影响。
 *   · 「人类在看这辆车」= 玩家炮口格心射线先撞到的第一辆敌车就是它；撞墙先于车则不算。
 *
 * 用法：
 *   bun tools/sim/human-replay/defend-rule-probe.ts --limit 3 --out tmp/defend-probe-smoke
 *   bun tools/sim/human-replay/defend-rule-probe.ts --out tmp/defend-probe
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS, CELL, DIR_VECTORS, GRID } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import {
  computeFiringPositions,
  isDefendThreat,
  threatCase,
  type CellXY,
} from '../../../src/ai/rule/defend-threat'
import { laneAhead } from '../../../src/ai/rule/seal'
import { RING_CELLS } from '../../../src/utils/base-ring'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import type { Replay } from '../../../src/replay/types'
import type { Tank } from '../../../src/types'
import { setupWorld } from './goal-human-floor'

const N = GRID * GRID
const PASSABLE = new Set(['empty', 'grass', 'ice'])
const DIRS: ReadonlyArray<{ dc: number; dr: number }> = [
  { dc: 0, dr: -1 },
  { dc: 0, dr: 1 },
  { dc: -1, dr: 0 },
  { dc: 1, dr: 0 },
]

// ------------------------------------------------------------------ 几何

const centerOf = (t: Tank): CellXY => ({
  col: Math.floor((t.x + t.w / 2) / CELL),
  row: Math.floor((t.y + t.h / 2) / CELL),
})

const manhattan = (a: CellXY, b: CellXY): number =>
  Math.abs(a.col - b.col) + Math.abs(a.row - b.row)

/** 多源 BFS：源 = 8 个环墙格（dist 0），只走坦克能站的格。不可达 = -1。 */
function buildPathField(world: World): Int16Array {
  const field = new Int16Array(N).fill(-1)
  const queue = new Int32Array(N)
  let head = 0
  let tail = 0
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    const idx = c.row * GRID + c.col
    if (field[idx] !== -1) continue
    field[idx] = 0
    queue[tail++] = idx
  }
  const grid = world.tileMap.grid
  while (head < tail) {
    const idx = queue[head++]!
    const col = idx % GRID
    const row = (idx / GRID) | 0
    const nd = field[idx]! + 1
    if (nd > 40) continue
    for (let d = 0; d < DIRS.length; d++) {
      const dc = col + DIRS[d]!.dc
      const dr = row + DIRS[d]!.dr
      if (dc < 0 || dc >= GRID || dr < 0 || dr >= GRID) continue
      const ni = dr * GRID + dc
      if (field[ni] !== -1) continue
      if (!PASSABLE.has(grid[dr]![dc]!)) continue
      field[ni] = nd
      queue[tail++] = ni
    }
  }
  return field
}

/**
 * 沿当前朝向，到基地/环墙之间隔了几块砖。
 *   0 = 已经是直射位（射线直接撞到基地/环墙）；2 = 再打两块砖才通；99 = 钢/出界/不通。
 */
function bricksAhead(world: World, t: Tank): number {
  const v = DIR_VECTORS[t.dir]
  if (v.dx === 0 && v.dy === 0) return 99
  const grid = world.tileMap.grid
  const c0 = centerOf(t)
  let col = c0.col + v.dx
  let row = c0.row + v.dy
  let bricks = 0
  for (let k = 0; k < 40; k++) {
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return 99
    const tile = grid[row]![col]!
    if (tile === 'base') return bricks
    if (tile === 'steel') return 99
    if (tile === 'brick') {
      // 环墙砖本身就是直射目标：到它为止，砖数就是答案。
      for (let i = 0; i < RING_CELLS.length; i++) {
        const r = RING_CELLS[i]!
        if (r.col === col && r.row === row) return bricks
      }
      bricks += 1
      if (bricks > 8) return 99
    }
    col += v.dx
    row += v.dy
  }
  return 99
}

/** 玩家炮口格心射线先撞到的敌车 id；`-1` = 先撞墙/没撞到车。 */
function aimedEnemyId(world: World, player: Tank): number {
  const v = DIR_VECTORS[player.dir]
  if (v.dx === 0 && v.dy === 0) return -1
  const grid = world.tileMap.grid
  const p = centerOf(player)
  let col = p.col + v.dx
  let row = p.row + v.dy
  const tanks = world.allTanks
  for (let k = 0; k < 26; k++) {
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return -1
    const tile = grid[row]![col]!
    if (tile === 'brick' || tile === 'steel' || tile === 'base') return -1
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      const tl = Math.floor(t.x / CELL)
      const tr = Math.floor(t.y / CELL)
      const tc = Math.floor((t.x + t.w - 1) / CELL)
      const tb = Math.floor((t.y + t.h - 1) / CELL)
      if (col >= tl && col <= tc && row >= tr && row <= tb) return t.id
    }
    col += v.dx
    row += v.dy
  }
  return -1
}

// ------------------------------------------------------------------ AUC（分桶，O(1) 内存）

const AUC_BINS = 64

/** 单变量 AUC：用一个因子的分数预测「这辆威胁车就是人类炮口对着的那辆」。 */
class HistAuc {
  readonly pos = new Float64Array(AUC_BINS)
  readonly neg = new Float64Array(AUC_BINS)
  nPos = 0
  nNeg = 0
  sumPos = 0
  sumNeg = 0
  readonly lo: number
  readonly hi: number
  constructor(lo: number, hi: number) {
    this.lo = lo
    this.hi = hi
  }
  add(score: number, isPos: boolean): void {
    const span = this.hi - this.lo
    const raw = span === 0 ? 0 : (score - this.lo) / span
    const bin = Math.max(0, Math.min(AUC_BINS - 1, Math.floor(raw * AUC_BINS)))
    if (isPos) {
      this.pos[bin]! += 1
      this.nPos += 1
      this.sumPos += score
    } else {
      this.neg[bin]! += 1
      this.nNeg += 1
      this.sumNeg += score
    }
  }
  auc(): number {
    if (this.nPos === 0 || this.nNeg === 0) return Number.NaN
    let cumNeg = 0
    let sum = 0
    for (let b = 0; b < AUC_BINS; b++) {
      sum += this.pos[b]! * (cumNeg + 0.5 * this.neg[b]!)
      cumNeg += this.neg[b]!
    }
    return sum / (this.nPos * this.nNeg)
  }
}

interface Factor {
  key: string
  label: string
  lo: number
  hi: number
  value: (ctx: ThreatCtx) => number
}

interface ThreatCtx {
  enemy: Tank
  cell: CellXY
  dBaseM: number
  dBasePath: number
  dPlayer: number
  firePos: number
  bricks: number
  lane: string
  shots: number
  hpFrac: number
  approach: number
}

const FACTORS: readonly Factor[] = [
  { key: 'dBaseM', label: '-dBase(曼哈顿)', lo: -26, hi: 0, value: (c) => -c.dBaseM },
  {
    key: 'dBasePath',
    label: '-dBase(A*)',
    lo: -20,
    hi: 0,
    value: (c) => -Math.min(20, c.dBasePath),
  },
  { key: 'dPlayer', label: '-dPlayer', lo: -26, hi: 0, value: (c) => -c.dPlayer },
  { key: 'firePos', label: '直射位(2/1/0)', lo: 0, hi: 2, value: (c) => c.firePos },
  {
    key: 'bricks',
    label: '-前方砖数',
    lo: -8,
    hi: 0,
    value: (c) => -Math.min(8, c.bricks),
  },
  { key: 'laneBase', label: '裸奔弹道', lo: 0, hi: 1, value: (c) => (c.lane === 'base' ? 1 : 0) },
  { key: 'laneRing', label: '对准环墙', lo: 0, hi: 1, value: (c) => (c.lane === 'ring' ? 1 : 0) },
  { key: 'shots', label: '-几发拆基地', lo: -4, hi: -1, value: (c) => -c.shots },
  { key: 'approach', label: '正在靠近', lo: 0, hi: 1, value: (c) => c.approach },
  { key: 'hpFrac', label: '掉血比例', lo: 0, hi: 1, value: (c) => c.hpFrac },
]

/** 两个不反映基地威胁的混淆项：离玩家近（炮口顺手）、已经残血（补刀习惯）。 */
const CONFOUND_KEYS = new Set(['dPlayer', 'hpFrac'])
const ALL_COLS = FACTORS.map((_, i) => i)
const BASE_COLS = FACTORS.map((f, i) => (CONFOUND_KEYS.has(f.key) ? -1 : i)).filter((i) => i >= 0)

/** 一条「威胁实例」样本：因子值 + 人类是否在看它 + 所属拍（排名分组）。 */
interface FitSample {
  x: number[]
  y: number
  g: number
  game: number
}

const SAMPLES: FitSample[] = []
let GROUP_ID = 0

/** 一拍里 ≥2 辆威胁车的因子快照（kill 标签在局末回填）。 */
interface TickSnap {
  t: number
  ids: number[]
  xs: number[][]
}

interface KillRec {
  t: number
  id: number
}

/** 局末回填："这一拍之后、窗口内的下一个玩家击杀"是威胁车 ⇒ 正样本。 */
function feedKillLabels(
  snaps: TickSnap[],
  kills: KillRec[],
  window: number,
  game: number,
  counts: Counts,
): void {
  let k = 0
  for (const s of snaps) {
    while (k < kills.length && kills[k]!.t <= s.t) k += 1
    counts.killSnaps += 1
    const next = k < kills.length ? kills[k]! : null
    if (!next || next.t > s.t + window) {
      counts.killNone += 1
      continue
    }
    const posIdx = s.ids.indexOf(next.id)
    if (posIdx < 0) {
      counts.killNonThreat += 1
      continue
    }
    counts.killLabeled += 1
    GROUP_ID += 1
    for (let j = 0; j < s.xs.length; j++) {
      const pos = j === posIdx
      const x = s.xs[j]!
      for (let f = 0; f < FACTORS.length; f++) AUC_HISTS.get(FACTORS[f]!.key)!.add(x[f]!, pos)
      SAMPLES.push({ x, y: pos ? 1 : 0, g: GROUP_ID, game })
    }
  }
}

// ------------------------------------------------------------------ 汇总结构

interface Counts {
  ticks: number
  ticksLive: number
  onNew: number
  /** 语料 v2 的 DEFEND 口径：直射位/旁一格（无半径门）+ not_aligned && 曼哈顿≤6。 */
  onCorpus: number
  bothCorpus: number
  onOld: number
  both: number
  onlyNew: number
  onlyOld: number
  threats: number
  aimThreat: number
  aimOther: number
  firing: number
  baseDamageTicks: number
  baseDamageOn: number
  baseDamageOld: number
  baseDamageNaked: number
  hist: number[]
  /** 半径 12 内的威胁拍（与旧标签同半径，用来分辨「远车算不算威胁」）。 */
  onNewBand: number
  /** 每辆威胁车的基地距离直方图（0..26）。 */
  dist: number[]
  /** 「炮口对着威胁车 + 这一拍开火」的拍数（比单看炮口强）。 */
  engage: number
  /** kill 标签：有选择的拍（≥2 辆威胁车）。 */
  killSnaps: number
  /** kill 标签：下一杀是威胁车（有标签）。 */
  killLabeled: number
  /** kill 标签：下一杀是威胁之外的敌车。 */
  killNonThreat: number
  /** kill 标签：窗口内没有玩家击杀。 */
  killNone: number
  cond: { c1: number; c2: number; c3a: number; c3m: number; c4: number }
  condOnly: { c1: number; c2: number; c3a: number; c4: number }
}

const emptyCounts = (): Counts => ({
  ticks: 0,
  ticksLive: 0,
  onNew: 0,
  onCorpus: 0,
  bothCorpus: 0,
  onOld: 0,
  both: 0,
  onlyNew: 0,
  onlyOld: 0,
  threats: 0,
  aimThreat: 0,
  aimOther: 0,
  firing: 0,
  baseDamageTicks: 0,
  baseDamageOn: 0,
  baseDamageOld: 0,
  baseDamageNaked: 0,
  hist: [0, 0, 0, 0, 0],
  onNewBand: 0,
  dist: Array.from({ length: 27 }, () => 0),
  engage: 0,
  killSnaps: 0,
  killLabeled: 0,
  killNonThreat: 0,
  killNone: 0,
  cond: { c1: 0, c2: 0, c3a: 0, c3m: 0, c4: 0 },
  condOnly: { c1: 0, c2: 0, c3a: 0, c4: 0 },
})

interface GameRow {
  game: number
  stage: number
  ticks: number
  ticksLive: number
  onNewPct: number
  onOldPct: number
  meanThreats: number
  aimOn: number
  aimOff: number
  baseDamageTicks: number
  baseDamageOn: number
  baseDown: boolean
}

interface Args {
  replays: string
  out: string
  limit: number
  only: number | null
  /** 行为标签：`kill` = 下一辆杀的是谁（缺省）；`aim` = 炮口对着谁（旧口径）。 */
  label: 'aim' | 'kill'
  /** kill 标签的前瞻窗口（拍）。 */
  killWindow: number
}

function parseArgs(argv: string[]): Args {
  const get = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1]! : null)
  const num = (k: string, d: number) => {
    const v = get(k)
    return v === null ? d : Number(v)
  }
  return {
    replays: get('--replays') ?? 'nn-demo/human-classic35-hard-x185.ndjson',
    out: get('--out') ?? 'tmp/defend-rule-probe',
    limit: num('--limit', 0),
    only: get('--only') === null ? null : num('--only', 0),
    label: get('--label') === 'aim' ? 'aim' : 'kill',
    killWindow: Math.max(30, num('--kill-window', 300)),
  }
}

// ------------------------------------------------------------------ 单局

interface GameOut {
  row: GameRow
  counts: Counts
}

function runGame(game: number, replay: Replay, label: 'aim' | 'kill', killWindow: number): GameOut {
  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null

  const counts = emptyCounts()
  let firingMap = computeFiringPositions(world.tileMap)
  let pathField = buildPathField(world)
  let dirty = false

  const enemies: Tank[] = []
  const snaps: TickSnap[] = []
  const kills: KillRec[] = []
  const ctx: ThreatCtx[] = []
  const isThreat: boolean[] = []
  const flagC1: boolean[] = []
  const flagC2: boolean[] = []
  const flagC3a: boolean[] = []
  const flagC4: boolean[] = []

  let baseDown = false
  let t = 0
  const limitTicks = replay.totalTicks + 10

  while (t < limitTicks) {
    const firing = input.isFiring()
    const hpBefore = world.baseHp
    sim.tick()
    input.advance()
    t += 1

    const events = world.consumeEvents()
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!
      if (e.type === 'terrain_destroyed') dirty = true
      else if (e.type === 'base_destroyed') baseDown = true
      else if (e.type === 'tank_destroyed') {
        const tk = e.tank as { id?: number }
        const by = (e as { by?: string }).by
        if (by === 'player' && tk.id !== undefined) kills.push({ t, id: tk.id })
      }
    }
    if (dirty) {
      firingMap = computeFiringPositions(world.tileMap)
      pathField = buildPathField(world)
      dirty = false
    }

    const player = world.player && world.player.alive ? world.player : null
    const tanks = world.allTanks
    enemies.length = 0
    ctx.length = 0
    isThreat.length = 0
    flagC1.length = 0
    flagC2.length = 0
    flagC3a.length = 0
    flagC4.length = 0

    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
      const cell = centerOf(e)
      const idx = cell.row * GRID + cell.col
      const dBaseM = manhattan(cell, BASE_POS)
      const dBasePath = pathField[idx] === undefined ? -1 : pathField[idx]!
      const lane = laneAhead(world, e)
      const bricks = bricksAhead(world, e)
      const shots = Math.max(1, Math.ceil(world.baseHp / Math.max(1, e.damage)))
      const next = { col: cell.col + DIR_VECTORS[e.dir].dx, row: cell.row + DIR_VECTORS[e.dir].dy }
      const nd =
        next.col < 0 || next.col >= GRID || next.row < 0 || next.row >= GRID
          ? -1
          : pathField[next.row * GRID + next.col]!
      const approach = dBasePath >= 0 && nd >= 0 && nd < dBasePath ? 1 : 0

      const onPos = firingMap.has(idx)
      let adjacent = false
      if (!onPos) {
        for (let d = 0; d < DIRS.length; d++) {
          const c = cell.col + DIRS[d]!.dc
          const r = cell.row + DIRS[d]!.dr
          if (c < 0 || c >= GRID || r < 0 || r >= GRID) continue
          if (firingMap.has(r * GRID + c)) {
            adjacent = true
            break
          }
        }
      }
      const c1 = onPos
      const c2 = adjacent
      const c3a = dBasePath >= 0 && dBasePath <= 6
      const c4 = bricks === 2

      const threat = c1 || c2 || c3a || c4
      enemies.push(e)
      ctx.push({
        enemy: e,
        cell,
        dBaseM,
        dBasePath: dBasePath < 0 ? 20 : dBasePath,
        dPlayer: player ? manhattan(cell, centerOf(player)) : 26,
        firePos: onPos ? 2 : adjacent ? 1 : 0,
        bricks,
        lane,
        shots,
        hpFrac: e.maxHp > 0 ? 1 - e.hp / e.maxHp : 0,
        approach,
      })
      isThreat.push(threat)
      flagC1.push(c1)
      flagC2.push(c2)
      flagC3a.push(c3a)
      flagC4.push(c4)
    }

    counts.ticks += 1
    if (enemies.length === 0) {
      if (world.state !== 'playing') break
      continue
    }
    counts.ticksLive += 1

    let anyNew = false
    let anyCorpus = false
    let anyOld = false
    let nThreat = 0
    let naked = false
    let bandThreat = false
    let onlyC1 = 0
    let onlyC2 = 0
    let onlyC3 = 0
    let onlyC4 = 0
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      if (isDefendThreat(world, e, firingMap)) anyOld = true
      if (
        flagC1[i] ||
        flagC2[i] ||
        (ctx[i]!.dBaseM <= 6 && threatCase(centerOf(e), world.tileMap) === 'not_aligned')
      ) {
        anyCorpus = true
      }
      if (flagC1[i]) counts.cond.c1 += 1
      if (flagC2[i]) counts.cond.c2 += 1
      if (flagC3a[i]) counts.cond.c3a += 1
      if (flagC4[i]) counts.cond.c4 += 1
      const m = manhattan(centerOf(e), BASE_POS)
      if (m <= 6) counts.cond.c3m += 1
      if (!isThreat[i]) continue
      nThreat += 1
      anyNew = true
      const dm = ctx[i]!.dBaseM
      counts.dist[Math.min(26, dm)]! += 1
      if (dm <= 12) bandThreat = true
      if (laneAhead(world, e) === 'base') naked = true
      const others =
        (flagC1[i] ? 1 : 0) + (flagC2[i] ? 1 : 0) + (flagC3a[i] ? 1 : 0) + (flagC4[i] ? 1 : 0)
      if (others === 1) {
        if (flagC1[i]) onlyC1 += 1
        else if (flagC2[i]) onlyC2 += 1
        else if (flagC3a[i]) onlyC3 += 1
        else onlyC4 += 1
      }
    }
    counts.condOnly.c1 += onlyC1
    counts.condOnly.c2 += onlyC2
    counts.condOnly.c3a += onlyC3
    counts.condOnly.c4 += onlyC4

    if (anyNew) counts.onNew += 1
    if (bandThreat) counts.onNewBand += 1
    if (anyCorpus) counts.onCorpus += 1
    if (anyNew && anyCorpus) counts.bothCorpus += 1
    if (anyOld) counts.onOld += 1
    if (anyNew && anyOld) counts.both += 1
    else if (anyNew) counts.onlyNew += 1
    else if (anyOld) counts.onlyOld += 1
    if (nThreat > 0) counts.hist[Math.min(4, nThreat)]! += 1
    counts.threats += nThreat

    // 人类行为：炮口对着谁（按 id 映射回本拍威胁表）
    const aimId = player ? aimedEnemyId(world, player) : -1
    let aimThreatIdx = -1
    for (let i = 0; i < enemies.length; i++) {
      if (enemies[i]!.id !== aimId) continue
      if (isThreat[i]) aimThreatIdx = i
      break
    }
    if (aimThreatIdx >= 0) counts.aimThreat += 1
    else if (aimId >= 0) counts.aimOther += 1
    if (firing) counts.firing += 1
    if (firing && aimThreatIdx >= 0) counts.engage += 1

    // 排名因子的单变量 AUC：只在「炮口真的对着某辆威胁车」的拍上算
    // 排名只在「这一拍真有得选」时才有意义：≥2 辆威胁车。
    //   · aim 模式：当场用「炮口对着谁」当标签；
    //   · kill 模式：先把因子快照存下，局末用「之后窗口内第一个玩家击杀」回填。
    if (nThreat >= 2) {
      if (label === 'aim') {
        counts.killSnaps += 1
        if (aimThreatIdx >= 0) counts.killLabeled += 1
      }
      if (label === 'aim' && aimThreatIdx >= 0) {
        GROUP_ID += 1
        for (let i = 0; i < enemies.length; i++) {
          if (!isThreat[i]) continue
          const c = ctx[i]!
          const pos = i === aimThreatIdx
          const x: number[] = []
          for (let f = 0; f < FACTORS.length; f++) {
            const factor = FACTORS[f]!
            const v = factor.value(c)
            AUC_HISTS.get(factor.key)!.add(v, pos)
            x.push(v)
          }
          SAMPLES.push({ x, y: pos ? 1 : 0, g: GROUP_ID, game })
        }
      } else if (label === 'kill') {
        const ids: number[] = []
        const xs: number[][] = []
        for (let i = 0; i < enemies.length; i++) {
          if (!isThreat[i]) continue
          const c = ctx[i]!
          const x: number[] = []
          for (let f = 0; f < FACTORS.length; f++) x.push(FACTORS[f]!.value(c))
          ids.push(enemies[i]!.id)
          xs.push(x)
        }
        snaps.push({ t, ids, xs })
      }
    }

    // 基地掉血拍：规则有没有认出来
    if (world.baseHp < hpBefore) {
      counts.baseDamageTicks += 1
      if (anyNew) counts.baseDamageOn += 1
      if (anyOld) counts.baseDamageOld += 1
      if (naked) counts.baseDamageNaked += 1
    }

    if (world.state !== 'playing' || input.isFinished) break
  }

  const row: GameRow = {
    game,
    stage: replay.initialSnapshot.stageIndex ?? replay.metadata?.stage ?? 0,
    ticks: counts.ticks,
    ticksLive: counts.ticksLive,
    onNewPct: pct(counts.onNew, counts.ticksLive),
    onOldPct: pct(counts.onOld, counts.ticksLive),
    meanThreats: counts.ticksLive > 0 ? counts.threats / counts.ticksLive : 0,
    aimOn: pct(counts.aimThreat, counts.onNew),
    aimOff: pct(counts.aimThreat, counts.ticksLive - counts.onNew),
    baseDamageTicks: counts.baseDamageTicks,
    baseDamageOn: counts.baseDamageOn,
    baseDown,
  }
  if (label === 'kill') feedKillLabels(snaps, kills, killWindow, game, counts)
  return { row, counts }
}

/** 全部局的合并直方图（按样本池化，不按局等权）。 */
const AUC_HISTS = new Map<string, HistAuc>()
for (const f of FACTORS) AUC_HISTS.set(f.key, new HistAuc(f.lo, f.hi))

// ------------------------------------------------------------------ 多因子模型（logistic + top-1）

const zeros = (n: number): number[] => Array.from({ length: n }, () => 0)

function meanStd(rows: FitSample[], cols: readonly number[]): { mean: number[]; std: number[] } {
  const k = cols.length
  const mean = zeros(k)
  for (const r of rows) for (let j = 0; j < k; j++) mean[j]! += r.x[cols[j]!]!
  for (let j = 0; j < k; j++) mean[j]! /= Math.max(1, rows.length)
  const std = zeros(k)
  for (const r of rows) {
    for (let j = 0; j < k; j++) {
      const d = r.x[cols[j]!]! - mean[j]!
      std[j]! += d * d
    }
  }
  for (let j = 0; j < k; j++) std[j] = Math.sqrt(std[j]! / Math.max(1, rows.length)) || 1
  return { mean, std }
}

/** 高斯消元（带部分主元），原地破坏 A/b。 */
function solveLinear(a: number[][], b: number[]): number[] {
  const n = b.length
  for (let i = 0; i < n; i++) {
    let piv = i
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(a[r]![i]!) > Math.abs(a[piv]![i]!)) piv = r
    }
    if (piv !== i) {
      const t = a[i]!
      a[i] = a[piv]!
      a[piv] = t
      const tb = b[i]!
      b[i] = b[piv]!
      b[piv] = tb
    }
    const d = a[i]![i]!
    if (Math.abs(d) < 1e-12) continue
    for (let r = i + 1; r < n; r++) {
      const f = a[r]![i]! / d
      if (f === 0) continue
      for (let c = i; c < n; c++) a[r]![c]! -= f * a[i]![c]!
      b[r]! -= f * b[i]!
    }
  }
  const x = zeros(n)
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i]!
    for (let c = i + 1; c < n; c++) s -= a[i]![c]! * x[c]!
    x[i] = Math.abs(a[i]![i]!) < 1e-12 ? 0 : s / a[i]![i]!
  }
  return x
}

/** IRLS（Newton）拟合 1-vs-rest logistic；返回 [截距, 标准化系数...]。 */
function fitLogistic(
  rows: FitSample[],
  cols: readonly number[],
  mean: number[],
  std: number[],
  iters = 8,
): number[] {
  const k = cols.length + 1
  let w = zeros(k)
  for (let it = 0; it < iters; it++) {
    const A = Array.from({ length: k }, () => zeros(k))
    const b = zeros(k)
    for (const r of rows) {
      const x = zeros(k)
      x[0] = 1
      for (let j = 0; j < cols.length; j++) x[j + 1] = (r.x[cols[j]!]! - mean[j]!) / std[j]!
      let eta = 0
      for (let j = 0; j < k; j++) eta += w[j]! * x[j]!
      const p = 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, eta))))
      const wt = Math.max(1e-6, p * (1 - p))
      const z = eta + (r.y - p) / wt
      for (let i = 0; i < k; i++) {
        b[i]! += wt * x[i]! * z
        for (let j = 0; j <= i; j++) A[i]![j]! += wt * x[i]! * x[j]!
      }
    }
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < i; j++) A[j]![i] = A[i]![j]!
      A[i]![i]! += 1e-6
    }
    w = solveLinear(A, b)
  }
  return w
}

function scoreOf(
  w: number[],
  mean: number[],
  std: number[],
  cols: readonly number[],
  x: number[],
): number {
  let s = w[0]!
  for (let j = 0; j < cols.length; j++) s += w[j + 1]! * ((x[cols[j]!]! - mean[j]!) / std[j]!)
  return s
}

interface Scored {
  s: number
  y: number
  g: number
}

/** 精确 AUC（并列取平均名次）。 */
function aucExact(items: Scored[]): number {
  const sorted = [...items].sort((a, b) => a.s - b.s)
  let nPos = 0
  let nNeg = 0
  for (const it of sorted) {
    if (it.y) nPos += 1
    else nNeg += 1
  }
  if (nPos === 0 || nNeg === 0) return Number.NaN
  let sumPos = 0
  let i = 0
  while (i < sorted.length) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1]!.s === sorted[i]!.s) j += 1
    const avgRank = (i + 1 + (j + 1)) / 2
    for (let k = i; k <= j; k++) if (sorted[k]!.y) sumPos += avgRank
    i = j + 1
  }
  return (sumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg)
}

/** 按拍分组取最高分：命中 = 人类看的那辆就是最高分。随机基线 = 1/该拍威胁数。 */
function top1Accuracy(items: Scored[]): { acc: number; random: number; groups: number } {
  const byGroup = new Map<number, Scored[]>()
  for (const it of items) {
    const arr = byGroup.get(it.g)
    if (arr) arr.push(it)
    else byGroup.set(it.g, [it])
  }
  let correct = 0
  let rand = 0
  for (const arr of byGroup.values()) {
    let best = -Infinity
    for (const it of arr) if (it.s > best) best = it.s
    if (arr.some((it) => it.y === 1 && it.s >= best - 1e-9)) correct += 1
    rand += 1 / arr.length
  }
  const n = Math.max(1, byGroup.size)
  return { acc: correct / n, random: rand / n, groups: byGroup.size }
}

const pct = (a: number, b: number): number => (b > 0 ? (100 * a) / b : 0)

/** 直方图分位数（返回桶下标）。 */
function percentile(hist: number[], q: number): number {
  let n = 0
  for (const v of hist) n += v
  if (n === 0) return 0
  const target = (n * q) / 100
  let acc = 0
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i]!
    if (acc >= target) return i
  }
  return hist.length - 1
}

function maxIndex(hist: number[]): number {
  for (let i = hist.length - 1; i >= 0; i--) if (hist[i]! > 0) return i
  return 0
}

// ------------------------------------------------------------------ 主流程

const args = parseArgs(process.argv)
const text = readFileSync(args.replays, 'utf8')
const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
mkdirSync(args.out, { recursive: true })

const games: GameOut[] = []
const total = emptyCounts()
for (let g = 0; g < lines.length; g++) {
  if (args.limit > 0 && games.length >= args.limit) break
  if (args.only !== null && g !== args.only) continue
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
  const out = runGame(g, parsed.replay, args.label, args.killWindow)
  games.push(out)
  const c = out.counts
  total.ticks += c.ticks
  total.ticksLive += c.ticksLive
  total.onNew += c.onNew
  total.onNewBand += c.onNewBand
  total.onCorpus += c.onCorpus
  total.bothCorpus += c.bothCorpus
  total.onOld += c.onOld
  total.both += c.both
  total.onlyNew += c.onlyNew
  total.onlyOld += c.onlyOld
  total.threats += c.threats
  total.aimThreat += c.aimThreat
  total.aimOther += c.aimOther
  total.firing += c.firing
  total.engage += c.engage
  total.killSnaps += c.killSnaps
  total.killLabeled += c.killLabeled
  total.killNonThreat += c.killNonThreat
  total.killNone += c.killNone
  total.baseDamageTicks += c.baseDamageTicks
  total.baseDamageOn += c.baseDamageOn
  total.baseDamageOld += c.baseDamageOld
  total.baseDamageNaked += c.baseDamageNaked
  for (let i = 0; i < 5; i++) total.hist[i]! += c.hist[i]!
  for (let i = 0; i < 27; i++) total.dist[i]! += c.dist[i]!
  total.cond.c1 += c.cond.c1
  total.cond.c2 += c.cond.c2
  total.cond.c3a += c.cond.c3a
  total.cond.c3m += c.cond.c3m
  total.cond.c4 += c.cond.c4
  total.condOnly.c1 += c.condOnly.c1
  total.condOnly.c2 += c.condOnly.c2
  total.condOnly.c3a += c.condOnly.c3a
  total.condOnly.c4 += c.condOnly.c4
  process.stderr.write(`  game ${g + 1}/${lines.length}\n`)
}

const auc: Record<string, number> = {}
for (const [k, h] of AUC_HISTS) auc[k] = h.auc()

// ---- 多因子模型：偶数局训练、奇数局测试（按局切分，避免同局泄漏） ----
const trainRows = SAMPLES.filter((s) => s.game % 2 === 0)
const testRows = SAMPLES.filter((s) => s.game % 2 === 1)

interface ModelOut {
  auc: number
  acc: number
  random: number
  groups: number
  w: number[]
  mean: number[]
  std: number[]
}

function evalModel(cols: readonly number[]): ModelOut {
  const { mean, std } = meanStd(trainRows, cols)
  const w = fitLogistic(trainRows, cols, mean, std)
  const scored = testRows.map((r) => ({ s: scoreOf(w, mean, std, cols, r.x), y: r.y, g: r.g }))
  const top = top1Accuracy(scored)
  return {
    auc: aucExact(scored),
    acc: top.acc,
    random: top.random,
    groups: top.groups,
    w,
    mean,
    std,
  }
}

const modelFull = evalModel(ALL_COLS)
const modelBase = evalModel(BASE_COLS)
const baseCoef = BASE_COLS.map((ci, j) => ({
  key: FACTORS[ci]!.key,
  label: FACTORS[ci]!.label,
  stdCoef: modelBase.w[j + 1] ?? 0,
  rawCoef: (modelBase.w[j + 1] ?? 0) / (modelBase.std[j] ?? 1),
})).sort((a, b) => Math.abs(b.stdCoef) - Math.abs(a.stdCoef))
const summary = {
  replays: args.replays,
  games: games.length,
  rules: {
    c1: '直射位（能直射基地/环墙）',
    c2: '直射位周围一格',
    c3a: 'A* ≤6 格（不带 not_aligned 门）',
    c3m: '曼哈顿 ≤6 格（对照）',
    c4: '当前朝向到基地/环墙刚好隔 2 块砖',
    c4Note: 'c4 走格心射线；钢 ⇒ 永不成立',
  },
  coverage: {
    ticks: total.ticks,
    ticksLive: total.ticksLive,
    onNewPct: pct(total.onNew, total.ticksLive),
    onNewBandPct: pct(total.onNewBand, total.ticksLive),
    onCorpusPct: pct(total.onCorpus, total.ticksLive),
    onlyNewVsCorpusPct: pct(total.onNew - total.bothCorpus, total.ticksLive),
    onlyCorpusPct: pct(total.onCorpus - total.bothCorpus, total.ticksLive),
    onOldPct: pct(total.onOld, total.ticksLive),
    bothPct: pct(total.both, total.ticksLive),
    onlyNewPct: pct(total.onlyNew, total.ticksLive),
    onlyOldPct: pct(total.onlyOld, total.ticksLive),
    meanThreats: total.ticksLive > 0 ? total.threats / total.ticksLive : 0,
    threatsHist: total.hist.map((n) => pct(n, total.ticksLive)),
    distP50: percentile(total.dist, 50),
    distP90: percentile(total.dist, 90),
    distMax: maxIndex(total.dist),
    condPerTick: {
      c1: total.cond.c1 / Math.max(1, total.ticksLive),
      c2: total.cond.c2 / Math.max(1, total.ticksLive),
      c3a: total.cond.c3a / Math.max(1, total.ticksLive),
      c3m: total.cond.c3m / Math.max(1, total.ticksLive),
      c4: total.cond.c4 / Math.max(1, total.ticksLive),
    },
    condOnlyTicks: {
      c1: total.condOnly.c1,
      c2: total.condOnly.c2,
      c3a: total.condOnly.c3a,
      c4: total.condOnly.c4,
    },
  },
  label: args.label,
  labelStats: {
    snaps: total.killSnaps,
    labeled: total.killLabeled,
    labeledPct: pct(total.killLabeled, total.killSnaps),
    nonThreat: total.killNonThreat,
    nonThreatPct: pct(total.killNonThreat, total.killSnaps),
    noKillInWindow: total.killNone,
    killWindow: args.killWindow,
  },
  behaviour: {
    aimThreatPctOn: pct(total.aimThreat, total.onNew),
    aimThreatPctOff: pct(total.aimThreat, total.ticksLive - total.onNew),
    engagePctOn: pct(total.engage, total.onNew),
    engagePctOff: pct(total.engage, total.ticksLive - total.onNew),
    aimOtherPct: pct(total.aimOther, total.ticksLive),
    firePct: pct(total.firing, total.ticksLive),
    baseDamageTicks: total.baseDamageTicks,
    baseDamageOnPct: pct(total.baseDamageOn, total.baseDamageTicks),
    baseDamageOldPct: pct(total.baseDamageOld, total.baseDamageTicks),
    baseDamageNakedPct: pct(total.baseDamageNaked, total.baseDamageTicks),
  },
  factorAuc: auc,
  model: {
    samples: SAMPLES.length,
    train: trainRows.length,
    test: testRows.length,
    split: '偶数局训练 / 奇数局测试（按局切分）',
    full: { auc: modelFull.auc, top1: modelFull.acc, random: modelFull.random },
    baseOnly: { auc: modelBase.auc, top1: modelBase.acc, random: modelBase.random },
    baseCoef,
  },
  gamesDetail: games.map((g) => g.row),
}

writeFileSync(join(args.out, 'summary.json'), JSON.stringify(summary, null, 1))

const f = (n: number, d = 1): string => (Number.isFinite(n) ? n.toFixed(d) : 'n/a')
const c = summary.coverage
const b = summary.behaviour
const covs = summary.gamesDetail.map((g) => g.onNewPct).sort((x, y) => x - y)
const qv = (p: number): number => covs[Math.min(covs.length - 1, Math.floor(covs.length * p))] ?? 0
const baseDownGames = summary.gamesDetail.filter((g) => g.baseDown).length

const md: string[] = []
md.push(`# 新 DEFEND 四条规则 · 离线体检`)
md.push('')
md.push(`局数 **${summary.games}** · 有敌拍数 **${c.ticksLive}**`)
md.push('')
md.push('## ① 覆盖率')
md.push('')
md.push('| 口径 | 占「有敌拍」 |')
md.push('|---|---:|')
md.push(`| 新规则并集 | **${f(c.onNewPct)}%** |`)
md.push(`| 新规则，但只算基地 12 格内 | ${f(c.onNewBandPct)}% |`)
md.push(`| 语料 v2 的 DEFEND 口径（无半径门） | ${f(c.onCorpusPct)}% |`)
md.push(`| 旧 \`isDefendThreat\`（带 12 格半径门） | ${f(c.onOldPct)}% |`)
md.push(`| 只有新规则开（vs 语料口径） | ${f(c.onlyNewVsCorpusPct)}% |`)
md.push(`| 只有语料口径开 | ${f(c.onlyCorpusPct)}% |`)
md.push('')
md.push(
  `每拍威胁车均值 **${f(c.meanThreats, 2)}**；分布（0/1/2/3/4+）：` +
    c.threatsHist.map((x) => `${f(x)}%`).join(' / '),
)
md.push('')
md.push(`威胁车的基地距离：p50 **${c.distP50}** 格 · p90 ${c.distP90} · 最远 ${c.distMax}`)
md.push('')
md.push(
  `单局覆盖率：p10 **${f(qv(0.1))}%** · p50 ${f(qv(0.5))}% · p90 ${f(qv(0.9))}%` +
    ` · 基地被拆 ${baseDownGames}/${summary.games} 局`,
)
md.push('')
md.push('| 条件 | 每拍命中数 | 独占拍数 |')
md.push('|---|---:|---:|')
md.push(`| c1 直射位 | ${f(c.condPerTick.c1, 2)} | ${c.condOnlyTicks.c1} |`)
md.push(`| c2 旁一格 | ${f(c.condPerTick.c2, 2)} | ${c.condOnlyTicks.c2} |`)
md.push(`| c3 A*≤6 | ${f(c.condPerTick.c3a, 2)} | ${c.condOnlyTicks.c3a} |`)
md.push(`| c3m 曼哈顿≤6（对照） | ${f(c.condPerTick.c3m, 2)} | — |`)
md.push(`| c4 两块墙 | ${f(c.condPerTick.c4, 2)} | ${c.condOnlyTicks.c4} |`)
md.push('')
md.push('## ② 区分度')
md.push('')
md.push('| 指标 | on | off |')
md.push('|---|---:|---:|')
md.push(`| 炮口对着某辆威胁车 | **${f(b.aimThreatPctOn)}%** | ${f(b.aimThreatPctOff)}% |`)
md.push(`| 炮口对着 + 这一拍开火 | **${f(b.engagePctOn)}%** | ${f(b.engagePctOff)}% |`)
md.push('')
md.push(`炮口对着非威胁敌车：${f(b.aimOtherPct)}% · 开火拍：${f(b.firePct)}%`)
md.push('')
md.push(
  `基地掉血拍 **${b.baseDamageTicks}**：新规则 on **${f(b.baseDamageOnPct)}%** · ` +
    `旧标签 on ${f(b.baseDamageOldPct)}% · 有裸奔弹道威胁 ${f(b.baseDamageNakedPct)}%`,
)
md.push('')
const targetText = args.label === 'kill' ? '人类下一辆杀的那辆' : '人类炮口对着的那辆'
md.push(`## ③ 单变量 AUC（预测「${targetText}」）`)
md.push('')
const ls = summary.labelStats
md.push(
  args.label === 'kill'
    ? `有选择的拍 **${ls.snaps}** · 有标签 **${ls.labeled}**（${f(ls.labeledPct)}%）· ` +
        `下一杀是威胁外的车 ${ls.nonThreat}（${f(ls.nonThreatPct)}%）· ` +
        `窗口 ${ls.killWindow} 拍内没击杀 ${ls.noKillInWindow}`
    : `有选择的拍 **${ls.snaps}** · 炮口对着其中一辆 **${ls.labeled}**`,
)
md.push('')
md.push('| 因子 | AUC |')
md.push('|---|---:|')
for (const factor of [...FACTORS].sort((x, y) => (auc[y.key] ?? 0) - (auc[x.key] ?? 0))) {
  md.push(`| ${factor.label} | ${f(auc[factor.key] ?? Number.NaN, 3)} |`)
}
md.push('')
md.push('> AUC 0.5 = 没有信号。这里只做方向筛选，不是最终权重；全部局按样本池化。')
md.push('')
md.push('| 因子 | 正样本均值 | 负样本均值 | nPos | nNeg |')
md.push('|---|---:|---:|---:|---:|')
for (const factor of FACTORS) {
  const m = AUC_HISTS.get(factor.key)!
  md.push(
    `| ${factor.label} | ${f(m.nPos > 0 ? m.sumPos / m.nPos : Number.NaN, 2)} | ` +
      `${f(m.nNeg > 0 ? m.sumNeg / m.nNeg : Number.NaN, 2)} | ${m.nPos} | ${m.nNeg} |`,
  )
}
md.push('')

md.push('## ④ 多因子模型（偶数局训练 / 奇数局测试）')
md.push('')
md.push(
  `样本 **${summary.model.samples}** 条威胁实例（train ${summary.model.train} / test ${summary.model.test}）`,
)
md.push('')
md.push('| 模型 | 特征 | 测试 AUC | top-1 命中 | 随机基线 |')
md.push('|---|---:|---:|---:|---:|')
md.push(
  `| 全部 10 因子 | 10 | ${f(summary.model.full.auc, 3)} | **${f(100 * summary.model.full.top1)}%** | ${f(100 * summary.model.full.random)}% |`,
)
md.push(
  `| 只留基地因子（去掉离玩家近 / 掉血） | 8 | ${f(summary.model.baseOnly.auc, 3)} | **${f(100 * summary.model.baseOnly.top1)}%** | ${f(100 * summary.model.baseOnly.random)}% |`,
)
md.push('')
md.push(`top-1 = 同一拍里模型把「${targetText}」排到第一的比例；随机基线 = 1/该拍威胁数。`)
md.push('')
md.push('| 基地因子 | 标准化系数 | 原尺度系数 |')
md.push('|---|---:|---:|')
for (const c of summary.model.baseCoef) {
  md.push(`| ${c.label} | ${f(c.stdCoef, 3)} | ${f(c.rawCoef, 3)} |`)
}
md.push('')
md.push('> 系数为正 = 人类更常看这辆。系数很小不代表无效，但 top-1 接近随机基线就是无效。')
md.push('')

writeFileSync(join(args.out, 'report.md'), md.join('\n'))
console.log(`\n${md.join('\n')}\n`)
console.log(`写出 ${join(args.out, 'summary.json')} / report.md`)

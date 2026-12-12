/**
 * defend-gap.ts — `defend1` 族（敌人正在直击基地/环墙）的配对臂跑台（Stage 1.1，2026-12-11）。
 *
 * 口径（用户 2026-12-11 拍板，`DECISIONS §2026-12-11-defend-hunt-family`）：
 *   · 锚点 C：`dist(敌车, 基地) ≤ --radius 格` 且 **朝向射线先撞到环墙或基地**，且上一拍不成立（onset）；
 *   · 目标集 = 锚点那一拍的全部「打基地者」，**冻结**；窗口内全死才算完成；
 *   · 窗口 `--window` 拍（缺省 900），目标全灭 / 基地被拆 / 玩家死亡即止；
 *   · 四臂：`human`（续播人类）· `single`（目标集一次注入、不重选）· `dispatch`（重选当前最危险威胁）
 *     · `idle`（原地不动，反事实）。
 *
 * 为什么单目标臂不够（体检结论，`reports/base-defense-20261211.md`）：基线执行器锁住起手那辆时
 * 与人类打平，但窗口内基地被拆的 12 次里 **0 次**凶手是目标车 —— 全是后到的别的车。
 *
 * 用法：
 *   bun tools/sim/human-replay/defend-gap.ts --out tmp/defend-gap
 *   bun tools/sim/human-replay/defend-gap.ts --refresh 12 --arms human,single,dispatch,idle --only g12
 *   bun tools/sim/human-replay/defend-gap.ts --trace --only g12-...        # 逐 8 拍打一行
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS, CELL, GRID } from '../../../src/constants'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { GOAL_HUNT, GoalController } from '../../../src/nn/goal-controller'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { Replay } from '../../../src/replay/types'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import type { Tank } from '../../../src/types'
import { setupWorld } from './goal-human-floor'
import { entityGoal } from './goal-human-map'

const BASE_CELL = BASE_POS.row * GRID + BASE_POS.col

/** `--trace` 时每个臂都记逐拍轨迹（只用于 `--only` 的单段诊断）。 */
let TRACE_ON = false

function ringCells(): number[] {
  const out: number[] = []
  const bc = BASE_POS.col
  const br = BASE_POS.row
  const add = (c: number, r: number) => {
    if (c >= 0 && c < GRID && r >= 0 && r < GRID) out.push(r * GRID + c)
  }
  for (let c = bc - 1; c <= bc + 2; c++) add(c, br - 1)
  add(bc - 1, br)
  add(bc - 1, br + 1)
  add(bc + 2, br)
  add(bc + 2, br + 1)
  return out
}
const RING = new Set(ringCells())

export const cellOf = (x: number, y: number): number => ((y / CELL) | 0) * GRID + ((x / CELL) | 0)
export const distC = (a: number, b: number): number =>
  Math.abs((a % GRID) - (b % GRID)) + Math.abs(((a / GRID) | 0) - ((b / GRID) | 0))

/**
 * 炮口是否对着基地：从中心格沿 dir 走，先撞到 'base' 或**环墙砖**就算。
 * 撞到非环墙的砖/钢 ⇒ 它在拆别的墙（不算打基地，但也不排除下一秒转身）。
 */
export function aimedAtBase(grid: readonly (readonly string[])[], t: Tank): boolean {
  const dx = t.dir === 'left' ? -1 : t.dir === 'right' ? 1 : 0
  const dy = t.dir === 'up' ? -1 : t.dir === 'down' ? 1 : 0
  if (dx === 0 && dy === 0) return false
  let col = Math.floor((t.x + t.w / 2) / CELL)
  let row = Math.floor((t.y + t.h / 2) / CELL)
  for (let k = 0; k < 40; k++) {
    col += dx
    row += dy
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return false
    const cell = row * GRID + col
    const tt = grid[row]![col]!
    if (tt === 'base') return true
    if (tt === 'brick' || tt === 'steel') return RING.has(cell)
  }
  return false
}

/** 锚点条件：在 12 格圈内 + 炮口对着基地/环墙。 */
export function isBaseThreat(
  grid: readonly (readonly string[])[],
  t: Tank,
  radius: number,
): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  if (distC(cellOf(t.x, t.y), BASE_CELL) > radius) return false
  return aimedAtBase(grid, t)
}

// ------------------------------------------------------------------ 世界克隆

function worldFromSnap(snap: WorldSnapshot, stageIndex: number): World {
  const world = new World()
  const dkey = snap.difficultyKey || 'classic'
  world.difficultyKey = dkey
  world.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']!
  world.rules = RULES[dkey] ?? DEFAULT_RULES
  world.loadStageData(STAGES[stageIndex] ?? STAGES[0]!, stageIndex)
  restoreWorld(world, snap)
  world.state = 'playing'
  return world
}

class IdleInput {
  getMoveDirection(): null {
    return null
  }
  isFiring(): boolean {
    return false
  }
  wasItemPressed(): boolean {
    return false
  }
  endFrame(): void {}
  reset(): void {}
}

// ------------------------------------------------------------------ 指标

export interface ArmResult {
  arm: string
  allKilled: boolean
  killed: number
  killTick: number
  ticks: number
  /** 目标车自己拆掉的环墙格数（本项目里最直接的「防守失败」证据）。 */
  targetWallLoss: number
  /** 窗口内所有敌车拆掉的环墙格数。 */
  allWallLoss: number
  /** 窗口内**玩家自己**拆掉的环墙格数（自伤：把自家墙打穿）。 */
  playerWallLoss: number
  /** 玩家 2×2 车身压在「敌车→基地」轴线上的拍数（= 肉盾封路）。 */
  sealTicks: number
  /** 被玩家身体吃掉的「本来会打进基地」的敌弹数。 */
  absorbed: number
  /** 窗口内「敌车射线直通基地（中间没有环墙砖）」的拍数（= 基地裸奔拍）。 */
  exposedTicks: number
  /** 窗口内「本来在打基地的敌车把目标切到玩家」的拍数（= 拉仇恨）。 */
  aggroTicks: number
  /** 窗口内「任何敌车在打玩家」的拍数。 */
  chaseTicks: number
  baseDown: boolean
  baseDownTick: number
  baseKillerIsTarget: number
  baseKillerKind: string
  playerDistBaseAtEnd: number
  damage: number
  hitsTaken: number
  fired: number
  hitsOnTarget: number
  /** 窗口内新出现的打基地者（不在冻结目标集里的）。 */
  newThreats: number
  minDist: number
  playerDead: boolean
  endState: string
  /** dispatch 专用：按「换目标」计数的注入次数。 */
  goalInjects: number
  /** 控制器里的封路站位命中次数（`stats.seals`）。 */
  sealCount: number
  trace?: TraceRow[]
}

export interface TraceRow {
  t: number
  pc: number
  tgt: number
  tgtDist: number
  tracked: number
  aliveTargets: number
  wall: number
  dmg: number
}

function emptyArm(arm: string): ArmResult {
  return {
    arm,
    allKilled: false,
    killed: 0,
    killTick: -1,
    ticks: 0,
    targetWallLoss: 0,
    allWallLoss: 0,
    playerWallLoss: 0,
    sealTicks: 0,
    absorbed: 0,
    exposedTicks: 0,
    aggroTicks: 0,
    chaseTicks: 0,
    baseDown: false,
    baseDownTick: -1,
    baseKillerIsTarget: -1,
    baseKillerKind: '',
    playerDistBaseAtEnd: -1,
    damage: 0,
    hitsTaken: 0,
    fired: 0,
    hitsOnTarget: 0,
    newThreats: 0,
    minDist: 99,
    playerDead: false,
    endState: '',
    goalInjects: 0,
    sealCount: 0,
  }
}

function bulletHeadsAtBase(
  grid: readonly (readonly string[])[],
  b: { dir: string; x: number; y: number },
): boolean {
  const dx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
  const dy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
  if (dx === 0 && dy === 0) return false
  let col = Math.floor((b.x + 1) / CELL)
  let row = Math.floor((b.y + 1) / CELL)
  for (let k = 0; k < 40; k++) {
    col += dx
    row += dy
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return false
    const tt = grid[row]![col]!
    if (tt === 'base') return true
    if (tt === 'brick' || tt === 'steel') return false
  }
  return false
}

export interface Window {
  targets: number[]
  /** 冻结目标集的初始 HP（判「还差几发」）。 */
  targetHp: number[]
  budget: number
  radius: number
}

interface ArmHooks {
  /** 注入后不需要重选（human / idle 传空）。 */
  onTick?: (k: number, world: World, targets: number[]) => void
}

/**
 * 跑一个臂到窗口结束。`goalsFor` 为 null 时该臂不注入目标（human/idle）。
 */
function runWindow(
  world: World,
  sim: Simulation,
  win: Window,
  arm: string,
  drive: {
    pre?: (k: number) => void
    post?: (k: number) => void
    goalsFor?: ((world: World) => number[]) | null
  },
  hooks: ArmHooks = {},
): ArmResult {
  const m = emptyArm(arm)
  if (TRACE_ON) m.trace = []
  const grid = world.tileMap.grid
  const q = world.player
  const tgt0 =
    win.targets[0] !== undefined ? world.allTanks.find((x) => x.id === win.targets[0]) : undefined
  if (q && tgt0) m.minDist = distC(cellOf(q.x, q.y), cellOf(tgt0.x, tgt0.y))
  const seen = new Set<number>()
  const newSeen = new Set<number>()
  const bullets = new Map<
    number,
    { id: number; alleg: string; dir: string; x: number; y: number }
  >()
  const hp0 = new Map<number, number>()
  for (const id of win.targets) {
    const t = world.allTanks.find((x) => x.id === id)
    if (t) hp0.set(id, t.hp)
  }

  for (let k = 1; k <= win.budget; k++) {
    if (drive.goalsFor) {
      const ids = drive.goalsFor(world)
      if (ids.length) {
        const goals = ids
          .map((id) => world.allTanks.find((x) => x.id === id))
          .filter((t): t is Tank => !!t && t.alive)
          .map((t) => entityGoal(world, t, GOAL_HUNT))
        if (goals.length) {
          ;(sim.input as unknown as GoalController).setGoals(goals)
          m.goalInjects += 1
        }
      }
    }
    if (drive.pre) drive.pre(k)
    sim.tick()
    if (drive.post) drive.post(k)
    const ev = world.consumeEvents()
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i]!
      if (e.type === 'bullet_fired') {
        bullets.set(e.bullet.id, {
          id: e.bullet.ownerId,
          alleg: e.bullet.allegiance,
          dir: String(e.bullet.dir ?? ''),
          x: e.bullet.x,
          y: e.bullet.y,
        })
        if (e.bullet.isPlayer) m.fired += 1
      } else if (e.type === 'terrain_destroyed') {
        const cell = e.row * GRID + e.col
        if (!RING.has(cell)) continue
        const rec = e.bulletId === undefined ? undefined : bullets.get(e.bulletId)
        if (!rec) continue
        if (rec.alleg === 'player' || rec.alleg === 'ally') m.playerWallLoss += 1
        if (rec.alleg !== 'enemy') continue
        m.allWallLoss += 1
        if (win.targets.includes(rec.id)) m.targetWallLoss += 1
      } else if (e.type === 'base_destroyed') {
        m.baseDown = true
        m.baseDownTick = k
        const rec = bullets.get((e as { bulletId?: number }).bulletId ?? -1)
        m.baseKillerIsTarget = rec ? (win.targets.includes(rec.id) ? 1 : 0) : -1
        m.baseKillerKind = String((e as { by?: string }).by ?? '')
      } else if (e.type === 'player_damage') {
        m.damage += e.damage
        if (e.bulletId !== undefined) {
          const rec = bullets.get(e.bulletId)
          if (rec && rec.alleg === 'enemy' && bulletHeadsAtBase(grid, rec)) m.absorbed += 1
        }
      } else if (e.type === 'player_hit') {
        m.hitsTaken += 1
        if (e.bulletId !== undefined) {
          const rec = bullets.get(e.bulletId)
          if (rec && rec.alleg === 'enemy' && bulletHeadsAtBase(grid, rec)) m.absorbed += 1
        }
      } else if (e.type === 'enemy_hit' && e.bulletId !== undefined) {
        const rec = bullets.get(e.bulletId)
        const tid = (e as { targetId?: number }).targetId
        if (rec && rec.alleg === 'player' && tid !== undefined && win.targets.includes(tid))
          m.hitsOnTarget += 1
      } else if (e.type === 'tank_destroyed') {
        const tk = e.tank as { id?: number; allegiance?: string }
        if (tk && tk.id !== undefined && win.targets.includes(tk.id) && !seen.has(tk.id)) {
          seen.add(tk.id)
          m.killed += 1
          m.killTick = k
        }
        if (tk && tk.allegiance === 'player') m.playerDead = true
      }
    }
    // 裸奔拍 + 封路拍
    {
      const p = world.player
      let exposed = false
      let seal = false
      for (let i = 0; i < world.allTanks.length; i++) {
        const t = world.allTanks[i]!
        if (!t.alive || t.allegiance !== 'enemy') continue
        const dx = t.dir === 'left' ? -1 : t.dir === 'right' ? 1 : 0
        const dy = t.dir === 'up' ? -1 : t.dir === 'down' ? 1 : 0
        if (dx === 0 && dy === 0) continue
        let col = Math.floor((t.x + t.w / 2) / CELL)
        let row = Math.floor((t.y + t.h / 2) / CELL)
        let reachBase = false
        for (let k2 = 0; k2 < 40; k2++) {
          col += dx
          row += dy
          if (col < 0 || col >= GRID || row < 0 || row >= GRID) break
          const tt = grid[row]![col]!
          if (tt === 'base') {
            reachBase = true
            break
          }
          if (tt === 'brick' || tt === 'steel') break
        }
        if (!reachBase) continue
        exposed = true
        if (p && p.alive) {
          // 车身是否压在枪口轴线上（垂直方向偏移 < 半车身 + 半弹）
          const ex = t.x + t.w / 2
          const ey = t.y + t.h / 2
          const off = dx !== 0 ? Math.abs(p.y + p.h / 2 - ey) : Math.abs(p.x + p.w / 2 - ex)
          const along =
            dx !== 0 ? (dx > 0 ? p.x >= ex : p.x + p.w <= ex) : dy > 0 ? p.y >= ey : p.y + p.h <= ey
          if (off < p.h / 2 + 3 && along) seal = true
        }
      }
      if (exposed) m.exposedTicks += 1
      if (seal) m.sealTicks += 1
      // 拉仇恨：有敌车把战术目标切到玩家
      let anyChase = false
      let anyAggro = false
      for (let i = 0; i < world.allTanks.length; i++) {
        const t = world.allTanks[i]!
        if (!t.alive || t.allegiance !== 'enemy') continue
        if (t.aiState?.tacticalGoal === 'attackPlayer') {
          anyChase = true
          const dx2 = t.dir === 'left' ? -1 : t.dir === 'right' ? 1 : 0
          const dy2 = t.dir === 'up' ? -1 : t.dir === 'down' ? 1 : 0
          if (dx2 !== 0 || dy2 !== 0) anyAggro = true
        }
      }
      if (anyChase) m.chaseTicks += 1
      if (anyAggro) m.aggroTicks += 1
    }
    // 窗口内新威胁（不含冻结目标集）
    for (let i = 0; i < world.allTanks.length; i++) {
      const t = world.allTanks[i]!
      if (!isBaseThreat(grid, t, win.radius)) continue
      if (win.targets.includes(t.id)) continue
      newSeen.add(t.id)
    }
    m.newThreats = newSeen.size
    // 最近目标距离
    const p = world.player
    if (p && p.alive) {
      for (const id of win.targets) {
        if (seen.has(id)) continue
        const t = world.allTanks.find((x) => x.id === id)
        if (!t || !t.alive) continue
        const d = distC(cellOf(p.x, p.y), cellOf(t.x, t.y))
        if (d < m.minDist) m.minDist = d
      }
    }
    if (m.trace && (k % 4 === 0 || k === win.budget)) {
      const alive = win.targets.filter((id) => {
        const t = world.allTanks.find((x) => x.id === id)
        return !!t && t.alive
      })
      const first =
        alive[0] !== undefined ? world.allTanks.find((x) => x.id === alive[0]) : undefined
      m.trace.push({
        t: k,
        pc: p && p.alive ? cellOf(p.x, p.y) : -1,
        tgt: first ? cellOf(first.x, first.y) : -1,
        tgtDist: first && p && p.alive ? distC(cellOf(p.x, p.y), cellOf(first.x, first.y)) : -1,
        tracked: (sim.input as unknown as GoalController).trackedEnemyId ?? -1,
        aliveTargets: alive.length,
        wall: m.allWallLoss,
        dmg: m.damage,
      })
    }
    m.ticks = k
    if (m.killed >= win.targets.length) {
      m.allKilled = true
      break
    }
    // 玩家死亡**不停臂**：引擎自己走重生（真机也是这样），否则「谁先死谁少算基地被拆」。
    if (world.state !== 'playing') break
    hooks.onTick?.(k, world, win.targets)
  }
  m.endState = world.state
  const pe = world.player
  if (pe && pe.alive) m.playerDistBaseAtEnd = distC(cellOf(pe.x, pe.y), BASE_CELL)
  return m
}

// ------------------------------------------------------------------ 场景

interface Scene {
  id: string
  game: number
  stage: number
  startTick: number
  targets: number[]
  targetHp: number[]
  targetKind: string[]
  targetCells: number[]
  ringAtStart: number
  humanWallLoss: number
  humanBaseDown: boolean
  humanKilled: number
}

interface Args {
  replays: string
  out: string
  window: number
  radius: number
  refresh: number
  arms: Set<string>
  only: string | null
  trace: boolean
  ticks: number
  limit: number
  /** dispatch 策略：`all` 每次注入全部威胁（就近排序）/ `head` 只注入最危险一辆。 */
  dispatchMode: string
  /** 单目标臂是否开「基地裸奔封路」（`baseSeal`）。 */
  baseSeal: boolean
  baseSealStance: boolean
  baseSealCells: number
  baseSealRing: number
  baseFlatFace: number
  stanceHold: number
  entryGate: boolean
  gateWindow: number
  muzzleGate: boolean
  muzzleTicks: number
  muzzleMinRing: number
  muzzleLaneAware: boolean
  noMultiCover: boolean
  noEvadeMuzzle: boolean
  muzzleAim: boolean
  stanceHoldRange: number
  baseSealNear: number
  baseSealMaxRun: number
}

function parseArgs(argv: string[]): Args {
  const get = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1]! : null)
  const num = (k: string, d: number) => {
    const v = get(k)
    return v === null ? d : Number(v)
  }
  return {
    replays: get('--replays') ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    out: get('--out') ?? 'tmp/defend-gap',
    window: num('--window', 900),
    radius: num('--radius', 12),
    refresh: num('--refresh', 12),
    arms: new Set((get('--arms') ?? 'human,single,dispatch,idle').split(',')),
    only: get('--only'),
    trace: argv.includes('--trace'),
    ticks: num('--ticks', 12000),
    limit: num('--limit', 0),
    dispatchMode: get('--dispatch-mode') ?? 'all',
    baseSeal: argv.includes('--base-seal'),
    baseSealStance: argv.includes('--seal-stance'),
    baseSealCells: num('--seal-cells', 6),
    baseSealRing: num('--seal-ring', 0),
    baseFlatFace: num('--flat-face', 0),
    stanceHoldRange: argv.includes('--no-stance-hold') ? 0 : num('--stance-range', 8),
    stanceHold: argv.includes('--no-stance-hold') ? 0 : num('--stance-hold', 2),
    entryGate: argv.includes('--entry-gate'),
    gateWindow: num('--gate-window', 0),
    muzzleGate: argv.includes('--muzzle-gate'),
    muzzleTicks: num('--muzzle-ticks', 12),
    muzzleMinRing: num('--muzzle-min-ring', 6),
    muzzleLaneAware: argv.includes('--lane-aware'),
    noMultiCover: argv.includes('--no-multi-cover'),
    noEvadeMuzzle: argv.includes('--no-evade-muzzle'),
    muzzleAim: argv.includes('--muzzle-aim'),
    baseSealNear: num('--seal-near', 0),
    baseSealMaxRun: num('--seal-run', 0),
  }
}

/** 一局里找锚点 onset（返回场景列表；不做臂）。 */
function collectScenes(game: number, replay: Replay, args: Args, base: string): Scene[] {
  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const stage = replay.initialSnapshot.stageIndex ?? 0
  const scenes: Scene[] = []
  const prev = new Set<number>()
  let t = 0
  for (; t < args.ticks; t++) {
    sim.tick()
    input.advance()
    const grid = world.tileMap.grid
    const cur = new Set<number>()
    for (let i = 0; i < world.allTanks.length; i++) {
      const tk = world.allTanks[i]!
      if (isBaseThreat(grid, tk, args.radius)) cur.add(tk.id)
    }
    const onset = cur.size > 0 && (prev.size === 0 || [...cur].some((id) => !prev.has(id)))
    if (onset) {
      const targets = [...cur]
      const kinds: string[] = []
      const hps: number[] = []
      const cells: number[] = []
      for (const id of targets) {
        const tk = world.allTanks.find((x) => x.id === id)!
        kinds.push(`${tk.kind}:${tk.maxHp}`)
        hps.push(tk.hp)
        cells.push(cellOf(tk.x, tk.y))
      }
      scenes.push({
        id: `${base}-${game}-t${t}`,
        game,
        stage,
        startTick: t,
        targets,
        targetHp: hps,
        targetKind: kinds,
        targetCells: cells,
        ringAtStart: (() => {
          let n = 0
          for (const c of RING) {
            const tt = world.tileMap.get(c % GRID, (c / GRID) | 0)
            if (tt === 'brick' || tt === 'steel') n += 1
          }
          return n
        })(),
        humanWallLoss: 0,
        humanBaseDown: false,
        humanKilled: 0,
      })
    }
    prev.clear()
    for (const id of cur) prev.add(id)
    if (world.state !== 'playing' || input.isFinished) break
  }
  return scenes
}

// ------------------------------------------------------------------ 主流程

const args = parseArgs(process.argv)
TRACE_ON = args.trace
const raw = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim().length > 0)
mkdirSync(args.out, { recursive: true })

interface Row extends Scene {
  arms: ArmResult[]
}

const rows: Row[] = []
let processed = 0
for (let g = 0; g < raw.length; g++) {
  if (args.limit > 0 && processed >= args.limit) break
  const parsed = parseReplayFile(raw[g]!)
  if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
  const replay = parsed.replay
  const tag = `g${g}`
  const scenes = collectScenes(g, replay, args, tag)
  if (!scenes.length) continue
  const only = args.only
  if (only !== null && !scenes.some((s) => s.id.includes(only))) continue

  // 第二遍：跑到每个 onset，克隆世界跑各臂
  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const byTick = new Map<number, Scene[]>()
  for (const s of scenes) {
    const arr = byTick.get(s.startTick) ?? []
    arr.push(s)
    byTick.set(s.startTick, arr)
  }
  // ⚠ 跨遍匹配实体：`genId()` 是进程级计数器，同进程重放两遍 id 不同 ⇒ 按起点格 + tier 找回。
  const resolveTargets = (w: World, s: Scene): number[] => {
    const out: number[] = []
    for (let i = 0; i < s.targets.length; i++) {
      const cell = s.targetCells[i]!
      const kind = s.targetKind[i]!
      const exact = w.allTanks.filter(
        (x) =>
          x.alive &&
          x.allegiance === 'enemy' &&
          `${x.kind}:${x.maxHp}` === kind &&
          cellOf(x.x, x.y) === cell,
      )
      const near = w.allTanks.filter(
        (x) => x.alive && x.allegiance === 'enemy' && `${x.kind}:${x.maxHp}` === kind,
      )
      const pick =
        exact[0] ??
        near.sort((a, b) => distC(cellOf(a.x, a.y), cell) - distC(cellOf(b.x, b.y), cell))[0]
      if (pick) out.push(pick.id)
    }
    return out
  }
  for (let t = 0; t < args.ticks; t++) {
    sim.tick()
    input.advance()
    world.consumeEvents()
    const pend = byTick.get(t)
    if (!pend) {
      if (world.state !== 'playing' || input.isFinished) break
      continue
    }
    for (const s of pend) {
      const snap = cloneWorld(world)
      const ids = resolveTargets(world, s)
      if (!ids.length) continue
      const win: Window = {
        targets: ids,
        targetHp: s.targetHp,
        budget: args.window,
        radius: args.radius,
      }
      const arms: ArmResult[] = []

      // ---- human
      if (args.arms.has('human')) {
        const wH = worldFromSnap(snap, s.stage)
        const hIn = new ReplayInput(replay.frames)
        hIn.seekTo(s.startTick + 1)
        const simH = new Simulation(wH, hIn)
        simH.input2 = hIn.input2 ?? null
        const res = runWindow(wH, simH, win, 'human', { post: () => hIn.advance() })
        arms.push(res)
        s.humanKilled = res.killed
        s.humanWallLoss = res.targetWallLoss
        s.humanBaseDown = res.baseDown
      }

      // ---- single：一次性注入目标集（就近基地排序），之后不重选
      if (args.arms.has('single')) {
        const wE = worldFromSnap(snap, s.stage)
        const ctl = new GoalController(wE, {
          baseSeal: args.baseSeal,
          baseSealStance: args.baseSealStance,
          baseSealCells: args.baseSealCells,
          baseSealRing: args.baseSealRing,
          baseFlatFace: args.baseFlatFace,
          baseSealNear: args.baseSealNear,
          baseSealMaxRun: args.baseSealMaxRun,
          stanceHold: args.stanceHold,
          stanceHoldRange: args.stanceHoldRange,
          threatStep: args.entryGate || args.muzzleGate,
          threatStepHunt: args.entryGate || args.muzzleGate,
          muzzleGate: args.muzzleGate,
          muzzleGateTicks: args.muzzleTicks,
          muzzleGateMinRing: args.muzzleMinRing,
          muzzleGateAllowBaseLane: args.muzzleLaneAware,
          threatStepWindow: args.gateWindow > 0 ? args.gateWindow : undefined,
          huntMultiCover: args.noMultiCover ? false : undefined,
          huntEvadeMuzzle: args.noEvadeMuzzle ? false : undefined,
          muzzleAim: args.muzzleAim,
        })
        const order = [...ids].sort(
          (a, b) =>
            distC(
              cellOf(
                wE.allTanks.find((x) => x.id === a)!.x,
                wE.allTanks.find((x) => x.id === a)!.y,
              ),
              BASE_CELL,
            ) -
            distC(
              cellOf(
                wE.allTanks.find((x) => x.id === b)!.x,
                wE.allTanks.find((x) => x.id === b)!.y,
              ),
              BASE_CELL,
            ),
        )
        const goals = order
          .map((id) => wE.allTanks.find((x) => x.id === id))
          .filter((t): t is Tank => !!t)
          .map((t) => entityGoal(wE, t, GOAL_HUNT))
        ctl.setGoals(goals)
        const simE = new Simulation(wE, ctl)
        const singleRes = runWindow(wE, simE, win, 'single', { post: () => ctl.endFrame() })
        singleRes.sealCount = ctl.stats.seals
        arms.push(singleRes)
      }

      // ---- dispatch：每 N 拍按「离基地最近的打基地者」重建目标集
      if (args.arms.has('dispatch')) {
        const wD = worldFromSnap(snap, s.stage)
        const ctl = new GoalController(wD, {
          baseSeal: args.baseSeal,
          baseSealStance: args.baseSealStance,
          baseSealCells: args.baseSealCells,
          baseSealRing: args.baseSealRing,
          baseFlatFace: args.baseFlatFace,
          baseSealNear: args.baseSealNear,
          baseSealMaxRun: args.baseSealMaxRun,
          stanceHold: args.stanceHold,
          stanceHoldRange: args.stanceHoldRange,
          threatStep: args.entryGate || args.muzzleGate,
          threatStepHunt: args.entryGate || args.muzzleGate,
          muzzleGate: args.muzzleGate,
          muzzleGateTicks: args.muzzleTicks,
          muzzleGateMinRing: args.muzzleMinRing,
          muzzleGateAllowBaseLane: args.muzzleLaneAware,
          threatStepWindow: args.gateWindow > 0 ? args.gateWindow : undefined,
          huntMultiCover: args.noMultiCover ? false : undefined,
          huntEvadeMuzzle: args.noEvadeMuzzle ? false : undefined,
          muzzleAim: args.muzzleAim,
        })
        const threatsNow = (w: World): number[] => {
          const list: Tank[] = []
          for (let i = 0; i < w.allTanks.length; i++) {
            const tk = w.allTanks[i]!
            if (!isBaseThreat(w.tileMap.grid, tk, args.radius)) continue
            list.push(tk)
          }
          list.sort(
            (a, b) => distC(cellOf(a.x, a.y), BASE_CELL) - distC(cellOf(b.x, b.y), BASE_CELL),
          )
          const idsNow = list.map((t) => t.id)
          if (args.dispatchMode === 'head') return idsNow.slice(0, 1)
          return idsNow
        }
        let lastKey = ''
        const simD = new Simulation(wD, ctl)
        const res = runWindow(wD, simD, win, 'dispatch', {
          post: () => ctl.endFrame(),
          goalsFor: (w) => {
            const ids2 = threatsNow(w)
            const key = ids2.join(',')
            const exhausted = ctl.activeIndex >= ctl.goalCount
            // tail：只在「目标集弹空」时补注入（不中途换人，避免 setGoals 清零追击状态）。
            if (args.dispatchMode === 'tail') return exhausted && ids2.length ? ids2 : []
            if (key === lastKey && !exhausted) return []
            lastKey = key
            return ids2
          },
        })
        res.sealCount = ctl.stats.seals
        arms.push(res)
      }

      // ---- idle
      if (args.arms.has('idle')) {
        const wI = worldFromSnap(snap, s.stage)
        const iIn = new IdleInput()
        const simI = new Simulation(wI, iIn as never)
        simI.input2 = null
        arms.push(runWindow(wI, simI, win, 'idle', {}))
      }

      rows.push({ ...s, arms })
      processed += 1
    }
    if (world.state !== 'playing' || input.isFinished) break
  }
  process.stderr.write(`  game ${g + 1}/${raw.length} · scenes ${rows.length}\n`)
}

writeFileSync(
  join(args.out, 'rows.json'),
  JSON.stringify(
    args.trace
      ? rows
      : rows.map((r) => ({ ...r, arms: r.arms.map((a) => ({ ...a, trace: undefined })) })),
    null,
    1,
  ),
)

// ------------------------------------------------------------------ 汇总
const n = rows.length
const med = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)]! : 0
}
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const rate = (k: number): string => `${((100 * k) / Math.max(1, n)).toFixed(1)}%`

const armNames = [...new Set(rows.flatMap((r) => r.arms.map((a) => a.arm)))]
const table = armNames.map((name) => {
  const ms = rows.map((r) => r.arms.find((a) => a.arm === name)!).filter(Boolean)
  return {
    arm: name,
    n: ms.length,
    allKilled: ms.filter((m) => m.allKilled).length,
    killTick: med(ms.filter((m) => m.allKilled).map((m) => m.killTick)),
    ticks: med(ms.map((m) => m.ticks)),
    targetWall: ms.reduce((s, m) => s + m.targetWallLoss, 0),
    allWall: ms.reduce((s, m) => s + m.allWallLoss, 0),
    selfWall: ms.reduce((s, m) => s + m.playerWallLoss, 0),
    baseDown: ms.filter((m) => m.baseDown).length,
    damage: ms.reduce((s, m) => s + m.damage, 0),
    hits: ms.reduce((s, m) => s + m.hitsOnTarget, 0),
    died: ms.filter((m) => m.playerDead).length,
    newThreats: mean(ms.map((m) => m.newThreats)),
    seal: mean(ms.map((m) => m.sealTicks)),
    absorbed: ms.reduce((s, m) => s + m.absorbed, 0),
    exposed: mean(ms.map((m) => m.exposedTicks)),
    seals: ms.reduce((s, m) => s + m.sealCount, 0),
    aggro: mean(ms.map((m) => m.aggroTicks)),
    chase: mean(ms.map((m) => m.chaseTicks)),
  }
})

console.log(
  `\n== defend1 配对臂（${n} 段场景 · 窗口 ${args.window} 拍 · 锚点半径 ${args.radius} 格）==`,
)
console.log(
  '臂 | 全杀光 | 击杀 p50 | 耗拍 p50 | 目标拆墙 | 敌墙损 | 自拆墙 | 基地被拆 | damage | 命中 | 死亡 | 新威胁 | 封路拍 | 挡弹 | 裸奔拍 | 封路次数 | 仇恨拍',
)
for (const r of table) {
  console.log(
    [
      r.arm,
      rate(r.allKilled),
      r.killTick,
      r.ticks,
      r.targetWall,
      r.allWall,
      r.selfWall,
      rate(r.baseDown),
      r.damage,
      r.hits,
      rate(r.died),
      r.newThreats.toFixed(2),
      r.seal.toFixed(0),
      r.absorbed,
      r.exposed.toFixed(0),
      r.seals,
      r.aggro.toFixed(0),
    ].join(' | '),
  )
}

// 配对（vs human）
const humanRow = (r: Row) => r.arms.find((a) => a.arm === 'human')
if (rows.length > 0 && humanRow(rows[0]!)) {
  const pairs = rows.filter((r) => humanRow(r))
  console.log(`\n配对不一致（vs human，n=${pairs.length}）`)
  for (const name of armNames) {
    if (name === 'human') continue
    let win = 0
    let lose = 0
    for (const r of pairs) {
      const h = humanRow(r)!.allKilled
      const x = r.arms.find((a) => a.arm === name)?.allKilled ?? false
      if (x && !h) win += 1
      else if (!x && h) lose += 1
    }
    console.log(`  ${name}: 赢 ${win} / 输 ${lose}`)
  }
}
console.log(`\n写出 ${join(args.out, 'rows.json')}`)

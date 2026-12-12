/**
 * pickup-gap.ts — pickup 类的「执行器 vs 人类」配对差距计量（Stage 1 打磨入口）。
 *
 * 同一拍快照起跑两条臂，唯一差别是谁在开车：
 *   · **exec**  = `GoalController` 接管（场景注入的单目标）；
 *   · **human** = `ReplayInput` 从 `startTick + 1` 续播人类的真实输入。
 * 两条臂的世界（含 RNG）逐字节相同 ⇒ 差值归因给「执行器 vs 人类」，不是关卡差异。
 *
 * 为什么不用 `scenario-run.ts` 的完成率直接当差距（三处口径问题）：
 *   1. 旧判据是「该道具消失」——道具 `POWERUP_TIMEOUT_MS = 20000`（1200 拍）会**过期消失**，
 *      过期会被记成拾取。这里改成引擎同款判据：消失那一拍玩家 2×2 足迹是否与道具矩形相交
 *      （`SimulationPowerUps` 的 `aabb` 分支），并单列 `expired`。
 *   2. `ratio = doneTick / humanBudget` 的分母是**人类那一局自己的耗时**，而人类当时可能在做别的事。
 *      配对双臂后人类臂在同一快照上重跑，`ticks` 与 `humanBudget` 必须逐场景相等——
 *      这也是本工具的**自检**：不相等说明快照/回放链路坏了，读数不可用。
 *   3. 只报完成率看不出「差在哪」⇒ 同时报耗时、受击（`hitsPer1kAliveTicks`）、
 *      走格数、最近接近距离、失败时离目标多远。
 *
 * 用法：
 *   bun tools/sim/human-replay/pickup-gap.ts --catalog tmp/scenarios-x121d --workers 8 --out tmp/pickup-gap
 *   bun tools/sim/human-replay/pickup-gap.ts --catalog tmp/scenarios-x121d --tier k10 --limit 5 --trace
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CELL, POWERUP_TIMEOUT_MS, TICK_MS } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { GoalController } from '../../../src/nn/goal-controller'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/nn/goal/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/nn/goal/threat'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import type { Replay } from '../../../src/replay/types'
import type { Tank } from '../../../src/types'
import { findPath } from '../../../src/utils/pathfind'
import type { World } from '../../../src/game/World'
import {
  cell25Of,
  rayHitsEnemy,
  readScenario,
  worldFromScenario,
  type ScenarioFile,
} from './scenario-common'

const CELLS = 25

// ------------------------------------------------------------------ args

interface Args {
  catalog: string
  out: string
  workers: number
  classes: Set<string> | null
  tiers: Set<string> | null
  limit: number
  replays: string
  /** 执行器预算 = 人类预算 × mult（判据线仍按 1.5× 另行切片）。 */
  budgetMult: number
  maxBudget: number
  dodge: boolean
  replanEvery: number
  shootMin: number
  leadMin: number
  crossWait: boolean
  /** 转向开火（侧/背面顺路射击）开关，A/B 用。 */
  turnFire: boolean
  /** 转向开火 A/B 臂：打完即收（默认保持侧/背朝向满冷却再转回）。 */
  turnFireRelease: boolean
  /** 威胁感知 A* 开关（A/B 用；缺省开）。 */
  threatAvoid: boolean
  /** 火线格罚上限（tuning 缺省 1.2；扫描用）。 */
  lanePenalty: number
  /** 火线投影长度（格；tuning 缺省 14）。 */
  laneCells: number
  /** 动态威胁门（A/B 用；缺省关）。 */
  threatHold: boolean
  /** 提前规避（A/B 用；缺省开）：落点有炮弹就换一步走。 */
  threatStep: boolean
  /** 站定射击（A/B 用；缺省关）。 */
  stopFire: boolean
  /** 交火站定（缺省开；`--no-hold-fire` 为配对旧臂）。 */
  holdFire: boolean
  /** 转向预判（缺省开；`--no-turn-defer` 为配对旧臂）。 */
  turnDefer: boolean
  /** 站定安全闸（A/B 用；缺省关）。 */
  holdFireSafe: boolean
  /** 站定余量退出（A/B 用；缺省关）。 */
  holdFireSlackExit: boolean
  /** 开放档（A/B 用；缺省关）。 */
  holdFireOpen: boolean
  /** 选位开火（缺省开；`--no-fire-step` = 配对旧臂）。 */
  fireStep: boolean
  /** 选位开火的路线保护（缺省开；`--fire-step-back` = 旧版四方向任选）。 */
  fireStepToward: boolean
  /** 一步横向脱离火线（A/B 用；缺省关）。 */
  laneStep: boolean
  /** 进火线前等安全窗口（A/B 用；缺省关）。 */
  laneWait: boolean
  /** 掩体停顿（A/B 用；缺省关，R13）。 */
  coverStop: boolean
  /** 定时火线定价（A/B 用；缺省关）。 */
  laneTiming: boolean
  /** 清路优先（A/B 用；缺省关）。 */
  routeClear: boolean
  /** 顺路开火的横向容差（格；0 = 用 tuning 缺省）。 */
  opfireLateral: number
  /** 提前规避的敌弹时间窗口（拍；0 = 用 tuning 缺省）。 */
  threatWindow: number
  /** 选路偏向交火（A/B 用；缺省开）。 */
  fireRoute: boolean
  /** 路线层掩体（A/B 用；缺省关，R13）。 */
  coverRoute: boolean
  /** 掩体折扣的冷却中剂量（0 = 用 tuning 缺省）。 */
  coverBonus: number
  /** 结合道具倒计时放开战斗节奏（A/B 用；缺省开）。 */
  slackCombat: boolean
  /** 隔砖开火（A/B 用；缺省关）。 */
  breachFire: boolean
  trace: boolean
  quiet: boolean
  worker: boolean
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const csv = (flag: string): string[] | null => {
    const i = argv.indexOf(flag)
    if (i < 0) return null
    const s = argv[i + 1] ?? ''
    return s.trim().length ? s.split(',').map((x) => x.trim()) : null
  }
  return {
    catalog: argv.includes('--catalog')
      ? argv[argv.indexOf('--catalog') + 1]!
      : 'tmp/scenarios-x121d',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/pickup-gap',
    workers: Math.floor(num(argv, '--workers', 8)),
    classes: csv('--class') ? new Set(csv('--class')!) : new Set(['pickup']),
    tiers: csv('--tier') ? new Set(csv('--tier')!) : null,
    limit: Math.floor(num(argv, '--limit', 0)),
    replays: argv.includes('--replays')
      ? argv[argv.indexOf('--replays') + 1]!
      : 'nn-demo/human-classic35-hard-x121.ndjson',
    budgetMult: (() => {
      const i = argv.indexOf('--budget-mult')
      const v = i >= 0 ? Number(argv[i + 1]) : 4
      return Number.isFinite(v) && v >= 1 ? v : 4
    })(),
    maxBudget: Math.floor(num(argv, '--max-budget', 3000)),
    dodge: argv.includes('--dodge'),
    replanEvery: Math.max(1, Math.floor(num(argv, '--replan', 30))),
    shootMin: (() => {
      const i = argv.indexOf('--shoot-min')
      const v = i >= 0 ? Number(argv[i + 1]) : BLIND_MIN_PROB
      return Number.isFinite(v) && v >= 0 ? v : BLIND_MIN_PROB
    })(),
    leadMin: (() => {
      const i = argv.indexOf('--lead-min')
      const v = i >= 0 ? Number(argv[i + 1]) : LEAD_MIN_PROB
      return Number.isFinite(v) && v >= 0 && v <= 1 ? v : LEAD_MIN_PROB
    })(),
    crossWait: !argv.includes('--cross-wait') || argv[argv.indexOf('--cross-wait') + 1] !== '0',
    // 缺省开（执行器缺省即开）；`--no-turn-fire` = 配对旧臂。
    turnFire: !argv.includes('--no-turn-fire'),
    turnFireRelease: argv.includes('--turn-fire-release'),
    threatAvoid: !argv.includes('--no-threat'),
    lanePenalty: num(argv, '--lane-penalty', THREAT_LANE_PENALTY),
    laneCells: Math.max(1, Math.floor(num(argv, '--lane-cells', THREAT_LANE_MAX_CELLS))),
    threatHold: argv.includes('--threat-hold'),
    threatStep: !argv.includes('--no-threat-step'),
    stopFire: argv.includes('--stop-fire'),
    holdFire: !argv.includes('--no-hold-fire'),
    turnDefer: !argv.includes('--no-turn-defer'),
    holdFireSafe: argv.includes('--hf-safe'),
    holdFireSlackExit: argv.includes('--hf-slack-exit'),
    holdFireOpen: argv.includes('--hf-open'),
    fireStep: !argv.includes('--no-fire-step'),
    fireStepToward: !argv.includes('--fire-step-back'),
    laneStep: argv.includes('--lane-step'),
    laneWait: argv.includes('--lane-wait'),
    coverStop: argv.includes('--cover-stop'),
    laneTiming: argv.includes('--lane-timing'),
    routeClear: argv.includes('--route-clear'),
    opfireLateral: num(argv, '--opfire-lateral', 0),
    threatWindow: num(argv, '--threat-window', 0),
    fireRoute: !argv.includes('--no-fire-route'),
    coverRoute: argv.includes('--cover-route'),
    coverBonus: num(argv, '--cover-bonus', 0),
    slackCombat: !argv.includes('--no-slack-combat'),
    breachFire: argv.includes('--breach-fire'),
    trace: argv.includes('--trace'),
    quiet: argv.includes('--quiet'),
    worker: argv.includes('--worker'),
  }
}

// ------------------------------------------------------------------ geometry helpers

/** 25 网格曼哈顿距离（诊断用，与「格」口径一致）。 */
function dist25(a: number, b: number): number {
  return Math.abs((a % CELLS) - (b % CELLS)) + Math.abs(((a / CELLS) | 0) - ((b / CELLS) | 0))
}

function playerCell(w: World): number {
  const p = w.player
  return p ? cell25Of(p.x, p.y, p.w, p.h) : -1
}

/**
 * 玩家**左上角**格（`utils/pathfind` 的 `Cell` 口径，与 `goal/grid.tankCell` 一致）。
 * 参考距离必须用它：`cell25Of` 是中心格，拿中心格当起点会偏 (1,1)，
 * 把「脚下就是墙」的合法起点算成不可达（2026-12-10 实测虚报 6/550）。
 */
function playerOriginCell(w: World): { col: number; row: number } | null {
  const p = w.player
  if (!p) return null
  return { col: (p.x / CELL) | 0, row: (p.y / CELL) | 0 }
}

function rectsOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number,
): boolean {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by
}

// ------------------------------------------------------------------ one arm

interface ArmMetrics {
  /** 完成（消失那一拍玩家足迹与道具矩形相交，= 引擎的拾取条件）。 */
  collected: boolean
  /** 完成拍（从快照起算的 tick 数）；未完成 = 实际跑的拍数。 */
  ticks: number
  /** 道具过期消失（不是拾取）。 */
  expired: boolean
  /** 玩家被打死。 */
  dead: boolean
  /** 局终（过关/游戏结束/其它非 playing）。 */
  stateEnd: boolean
  /** 未完成且未过期/死亡 ⇒ 跑满预算。 */
  timeout: boolean
  hitsTaken: number
  damageTaken: number
  /** `player_damage` 事件数（非致死扣血次数）；总接触 = hitsTaken + damageEvents。 */
  damageEvents: number
  aliveTicks: number
  /** 走过多少格（25 网格换格次数；直线 1 格 ≈ 1，绕路会明显大于曼哈顿距离）。 */
  pathCells: number
  /** 过程中离目标道具最近的曼哈顿格数。 */
  minDist: number
  /** 结束时离目标道具的曼哈顿格数（目标已消失 ⇒ 记消失前最后一格）。 */
  endDist: number
  /** 玩家实际发射弹数。 */
  fired: number
  /** 其中射线先够到敌人（= 真的在打坦克，不是打砖/放空）。 */
  aimed: number
  /** 瞄准枪里，开火方向 == 本拍移动方向（顺路开枪）；其余 = 为开枪改过向。 */
  aimedSameDir: number
  /** 命中敌人次数（`enemy_hit`，按玩家子弹归因）。 */
  hitsLanded: number
  /** 击杀数（`tank_destroyed` 且 `by === 'player'`）。 */
  kills: number
  /** 结束时敌人已刷出总数（验证「杀得快 ⇒ 刷得快」）。 */
  spawned: number
  /** 卡住拍数（存活但没换格的拍数）。 */
  stuckTicks: number
  /** 想走但被**坦克**占位挡住的拍数（含生成中的敌人；地形阻挡不算）。 */
  tankBlockedTicks: number
  /** 其中挡住的是 `spawnTimer > 0`（生成动画中，仍按引擎规则阻挡移动）的坦克。 */
  spawnBlockedTicks: number
  /** 目标被弹槽后重新注入的次数（固定目标语义：目标在完成前一直在）。 */
  reinjects: number
  /** 移动方向反转次数（同一轴上的符号翻转）；振荡失败模式的指纹。 */
  dirFlips: number
}

function emptyArm(): ArmMetrics {
  return {
    collected: false,
    ticks: 0,
    expired: false,
    dead: false,
    stateEnd: false,
    timeout: false,
    hitsTaken: 0,
    damageTaken: 0,
    damageEvents: 0,
    aliveTicks: 0,
    pathCells: 0,
    minDist: 99,
    endDist: 99,
    fired: 0,
    aimed: 0,
    aimedSameDir: 0,
    hitsLanded: 0,
    kills: 0,
    spawned: 0,
    stuckTicks: 0,
    tankBlockedTicks: 0,
    spawnBlockedTicks: 0,
    reinjects: 0,
    dirFlips: 0,
  }
}

/** 朝 dir 迈 1px 后的矩形是否被另一辆活坦克占着（引擎 `tankHitsTank` 同款 aabb）。 */
function blockedByTank(w: World, self: Tank, dir: string): { blocked: boolean; spawning: boolean } {
  const dx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  if (dx === 0 && dy === 0) return { blocked: false, spawning: false }
  const nx = self.x + dx
  const ny = self.y + dy
  for (const o of w.allTanks) {
    if (o === self || !o.alive) continue
    if (o.isDecoy) continue
    if (nx >= o.x + o.w || nx + self.w <= o.x || ny >= o.y + o.h || ny + self.h <= o.y) continue
    return { blocked: true, spawning: o.spawnTimer > 0 }
  }
  return { blocked: false, spawning: false }
}

/**
 * 跑一条臂。`afterTick` 由调用方提供（执行器 `endFrame()` / 回放 `advance()`），
 * 事件在本函数内**一次性**消费（`world.consumeEvents()` 是排他的，别处不能再取）。
 */
function runArm(
  world: World,
  sim: Simulation,
  budget: number,
  targetId: number,
  afterTick: () => void,
  drive?: { dir: () => string | null; refill?: () => boolean },
): ArmMetrics {
  const m = emptyArm()
  const pu0 = world.powerUps.find((p) => p.id === targetId)
  if (!pu0) {
    m.timeout = true
    return m
  }
  const puCell = cell25Of(pu0.x, pu0.y, pu0.w, pu0.h)
  // 道具矩形不会动；缓存一份用于「消失那一拍」的相交判定。
  const puRect = { x: pu0.x, y: pu0.y, w: pu0.w, h: pu0.h }
  let prevCell = playerCell(world)
  if (prevCell >= 0) m.minDist = dist25(prevCell, puCell)
  const playerBullets = new Set<number>()
  let lastSignX = 0
  let lastSignY = 0
  let k = 0
  for (k = 1; k <= budget; k++) {
    const p0 = world.player
    if (p0 && p0.alive && (p0.spawnTimer ?? 0) <= 0) m.aliveTicks += 1
    // 固定目标语义：目标在完成前一直在（执行器弹槽后重注入，与 `scenario-run` 一致）。
    if (drive?.refill && drive.refill()) m.reinjects += 1
    const wantDir = drive?.dir() ?? null
    const beforeX = p0 ? p0.x : 0
    const beforeY = p0 ? p0.y : 0
    sim.tick()
    afterTick()
    const evs = world.consumeEvents()
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i]!
      if (ev.type === 'player_hit') m.hitsTaken += 1
      else if (ev.type === 'player_damage') {
        m.damageTaken += ev.damage
        m.damageEvents += 1
      } else if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        m.fired += 1
        playerBullets.add(ev.bullet.id)
        if (rayHitsEnemy(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir)) {
          m.aimed += 1
          if (wantDir !== null && ev.bullet.dir === wantDir) m.aimedSameDir += 1
        }
      } else if (
        ev.type === 'enemy_hit' &&
        ev.bulletId !== undefined &&
        playerBullets.has(ev.bulletId)
      ) {
        m.hitsLanded += 1
      } else if (
        ev.type === 'tank_destroyed' &&
        ev.by === 'player' &&
        ev.tank.allegiance === 'enemy'
      ) {
        m.kills += 1
      }
    }
    m.spawned = world.enemiesSpawned
    const pu = world.powerUps.find((p) => p.id === targetId)
    if (!pu || !pu.alive) {
      // 消失：与引擎同一条件判「拾取」——玩家足迹与道具矩形相交。
      const p = world.player
      const picked =
        !!p && p.alive && rectsOverlap(p.x, p.y, p.w, p.h, puRect.x, puRect.y, puRect.w, puRect.h)
      if (picked) m.collected = true
      else m.expired = true
      m.ticks = k
      m.endDist = m.minDist
      return m
    }
    const pc = playerCell(world)
    if (pc >= 0) {
      // 方向反转计数（振荡指纹）：只看真的动了的那一拍。
      const pNow = world.player
      if (pNow) {
        const dx = pNow.x - beforeX
        const dy = pNow.y - beforeY
        if (Math.abs(dx) > 1e-6) {
          const s = Math.sign(dx)
          if (lastSignX !== 0 && s !== lastSignX) m.dirFlips += 1
          lastSignX = s
        }
        if (Math.abs(dy) > 1e-6) {
          const s = Math.sign(dy)
          if (lastSignY !== 0 && s !== lastSignY) m.dirFlips += 1
          lastSignY = s
        }
      }
      if (pc !== prevCell) {
        m.pathCells += 1
        prevCell = pc
      } else if (world.player?.alive) {
        m.stuckTicks += 1
        // 没换格且想走：看是不是被坦克顶住了（地形阻挡会让 x/y 被 snap，不算这里）。
        const p = world.player
        if (p && wantDir && Math.abs(p.x - beforeX) < 1e-9 && Math.abs(p.y - beforeY) < 1e-9) {
          const b = blockedByTank(world, p, wantDir)
          if (b.blocked) {
            m.tankBlockedTicks += 1
            if (b.spawning) m.spawnBlockedTicks += 1
          }
        }
      }
      const d = dist25(pc, puCell)
      if (d < m.minDist) m.minDist = d
      m.endDist = d
    }
    if (!world.player || !world.player.alive) {
      m.dead = true
      m.ticks = k
      return m
    }
    if (world.state !== 'playing') {
      m.stateEnd = true
      m.ticks = k
      return m
    }
  }
  m.timeout = true
  m.ticks = Math.max(0, k - 1)
  return m
}

// ------------------------------------------------------------------ reference distance

interface RefPath {
  /** 允许凿砖的最短步数（= 格数）。 */
  steps: number | null
  /** 不许凿砖时的最短步数（null = 不凿砖不可达）。 */
  stepsNoCarve: number | null
  /** 凿砖路径上的砖格数（去重）。 */
  bricks: number
  /** 参考耗时（拍）= 格数 × 每格拍数 + 砖格数 × 一层砖的代价。 */
  ticks: number | null
  /** 取到最短路径的那个顶点（25 网格，可能是映射顶点以外的邻域）。 */
  vertex: number | null
}

/**
 * 参考距离：用引擎自己的 `findPath`（与执行器同一套 2×2 足迹语义），
 * 每格拍数取**该玩家实例**的 `CELL / speed`，一层砖的代价取 `fireCooldown`（= 一发基础间隔）。
 * 两者都从活的 `Tank` 上读，不引常量。
 *
 * **拾取目标不是一个顶点，是一个矩形**：道具 32×32（= 2×2 格），玩家足迹也是 2×2，
 * 所以从 `(pc-1..pc+1) × (pr-1..pr+1)` 九个顶点出发都可能已经相交。取其中**最短**的那条
 * 才是「最少要走几格」；只算映射出来的那个顶点会把相邻拾取算成要走 3 格（虚高）。
 */
function refPath(world: World, from: { col: number; row: number } | null, to: number): RefPath {
  const p = world.player
  const out: RefPath = { steps: null, stepsNoCarve: null, bricks: 0, ticks: null, vertex: null }
  if (!p || !from || to < 0) return out
  const a = from
  const bc = to % CELLS
  const br = (to / CELLS) | 0
  const ticksPerCell = p.speed > 0 ? CELL / p.speed : 0
  const brickTicks = p.fireCooldown > 0 ? p.fireCooldown / TICK_MS : 0
  let best: { steps: number; bricks: number; vertex: number } | null = null
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const c = bc + dc
      const r = br + dr
      if (c < 0 || c >= CELLS || r < 0 || r >= CELLS) continue
      const path = findPath(world.tileMap, a, { col: c, row: r }, { breakBrick: true })
      if (!path) continue
      if (best && path.length >= best.steps) continue
      // 沿路径走一遍，数足迹里踩到的砖（同一格只算一次）。
      const seen = new Set<number>()
      let cc0 = a.col
      let rr0 = a.row
      for (const d of path) {
        if (d === 'left') cc0 -= 1
        else if (d === 'right') cc0 += 1
        else if (d === 'up') rr0 -= 1
        else rr0 += 1
        for (let rr = rr0; rr <= rr0 + 1; rr++) {
          for (let ccc = cc0; ccc <= cc0 + 1; ccc++) {
            if (rr < 0 || rr >= 26 || ccc < 0 || ccc >= 26) continue
            if (world.tileMap.grid[rr]![ccc] === 'brick') seen.add(rr * 26 + ccc)
          }
        }
      }
      best = { steps: path.length, bricks: seen.size, vertex: r * CELLS + c }
    }
  }
  if (best) {
    out.steps = best.steps
    out.bricks = best.bricks
    out.vertex = best.vertex
    out.ticks = best.steps * ticksPerCell + best.bricks * brickTicks
  }
  const free = findPath(world.tileMap, a, { col: bc, row: br }, { breakBrick: false })
  out.stepsNoCarve = free ? free.length : null
  return out
}

// ------------------------------------------------------------------ one scenario

interface Row {
  id: string
  tier: string
  game: number
  stage: number
  startTick: number
  humanBudget: number
  budget: number
  /** 快照时道具剩余寿命（拍）；执行器最多只有这么多拍可用来拾取。 */
  lifeRemain: number
  /** 快照拍玩家的 2×2 足迹是否已经压在地形硬障碍上（船/水面上的船期是唯一合法来源）。 */
  startBlocked: boolean
  exec: ArmMetrics
  human: ArmMetrics
  ref: RefPath
  /** 执行器统计（invalid/unreachable/targetGone/carves）。 */
  ctl: {
    invalid: number
    unreachable: number
    targetGone: number
    carves: number
    turnFires: number
    stepHolds: number
    laneSteps: number
    laneWaits: number
    coverSteps: number
  }
  trace?: { t: number; pc: number; gc: number; d: number }[]
}

function runOne(file: string, root: string, args: Args, replays: Map<number, Replay>): Row | null {
  const rel = relative(root, file).split(/[\\/]/)
  const tier = rel[1] ?? '?'
  const sc: ScenarioFile = readScenario(file)
  const meta = sc.meta
  if (meta.success.kind !== 'pickup') return null
  const targetId = meta.success.powerUpId
  const humanBudget = meta.budget
  const budget = Math.min(Math.round(humanBudget * args.budgetMult), args.maxBudget)
  const world0 = worldFromScenario(sc)
  if (!world0.player || !world0.player.alive) return null
  const pu = world0.powerUps.find((p) => p.id === targetId)
  if (!pu) return null
  const lifeRemain = Math.max(0, Math.ceil((POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS))
  const startOrigin = playerOriginCell(world0)
  const goalCell = meta.goals[0]?.cell ?? -1
  const ref = refPath(world0, startOrigin, goalCell)

  // ---- exec 臂
  const wE = worldFromScenario(sc)
  const ctl = new GoalController(wE, {
    replanEvery: args.replanEvery,
    dodge: args.dodge,
    shootMinScore: args.shootMin,
    leadMinProb: args.leadMin,
    crossWait: args.crossWait,
    turnFire: args.turnFire,
    turnFireRelease: args.turnFireRelease,
    threatAvoid: args.threatAvoid,
    threatLanePenalty: args.lanePenalty,
    threatLaneCells: args.laneCells,
    threatHold: args.threatHold,
    threatStep: args.threatStep,
    stopFire: args.stopFire,
    holdFire: args.holdFire,
    turnDefer: args.turnDefer,
    holdFireSafe: args.holdFireSafe,
    holdFireSlackExit: args.holdFireSlackExit,
    holdFireOpen: args.holdFireOpen,
    fireStep: args.fireStep,
    fireStepToward: args.fireStepToward,
    laneStep: args.laneStep,
    laneWait: args.laneWait,
    coverStop: args.coverStop,
    laneTiming: args.laneTiming,
    routeClear: args.routeClear,
    opfireLateral: args.opfireLateral > 0 ? args.opfireLateral : undefined,
    threatStepWindow: args.threatWindow > 0 ? args.threatWindow : undefined,
    fireRoute: args.fireRoute,
    coverRoute: args.coverRoute,
    coverRouteBonus: args.coverBonus > 0 ? args.coverBonus : undefined,
    slackCombat: args.slackCombat,
    breachFire: args.breachFire,
  })
  ctl.setGoals(meta.goals)
  const simE = new Simulation(wE, ctl)
  const c0 = { ...ctl.stats }
  const trace: Row['trace'] = args.trace ? [] : undefined
  const exec = (() => {
    const drive = {
      dir: () => ctl.getMoveDirection(),
      refill: () => {
        if (ctl.activeGoal) return false
        ctl.setGoals(meta.goals)
        return true
      },
    }
    if (!trace) return runArm(wE, simE, budget, targetId, () => ctl.endFrame(), drive)
    // trace 模式：包一层 afterTick，每 8 拍记一行
    let k = 0
    const m = runArm(
      wE,
      simE,
      budget,
      targetId,
      () => {
        ctl.endFrame()
        k += 1
        if (k % 8 === 0) {
          const pc = playerCell(wE)
          const gc = ctl.activeGoalCell
          const gcell = gc ? gc.row * CELLS + gc.col : -1
          trace.push({ t: k, pc, gc: gcell, d: gc && pc >= 0 ? dist25(pc, gcell) : -1 })
        }
      },
      drive,
    )
    return m
  })()

  // ---- human 臂（同一快照 + 人类输入续播）
  const wH = worldFromScenario(sc)
  const replay = replays.get(meta.game)
  let human = emptyArm()
  if (replay) {
    const input = new ReplayInput(replay.frames)
    input.seekTo(meta.startTick + 1)
    const simH = new Simulation(wH, input)
    simH.input2 = input.input2 ?? null
    human = runArm(wH, simH, budget, targetId, () => input.advance(), {
      dir: () => input.getMoveDirection(),
    })
  }

  return {
    id: meta.id,
    tier,
    game: meta.game,
    stage: meta.stage,
    startTick: meta.startTick,
    humanBudget,
    budget,
    lifeRemain,
    startBlocked: world0.rectHitsTerrain(world0.player.x, world0.player.y, 32, 32),
    exec,
    human,
    ref,
    ctl: {
      invalid: ctl.stats.invalid - c0.invalid,
      unreachable: ctl.stats.unreachable - c0.unreachable,
      targetGone: ctl.stats.targetGone - c0.targetGone,
      carves: ctl.stats.carves - c0.carves,
      turnFires: ctl.stats.turnFires - c0.turnFires,
      stepHolds: ctl.stats.stepHolds - c0.stepHolds,
      laneSteps: ctl.stats.laneSteps - c0.laneSteps,
      laneWaits: ctl.stats.laneWaits - c0.laneWaits,
      coverSteps: ctl.stats.coverSteps - c0.coverSteps,
    },
    ...(trace && trace.length ? { trace } : {}),
  }
}

// ------------------------------------------------------------------ worker / parent

function loadReplays(path: string): Map<number, Replay> {
  const raw = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
  const out = new Map<number, Replay>()
  for (let g = 0; g < raw.length; g++) {
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    out.set(g, parsed.replay)
  }
  return out
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  const rec = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) rec(p)
      else if (name.endsWith('.json.gz')) out.push(p)
    }
  }
  rec(root)
  return out.sort()
}

function pickFiles(root: string, args: Args): string[] {
  let files = walkFiles(root)
  if (args.classes) {
    files = files.filter((p) => args.classes!.has(relative(root, p).split(/[\\/]/)[0] ?? '?'))
  }
  if (args.tiers) {
    files = files.filter((p) => args.tiers!.has(relative(root, p).split(/[\\/]/)[1] ?? '?'))
  }
  if (args.limit > 0) {
    const per = new Map<string, number>()
    files = files.filter((p) => {
      const seg = relative(root, p).split(/[\\/]/)
      const k = `${seg[0]}/${seg[1]}`
      const n = per.get(k) ?? 0
      if (n >= args.limit) return false
      per.set(k, n + 1)
      return true
    })
  }
  return files
}

async function workerMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const lines = (await Bun.stdin.text()).split(/\r?\n/).filter((l) => l.trim().length > 0)
  const replays = loadReplays(args.replays)
  for (const file of lines) {
    try {
      const r = runOne(file, args.catalog, args, replays)
      if (r) process.stdout.write(JSON.stringify(r) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ id: file, error: err instanceof Error ? err.message : String(err) }) +
          '\n',
      )
    }
  }
}

function splitRoundRobin<T>(items: T[], n: number): T[][] {
  const out: T[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < items.length; i++) out[i % n]!.push(items[i]!)
  return out
}

// ------------------------------------------------------------------ report

/** Wilson 95% 区间（plan §6：每数附 n 与区间）。 */
function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 0]
  const z = 1.96
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [Math.max(0, (c - s) / d), Math.min(1, (c + s) / d)]
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

/**
 * 失败归类（打磨循环按类补规则，plan §3「迭代规则」）。
 * 判定顺序有讲究：**起点就在地形里**（船期在水上）最先生效，否则会被误记成「不可达」。
 */
function classifyFail(r: Row): string {
  const e = r.exec
  if (r.startBlocked) return 'start_in_terrain'
  if (e.dead) return 'dead'
  if (e.stateEnd) return 'state_end'
  if (e.tankBlockedTicks >= Math.max(8, e.ticks * 0.3)) return 'tank_blocked'
  if (e.dirFlips >= 6) return 'oscillation'
  if (e.pathCells === 0) return 'frozen'
  return 'expired_or_slow'
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = xs.slice().sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

interface TierView {
  tier: string
  n: number
  execCollected: number
  humanCollected: number
  /** 判据切片：执行器在 1× / 1.5× 人类预算内完成。 */
  execWithin1x: number
  execWithin15x: number
  execMeanTicks: number | null
  humanMeanTicks: number | null
  /** 配对（两臂都完成）的耗时比中位数。 */
  ratioMedian: number | null
  ratioMean: number | null
  execHitsPer1k: number
  humanHitsPer1k: number
  /** 总接触（致死+非致死）/1k 存活拍。 */
  execContactsPer1k: number
  humanContactsPer1k: number
  execDamage: number
  humanDamage: number
  execPathMean: number | null
  humanPathMean: number | null
  execOverRef: number | null
  humanOverRef: number | null
  /** plan §3 判据 2 的正式切片：完成且 `ticks ≤ 1.5 × t_BFS`。 */
  execWithinRef15: number
  humanWithinRef15: number
  /** 判据分母：`dist_BFS ≥ 3` 的场景数。 */
  refEligible: number
  execStuckMean: number | null
  execTankBlockedMean: number | null
  execSpawnBlockedMean: number | null
  fails: Record<string, number>
  /** 失败时离目标的格数（中位数）。 */
  failEndDist: number | null
}

function view(tier: string, rows: Row[]): TierView {
  const n = rows.length
  const execOk = rows.filter((r) => r.exec.collected)
  const humanOk = rows.filter((r) => r.human.collected)
  const within = (mult: number): number =>
    rows.filter((r) => r.exec.collected && r.exec.ticks <= r.humanBudget * mult).length
  const paired = rows.filter((r) => r.exec.collected && r.human.collected && r.human.ticks > 0)
  const ratios = paired.map((r) => r.exec.ticks / r.human.ticks)
  const hits = (f: (r: Row) => ArmMetrics): number => {
    let h = 0
    let a = 0
    for (const r of rows) {
      h += f(r).hitsTaken
      a += f(r).aliveTicks
    }
    return a > 0 ? (h * 1000) / a : 0
  }
  const contacts = (f: (r: Row) => ArmMetrics): number => {
    let h = 0
    let a = 0
    for (const r of rows) {
      h += f(r).hitsTaken + f(r).damageEvents
      a += f(r).aliveTicks
    }
    return a > 0 ? (h * 1000) / a : 0
  }
  const dmg = (f: (r: Row) => ArmMetrics): number => rows.reduce((a, r) => a + f(r).damageTaken, 0)
  const overRef = (f: (r: Row) => ArmMetrics): number | null => {
    const xs = rows
      .filter((r) => f(r).collected && r.ref.ticks && r.ref.ticks > 0)
      .map((r) => f(r).ticks / r.ref.ticks!)
    return mean(xs)
  }
  const fails: Record<string, number> = {}
  for (const r of rows) {
    if (r.exec.collected) continue
    const f = classifyFail(r)
    fails[f] = (fails[f] ?? 0) + 1
  }
  return {
    tier,
    n,
    execCollected: execOk.length,
    humanCollected: humanOk.length,
    execWithin1x: within(1),
    execWithin15x: within(1.5),
    execMeanTicks: mean(execOk.map((r) => r.exec.ticks)),
    humanMeanTicks: mean(humanOk.map((r) => r.human.ticks)),
    ratioMedian: median(ratios),
    ratioMean: mean(ratios),
    execHitsPer1k: hits((r) => r.exec),
    humanHitsPer1k: hits((r) => r.human),
    execContactsPer1k: contacts((r) => r.exec),
    humanContactsPer1k: contacts((r) => r.human),
    execDamage: dmg((r) => r.exec),
    humanDamage: dmg((r) => r.human),
    execPathMean: mean(execOk.map((r) => r.exec.pathCells)),
    humanPathMean: mean(humanOk.map((r) => r.human.pathCells)),
    execOverRef: overRef((r) => r.exec),
    humanOverRef: overRef((r) => r.human),
    execWithinRef15: rows.filter(
      (r) =>
        r.exec.collected &&
        r.ref.steps !== null &&
        r.ref.steps >= 3 &&
        r.ref.ticks !== null &&
        r.exec.ticks <= 1.5 * r.ref.ticks,
    ).length,
    humanWithinRef15: rows.filter(
      (r) =>
        r.human.collected &&
        r.ref.steps !== null &&
        r.ref.steps >= 3 &&
        r.ref.ticks !== null &&
        r.human.ticks <= 1.5 * r.ref.ticks,
    ).length,
    /** 判据分母：`dist_BFS ≥ 3` 的场景数（plan §3 判据 2 的剔除规则）。 */
    refEligible: rows.filter((r) => r.ref.steps !== null && r.ref.steps >= 3).length,
    execStuckMean: mean(rows.map((r) => r.exec.stuckTicks)),
    execTankBlockedMean: mean(rows.map((r) => r.exec.tankBlockedTicks)),
    execSpawnBlockedMean: mean(rows.map((r) => r.exec.spawnBlockedTicks)),
    fails,
    failEndDist: median(rows.filter((r) => !r.exec.collected).map((r) => r.exec.endDist)),
  }
}

function fmt(x: number | null, d = 2): string {
  return x === null || !Number.isFinite(x) ? '—' : x.toFixed(d)
}

function pct(k: number, n: number): string {
  if (n === 0) return '—'
  const [lo, hi] = wilson(k, n)
  return `${((k / n) * 100).toFixed(1)}% [${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}]`
}

async function parentMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = pickFiles(args.catalog, args)
  if (files.length === 0) {
    console.log(`no scenarios under ${args.catalog}`)
    return
  }
  const workers = Math.max(1, Math.min(args.workers, files.length))
  const chunks = splitRoundRobin(files, workers)
  const started = Date.now()
  const procs = chunks.map((chunk) => {
    const cmd = [
      'bun',
      import.meta.path,
      '--worker',
      '--catalog',
      args.catalog,
      '--replays',
      args.replays,
      '--budget-mult',
      String(args.budgetMult),
      '--max-budget',
      String(args.maxBudget),
      '--replan',
      String(args.replanEvery),
      '--shoot-min',
      String(args.shootMin),
      '--lead-min',
      String(args.leadMin),
      '--cross-wait',
      args.crossWait ? '1' : '0',
    ]
    if (!args.turnFire) cmd.push('--no-turn-fire')
    if (args.turnFireRelease) cmd.push('--turn-fire-release')
    if (!args.threatAvoid) cmd.push('--no-threat')
    cmd.push('--lane-penalty', String(args.lanePenalty), '--lane-cells', String(args.laneCells))
    if (args.threatHold) cmd.push('--threat-hold')
    if (!args.threatStep) cmd.push('--no-threat-step')
    if (args.stopFire) cmd.push('--stop-fire')
    if (!args.holdFire) cmd.push('--no-hold-fire')
    if (!args.turnDefer) cmd.push('--no-turn-defer')
    if (args.holdFireSafe) cmd.push('--hf-safe')
    if (args.holdFireSlackExit) cmd.push('--hf-slack-exit')
    if (args.holdFireOpen) cmd.push('--hf-open')
    if (!args.fireStep) cmd.push('--no-fire-step')
    if (!args.fireStepToward) cmd.push('--fire-step-back')
    if (args.laneStep) cmd.push('--lane-step')
    if (args.laneWait) cmd.push('--lane-wait')
    if (args.coverStop) cmd.push('--cover-stop')
    if (args.coverRoute) cmd.push('--cover-route')
    if (args.coverBonus > 0) cmd.push('--cover-bonus', String(args.coverBonus))
    if (args.laneTiming) cmd.push('--lane-timing')
    if (args.routeClear) cmd.push('--route-clear')
    if (args.opfireLateral > 0) cmd.push('--opfire-lateral', String(args.opfireLateral))
    if (args.threatWindow > 0) cmd.push('--threat-window', String(args.threatWindow))
    if (!args.fireRoute) cmd.push('--no-fire-route')
    if (!args.slackCombat) cmd.push('--no-slack-combat')
    if (args.breachFire) cmd.push('--breach-fire')
    if (args.dodge) cmd.push('--dodge')
    if (args.trace) cmd.push('--trace')
    const proc = Bun.spawn({
      cmd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      windowsHide: true,
    })
    proc.stdin.write(chunk.join('\n') + '\n')
    proc.stdin.end()
    return proc
  })
  const texts = await Promise.all(procs.map((p) => new Response(p.stdout).text()))
  const codes = await Promise.all(procs.map((p) => p.exited))
  const rows: Row[] = []
  const errors: string[] = []
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const o = JSON.parse(line) as Row & { error?: string }
        if (o.error) errors.push(`${o.id}: ${o.error}`)
        else rows.push(o)
      } catch {
        // 噪声行
      }
    }
  }
  const elapsed = (Date.now() - started) / 1000
  if (rows.length < files.length) {
    console.log(
      `warning: ${files.length - rows.length}/${files.length} scenarios missing (exit ${codes.join(',')})`,
    )
  }
  // ---- 自检：人类臂必须逐场景复现人类预算
  const humanOk = rows.filter((r) => r.human.collected)
  const exact = rows.filter((r) => r.human.collected && r.human.ticks === r.humanBudget)
  const offBy = rows
    .filter((r) => r.human.collected && r.human.ticks !== r.humanBudget)
    .map((r) => ({ id: r.id, got: r.human.ticks, want: r.humanBudget }))

  const tiers = [...new Set(rows.map((r) => r.tier))].sort()
  const views = tiers.map((t) =>
    view(
      t,
      rows.filter((r) => r.tier === t),
    ),
  )
  const all = view('ALL', rows)

  mkdirSync(args.out, { recursive: true })
  writeFileSync(
    join(args.out, 'rows.ndjson'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )
  writeFileSync(
    join(args.out, 'report.json'),
    JSON.stringify(
      {
        catalog: args.catalog,
        files: files.length,
        rows: rows.length,
        workers,
        elapsedSec: elapsed,
        dodge: args.dodge,
        budgetMult: args.budgetMult,
        selfCheck: {
          humanCollected: humanOk.length,
          exactTicks: exact.length,
          offBy: offBy.slice(0, 20),
        },
        tiers: views,
        all,
        errors,
      },
      null,
      2,
    ),
    'utf8',
  )

  const md: string[] = []
  md.push('# pickup 执行器 vs 人类 — 配对差距')
  md.push('')
  md.push(
    `目录 \`${args.catalog}\` · ${rows.length} 场景 / ${files.length} 文件 · ${workers} workers · ${elapsed.toFixed(1)}s · dodge=${args.dodge} · 执行器预算 = 人类 × ${args.budgetMult}（封顶 ${args.maxBudget}）`,
  )
  md.push('')
  md.push('## 自检：人类臂复现')
  md.push('')
  md.push(
    `- 人类臂完成 **${humanOk.length}/${rows.length}**；其中耗时与人类预算**逐拍相等** ${exact.length}/${humanOk.length}` +
      (offBy.length
        ? `（不等 ${offBy.length} 例：${offBy
            .slice(0, 5)
            .map((o) => `${o.id} got ${o.got} want ${o.want}`)
            .join(' · ')}）`
        : ''),
  )
  md.push(
    `- 判据：道具消失那一拍，玩家 2×2 足迹是否与道具矩形相交（引擎同款）；不相交记 \`expired\`（道具 20s 过期），不再算拾取。`,
  )
  md.push('')
  md.push('## 主表（按档位）')
  md.push('')
  md.push(
    '| tier | n | 执行器完成 | 人类完成 | ≤1× | ≤1.5× | ≤1.5×tBFS | 执行器拍 | 人类拍 | 配对耗时比(中位/均值) | 受击/1k 执行器 vs 人类 | 走格 执行器 vs 人类 | 耗时/参考 执行器 vs 人类 | 卡住拍(被坦克挡) | 失败 |',
  )
  md.push('|---|---:|---|---:|---:|---:|---:|---:|---:|---|---|---|---|---:|---|')
  const rowLine = (v: TierView): string =>
    `| ${v.tier} | ${v.n} | ${pct(v.execCollected, v.n)} | ${pct(v.humanCollected, v.n)} | ${pct(
      v.execWithin1x,
      v.n,
    )} | ${pct(v.execWithin15x, v.n)} | ${pct(v.execWithinRef15, v.refEligible)} (n=${v.refEligible}) | ${fmt(
      v.execMeanTicks,
      1,
    )} | ${fmt(v.humanMeanTicks, 1)} | ${fmt(v.ratioMedian)} / ${fmt(v.ratioMean)} | ${fmt(
      v.execHitsPer1k,
      2,
    )} vs ${fmt(v.humanHitsPer1k, 2)} | ${fmt(v.execPathMean, 1)} vs ${fmt(
      v.humanPathMean,
      1,
    )} | ${fmt(v.execOverRef, 2)} vs ${fmt(v.humanOverRef, 2)} | ${fmt(
      v.execStuckMean,
      1,
    )} (${fmt(v.execTankBlockedMean, 1)}/${fmt(v.execSpawnBlockedMean, 1)}) | ${
      Object.entries(v.fails)
        .map(([k, c]) => `${k} ${c}`)
        .join(' · ') || '—'
    } |`
  for (const v of views) md.push(rowLine(v))
  md.push(rowLine(all))
  md.push('')
  md.push('> `≤1×` / `≤1.5×` = 执行器在人类预算的 1 倍 / 1.5 倍内完成（plan §3 判据 2 的切片）。')
  md.push('> `配对耗时比` 只统计两臂都完成的场景（同一快照同一目标）；`>1` = 执行器比人类慢。')
  md.push(
    '> `耗时/参考` = 完成拍 / `t_BFS`（引擎 `findPath` 最短步数 × 该玩家 `CELL/speed` + 路径砖格 × `fireCooldown`）。',
  )
  md.push(
    '> `失败时离目标` = 未完成场景结束时离道具的曼哈顿格数中位数（99 = 目标在跑之前就消失了）。',
  )
  md.push('')
  md.push(
    `**受击口径**：\`hitsTaken\` 只数 \`player_hit\`（致死/星盾），非致死扣血在 \`damageEvents\`/\`damageTaken\`。` +
      `总接触/1k 存活拍：执行器 **${fmt(all.execContactsPer1k, 2)}** vs 人类 ${fmt(all.humanContactsPer1k, 2)}；` +
      `damageTaken 合计 执行器 ${all.execDamage.toFixed(0)} vs 人类 ${all.humanDamage.toFixed(0)}；` +
      `死亡 执行器 ${rows.filter((r) => r.exec.dead).length} / 人类 ${rows.filter((r) => r.human.dead).length}。`,
  )

  // ---- 失败归因细分
  const failRows = rows.filter((r) => !r.exec.collected)
  if (failRows.length) {
    md.push('')
    md.push('## 失败归因')
    md.push('')
    const nearMiss = failRows.filter((r) => r.exec.endDist <= 2).length
    const midMiss = failRows.filter((r) => r.exec.endDist > 2 && r.exec.endDist <= 6).length
    const farMiss = failRows.filter((r) => r.exec.endDist > 6).length
    md.push(
      `- 共 ${failRows.length} 例未完成：距目标 ≤2 格 **${nearMiss}** · 3–6 格 **${midMiss}** · >6 格 **${farMiss}**`,
    )
    const exp = failRows.filter((r) => r.exec.expired).length
    if (exp)
      md.push(
        `- \`expired\` ${exp} 例（道具 20s 到期消失，执行器还没到）：这些场景人类预算中位数 ${fmt(
          median(failRows.filter((r) => r.exec.expired).map((r) => r.humanBudget)),
          0,
        )} 拍，快照时道具剩余寿命中位数 ${fmt(
          median(failRows.filter((r) => r.exec.expired).map((r) => r.lifeRemain)),
          0,
        )} 拍。`,
      )
    const stuck = failRows.filter((r) => r.exec.stuckTicks > r.humanBudget * 0.5).length
    if (stuck) md.push(`- 卡住（>50% 预算没换格）${stuck} 例。`)
    const unreach = failRows.filter((r) => r.ctl.unreachable > 0).length
    if (unreach) md.push(`- 执行器报 \`unreachable\` ${unreach} 例。`)
    md.push('')
    md.push(
      '| 场景 | tier | 人类拍 | 执行器拍 | 归类 | 最近 | 结束距离 | 卡住(被坦克/生成中) | 反转 | 受击 | 走格 | 参考格 | 参考拍 |',
    )
    md.push('|---|---|---:|---:|---|---:|---:|---|---:|---:|---:|---:|---:|')
    for (const r of failRows
      .slice()
      .sort((a, b) => a.exec.endDist - b.exec.endDist)
      .slice(0, 30)) {
      md.push(
        `| ${r.id} | ${r.tier} | ${r.humanBudget} | ${r.exec.ticks} | ${classifyFail(r)} | ${r.exec.minDist} | ${r.exec.endDist} | ${r.exec.stuckTicks} (${r.exec.tankBlockedTicks}/${r.exec.spawnBlockedTicks}) | ${r.exec.dirFlips} | ${r.exec.hitsTaken} | ${r.exec.pathCells} | ${r.ref.steps ?? '—'} | ${fmt(r.ref.ticks, 0)} |`,
      )
    }
  }
  md.push('')
  const text = md.join('\n')
  writeFileSync(join(args.out, 'report.md'), text, 'utf8')
  console.log(text)
  if (errors.length) {
    console.log(`\n${errors.length} 个场景报错（前 5）：`)
    for (const e of errors.slice(0, 5)) console.log('  ' + e)
  }
}

if (parseArgs(process.argv.slice(2)).worker) {
  await workerMain()
} else {
  await parentMain()
}

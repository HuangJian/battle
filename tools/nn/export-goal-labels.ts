/**
 * export-goal-labels.ts — P0：human replay → multi-goal labels + manifest。
 *
 * 口径（plan/spatial-goal-set-policy.plan.md §5.1）：
 *   · 开局从 initialSnapshot 断言；胜负以重放终局为主，metadata.killCount 只作交叉校验；
 *   · target 全部是决策拍快照；ATTACK 用 entity slot + matchKey（不依赖持久 id）；
 *   · CARVE 只认玩家炮火归因；NAVIGATE t+30 路点并做 3/5/7 敏感性；
 *   · 输出 raw + stage-equal 边际、同 type 多目标、A1 失配/漂移、A3 序代理、噪声代理。
 *
 * 用法：
 *   bun tools/nn/export-goal-labels.ts [ndjson] --out <dir> [--k 10] [--horizon 120] [--limit N]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { BASE_POS, CELL } from '../../src/constants'
import { ReplayInput } from '../../src/replay/ReplayInput'
import { parseReplayFile } from '../../src/replay/file'
import { unpackFrames } from '../../src/replay/pack'
import { restoreWorld } from '../../src/snapshot/WorldSerializer'
import { sampleBasePressure } from '../../src/nn/danger-metrics'
import { writeNpy } from '../../src/nn/npy'
import { ObsEncoder, OBS_CHANNELS, BOARD, SCALAR_DIM } from '../../src/nn/obs-encoder'
import {
  GOAL_SLOTS,
  GOAL_TARGET_KIND,
  GOAL_TYPE,
  GOAL_TYPE_NAMES,
  canonicalRank,
  legalVertexIndex,
  packMatchKey,
  type GoalToken,
} from '../../src/ai/rule/goal-set'
import type { PowerUpType, Tank } from '../../src/types'

const DEFAULT_FILE = resolve(import.meta.dir, '../../nn-demo/human-classic35-hard-x80.ndjson')
const DEFAULT_OUT = 'tmp/goal-labels'
const DEFEND_RADIUS = 6
const PRESSURE_GATE = 0.12
const HARD_STAGES = new Set([11, 23, 27, 33, 34])

interface Args {
  file: string
  out: string
  k: number
  horizon: number
  limit: number
  obs: boolean
}

function parseArgs(): Args {
  const argv = process.argv.slice(2)
  let file = DEFAULT_FILE
  let out = DEFAULT_OUT
  let k = 10
  let horizon = 120
  let limit = 0
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out') out = argv[++i] ?? out
    else if (a === '--k') k = Math.max(1, Number(argv[++i] ?? k))
    else if (a === '--horizon') horizon = Math.max(1, Number(argv[++i] ?? horizon))
    else if (a === '--limit') limit = Math.max(0, Number(argv[++i] ?? limit))
    else if (a === '--obs') continue
    else if (!a.startsWith('--')) file = a
  }
  return { file, out, k, horizon, limit, obs: process.argv.includes('--obs') }
}

interface EnemySnap {
  id: number
  col: number
  row: number
  cell26: number
  tier: number
  bonus: boolean
  kind: string
  matchKey: number
}

interface PowerUpSnap {
  id: number
  col: number
  row: number
  type: PowerUpType
}

interface Decision {
  game: number
  stage: number
  stageName: string
  tick: number
  playerCol: number
  playerRow: number
  playerAlive: boolean
  playerLevel: number
  lives: number
  basePressure: number
  enemies: EnemySnap[]
  powerups: PowerUpSnap[]
}

interface KillEvent {
  tick: number
  tankId: number
  col: number
  row: number
  tier: number
  bonus: boolean
  kind: string
}

interface PickupEvent {
  tick: number
  powerupId: number
  col: number
  row: number
  type: PowerUpType
}

interface BrickEvent {
  tick: number
  col: number
  row: number
  player: boolean
}

interface LabelGoal {
  token: GoalToken
  targetCol: number
  targetRow: number
  urgency: number
  killTick?: number
  attackTargetId?: number
}

interface GameResult {
  game: number
  stage: number
  stageName: string
  seed: number
  ticks: number
  win: boolean
  outcome: string
  baseDestroyed: boolean
  lives: number
  killCount: number
  enemiesTotal: number
  initialLives: number
  initialLevel: number
  initialEnemiesTotal: number
  fireRate: number
  guard: number
  frenzy: number
}

const TIER: Record<string, number> = {
  none: 0,
  rookie: 1,
  soldier: 2,
  veteran: 3,
  commander: 4,
}

function cellOf(x: number, y: number, w: number, h: number): { col: number; row: number } {
  return { col: Math.floor((x + w / 2) / CELL), row: Math.floor((y + h / 2) / CELL) }
}

function manhattan(a: { col: number; row: number }, b: { col: number; row: number }): number {
  return Math.abs(a.col - b.col) + Math.abs(a.row - b.row)
}

function inRing(cell: { col: number; row: number }): boolean {
  const bc = BASE_POS.col + 1
  const br = BASE_POS.row + 1
  return Math.max(Math.abs(cell.col - bc), Math.abs(cell.row - br)) <= DEFEND_RADIUS
}

function enemySnapshot(tank: Tank): EnemySnap {
  const cell = cellOf(tank.x, tank.y, tank.w, tank.h)
  const tier = TIER[tank.aiState?.level ?? 'none'] ?? 0
  const bonus = !!tank.bonus
  const cell26 = cell.row * 26 + cell.col
  return {
    id: tank.id,
    col: cell.col,
    row: cell.row,
    cell26,
    tier,
    bonus,
    kind: tank.kind,
    matchKey: packMatchKey(tier, bonus, cell26),
  }
}

function sortedEnemySnaps(world: World, player: Tank | null): EnemySnap[] {
  const px = player ? player.x + player.w / 2 : 0
  const py = player ? player.y + player.h / 2 : 0
  const enemies: Tank[] = []
  for (const t of world.tanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    enemies.push(t)
  }
  if (enemies.length > 1) {
    enemies.sort((a, b) => {
      const ax = a.x + a.w / 2 - px
      const ay = a.y + a.h / 2 - py
      const bx = b.x + b.w / 2 - px
      const by = b.y + b.h / 2 - py
      return ax * ax + ay * ay - (bx * bx + by * by) || a.id - b.id
    })
  }
  return enemies.slice(0, 4).map(enemySnapshot)
}

function powerUpSnaps(world: World): PowerUpSnap[] {
  const out: PowerUpSnap[] = []
  for (const pu of world.powerUps) {
    if (!pu.alive) continue
    const cell = cellOf(pu.x, pu.y, pu.w, pu.h)
    out.push({ id: pu.id, col: cell.col, row: cell.row, type: pu.type })
  }
  return out
}

function playerBulletCells(world: World): Array<{ col: number; row: number }> {
  const out: Array<{ col: number; row: number }> = []
  for (const b of world.bullets) {
    if (!b.alive || !b.isPlayer) continue
    out.push(cellOf(b.x, b.y, b.w, b.h))
  }
  return out
}

function livePowerUps(world: World): Map<number, PowerUpSnap> {
  const map = new Map<number, PowerUpSnap>()
  for (const pu of world.powerUps) {
    if (!pu.alive) continue
    const cell = cellOf(pu.x, pu.y, pu.w, pu.h)
    map.set(pu.id, { id: pu.id, col: cell.col, row: cell.row, type: pu.type })
  }
  return map
}

function gridBrickMask(world: World): Uint8Array {
  const grid = world.tileMap.grid
  const mask = new Uint8Array(26 * 26)
  for (let r = 0; r < 26; r++) {
    const row = grid[r]
    for (let c = 0; c < 26; c++) mask[r * 26 + c] = row[c] === 'brick' ? 1 : 0
  }
  return mask
}

function updateBrickMask(
  world: World,
  prev: Uint8Array,
  tick: number,
  bullets: Array<{ col: number; row: number }>,
  out: BrickEvent[],
): Uint8Array {
  const grid = world.tileMap.grid
  const next = new Uint8Array(26 * 26)
  for (let r = 0; r < 26; r++) {
    const row = grid[r]
    for (let c = 0; c < 26; c++) {
      const isBrick = row[c] === 'brick' ? 1 : 0
      next[r * 26 + c] = isBrick
      if (prev[r * 26 + c] === 1 && isBrick === 0) {
        const player = bullets.some((b) => manhattan(b, { col: c, row: r }) <= 1)
        out.push({ tick, col: c, row: r, player })
      }
    }
  }
  return next
}

function windowEvents<T extends { tick: number }>(events: T[], start: number, end: number): T[] {
  // events are in tick order; binary search first tick > start.
  let lo = 0
  let hi = events.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (events[mid].tick <= start) lo = mid + 1
    else hi = mid
  }
  const out: T[] = []
  for (let i = lo; i < events.length && events[i].tick <= end; i++) out.push(events[i])
  return out
}

function runGame(
  text: string,
  game: number,
  k: number,
  captureObs: boolean,
): {
  result: GameResult | null
  decisions: Decision[]
  kills: KillEvent[]
  pickups: PickupEvent[]
  bricks: BrickEvent[]
  playerTicks: Int16Array
  inRingTicks: Uint8Array
  enemyTicks: EnemySnap[][]
  obs?: Uint8Array[]
  scalars?: Float32Array[]
  error?: string
} {
  const parsed = parseReplayFile(text)
  if ('error' in parsed) {
    return {
      result: null,
      decisions: [],
      kills: [],
      pickups: [],
      bricks: [],
      playerTicks: new Int16Array(0),
      inRingTicks: new Uint8Array(0),
      enemyTicks: [],
      error: `parse: ${parsed.error}`,
    }
  }
  const replay = parsed.replay
  const meta = replay.metadata
  const world = new World()
  world.rng.reseed(replay.seed)
  const dkey = meta.difficulty || 'classic'
  world.difficultyKey = dkey
  world.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']
  world.rules = RULES[dkey] ?? DEFAULT_RULES
  const stage = STAGES[meta.stage] ?? STAGES[0]
  world.loadStageData(stage, 0)
  restoreWorld(world, replay.initialSnapshot)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input = input
  sim.input2 = input.input2 ?? null
  world.state = 'playing'
  const frames1 = unpackFrames(replay.frames)?.p1 ?? []

  const snapshot = replay.initialSnapshot as {
    lives?: number
    playerLevel?: number
    enemiesTotal?: number
  }
  const initialLives = snapshot.lives ?? -1
  const initialLevel = snapshot.playerLevel ?? -1
  const initialEnemiesTotal = snapshot.enemiesTotal ?? -1
  if (initialLives !== 3 || initialLevel !== 0 || initialEnemiesTotal !== 20) {
    return {
      result: null,
      decisions: [],
      kills: [],
      pickups: [],
      bricks: [],
      playerTicks: new Int16Array(0),
      inRingTicks: new Uint8Array(0),
      enemyTicks: [],
      error: `initialSnapshot mismatch: lives=${initialLives} level=${initialLevel} enemies=${initialEnemiesTotal}`,
    }
  }

  const frames = replay.totalTicks + 11
  const playerTicks = new Int16Array(frames).fill(-1)
  const inRingTicks = new Uint8Array(frames)
  const enemyTicks: EnemySnap[][] = Array.from({ length: frames }, () => [])
  const decisions: Decision[] = []
  const decisionObs: Uint8Array[] = []
  const decisionScalars: Float32Array[] = []
  const encoder = captureObs ? new ObsEncoder() : null
  const kills: KillEvent[] = []
  const pickups: PickupEvent[] = []
  const bricks: BrickEvent[] = []
  let prevBricks = gridBrickMask(world)
  const bulletRing: Array<Array<{ col: number; row: number }>> = []
  let prevPus = livePowerUps(world)
  let fire = 0
  let guard = 0
  let frenzy = 0
  let t = 0
  let outcome = 'timeout'

  while (!input.isFinished && t < replay.totalTicks + 10) {
    const p = world.player
    const playerCell = p && p.alive ? cellOf(p.x, p.y, p.w, p.h) : null
    if (playerCell) playerTicks[t] = playerCell.row * 26 + playerCell.col
    if (playerCell) inRingTicks[t] = inRing(playerCell) ? 1 : 0
    enemyTicks[t] = sortedEnemySnaps(world, p)
    if (t % k === 0) {
      if (encoder) {
        encoder.encode(world)
        decisionObs.push(encoder.obs.slice())
        decisionScalars.push(encoder.scalars.slice())
      }
      decisions.push({
        game,
        stage: meta.stage,
        stageName: meta.stageName,
        tick: t,
        playerCol: playerCell?.col ?? -1,
        playerRow: playerCell?.row ?? -1,
        playerAlive: !!playerCell,
        playerLevel: world.playerLevel,
        lives: world.lives,
        basePressure: sampleBasePressure(world, true),
        enemies: enemyTicks[t],
        powerups: powerUpSnaps(world),
      })
    }

    const frame = frames1[t]
    if (frame) {
      if (frame.firing) fire++
      if (frame.guard) guard++
      if (frame.frenzy) frenzy++
    }

    const preBullets = playerBulletCells(world)
    bulletRing.push(preBullets)
    if (bulletRing.length > 4) bulletRing.shift()

    sim.tick()
    input.advance()

    for (const e of world.consumeEvents()) {
      if (e.type === 'tank_destroyed' && e.by === 'player') {
        const tank = e.tank
        const cell = cellOf(tank.x, tank.y, tank.w, tank.h)
        kills.push({
          tick: t,
          tankId: tank.id,
          col: cell.col,
          row: cell.row,
          tier: TIER[tank.aiState?.level ?? 'none'] ?? 0,
          bonus: !!tank.bonus,
          kind: tank.kind,
        })
      } else if (e.type === 'powerup_collected') {
        const live = livePowerUps(world)
        let chosen: PowerUpSnap | null = null
        for (const [id, pu] of prevPus) {
          if (live.has(id)) continue
          chosen = pu
          break
        }
        pickups.push({
          tick: t,
          powerupId: chosen?.id ?? -1,
          col: chosen?.col ?? -1,
          row: chosen?.row ?? -1,
          type: e.powerUp,
        })
      }
    }

    const allBullets = bulletRing.flat()
    prevBricks = updateBrickMask(world, prevBricks, t, allBullets, bricks)
    prevPus = livePowerUps(world)
    t++

    const st: string = world.state
    if (st === 'stageclear' || st === 'victory' || st === 'gameover') {
      outcome =
        st === 'gameover'
          ? world.tileMap.isBaseDestroyed()
            ? 'base_destroyed'
            : 'lives_exhausted'
          : 'stage_clear'
      break
    }
  }

  const win = outcome === 'stage_clear'
  const killCount = world.killCount
  const enemiesTotal = world.enemiesTotal
  const result: GameResult = {
    game,
    stage: meta.stage,
    stageName: meta.stageName,
    seed: replay.seed,
    ticks: t,
    win,
    outcome,
    baseDestroyed: world.tileMap.isBaseDestroyed(),
    lives: world.lives,
    killCount,
    enemiesTotal,
    initialLives,
    initialLevel,
    initialEnemiesTotal,
    fireRate: t > 0 ? fire / t : 0,
    guard,
    frenzy,
  }
  return {
    result,
    decisions,
    kills,
    pickups,
    bricks,
    playerTicks,
    inRingTicks,
    enemyTicks,
    obs: decisionObs,
    scalars: decisionScalars,
  }
}

function makeToken(
  type: (typeof GOAL_TYPE)[keyof typeof GOAL_TYPE],
  targetKind: (typeof GOAL_TARGET_KIND)[keyof typeof GOAL_TARGET_KIND],
  cell: number,
  slot: number,
  matchKey: number,
  valid: boolean,
): GoalToken {
  return { type, targetKind, cell, slot, matchKey, valid }
}

function goalTypeName(type: number): string {
  return GOAL_TYPE_NAMES[type] ?? 'NONE'
}

function summarize(decisions: Decision[], results: GameResult[]): Record<string, unknown> {
  const total = decisions.length
  const typeCount = Array.from({ length: 7 }, () => 0)
  const typeTokens = Array.from({ length: 7 }, () => 0)
  const co = new Map<string, number>()
  const stageTotals = new Map<number, { n: number; types: number[] }>()
  const sameType = { attack2: 0, pickup2: 0, carve2: 0 }
  let truncations = 0
  let unknownAttack = 0
  let unknownPickup = 0
  let a1Ok = 0
  let a1Drift = 0
  let a1Lost = 0
  let a1NoTime = 0
  let a3Total = 0
  let a3Violations = 0
  let nav3 = 0
  let nav5 = 0
  let nav7 = 0
  let noiseFlip = 0
  let noiseTotal = 0
  const soft = { defend: 0, attack: 0, pickup: 0, carve: 0, navigate: 0 }
  const noiseMap = new Map<string, Map<string, number>>()
  const lossStages = new Map<number, number>()

  for (const r of results) if (!r.win) lossStages.set(r.stage, (lossStages.get(r.stage) ?? 0) + 1)

  for (let i = 0; i < decisions.length; i++) {
    const d = decisions[i]
    const goals = (d as Decision & { goals?: LabelGoal[] }).goals ?? []
    const active = new Set<number>()
    for (const g of goals) {
      typeTokens[g.token.type]++
      if (g.token.valid) active.add(g.token.type)
    }
    for (const t of active) typeCount[t]++
    const stage = stageTotals.get(d.stage) ?? { n: 0, types: Array.from({ length: 7 }, () => 0) }
    stage.n++
    for (const t of active) stage.types[t]++
    stageTotals.set(d.stage, stage)
    const arr = [...active].sort((a, b) => a - b)
    for (let a = 0; a < arr.length; a++) {
      for (let b = a + 1; b < arr.length; b++) {
        const key = `${goalTypeName(arr[a])}+${goalTypeName(arr[b])}`
        co.set(key, (co.get(key) ?? 0) + 1)
      }
    }
    if (goals.length > GOAL_SLOTS) truncations++
    const attacks = goals.filter((g) => g.token.type === GOAL_TYPE.ATTACK).length
    const pickups = goals.filter((g) => g.token.type === GOAL_TYPE.PICKUP).length
    const carves = goals.filter((g) => g.token.type === GOAL_TYPE.CARVE).length
    if (attacks >= 2) sameType.attack2++
    if (pickups >= 2) sameType.pickup2++
    if (carves >= 2) sameType.carve2++
    const softRec = (
      d as Decision & {
        soft?: { defend: number; attack: number; pickup: number; carve: number; navigate: number }
      }
    ).soft
    if (softRec) {
      soft.defend += softRec.defend
      soft.attack += softRec.attack
      soft.pickup += softRec.pickup
      soft.carve += softRec.carve
      soft.navigate += softRec.navigate
    }
    const a1 = (
      d as Decision & { a1?: { ok: number; drift: number; lost: number; noTime: number } }
    ).a1
    if (a1) {
      a1Ok += a1.ok
      a1Drift += a1.drift
      a1Lost += a1.lost
      a1NoTime += a1.noTime
    }
    const a3 = (d as Decision & { a3?: { total: number; violations: number } }).a3
    if (a3) {
      a3Total += a3.total
      a3Violations += a3.violations
    }
    const navDisp = (d as Decision & { navDisp?: number }).navDisp ?? 0
    if (navDisp >= 3) nav3++
    if (navDisp >= 5) nav5++
    if (navDisp >= 7) nav7++
    const sig = (d as Decision & { noiseSig?: string }).noiseSig
    const lsig = (d as Decision & { labelSig?: string }).labelSig
    if (sig && lsig) {
      const m = noiseMap.get(sig) ?? new Map<string, number>()
      m.set(lsig, (m.get(lsig) ?? 0) + 1)
      noiseMap.set(sig, m)
    }
    for (const g of goals) {
      if (g.token.type === GOAL_TYPE.ATTACK && !g.token.valid) unknownAttack++
      if (g.token.type === GOAL_TYPE.PICKUP && !g.token.valid) unknownPickup++
    }
  }

  for (const m of noiseMap.values()) {
    let n = 0
    let max = 0
    for (const v of m.values()) {
      n += v
      if (v > max) max = v
    }
    if (n >= 2) {
      noiseTotal += n
      noiseFlip += n - max
    }
  }

  const rawMarginal: Record<string, number> = {}
  const stageEqualMarginal: Record<string, number> = {}
  for (let type = 1; type <= 5; type++) {
    rawMarginal[goalTypeName(type)] = total > 0 ? typeCount[type] / total : 0
    let sum = 0
    let nStages = 0
    for (let stage = 0; stage < 35; stage++) {
      const s = stageTotals.get(stage)
      if (!s || s.n === 0) continue
      sum += s.types[type] / s.n
      nStages++
    }
    stageEqualMarginal[goalTypeName(type)] = nStages > 0 ? sum / nStages : 0
  }
  const coTop = [...co.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
  const hardDecisions = decisions.filter((d) => HARD_STAGES.has(d.stage)).length
  return {
    decisions: total,
    typeCount: Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [goalTypeName(i), typeCount[i]]),
    ),
    typeTokens: Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [goalTypeName(i), typeTokens[i]]),
    ),
    rawMarginal,
    stageEqualMarginal,
    coOccurrenceTop: Object.fromEntries(coTop),
    sameTypeMulti: sameType,
    truncations,
    unknownAttack,
    unknownPickup,
    a1: { ok: a1Ok, drift: a1Drift, lost: a1Lost, noTime: a1NoTime },
    a3: { total: a3Total, violations: a3Violations },
    navigateSensitivity: { ge3: nav3, ge5: nav5, ge7: nav7 },
    noiseProxy: noiseTotal > 0 ? noiseFlip / noiseTotal : 0,
    noiseSamples: noiseTotal,
    softMean: soft,
    hardStageShare: total > 0 ? hardDecisions / total : 0,
    lossStages: Object.fromEntries(lossStages),
  }
}

function main(): void {
  const args = parseArgs()
  const lines = readFileSync(args.file, 'utf8').trim().split(/\r?\n/)
  const limit = args.limit > 0 ? Math.min(args.limit, lines.length) : lines.length
  const allDecisions: Decision[] = []
  const allObs: Uint8Array[] = []
  const allScalars: Float32Array[] = []
  const results: GameResult[] = []
  const errors: string[] = []

  for (let game = 0; game < limit; game++) {
    const out = runGame(lines[game], game, args.k, args.obs)
    if (out.error) {
      errors.push(`game=${game} ${out.error}`)
      continue
    }
    if (!out.result) continue
    results.push(out.result)
    if (out.obs && out.scalars) {
      allObs.push(...out.obs)
      allScalars.push(...out.scalars)
    }
    for (const d of out.decisions) {
      const end = Math.min(out.playerTicks.length - 1, d.tick + args.horizon)
      const kills = windowEvents(out.kills, d.tick, end)
      const pickups = windowEvents(out.pickups, d.tick, end)
      const bricks = windowEvents(out.bricks, d.tick, end).filter((b) => b.player)
      const goals: LabelGoal[] = []
      const player = d.playerAlive ? { col: d.playerCol, row: d.playerRow } : null
      let navDisp = 0

      for (const kill of kills) {
        const slotIdx = d.enemies.findIndex((e) => e.id === kill.tankId)
        if (slotIdx < 0) {
          goals.push({
            token: makeToken(GOAL_TYPE.ATTACK, GOAL_TARGET_KIND.ENTITY, -1, 0, 0, false),
            targetCol: kill.col,
            targetRow: kill.row,
            urgency: kill.tick - d.tick,
            killTick: kill.tick,
            attackTargetId: kill.tankId,
          })
          continue
        }
        const e = d.enemies[slotIdx]
        goals.push({
          token: makeToken(
            GOAL_TYPE.ATTACK,
            GOAL_TARGET_KIND.ENTITY,
            -1,
            slotIdx + 1,
            e.matchKey,
            true,
          ),
          targetCol: e.col,
          targetRow: e.row,
          urgency: kill.tick - d.tick,
          killTick: kill.tick,
          attackTargetId: kill.tankId,
        })
      }

      for (const pu of pickups) {
        const slot = d.powerups.find((p) => p.id === pu.powerupId)
        if (!slot) {
          // 决策拍没有这个道具：target 无法按决策拍快照给出 ⇒ unknown，不进 P1 正/负样本。
          goals.push({
            token: makeToken(GOAL_TYPE.PICKUP, GOAL_TARGET_KIND.CELL, -1, 0, 0, false),
            targetCol: pu.col,
            targetRow: pu.row,
            urgency: 999,
          })
          continue
        }
        const cell = legalVertexIndex(slot.col, slot.row)
        goals.push({
          token: makeToken(GOAL_TYPE.PICKUP, GOAL_TARGET_KIND.CELL, cell, 0, 0, cell >= 0),
          targetCol: slot.col,
          targetRow: slot.row,
          urgency: player ? manhattan(player, slot) : 999,
        })
      }

      for (const b of bricks) {
        const cell = legalVertexIndex(b.col, b.row)
        goals.push({
          token: makeToken(GOAL_TYPE.CARVE, GOAL_TARGET_KIND.CELL, cell, 0, 0, cell >= 0),
          targetCol: b.col,
          targetRow: b.row,
          urgency: player ? manhattan(player, b) : 999,
        })
      }

      if (d.basePressure > PRESSURE_GATE && player) {
        let lane: { col: number; row: number } | null = null
        for (let tick = d.tick; tick <= end; tick++) {
          const v = out.playerTicks[tick]
          if (v < 0) continue
          const cell = { col: v % 26, row: Math.floor(v / 26) }
          if (inRing(cell)) {
            lane = cell
            break
          }
        }
        if (lane) {
          const cell = legalVertexIndex(lane.col, lane.row)
          goals.push({
            token: makeToken(GOAL_TYPE.DEFEND, GOAL_TARGET_KIND.CELL, cell, 0, 0, cell >= 0),
            targetCol: lane.col,
            targetRow: lane.row,
            urgency: d.basePressure,
          })
        }
      }

      if (player) {
        const futureTick = Math.min(out.playerTicks.length - 1, d.tick + 30)
        const fv = out.playerTicks[futureTick]
        if (fv >= 0) {
          const future = { col: fv % 26, row: Math.floor(fv / 26) }
          const disp = manhattan(player, future)
          navDisp = disp
          if (disp >= 3) {
            const cell = legalVertexIndex(future.col, future.row)
            goals.push({
              token: makeToken(GOAL_TYPE.NAVIGATE, GOAL_TARGET_KIND.CELL, cell, 0, 0, cell >= 0),
              targetCol: future.col,
              targetRow: future.row,
              urgency: disp,
            })
          }
        }
      }

      goals.sort((a, b) => {
        const r = canonicalRank(a.token.type) - canonicalRank(b.token.type)
        if (r !== 0) return r
        if (a.urgency !== b.urgency) return b.urgency - a.urgency
        return a.targetCol - b.targetCol || a.targetRow - b.targetRow
      })
      const kept = goals.slice(0, GOAL_SLOTS)

      const a1 = { ok: 0, drift: 0, lost: 0, noTime: 0 }
      for (const g of kept) {
        if (g.token.type !== GOAL_TYPE.ATTACK || !g.token.valid || !g.attackTargetId) continue
        const killTick = g.killTick ?? d.tick
        if (killTick <= d.tick + 1) {
          a1.noTime++
          a1.ok++
          continue
        }
        let last = { col: g.targetCol, row: g.targetRow }
        let matchedId = g.attackTargetId
        let lost = false
        let mismatches = 0
        for (let tick = d.tick + 1; tick < killTick; tick++) {
          const live = out.enemyTicks[tick] ?? []
          let best: EnemySnap | null = null
          let bestDist = 99
          for (const e of live) {
            if (e.tier !== (g.token.matchKey & 7)) continue
            if (e.bonus !== (((g.token.matchKey >> 3) & 1) === 1)) continue
            const dist = manhattan(e, last)
            if (dist <= 2 && dist < bestDist) {
              best = e
              bestDist = dist
            }
          }
          if (!best) {
            mismatches++
            if (mismatches >= 3) {
              lost = true
              break
            }
            continue
          }
          mismatches = 0
          last = { col: best.col, row: best.row }
          matchedId = best.id
        }
        if (lost) a1.lost++
        else if (matchedId !== g.attackTargetId) a1.drift++
        else a1.ok++
      }

      const a3 = { total: 0, violations: 0 }
      if (player && kept.length >= 2) {
        const futureTick = Math.min(out.playerTicks.length - 1, d.tick + 30)
        const fv = out.playerTicks[futureTick]
        if (fv >= 0) {
          const hx = (fv % 26) - player.col
          const hy = Math.floor(fv / 26) - player.row
          const hLen = Math.hypot(hx, hy)
          if (hLen > 0) {
            const aligns: number[] = []
            for (const g of kept) {
              const gx = g.targetCol - player.col
              const gy = g.targetRow - player.row
              const gLen = Math.hypot(gx, gy)
              aligns.push(gLen > 0 ? (hx * gx + hy * gy) / (hLen * gLen) : -1)
            }
            a3.total++
            const top = aligns[0]
            const maxOther = Math.max(...aligns.slice(1))
            if (top + 0.05 < maxOther) a3.violations++
          }
        }
      }

      const soft = {
        defend: 0,
        attack: kills.length,
        pickup: pickups.length,
        carve: bricks.length,
        navigate: 0,
      }
      if (player) {
        const futureTick = Math.min(out.playerTicks.length - 1, d.tick + 30)
        const fv = out.playerTicks[futureTick]
        if (fv >= 0) soft.navigate = manhattan(player, { col: fv % 26, row: Math.floor(fv / 26) })
        if (d.basePressure > PRESSURE_GATE && end > d.tick) {
          let ring = 0
          for (let tick = d.tick; tick <= end; tick++) ring += out.inRingTicks[tick] ?? 0
          soft.defend = ring / (end - d.tick + 1)
        }
      }

      const noiseSig = [
        d.stage,
        Math.floor(d.tick / 50),
        d.playerCol,
        d.playerRow,
        d.enemies.map((e) => `${e.col},${e.row},${e.tier},${e.bonus ? 1 : 0}`).join('|'),
        Math.round(d.basePressure * 10),
      ].join(';')
      const labelSig = kept
        .map((g) => `${goalTypeName(g.token.type)}@${g.targetCol},${g.targetRow}`)
        .join('|')

      allDecisions.push({
        ...d,
        goals: kept,
        soft,
        a1,
        a3,
        noiseSig,
        labelSig,
        navDisp,
      } as Decision)
    }
  }

  const summary = summarize(allDecisions, results)
  const totalDecisions = allDecisions.length
  const n = totalDecisions
  const typeArr = new Uint8Array(n * GOAL_SLOTS)
  const kindArr = new Uint8Array(n * GOAL_SLOTS)
  const cellArr = new Uint16Array(n * GOAL_SLOTS)
  const slotArr = new Uint8Array(n * GOAL_SLOTS)
  const keyArr = new Uint16Array(n * GOAL_SLOTS)
  const validArr = new Uint8Array(n * GOAL_SLOTS)
  const softArr = new Float32Array(n * 5)
  for (let i = 0; i < n; i++) {
    const d = allDecisions[i] as Decision & {
      goals?: LabelGoal[]
      soft?: { defend: number; attack: number; pickup: number; carve: number; navigate: number }
    }
    const goals = d.goals ?? []
    for (let s = 0; s < GOAL_SLOTS; s++) {
      const g = goals[s]
      const o = i * GOAL_SLOTS + s
      typeArr[o] = g?.token.type ?? GOAL_TYPE.NONE
      kindArr[o] = g?.token.targetKind ?? GOAL_TARGET_KIND.NONE
      cellArr[o] = g?.token.cell ?? 0xffff
      slotArr[o] = g?.token.slot ?? 0
      keyArr[o] = g?.token.matchKey ?? 0
      validArr[o] = g?.token.valid ? 1 : 0
    }
    softArr[i * 5 + 0] = d.soft?.defend ?? 0
    softArr[i * 5 + 1] = d.soft?.attack ?? 0
    softArr[i * 5 + 2] = d.soft?.pickup ?? 0
    softArr[i * 5 + 3] = d.soft?.carve ?? 0
    softArr[i * 5 + 4] = d.soft?.navigate ?? 0
  }

  mkdirSync(args.out, { recursive: true })
  writeNpy(`${args.out}/goal_type.npy`, typeArr, [n, GOAL_SLOTS], 'u1')
  writeNpy(`${args.out}/goal_target_kind.npy`, kindArr, [n, GOAL_SLOTS], 'u1')
  writeNpy(`${args.out}/goal_cell.npy`, cellArr, [n, GOAL_SLOTS], 'u2')
  writeNpy(`${args.out}/goal_slot.npy`, slotArr, [n, GOAL_SLOTS], 'u1')
  writeNpy(`${args.out}/goal_match_key.npy`, keyArr, [n, GOAL_SLOTS], 'u2')
  writeNpy(`${args.out}/goal_valid.npy`, validArr, [n, GOAL_SLOTS], 'u1')
  writeNpy(`${args.out}/goal_soft.npy`, softArr, [n, 5], 'f4')

  if (args.obs) {
    if (allObs.length !== n || allScalars.length !== n) {
      throw new Error(
        `obs/scalars count mismatch: obs=${allObs.length} scalars=${allScalars.length} labels=${n}`,
      )
    }
    const obs = new Uint8Array(n * OBS_CHANNELS * BOARD * BOARD)
    const scalars = new Float32Array(n * SCALAR_DIM)
    for (let i = 0; i < n; i++) {
      obs.set(allObs[i]!, i * OBS_CHANNELS * BOARD * BOARD)
      scalars.set(allScalars[i]!, i * SCALAR_DIM)
    }
    writeNpy(`${args.out}/obs.npy`, obs, [n, OBS_CHANNELS, BOARD, BOARD], 'u1')
    writeNpy(`${args.out}/scalars.npy`, scalars, [n, SCALAR_DIM], 'f4')
  }

  const manifest = {
    file: args.file,
    k: args.k,
    horizon: args.horizon,
    games: results.length,
    wins: results.filter((r) => r.win).length,
    losses: results.filter((r) => !r.win).length,
    errors,
    summary,
    gamesDetail: results,
  }
  writeFileSync(`${args.out}/manifest.json`, JSON.stringify(manifest, null, 2))
  writeFileSync(
    `${args.out}/goals.jsonl`,
    allDecisions
      .map((d) => {
        const x = d as Decision & {
          goals?: LabelGoal[]
          soft?: unknown
          a1?: unknown
          a3?: unknown
          noiseSig?: string
          labelSig?: string
        }
        return JSON.stringify({
          game: x.game,
          stage: x.stage,
          tick: x.tick,
          playerCol: x.playerCol,
          playerRow: x.playerRow,
          basePressure: x.basePressure,
          goals: (x.goals ?? []).map((g) => ({
            type: g.token.type,
            typeName: goalTypeName(g.token.type),
            targetKind: g.token.targetKind,
            cell: g.token.cell,
            slot: g.token.slot,
            matchKey: g.token.matchKey,
            valid: g.token.valid,
            targetCol: g.targetCol,
            targetRow: g.targetRow,
          })),
          soft: x.soft,
          a1: x.a1,
          a3: x.a3,
        })
      })
      .join('\n'),
  )

  const report = [
    '# P0 goal-label report',
    '',
    `file: ${args.file}`,
    `games: ${results.length}  wins: ${results.filter((r) => r.win).length}  losses: ${results.filter((r) => !r.win).length}`,
    `decisions: ${totalDecisions}  errors: ${errors.length}`,
    '',
    '## marginals (raw / stage-equal)',
    ...Object.keys((summary as { rawMarginal: Record<string, number> }).rawMarginal).map(
      (k) =>
        `- ${k}: raw=${((summary as { rawMarginal: Record<string, number> }).rawMarginal[k] * 100).toFixed(2)}%  stage-equal=${((summary as { stageEqualMarginal: Record<string, number> }).stageEqualMarginal[k] * 100).toFixed(2)}%`,
    ),
    '',
    '## quality',
    `- hardStageShare: ${((summary as { hardStageShare: number }).hardStageShare * 100).toFixed(2)}%`,
    `- truncations: ${(summary as { truncations: number }).truncations}`,
    `- unknownAttack: ${(summary as { unknownAttack: number }).unknownAttack}`,
    `- unknownPickup: ${(summary as { unknownPickup: number }).unknownPickup}`,
    `- A1 ok/drift/lost/noTime: ${JSON.stringify((summary as { a1: unknown }).a1)}`,
    `- A3 violations/total: ${JSON.stringify((summary as { a3: unknown }).a3)}`,
    `- noiseProxy: ${(summary as { noiseProxy: number }).noiseProxy.toFixed(4)} (samples ${(summary as { noiseSamples: number }).noiseSamples})`,
    `- sameTypeMulti: ${JSON.stringify((summary as { sameTypeMulti: unknown }).sameTypeMulti)}`,
    `- lossStages: ${JSON.stringify((summary as { lossStages: unknown }).lossStages)}`,
    '',
    '## errors',
    ...(errors.length ? errors : ['none']),
    '',
  ].join('\n')
  writeFileSync(`${args.out}/report.md`, report)
  console.log(report)
}

if (import.meta.main) main()

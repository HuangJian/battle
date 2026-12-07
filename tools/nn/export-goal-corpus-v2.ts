/**
 * export-goal-corpus-v2.ts — v2 事件感知训练语料导出。
 *
 * 输入：
 *   - 人类 replay NDJSON（默认 x89）
 *   - v2 逐 tick 标签 labels.ndjson（export-goal-labels-v2.ts 产物）
 *
 * 采样：
 *   - 每 10 拍决策网格
 *   - 标签集合变化的首尾 tick
 *   - 开火输入边沿（false→true / true→false）
 *   - 上述事件 tick 的 ±2 拍上下文
 *   （不逐拍保留所有开火 tick；长开火段由决策网格覆盖）
 *
 * 每局输出 shard：
 *   obs/gameXX.npy      [n,17,26,26] u1
 *   scalars/gameXX.npy  [n,46] f4
 *   label_valid/gameXX.npy [n,8] u1   index 1..7 = PICKUP/NAVIGATE/DEFEND/FREEZE/CARVE/SHOOT/HUNT
 *   label_cell/gameXX.npy  [n,8] u2   row*26+col
 *   defend_count/gameXX.npy [n] u1    DEFEND 候选数（0..64）
 *   defend_cell/gameXX.npy  [n,64] u2 DEFEND 候选格（row*26+col，空位补 0xffff）
 *   entities/gameXX.npy     [n,17,16] f4  obs-encoder P′-5 entity tokens
 *   entity_mask/gameXX.npy  [n,17] u1
 *   shoot_hit/gameXX.npy    [n] u1    该 sample 的 SHOOT/HUNT 标签是否真命中
 *   shoot_slot/gameXX.npy   [n] u1    命中敌人所在的 enemy token 槽（0..3；255=无）
 *   shoot_intercept/gameXX.npy [n,4] u2 各 enemy 槽解码格（命中=碰撞格，未命中=最近路径格）
 *   shoot_inflight/gameXX.npy [n] u1 1 = 开火原点是在飞子弹
 *   shoot_spawn/gameXX.npy [n] u1   1 = 当前 sample 是目标子弹的开火帧
 *   meta/gameXX.json
 *
 * 用法：
 *   bun tools/nn/export-goal-corpus-v2.ts --labels tmp/goal-labels-v2 --out tmp/goal-corpus-v2
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { GRID, CELL, BULLET } from '../../src/constants'
import { ReplayInput } from '../../src/replay/ReplayInput'
import { parseReplayFile } from '../../src/replay/file'
import { unpackFrames } from '../../src/replay/pack'
import { restoreWorld } from '../../src/snapshot/WorldSerializer'
import {
  ObsEncoder,
  OBS_CHANNELS,
  BOARD,
  SCALAR_DIM,
  ENTITY_TOKENS,
  ENTITY_FEAT_DIM,
  actionFromFrame,
} from '../../src/nn/obs-encoder'
import { writeNpy } from '../../src/nn/npy'

const DEFAULT_FILE = resolve(import.meta.dir, '../../nn-demo/human-classic35-hard-x104.ndjson')
const LABEL_VERSION = 'v2.9'
/** DEFEND 候选上限（与 labeler 的 cap 64 一致）；不足补 0xffff。 */
const DEFEND_K = 64
const EMPTY_CELL = 0xffff
const SHOOT_TYPE = 6
const HUNT_TYPE = 7
const DIR_INDEX: Record<string, number> = { up: 0, down: 1, left: 2, right: 3 }
const DIRV: Record<string, { x: number; y: number }> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
}

interface LabelItem {
  type: number
  targetCol: number
  targetRow: number
  meta?: Record<string, number | string | boolean>
}

interface LabelTick {
  tick: number
  labels: LabelItem[]
  /** DEFEND 候选格（row*GRID+col）；labeler 只在非空时落盘。 */
  defendCandidates?: number[]
}

function parseArgs(): { file: string; labels: string; out: string; limit: number } {
  const argv = process.argv.slice(2)
  let file = DEFAULT_FILE
  let labels = 'tmp/goal-labels-v2'
  let out = 'tmp/goal-corpus-v2'
  let limit = 0
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--labels') labels = argv[++i] ?? labels
    else if (a === '--out') out = argv[++i] ?? out
    else if (a === '--limit') limit = Math.max(0, Number(argv[++i] ?? limit))
    else if (!a.startsWith('--')) file = a
  }
  return { file, labels, out, limit }
}

function readLabels(path: string): Map<number, LabelTick[]> {
  const map = new Map<number, LabelTick[]>()
  const lines = readFileSync(path, 'utf8').trim().split(/\r?\n/)
  for (const line of lines) {
    if (!line.trim()) continue
    const rec = JSON.parse(line) as {
      game: number
      tick: number
      labels: Array<{ type: number; targetCol: number; targetRow: number }>
      defendCandidates?: number[]
    }
    let arr = map.get(rec.game)
    if (!arr) {
      arr = []
      map.set(rec.game, arr)
    }
    arr[rec.tick] = { tick: rec.tick, labels: rec.labels, defendCandidates: rec.defendCandidates }
  }
  return map
}

function sigOf(t: LabelTick | undefined): string {
  if (!t || (t.labels.length === 0 && (t.defendCandidates?.length ?? 0) === 0)) return ''
  const base = t.labels
    .map((l) => `${l.type}:${l.targetCol},${l.targetRow}`)
    .sort()
    .join('|')
  const cands = t.defendCandidates ?? []
  if (cands.length === 0) return base
  return `${base}#d:${[...cands].sort((a, b) => a - b).join(',')}`
}

function sampleTicksOf(ticks: number, labels: LabelTick[], fire: boolean[]): number[] {
  const base = new Set<number>()
  for (let t = 0; t < ticks; t += 10) base.add(t)
  const events = new Set<number>()
  let prevSig = ''
  let prevFire = false
  for (let t = 0; t < ticks; t++) {
    const sig = sigOf(labels[t])
    if (sig !== prevSig) {
      events.add(t)
      if (t > 0) events.add(t - 1)
      prevSig = sig
    }
    // 开火帧（目标子弹 spawnTick）必须入样，供 spawn-only 监督/评估。
    const lt = labels[t]
    if (lt && lt.labels.some((l) => Number(l.meta?.spawnTick ?? -1) === t)) events.add(t)
    const f = fire[t] ?? false
    if (f !== prevFire) {
      events.add(t)
      if (t > 0) events.add(t - 1)
      prevFire = f
    }
  }
  const sample = new Set(base)
  for (const t of events) {
    for (let d = -2; d <= 2; d++) {
      const x = t + d
      if (x >= 0 && x < ticks) sample.add(x)
    }
  }
  return [...sample].sort((a, b) => a - b)
}

interface ShotOrigin {
  x: number
  y: number
  w: number
  h: number
  speed: number
  dir: string
  /** true = 用的是场上正在飞的玩家子弹；false = 玩家枪口。 */
  fromBullet: boolean
  /** 玩家中心（entity token 的敌人排序基准）。 */
  px: number
  py: number
}

interface EnemyPhys {
  id: number
  x: number
  y: number
  w: number
  h: number
  speed: number
  dir: string
}

/**
 * 当前帧的“开火原点”：有玩家子弹在飞就用子弹（HUNT 按住期），
 * 否则用玩家枪口（预开火 tick / SHOOT）。
 */
function shotOrigin(world: World): ShotOrigin | null {
  const p = world.player
  if (!p || !p.alive) return null
  const px = p.x + p.w / 2
  const py = p.y + p.h / 2
  for (const b of world.bullets) {
    if (b.alive && b.isPlayer) {
      return {
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        speed: b.speed,
        dir: b.dir,
        fromBullet: true,
        px,
        py,
      }
    }
  }
  const dv = DIRV[p.dir] ?? { x: 0, y: 0 }
  return {
    x: px + dv.x * (p.w / 2) - BULLET / 2,
    y: py + dv.y * (p.h / 2) - BULLET / 2,
    w: BULLET,
    h: BULLET,
    speed: p.bulletSpeed,
    dir: p.dir,
    fromBullet: false,
    px,
    py,
  }
}

/** 与 ObsEncoder.encodeEntities 完全相同的排序/截断（距离升序、平局 id）。 */
function enemySlots(world: World, px: number, py: number): EnemyPhys[] {
  const list: EnemyPhys[] = []
  for (const t of world.tanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    list.push({ id: t.id, x: t.x, y: t.y, w: t.w, h: t.h, speed: t.speed, dir: t.dir })
  }
  list.sort((a, b) => {
    const ax = a.x + a.w / 2 - px
    const ay = a.y + a.h / 2 - py
    const bx = b.x + b.w / 2 - px
    const by = b.y + b.h / 2 - py
    return ax * ax + ay * ay - (bx * bx + by * by) || a.id - b.id
  })
  return list.slice(0, 4)
}

function axisInterval(r0: number, size: number, v: number): [number, number] | null {
  if (v === 0) return r0 >= 0 && r0 <= size ? [-Infinity, Infinity] : null
  const t1 = (0 - r0) / v
  const t2 = (size - r0) / v
  return [Math.min(t1, t2), Math.max(t1, t2)]
}

/** 匀速直线扫掠 AABB：返回最早碰撞 tick；无碰撞 null。 */
function interceptTick(o: ShotOrigin, e: EnemyPhys): number | null {
  const bv = DIRV[o.dir]
  const ev = DIRV[e.dir]
  if (!bv || !ev || o.speed <= 0) return null
  const bx = o.x + o.w / 2
  const by = o.y + o.h / 2
  const minX = e.x - o.w / 2
  const maxX = e.x + e.w + o.w / 2
  const minY = e.y - o.h / 2
  const maxY = e.y + e.h + o.h / 2
  const vx = bv.x * o.speed - ev.x * e.speed
  const vy = bv.y * o.speed - ev.y * e.speed
  const ix = axisInterval(bx - minX, maxX - minX, vx)
  const iy = axisInterval(by - minY, maxY - minY, vy)
  if (!ix || !iy) return null
  const enter = Math.max(ix[0], iy[0], 0)
  const exit = Math.min(ix[1], iy[1])
  if (exit < enter) return null
  if (enter > 400) return null
  return enter
}

/** 从当前开火原点沿直线模拟子弹路径，直到砖/钢/基地或出界。 */
function bulletPath(
  world: World,
  o: ShotOrigin,
): Array<{ tick: number; cell: { col: number; row: number } }> {
  const bv = DIRV[o.dir]
  if (!bv || o.speed <= 0) return []
  const out: Array<{ tick: number; cell: { col: number; row: number } }> = []
  let x = o.x
  let y = o.y
  const maxTicks = Math.ceil((GRID * CELL) / o.speed) + 2
  for (let k = 1; k <= maxTicks; k++) {
    x += bv.x * o.speed
    y += bv.y * o.speed
    const col = Math.floor((x + o.w / 2) / CELL)
    const row = Math.floor((y + o.h / 2) / CELL)
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) break
    const tile = world.tileMap.grid[row][col]
    if (tile === 'brick' || tile === 'steel' || tile === 'base') break
    out.push({ tick: k, cell: { col, row } })
  }
  return out
}

/**
 * 每槽解码格：命中该敌人 → 碰撞时敌人格；未命中 → 子弹路径上离该敌人最近的路径格
 * （敌人按当前朝向/速度直线外推）。两者都无 → null。
 */
function decodeCell(
  o: ShotOrigin,
  e: EnemyPhys,
  path: Array<{ tick: number; cell: { col: number; row: number } }>,
): { col: number; row: number } | null {
  const t = interceptTick(o, e)
  if (t !== null) {
    const ev = DIRV[e.dir] ?? { x: 0, y: 0 }
    const cx = e.x + e.w / 2 + ev.x * e.speed * t
    const cy = e.y + e.h / 2 + ev.y * e.speed * t
    const col = Math.floor(cx / CELL)
    const row = Math.floor(cy / CELL)
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return null
    return { col, row }
  }
  const ev = DIRV[e.dir] ?? { x: 0, y: 0 }
  let bestD = Number.POSITIVE_INFINITY
  let best: { col: number; row: number } | null = null
  for (const rec of path) {
    const cx = e.x + e.w / 2 + ev.x * e.speed * rec.tick
    const cy = e.y + e.h / 2 + ev.y * e.speed * rec.tick
    const ec = { col: Math.floor(cx / CELL), row: Math.floor(cy / CELL) }
    const d = Math.abs(rec.cell.col - ec.col) + Math.abs(rec.cell.row - ec.row)
    if (d < bestD) {
      bestD = d
      best = rec.cell
    }
  }
  return best
}

function main(): void {
  const args = parseArgs()
  const labelsPath = args.labels.endsWith('.ndjson') ? args.labels : `${args.labels}/labels.ndjson`
  const labelMap = readLabels(labelsPath)
  const lines = readFileSync(args.file, 'utf8').trim().split(/\r?\n/)
  const limit = args.limit > 0 ? Math.min(args.limit, lines.length) : lines.length
  for (const sub of [
    'obs',
    'scalars',
    'label_valid',
    'label_cell',
    'defend_count',
    'defend_cell',
    'entities',
    'entity_mask',
    'shoot_hit',
    'shoot_slot',
    'shoot_intercept',
    'shoot_inflight',
    'shoot_spawn',
    'action',
    'tick',
    'meta',
  ]) {
    mkdirSync(`${args.out}/${sub}`, { recursive: true })
  }
  const shards: Array<{
    game: number
    stage: number
    ticks: number
    samples: number
    seed: number
  }> = []
  let total = 0

  for (let game = 0; game < limit; game++) {
    const gameLabels = labelMap.get(game)
    if (!gameLabels) continue
    const parsed = parseReplayFile(lines[game])
    if ('error' in parsed) continue
    const replay = parsed.replay
    const meta = replay.metadata
    const ticks = gameLabels.length
    if (ticks === 0) continue
    const frames1 = unpackFrames(replay.frames)?.p1 ?? []
    const fire: boolean[] = Array.from({ length: ticks }, () => false)
    for (let t = 0; t < ticks; t++) fire[t] = frames1[t]?.firing ?? false
    const samples = sampleTicksOf(ticks, gameLabels, fire)
    const sampleSet = new Set(samples)

    // ---- 第二遍：确定性重放 + 在采样 tick 编码 obs ----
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
    const encoder = new ObsEncoder()
    const n = samples.length
    const obsOut = new Uint8Array(n * OBS_CHANNELS * BOARD * BOARD)
    const scalarsOut = new Float32Array(n * SCALAR_DIM)
    const entitiesOut = new Float32Array(n * ENTITY_TOKENS * ENTITY_FEAT_DIM)
    const entityMaskOut = new Uint8Array(n * ENTITY_TOKENS)
    const shootHitOut = new Uint8Array(n)
    const shootSlotOut = new Uint8Array(n).fill(255)
    const shootInterceptOut = new Uint16Array(n * 4).fill(EMPTY_CELL)
    const shootInflightOut = new Uint8Array(n)
    const shootSpawnOut = new Uint8Array(n)
    const actionOut = new Uint8Array(n * 3)
    const tickOut = new Uint16Array(n)
    let k = 0
    let t = 0
    while (!input.isFinished && t < replay.totalTicks + 10) {
      if (sampleSet.has(t)) {
        encoder.encode(world)
        obsOut.set(encoder.obs, k * OBS_CHANNELS * BOARD * BOARD)
        scalarsOut.set(encoder.scalars, k * SCALAR_DIM)
        entitiesOut.set(encoder.entities, k * ENTITY_TOKENS * ENTITY_FEAT_DIM)
        entityMaskOut.set(encoder.entityMask, k * ENTITY_TOKENS)
        // ---- SHOOT/HUNT 目标：敌人实体槽 + 规则拦截点（写给目标头对账/解码）----
        const lt = gameLabels[t]
        let shootLabel: LabelItem | undefined
        if (lt) {
          for (const l of lt.labels) {
            if (l.type === SHOOT_TYPE) {
              shootLabel = l
              break
            }
          }
          if (!shootLabel) {
            for (const l of lt.labels) {
              if (l.type === HUNT_TYPE) {
                shootLabel = l
                break
              }
            }
          }
        }
        const targetEnemyId = Number(shootLabel?.meta?.targetEnemyId ?? -1)
        shootHitOut[k] = shootLabel?.meta?.hitEnemy === true ? 1 : 0
        // 开火帧：标签 meta 的目标子弹 spawnTick 正好等于当前 sample 拍。
        shootSpawnOut[k] = Number(shootLabel?.meta?.spawnTick ?? -1) === t ? 1 : 0
        const origin = shotOrigin(world)
        if (origin) {
          shootInflightOut[k] = origin.fromBullet ? 1 : 0
          const slots = enemySlots(world, origin.px, origin.py)
          if (targetEnemyId > 0) {
            const slot = slots.findIndex((e) => e.id === targetEnemyId)
            if (slot >= 0) shootSlotOut[k] = slot
          }
          const path = bulletPath(world, origin)
          for (let i = 0; i < slots.length; i++) {
            const cell = decodeCell(origin, slots[i], path)
            if (cell) shootInterceptOut[k * 4 + i] = cell.row * GRID + cell.col
          }
        }
        const cur = frames1[t]
        const label = actionFromFrame({
          direction: cur?.direction ?? null,
          firing: cur?.firing ?? false,
        })
        const dirIdx = DIR_INDEX[world.player?.dir ?? 'up'] ?? 0
        const hold = label.move === 0 ? 1 : 0
        const move4 = label.move === 0 ? dirIdx : label.move - 1
        const fire3 = label.fire === 0 ? 0 : 2
        actionOut[k * 3] = move4
        actionOut[k * 3 + 1] = fire3
        actionOut[k * 3 + 2] = hold
        tickOut[k] = t
        k++
      }
      sim.tick()
      input.advance()
      t++
      const st: string = world.state
      if (st === 'stageclear' || st === 'victory' || st === 'gameover') break
    }
    if (k !== n) {
      throw new Error(
        `game ${game}: captured ${k}/${n} samples (ticks=${ticks}, replayTicks=${replay.totalTicks})`,
      )
    }

    // ---- 标签（每 type 一个格）+ DEFEND 候选 ----
    const valid = new Uint8Array(n * 8)
    const cell = new Uint16Array(n * 8)
    const defendCount = new Uint8Array(n)
    const defendCell = new Uint16Array(n * DEFEND_K).fill(EMPTY_CELL)
    for (let j = 0; j < n; j++) {
      const lt = gameLabels[samples[j]]
      if (!lt) continue
      for (const l of lt.labels) {
        if (l.type < 1 || l.type > 7) continue
        valid[j * 8 + l.type] = 1
        cell[j * 8 + l.type] = l.targetRow * GRID + l.targetCol
      }
      if (lt.defendCandidates && lt.defendCandidates.length > 0) {
        const kk = Math.min(DEFEND_K, lt.defendCandidates.length)
        defendCount[j] = kk
        for (let q = 0; q < kk; q++) defendCell[j * DEFEND_K + q] = lt.defendCandidates[q]
      }
    }

    writeNpy(
      `${args.out}/obs/game${String(game).padStart(2, '0')}.npy`,
      obsOut,
      [n, OBS_CHANNELS, BOARD, BOARD],
      'u1',
    )
    writeNpy(
      `${args.out}/scalars/game${String(game).padStart(2, '0')}.npy`,
      scalarsOut,
      [n, SCALAR_DIM],
      'f4',
    )
    writeNpy(`${args.out}/action/game${String(game).padStart(2, '0')}.npy`, actionOut, [n, 3], 'u1')
    writeNpy(`${args.out}/tick/game${String(game).padStart(2, '0')}.npy`, tickOut, [n], 'u2')
    writeNpy(
      `${args.out}/label_valid/game${String(game).padStart(2, '0')}.npy`,
      valid,
      [n, 8],
      'u1',
    )
    writeNpy(`${args.out}/label_cell/game${String(game).padStart(2, '0')}.npy`, cell, [n, 8], 'u2')
    writeNpy(
      `${args.out}/defend_count/game${String(game).padStart(2, '0')}.npy`,
      defendCount,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/defend_cell/game${String(game).padStart(2, '0')}.npy`,
      defendCell,
      [n, DEFEND_K],
      'u2',
    )
    writeNpy(
      `${args.out}/entities/game${String(game).padStart(2, '0')}.npy`,
      entitiesOut,
      [n, ENTITY_TOKENS, ENTITY_FEAT_DIM],
      'f4',
    )
    writeNpy(
      `${args.out}/entity_mask/game${String(game).padStart(2, '0')}.npy`,
      entityMaskOut,
      [n, ENTITY_TOKENS],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_hit/game${String(game).padStart(2, '0')}.npy`,
      shootHitOut,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_slot/game${String(game).padStart(2, '0')}.npy`,
      shootSlotOut,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_intercept/game${String(game).padStart(2, '0')}.npy`,
      shootInterceptOut,
      [n, 4],
      'u2',
    )
    writeNpy(
      `${args.out}/shoot_inflight/game${String(game).padStart(2, '0')}.npy`,
      shootInflightOut,
      [n],
      'u1',
    )
    writeNpy(
      `${args.out}/shoot_spawn/game${String(game).padStart(2, '0')}.npy`,
      shootSpawnOut,
      [n],
      'u1',
    )
    writeFileSync(
      `${args.out}/meta/game${String(game).padStart(2, '0')}.json`,
      JSON.stringify(
        {
          game,
          stage: meta.stage,
          seed: replay.seed,
          ticks,
          samples: n,
          defendSamples: defendCount.reduce((a, b) => a + (b > 0 ? 1 : 0), 0),
          shootHitSamples: shootHitOut.reduce((a, b) => a + b, 0),
        },
        null,
        2,
      ),
    )
    shards.push({ game, stage: meta.stage, ticks, samples: n, seed: replay.seed })
    total += n
    console.log(`game ${game}: stage=${meta.stage} ticks=${ticks} samples=${n}`)
  }

  const manifest = {
    exporter: 'export-goal-corpus-v2',
    labelVersion: LABEL_VERSION,
    source: args.file,
    labels: labelsPath,
    strategy:
      'decision grid every 10 + label signature change ticks (i,i-1) + fire input edges + ±2 context',
    games: shards.length,
    samples: total,
    obsShape: [total, OBS_CHANNELS, BOARD, BOARD],
    labelFormat:
      'label_valid[8]/label_cell[8]; index 1..7 = PICKUP/NAVIGATE/DEFEND/FREEZE/CARVE/SHOOT/HUNT',
    defendCandidateFormat: `defend_count[n] u1 + defend_cell[n,${DEFEND_K}] u2 (row*${GRID}+col, pad ${EMPTY_CELL}); hit if prediction equals ANY candidate`,
    entityFormat: `entities[n,${ENTITY_TOKENS},${ENTITY_FEAT_DIM}] f4 + entity_mask[n,${ENTITY_TOKENS}] u1 (obs-encoder P′-5 schema; enemy slots 1..4)`,
    shootTargetFormat:
      'shoot_hit[n] u1 (label meta hitEnemy) + shoot_slot[n] u1 (0..3 enemy slot, 255 none) + shoot_intercept[n,4] u2 (per-slot decode cell: collision cell if hit else closest-approach path cell; 65535 none) + shoot_inflight[n] u1 (1 = origin is an in-flight player bullet) + shoot_spawn[n] u1 (1 = this sample tick is the target bullet spawn tick; SHOOT/HUNT target supervision/eval only here)',
    actionFormat: 'action[3] = [move4, fire3, hold] u1 (v6 semantics)',
    shards,
  }
  writeFileSync(`${args.out}/manifest.json`, JSON.stringify(manifest, null, 2))
  console.log(JSON.stringify({ games: shards.length, samples: total }, null, 2))
}

main()

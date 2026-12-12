/**
 * pickup-switch.ts — 人类录像的「道具掉落 → 拾取」切换分析（2026-12-12）。
 *
 * 目的：找出人类从 SHOOT/HUNT 切到 PICKUP 的规律，供 `src/nn/goal/auto-goal.ts` 扩展。
 *
 * 口径：
 *   · 逐局重放人类录像（`ReplayInput`），每拍快照活道具 → 掉落拍 = 首次出现拍；
 *     拾取拍 = `powerup_collected` 事件拍（与 `export-goal-labels-v2` 同源）；
 *   · **冰冻期掉落的道具跳过**（掉落拍 `world.freezeTimer > 0`）；
 *   · 切换拍 = 该 `puId` 的第一条 PICKUP 标签（标签由 A* 距离递减回溯，见
 *     `tools/nn/export-goal-labels-v2.ts`）——即人类开始向道具移动的那一拍；
 *   · 切换前的目标类型取 `switchTick-1` 的标签掩码；`HUNT`/`SHOOT` 都算战斗。
 *
 * 用法：
 *   bun tools/sim/human-replay/pickup-switch.ts --limit 10 --trace
 *   bun tools/sim/human-replay/pickup-switch.ts --out tmp/pickup-switch
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS, CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import type { Replay } from '../../../src/replay/types'
import { ringBricksLeft } from '../../../src/nn/goal/seal'
import { setupWorld } from './goal-human-floor'

const GRID = 26
const TYPES = ['NONE', 'PICKUP', 'NAVIGATE', 'DEFEND', 'FREEZE', 'CARVE', 'SHOOT', 'HUNT']
const MAX_ENEMIES = 8

interface Args {
  replays: string
  labels: string
  only: number | null
  limit: number
  out: string
  quiet: boolean
  trace: boolean
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : dflt
}

function parseArgs(argv: string[]): Args {
  return {
    replays: argv.includes('--replays')
      ? argv[argv.indexOf('--replays') + 1]!
      : 'nn-demo/human-classic35-hard-x185.ndjson',
    labels: argv.includes('--labels')
      ? argv[argv.indexOf('--labels') + 1]!
      : 'tmp/goal-labels-v2-x185/labels.ndjson',
    only: argv.includes('--game') ? Math.floor(argNum(argv, '--game', -1)) : null,
    limit: Math.floor(argNum(argv, '--limit', 0)),
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/pickup-switch',
    quiet: argv.includes('--quiet'),
    trace: argv.includes('--trace'),
  }
}

interface Labels {
  mask: Uint8Array
  /** PICKUP 标签的 puId（-1 = 该拍没有 PICKUP）。 */
  pu: Int32Array
  /** PICKUP 标签的 26 网格格（row*26+col，-1 = 无）。 */
  cell: Int32Array
  /** HUNT / SHOOT 标签的目标格（26 网格，-1 = 无）。 */
  hunt: Int32Array
  shoot: Int32Array
}

function newLabels(ticks: number): Labels {
  return {
    mask: new Uint8Array(ticks),
    pu: new Int32Array(ticks).fill(-1),
    cell: new Int32Array(ticks).fill(-1),
    hunt: new Int32Array(ticks).fill(-1),
    shoot: new Int32Array(ticks).fill(-1),
  }
}

interface Item {
  game: number
  stage: number
  id: number
  type: string
  col: number
  row: number
  spawnTick: number
  spawnRing: number
  spawnFreeze: boolean
  endTick: number
  endKind: 'picked' | 'expired' | 'gameover'
  switchTick: number
  dSpawn: number
  dSwitch: number
  preMask: number
  enemyAtItem: number
  enemyAtPlayer: number
  /** 掉落那一拍的敌人距离（规则候选特征）。 */
  enemyAtItemSpawn: number
  enemyAtPlayerSpawn: number
  dBase: number
  hpAtSwitch: number
  hpAtSpawn: number
  combatRun: number
  /** 切换拍 HUNT 目标到玩家的距离；`onPath` = 道具在玩家→HUNT 目标的路线上。 */
  dHunt: number
  onPath: number
  /** 人类轨迹第一次进入 6 / 8 / 10 格（<0 = 从未）。 */
  near6: number
  near8: number
  near10: number
}

interface GameRun {
  game: number
  stage: number
  totalTicks: number
  items: Item[]
}

function cell26Of(x: number, y: number, w: number, h: number): number {
  const col = Math.floor((x + w / 2) / CELL)
  const row = Math.floor((y + h / 2) / CELL)
  return row * GRID + col
}

function manhattan(a: number, b: number): number {
  return Math.abs((a % GRID) - (b % GRID)) + Math.abs(((a / GRID) | 0) - ((b / GRID) | 0))
}

function primaryOf(mask: number): number {
  if (mask & (1 << 7)) return 7
  if (mask & (1 << 6)) return 6
  if (mask & (1 << 3)) return 3
  if (mask & (1 << 1)) return 1
  if (mask & (1 << 2)) return 2
  return 0
}

/** 重放一局：道具生命周期 + 每拍玩家/敌人/开火（供特征取拍）。 */
function runGame(game: number, replay: Replay, lab: Labels | null, args: Args): GameRun {
  const cap = replay.totalTicks + 12
  const world = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const frames = unpackFrames(replay.frames)?.p1 ?? []
  // 逐拍特征（只存一次，按 tick 索引）。
  const playerCell = new Int32Array(cap).fill(-1)
  const hp = new Int16Array(cap)
  const enemies = new Int32Array(cap * (MAX_ENEMIES + 1)).fill(-1)
  const firing = new Uint8Array(cap)
  const items = new Map<number, Item>()
  let prev = new Set<number>()
  let t = 0
  while (t < cap && !input.isFinished && world.state === 'playing') {
    const p = world.player
    if (p && p.alive) {
      playerCell[t] = cell26Of(p.x, p.y, p.w, p.h)
      hp[t] = p.hp
    }
    firing[t] = frames[t]?.firing ? 1 : 0
    let n = 0
    for (const e of world.allTanks) {
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (n >= MAX_ENEMIES) break
      enemies[t * (MAX_ENEMIES + 1) + 1 + n] = cell26Of(e.x, e.y, e.w, e.h)
      n += 1
    }
    enemies[t * (MAX_ENEMIES + 1)] = n
    const alive = new Set<number>()
    for (const pu of world.powerUps) {
      if (!pu.alive) continue
      alive.add(pu.id)
      if (items.has(pu.id)) continue
      const col = Math.floor(pu.x / CELL)
      const row = Math.floor(pu.y / CELL)
      const itemCell0 = row * GRID + col
      const eb = t * (MAX_ENEMIES + 1)
      const en = enemies[eb]!
      let eItem0 = 999
      let ePlayer0 = 999
      const pc0 = playerCell[t]!
      for (let k = 0; k < en; k++) {
        const ec = enemies[eb + 1 + k]!
        if (ec < 0) continue
        const di = manhattan(ec, itemCell0)
        if (di < eItem0) eItem0 = di
        if (pc0 >= 0) {
          const dp = manhattan(ec, pc0)
          if (dp < ePlayer0) ePlayer0 = dp
        }
      }
      items.set(pu.id, {
        game,
        stage: replay.metadata?.stage ?? -1,
        id: pu.id,
        type: pu.type,
        col,
        row,
        spawnTick: t,
        spawnRing: ringBricksLeft(world),
        spawnFreeze: world.freezeTimer > 0,
        endTick: -1,
        endKind: 'gameover',
        switchTick: -1,
        dSpawn: playerCell[t]! >= 0 ? manhattan(playerCell[t]!, row * GRID + col) : -1,
        dSwitch: -1,
        preMask: 0,
        enemyAtItem: -1,
        enemyAtPlayer: -1,
        enemyAtItemSpawn: eItem0 === 999 ? -1 : eItem0,
        enemyAtPlayerSpawn: ePlayer0 === 999 ? -1 : ePlayer0,
        dBase: Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row),
        hpAtSwitch: -1,
        hpAtSpawn: hp[t]!,
        combatRun: 0,
        dHunt: -1,
        onPath: -1,
        near6: -1,
        near8: -1,
        near10: -1,
      })
      if (args.trace) {
        console.log(
          `  game ${game} t=${t} DROP ${pu.type} @${col},${row} d=${playerCell[t]! >= 0 ? manhattan(playerCell[t]!, row * GRID + col) : -1} freeze=${world.freezeTimer > 0}`,
        )
      }
    }
    sim.tick()
    input.advance()
    const evs = world.consumeEvents()
    const cur = new Set<number>()
    for (const pu of world.powerUps) if (pu.alive) cur.add(pu.id)
    let picked: number | null = null
    for (const ev of evs) {
      if (ev.type !== 'powerup_collected') continue
      const pc =
        world.player && world.player.alive
          ? cell26Of(world.player.x, world.player.y, world.player.w, world.player.h)
          : -1
      let best = -1
      let bestD = 999
      for (const id of prev) {
        if (cur.has(id)) continue
        const it = items.get(id)
        if (!it) continue
        const d = pc >= 0 ? manhattan(pc, it.row * GRID + it.col) : 0
        if (d < bestD) {
          bestD = d
          best = id
        }
      }
      if (best >= 0) {
        picked = best
        const it = items.get(best)!
        it.endTick = t
        it.endKind = 'picked'
        if (args.trace) console.log(`  game ${game} t=${t} PICK ${it.type} @${it.col},${it.row}`)
      }
    }
    for (const id of prev) {
      if (cur.has(id)) continue
      if (id === picked) continue
      const it = items.get(id)
      if (!it) continue
      it.endTick = t
      it.endKind = 'expired'
    }
    prev = cur
    t += 1
  }
  for (const it of items.values()) {
    if (it.endTick >= 0) continue
    it.endTick = t
    it.endKind = 'gameover'
  }
  // 标签对齐：切换拍 = 该 puId 的第一条 PICKUP 标签。
  if (lab) {
    for (const it of items.values()) {
      const from = it.spawnTick
      const to = Math.min(it.endTick, cap - 1)
      for (let i = from; i <= to; i++) {
        if (lab.pu[i] !== it.id) continue
        it.switchTick = i
        break
      }
      // 人类轨迹第一次进入拾取半径（规则可达性 / 误触成本）——无标签的拾取/过期也要算。
      const itemCell0 = it.row * GRID + it.col
      for (let i = it.spawnTick; i <= Math.min(it.endTick, cap - 1); i++) {
        const c = playerCell[i]!
        if (c < 0) continue
        const d = manhattan(c, itemCell0)
        if (it.near6 < 0 && d <= 6) it.near6 = i
        if (it.near8 < 0 && d <= 8) it.near8 = i
        if (it.near10 < 0 && d <= 10) it.near10 = i
        if (it.near10 >= 0) break
      }
      if (it.switchTick < 0) continue
      const sw = it.switchTick
      const pc = playerCell[sw]!
      it.dSwitch = pc >= 0 ? manhattan(pc, it.row * GRID + it.col) : -1
      it.preMask = sw > 0 ? lab.mask[sw - 1]! : 0
      it.hpAtSwitch = hp[sw]!
      const base = sw * (MAX_ENEMIES + 1)
      const n = enemies[base]!
      let eItem = 999
      let ePlayer = 999
      const itemCell = it.row * GRID + it.col
      for (let k = 0; k < n; k++) {
        const ec = enemies[base + 1 + k]!
        if (ec < 0) continue
        const di = manhattan(ec, itemCell)
        if (di < eItem) eItem = di
        if (pc >= 0) {
          const dp = manhattan(ec, pc)
          if (dp < ePlayer) ePlayer = dp
        }
      }
      it.enemyAtItem = eItem === 999 ? -1 : eItem
      it.enemyAtPlayer = ePlayer === 999 ? -1 : ePlayer
      const hc = lab.hunt[Math.max(0, sw - 1)]!
      if (hc >= 0 && pc >= 0) {
        it.dHunt = manhattan(pc, hc)
        const viaItem = it.dSwitch + manhattan(it.row * GRID + it.col, hc)
        it.onPath = viaItem - it.dHunt <= 2 ? 1 : 0
      }
      // 切换前连续同主目标类型的拍数（上限 240）。
      const want = primaryOf(it.preMask)
      let run = 0
      for (let i = sw - 1; i >= 0 && run < 240; i--) {
        if (primaryOf(lab.mask[i]!) !== want) break
        run += 1
      }
      it.combatRun = run
    }
  }
  return { game, stage: replay.metadata?.stage ?? -1, totalTicks: t, items: [...items.values()] }
}

// ------------------------------------------------------------------ main

const args = parseArgs(process.argv.slice(2))
const replayLines = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const replays: (Replay | null)[] = replayLines.map((line) => {
  const p = parseReplayFile(line)
  return 'error' in p ? null : p.replay
})
let games = replays.map((_, i) => i)
if (args.only !== null) games = games.filter((g) => g === args.only)
if (args.limit > 0) games = games.slice(0, args.limit)
const wanted = new Set(games)

// labels.ndjson 按 game 排序：流式读取，只保留选中局（PICKUP puId + 类型掩码）。
const labelsByGame = new Map<number, Labels>()
{
  const text = readFileSync(args.labels, 'utf8')
  let pos = 0
  while (pos < text.length) {
    let nl = text.indexOf('\n', pos)
    if (nl < 0) nl = text.length
    const line = text.slice(pos, nl)
    pos = nl + 1
    if (!line) continue
    const o = JSON.parse(line) as {
      game: number
      tick: number
      labels: { type: number; targetCol: number; targetRow: number; meta?: { puId?: number } }[]
    }
    if (!wanted.has(o.game)) continue
    let lab = labelsByGame.get(o.game)
    if (!lab) {
      const cap = (replays[o.game]?.totalTicks ?? 0) + 12
      lab = newLabels(Math.max(cap, o.tick + 1))
      labelsByGame.set(o.game, lab)
    }
    if (o.tick >= lab.mask.length) {
      // 回放总拍 +12 偶尔短于标签尾（尾部补丁拍）：扩容一次。
      const growTo = o.tick + 1
      const mask = new Uint8Array(growTo)
      mask.set(lab.mask)
      const pu = new Int32Array(growTo).fill(-1)
      pu.set(lab.pu)
      const cell = new Int32Array(growTo).fill(-1)
      cell.set(lab.cell)
      const hunt = new Int32Array(growTo).fill(-1)
      hunt.set(lab.hunt)
      const shoot = new Int32Array(growTo).fill(-1)
      shoot.set(lab.shoot)
      lab = { mask, pu, cell, hunt, shoot }
      labelsByGame.set(o.game, lab)
    }
    let mask = 0
    for (const l of o.labels) {
      if (l.type < 1 || l.type > 7) continue
      mask |= 1 << l.type
      if (l.type === 1) {
        const pu = l.meta?.puId
        if (typeof pu === 'number') {
          lab.pu[o.tick] = pu
          lab.cell[o.tick] = l.targetRow * GRID + l.targetCol
        }
      } else if (l.type === 7) {
        lab.hunt[o.tick] = l.targetRow * GRID + l.targetCol
      } else if (l.type === 6) {
        lab.shoot[o.tick] = l.targetRow * GRID + l.targetCol
      }
    }
    lab.mask[o.tick] = mask
  }
}

const runs: GameRun[] = []
for (const g of games) {
  const replay = replays[g]
  if (!replay) continue
  if (!args.quiet) process.stdout.write(`game ${g}… `)
  const run = runGame(g, replay, labelsByGame.get(g) ?? null, args)
  runs.push(run)
  if (!args.quiet) console.log(`${run.items.length} items`)
}

const all = runs.flatMap((r) => r.items)
const frozen = all.filter((i) => i.spawnFreeze)
const items = all.filter((i) => !i.spawnFreeze)
const picked = items.filter((i) => i.endKind === 'picked')
const switched = picked.filter((i) => i.switchTick >= 0)
const expired = items.filter((i) => i.endKind === 'expired')
const untagged = picked.filter((i) => i.switchTick < 0)

function pct(n: number, d: number): string {
  return `${((100 * n) / Math.max(1, d)).toFixed(1)}%`
}

function pctl(xs: number[], p: number): number {
  if (xs.length === 0) return 0
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))]!
}

mkdirSync(args.out, { recursive: true })
const rows = items.map((i) => ({
  game: i.game,
  stage: i.stage,
  type: i.type,
  spawnTick: i.spawnTick,
  endTick: i.endTick,
  endKind: i.endKind,
  switchTick: i.switchTick,
  delay: i.switchTick >= 0 ? i.switchTick - i.spawnTick : -1,
  dSpawn: i.dSpawn,
  dSwitch: i.dSwitch,
  preTypes: TYPES.filter((_, k) => i.preMask & (1 << k)).join('+'),
  preRun: i.combatRun,
  hp: i.hpAtSwitch,
  ring: i.spawnRing,
  enemyAtItem: i.enemyAtItem,
  enemyAtPlayer: i.enemyAtPlayer,
  enemyAtItemSpawn: i.enemyAtItemSpawn,
  enemyAtPlayerSpawn: i.enemyAtPlayerSpawn,
  hpSpawn: i.hpAtSpawn,
  dBase: i.dBase,
  dHunt: i.dHunt,
  onPath: i.onPath,
  near6: i.near6,
  near8: i.near8,
  near10: i.near10,
}))
writeFileSync(
  join(args.out, 'items.ndjson'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  'utf8',
)

console.log(
  `\n# pickup 切换：${items.length} 个道具（冰冻期掉落 ${frozen.length} 跳过）· 拾取 ${picked.length}（${pct(picked.length, items.length)}）· 过期 ${expired.length} · 拾取但无 PICKUP 标签 ${untagged.length}`,
)
console.log(
  `# 延迟（掉落→首个 PICKUP 拍）：p25 ${pctl(
    switched.map((i) => i.switchTick - i.spawnTick),
    25,
  )} · p50 ${pctl(
    switched.map((i) => i.switchTick - i.spawnTick),
    50,
  )} · p75 ${pctl(
    switched.map((i) => i.switchTick - i.spawnTick),
    75,
  )}`,
)
const pre = new Map<string, number>()
for (const i of switched) {
  const k = TYPES.filter((_, n) => i.preMask & (1 << n)).join('+') || 'none'
  pre.set(k, (pre.get(k) ?? 0) + 1)
}
console.log('# 切换前一拍的类型：')
for (const [k, n] of [...pre.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${n}（${pct(n, switched.length)}）`)
}
const byType = new Map<string, number[]>()
for (const i of switched) {
  const arr = byType.get(i.type) ?? []
  arr.push(i.switchTick - i.spawnTick)
  byType.set(i.type, arr)
}
console.log('# 按道具类型（延迟 p50 / 个数 / 拾取率）：')
for (const [type, ds] of [...byType.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const allOfType = items.filter((i) => i.type === type)
  console.log(
    `  ${type}: p50 ${pctl(ds, 50)} · ${picked.filter((i) => i.type === type).length}/${allOfType.length}（${pct(picked.filter((i) => i.type === type).length, allOfType.length)}）`,
  )
}
console.log(
  `# 切换时距离：p25 ${pctl(
    switched.map((i) => i.dSwitch),
    25,
  )} · p50 ${pctl(
    switched.map((i) => i.dSwitch),
    50,
  )} · p75 ${pctl(
    switched.map((i) => i.dSwitch),
    75,
  )}`,
)
const immediate = switched.filter((i) => i.switchTick - i.spawnTick <= 12).length
const combatPre = switched.filter((i) => i.preMask & ((1 << 7) | (1 << 6))).length
console.log(
  `# ≤12 拍就切 ${immediate}（${pct(immediate, switched.length)}）· 切换前在 HUNT/SHOOT ${combatPre}（${pct(combatPre, switched.length)}）`,
)

// 掉落时特征：快切 / 慢切 / 过期 三组对照（规则候选阈值）。
function group(name: string, list: Item[]): void {
  if (list.length === 0) return
  const med = (xs: number[]): string =>
    String(
      pctl(
        xs.filter((x) => x >= 0),
        50,
      ),
    )
  console.log(
    `  ${name} (${list.length}): dSpawn ${med(list.map((i) => i.dSpawn))} · 敌@道具 ${med(list.map((i) => i.enemyAtItemSpawn))} · 敌@玩家 ${med(list.map((i) => i.enemyAtPlayerSpawn))} · dBase ${med(list.map((i) => i.dBase))} · 环砖 ${med(list.map((i) => i.spawnRing))}`,
  )
}
console.log('# 掉落时特征（p50）：')
group(
  '≤12 拍切',
  switched.filter((i) => i.switchTick - i.spawnTick <= 12),
)
group(
  '13–120 拍切',
  switched.filter((i) => {
    const d = i.switchTick - i.spawnTick
    return d > 12 && d <= 120
  }),
)
group(
  '>120 拍切',
  switched.filter((i) => i.switchTick - i.spawnTick > 120),
)
group('过期未取', expired)

const huntSw = switched.filter((i) => i.dHunt >= 0)
if (huntSw.length > 0) {
  console.log(
    '# 切换时还在 HUNT（n=%d）：HUNT 目标距玩家 p50 %d · 道具在路线上 %s · 道具距玩家 p50 %d',
    huntSw.length,
    pctl(
      huntSw.map((i) => i.dHunt),
      50,
    ),
    pct(huntSw.filter((i) => i.onPath === 1).length, huntSw.length),
    pctl(
      huntSw.map((i) => i.dSwitch),
      50,
    ),
  )
}
for (const R of [6, 8, 10]) {
  const near = (i: Item): number => (R === 6 ? i.near6 : R === 8 ? i.near8 : i.near10)
  const lab = switched.filter((i) => near(i) >= 0)
  const noLab = untagged.filter((i) => near(i) >= 0)
  const exp = expired.filter((i) => near(i) >= 0)
  const earlier = lab.filter((i) => near(i) < i.switchTick)
  console.log(
    `# 半径 ${R}：人类轨迹曾进入 ${pct(lab.length, switched.length)}（有标签）/ ${pct(noLab.length, untagged.length)}（无标签）/ ${pct(exp.length, expired.length)}（过期）· 比人类更早触发 ${pct(earlier.length, lab.length)}`,
  )
}

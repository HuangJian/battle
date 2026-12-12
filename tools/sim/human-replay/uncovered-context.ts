/**
 * uncovered-context.ts — x185 未覆盖拍的世界上下文画像（一次性分析，2026-12-12）。
 *
 * 输入：labels.ndjson（判定覆盖）+ nn-demo/human-classic35-hard-x185.ndjson（回放）。
 * 对每个「未覆盖拍」（labels 不含 PICKUP/DEFEND/HUNT/SHOOT/FREEZE），重放人类输入，
 * 抽样记录：moving/firing/freeze、最近敌距、最近道具距、基地威胁（敌中心到基地 ≤12 格）。
 * 另统计：未覆盖 run 结束后 30 拍内是否出现 aligned 标签（= 这段空白通向什么）。
 */
import { readFileSync } from 'node:fs'
import { CELL, GRID, BASE_POS } from '../../../src/constants'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../../src/snapshot/types'

const LABELS = process.argv[2] ?? 'tmp/goal-labels-v2-x185/labels.ndjson'
const REPLAYS = process.argv[3] ?? 'nn-demo/human-classic35-hard-x185.ndjson'
const ALIGNED = new Set([1, 3, 4, 6, 7])
const NAME = ['NONE', 'PICKUP', 'NAVIGATE', 'DEFEND', 'FREEZE', 'CARVE', 'SHOOT', 'HUNT']

const masks = new Map<number, Uint8Array>()
const sigs = new Map<number, string[]>()
const gameTicks = new Map<number, number>()
for (const l of readFileSync(LABELS, 'utf8').split('\n')) {
  if (!l) continue
  const o = JSON.parse(l) as { game: number; tick: number; labels: Array<{ type: number }> }
  let m = masks.get(o.game)
  if (!m) {
    m = new Uint8Array(20000)
    masks.set(o.game, m)
    sigs.set(o.game, [])
  }
  let bits = 0
  const names: string[] = []
  for (const x of o.labels) {
    if (ALIGNED.has(x.type)) bits |= 1 << x.type
    names.push(NAME[x.type])
  }
  m[o.tick] = bits
  sigs.get(o.game)![o.tick] = names.length ? names.join('+') : 'NONE'
  gameTicks.set(o.game, Math.max(gameTicks.get(o.game) ?? 0, o.tick + 1))
}

interface Run {
  start: number
  len: number
}
const runsByGame = new Map<number, Run[]>()
let totalRunTicks = 0
for (const [g, m] of masks) {
  const n = gameTicks.get(g)!
  const rs: Run[] = []
  let i = 0
  while (i < n) {
    if (m[i] === 0) {
      let j = i
      while (j < n && m[j] === 0) j++
      rs.push({ start: i, len: j - i })
      totalRunTicks += j - i
      i = j
    } else i++
  }
  runsByGame.set(g, rs)
}
console.log(
  `未覆盖 run ${[...runsByGame.values()].reduce((a, r) => a + r.length, 0)} 条 · 总拍 ${totalRunTicks}`,
)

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
const cellOfPx = (x: number, y: number): number => ((y / CELL) | 0) * GRID + ((x / CELL) | 0)
const distC = (a: number, b: number): number =>
  Math.abs((a % GRID) - (b % GRID)) + Math.abs(((a / GRID) | 0) - ((b / GRID) | 0))

const agg = {
  ticks: 0,
  moving: 0,
  firing: 0,
  freeze: 0,
  enemyLe4: 0,
  enemyLe8: 0,
  enemyLe12: 0,
  noEnemy: 0,
  itemLe4: 0,
  itemLe8: 0,
  noItem: 0,
  baseThreat: 0,
  dead: 0,
}
const lenHist = new Map<string, number>()
const nextLabel = new Map<string, number>()
const raw = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())

for (let gi = 0; gi < raw.length; gi++) {
  const parsed = parseReplayFile(raw[gi]!)
  if ('error' in parsed) continue
  const replay = parsed.replay
  const stage = replay.initialSnapshot.stageIndex ?? replay.metadata?.stage ?? 0
  const world = worldFromSnap(replay.initialSnapshot, stage)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const rs = runsByGame.get(gi) ?? []
  if (rs.length === 0) continue
  const want = new Uint8Array(gameTicks.get(gi)!)
  for (const r of rs) {
    for (let t = r.start; t < r.start + r.len; t += 5) want[t] = 1
    for (let t = r.start; t < Math.min(r.start + 4, r.start + r.len); t++) want[t] = 1
    const bucket =
      r.len >= 120
        ? '>120'
        : r.len >= 60
          ? '60-119'
          : r.len >= 20
            ? '20-59'
            : r.len >= 6
              ? '6-19'
              : '1-5'
    lenHist.set(bucket, (lenHist.get(bucket) ?? 0) + r.len)
  }
  for (let t = 0; t < replay.totalTicks && !input.isFinished && world.state === 'playing'; t++) {
    if (want[t]) {
      agg.ticks++
      const dir = input.getMoveDirection()
      if (dir) agg.moving++
      if (input.isFiring()) agg.firing++
      if (world.freezeTimer > 0) agg.freeze++
      const p = world.player
      if (!p) agg.dead++
      else {
        const pc = cellOfPx(p.x + p.w / 2, p.y + p.h / 2)
        const baseIdx = BASE_POS.row * GRID + BASE_POS.col
        let ne = 1e9
        let bt = 0
        for (const e of world.allTanks) {
          if (!e.alive || e.allegiance !== 'enemy') continue
          const d = distC(cellOfPx(e.x + e.w / 2, e.y + e.h / 2), pc)
          if (d < ne) ne = d
          if (distC(cellOfPx(e.x + e.w / 2, e.y + e.h / 2), baseIdx) <= 12) bt++
        }
        if (ne <= 4) agg.enemyLe4++
        if (ne <= 8) agg.enemyLe8++
        if (ne <= 12) agg.enemyLe12++
        if (ne >= 1e9) agg.noEnemy++
        if (bt > 0) agg.baseThreat++
        let ni = 1e9
        for (const pu of world.powerUps) {
          if (!pu.alive) continue
          const d = distC(cellOfPx(pu.x + pu.w / 2, pu.y + pu.h / 2), pc)
          if (d < ni) ni = d
        }
        if (ni <= 4) agg.itemLe4++
        if (ni <= 8) agg.itemLe8++
        if (ni >= 1e9) agg.noItem++
      }
    }
    sim.tick()
    input.advance()
    world.consumeEvents()
  }
  // run 后 30 拍内的第一个非空标签类型
  const sg = sigs.get(gi)!
  const n = gameTicks.get(gi)!
  for (const r of rs) {
    let hit = 'nothing'
    for (let t = r.start + r.len; t < Math.min(r.start + r.len + 30, n); t++) {
      const s = sg[t]
      if (s && s !== 'NONE') {
        hit = s.split('+')[0]!
        break
      }
    }
    nextLabel.set(hit, (nextLabel.get(hit) ?? 0) + 1)
  }
}

const pct = (a: number) => `${((100 * a) / Math.max(1, agg.ticks)).toFixed(1)}%`
console.log(`\n未覆盖拍抽样 ${agg.ticks} 拍：`)
console.log(
  `  moving ${pct(agg.moving)} · firing ${pct(agg.firing)} · freeze ${pct(agg.freeze)} · 玩家死亡 ${pct(agg.dead)}`,
)
console.log(
  `  敌 ≤4 格 ${pct(agg.enemyLe4)} · ≤8 ${pct(agg.enemyLe8)} · ≤12 ${pct(agg.enemyLe12)} · 无活敌 ${pct(agg.noEnemy)}`,
)
console.log(`  道具 ≤4 格 ${pct(agg.itemLe4)} · ≤8 ${pct(agg.itemLe8)} · 无道具 ${pct(agg.noItem)}`)
console.log(`  基地 12 格内有敌 ${pct(agg.baseThreat)}`)
console.log(`\nrun 长度分布（拍）: ${JSON.stringify(Object.fromEntries(lenHist))}`)
console.log(`run 后 30 拍内首个标签: ${JSON.stringify([...nextLabel].sort((a, b) => b[1] - a[1]))}`)

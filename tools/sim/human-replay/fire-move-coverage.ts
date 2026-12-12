/**
 * fire-move-coverage.ts — 验证「有开火的位移」是否都归到 CARVE/HUNT/SHOOT（一次性，2026-12-12）。
 * 口径：逐拍重放；fire && 像素位移 的拍里，标签集合缺少 {CARVE,HUNT,SHOOT} 的占比。
 */
import { readFileSync } from 'node:fs'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../../src/snapshot/types'

const LABELS = process.argv[2] ?? 'tmp/goal-labels-v2-x185-v210/labels.ndjson'
const REPLAYS = process.argv[3] ?? 'nn-demo/human-classic35-hard-x185.ndjson'
const WANT = new Set([5, 6, 7]) // CARVE / SHOOT / HUNT

const lab = new Map<string, Set<number>>()
for (const l of readFileSync(LABELS, 'utf8').split('\n')) {
  if (!l) continue
  const o = JSON.parse(l) as { game: number; tick: number; labels: Array<{ type: number }> }
  lab.set(`${o.game}:${o.tick}`, new Set(o.labels.map((x) => x.type)))
}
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

let total = 0
let missing = 0
let anyLabel = 0
let noLabelAtAll = 0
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
  for (let t = 0; t < replay.totalTicks && !input.isFinished && world.state === 'playing'; t++) {
    const fired = input.isFiring()
    const dir = input.getMoveDirection()
    if (fired && dir) {
      total++
      const s = lab.get(`${gi}:${t}`)
      if (!s || s.size === 0) noLabelAtAll++
      else {
        anyLabel++
        if (![...s].some((x) => WANT.has(x))) missing++
      }
    }
    sim.tick()
    input.advance()
    world.consumeEvents()
  }
}
console.log(`开火且有方向的拍 ${total}`)
console.log(`  无标签 ${noLabelAtAll}`)
console.log(`  有标签但无 CARVE/SHOOT/HUNT ${missing}`)
console.log(`  有 CARVE/SHOOT/HUNT 之一 ${anyLabel - missing}`)

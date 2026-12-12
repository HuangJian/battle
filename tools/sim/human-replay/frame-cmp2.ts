/**
 * frame-cmp2.ts — 通用单场景 human vs exec 逐拍对照（一次性取证，2026-12-12）。
 * 用法：bun tmp/frame-cmp2.ts <scenePath.json.gz> [replays] [budgetMult]
 */
import { readFileSync } from 'node:fs'
import { CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { GoalController } from '../../../src/nn/goal-controller'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { readScenario, worldFromScenario } from './scenario-common'
import type { GameEvent } from '../../../src/types'

const [scenePath, replayPath, multRaw] = process.argv.slice(2)
const REPLAYS = replayPath ?? 'nn-demo/human-classic35-hard-x185.ndjson'
const MULT = multRaw ? Number(multRaw) : 1.5
const sc = readScenario(scenePath)
const meta = sc.meta
const budget = Math.min(Math.round(meta.budget * MULT), 3000)

const raw = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const parsed = parseReplayFile(raw[meta.game]!)
if ('error' in parsed) throw new Error(`replay ${meta.game}: ${parsed.error}`)
const replay = parsed.replay

const wE = worldFromScenario(sc)
const ctl = new GoalController(wE, {})
ctl.setGoals(meta.goals)
const simE = new Simulation(wE, ctl)

const wH = worldFromScenario(sc)
const hIn = new ReplayInput(replay.frames)
hIn.seekTo(meta.startTick + 1)
const simH = new Simulation(wH, hIn)
simH.input2 = hIn.input2 ?? null

console.log(
  `# ${meta.id} game=${meta.game} stage=${meta.stage} start=${meta.startTick} budget=${budget} success=${JSON.stringify(meta.success)}`,
)
const c2 = ctl as unknown as {
  moveDir: string | null
  firing: boolean
  path: string[]
  trackedId: number | null
  activeGoalCell?: { row: number; col: number }
}
let hitsE = 0
let hitsH = 0
for (let k = 1; k <= budget; k++) {
  simE.tick()
  ctl.endFrame()
  const evE = wE.consumeEvents()
  simH.tick()
  hIn.advance()
  const evH = wH.consumeEvents()
  const f = (w: typeof wE) => {
    const p = w.player
    return p
      ? `${(p.x / CELL).toFixed(1)},${(p.y / CELL).toFixed(1)} ${p.dir.padEnd(4)} m=${p.moving ? 1 : 0}`
      : 'dead'
  }
  const evs: string[] = []
  for (const e of evE as GameEvent[]) {
    if (e.type === 'enemy_hit') {
      hitsE++
      evs.push('E-hit')
    }
    if (e.type === 'player_hit') evs.push('E-phit')
    if (e.type === 'player_damage') evs.push('E-dmg')
  }
  for (const e of evH as GameEvent[]) {
    if (e.type === 'enemy_hit') {
      hitsH++
      evs.push('H-hit')
    }
    if (e.type === 'player_hit') evs.push('H-phit')
  }
  if (k <= 6 || k % 10 === 0 || evs.length > 0) {
    const gc = c2.activeGoalCell
    console.log(
      `${String(k).padStart(4)} | H ${f(wH)} | E ${f(wE)} mv=${c2.moveDir ?? '-'} fp=${c2.firing ? 1 : 0} pl=${
        c2.path.length
      } trk=${c2.trackedId ?? '-'} gc=${gc ? `${gc.col},${gc.row}` : '-'} blk=${ctl.stats.blockedShots} inv=${ctl.stats.invalid} | ${evs.join(',')}`,
    )
  }
}
console.log(`hits exec=${hitsE} human=${hitsH}`)

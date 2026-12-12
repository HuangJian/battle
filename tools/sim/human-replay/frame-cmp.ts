/**
 * frame-cmp.ts — 单场景 human vs exec 逐拍对照（一次性取证，2026-12-12）。
 *
 * 用法：bun tmp/frame-cmp.ts <catalogRoot> <tierDir> <sceneId> [replays]
 *   例：bun tmp/frame-cmp.ts tmp/scenarios-x185 s2 shoot-g135-t5214-7_2_t664_7_2_t685_7_2_t712
 */
import { readFileSync } from 'node:fs'
import { CELL, TICK_MS } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { World } from '../../../src/game/World'
import { GoalController } from '../../../src/nn/goal-controller'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { readScenario, worldFromScenario } from './scenario-common'
import type { GameEvent } from '../../../src/types'

const [root, tier, id, replayPath] = process.argv.slice(2)
const REPLAYS = replayPath ?? 'nn-demo/human-classic35-hard-x185.ndjson'
const sc = readScenario(`${root}/shoot/${tier}/${id}.json.gz`)
const meta = sc.meta
const budget = Math.min(Math.round(meta.budget * 1.5), 3000)

const raw = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const parsed = parseReplayFile(raw[meta.game]!)
if ('error' in parsed) throw new Error(`replay ${meta.game}: ${parsed.error}`)
const replay = parsed.replay

// ---- exec 臂
const wE = worldFromScenario(sc)
const ctl = new GoalController(wE, {})
ctl.setGoals(sc.meta.goals)
const simE = new Simulation(wE, ctl)

// ---- human 臂
const wH = worldFromScenario(sc)
const hIn = new ReplayInput(replay.frames)
hIn.seekTo(meta.startTick + 1)
const simH = new Simulation(wH, hIn)
simH.input2 = hIn.input2 ?? null

console.log(
  `# ${id} game=${meta.game} stage=${meta.stage} start=${meta.startTick} humanBudget=${meta.budget} budget=${budget}`,
)
console.log(`goals=${JSON.stringify(meta.goals)}`)
const hdr =
  ' t | human px,py dir move fire cd | exec px,py dir move fire cd goal tracked path | events'
console.log(hdr)

let hitsE = 0
let hitsH = 0
for (let k = 1; k <= budget; k++) {
  simE.tick()
  ctl.endFrame()
  const evE = wE.consumeEvents()
  simH.tick()
  hIn.advance()
  const evH = wH.consumeEvents()
  const pE = wE.player
  const f = (w: World) =>
    w.player
      ? `${(w.player.x / CELL).toFixed(1)},${(w.player.y / CELL).toFixed(1)} ${w.player.dir.padEnd(4)} m=${w.player.moving ? 1 : 0} f=${
          w.frame * TICK_MS - w.player.lastFire >= w.player.nextFireInterval ? 'R' : '.'
        }`
      : 'dead'
  const gc = (ctl as unknown as { activeGoalCell?: { row: number; col: number } }).activeGoalCell
  const c2 = ctl as unknown as {
    moveDir: string | null
    firing: boolean
    path: string[]
    stuck: number
    replanTimer: number
    goalIdx: number
    goalCount: number
  }
  const st = ctl.stats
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
  if (k <= 8 || k % 5 === 0 || evs.length > 0) {
    console.log(
      `${String(k).padStart(3)} | ${f(wH)} | ${f(wE)} gc=${gc ? `${gc.col},${gc.row}` : '-'} trk=${
        (ctl as unknown as { trackedId?: number }).trackedId ?? '-'
      } mv=${c2.moveDir ?? '-'} fp=${c2.firing ? 1 : 0} pl=${c2.path.length} stk=${c2.stuck} gi=${c2.goalIdx}/${
        c2.goalCount
      } lf=${pE ? Math.round(pE.lastFire) : '-'} ni=${pE ? Math.round(pE.nextFireInterval) : '-'} blk=${
        st.blockedShots
      } inv=${st.invalid} | ${evs.join(',')}`,
    )
  }
}
console.log(`hits exec=${hitsE} human=${hitsH}`)

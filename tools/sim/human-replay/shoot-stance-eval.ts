/**
 * shoot-stance-eval.ts —— 「选位器在人类 SHOOT 切入快照上的同格率」评估。
 *
 * 用法：
 *   bun tools/sim/human-replay/shoot-stance-eval.ts --games 202
 *
 * 口径：对 x202 每条 ≥min-len 拍的人类 SHOOT 段，在段首 `start` 拍的真实世界快照上
 * 调用 `pickStanceCell`（默认权重 + `shootPickStay` 开/关各跑一遍），与人类按下的
 * 据守格（= 段首玩家所在格）比较。注意：这是**选位器口径**，不是接管闭环的实际落点；
 * 闭环落点（`long-shoot-cmp.ts`）会因 200 拍世界发散而低得多，二者不可混用。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Simulation } from '../../../src/game/Simulation'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { setupWorld } from './goal-human-floor'
import { longShootSegmentsOf } from './long-shoot-cmp-run'
import { tankCell } from '../../../src/ai/rule/grid'
import { pickStanceCell } from '../../../src/ai/rule/goal-shoot'

const argv = process.argv.slice(2)
const argNum = (flag: string, dflt: number): number => {
  const j = argv.indexOf(flag)
  if (j < 0) return dflt
  const v = Number(argv[j + 1])
  return Number.isFinite(v) ? v : dflt
}
const argStr = (flag: string, dflt: string): string => {
  const j = argv.indexOf(flag)
  return j >= 0 && argv[j + 1] ? argv[j + 1]! : dflt
}
const games = Math.max(1, Math.floor(argNum('--games', 202)))
const minLen = Math.max(1, Math.floor(argNum('--min-len', 200)))
const REPLAYS = argStr('--replays', 'nn-demo/human-classic35-hard-x202.ndjson')
const LABELS = argStr('--labels', 'tmp/human-goal-labels-x202')

interface Bucket {
  n: number
  none: number
  same: number
  le1: number
  le2: number
  dists: number[]
}
const fresh = (): Bucket => ({ n: 0, none: 0, same: 0, le1: 0, le2: 0, dists: [] })
const noStay = fresh()
const stay = fresh()
const add = (b: Bucket, pick: number, hc: { col: number; row: number }): void => {
  b.n++
  if (pick < 0) {
    b.none++
    return
  }
  const pc = pick % 25
  const pr = Math.floor(pick / 25)
  const d = Math.abs(pc - hc.col) + Math.abs(pr - hc.row)
  b.dists.push(d)
  if (d === 0) b.same++
  if (d <= 1) b.le1++
  if (d <= 2) b.le2++
}

const lines = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
for (let g = 0; g < Math.min(games, lines.length); g++) {
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) continue
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  let segs: { start: number; end: number }[] = []
  try {
    segs = longShootSegmentsOf(join(LABELS, `${g}.ndjson`), frames, minLen)
  } catch {
    continue
  }
  if (!segs.length) continue
  const starts = new Map<number, number>()
  for (const sg of segs) starts.set(sg.start, (starts.get(sg.start) ?? 0) + 1)
  const w = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(w, input)
  sim.input2 = input.input2 ?? null
  const maxT = Math.min(frames, Math.max(...segs.map((s) => s.start)))
  for (let t = 1; t <= maxT; t++) {
    sim.tick()
    input.advance()
    if (w.state !== 'playing') break
    const count = starts.get(t)
    if (!count) continue
    const p = w.player
    if (!p || !p.alive) continue
    const hc = tankCell(p)
    for (let k = 0; k < count; k++) {
      const a = pickStanceCell(
        w,
        p,
        w.allTanks,
        1,
        40,
        240,
        0.2,
        1.6,
        1.0,
        0.8,
        0,
        1.2,
        false,
        2.0,
        0.8,
      )
      const b = pickStanceCell(
        w,
        p,
        w.allTanks,
        1,
        40,
        240,
        0.2,
        1.6,
        1.0,
        0.8,
        0,
        1.2,
        true,
        2.0,
        0.8,
      )
      add(noStay, a, hc)
      add(stay, b, hc)
    }
  }
}
const pct = (a: number, b: number): string => ((100 * a) / Math.max(1, b)).toFixed(1) + '%'
for (const [label, b] of [
  ['no-stay ', noStay],
  ['stay    ', stay],
] as const) {
  b.dists.sort((x, y) => x - y)
  const p50 = b.dists.length ? b.dists[Math.floor(b.dists.length / 2)] : -1
  console.log(
    `${label} n ${b.n} · none ${b.none} · same-cell ${pct(b.same, b.n)} (${b.same}/${b.n}) · <=1 ${pct(b.le1, b.n)} · <=2 ${pct(b.le2, b.n)} · p50 ${p50}`,
  )
}

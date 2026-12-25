/**
 * rule-ai-goal-cmp.ts — **同一世界**比较人类录像的目标与 Rule AI 目标层（2026-12-12）。
 *
 * 做法：跑人类臂（原始输入），在**人类自己**的每一拍世界状态上调用 `inferGoals(world)`，
 * 与同一拍的录像目标标签（`labels.ndjson`）对比。世界是同一个，所以敌人 id / 格子可直接比，
 * 不会出现「两边世界早发散」的噪声。
 *
 * 标签口径（`tmp/goal-labels-v2-x185`，只有 1–7）：**ATTACK(2) = 人类在追敌**（≈ 我们的 HUNT 8），
 * SHOOT(7) = 站定开火，DEFEND(1) / PICKUP(3) / CARVE(4) / NAVIGATE(5) / HOLD(6)。
 * 敌人目标在 `meta.targetEnemyId`；空间目标在 `targetCol/targetRow`。
 *
 * 默认只看命尽局（整局面板 rows 里 `dead === true`），因为命尽局是目标层最该负责的地方。
 *
 * 用法：
 *   bun tools/sim/human-replay/rule-ai-goal-cmp.ts --out tmp/goal-cmp
 *   bun tools/sim/human-replay/rule-ai-goal-cmp.ts --games 8,52,65
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import { centerCell } from '../../../src/ai/rule/grid'
import { laneAhead, ringBricksLeft } from '../../../src/ai/rule/seal'
import type { GoalTokenLike } from '../../../src/ai/rule/types'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import type { Replay } from '../../../src/replay/types'
import type { Tank } from '../../../src/types'
import { setupWorld } from './goal-human-floor'
import { resolveEntityByMatchKey } from './goal-human-map'

interface Args {
  rows: string
  labels: string
  replays: string
  out: string
  games: number[]
  ticks: number
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : dflt
}

const argv = process.argv.slice(2)
const pick = (flag: string, dflt: string): string => {
  const i = argv.indexOf(flag)
  return i < 0 ? dflt : argv[i + 1]!
}
const args: Args = {
  rows: pick('--rows', 'tmp/agg-split/rows.ndjson'),
  labels: pick('--labels', 'tmp/goal-labels-v2-x185'),
  replays: pick('--replays', 'nn-demo/human-classic35-hard-x185.ndjson'),
  out: pick('--out', 'tmp/goal-cmp'),
  games: pick('--games', '').split(',').filter(Boolean).map(Number),
  ticks: Math.floor(argNum(argv, '--ticks', 12000)),
}

const TYPE_NAMES: Record<number, string> = {
  0: 'NONE',
  1: 'DEFEND',
  2: 'ATTACK',
  3: 'PICKUP',
  4: 'CARVE',
  5: 'NAVIGATE',
  6: 'HOLD',
  7: 'SHOOT',
  8: 'HUNT',
}

interface Label {
  type: number
  targetCol: number
  targetRow: number
  meta?: Record<string, number | string | boolean>
}

interface LabelsLine {
  game: number
  tick: number
  player: { col: number; row: number } | null
  labels: Label[]
}

// ---------------------------------------------------------------- rows / games

const rows = readFileSync(args.rows, 'utf8')
  .trim()
  .split('\n')
  .map((l) => JSON.parse(l) as { game: number; dead: boolean })
const deadGames = args.games.length > 0 ? args.games : rows.filter((r) => r.dead).map((r) => r.game)
const want = new Set(deadGames)

// ---------------------------------------------------------------- labels

const byGame = new Map<number, Map<number, Label[]>>()
{
  const text = readFileSync(join(args.labels, 'labels.ndjson'), 'utf8')
  const re = /^\{"game":(\d+),/
  for (const line of text.split('\n')) {
    if (line.length < 10) continue
    const m = re.exec(line)
    if (!m) continue
    const g = Number(m[1])
    if (!want.has(g)) continue
    const o = JSON.parse(line) as LabelsLine
    let ticks = byGame.get(g)
    if (!ticks) {
      ticks = new Map()
      byGame.set(g, ticks)
    }
    ticks.set(o.tick, o.labels)
  }
}

const lines = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const replayOf = new Map<number, Replay>()
for (const g of deadGames) {
  const parsed = parseReplayFile(lines[g]!)
  if (!('error' in parsed)) replayOf.set(g, parsed.replay)
}

// ---------------------------------------------------------------- compare helpers

/** 我们的「交战」目标：HUNT 或 SHOOT 的 trackId（优先 canonical 槽序里的第一个）。 */
function ourCombat(goals: readonly GoalTokenLike[]): { type: number; id: number; cell: number } {
  for (const g of goals) {
    if ((g.type === 8 || g.type === 7) && g.trackId !== undefined) {
      return { type: g.type, id: g.trackId, cell: g.cell ?? -1 }
    }
  }
  return { type: 0, id: -1, cell: -1 }
}

/**
 * 人类的交战目标：优先 SHOOT(7)，其次 ATTACK(2)。
 * 标签里的 `targetEnemyId` 是导出进程的编号，与本进程的 id 不可比；用 `matchKey`（tier/bonus/格）
 * 在本世界解析成实体（同名延长线上的邻居允许漂 ≤3 格）。
 */
function humanCombat(
  w: World,
  labels: readonly Label[],
): { type: number; id: number; cell: number } {
  for (const t of [7, 2] as const) {
    for (const l of labels) {
      if (l.type !== t) continue
      const raw = l.meta?.matchKey
      const mk = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
      const cell = l.targetRow * 25 + l.targetCol
      if (!Number.isFinite(mk)) return { type: t, id: -1, cell }
      const tank = resolveEntityByMatchKey(w, mk, { col: l.targetCol, row: l.targetRow })
      return { type: t, id: tank?.id ?? -1, cell }
    }
  }
  return { type: 0, id: -1, cell: -1 }
}

/** 人类是否给了某个类型（1 DEFEND / 3 PICKUP）。 */
const has = (labels: readonly Label[], type: number): boolean => labels.some((l) => l.type === type)

function dBase(t: Tank): number {
  const c = centerCell(t)
  return Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
}

/** 全场「离基地最近」的活敌（dBase 相同取小 id），与 `inferGoals` 的主威胁打分无关。 */
function minBaseTank(w: World): Tank | null {
  let best: Tank | null = null
  for (const t of w.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    if (!best || dBase(t) < dBase(best) || (dBase(t) === dBase(best) && t.id < best.id)) best = t
  }
  return best
}

function dangerOf(w: World): string[] {
  const out: string[] = []
  for (const t of w.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    const d = dBase(t)
    if (d <= 8) out.push(`near${d}`)
    const lane = laneAhead(w, t)
    if (lane === 'base') out.push('lane')
    else if (lane === 'ring') out.push('ring')
  }
  if (ringBricksLeft(w) <= 2) out.push('wall')
  return out
}

const typeOf = (t: number): string => TYPE_NAMES[t] ?? String(t)

interface Tally {
  ticks: number
  dangerTicks: number
  bothCombat: number
  targetAgree: number
  /** 双方目标是不是「全场离基地最近的那辆」。 */
  humanIsMinBase: number
  ourIsMinBase: number
  /** 人类 DEFEND 而我们不 DEFEND 时，我们的交战目标 dBase 分布。 */
  defendGapBands: Record<string, number>
  /** 同上的触发门分解：环墙剩余砖 / lane / 是否在 defendDist 内。 */
  defendGapGate: Record<string, number>
  typeMatrix: Record<string, number>
  humanDefendOurs: Record<string, number>
  ourDefendHuman: Record<string, number>
  ourPickupHuman: Record<string, number>
  humanPickupOurs: Record<string, number>
  gapPositive: number
  gapNegative: number
  gaps: number[]
  samples: string[]
}

const tally: Tally = {
  ticks: 0,
  dangerTicks: 0,
  bothCombat: 0,
  targetAgree: 0,
  humanIsMinBase: 0,
  ourIsMinBase: 0,
  defendGapBands: {},
  defendGapGate: {},
  typeMatrix: {},
  humanDefendOurs: {},
  ourDefendHuman: {},
  ourPickupHuman: {},
  humanPickupOurs: {},
  gapPositive: 0,
  gapNegative: 0,
  gaps: [],
  samples: [],
}

const bump = (m: Record<string, number>, key: string): void => {
  m[key] = (m[key] ?? 0) + 1
}

for (const game of deadGames) {
  const replay = replayOf.get(game)
  const labelTicks = byGame.get(game)
  if (!replay || !labelTicks) continue
  const w = setupWorld(replay)
  const input = new ReplayInput(replay.frames)
  const sim = new Simulation(w, input)
  sim.input2 = input.input2 ?? null
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const budget = Math.min(args.ticks, frames + 2400)
  for (let k = 0; k < budget; k++) {
    const labels = labelTicks.get(k)
    if (labels && labels.length > 0) {
      const goals = inferGoals(w)
      const ours = ourCombat(goals)
      const hum = humanCombat(w, labels)
      const ourDefend = goals.some((g) => g.type === 1)
      const ourPickup = goals.some((g) => g.type === 3)
      const humDefend = has(labels, 1)
      const humPickup = has(labels, 3)
      const danger = dangerOf(w)
      tally.ticks += 1
      if (danger.length > 0) tally.dangerTicks += 1
      bump(tally.typeMatrix, `${typeOf(ours.type)}|human=${typeOf(hum.type)}`)
      if (ours.id >= 0 && hum.id >= 0) {
        tally.bothCombat += 1
        if (ours.id === hum.id) tally.targetAgree += 1
        else {
          const us = w.allTanks.find((t) => t.id === ours.id)
          const hu = w.allTanks.find((t) => t.id === hum.id)
          if (us && hu) {
            const gap = dBase(hu) - dBase(us)
            tally.gaps.push(gap)
            if (gap > 0) tally.gapPositive += 1
            else if (gap < 0) tally.gapNegative += 1
          }
        }
      }
      if (humDefend && !ourDefend) {
        bump(tally.humanDefendOurs, typeOf(ours.type))
        const mb = minBaseTank(w)
        if (mb) {
          const d = dBase(mb)
          const band = d <= 4 ? 'd0-4' : d <= 8 ? 'd5-8' : d <= 12 ? 'd9-12' : 'd13+'
          bump(tally.defendGapBands, band)
          const lane = laneAhead(w, mb)
          const ring = ringBricksLeft(w)
          const inside = d <= 8 ? 'in8' : 'out8'
          bump(
            tally.defendGapGate,
            `${inside}/${lane}/ring${ring <= 2 ? '≤2' : ring <= 6 ? '3-6' : '>6'}`,
          )
        }
      }
      if (ours.id >= 0 && hum.id >= 0) {
        const mb = minBaseTank(w)
        if (mb) {
          if (hum.id === mb.id) tally.humanIsMinBase += 1
          if (ours.id === mb.id) tally.ourIsMinBase += 1
        }
      }
      if (ourDefend && !humDefend) bump(tally.ourDefendHuman, typeOf(hum.type))
      if (ourPickup && !humPickup) bump(tally.ourPickupHuman, typeOf(hum.type))
      if (humPickup && !ourPickup) bump(tally.humanPickupOurs, typeOf(ours.type))
      if (tally.samples.length < 40 && ours.id >= 0 && hum.id >= 0 && ours.id !== hum.id) {
        const us = w.allTanks.find((t) => t.id === ours.id)
        const hu = w.allTanks.find((t) => t.id === hum.id)
        const pc = w.player ? centerCell(w.player) : null
        const desc = (t: Tank | undefined): string => {
          if (!t) return '?'
          const c = centerCell(t)
          return `#${t.id}${t.kind[0]}@${c.col},${c.row}(d${dBase(t)},hp${t.hp})`
        }
        tally.samples.push(
          `g${game} k=${k} ours=${desc(us)} human=${desc(hu)} player=${pc ? `${pc.col},${pc.row}` : '-'} baseHp=${w.baseHp} danger=${danger.join(',') || '-'}`,
        )
      }
    }
    sim.tick()
    input.advance()
    if (w.state !== 'playing') break
  }
}

const pct = (a: number, b: number): string => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`
const p50 = (xs: number[]): number => {
  const v = xs.slice().sort((a, b) => a - b)
  if (v.length === 0) return 0
  return v[Math.floor((v.length - 1) / 2)]!
}
const fmt = (m: Record<string, number>): string =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ') || '-'

const out = [
  '# Rule AI 目标层 vs 人类录像目标（同世界、命尽局）',
  '',
  `局：${deadGames.join(',')} · 有标签的拍 ${tally.ticks}（其中基地有危险 ${tally.dangerTicks}）`,
  `- 双方都有交战目标：${tally.bothCombat} 拍；目标同一辆：${pct(tally.targetAgree, tally.bothCombat)}`,
  `- 目标就是「全场离基地最近的那辆」：人类 ${pct(tally.humanIsMinBase, tally.bothCombat)} · 我们 ${pct(tally.ourIsMinBase, tally.bothCombat)}`,
  `- 人类 DEFEND 而我们没有：最近敌 dBase 分布 ${fmt(tally.defendGapBands)}`,
  `- 同上，门分解（in8/out8 · lane · 环墙）：${fmt(tally.defendGapGate)}`,
  `- 目标不同时，人类目标 dBase − 我方目标 dBase：p50 ${p50(tally.gaps)}（n=${tally.gaps.length}；正 = 人类的目标离基地更远 ${tally.gapPositive}，负 = 我们的目标更远 ${tally.gapNegative}）`,
  `- 交战类型矩阵（我方|人类）：${fmt(tally.typeMatrix)}`,
  `- 人类 DEFEND 而我们没有（按我方类型）：${fmt(tally.humanDefendOurs)}`,
  `- 我们 DEFEND 而人类没有（按人类类型）：${fmt(tally.ourDefendHuman)}`,
  `- 我们 PICKUP 而人类没有（按人类类型）：${fmt(tally.ourPickupHuman)}`,
  `- 人类 PICKUP 而我们没有（按我方类型）：${fmt(tally.humanPickupOurs)}`,
  '',
  '## 目标不同的样本（前 40）',
  '',
  ...tally.samples.map((s) => `- ${s}`),
].join('\n')

mkdirSync(args.out, { recursive: true })
writeFileSync(join(args.out, 'goal-cmp.md'), out, 'utf8')
console.log(out)

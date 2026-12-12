/**
 * human-goal-base.ts — 人类目标序列回放验证（2026-12-12，用户方案）。
 *
 * 从 174 段终局快照起跑执行器，但**每一拍的目标由人类标签给出**
 * （`tmp/goal-labels-v2-x185/labels.ndjson`：HUNT/DEFEND/NAVIGATE/… + matchKey），
 * 执行器只负责执行。用来分离两层缺口：
 *   · 若「人类目标 + 执行器」不再基地被拆 ⇒ 缺口在**目标选择**（Stage 2 目标头该学的）；
 *   · 若仍基地被拆 ⇒ 缺口在**执行**（目标给了也做不到）。
 *
 * 与 `hunt-gap` 的区别：目标不再由快照敌车列表固定注入，而是逐拍跟随人类标签；
 * 标签里的实体目标用 matchKey 在**执行器世界**重锚（`buildGoalsFromLabels`），
 * 不拿人类局的 genId（跨进程会漂移）。
 *
 * 用法：
 *   bun tools/sim/human-replay/human-goal-base.ts --only hunt-g125 --trace
 *   bun tools/sim/human-replay/human-goal-base.ts --danger    # 跑完整 174 + 棘轮
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Simulation } from '../../../src/game/Simulation'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_SHOOT, GoalController } from '../../../src/nn/goal-controller'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/nn/goal/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/nn/goal/threat'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import type { Replay } from '../../../src/replay/types'
import { readScenario, worldFromScenario } from './scenario-common'
import { buildGoalsFromLabels, goalSignature, type GameLabels } from './goal-human-map'
import { emptyGameLabels, ingestLabelsFile, labelsAt } from './goal-human-floor'

const DECIDE_EVERY = 12
const COMBAT_GOALS = new Set([GOAL_HUNT, GOAL_DEFEND, GOAL_SHOOT])

interface Args {
  catalog: string
  labels: string
  replays: string
  only: string | null
  danger: boolean
  dangerOnly: boolean
  /** 只跟战斗类目标（HUNT/DEFEND/SHOOT），忽略 PICKUP/NAVIGATE/CARVE/FREEZE。 */
  combatOnly: boolean
  /** 基地威胁兜底（A/B）：目标远离/为空时把贴到基地射界的车插成 HUNT。 */
  baseFallback: boolean
  /** 兜底门：目标数上限 / 环墙砖上限 / tracked 距基地格距 / 严格判据的目标数上限。 */
  fallbackGoals: number
  fallbackWide: number
  fallbackRing: number
  fallbackTracked: number
  /** 绕基地换侧（A/B）：威胁在基地另一侧时先换侧布位。 */
  sideSwitch: boolean
  /** 冰面横向提交（A/B）：冰上横向走时不做垂向纠偏，等轴翻转。 */
  iceCommit: boolean
  dangerFile: string
  limit: number
  ticks: number
  quiet: boolean
  out: string
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : dflt
}

function parseArgs(argv: string[]): Args {
  return {
    catalog: argv.includes('--catalog')
      ? argv[argv.indexOf('--catalog') + 1]!
      : 'tmp/scenarios-x185',
    labels: argv.includes('--labels')
      ? argv[argv.indexOf('--labels') + 1]!
      : 'tmp/goal-labels-v2-x185',
    replays: argv.includes('--replays')
      ? argv[argv.indexOf('--replays') + 1]!
      : 'nn-demo/human-classic35-hard-x185.ndjson',
    only: argv.includes('--only') ? argv[argv.indexOf('--only') + 1]! : null,
    danger: argv.includes('--danger'),
    dangerOnly: argv.includes('--danger-only'),
    combatOnly: argv.includes('--combat-only'),
    baseFallback: !argv.includes('--no-base-fallback'),
    fallbackGoals: Math.floor(argNum(argv, '--fallback-goals', 2)),
    fallbackWide: Math.floor(argNum(argv, '--fallback-wide', 2)),
    fallbackRing: Math.floor(argNum(argv, '--fallback-ring', 6)),
    fallbackTracked: Math.floor(argNum(argv, '--fallback-tracked', 14)),
    sideSwitch: argv.includes('--side-switch'),
    iceCommit: !argv.includes('--no-ice-commit'),
    dangerFile: argv.includes('--danger-file')
      ? argv[argv.indexOf('--danger-file') + 1]!
      : join(import.meta.dir, 'base-danger.json'),
    limit: Math.floor(argNum(argv, '--limit', 0)),
    ticks: Math.floor(argNum(argv, '--ticks', 0)),
    quiet: argv.includes('--quiet'),
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/human-goal-base',
  }
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  const rec = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) rec(p)
      else if (name.endsWith('.json.gz')) out.push(p)
    }
  }
  rec(root)
  return out.sort()
}

function makeCtl(w: ReturnType<typeof worldFromScenario>): GoalController {
  return new GoalController(w, {
    replanEvery: 30,
    stallAbandonTicks: 0,
    dodge: false,
    shootMinScore: BLIND_MIN_PROB,
    leadMinProb: LEAD_MIN_PROB,
    crossWait: true,
    turnFire: true,
    turnFireRelease: false,
    threatAvoid: true,
    threatLanePenalty: THREAT_LANE_PENALTY,
    threatLaneCells: THREAT_LANE_MAX_CELLS,
    threatHold: false,
    threatStep: true,
    stopFire: false,
    holdFire: true,
    turnDefer: true,
    holdFireSafe: false,
    holdFireSlackExit: false,
    holdFireOpen: false,
    fireStep: true,
    fireStepToward: true,
    laneStep: false,
    laneWait: false,
    coverStop: false,
    laneTiming: false,
    routeClear: false,
    fireRoute: true,
    coverRoute: false,
    slackCombat: true,
    breachFire: false,
    huntLoose: false,
    baseFlatFace: 0,
    stanceHold: 0,
    stanceHoldRange: 0,
    huntAnyTarget: true,
    threatStepHunt: false,
    muzzleGate: false,
    muzzleGateTicks: 12,
    huntRelaxMatch: true,
    huntSafeStance: false,
    turnFireHunt: false,
    huntEscort: false,
    blockAim: false,
    faceWaitBreak: false,
    opfireHunt: false,
    huntNearStance: true,
    huntSoloTune: true,
    huntEvade: true,
    huntBaseFallback: args.baseFallback,
    huntBaseFallbackMaxGoals: args.fallbackGoals,
    huntBaseFallbackWideGoals: args.fallbackWide,
    huntBaseFallbackRing: args.fallbackRing,
    huntBaseFallbackTrackedDist: args.fallbackTracked,
    huntSideSwitch: args.sideSwitch,
    huntIceCommit: args.iceCommit,
  })
}

interface Row {
  id: string
  game: number
  startTick: number
  cleared: boolean
  baseDead: boolean
  dead: boolean
  ticks: number
  injects: number
  unmappable: number
  labelTypes: Record<string, number>
  endState: string
}

const args = parseArgs(process.argv.slice(2))
const replayLines = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const replays = new Map<number, Replay>()
for (let g = 0; g < replayLines.length; g++) {
  const parsed = parseReplayFile(replayLines[g]!)
  if (!('error' in parsed)) replays.set(g, parsed.replay)
}

let files = walkFiles(args.catalog).filter(
  (p) => relative(args.catalog, p).split(/[\\/]/)[0] === 'hunt',
)
if (args.only) files = files.filter((p) => p.includes(args.only!))
let pinned: Set<string> | null = null
if (args.danger || args.dangerOnly) {
  const d = JSON.parse(readFileSync(args.dangerFile, 'utf8')) as { execBaseDeadIds: string[] }
  pinned = new Set(d.execBaseDeadIds)
}
if (args.dangerOnly && pinned) {
  files = files.filter((p) => [...pinned!].some((id) => p.includes(id)))
}
if (args.limit > 0) files = files.slice(0, args.limit)

// 标签加载：只为本目录里出现的 game 建表（尺寸取回放帧数，标签 tick 越界自动忽略）。
const byGame = new Map<number, GameLabels>()
const gamesNeeded = new Set<number>()
for (const f of files) gamesNeeded.add(readScenario(f).meta.game)
for (const g of gamesNeeded) {
  const r = replays.get(g)
  if (!r) continue
  const frames = unpackFrames(r.frames)?.p1.length ?? 0
  byGame.set(g, emptyGameLabels(frames))
}
console.log(`loading labels (${gamesNeeded.size} games)…`)
ingestLabelsFile(join(args.labels, 'labels.ndjson'), byGame)

const rows: Row[] = []
for (const f of files) {
  const sc = readScenario(f)
  const meta = sc.meta
  const gl = byGame.get(meta.game)
  if (!gl) {
    console.log(`!! ${meta.id}: no labels for game ${meta.game}`)
    continue
  }
  const w = worldFromScenario(sc)
  const targetIds = w.allTanks.filter((t) => t.alive && t.allegiance === 'enemy').map((t) => t.id)
  const ctl = makeCtl(w)
  const sim = new Simulation(w, ctl)
  const budget = args.ticks > 0 ? args.ticks : Math.min(Math.round(meta.budget * 4), 3000)
  let prev = buildGoalsFromLabels(w, []).goals // 空
  let lastSig = ''
  let lastDecision = -1000
  let injects = 0
  let unmappable = 0
  const labelTypes: Record<string, number> = {}
  let k = 0
  for (k = 1; k <= budget; k++) {
    const tick = meta.startTick + k
    const labels = labelsAt(gl, tick)
    const mapped = buildGoalsFromLabels(w, labels)
    if (k === 1 && (args.only || args.limit > 0)) {
      console.log(
        `# ${meta.id} t=${tick} labels=${labels.length} goals=${mapped.goals
          .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}`)
          .join(',')} unmappable=${mapped.unmappable} carry=${mapped.carryPrevious}`,
      )
    }
    unmappable += mapped.unmappable
    for (const l of labels) {
      if (l.type < 1 || l.type > 7) continue
      labelTypes[`t${l.type}`] = (labelTypes[`t${l.type}`] ?? 0) + 1
    }
    if (mapped.goals.length > 0) {
      const chosen = args.combatOnly
        ? mapped.goals.filter((g) => COMBAT_GOALS.has(g.type))
        : mapped.goals
      if (chosen.length > 0) prev = chosen
    }
    const sig = goalSignature(prev)
    if (
      prev.length > 0 &&
      (lastDecision < 0 || sig !== lastSig || k - lastDecision >= DECIDE_EVERY)
    ) {
      // 基地威胁兜底生效期间让位：否则下一个 12 拍标签注入会把兜底目标顶掉（g129 的 921）。
      if (!ctl.baseFallbackActive) {
        ctl.setGoals(prev)
        injects += 1
        lastDecision = k
        lastSig = sig
      }
    }
    sim.tick()
    ctl.endFrame()
    w.consumeEvents()
    if (w.state !== 'playing') break
  }
  const aliveTargets = targetIds.some((id) => {
    const t = w.allTanks.find((x) => x.id === id)
    return !!t && t.alive
  })
  rows.push({
    id: meta.id,
    game: meta.game,
    startTick: meta.startTick,
    cleared: !aliveTargets,
    baseDead: w.tileMap.isBaseDestroyed(),
    dead: !w.player?.alive,
    ticks: k,
    injects,
    unmappable,
    labelTypes,
    endState: w.state,
  })
}

mkdirSync(args.out, { recursive: true })
writeFileSync(
  join(args.out, 'rows.ndjson'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  'utf8',
)
const baseDead = rows.filter((r) => r.baseDead)
const cleared = rows.filter((r) => r.cleared)
console.log(
  `\n# 人类目标序列回放：${rows.length} 段 · 清场 ${cleared.length}（${((100 * cleared.length) / Math.max(1, rows.length)).toFixed(1)}%）· 基地被拆 ${baseDead.length}`,
)
console.log('| 段 | 拍 | 结局 | 目标注入 | unmappable | 标签类型 |\n|---|---:|---|---:|---:|---|')
for (const r of rows) {
  console.log(
    `| ${r.id.slice(5, 16)} | ${r.ticks} | ${r.cleared ? 'cleared' : r.baseDead ? 'BASE' : r.endState} | ${r.injects} | ${r.unmappable} | ${Object.entries(
      r.labelTypes,
    )
      .map(([t, n]) => `${t}:${n}`)
      .join(' ')} |`,
  )
}
if (pinned) {
  const got = new Set(baseDead.map((r) => r.id))
  const extra = [...got].filter((id) => !pinned!.has(id))
  console.log(`\n## 危险段棘轮（人类目标臂）`)
  console.log(`- 基线基地被拆 ${pinned.size} 段；本次 ${got.size} 段`)
  if (extra.length) {
    console.log(`✗ 新增：${extra.map((id) => id.slice(5, 16)).join(' · ')}`)
    process.exitCode = 1
  } else console.log('✓ 无新增')
}

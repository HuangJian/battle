/**
 * auto-goal-base.ts — **纯规则目标识别**（`src/nn/goal/auto-goal.ts`）的地板面板。
 *
 * 与 `human-goal-base.ts` 的区别：目标不再来自人类标签，而是每 12 拍由 `inferGoals(world)`
 * 从**执行器自己的世界**算出来（主 HUNT = 最逼近基地的车 + 可选 DEFEND 守位）。
 * 同时读人类标签做**对齐度**诊断：同一拍人类的主目标（HUNT/SHOOT）位置 vs 自动主目标位置，
 * 曼哈顿距离 ≤2 格记「对齐」。
 *
 * 用法：
 *   bun tools/sim/human-replay/auto-goal-base.ts --danger-only
 *   bun tools/sim/human-replay/auto-goal-base.ts --danger-only --no-base-fallback --no-ice-commit
 *   bun tools/sim/human-replay/auto-goal-base.ts --danger --keep-order   # 外部目标顺序 + 只插基地威胁
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Simulation } from '../../../src/game/Simulation'
import { GoalController } from '../../../src/nn/goal-controller'
import { inferGoals, mergeBaseThreat } from '../../../src/nn/goal/auto-goal'
import { centerCell } from '../../../src/nn/goal/grid'
import { GOAL_HUNT, type GoalTokenLike } from '../../../src/nn/goal/types'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/nn/goal/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/nn/goal/threat'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import type { Replay } from '../../../src/replay/types'
import { readScenario, worldFromScenario } from './scenario-common'
import type { GameLabels } from './goal-human-map'
import { emptyGameLabels, ingestLabelsFile, labelsAt } from './goal-human-floor'

const DECIDE_EVERY = 12
import { entityGoal, enemySlot } from './goal-human-map'

interface Args {
  catalog: string
  labels: string
  replays: string
  only: string | null
  danger: boolean
  dangerOnly: boolean
  /** 保留快照目标集与槽序，只把基地威胁提到队首（§15.7 下一步）。 */
  keepOrder: boolean
  /** 顺路拾取规则（缺省开；`--no-pickup` 对照臂）。 */
  pickup: boolean
  /** 顺路拾取半径（格，缺省 8；0 = 关）。 */
  pickupRadius: number
  /** 高价值道具先于 DEFEND 的近距离门（格，缺省 6）。 */
  pickupFirstRadius: number
  dangerFile: string
  limit: number
  ticks: number
  quiet: boolean
  trace: boolean
  out: string
  baseFallback: boolean
  iceCommit: boolean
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
    keepOrder: argv.includes('--keep-order'),
    pickup: !argv.includes('--no-pickup'),
    pickupRadius: Math.floor(argNum(argv, '--pickup-radius', 8)),
    pickupFirstRadius: Math.floor(argNum(argv, '--pickup-first-radius', 6)),
    dangerFile: argv.includes('--danger-file')
      ? argv[argv.indexOf('--danger-file') + 1]!
      : join(import.meta.dir, 'base-danger.json'),
    limit: Math.floor(argNum(argv, '--limit', 0)),
    ticks: Math.floor(argNum(argv, '--ticks', 0)),
    quiet: argv.includes('--quiet'),
    trace: argv.includes('--trace'),
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/auto-goal-base',
    baseFallback: !argv.includes('--no-base-fallback'),
    iceCommit: !argv.includes('--no-ice-commit'),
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
  /** 对齐采样：人类主目标存在且自动主目标位置差 ≤2 格的拍数 / 可比拍数。 */
  alignHit: number
  alignTotal: number
  /** 类型对齐：人类主目标类型（HUNT/SHOOT→HUNT，DEFEND→DEFEND）自动是否给了同类型。 */
  typeHit: number
  typeTotal: number
  defGiven: number
  /** 基地威胁被提到队首的注入次数（`--keep-order` 诊断）。 */
  promotes: number
  baseBy: string
  endState: string
  /** 玩家拾取的道具（`type@tick,`，诊断用）。 */
  picks: string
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

const byGame = new Map<number, GameLabels>()
const gamesNeeded = new Set<number>()
for (const f of files) gamesNeeded.add(readScenario(f).meta.game)
for (const g of gamesNeeded) {
  const r = replays.get(g)
  if (!r) continue
  const frames = unpackFrames(r.frames)?.p1.length ?? 0
  byGame.set(g, emptyGameLabels(frames))
}
if (!args.quiet) console.log(`loading labels (${gamesNeeded.size} games)…`)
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
  // `--keep-order`：外部目标集 = 快照处全部敌车，按玩家距离槽序（与建目录同口径，
  // `hunt-gap` 的缺省集）。之后只由 `mergeBaseThreat` 把基地威胁提到队首。
  const external: GoalTokenLike[] = args.keepOrder
    ? w.allTanks
        .filter((t) => t.alive && t.allegiance === 'enemy')
        .sort((a, b) => enemySlot(w, a) - enemySlot(w, b) || a.id - b.id)
        .map((t) => entityGoal(w, t, GOAL_HUNT))
    : []
  const ctl = makeCtl(w)
  const sim = new Simulation(w, ctl)
  const budget = args.ticks > 0 ? args.ticks : Math.min(Math.round(meta.budget * 4), 3000)
  let lastDecision = -1000
  let lastSig = ''
  let injects = 0
  let alignHit = 0
  let alignTotal = 0
  let typeHit = 0
  let typeTotal = 0
  let defGiven = 0
  let promotes = 0
  let baseBy = ''
  let picks = ''
  let k = 0
  for (k = 1; k <= budget; k++) {
    const auto = inferGoals(w, {
      pickupRadius: args.pickup ? args.pickupRadius : 0,
      pickupFirstRadius: args.pickupFirstRadius,
    })
    // `--keep-order`：外部队列（去掉已死目标）只做基地威胁提队首；否则用纯规则目标集。
    const liveExternal = args.keepOrder
      ? external.filter((g) => {
          const t = g.trackId !== undefined ? w.allTanks.find((x) => x.id === g.trackId) : null
          return !!t && t.alive
        })
      : []
    const goals = args.keepOrder ? mergeBaseThreat(w, liveExternal) : auto
    const sig = goals
      .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
      .join('|')
    if (
      goals.length > 0 &&
      (lastDecision < 0 || sig !== lastSig || k - lastDecision >= DECIDE_EVERY)
    ) {
      // 兜底目标生效期间让位（否则下一拍自动目标会把兜底威胁顶掉）。
      if (!ctl.baseFallbackActive) {
        if (
          args.keepOrder &&
          liveExternal.length > 0 &&
          goals[0]!.trackId !== liveExternal[0]!.trackId
        ) {
          promotes += 1
        }
        ctl.setGoals(goals)
        injects += 1
        lastDecision = k
        lastSig = sig
        if (goals.some((g) => g.type === 1)) defGiven += 1
      }
    }
    // 对齐采样：人类标签主目标（HUNT 优先，其次 SHOOT）的位置 vs 自动主目标位置。
    if (k % 12 === 0) {
      const labels = labelsAt(gl, meta.startTick + k)
      const humanHunt = labels.find((l) => l.type === 7) ?? labels.find((l) => l.type === 6)
      const humanDef = labels.find((l) => l.type === 3)
      const autoHunt = auto.find((g) => g.type === 8)
      const autoDef = auto.find((g) => g.type === 1)
      if (humanHunt) {
        typeTotal += 1
        if (autoHunt) typeHit += 1
      } else if (humanDef) {
        typeTotal += 1
        if (autoDef) typeHit += 1
      }
      if (humanHunt && autoHunt && autoHunt.trackId !== undefined) {
        const t = w.allTanks.find((x) => x.id === autoHunt.trackId && x.alive)
        if (t) {
          const c = centerCell(t)
          const d = Math.abs(c.col - humanHunt.targetCol) + Math.abs(c.row - humanHunt.targetRow)
          alignTotal += 1
          if (d <= 2) alignHit += 1
        }
      }
    }
    sim.tick()
    ctl.endFrame()
    const evs = w.consumeEvents()
    for (const ev of evs) {
      if (ev.type === 'base_destroyed') baseBy = ev.by
      else if (ev.type === 'powerup_collected' && ev.by === 'player') {
        picks += `${ev.powerUp}@${k},`
      }
    }
    if (args.trace && k % 24 === 0) {
      const p = w.player
      const pc = p ? centerCell(p) : null
      const gl2 = goals
        .map((g) => {
          const t = g.trackId !== undefined ? w.allTanks.find((x) => x.id === g.trackId) : null
          const tc = t ? centerCell(t) : null
          return `${g.type}${tc ? `@${tc.col},${tc.row}` : ''}`
        })
        .join(' ')
      const en = w.allTanks
        .filter((t) => t.alive && t.allegiance === 'enemy')
        .map((t) => {
          const c = centerCell(t)
          return `${t.id}@${c.col},${c.row}`
        })
        .join(' ')
      console.log(`  k=${k} p=${pc ? `${pc.col},${pc.row}` : '-'} tgt=[${gl2}] | ${en}`)
    }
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
    alignHit,
    alignTotal,
    typeHit,
    typeTotal,
    defGiven,
    promotes,
    baseBy,
    endState: w.state,
    picks,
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
const hit = rows.reduce((s, r) => s + r.alignHit, 0)
const tot = rows.reduce((s, r) => s + r.alignTotal, 0)
const thit = rows.reduce((s, r) => s + r.typeHit, 0)
const ttot = rows.reduce((s, r) => s + r.typeTotal, 0)
console.log(
  `\n# 纯规则目标识别：${rows.length} 段 · 清场 ${cleared.length}（${((100 * cleared.length) / Math.max(1, rows.length)).toFixed(1)}%）· 基地被拆 ${baseDead.length} · 类型对齐 ${thit}/${ttot}（${((100 * thit) / Math.max(1, ttot)).toFixed(1)}%）· 位置对齐 ${hit}/${tot}（${((100 * hit) / Math.max(1, tot)).toFixed(1)}%）`,
)
console.log(
  '| 段 | 拍 | 结局 | 注入 | 提队首 | DEF 给过 | 类型 | 位置 |\n|---|---:|---|---:|---:|---:|---|---|',
)
for (const r of rows) {
  console.log(
    `| ${r.id.slice(5, 16)} | ${r.ticks} | ${r.cleared ? 'cleared' : r.baseDead ? `BASE(${r.baseBy})` : r.endState} | ${r.injects} | ${r.promotes} | ${r.defGiven} | ${r.typeHit}/${r.typeTotal} | ${r.alignHit}/${r.alignTotal} |`,
  )
}
if (pinned) {
  const got = new Set(baseDead.map((r) => r.id))
  const extra = [...got].filter((id) => !pinned!.has(id))
  console.log(`\n## 危险段棘轮（纯规则目标臂）`)
  console.log(`- 基线基地被拆 ${pinned.size} 段；本次 ${got.size} 段`)
  if (extra.length) {
    console.log(`✗ 新增：${extra.map((id) => id.slice(5, 16)).join(' · ')}`)
    process.exitCode = 1
  } else console.log('✓ 无新增')
}

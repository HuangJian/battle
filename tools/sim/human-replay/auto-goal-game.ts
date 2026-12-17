/**
 * auto-goal-game.ts — Rule AI（`src/ai/rule/`）的**整局面板**。
 *
 * 与 `auto-goal-base.ts` 的区别：不从危险段快照起跑，而是从**人类录像的开局世界**起跑
 * （`replay.initialSnapshot`：20 个敌人全部还在刷怪队列里），一直打到 `stageclear` / 基地被拆 /
 * 玩家阵亡 / 预算用尽。目标每 `--every` 拍（缺省 12）由 `inferGoals(world)` 重算，
 * 其余全部交给规则执行器（`GoalController`）。
 *
 * 并行（用户 2026-12-12）：`WorkerPool` 常驻 worker，按局分发 —— 不再逐局冷启动
 * （`tools/lib/worker-pool.ts`，缺省 = 物理核 − 1；`--jobs` 覆盖）。
 *
 * 读数（每局一行）：
 *   · `win` = `stageclear`（20 敌人清完且基地还在）；`baseDead` / `dead` / `timeout` 分开记；
 *   · 同局人类臂（原始录像输入）的结局，作为同世界对照；
 *   · `firstKill`（第一次击杀拍）、`ticks`、`shots`、`defInj`、`baseHp`；
 *   · `openGoal`（开局第一条目标类型）——用来核对「开局目标」是否生效。
 *
 * 用法：
 *   bun tools/sim/human-replay/auto-goal-game.ts --limit 24
 *   bun tools/sim/human-replay/auto-goal-game.ts --open --jobs 8
 *   bun tools/sim/human-replay/auto-goal-game.ts --trace 6 --trace-every 40
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultWorkerCount, WorkerPool } from '../../lib/worker-pool'
import { parseReplayFile } from '../../../src/replay/file'
import { runGameTask, type GameRow, type GameTask } from './auto-goal-game-run'

interface Args {
  replays: string
  limit: number
  ticks: number
  every: number
  jobs: number
  quiet: boolean
  out: string
  pickup: boolean
  pickupRadius: number
  pickupFirstRadius: number
  pickupWide: number
  pickupDetour: number
  shoot: boolean
  shootHold: boolean
  shootMode: 'spot' | 'enemy'
  shootWithHunt: boolean
  shootMaxDist: number
  shootStillOnly: boolean
  shootOnlyPrimary: boolean
  shootMaxHitTicks: number
  shootAfterTick: number
  /** 残局关 SHOOT（剩余敌人数判据，已否决，缺省 0）。 */
  shootEndgameOff?: number
  shootPressureMax: number
  shootPressureBand: number
  shootPlayerMaxBase: number
  shootStand: boolean
  shootHorizon: number
  shootExpectMin: number
  shootHoldMin: number
  shootHoldHorizon: number
  shootCooldown: number
  shootStandMaxBase: number
  shootQuietBase: number
  shootEntryClearBase: number
  shootEntryDefendHold: number
  shootNearGuard: number
  shootDuel: boolean
  /** SHOOT 段时间门（拍；0 = 关）与其启用敌数上限（缺省 1 = 只兜残局）。 */
  shootStaleTicks: number
  shootStaleMaxEnemies: number
  shootStaleByHit: boolean
  shootReentry: boolean
  shootEntryNoLine: boolean
  shootPickGateW: number
  shootPickFutureW: number
  shootPickStay: boolean
  shootEntryDirect: boolean
  shootKeepPredict: boolean
  shootEntryPick: boolean
  shootEntryHorizon: number
  shootEntryNorthClear: boolean
  shootEntryNearMax: number
  shootMaxTicks: number
  shootExitDrainHorizon: number
  shootExitDrainMin: number
  shootExitPreBase: number
  shootIntercept: boolean
  shootInterceptHold: boolean
  shootSprayAim: boolean
  shootFireMaxCells: number
  shootFireTiming: boolean
  shootFireStable: number
  shootFireGate: boolean
  shootPreFireEntry: boolean
  shootHop: number
  shootIdleFace: boolean
  muzzleAim: boolean
  shootAlignPx: boolean
  shootRoutePredict: boolean
  shootRouteFace: boolean
  shootLooseCells: number
  shootSolutionOnly: boolean
  shootSprayNear: number
  shootCarve: boolean
  shootSpray: boolean
  open: boolean
  openingWindow: number
  baseFallback: boolean
  iceCommit: boolean
  defendLos: boolean
  stick: number
  nearBaseDist: number
  closeRadius: number
  closeBaseSlack: number
  closeBonus: number
  nearestWhenSafe: boolean
  lowHpRetreat: number
  defendDist: number
  ringDanger: number
  multiHunt: number
  multiHuntBand: number
  baseShooterFirst: boolean
  defendCover: boolean
  stanceMax: number
  dodge: boolean
  shootIdleClose: number
  trace: number
  traceEvery: number
  probeEvery: number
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
    limit: Math.floor(argNum(argv, '--limit', 0)),
    ticks: Math.floor(argNum(argv, '--ticks', 12000)),
    every: Math.max(1, Math.floor(argNum(argv, '--every', 12))),
    jobs: Math.max(1, Math.floor(argNum(argv, '--jobs', defaultWorkerCount()))),
    quiet: argv.includes('--quiet'),
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/auto-goal-game',
    pickup: !argv.includes('--no-pickup'),
    pickupRadius: Math.floor(argNum(argv, '--pickup-radius', 8)),
    pickupFirstRadius: Math.floor(argNum(argv, '--pickup-first-radius', 6)),
    pickupWide: Math.floor(argNum(argv, '--pickup-wide', 16)),
    pickupDetour: Math.floor(argNum(argv, '--pickup-detour', 6)),
    shoot: !argv.includes('--no-shoot'),
    shootHold: argv.includes('--shoot-hold'),
    shootMode: argv.includes('--shoot-spot') ? 'spot' : 'enemy',
    shootWithHunt: !argv.includes('--no-shoot-with-hunt'),
    shootMaxDist: Math.floor(argNum(argv, '--shoot-max-dist', 0)),
    shootStillOnly: argv.includes('--shoot-still-only'),
    shootOnlyPrimary: argv.includes('--shoot-only-primary'),
    shootMaxHitTicks: Math.floor(argNum(argv, '--shoot-max-hit-ticks', 12)),
    shootAfterTick: Math.floor(argNum(argv, '--shoot-after', 0)),
    shootEndgameOff: Math.floor(argNum(argv, '--endgame-off', 4)),
    shootPressureMax: argNum(argv, '--shoot-pressure', 0),
    shootPressureBand: Math.floor(argNum(argv, '--pressure-band', 40)),
    shootPlayerMaxBase: Math.floor(argNum(argv, '--shoot-player-max-base', 0)),
    shootStand: !argv.includes('--no-shoot-stand'),
    // 以下缺省 = `defaultGameTask`（对齐臂 pd50 + shootAlignTakeoverOnly 现为默认，见 DECISIONS
    // §2026-12-15-rule-ai-shoot-align-takeover-gate）：从开局自跑（takeover=false）由目标层
    // 自动回落旧口径（pressure 0.2 / after 600 / standMax 16 / picker 关），接管面板用对齐参数。
    shootHorizon: Math.floor(argNum(argv, '--shoot-horizon', 120)),
    shootExpectMin: argNum(argv, '--shoot-expect-min', 0.9),
    shootHoldMin: argNum(argv, '--shoot-hold-min', 0.5),
    shootHoldHorizon: Math.floor(argNum(argv, '--shoot-hold-horizon', 240)),
    shootCooldown: Math.floor(argNum(argv, '--shoot-cooldown', 120)),
    shootStandMaxBase: Math.floor(argNum(argv, '--shoot-stand-max-base', 40)),
    shootQuietBase: Math.floor(argNum(argv, '--shoot-quiet-base', 12)),
    shootEntryClearBase: Math.floor(argNum(argv, '--shoot-entry-clear-base', 0)),
    shootEntryDefendHold: Math.floor(argNum(argv, '--shoot-entry-defend-hold', 0)),
    shootNearGuard: Math.floor(argNum(argv, '--shoot-near-guard', 0)),
    shootDuel: argv.includes('--shoot-duel'),
    shootReentry: !argv.includes('--no-shoot-reentry'),
    shootEntryNoLine: argv.includes('--shoot-entry-no-line'),
    shootEntryPick: !argv.includes('--no-shoot-entry-pick'),
    shootPickGateW: argNum(argv, '--shoot-pick-gate', 0),
    shootPickFutureW: argNum(argv, '--shoot-pick-future', 1),
    shootPickStay: argv.includes('--shoot-pick-stay'),
    shootEntryDirect: argv.includes('--shoot-entry-direct'),
    shootKeepPredict: argv.includes('--shoot-keep-predict'),
    shootEntryHorizon: Math.floor(argNum(argv, '--shoot-entry-horizon', 240)),
    shootEntryNorthClear: argv.includes('--shoot-entry-north-clear'),
    shootEntryNearMax: Math.floor(argNum(argv, '--shoot-entry-near-max', 0)),
    shootMaxTicks: Math.floor(argNum(argv, '--shoot-max-ticks', 0)),
    shootExitDrainHorizon: Math.floor(argNum(argv, '--shoot-exit-drain-horizon', 0)),
    shootExitDrainMin: argNum(argv, '--shoot-exit-drain-min', 0.5),
    shootExitPreBase: Math.floor(argNum(argv, '--shoot-exit-pre-base', 20)),
    shootIntercept: argv.includes('--shoot-intercept'),
    shootInterceptHold: argv.includes('--shoot-intercept-hold'),
    shootSprayAim: argv.includes('--shoot-spray-aim'),
    shootFireMaxCells: Math.floor(argNum(argv, '--shoot-fire-max', 0)),
    shootFireTiming: argv.includes('--shoot-fire-timing'),
    shootFireStable: Math.floor(argNum(argv, '--shoot-fire-stable', 0)),
    shootFireGate: argv.includes('--shoot-fire-gate'),
    shootPreFireEntry: argv.includes('--shoot-pre-fire'),
    shootHop: Math.floor(argNum(argv, '--shoot-hop', 0)),
    shootIdleFace: argv.includes('--shoot-idle-face'),
    muzzleAim: argv.includes('--muzzle-aim'),
    shootAlignPx: argv.includes('--shoot-align-px'),
    shootRoutePredict: argv.includes('--shoot-route-predict'),
    shootRouteFace: argv.includes('--shoot-route-face'),
    shootLooseCells: argNum(argv, '--shoot-loose-cells', 1),
    shootSolutionOnly: argv.includes('--shoot-solution-only'),
    shootSprayNear: Math.floor(argNum(argv, '--shoot-spray-near', 0)),
    shootStaleTicks: Math.floor(argNum(argv, '--shoot-stale', 60)),
    shootStaleMaxEnemies: Math.floor(argNum(argv, '--shoot-stale-max-enemies', 999)),
    shootStaleByHit: !argv.includes('--no-shoot-stale-by-hit'),
    shootCarve: argv.includes('--shoot-carve'),
    shootSpray: argv.includes('--shoot-spray'),
    open: argv.includes('--open'),
    openingWindow: Math.floor(argNum(argv, '--opening-window', 900)),
    baseFallback: !argv.includes('--no-base-fallback'),
    iceCommit: !argv.includes('--no-ice-commit'),
    defendLos: !argv.includes('--no-defend-los'),
    stick: argNum(argv, '--stick', 0),
    nearBaseDist: Math.floor(argNum(argv, '--near-base', 16)),
    closeRadius: Math.floor(argNum(argv, '--close-radius', 5)),
    closeBaseSlack: argNum(argv, '--close-slack', 0),
    closeBonus: Math.floor(argNum(argv, '--close-bonus', 6)),
    nearestWhenSafe: argv.includes('--nearest-safe'),
    lowHpRetreat: Math.floor(argNum(argv, '--low-hp', 75)),
    defendDist: Math.floor(argNum(argv, '--defend-dist', 8)),
    ringDanger: Math.floor(argNum(argv, '--ring-danger', 2)),
    multiHunt: Math.floor(argNum(argv, '--multi-hunt', 0)),
    multiHuntBand: Math.floor(argNum(argv, '--multi-hunt-band', 0)),
    baseShooterFirst: !argv.includes('--no-base-shooter-first'),
    defendCover: argv.includes('--defend-cover'),
    stanceMax: Math.floor(argNum(argv, '--stance-max', 0)),
    dodge: argv.includes('--dodge'),
    shootIdleClose: Math.floor(argNum(argv, '--shoot-idle-close', 0)),
    trace: Math.floor(argNum(argv, '--trace', -1)),
    traceEvery: Math.max(1, Math.floor(argNum(argv, '--trace-every', 24))),
    probeEvery: Math.max(0, Math.floor(argNum(argv, '--probe-every', 0))),
  }
}

const args = parseArgs(process.argv.slice(2))
const overRaw = process.argv.includes('--over')
  ? process.argv[process.argv.indexOf('--over') + 1]
  : undefined
const over = overRaw ? (JSON.parse(overRaw) as Record<string, number | boolean>) : undefined
const lines = readFileSync(args.replays, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const picked: { game: number; line: string }[] = []
for (let g = 0; g < lines.length; g++) {
  if (args.limit > 0 && picked.length >= args.limit) break
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) continue
  if (args.trace >= 0 && g !== args.trace) continue
  picked.push({ game: g, line: lines[g]! })
}

const tasks: GameTask[] = picked
  .map((p, id) => ({
    id,
    game: p.game,
    line: p.line,
    every: args.every,
    ticks: args.ticks,
    pickupRadius: args.pickup ? args.pickupRadius : 0,
    pickupFirstRadius: args.pickupFirstRadius,
    pickupWide: args.pickupWide,
    pickupDetour: args.pickupDetour,
    shoot: args.shoot,
    shootMode: args.shootMode,
    shootWithHunt: args.shootWithHunt,
    shootMaxDist: args.shootMaxDist,
    shootStillOnly: args.shootStillOnly,
    shootOnlyPrimary: args.shootOnlyPrimary,
    shootMaxHitTicks: args.shootMaxHitTicks,
    shootAfterTick: args.shootAfterTick,
    shootEndgameOff: args.shootEndgameOff,
    shootPressureMax: args.shootPressureMax,
    shootPressureBand: args.shootPressureBand,
    shootPlayerMaxBase: args.shootPlayerMaxBase,
    shootStand: args.shootStand,
    shootHorizon: args.shootHorizon,
    shootExpectMin: args.shootExpectMin,
    shootHoldMin: args.shootHoldMin,
    shootHoldHorizon: args.shootHoldHorizon,
    shootCooldown: args.shootCooldown,
    shootStandMaxBase: args.shootStandMaxBase,
    shootQuietBase: args.shootQuietBase,
    shootEntryClearBase: args.shootEntryClearBase,
    shootEntryDefendHold: args.shootEntryDefendHold,
    shootNearGuard: args.shootNearGuard,
    shootDuel: args.shootDuel,
    shootReentry: args.shootReentry,
    shootEntryNoLine: args.shootEntryNoLine,
    shootEntryPick: args.shootEntryPick,
    shootPickGateW: args.shootPickGateW,
    shootPickFutureW: args.shootPickFutureW,
    shootPickStay: args.shootPickStay,
    shootEntryDirect: args.shootEntryDirect,
    shootKeepPredict: args.shootKeepPredict,
    shootEntryHorizon: args.shootEntryHorizon,
    shootEntryNorthClear: args.shootEntryNorthClear,
    shootEntryNearMax: args.shootEntryNearMax,
    shootMaxTicks: args.shootMaxTicks,
    shootExitDrainHorizon: args.shootExitDrainHorizon,
    shootExitDrainMin: args.shootExitDrainMin,
    shootExitPreBase: args.shootExitPreBase,
    shootIntercept: args.shootIntercept,
    shootInterceptHold: args.shootInterceptHold,
    shootSprayAim: args.shootSprayAim,
    shootFireMaxCells: args.shootFireMaxCells,
    shootFireTiming: args.shootFireTiming,
    shootFireStable: args.shootFireStable,
    shootFireGate: args.shootFireGate,
    shootPreFireEntry: args.shootPreFireEntry,
    shootHop: args.shootHop,
    shootIdleFace: args.shootIdleFace,
    muzzleAim: args.muzzleAim,
    shootAlignPx: args.shootAlignPx,
    shootRoutePredict: args.shootRoutePredict,
    shootRouteFace: args.shootRouteFace,
    shootLooseCells: args.shootLooseCells,
    shootSolutionOnly: args.shootSolutionOnly,
    shootSprayNear: args.shootSprayNear,
    shootStaleTicks: args.shootStaleTicks,
    shootStaleMaxEnemies: args.shootStaleMaxEnemies,
    shootStaleByHit: args.shootStaleByHit,
    shootCarve: args.shootCarve,
    shootSpray: args.shootSpray,
    shootHold: args.shootHold,
    opening: args.open,
    openingWindow: args.openingWindow,
    baseFallback: args.baseFallback,
    iceCommit: args.iceCommit,
    defendLos: args.defendLos,
    stick: args.stick,
    nearBaseDist: args.nearBaseDist,
    closeRadius: args.closeRadius,
    closeBaseSlack: args.closeBaseSlack,
    closeBonus: args.closeBonus,
    nearestWhenSafe: args.nearestWhenSafe,
    lowHpRetreat: args.lowHpRetreat,
    defendDist: args.defendDist,
    ringDanger: args.ringDanger,
    multiHunt: args.multiHunt,
    multiHuntBand: args.multiHuntBand,
    baseShooterFirst: args.baseShooterFirst,
    defendCover: args.defendCover,
    stanceMax: args.stanceMax,
    dodge: args.dodge,
    shootIdleClose: args.shootIdleClose,
    traceEvery: args.trace >= 0 ? args.traceEvery : 0,
    probeEvery: args.probeEvery,
  }))
  .map((t) => (over ? Object.assign(t, over) : t))

let rows: GameRow[]
if (args.trace >= 0) {
  rows = tasks.map((t) => runGameTask(t))
} else {
  const pool = new WorkerPool<GameTask, GameRow>(
    new URL('./auto-goal-game-worker.ts', import.meta.url).href,
    args.jobs,
    'auto-goal-game',
  )
  rows = await pool
    .runBatch(tasks, (done) => {
      if (!args.quiet && (done % 20 === 0 || done === tasks.length)) {
        process.stderr.write(`  ${done}/${tasks.length}\n`)
      }
    })
    .finally(() => pool.terminate())
}

mkdirSync(args.out, { recursive: true })
writeFileSync(
  join(args.out, 'rows.ndjson'),
  rows.map((r) => JSON.stringify({ ...r, trace: undefined })).join('\n') + '\n',
  'utf8',
)
for (const r of rows) if (r.trace.length > 0) console.log(r.trace.join('\n'))
const wins = rows.filter((r) => r.win)
const baseDead = rows.filter((r) => r.baseDead)
const dead = rows.filter((r) => r.dead)
const timeouts = rows.filter((r) => !r.win && !r.baseDead && !r.dead)
const p50 = (xs: number[]): number => {
  if (xs.length === 0) return 0
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.round(0.5 * (s.length - 1)))]!
}
const rate = (n: number): string => `${((100 * n) / Math.max(1, rows.length)).toFixed(1)}%`
console.log(
  `\n# Rule AI · 整局：${rows.length} 局 · 胜利 ${wins.length}（${rate(wins.length)}）· 基地被拆 ${baseDead.length} · 命尽 ${dead.length}（阵亡 ${rows.reduce((a, r) => a + r.playerDeaths, 0)} 次）· 超时 ${timeouts.length}`,
)
console.log(
  `# 人类同世界对照：胜利 ${rows.filter((r) => r.humanWin).length} · 基地被拆 ${rows.filter((r) => r.humanBaseDead).length}`,
)
console.log(
  `# SHOOT 执行：总拍数 ${rows.reduce((a, r) => a + r.shootTicks, 0)} · 原地空转 ${rows.reduce((a, r) => a + r.shootIdle, 0)}（${(
    (100 * rows.reduce((a, r) => a + r.shootIdle, 0)) /
    Math.max(
      1,
      rows.reduce((a, r) => a + r.shootTicks, 0),
    )
  ).toFixed(1)}%）`,
  `# 首次击杀 p50 拍 ${p50(rows.map((r) => r.firstKill).filter((x) => x > 0))} · 局时 p50 ${p50(rows.map((r) => r.ticks))} · 击杀 p50 ${p50(rows.map((r) => r.kills))}`,
)
const byOpen = new Map<string, { n: number; win: number }>()
for (const r of rows) {
  const o = byOpen.get(r.openGoal) ?? { n: 0, win: 0 }
  o.n += 1
  if (r.win) o.win += 1
  byOpen.set(r.openGoal, o)
}
console.log(
  `# 开局目标：${[...byOpen.entries()].map(([g, o]) => `${g} ${o.win}/${o.n}`).join(' · ')}`,
)
const losses = rows.filter((r) => r.baseDead)
if (losses.length > 0) {
  console.log(
    `# 基地被拆现场（n=${losses.length}）：首击 p50 拍 ${p50(losses.map((r) => r.firstBaseHit).filter((x) => x >= 0))} · 被拆拍 ${p50(losses.map((r) => r.lossTick).filter((x) => x >= 0))} · 玩家 dBase p50 ${p50(losses.map((r) => r.lossPlayerD).filter((x) => x >= 0))} · 8 格内活敌 p50 ${p50(losses.map((r) => r.lossNear).filter((x) => x >= 0))} · 距上次 DEF p50 拍 ${p50(losses.map((r) => r.lossDefAge).filter((x) => x >= 0))}`,
  )
}
console.log('| 局 | 关 | 结局 | 拍 | 击杀 | 首发击杀 | 注入 | DEF | 开局目标 |')
console.log('|---:|---:|---|---:|---:|---:|---:|---:|---|')
for (const r of rows) {
  console.log(
    `| ${r.game} | ${r.stage} | ${r.win ? 'WIN' : r.baseDead ? 'BASE' : r.dead ? 'DEAD' : r.endState} | ${r.ticks} | ${r.kills} | ${r.firstKill} | ${r.injects} | ${r.defInj} | ${r.openGoal} |`,
  )
}

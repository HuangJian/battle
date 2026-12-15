/**
 * human-goal-game.ts — 「重放人类目标」**整局面板**（基准臂）。
 *
 * 从每局录像的开局世界起跑，目标来自人类标签（`labels.ndjson`，每 `every` 拍注入），
 * 执行器 = Rule AI 面板缺省（`auto-goal-game-run.ts::makeCtl`）。读数与 `auto-goal-game.ts`
 * 同口径（win / baseDead / dead / timeout），因此两臂可以直接相减：
 *
 *   · 人类目标臂 ≈ 人类水平 ⇒ 剩余差距在**目标层**；
 *   · 人类目标臂也低 ⇒ 差距在**执行层**（目标给了也执行不出来）。
 *
 * 标签按 game 预切成 `<cache>/<game>.ndjson`（源文件按 game 有序），worker 只读自己那一局，
 * 避免每个 worker 解析 294MB 全量文件。
 *
 * 用法：
 *   bun tools/sim/human-replay/human-goal-game.ts --jobs 10
 *   bun tools/sim/human-replay/human-goal-game.ts --limit 24 --goal-mode combat
 *   bun tools/sim/human-replay/human-goal-game.ts --trace 14 --trace-every 24
 */
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { defaultWorkerCount, WorkerPool } from '../../lib/worker-pool'
import { parseReplayFile } from '../../../src/replay/file'
import type { HumanGoalRow, HumanGoalTask } from './human-goal-game-run'

interface Args {
  replays: string
  labels: string
  cache: string
  out: string
  limit: number
  ticks: number
  every: number
  goalMode: HumanGoalTask['goalMode']
  jobs: number
  quiet: boolean
  trace: number
  traceEvery: number
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const modeRaw = argv.includes('--goal-mode') ? argv[argv.indexOf('--goal-mode') + 1] : 'all'
  return {
    replays: argv.includes('--replays')
      ? argv[argv.indexOf('--replays') + 1]!
      : 'nn-demo/human-classic35-hard-x185.ndjson',
    labels: argv.includes('--labels')
      ? argv[argv.indexOf('--labels') + 1]!
      : 'tmp/goal-labels-v2-x185/labels.ndjson',
    cache: argv.includes('--cache') ? argv[argv.indexOf('--cache') + 1]! : 'tmp/human-goal-labels',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/human-goal-game',
    limit: Math.max(0, Math.floor(argNum(argv, '--limit', 0))),
    ticks: Math.max(1, Math.floor(argNum(argv, '--ticks', 12000))),
    every: Math.max(1, Math.floor(argNum(argv, '--every', 12))),
    goalMode:
      modeRaw === 'combat' || modeRaw === 'primary' || modeRaw === 'oracle' ? modeRaw : 'all',
    jobs: Math.max(1, Math.floor(argNum(argv, '--jobs', defaultWorkerCount()))),
    quiet: argv.includes('--quiet'),
    trace: Math.floor(argNum(argv, '--trace', -1)),
    traceEvery: Math.max(1, Math.floor(argNum(argv, '--trace-every', 24))),
  }
}

/**
 * 人类标签按 game 切分（源文件按 game 有序）。只切 `wanted` 里的局；遇到超出范围的 game 提前停。
 * `cache/manifest.json` 记录源文件与条数，二次运行直接复用。
 */
async function splitLabels(args: Args, wanted: Set<number>): Promise<void> {
  mkdirSync(args.cache, { recursive: true })
  const manifestPath = join(args.cache, 'manifest.json')
  const maxGame = wanted.size > 0 ? Math.max(...wanted) : -1
  if (existsSync(manifestPath)) {
    const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      source?: string
      games?: number[]
    }
    const cached = new Set(m.games ?? [])
    if (m.source === args.labels && [...wanted].every((g) => cached.has(g))) return
  }
  const rl = createInterface({ input: createReadStream(args.labels, 'utf8'), crlfDelay: Infinity })
  let cur = -1
  let out: ReturnType<typeof createWriteStream> | null = null
  let lines = 0
  for await (const line of rl) {
    if (line.length < 8) continue
    const m = /^\{"game":(\d+),/.exec(line)
    if (!m) continue
    const g = Number(m[1])
    if (maxGame >= 0 && g > maxGame) break
    if (g !== cur) {
      if (out) {
        out.end()
        await once(out, 'finish')
      }
      cur = g
      out = wanted.has(g) ? createWriteStream(join(args.cache, `${g}.ndjson`)) : null
    }
    if (!out) continue
    if (!out.write(line + '\n')) await once(out, 'drain')
    lines += 1
  }
  if (out) {
    out.end()
    await once(out, 'finish')
  }
  writeFileSync(
    manifestPath,
    JSON.stringify({ source: args.labels, lines, games: [...wanted] }),
    'utf8',
  )
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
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
  const wanted = new Set(picked.map((p) => p.game))
  if (!args.quiet) process.stderr.write(`切分标签 → ${args.cache}\n`)
  await splitLabels(args, wanted)

  const tasks: HumanGoalTask[] = picked.map((p, id) => ({
    id,
    game: p.game,
    line: p.line,
    labelsFile: join(args.cache, `${p.game}.ndjson`),
    goalMode: args.goalMode,
    every: args.every,
    ticks: args.ticks,
    pickupRadius: 8,
    pickupFirstRadius: 6,
    pickupWide: 16,
    pickupDetour: 6,
    shoot: true,
    shootMode: 'enemy',
    shootHold: false,
    shootWithHunt: true,
    shootMaxDist: 0,
    shootStillOnly: false,
    shootOnlyPrimary: false,
    shootMaxHitTicks: 12,
    shootAfterTick: 0,
    shootPlayerMaxBase: 0,
    shootStand: true,
    shootHorizon: 120,
    shootExpectMin: 0.9,
    shootHoldMin: 0.5,
    shootHoldHorizon: 240,
    shootCooldown: 60,
    shootStandMaxBase: 40,
    shootQuietBase: 12,
    shootNearGuard: 0,
    shootReentry: true,
    opening: false,
    openingWindow: 900,
    baseFallback: true,
    iceCommit: true,
    defendLos: true,
    stick: 0,
    nearBaseDist: 16,
    closeRadius: 5,
    closeBaseSlack: 0,
    closeBonus: 6,
    nearestWhenSafe: false,
    lowHpRetreat: 0,
    defendDist: 8,
    ringDanger: 2,
    multiHunt: 0,
    multiHuntBand: 0,
    baseShooterFirst: false,
    defendCover: false,
    stanceMax: 0,
    dodge: false,
    shootIdleClose: 0,
    traceEvery: args.trace >= 0 ? args.traceEvery : 0,
  }))

  let rows: HumanGoalRow[]
  if (args.trace >= 0) {
    const { runHumanGoalTask } = await import('./human-goal-game-run')
    rows = tasks.map((t) => runHumanGoalTask(t))
  } else {
    const pool = new WorkerPool<HumanGoalTask, HumanGoalRow>(
      new URL('./human-goal-game-worker.ts', import.meta.url).href,
      args.jobs,
      'human-goal-game',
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
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )
  const wins = rows.filter((r) => r.win)
  const baseDead = rows.filter((r) => r.baseDead)
  const dead = rows.filter((r) => r.dead)
  const timeouts = rows.filter((r) => !r.win && !r.baseDead && !r.dead)
  const rate = (n: number): string => `${((100 * n) / Math.max(1, rows.length)).toFixed(1)}%`
  console.log(
    `\n# 重放人类目标 · 整局：${rows.length} 局 · 胜利 ${wins.length}（${rate(wins.length)}）· 基地被拆 ${baseDead.length} · 命尽 ${dead.length}（阵亡 ${rows.reduce((a, r) => a + r.playerDeaths, 0)} 次）· 超时 ${timeouts.length}`,
  )
  console.log(
    `# 注入 p50 ${p50(rows.map((r) => r.injects))} · unmappable ${rows.reduce((a, r) => a + r.unmappable, 0)} · 目标类型 ${[...goalTypeTotals(rows).entries()].map(([k, v]) => `${k} ${v}`).join(' · ')}`,
  )
  if (args.trace >= 0) {
    for (const r of rows) {
      console.log(
        `g${r.game} s${r.stage} ${r.win ? 'WIN' : r.baseDead ? 'BASE' : r.dead ? 'DEAD' : r.endState} ticks=${r.ticks} kills=${r.kills} inj=${r.injects}`,
      )
    }
  }
  console.log('| 局 | 关 | 结局 | 拍 | 击杀 | 注入 |')
  console.log('|---:|---:|---|---:|---:|---:|')
  for (const r of rows) {
    console.log(
      `| ${r.game} | ${r.stage} | ${r.win ? 'WIN' : r.baseDead ? 'BASE' : r.dead ? 'DEAD' : r.endState} | ${r.ticks} | ${r.kills} | ${r.injects} |`,
    )
  }
}

function p50(xs: number[]): number {
  if (xs.length === 0) return 0
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.round(0.5 * (s.length - 1)))]!
}

function goalTypeTotals(rows: HumanGoalRow[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.goalTypes)) m.set(k, (m.get(k) ?? 0) + v)
  }
  return m
}

void main()

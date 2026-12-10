/**
 * scenario-run.ts — 场景目录跑台：逐快照重建 World、注入单个目标、执行器接管、对照人类。
 *
 * 父进程把场景文件轮询分片给 K 个常驻 bun worker（各自处理一整片，不为每个场景冷启动），
 * worker 输出每场景一行 JSON。报告按 class × tier 汇总成功率/失败原因/完成拍数。
 *
 * 用法：
 *   bun tools/sim/scenario-run.ts --catalog tmp/scenarios-x121 --workers 8 --dodge
 *   bun tools/sim/scenario-run.ts --catalog tmp/scenarios-x121 --class pickup --tier k05 --trace 5
 *   bun tools/sim/scenario-run.ts --catalog tmp/scenarios-x121 --limit 50 --workers 4
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CELL } from '../../src/constants'
import { Simulation } from '../../src/game/Simulation'
import { GoalController } from '../../src/nn/goal-controller'
import {
  cell25Of,
  footprint,
  readScenario,
  worldFromScenario,
  type ScenarioClass,
  type ScenarioFile,
} from './scenario-common'

const CELLS = 25

// ------------------------------------------------------------------ args

interface Args {
  catalog: string
  out: string
  workers: number
  classes: Set<ScenarioClass> | null
  tiers: Set<string> | null
  limit: number
  dodge: boolean
  replanEvery: number
  maxBudget: number
  /** 执行器预算 = 人类预算 × mult（用户 2026-12-10：1.5× 内算完成，但耗时比要记录）。 */
  budgetMult: number
  trace: number
  quiet: boolean
  worker: boolean
  /** 上一轮的报告目录（`--compare`），只用于在报告里打 Δrate，不参与判定。 */
  compare: string | null
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const csv = (flag: string): string[] | null => {
    const i = argv.indexOf(flag)
    if (i < 0) return null
    const s = argv[i + 1] ?? ''
    return s.trim().length ? s.split(',').map((x) => x.trim()) : null
  }
  return {
    catalog: argv.includes('--catalog') ? argv[argv.indexOf('--catalog') + 1]! : 'tmp/scenarios',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/scenario-report',
    workers: Math.floor(num(argv, '--workers', 8)),
    classes: (() => {
      const list = csv('--class')
      return list ? new Set(list as ScenarioClass[]) : null
    })(),
    tiers: csv('--tier') ? new Set(csv('--tier')!) : null,
    limit: Math.floor(num(argv, '--limit', 0)),
    dodge: !argv.includes('--no-dodge'),
    replanEvery: Math.max(1, Math.floor(num(argv, '--replan', 30))),
    budgetMult: (() => {
      const i = argv.indexOf('--budget-mult')
      const v = i >= 0 ? Number(argv[i + 1]) : 1.5
      return Number.isFinite(v) && v >= 1 ? v : 1.5
    })(),
    // 执行器预算上限（安全帽）；1.5× 下人类预算封顶 1500 ⇒ 2250，留余量到 3000。
    maxBudget: Math.floor(num(argv, '--max-budget', 3000)),
    trace: Math.floor(num(argv, '--trace', 0)),
    quiet: argv.includes('--quiet'),
    worker: argv.includes('--worker'),
    compare: argv.includes('--compare') ? argv[argv.indexOf('--compare') + 1]! : null,
  }
}

// ------------------------------------------------------------------ catalog walk

function walkFiles(root: string): string[] {
  const out: string[] = []
  const rec = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) rec(p)
      else if (name.endsWith('.json.gz')) out.push(p)
    }
  }
  rec(root)
  return out.sort()
}

/** `<root>/<class>/<tier>/<id>.json.gz` → class / tier。 */
function classTierOf(root: string, path: string): { cls: string; tier: string } {
  const rel = relative(root, path).split(/[\\/]/)
  return { cls: rel[0] ?? '?', tier: rel[1] ?? '?' }
}

function pickFiles(root: string, args: Args): string[] {
  let files = walkFiles(root)
  if (args.classes) {
    const set = new Set(args.classes)
    files = files.filter((p) => set.has(classTierOf(root, p).cls as ScenarioClass))
  }
  if (args.tiers) {
    files = files.filter((p) => args.tiers!.has(classTierOf(root, p).tier))
  }
  if (args.limit > 0) {
    // 每 class/tier 取前 limit 个，便于快速迭代
    const per = new Map<string, number>()
    files = files.filter((p) => {
      const { cls, tier } = classTierOf(root, p)
      const k = `${cls}/${tier}`
      const n = per.get(k) ?? 0
      if (n >= args.limit) return false
      per.set(k, n + 1)
      return true
    })
  }
  return files
}

// ------------------------------------------------------------------ one scenario

interface TraceRow {
  t: number
  pc: number
  goal: number
  goalCell: number
  dist: number | null
  targetHp: number | null
  fire: boolean
}

interface ShotLog {
  t: number
  dir: string
  x: number
  y: number
  /** 开火瞬间目标敌车左上角（找不到 = null）。 */
  tx: number | null
  ty: number | null
}

interface HitLog {
  t: number
  targetId: number
  bulletId: number
}

interface Result {
  id: string
  cls: string
  tier: string
  game: number
  stage: number
  startTick: number
  /** 执行器实际可用预算（= 人类预算 × mult，封顶 max-budget）。 */
  budget: number
  /** 人类原始预算（拍）。 */
  humanBudget: number
  ok: boolean
  fail: string
  doneTick: number
  /** 完成耗时 / 人类耗时（>1 = 比人类慢；只对成功局有值）。 */
  ratio?: number
  /** 是否在严格人类预算内完成（口径对照，不影响 ok）。 */
  withinHuman: boolean
  invalid: number
  unreachable: number
  targetGone: number
  shots: number
  /** CARVE 失败局：还剩几面目标墙没清。 */
  remaining?: number
  /** 本场景玩家实际发射的子弹数（`bullet_fired` 事件；`shots` 只数控制器自判 ready 的决策）。 */
  fired: number
  /** 每一枪（方向/起点/当时目标位置）；只用于失败归因。 */
  shotLog?: ShotLog[]
  /** 本场景所有弹→敌命中（含打错目标）。 */
  hitLog?: HitLog[]
  finalDist: number | null
  humanEndTick: number
  trace?: TraceRow[]
  error?: string
}

function traceRow(
  world: ReturnType<typeof worldFromScenario>,
  ctl: GoalController,
  t: number,
): TraceRow {
  const p = world.player
  const pc = p ? cell25Of(p.x, p.y, p.w, p.h) : -1
  const g = ctl.activeGoal
  const gc = ctl.activeGoalCell
  const gcell = gc ? gc.row * CELLS + gc.col : -1
  let dist: number | null = null
  if (gc && p) dist = Math.abs(gc.col - ((p.x / CELL) | 0)) + Math.abs(gc.row - ((p.y / CELL) | 0))
  return { t, pc, goal: g?.type ?? -1, goalCell: gcell, dist, targetHp: null, fire: ctl.isFiring() }
}

function runOne(file: string, args: Args, root: string): Result {
  const { cls, tier } = classTierOf(root, file)
  const sc: ScenarioFile = readScenario(file)
  const meta = sc.meta
  const humanBudget = meta.budget
  const budget = Math.min(Math.round(humanBudget * args.budgetMult), args.maxBudget)
  const base: Result = {
    id: meta.id,
    cls,
    tier,
    game: meta.game,
    stage: meta.stage,
    startTick: meta.startTick,
    budget,
    humanBudget,
    ok: false,
    fail: 'timeout',
    doneTick: -1,
    withinHuman: false,
    invalid: 0,
    unreachable: 0,
    targetGone: 0,
    shots: 0,
    fired: 0,
    finalDist: null,
    humanEndTick: meta.humanEndTick,
  }
  try {
    const world = worldFromScenario(sc)
    if (!world.player || !world.player.alive) {
      base.fail = 'no_player'
      return base
    }
    const ctl = new GoalController(world, { replanEvery: args.replanEvery, dodge: args.dodge })
    const sim = new Simulation(world, ctl)
    const goals = meta.goals
    ctl.setGoals(goals)
    const s0 = ctl.stats
    const playerBullets = new Set<number>()
    const hitIds = new Set<number>()
    const shotLog: ShotLog[] = []
    const hitLog: HitLog[] = []
    const success = meta.success
    const targetId = success.kind === 'enemy_hit' ? success.enemyId : -1
    const trace: TraceRow[] = []
    const enemyAlive = (id: number): boolean => {
      const e = world.allTanks.find((t) => t.id === id)
      return !!e && e.alive
    }

    for (let k = 1; k <= base.budget; k++) {
      if (args.trace > 0) trace.push(traceRow(world, ctl, k - 1))
      sim.tick()
      ctl.endFrame()
      for (const ev of world.consumeEvents()) {
        if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
          playerBullets.add(ev.bullet.id)
          base.fired += 1
          const te = targetId >= 0 ? world.allTanks.find((t) => t.id === targetId) : undefined
          shotLog.push({
            t: k,
            dir: ev.bullet.dir,
            x: Math.round(ev.bullet.x),
            y: Math.round(ev.bullet.y),
            tx: te ? Math.round(te.x) : null,
            ty: te ? Math.round(te.y) : null,
          })
        } else if (
          ev.type === 'enemy_hit' &&
          ev.bulletId !== undefined &&
          playerBullets.has(ev.bulletId)
        ) {
          hitIds.add(ev.targetId)
          hitLog.push({ t: k, targetId: ev.targetId, bulletId: ev.bulletId })
        }
      }
      const p = world.player
      let ok = false
      if (success.kind === 'cell') ok = !!p && footprint(success.cell, p.x, p.y)
      else if (success.kind === 'pickup')
        ok = !world.powerUps.some((pu) => pu.id === success.powerUpId && pu.alive)
      else if (success.kind === 'enemy_hit') ok = hitIds.has(success.enemyId)
      else if (success.kind === 'carve')
        ok = success.cells.every((c) => world.tileMap.grid[(c / 25) | 0]![c % 25] !== 'brick')
      else if (success.kind === 'clear') ok = success.enemyIds.every((id) => !enemyAlive(id))
      if (ok) {
        base.ok = true
        base.fail = ''
        base.doneTick = k
        base.ratio = k / humanBudget
        base.withinHuman = k <= humanBudget
        break
      }
      base.doneTick = k
      if (!p || !p.alive) {
        base.fail = 'dead'
        break
      }
      if (world.state !== 'playing') {
        base.fail = 'state_end'
        break
      }
      // 固定目标任务：控制器弹槽后重新注入，整段预算都有人执行（判完成的是本工具）。
      if (!ctl.activeGoal) ctl.setGoals(goals)
    }
    base.invalid = ctl.stats.invalid - s0.invalid
    base.unreachable = ctl.stats.unreachable - s0.unreachable
    base.targetGone = ctl.stats.targetGone - s0.targetGone
    base.shots = ctl.stats.shots - s0.shots
    if (!base.ok) {
      if (shotLog.length > 0) base.shotLog = shotLog
      if (hitLog.length > 0) base.hitLog = hitLog
      if (success.kind === 'carve') {
        base.remaining = success.cells.filter(
          (c) => world.tileMap.grid[(c / 25) | 0]![c % 25] === 'brick',
        ).length
      }
    }
    const p = world.player
    const gc = ctl.activeGoalCell
    if (p && gc)
      base.finalDist = Math.abs(gc.col - ((p.x / CELL) | 0)) + Math.abs(gc.row - ((p.y / CELL) | 0))
    if (args.trace > 0 && !base.ok) base.trace = trace
  } catch (err) {
    base.fail = 'error'
    base.error = err instanceof Error ? err.message : String(err)
  }
  return base
}

// ------------------------------------------------------------------ worker / parent

async function workerMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const lines = (await Bun.stdin.text()).split(/\r?\n/).filter((l) => l.trim().length > 0)
  const root = args.catalog
  for (const file of lines) {
    const r = runOne(file, args, root)
    process.stdout.write(JSON.stringify(r) + '\n')
  }
}

function splitRoundRobin<T>(items: T[], n: number): T[][] {
  const out: T[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < items.length; i++) out[i % n]!.push(items[i]!)
  return out
}

interface ReportRow {
  cls: string
  tier: string
  n: number
  ok: number
  rate: number
  meanDone: number | null
  meanBudget: number
  meanHumanBudget: number
  /** 严格人类预算内的完成数/率（对照口径）。 */
  strictOk: number
  strictRate: number
  /** 完成局里「严格 <= 人类预算」的占比。 */
  withinHumanRate: number | null
  meanRatio: number | null
  /** 耗时比分桶：<=1 / 1–1.25 / 1.25–1.5 / >1.5。 */
  ratioBuckets: Record<string, number>
  fails: Record<string, number>
}

function summarize(results: Result[]): ReportRow[] {
  const by = new Map<string, Result[]>()
  for (const r of results) {
    const k = `${r.cls}/${r.tier}`
    const list = by.get(k)
    if (list) list.push(r)
    else by.set(k, [r])
  }
  const rows: ReportRow[] = []
  for (const [k, rs] of [...by.entries()].sort()) {
    const [cls, tier] = k.split('/')
    const ok = rs.filter((r) => r.ok)
    const fails: Record<string, number> = {}
    for (const r of rs) if (!r.ok) fails[r.fail] = (fails[r.fail] ?? 0) + 1
    const ratioBuckets: Record<string, number> = { '<=1': 0, '1-1.25': 0, '1.25-1.5': 0, '>1.5': 0 }
    for (const r of ok) {
      const q = r.ratio ?? 0
      const key = q <= 1 ? '<=1' : q <= 1.25 ? '1-1.25' : q <= 1.5 ? '1.25-1.5' : '>1.5'
      ratioBuckets[key] = (ratioBuckets[key] ?? 0) + 1
    }
    rows.push({
      cls: cls!,
      tier: tier!,
      n: rs.length,
      ok: ok.length,
      rate: ok.length / rs.length,
      meanDone: ok.length ? ok.reduce((a, r) => a + r.doneTick, 0) / ok.length : null,
      meanBudget: rs.reduce((a, r) => a + r.budget, 0) / rs.length,
      meanHumanBudget: rs.reduce((a, r) => a + r.humanBudget, 0) / rs.length,
      strictOk: ok.filter((r) => r.withinHuman).length,
      strictRate: ok.filter((r) => r.withinHuman).length / rs.length,
      withinHumanRate: ok.length ? ok.filter((r) => r.withinHuman).length / ok.length : null,
      meanRatio: ok.length ? ok.reduce((a, r) => a + (r.ratio ?? 0), 0) / ok.length : null,
      ratioBuckets,
      fails,
    })
  }
  return rows
}

async function parentMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = pickFiles(args.catalog, args)
  if (files.length === 0) {
    console.log(`no scenarios under ${args.catalog}`)
    return
  }
  const workers = Math.max(1, Math.min(args.workers, files.length))
  const chunks = splitRoundRobin(files, workers)
  const started = Date.now()
  const procs = chunks.map((chunk) => {
    const cmd = [
      'bun',
      import.meta.path,
      '--worker',
      '--catalog',
      args.catalog,
      '--max-budget',
      String(args.maxBudget),
      '--replan',
      String(args.replanEvery),
      '--budget-mult',
      String(args.budgetMult),
      '--trace',
      String(args.trace),
    ]
    if (!args.dodge) cmd.push('--no-dodge')
    const proc = Bun.spawn({
      cmd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      windowsHide: true,
    })
    proc.stdin.write(chunk.join('\n') + '\n')
    proc.stdin.end()
    return proc
  })
  const texts = await Promise.all(procs.map((p) => new Response(p.stdout).text()))
  const codes = await Promise.all(procs.map((p) => p.exited))
  const results: Result[] = []
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        results.push(JSON.parse(line) as Result)
      } catch {
        // 忽略 worker 的噪声行
      }
    }
  }
  const elapsed = (Date.now() - started) / 1000
  if (results.length < files.length) {
    console.log(
      `warning: ${files.length - results.length}/${files.length} scenarios missing (exit ${codes.join(',')})`,
    )
  }
  const rows = summarize(results)
  // 上一轮读数（同一 class/tier 的完成率）⇒ 报告里直接出 Δrate，打磨循环不用手抄数字。
  let prevRows: Map<string, number> | null = null
  if (args.compare) {
    try {
      const prev = JSON.parse(readFileSync(join(args.compare, 'report.json'), 'utf8')) as {
        rows: { cls: string; tier: string; rate: number }[]
      }
      prevRows = new Map(prev.rows.map((r) => [`${r.cls}/${r.tier}`, r.rate]))
    } catch {
      prevRows = null
    }
  }
  mkdirSync(args.out, { recursive: true })
  writeFileSync(
    join(args.out, 'results.ndjson'),
    results.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )
  writeFileSync(
    join(args.out, 'report.json'),
    JSON.stringify(
      {
        catalog: args.catalog,
        files: files.length,
        results: results.length,
        workers,
        dodge: args.dodge,
        budgetMult: args.budgetMult,
        elapsedSec: elapsed,
        rows,
      },
      null,
      2,
    ),
    'utf8',
  )
  const md = [
    '# 场景跑台报告',
    '',
    `目录：${args.catalog} · 场景 ${files.length} 个 · ${workers} workers · ${elapsed.toFixed(1)}s · dodge=${args.dodge} · 预算=${args.budgetMult}×人类`,
    '',
    `| class | tier | n | ok | rate | ${prevRows ? 'Δrate | ' : ''}ok@1x | ≤人类% | mean ratio | ratio 分布 | mean done | mean budget | fail |`,
    `|---|---|---:|---:|---:|---:${prevRows ? '---:' : ''}|---:|---:|---:|---|---:|---:|---|`,
    ...rows.map((r) => {
      const prev = prevRows?.get(`${r.cls}/${r.tier}`)
      const delta =
        prev === undefined
          ? ''
          : `${((r.rate - prev) * 100 >= 0 ? '+' : '') + ((r.rate - prev) * 100).toFixed(1)}pp | `
      return `| ${r.cls} | ${r.tier} | ${r.n} | ${r.ok} | ${(r.rate * 100).toFixed(1)}% | ${delta}${r.strictOk} (${(
        r.strictRate * 100
      ).toFixed(1)}%) | ${
        r.withinHumanRate === null ? '—' : (r.withinHumanRate * 100).toFixed(1)
      } | ${r.meanRatio === null ? '—' : r.meanRatio.toFixed(2)} | ${
        Object.entries(r.ratioBuckets)
          .filter(([, v]) => v > 0)
          .map(([k, v]) => `${k}:${v}`)
          .join(' ') || '—'
      } | ${r.meanDone === null ? '—' : r.meanDone.toFixed(1)} | ${r.meanBudget.toFixed(1)} | ${
        Object.entries(r.fails)
          .map(([k, v]) => `${k} ${v}`)
          .join(' · ') || '—'
      } |`
    }),
    '',
    '> 场景 = 人类世界快照（含 RNG）+ 单个目标 + 人类预算；成功判据与目录一致。',
    `> 预算 = 人类 × ${args.budgetMult}；\`≤人类%\` = 成功局里严格不超过人类耗时的占比；\`ratio\` = 完成拍 / 人类拍。`,
    prevRows
      ? `> \`Δrate\` 对比 ${args.compare}（同 class/tier 的完成率差；场景集不同时只作方向参考）。`
      : '',
    '> 每场景的 humanBudget / doneTick / ratio / withinHuman 都在 results.ndjson。',
  ].join('\n')
  writeFileSync(join(args.out, 'report.md'), md, 'utf8')
  console.log(md)
}

if (parseArgs(process.argv.slice(2)).worker) {
  await workerMain()
} else {
  await parentMain()
}

/**
 * last100-cmp.ts — 每局**倒数 100 拍**接管对照面板（录像集大小由 `--games` 指定，缺省 = 全文件）。
 *
 * 用法（**默认 AOT**：由根目录 bunfig.toml 的顶层 preload 拦截后经 `tools/aot-run.ts`
 * 编译执行；`NO_AOT=1` 强制 JIT。前提：从仓库根目录运行，见 AGENTS §5）：
 *   bun tools/sim/human-replay/last100-cmp.ts --games 222 --jobs 8 --out tmp/last100-x222 \
 *     nn-demo/human-classic35-hard-x222.ndjson
 *   （`--games` 也接受 202 等任意正数，上限自动夹到录像文件行数。
 *    `--labels` 缺省按录像文件名 `-xNNN` 推断：`x222` → `tmp/human-goal-labels-x222`。）
 *
 * 批量导出「接管转负」局的规则臂录像（--replay-out 给**目录**时启用）：
 *   bun tools/sim/human-replay/last100-cmp.ts --games 222 --jobs 8 --tail 2000 \
 *     --out tmp/replays --replay-out reports/replays [--replay-filter worse] \
 *     nn-demo/human-classic35-hard-x222.ndjson
 *   命中的局导出为 `reports/replays/g<game>-t<tail>-rule-takeoff.replay`，
 *   筛选口径缺省 `worse`（人类赢、规则没赢），可选 `better` / `all`。
 *
 * 单局导出（精确路径，需配 `--trace-game`）：
 *   GAME_ID=165 TAIL=2000 bun tools/sim/human-replay/last100-cmp.ts \
 *     --games 222 --jobs 1 --tail $TAIL --out tmp/replays --trace-game $GAME_ID \
 *     --replay-out reports/replays/g165-t$TAIL-rule-takeoff.replay \
 *     nn-demo/human-classic35-hard-x222.ndjson
 *
 * 人类臂产物缓存：录像确定 ⇒ 同一 (line, labels, tail) 的人类臂读数恒定，首次运行后落盘
 * `tmp/last100-human-cache/<game>.json`（含接管点快照），二次运行直接复用、跳过人类臂仿真；
 * `--human-cache <dir>` 换目录，`--no-human-cache` 关闭。trace 诊断不随缓存复用。
 *
 * 产出 `rows.ndjson` + `report.md`，并打印摘要。逐阶段读数（拍 / 击杀 / 基地掉血 / 玩家掉血 /
 * 开火 / dBase）按目标集签名汇总；两臂的阶段序列、切换计数与逐 tick 一致率同表。
 */
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  createReadStream,
  createWriteStream,
} from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { defaultWorkerCount, WorkerPool } from '../../lib/worker-pool'
import { bunInterpreter } from '../../lib/bun-runtime'
import { parseReplayFile } from '../../../src/replay/file'
import type { Last100Row, Last100Task, Phase, ReplayFilter } from './last100-cmp-run'
import {
  defaultLabelDir,
  defaultReplaysPath,
  parseGameCount,
  replaySetTag,
  requestedGameCount,
} from './last100-cmp-config'

/** `export-goal-labels-v2` 只产整份 labels.ndjson；last100 的 worker 读每局 `<g>.ndjson`。 */
async function ensurePerGameLabels(dir: string, rawLabels: string, games: number): Promise<void> {
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, 'manifest.json')
  const ready = (): boolean => {
    try {
      const m = JSON.parse(readFileSync(manifest, 'utf8')) as { source?: string; games?: number }
      return (
        m.source === rawLabels &&
        (m.games ?? 0) >= games &&
        Array.from({ length: games }, (_, g) => existsSync(join(dir, `${g}.ndjson`))).every(Boolean)
      )
    } catch {
      return false
    }
  }
  if (ready()) return
  process.stderr.write(`[last100-cmp] 切分人类标签：${rawLabels} → ${dir}/<game>.ndjson\n`)
  const rl = createInterface({ input: createReadStream(rawLabels, 'utf8'), crlfDelay: Infinity })
  let cur = -1
  let out: ReturnType<typeof createWriteStream> | null = null
  for await (const line of rl) {
    const m = /^\{"game":(\d+),/.exec(line)
    if (!m) continue
    const g = Number(m[1])
    if (g >= games) break
    if (g !== cur) {
      if (out) {
        const closing = out
        out = null
        closing.end()
        await once(closing, 'finish')
      }
      cur = g
      out = createWriteStream(join(dir, `${g}.ndjson`))
    }
    const stream = out!
    if (!stream.write(line + '\n')) await once(stream, 'drain')
  }
  if (out) {
    const closing = out
    out = null
    closing.end()
    await once(closing, 'finish')
  }
  writeFileSync(manifest, JSON.stringify({ source: rawLabels, games }, null, 2) + '\n', 'utf8')
  if (!ready()) {
    throw new Error(
      `[last100-cmp] 人类标签不足 ${games} 局（源 ${rawLabels}），请检查录像集/导出器`,
    )
  }
}

/** 缺省标签目录缺失时自动跑 export-goal-labels-v2（含 AOT 独立可执行下的真 bun 解释器）。 */
function ensureRawLabels(rawDir: string, rawLabels: string, replays: string, games: number): void {
  if (existsSync(rawLabels)) return
  process.stderr.write(`[last100-cmp] 自动生成人类标签：${replays} → ${rawLabels}\n`)
  mkdirSync(rawDir, { recursive: true })
  const r = Bun.spawnSync({
    cmd: [
      bunInterpreter(),
      'tools/nn/export-goal-labels-v2.ts',
      replays,
      '--out',
      rawDir,
      '--limit',
      String(games),
    ],
    cwd: process.cwd(),
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
    windowsHide: true,
  })
  if (r.exitCode !== 0) {
    throw new Error(`[last100-cmp] 人类标签导出失败（exit ${r.exitCode}）`)
  }
}

const argv = process.argv.slice(2)
const argNum = (flag: string, dflt: number): number => {
  const j = argv.indexOf(flag)
  if (j < 0) return dflt
  const v = Number(argv[j + 1])
  return Number.isFinite(v) ? v : dflt
}
const jobs = Math.max(1, Math.floor(argNum('--jobs', defaultWorkerCount())))
const requestedGames = requestedGameCount(argv)
const explicitReplay = argv.find((a) => a.endsWith('.ndjson'))
const REPLAYS = explicitReplay ?? defaultReplaysPath(requestedGames)
if (!existsSync(REPLAYS)) {
  throw new Error(
    `[last100-cmp] 录像文件不存在: ${REPLAYS}；请显式传 ndjson 路径，或让 --games 与录像集一致`,
  )
}
const lines = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
// 任意录像集大小：`--games` 可指定任意正数，缺省 = 全文件，超过行数自动夹住。
const games = parseGameCount(argv, lines.length)
const SET_TAG = replaySetTag(REPLAYS) || `x${lines.length}`
const tail = Math.max(1, Math.floor(argNum('--tail', 100)))
const every = Math.max(1, Math.floor(argNum('--every', 12)))
const outDir = argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/last100'
const traceGame = argv.includes('--trace-game') ? argNum('--trace-game', -1) : -1
const lowHp = argNum('--low-hp', 0)
const overRaw = argv.includes('--over') ? argv[argv.indexOf('--over') + 1] : undefined
const over = overRaw ? (JSON.parse(overRaw) as Record<string, number | boolean>) : undefined
const replayOut = argv.includes('--replay-out')
  ? argv[argv.indexOf('--replay-out') + 1]!
  : undefined
// --replay-out 以 `.replay` 结尾 = 单文件模式（精确路径，配 `--trace-game`）；
// 否则视为目录 = 批量导出模式（命中局自动命名 `g<game>-t<tail>-rule-takeoff.replay`）。
let replayMode: 'file' | 'dir' | undefined
if (!replayOut) replayMode = undefined
else if (replayOut.endsWith('.replay')) replayMode = 'file'
else replayMode = 'dir'
// 批量导出的结局筛选：worse=人类赢规则没赢（接管转负，缺省）· better=规则赢人类没赢 · all。
const filterRaw = argv.includes('--replay-filter')
  ? argv[argv.indexOf('--replay-filter') + 1]!
  : 'worse'
const replayFilter: ReplayFilter =
  filterRaw === 'better' || filterRaw === 'all' ? filterRaw : 'worse'
const LABELS = argv.includes('--labels')
  ? argv[argv.indexOf('--labels') + 1]!
  : defaultLabelDir(REPLAYS, lines.length)
// 人类臂产物缓存目录：录像确定 ⇒ 同 (line, labels, tail) 的人类臂读数恒定，二次运行直接复用。
// `--no-human-cache` 关闭；缺省 tmp/last100-human-cache。
const HUMAN_CACHE = argv.includes('--no-human-cache')
  ? undefined
  : argv.includes('--human-cache')
    ? argv[argv.indexOf('--human-cache') + 1]!
    : 'tmp/last100-human-cache'

// 缺省标签 = 按录像集自动派生；缺失就跑 exporter + 切分，命令直接可用。
if (!argv.includes('--labels')) {
  const rawDir = `tmp/goal-labels-v2-${SET_TAG}`
  const rawLabels = join(rawDir, 'labels.ndjson')
  ensureRawLabels(rawDir, rawLabels, REPLAYS, games)
  await ensurePerGameLabels(LABELS, rawLabels, games)
}

const tasks: Last100Task[] = []
// **逐拍对比必须用 `--every 12`（缺省）**：`every` 不是 trace 粒度，而是规则臂的**目标重算间隔**
// （`last100-cmp-run.ts` 的 `k - lastDecision >= every`）—— 改成 6 会改轨迹本身：
// g61 面板（every=12）2453 拍 WIN，every=6 变 1801 拍 WIN。`TRACE_KEEP_ALL=1` 保留面板执行序
// （照常跑完全部局、只对目标局出 trace），排查跨局模块级缓存影响时用。
const keepAll = process.env.TRACE_KEEP_ALL === '1'
for (let g = 0; g < Math.min(games, lines.length); g++) {
  if (traceGame >= 0 && g !== traceGame && !keepAll) continue
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) continue
  tasks.push({
    id: tasks.length,
    game: g,
    line: lines[g]!,
    labelsFile: join(LABELS, `${g}.ndjson`),
    tail,
    every,
    trace: traceGame >= 0 && g === traceGame,
    over: over ?? (lowHp > 0 ? { lowHpRetreat: lowHp } : undefined),
    // 单文件模式只导出目标局（未指定 --trace-game 时退回旧行为 = 第一个任务）。
    replayOut:
      replayMode === 'file' && (g === traceGame || (traceGame < 0 && tasks.length === 0))
        ? replayOut
        : undefined,
    replayDir: replayMode === 'dir' ? replayOut : undefined,
    replayFilter,
    humanCacheDir: HUMAN_CACHE,
  })
}

const pool = new WorkerPool<Last100Task, { id: number; row: Last100Row | null }>(
  () => new Worker(new URL('./last100-cmp-worker.ts', import.meta.url).href),
  jobs,
  'last100-cmp',
)
const out = await pool
  .runBatch(tasks, (done) => {
    if (done % 20 === 0 || done === tasks.length)
      process.stderr.write(`  ${done}/${tasks.length}\n`)
  })
  .finally(() => pool.terminate())
const rows = out.map((o) => o.row).filter((r): r is Last100Row => r !== null)
mkdirSync(outDir, { recursive: true })
writeFileSync(
  join(outDir, 'rows.ndjson'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  'utf8',
)

// ------------------------------------------------------------------ 汇总

const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)
const pct = (a: number, b: number): string => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`
const f1 = (x: number): string => x.toFixed(1)
const f2 = (x: number): string => x.toFixed(2)
const n = rows.length

interface Agg {
  sig: string
  segs: number
  ticks: number
  kills: number
  baseDmg: number
  hpDmg: number
  shots: number
  fticks: number
  hits: number
  hitDmg: number
  bshots: number
  mticks: number
  nst: number
  rst: number
  nearSum: number
  near: number
  dBase: number
}
function agg(phases: Phase[]): Agg[] {
  const by = new Map<string, Agg>()
  for (const p of phases) {
    let a = by.get(p.sig)
    if (!a) {
      a = {
        sig: p.sig,
        segs: 0,
        ticks: 0,
        kills: 0,
        baseDmg: 0,
        hpDmg: 0,
        shots: 0,
        fticks: 0,
        hits: 0,
        hitDmg: 0,
        bshots: 0,
        mticks: 0,
        nst: 0,
        rst: 0,
        nearSum: 0,
        near: 0,
        dBase: 0,
      }
      by.set(p.sig, a)
    }
    a.segs += 1
    a.ticks += p.ticks
    a.kills += p.kills
    a.baseDmg += p.baseDmg
    a.hpDmg += p.hpDmg
    a.shots += p.shots
    a.fticks += p.fticks
    a.hits += p.hits
    a.hitDmg += p.hitDmg
    a.bshots += p.bshots
    a.mticks += p.mticks
    a.nst += p.nst
    a.rst += p.rst
    a.nearSum += p.near * p.ticks
    a.dBase += p.dBase * p.ticks
  }
  const list = [...by.values()]
  for (const a of list) {
    a.dBase /= Math.max(1, a.ticks)
    a.near = a.nearSum / Math.max(1, a.ticks)
  }
  return list.sort((a, b) => b.ticks - a.ticks)
}
function primaryOf(sig: string): string {
  const i = sig.indexOf('+')
  return i < 0 ? sig : sig.slice(0, i)
}
function primaryAgg(phases: Phase[]): Map<string, Agg> {
  const by = new Map<string, { a: Agg; dSum: number }>()
  for (const p of phases) {
    const key = primaryOf(p.sig)
    let e = by.get(key)
    if (!e) {
      e = {
        a: {
          sig: key,
          segs: 0,
          ticks: 0,
          kills: 0,
          baseDmg: 0,
          hpDmg: 0,
          shots: 0,
          fticks: 0,
          hits: 0,
          hitDmg: 0,
          bshots: 0,
          mticks: 0,
          nst: 0,
          rst: 0,
          nearSum: 0,
          near: 0,
          dBase: 0,
        },
        dSum: 0,
      }
      by.set(key, e)
    }
    e.a.segs += 1
    e.a.ticks += p.ticks
    e.a.kills += p.kills
    e.a.baseDmg += p.baseDmg
    e.a.hpDmg += p.hpDmg
    e.a.shots += p.shots
    e.a.fticks += p.fticks
    e.a.hits += p.hits
    e.a.hitDmg += p.hitDmg
    e.a.bshots += p.bshots
    e.a.mticks += p.mticks
    e.a.nst += p.nst
    e.a.rst += p.rst
    e.a.nearSum += p.near * p.ticks
    e.dSum += p.dBase * p.ticks
  }
  const outMap = new Map<string, Agg>()
  for (const [k, e] of by) {
    e.a.dBase = e.dSum / Math.max(1, e.a.ticks)
    e.a.near = e.a.nearSum / Math.max(1, e.a.ticks)
    outMap.set(k, e.a)
  }
  return outMap
}
function switches(rowsIn: Last100Row[], arm: 'h' | 'r'): Map<string, number> {
  const m = new Map<string, number>()
  for (const r of rowsIn) {
    const phases = arm === 'h' ? r.hPhases : r.rPhases
    for (let i = 1; i < phases.length; i++) {
      const a = phases[i - 1]!.sig
      const b = phases[i]!.sig
      if (a === b) continue
      const key = `${a}>${b}`
      m.set(key, (m.get(key) ?? 0) + 1)
    }
  }
  return m
}
function seqText(phases: Phase[]): string {
  return phases
    .map((p) => `${p.sig}×${p.ticks}`)
    .slice(0, 8)
    .join(' → ')
}

const hW = rows.filter((r) => r.hWin).length
const rW = rows.filter((r) => r.rWin).length
const better = rows.filter((r) => r.rWin && !r.hWin)
const worse = rows.filter((r) => !r.rWin && r.hWin)
/** 本批实际导出了录像的局（单文件或批量模式，由 worker 决定并回传路径）。 */
const exported = rows.filter((r) => r.replayFile)
/** 人类臂产物命中缓存的局数（跳过人类臂仿真）。 */
const cacheHits = rows.filter((r) => r.hCached).length
const hPhases = rows.flatMap((r) => r.hPhases)
// 阶段表用**同一时间窗**（前 `tail` 拍）；规则多打的终局尾巴单列在结局表里。
const rPhases = rows.flatMap((r) => r.rPhasesH)
const hPrim = primaryAgg(hPhases)
const rPrim = primaryAgg(rPhases)
const hAgg = agg(hPhases)
const rAgg = agg(rPhases)
const hSw = [...switches(rows, 'h').entries()].sort((a, b) => b[1] - a[1])
const rSw = [...switches(rows, 'r').entries()].sort((a, b) => b[1] - a[1])
const cmpTicks = rows.reduce((s, r) => s + r.cmpTicks, 0)
const agreeSet = rows.reduce((s, r) => s + r.agreeSet, 0)
const agreePrim = rows.reduce((s, r) => s + r.agreePrimary, 0)
const hTotal = Math.max(
  1,
  hPhases.reduce((s, p) => s + p.ticks, 0),
)
const rTotal = Math.max(
  1,
  rPhases.reduce((s, p) => s + p.ticks, 0),
)
const kept = rows.filter((r) => r.injectedKept).length
const injHas = rows.filter((r) => r.injectedSig !== 'HOLD').length

const L: string[] = []
L.push(`# 倒数 ${tail} 拍接管 → 终局（${n} 局 · ${SET_TAG}）`)
L.push('')
L.push(
  `- 接管时：活敌 ${f1(mean(rows.map((r) => r.aliveAtStart)))} · 未刷出 ${f1(mean(rows.map((r) => r.enemiesLeftAtStart)))} · 基地血 ${mean(rows.map((r) => r.baseHpAtStart)).toFixed(0)} · 玩家血 ${mean(rows.map((r) => r.playerHpAtStart)).toFixed(0)} · 玩家 dBase ${f1(mean(rows.map((r) => r.playerDBaseAtStart)))}`,
)
L.push(
  `- 注入：有非 FREEZE 人类目标 **${injHas}/${n}**；执行器留住 activeGoal **${kept}/${injHas}**`,
)
const injCounts = new Map<string, number>()
for (const r of rows) injCounts.set(r.injectedSig, (injCounts.get(r.injectedSig) ?? 0) + 1)
L.push(
  `- 注入目标集分布：${[...injCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ')}`,
)
L.push(
  HUMAN_CACHE
    ? `- 人类臂缓存：命中 **${cacheHits}/${n}**（\`${HUMAN_CACHE}\`）`
    : '- 人类臂缓存：关闭',
)
L.push('')
L.push('## 结局')
L.push('')
L.push('| 结局 | 人类 | 规则 |')
L.push('|---|---:|---:|')
L.push(`| 胜（清场） | **${hW}（${pct(hW, n)}）** | **${rW}（${pct(rW, n)}）** |`)
L.push(
  `| 基地被拆 | ${rows.filter((r) => r.hBaseDead).length} | ${rows.filter((r) => r.rBaseDead).length} |`,
)
L.push(
  `| 玩家阵亡 | ${rows.filter((r) => r.hDead).length} | ${rows.filter((r) => r.rDead).length} |`,
)
L.push(
  `| 超时 | ${rows.filter((r) => !r.hWin && !r.hBaseDead && !r.hDead).length} | ${rows.filter((r) => !r.rWin && !r.rBaseDead && !r.rDead).length} |`,
)
L.push(
  `| PICKUP 拍占比（到清场；人类=700 窗口） | ${pct(
    rows.reduce(
      (a, r) =>
        a + r.hPhases.filter((p) => p.sig.includes('PICKUP')).reduce((x, p) => x + p.ticks, 0),
      0,
    ),
    rows.reduce((a, r) => a + r.hTicks, 0),
  )} | ${pct(
    rows.reduce((a, r) => a + r.rPrePickup, 0),
    rows.reduce((a, r) => a + Math.max(1, r.rPreClear), 0),
  )} |`,
  `| 终局拍（mean；人类 = 接管后） | ${mean(rows.map((r) => r.hTicks)).toFixed(0)} | ${mean(rows.map((r) => r.rTicks)).toFixed(0)} |`,
)
L.push(
  `| 击杀（mean） | ${f1(mean(rows.map((r) => r.hKills)))} | ${f1(mean(rows.map((r) => r.rKills)))} |`,
)
L.push(
  `| 基地血（终局 mean） | ${mean(rows.map((r) => r.hBaseHpEnd)).toFixed(1)} | ${mean(rows.map((r) => r.rBaseHp)).toFixed(1)} |`,
)
L.push(
  `| 玩家离基地（全程均值） | ${f1(mean(rows.map((r) => r.hDBase)))} | ${f1(mean(rows.map((r) => r.rDBase)))} |`,
)
L.push(
  `| 首次基地掉血（接管后拍） | ${mean(rows.map((r) => (r.hFirstBaseHit < 0 ? r.hTicks : r.hFirstBaseHit))).toFixed(0)} | ${mean(rows.map((r) => (r.rFirstBaseHit < 0 ? r.rTicks : r.rFirstBaseHit))).toFixed(0)} |`,
)
L.push(
  `| 同 ${tail} 拍内的胜场（规则） | — | **${rows.filter((r) => r.rStateAtHumanEnd === 'stageclear').length}** |`,
)
L.push(
  `| 同 ${tail} 拍的基地血 / 玩家血（mean） | ${f1(mean(rows.map((r) => r.hBaseHpEnd)))} / ${f1(mean(rows.map((r) => r.hHpEnd)))} | ${f1(mean(rows.map((r) => r.rBaseHpAtHumanEnd)))} / ${f1(mean(rows.map((r) => r.rHpAtHumanEnd)))} |`,
)
L.push(`| 逐局翻转 | — | 赢人类没赢 **${better.length}** · 输人类赢 **${worse.length}** |`)
L.push(
  `| 规则开火（mean） / 注入次数 / replan | ${f1(mean(rows.map((r) => r.rShots)))} / ${f1(mean(rows.map((r) => r.rInjects)))} / ${f1(mean(rows.map((r) => r.rReplans)))} |`,
)
L.push(
  `| 注入后第一次改目标（拍 p50） | — | ${(() => {
    const xs = rows
      .map((r) => r.firstSwitchK)
      .filter((x) => x > 0)
      .sort((a, b) => a - b)
    return xs.length ? xs[Math.floor(xs.length / 2)]!.toString() : '—'
  })()} |`,
)
L.push('')

L.push('## 主目标：拍占比与效率（阶段合并）')
L.push('')
L.push(
  '| 主目标 | 人类段数 | 规则段数 | 人类拍占比 | 规则拍占比 | 人类击杀/百拍 | 规则击杀/百拍 | 人类基地掉血/百拍 | 规则基地掉血/百拍 | 人类玩家掉血/百拍 | 规则玩家掉血/百拍 | 人类开火拍% | 规则开火拍% | 人类移动拍% | 规则移动拍% | 人类射击/百拍 | 规则射击/百拍 | 人类命中率% | 规则命中率% | 人类有效命中% | 规则有效命中% |',
)
L.push(
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
)
const primKeys = [...new Set([...hPrim.keys(), ...rPrim.keys()])]
for (const key of primKeys) {
  const h = hPrim.get(key)
  const r = rPrim.get(key)
  L.push(
    `| ${key} | ${h?.segs ?? 0} | ${r?.segs ?? 0} | ${pct(h?.ticks ?? 0, hTotal)} | ${pct(r?.ticks ?? 0, rTotal)} | ${h && h.ticks ? f2((100 * h.kills) / h.ticks) : '—'} | ${r && r.ticks ? f2((100 * r.kills) / r.ticks) : '—'} | ${h && h.ticks ? f2((100 * h.baseDmg) / h.ticks) : '—'} | ${r && r.ticks ? f2((100 * r.baseDmg) / r.ticks) : '—'} | ${h && h.ticks ? f2((100 * h.hpDmg) / h.ticks) : '—'} | ${r && r.ticks ? f2((100 * r.hpDmg) / r.ticks) : '—'} | ${h ? pct(h.fticks, h.ticks) : '—'} | ${r ? pct(r.fticks, r.ticks) : '—'} | ${h ? pct(h.mticks, h.ticks) : '—'} | ${r ? pct(r.mticks, r.ticks) : '—'} | ${h && h.ticks ? f1((100 * h.shots) / h.ticks) : '—'} | ${r && r.ticks ? f1((100 * r.shots) / r.ticks) : '—'} | ${h && h.shots ? f1((100 * h.hits) / h.shots) : '—'} | ${r && r.shots ? f1((100 * r.hits) / r.shots) : '—'} | ${h && h.shots - h.bshots > 0 ? f1((100 * h.hits) / (h.shots - h.bshots)) : '—'} | ${r && r.shots - r.bshots > 0 ? f1((100 * r.hits) / (r.shots - r.bshots)) : '—'} |`,
  )
}
L.push('')

function sigTable(title: string, a: Agg[], total: number): void {
  L.push(`### ${title}`)
  L.push('')
  L.push(
    '| 目标集 | 段数 | 总拍 | 均拍/段 | 击杀/段 | 基地掉血/段 | 玩家掉血/段 | 开火拍% | 射击/百拍 | 命中/百拍 | 伤害/百拍 | 砖弹/百拍 | 移动拍% | 无解拍% | 就绪拍% | 均最近敌 | 均 dBase |',
  )
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const x of a.slice(0, 10)) {
    L.push(
      `| ${x.sig} | ${x.segs} | ${x.ticks}（${pct(x.ticks, total)}） | ${f1(x.ticks / Math.max(1, x.segs))} | ${f2(x.kills / Math.max(1, x.segs))} | ${f2(x.baseDmg / Math.max(1, x.segs))} | ${f2(x.hpDmg / Math.max(1, x.segs))} | ${pct(x.fticks, x.ticks)} | ${f1((100 * x.shots) / Math.max(1, x.ticks))} | ${f1((100 * x.hits) / Math.max(1, x.ticks))} | ${f1((100 * x.hitDmg) / Math.max(1, x.ticks))} | ${f1((100 * x.bshots) / Math.max(1, x.ticks))} | ${pct(x.mticks, x.ticks)} | ${pct(x.nst, x.ticks)} | ${pct(x.rst, x.ticks)} | ${f1(x.near)} | ${f1(x.dBase)} |`,
    )
  }
  L.push('')
}
L.push('## 阶段表（按目标集签名）')
L.push('')
sigTable('人类', hAgg, hTotal)
sigTable('规则', rAgg, rTotal)

// 敌种归因：同一批敌车、同一窗口，两臂各自把伤害/击杀花在哪种车上。
const kindSum = (
  key: 'hKinds' | 'rKinds',
): Map<string, { hits: number; dmg: number; kills: number }> => {
  const m = new Map<string, { hits: number; dmg: number; kills: number }>()
  for (const r of rows) {
    const src = r[key]
    if (!src) continue
    for (const [k, v] of Object.entries(src)) {
      let e = m.get(k)
      if (!e) {
        e = { hits: 0, dmg: 0, kills: 0 }
        m.set(k, e)
      }
      e.hits += v.hits
      e.dmg += v.dmg
      e.kills += v.kills
    }
  }
  return m
}
const hKind = kindSum('hKinds')
const rKind = kindSum('rKinds')
const kindKeys = [...new Set([...hKind.keys(), ...rKind.keys()])].sort()
if (kindKeys.length > 0) {
  L.push('## 敌种归因（命中 / 伤害 / 击杀）')
  L.push('')
  L.push(
    '| 敌种 | 人类命中 | 人类伤害 | 人类击杀 | 人类伤害/杀 | 规则命中 | 规则伤害 | 规则击杀 | 规则伤害/杀 |',
  )
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const k of kindKeys) {
    const h = hKind.get(k) ?? { hits: 0, dmg: 0, kills: 0 }
    const r = rKind.get(k) ?? { hits: 0, dmg: 0, kills: 0 }
    L.push(
      `| ${k} | ${h.hits} | ${h.dmg} | ${h.kills} | ${h.kills ? f1(h.dmg / h.kills) : '—'} | ${r.hits} | ${r.dmg} | ${r.kills} | ${r.kills ? f1(r.dmg / r.kills) : '—'} |`,
    )
  }
  L.push('')
}
// 子弹去向（同窗口、两臂同口径）：击敌 / 打砖 / 与敌弹对消 / 未命中。
const fateSum = (
  key: 'hFate' | 'rFate',
): { fired: number; hit: number; brick: number; cancel: number; expire: number } => {
  const out = { fired: 0, hit: 0, brick: 0, cancel: 0, expire: 0 }
  for (const r of rows) {
    const f = r[key]
    if (!f) continue
    out.fired += f.fired
    out.hit += f.hit
    out.brick += f.brick
    out.cancel += f.cancel
    out.expire += f.expire
  }
  return out
}
const hFate = fateSum('hFate')
const rFate = fateSum('rFate')
if (hFate.fired + rFate.fired > 0) {
  L.push('## 子弹去向（窗口内发射）')
  L.push('')
  L.push('| 臂 | 发射 | 击敌 | 打砖 | 对消 | 未命中 | 击敌率% | 击敌+对消% |')
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const [name, f] of [
    ['人类', hFate],
    ['规则', rFate],
  ] as const) {
    L.push(
      `| ${name} | ${f.fired} | ${f.hit} | ${f.brick} | ${f.cancel} | ${f.expire} | ${f.fired ? f1((100 * f.hit) / f.fired) : '—'} | ${f.fired ? f1((100 * (f.hit + f.cancel)) / f.fired) : '—'} |`,
    )
  }
  L.push('')
}
// 道具拾取（窗口内）：两臂同口径。炸弹击杀不走 `tank_destroyed(by=player)`，所以
// 「人类同窗击杀 − 子弹击杀」的差就是炸弹（+其它非子弹）击杀，单列出来看转化归因。
// **分子分母同口径**：拾取列只数「窗口内掉落且被吃掉」；接管时已在场的库存单列一列
// （库存没有对应的掉落分母，混进去会让拾取/掉落 > 1，不能读成选择转化率）。
const pickSum = (
  key: 'hPickups' | 'rPickups' | 'hPickStock' | 'rPickStock' | 'hSpawns' | 'rSpawns',
): Map<string, number> => {
  const m = new Map<string, number>()
  for (const r of rows) {
    const p = r[key]
    if (!p) continue
    for (const [t, n] of Object.entries(p)) m.set(t, (m.get(t) ?? 0) + n)
  }
  return m
}
const hPickAll = pickSum('hPickups')
const rPickAll = pickSum('rPickups')
const hStock = pickSum('hPickStock')
const rStock = pickSum('rPickStock')
const hSpawn = pickSum('hSpawns')
const rSpawn = pickSum('rSpawns')
/** 掉落来源的拾取 = 总拾取 − 库存拾取（同一 id 只会进一个桶）。 */
const dropOnly = (all: Map<string, number>, stock: Map<string, number>): Map<string, number> => {
  const m = new Map<string, number>()
  for (const [t, n] of all) m.set(t, Math.max(0, n - (stock.get(t) ?? 0)))
  return m
}
const hPick = dropOnly(hPickAll, hStock)
const rPick = dropOnly(rPickAll, rStock)
if (hPickAll.size + rPickAll.size > 0) {
  const types = [
    ...new Set([...hPickAll.keys(), ...rPickAll.keys(), ...hSpawn.keys(), ...rSpawn.keys()]),
  ].sort()
  L.push('## 道具（窗口内掉落 / 拾取）')
  L.push('')
  L.push('| 道具 | 人类掉落 | 人类拾取 | 人类·库存 | 规则掉落 | 规则拾取 | 规则·库存 |')
  L.push('|---|---:|---:|---:|---:|---:|---:|')
  for (const t of types) {
    L.push(
      `| ${t} | ${hSpawn.get(t) ?? 0} | ${hPick.get(t) ?? 0} | ${hStock.get(t) ?? 0} | ${rSpawn.get(t) ?? 0} | ${rPick.get(t) ?? 0} | ${rStock.get(t) ?? 0} |`,
    )
  }
  let hBullet = 0
  for (const r of rows) for (const v of Object.values(r.hKinds ?? {})) hBullet += v.kills
  const hAll = rows.reduce((a, r) => a + r.hKills, 0)
  L.push(
    `| **非子弹击杀**（同窗击杀 − 子弹击杀） | **${hAll - hBullet}** / ${hAll} | — | — | — | — | — |`,
  )
  const hvN = (m: Map<string, number>) =>
    (m.get('bomb') ?? 0) + (m.get('emp') ?? 0) + (m.get('freeze') ?? 0)
  // 活敌均值用**全部**拾取（库存也是主动选择），与转化率表分开读。
  const hn = hvN(hPickAll)
  const rn = hvN(rPickAll)
  const hE = rows.reduce((a, r) => a + (r.hPickupEnemies ?? 0), 0)
  const rE = rows.reduce((a, r) => a + (r.rPickupEnemies ?? 0), 0)
  L.push(
    `| 高价值拾取时活敌均值（bomb/emp/freeze，含库存） | — | ${hn ? f1(hE / hn) : '—'} | — | — | ${rn ? f1(rE / rn) : '—'} | — |`,
  )
  const hWinTicks = rows.reduce((a, r) => a + r.hTicks, 0)
  const rWinTicks = rows.reduce((a, r) => a + Math.min(r.rTicks, r.hTicks), 0)
  L.push('')
  L.push(
    `窗口拍数合计：人类 **${hWinTicks}** / 规则 **${rWinTicks}**（规则提前终局的局窗口更短 ⇒ 跨臂绝对数不是同暴露量；看比率）。`,
  )
  L.push('')
}
// 命中目标序列：同一辆车连续命中 vs 换车。用来判断「伤害打散」是**开火选目标**造成的，
// 还是**接敌/站位**造成的（段长很短 = 一枪一换；回打旧目标高 = 在多辆车之间来回打）。
const seqSum = (key: 'hHitSeq' | 'rHitSeq') => {
  const a = { hits: 0, runs: 0, single: 0, reentry: 0, kills: 0, hitsAtKillSum: 0, hitsAtKillN: 0 }
  for (const r of rows) {
    const s = r[key]
    if (!s) continue
    a.hits += s.hits
    a.runs += s.runs
    a.single += s.single
    a.reentry += s.reentry
    a.kills += s.kills
    a.hitsAtKillSum += s.hitsAtKillSum
    a.hitsAtKillN += s.hitsAtKillN
  }
  return a
}
const hSeqS = seqSum('hHitSeq')
const rSeqS = seqSum('rHitSeq')
if (hSeqS.hits + rSeqS.hits > 0) {
  L.push('## 命中目标序列（同一辆车连续命中 vs 换车）')
  L.push('')
  L.push('| 臂 | 命中 | 段数 | 均段长 | 单发段% | 回打旧目标% | 命中/击杀 | 击杀前命中均值 |')
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const [name, s] of [
    ['人类', hSeqS],
    ['规则', rSeqS],
  ] as const) {
    L.push(
      `| ${name} | ${s.hits} | ${s.runs} | ${s.runs ? f2(s.hits / s.runs) : '—'} | ${s.runs ? f1((100 * s.single) / s.runs) : '—'} | ${s.hits ? f1((100 * s.reentry) / s.hits) : '—'} | ${s.kills ? f2(s.hits / s.kills) : '—'} | ${s.hitsAtKillN ? f1(s.hitsAtKillSum / s.hitsAtKillN) : '—'} |`,
    )
  }
  L.push('')
}
L.push('## 接敌段火线保持率（每拍 4 向里现在能打中目标的向数）')
L.push('')
const engSum = (key: 'hEng' | 'rEng') => {
  const a = {
    ticks: 0,
    line: 0,
    zero: 0,
    lostMove: 0,
    lostStill: 0,
    enemyTurn: 0,
    alignedBlocked: 0,
    dirChanges: 0,
    dirReversals: 0,
    dirs: [0, 0, 0, 0, 0],
  }
  for (const r of rows) {
    const e = r[key]
    if (!e) continue
    a.ticks += e.ticks
    a.line += e.line
    a.zero += e.zero
    a.lostMove += e.lostMove
    a.lostStill += e.lostStill
    a.enemyTurn += e.enemyTurn
    a.alignedBlocked += e.alignedBlocked
    a.dirChanges += e.dirChanges ?? 0
    a.dirReversals += e.dirReversals ?? 0
    for (let i = 0; i < 5; i++) a.dirs[i] += e.dirs[i] ?? 0
  }
  return a
}
const hEngS = engSum('hEng')
const rEngS = engSum('rEng')
if (hEngS.ticks + rEngS.ticks > 0) {
  L.push(
    '| 臂 | 接敌拍 | 有线% | 丢线% | 丢线·玩家移动% | 丢线·原地% | 丢线·敌转向% | 对齐但被地形挡% | 移动中换向% | 其中反向% | 平均可打向数 |',
  )
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const [name, e] of [
    ['人类', hEngS],
    ['规则', rEngS],
  ] as const) {
    const pct = (x: number, d: number) => (d > 0 ? f1((100 * x) / d) : '—')
    const meanDirs = e.ticks
      ? f2((e.dirs[1] + 2 * e.dirs[2] + 3 * e.dirs[3] + 4 * e.dirs[4]) / e.ticks)
      : '—'
    L.push(
      `| ${name} | ${e.ticks} | ${pct(e.line, e.ticks)} | ${pct(e.zero, e.ticks)} | ${pct(e.lostMove, e.zero)} | ${pct(e.lostStill, e.zero)} | ${pct(e.enemyTurn, e.zero)} | ${pct(e.alignedBlocked, e.zero)} | ${pct(e.dirChanges, e.ticks)} | ${pct(e.dirReversals, e.dirChanges)} | ${meanDirs} |`,
    )
  }
  L.push('')
}
L.push('## 切换（相邻阶段，top 12）')
L.push('')
L.push('| 人类 | 次数 | 规则 | 次数 |')
L.push('|---|---:|---|---:|')
for (let i = 0; i < Math.max(hSw.length, rSw.length, 12); i++) {
  if (i >= 12) break
  const h = hSw[i]
  const r = rSw[i]
  L.push(`| ${h ? h[0] : ''} | ${h ? h[1] : ''} | ${r ? r[0] : ''} | ${r ? r[1] : ''} |`)
}
L.push('')
L.push('## 目标集一致率（逐 tick，接管后）')
L.push('')
L.push(`- 完全相同：**${pct(agreeSet, cmpTicks)}**（${agreeSet}/${cmpTicks} 拍）`)
L.push(`- 主目标相同：**${pct(agreePrim, cmpTicks)}**（${agreePrim}/${cmpTicks} 拍）`)
L.push('')
L.push('## 翻转局（人类赢、规则没赢）')
L.push('')
L.push(
  '| game | 接管活敌 | 基地血 | 玩家血 | 人类结局（拍） | 规则结局（拍） | 规则序列 | 人类序列 |',
)
L.push('|---:|---:|---:|---:|---|---|---|---|')
for (const r of worse.slice(0, 25)) {
  L.push(
    `| ${r.game} | ${r.aliveAtStart} | ${r.baseHpAtStart} | ${r.playerHpAtStart} | 赢 ${r.hTicks} | ${r.rWin ? '赢' : r.rBaseDead ? '拆' : r.rDead ? '亡' : '超时'} ${r.rTicks} | ${seqText(r.rPhases)} | ${seqText(r.hPhases)} |`,
  )
}
L.push('')
if (replayMode === 'dir') {
  const filterText =
    replayFilter === 'worse'
      ? '人类赢、规则没赢（接管转负）'
      : replayFilter === 'better'
        ? '规则赢、人类没赢'
        : '全部'
  L.push('## 导出录像（规则接管）')
  L.push('')
  L.push(
    `- 目录 \`${replayOut}\` · 筛选 \`${replayFilter}\`（${filterText}）· 导出 **${exported.length}/${n}** 局`,
  )
  L.push('')
  L.push('| game | 人类结局（拍） | 规则结局（拍） | 文件 |')
  L.push('|---:|---|---|---|')
  for (const r of exported.slice(0, 50)) {
    L.push(
      `| ${r.game} | 赢 ${r.hTicks} | ${r.rWin ? '赢' : r.rBaseDead ? '拆' : r.rDead ? '亡' : '超时'} ${r.rTicks} | ${r.replayFile ?? ''} |`,
    )
  }
  L.push('')
}
L.push('## 双方都输的局（人类 0 胜 · 规则 0 胜）')
L.push('')
L.push(
  '| game | 接管基地血 | 人类结局（拍）/ 基地血 | 规则结局（拍）/ 基地血 | 规则同窗基地血 | 规则序列（前 100 拍） |',
)
L.push('|---:|---:|---|---|---:|---|')
for (const r of rows.filter((x) => !x.hWin && !x.rWin).slice(0, 20)) {
  L.push(
    `| ${r.game} | ${r.baseHpAtStart} | ${r.hBaseDead ? '拆' : r.hDead ? '亡' : '超时'} ${r.hTicks} / ${r.hBaseHpEnd} | ${r.rBaseDead ? '拆' : r.rDead ? '亡' : '超时'} ${r.rTicks} / ${r.rBaseHp} | ${r.rBaseHpAtHumanEnd} | ${seqText(r.rPhasesH)} |`,
  )
}
L.push('')
L.push('## 同窗伤害差距（规则 − 人类，前 100 拍）')
L.push('')
L.push('| game | 基地掉血 人类/规则 | 玩家掉血 人类/规则 | 规则开场目标 | 人类开场目标 |')
L.push('|---:|---|---|---|---|')
const dmgRows = rows
  .map((r) => ({
    r,
    db: r.baseHpAtStart - r.rBaseHpAtHumanEnd - (r.baseHpAtStart - r.hBaseHpEnd),
    dp: r.playerHpAtStart - r.rHpAtHumanEnd - (r.playerHpAtStart - r.hHpEnd),
  }))
  .sort((a, b) => b.db - a.db || b.dp - a.dp)
for (const x of dmgRows.slice(0, 15)) {
  const r = x.r
  L.push(
    `| ${r.game} | ${r.baseHpAtStart - r.hBaseHpEnd} / ${r.baseHpAtStart - r.rBaseHpAtHumanEnd} | ${r.playerHpAtStart - r.hHpEnd} / ${r.playerHpAtStart - r.rHpAtHumanEnd} | ${r.injectedSig} | ${r.hPhases[0]?.sig ?? '—'} |`,
  )
}
L.push('')
L.push('## 规则赢、人类没赢')
L.push('')
L.push('| game | 人类结局 | 规则结局 |')
L.push('|---:|---|---|')
for (const r of better.slice(0, 20)) {
  L.push(
    `| ${r.game} | ${r.hWin ? '赢' : r.hBaseDead ? '拆' : r.hDead ? '亡' : '超时'} ${r.hTicks} | 赢 ${r.rTicks} |`,
  )
}
L.push('')

const text = L.join('\n')
writeFileSync(join(outDir, 'report.md'), text + '\n', 'utf8')
console.log(text)
if (exported.length > 0) {
  // 导出清单（game / 两臂结局 / 文件），便于脚本化取用。
  writeFileSync(
    join(outDir, 'exported-replays.ndjson'),
    exported
      .map((r) =>
        JSON.stringify({
          game: r.game,
          tail,
          hWin: r.hWin,
          hTicks: r.hTicks,
          rWin: r.rWin,
          rEndState: r.rEndState,
          rTicks: r.rTicks,
          replayFile: r.replayFile,
        }),
      )
      .join('\n') + '\n',
    'utf8',
  )
}
if (replayMode === 'dir') {
  console.log(
    `[replay-export] filter=${replayFilter} exported=${exported.length}/${n} dir=${replayOut}`,
  )
}
console.log(
  `[human-arm-cache] hit=${cacheHits}/${n}${HUMAN_CACHE ? ` dir=${HUMAN_CACHE}` : ' (off)'}`,
)
if (traceGame >= 0) {
  const tr = rows[0]?.trace ?? []
  writeFileSync(join(outDir, 'trace.txt'), tr.join('\n') + '\n', 'utf8')
  console.log(tr.join('\n'))
}

/**
 * last-shoot-cmp.ts — 每局最后一段 SHOOT 段首接管的**逐阶段**对照面板。
 *
 * 用法：
 *   bun tools/sim/human-replay/last-shoot-cmp.ts --games 202 --jobs 8 --out tmp/last-shoot-cmp
 *
 * 产出 `rows.ndjson` + `report.md`，并打印同样的摘要。每条 `CmpRow` 含两个臂的阶段序列
 * （签名 = 目标类型集合），报告按签名汇总拍数 / 击杀 / 基地与玩家掉血 / dBase，并给切换计数与
 * 逐 tick 一致率。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultWorkerCount, WorkerPool } from '../../lib/worker-pool'
import { parseReplayFile } from '../../../src/replay/file'
import type { CmpRow, CmpTask, Phase } from './last-shoot-cmp-run'

const argv = process.argv.slice(2)
const argNum = (flag: string, dflt: number): number => {
  const j = argv.indexOf(flag)
  if (j < 0) return dflt
  const v = Number(argv[j + 1])
  return Number.isFinite(v) ? v : dflt
}
const jobs = Math.max(1, Math.floor(argNum('--jobs', defaultWorkerCount())))
const games = Math.max(1, Math.floor(argNum('--games', 202)))
const segBack = Math.max(0, Math.floor(argNum('--seg-back', 0)))
const outDir = argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/last-shoot-cmp'
const LABELS = argv.includes('--labels')
  ? argv[argv.indexOf('--labels') + 1]!
  : 'tmp/human-goal-labels-x202'
const REPLAYS =
  argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x202.ndjson'

let every = 12
const over: Record<string, number | boolean> = {
  shootDuel: true,
  shootCarve: true,
  shootSpray: true,
  shootIdleFace: true,
}
if (argv.includes('--every')) every = argNum('--every', 12)
if (argv.includes('--base-shooter-first')) over.baseShooterFirst = true
if (argv.includes('--no-shoot')) over.shoot = false
if (argv.includes('--no-shoot-with-hunt')) over.shootWithHunt = false
if (argv.includes('--endgame-off')) over.shootEndgameOff = argNum('--endgame-off', 10)
if (argv.includes('--shoot-pressure')) over.shootPressureMax = argNum('--shoot-pressure', 1)
if (argv.includes('--no-base-fallback')) over.baseFallback = false
if (argv.includes('--near-base')) over.nearBaseDist = argNum('--near-base', 16)
if (argv.includes('--multi-hunt')) over.multiHunt = argNum('--multi-hunt', 2)

const lines = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const tasks: CmpTask[] = []
for (let g = 0; g < Math.min(games, lines.length); g++) {
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) continue
  tasks.push({
    id: tasks.length,
    game: g,
    line: lines[g]!,
    labelsFile: join(LABELS, `${g}.ndjson`),
    over,
    every,
    segBack,
  })
}

const pool = new WorkerPool<CmpTask, { id: number; row: CmpRow | null }>(
  new URL('./last-shoot-cmp-worker.ts', import.meta.url).href,
  jobs,
  'last-shoot-cmp',
)
const out = await pool
  .runBatch(tasks, (done) => {
    if (done % 20 === 0 || done === tasks.length)
      process.stderr.write(`  ${done}/${tasks.length}\n`)
  })
  .finally(() => pool.terminate())
const rows = out.map((o) => o.row).filter((r): r is CmpRow => r !== null)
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
  dBase: number
}
function agg(phases: Phase[]): Agg[] {
  const by = new Map<string, Agg>()
  for (const p of phases) {
    let a = by.get(p.sig)
    if (!a) {
      a = { sig: p.sig, segs: 0, ticks: 0, kills: 0, baseDmg: 0, hpDmg: 0, dBase: 0 }
      by.set(p.sig, a)
    }
    a.segs += 1
    a.ticks += p.ticks
    a.kills += p.kills
    a.baseDmg += p.baseDmg
    a.hpDmg += p.hpDmg
    a.dBase += p.dBase * p.ticks
  }
  const list = [...by.values()]
  for (const a of list) a.dBase /= Math.max(1, a.ticks)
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
      e = { a: { sig: key, segs: 0, ticks: 0, kills: 0, baseDmg: 0, hpDmg: 0, dBase: 0 }, dSum: 0 }
      by.set(key, e)
    }
    e.a.segs += 1
    e.a.ticks += p.ticks
    e.a.kills += p.kills
    e.a.baseDmg += p.baseDmg
    e.a.hpDmg += p.hpDmg
    e.dSum += p.dBase * p.ticks
  }
  const out = new Map<string, Agg>()
  for (const [k, e] of by) {
    e.a.dBase = e.dSum / Math.max(1, e.a.ticks)
    out.set(k, e.a)
  }
  return out
}
function switches(rowsIn: CmpRow[], arm: 'h' | 'r'): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of rowsIn) {
    const phases = arm === 'h' ? r.hPhases : r.rPhases
    for (let i = 1; i < phases.length; i++) {
      const a = phases[i - 1]!.sig
      const b = phases[i]!.sig
      if (a === b) continue
      const key = `${a}>${b}`
      out.set(key, (out.get(key) ?? 0) + 1)
    }
  }
  return out
}

const hW = rows.filter((r) => r.hWin).length
const rW = rows.filter((r) => r.rWin).length
const better = rows.filter((r) => r.rWin && !r.hWin).length
const worse = rows.filter((r) => !r.rWin && r.hWin).length
const hPhases = rows.flatMap((r) => r.hPhases)
const rPhases = rows.flatMap((r) => r.rPhases)
const hAgg = agg(hPhases)
const rAgg = agg(rPhases)
const hPrim = primaryAgg(hPhases)
const rPrim = primaryAgg(rPhases)
const hSw = [...switches(rows, 'h').entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
const rSw = [...switches(rows, 'r').entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
const cmpTicks = rows.reduce((s, r) => s + r.cmpTicks, 0)
const agreeSet = rows.reduce((s, r) => s + r.agreeSet, 0)
const agreePrim = rows.reduce((s, r) => s + r.agreePrimary, 0)

const L: string[] = []
L.push(
  `# ${segBack === 0 ? '最后一段' : `倒数第 ${segBack + 1} 段`} SHOOT 段首接管 → 终局（${n} 局 · x202）`,
)
L.push('')
L.push(
  `- 接管时：活敌 ${f1(mean(rows.map((r) => r.aliveAtStart)))} · 未刷出 ${f1(mean(rows.map((r) => r.enemiesLeftAtStart)))} · 基地血 ${mean(rows.map((r) => r.baseHpAtStart)).toFixed(0)} · 玩家血 ${mean(rows.map((r) => r.playerHpAtStart)).toFixed(0)}`,
)
L.push(`- 段首规则选的目标：${[...new Set(rows.map((r) => r.rExitAtStart))].join(' / ')}`)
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
  `| 终局拍（mean） | ${mean(rows.map((r) => r.hTicks)).toFixed(0)} | ${mean(rows.map((r) => r.rTicks)).toFixed(0)} |`,
)
L.push(
  `| 击杀（mean） | ${f1(mean(rows.map((r) => r.hKills)))} | ${f1(mean(rows.map((r) => r.rKills)))} |`,
)
L.push(
  `| 玩家离基地格距（全程均值） | ${f1(mean(rows.map((r) => r.hDBase)))} | ${f1(mean(rows.map((r) => r.rDBase)))} |`,
)
L.push(
  `| 首次基地掉血（拍，-1=没掉） | ${mean(rows.map((r) => (r.hFirstBaseHit < 0 ? r.hTicks : r.hFirstBaseHit))).toFixed(0)} | ${mean(rows.map((r) => (r.rFirstBaseHit < 0 ? r.rTicks : r.rFirstBaseHit))).toFixed(0)} |`,
)
L.push(`| 逐局翻转 | — | 赢人类没赢 **${better}** · 输人类赢 **${worse}** |`)
L.push('')

L.push('## 主目标占比与效率（阶段合并）')
L.push('')
L.push(
  '| 主目标 | 人类段数 | 规则段数 | 人类拍占比 | 规则拍占比 | 人类击杀/百拍 | 规则击杀/百拍 | 人类基地掉血/百拍 | 规则基地掉血/百拍 |',
)
L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
const hTotal = Math.max(
  1,
  hPhases.reduce((s, p) => s + p.ticks, 0),
)
const rTotal = Math.max(
  1,
  rPhases.reduce((s, p) => s + p.ticks, 0),
)
const primKeys = [...new Set([...hPrim.keys(), ...rPrim.keys()])]
for (const key of primKeys) {
  const h = hPrim.get(key)
  const r = rPrim.get(key)
  L.push(
    `| ${key} | ${h?.segs ?? 0} | ${r?.segs ?? 0} | ${pct(h?.ticks ?? 0, hTotal)} | ${pct(r?.ticks ?? 0, rTotal)} | ${h && h.ticks ? f2((100 * h.kills) / h.ticks) : '—'} | ${r && r.ticks ? f2((100 * r.kills) / r.ticks) : '—'} | ${h && h.ticks ? f2((100 * h.baseDmg) / h.ticks) : '—'} | ${r && r.ticks ? f2((100 * r.baseDmg) / r.ticks) : '—'} |`,
  )
}
L.push('')

function sigTable(title: string, a: Agg[], total: number): void {
  L.push(`### ${title}`)
  L.push('')
  L.push('| 目标集 | 段数 | 总拍 | 均拍/段 | 击杀/段 | 基地掉血/段 | 玩家掉血/段 | 均 dBase |')
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const x of a.slice(0, 10)) {
    L.push(
      `| ${x.sig} | ${x.segs} | ${x.ticks}（${pct(x.ticks, total)}） | ${f1(x.ticks / Math.max(1, x.segs))} | ${f2(x.kills / Math.max(1, x.segs))} | ${f2(x.baseDmg / Math.max(1, x.segs))} | ${f2(x.hpDmg / Math.max(1, x.segs))} | ${f1(x.dBase)} |`,
    )
  }
  L.push('')
}
L.push('## 阶段表（按目标集签名）')
L.push('')
sigTable('人类', hAgg, hTotal)
sigTable('规则', rAgg, rTotal)

L.push('## 切换（相邻阶段，top 10）')
L.push('')
L.push('| 人类 | 次数 | 规则 | 次数 |')
L.push('|---|---:|---|---:|')
for (let i = 0; i < Math.max(hSw.length, rSw.length); i++) {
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
L.push('## 规则 SHOOT')
L.push('')
L.push(
  `- SHOOT 拍（全程）：${mean(rows.map((r) => r.rShootTicks)).toFixed(0)} · 开火 ${mean(rows.map((r) => r.rShots)).toFixed(0)}`,
)

const text = L.join('\n')
writeFileSync(join(outDir, 'report.md'), text + '\n', 'utf8')
console.log(text)

/**
 * last100-cmp.ts — 每局**倒数 100 拍**接管对照面板（x202）。
 *
 * 用法：
 *   bun tools/sim/human-replay/last100-cmp.ts --games 202 --jobs 8 --out tmp/last100
 *
 * 产出 `rows.ndjson` + `report.md`，并打印摘要。逐阶段读数（拍 / 击杀 / 基地掉血 / 玩家掉血 /
 * 开火 / dBase）按目标集签名汇总；两臂的阶段序列、切换计数与逐 tick 一致率同表。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultWorkerCount, WorkerPool } from '../../lib/worker-pool'
import { parseReplayFile } from '../../../src/replay/file'
import type { Last100Row, Last100Task, Phase } from './last100-cmp-run'

const argv = process.argv.slice(2)
const argNum = (flag: string, dflt: number): number => {
  const j = argv.indexOf(flag)
  if (j < 0) return dflt
  const v = Number(argv[j + 1])
  return Number.isFinite(v) ? v : dflt
}
const jobs = Math.max(1, Math.floor(argNum('--jobs', defaultWorkerCount())))
const games = Math.max(1, Math.floor(argNum('--games', 202)))
const tail = Math.max(1, Math.floor(argNum('--tail', 100)))
const every = Math.max(1, Math.floor(argNum('--every', 12)))
const outDir = argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/last100'
const traceGame = argv.includes('--trace-game') ? argNum('--trace-game', -1) : -1
const LABELS = argv.includes('--labels')
  ? argv[argv.indexOf('--labels') + 1]!
  : 'tmp/human-goal-labels-x202'
const REPLAYS =
  argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x202.ndjson'

const lines = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const tasks: Last100Task[] = []
for (let g = 0; g < Math.min(games, lines.length); g++) {
  if (traceGame >= 0 && g !== traceGame) continue
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) continue
  tasks.push({
    id: tasks.length,
    game: g,
    line: lines[g]!,
    labelsFile: join(LABELS, `${g}.ndjson`),
    tail,
    every,
    trace: traceGame >= 0,
  })
}

const pool = new WorkerPool<Last100Task, { id: number; row: Last100Row | null }>(
  new URL('./last100-cmp-worker.ts', import.meta.url).href,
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
L.push(`# 倒数 ${tail} 拍接管 → 终局（${n} 局 · x202）`)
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
if (traceGame >= 0) {
  const tr = rows[0]?.trace ?? []
  writeFileSync(join(outDir, 'trace.txt'), tr.join('\n') + '\n', 'utf8')
  console.log(tr.join('\n'))
}

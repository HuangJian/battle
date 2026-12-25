/**
 * coverage-x185.ts — x185 语料「执行器对齐覆盖」记账（一次性分析脚本，2026-12-12）。
 *
 * 口径：
 *   · 逐拍读 `tmp/goal-labels-v2-x185/labels.ndjson`（每 tick 一行，labels 为类型数组）；
 *   · 已对齐族 A = {PICKUP, DEFEND, HUNT, SHOOT, FREEZE}（都有配对面板 + 工作点）；
 *   · 部分对齐 P = {NAVIGATE, CARVE}（只有 catalog 档位，无配对受击账）；
 *   · 「覆盖拍」= 该拍 labels ∩ A ≠ ∅；其余为未覆盖（只含 P 或空）。
 * 输出：总覆盖率、按关卡、按「未覆盖拍的 labels 组合」、连续未覆盖 run 分布。
 */
import { readFileSync } from 'node:fs'

const LABELS = process.argv[2] ?? 'tmp/goal-labels-v2-x185/labels.ndjson'
const NAMES = ['NONE', 'PICKUP', 'NAVIGATE', 'DEFEND', 'FREEZE', 'CARVE', 'SHOOT', 'HUNT']
const ALIGNED = new Set([1, 3, 4, 6, 7])
const PARTIAL = new Set([2, 5])

const totalByGame = new Map<number, { total: number; covered: number }>()
const byStage = new Map<number, { total: number; covered: number }>()
const combo = new Map<string, number>()
let total = 0
let covered = 0
let onlyPartial = 0
let empty = 0
const runs: Array<{ game: number; stage: number; len: number; labels: string }> = []
let cur: { game: number; stage: number; start: number; len: number; sig: string } | null = null

const lines = readFileSync(LABELS, 'utf8').split('\n')
for (let li = 0; li < lines.length; li++) {
  const l = lines[li]
  if (!l) continue
  const o = JSON.parse(l) as {
    game: number
    stage: number
    tick: number
    labels: Array<{ type: number }>
  }
  const types = o.labels.map((x) => x.type)
  const isCov = types.some((t) => ALIGNED.has(t))
  total++
  if (isCov) covered++
  else if (types.length === 0) empty++
  else onlyPartial++

  const g = totalByGame.get(o.game) ?? { total: 0, covered: 0 }
  g.total++
  if (isCov) g.covered++
  totalByGame.set(o.game, g)
  const s = byStage.get(o.stage) ?? { total: 0, covered: 0 }
  s.total++
  if (isCov) s.covered++
  byStage.set(o.stage, s)

  const key =
    types.length === 0
      ? 'NONE'
      : [...new Set(types)]
          .sort((a, b) => a - b)
          .map((t) => NAMES[t])
          .join('+')
  combo.set(key, (combo.get(key) ?? 0) + 1)

  // 连续未覆盖 run（记录其 labels 签名）
  if (!isCov) {
    if (cur && cur.game === o.game && cur.start + cur.len === o.tick && cur.sig === key) cur.len++
    else {
      if (cur) runs.push({ game: cur.game, stage: cur.stage, len: cur.len, labels: cur.sig })
      cur = { game: o.game, stage: o.stage, start: o.tick, len: 1, sig: key }
    }
  } else if (cur) {
    runs.push({ game: cur.game, stage: cur.stage, len: cur.len, labels: cur.sig })
    cur = null
  }
}
if (cur) runs.push({ game: cur.game, stage: cur.stage, len: cur.len, labels: cur.sig })

const pct = (a: number, b: number) => `${((100 * a) / b).toFixed(1)}%`
console.log(
  `总拍 ${total} · 覆盖 ${covered} (${pct(covered, total)}) · 只含部分族 ${onlyPartial} (${pct(onlyPartial, total)}) · 空标签 ${empty} (${pct(empty, total)})`,
)
console.log('\n未覆盖拍的 labels 组合 top:')
for (const [k, v] of [...combo].sort((a, b) => b[1] - a[1])) {
  const types = k.split('+').filter((x) => x !== 'NONE')
  const isUncov = types.every((t) => PARTIAL.has(NAMES.indexOf(t)))
  if (!isUncov) continue
  console.log(`  ${k.padEnd(28)} ${v}`)
}
console.log('\n按关卡（未覆盖率 top 15）:')
for (const [st, v] of [...byStage]
  .sort(
    (a, b) => (b[1].total - b[1].covered) / b[1].total - (a[1].total - a[1].covered) / a[1].total,
  )
  .slice(0, 15)) {
  console.log(
    `  stage ${String(st).padStart(2)} 总 ${String(v.total).padStart(6)} 未覆盖 ${pct(v.total - v.covered, v.total)}`,
  )
}
const hist = new Map<string, number>()
for (const r of runs) {
  const bucket =
    r.len >= 120
      ? '>120'
      : r.len >= 60
        ? '60-119'
        : r.len >= 20
          ? '20-59'
          : r.len >= 6
            ? '6-19'
            : '1-5'
  hist.set(bucket, (hist.get(bucket) ?? 0) + r.len)
}
console.log('\n未覆盖连续 run 的拍数分布:')
for (const k of ['1-5', '6-19', '20-59', '60-119', '>120'])
  console.log(`  ${k.padEnd(7)} ${hist.get(k) ?? 0}`)
console.log(`\nruns 总数 ${runs.length} · 最长 ${Math.max(...runs.map((r) => r.len))} 拍`)

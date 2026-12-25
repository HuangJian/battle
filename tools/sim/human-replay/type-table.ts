/**
 * type-table.ts — v2.10 标签逐类型拍数/占比/共现（一次性，2026-12-12）。
 */
import { readFileSync } from 'node:fs'

const LABELS = process.argv[2] ?? 'tmp/goal-labels-v2-x185-v210/labels.ndjson'
const NAME = ['NONE', 'PICKUP', 'NAVIGATE', 'DEFEND', 'FREEZE', 'CARVE', 'SHOOT', 'HUNT']

let total = 0
const cnt = Array.from({ length: 8 }, () => 0)
const excl = Array.from({ length: 8 }, () => 0)
const pair = new Map<string, number>()
for (const l of readFileSync(LABELS, 'utf8').split('\n')) {
  if (!l) continue
  const o = JSON.parse(l) as { labels: Array<{ type: number }> }
  const ts = [...new Set(o.labels.map((x) => x.type))].sort((a, b) => a - b)
  total++
  for (const t of ts) cnt[t]++
  if (ts.length === 0) cnt[0]++
  else if (ts.length === 1) excl[ts[0]!]++
  const key = ts.length ? ts.map((t) => NAME[t]).join('+') : 'NONE'
  pair.set(key, (pair.get(key) ?? 0) + 1)
}
console.log(`总拍 ${total}`)
console.log('| 类型 | 拍数 | 占总拍 | 独占拍 | 独占占比 |')
console.log('|---|---:|---:|---:|---:|')
for (let t = 0; t <= 7; t++) {
  console.log(
    `| ${NAME[t]} | ${cnt[t]} | ${((100 * cnt[t]) / total).toFixed(2)}% | ${excl[t]} | ${((100 * excl[t]) / Math.max(1, cnt[t])).toFixed(1)}% |`,
  )
}
console.log('\n组合 top12:')
for (const [k, v] of [...pair].sort((a, b) => b[1] - a[1]).slice(0, 12))
  console.log(`  ${k.padEnd(24)} ${v}`)

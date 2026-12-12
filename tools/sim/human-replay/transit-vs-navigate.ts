/**
 * transit-vs-navigate.ts — 复核「TRANSIT 是否只是 NAVIGATE 的一部分」（一次性，2026-12-12）。
 * 问题：./transit-gap.ts 的段与标签器 NAVIGATE（后继 74 拍持续位移且未开火）重叠多少？
 * 若重叠高、且 exec 表现在两子集上一致 ⇒ 应并入 NAVIGATE 族而不是新开族。
 */
import { readFileSync } from 'node:fs'

const LABELS = process.argv[2] ?? 'tmp/goal-labels-v2-x185/labels.ndjson'
const ROWS = process.argv[3] ?? 'tmp/transit-gap-x185/rows.json'
const NAV = 2

const types = new Map<string, number[]>() // "g:t" -> type codes
for (const l of readFileSync(LABELS, 'utf8').split('\n')) {
  if (!l) continue
  const o = JSON.parse(l) as { game: number; tick: number; labels: Array<{ type: number }> }
  types.set(
    `${o.game}:${o.tick}`,
    o.labels.map((x) => x.type),
  )
}
const rows = JSON.parse(readFileSync(ROWS, 'utf8') as unknown as string) as Array<{
  id: string
  game: number
  len: number
  dist: number
  h: { arrived: boolean; ticks: number }
  e: { arrived: boolean; ticks: number; hitsTaken: number }
}>

let segAllNav = 0
let segPartNav = 0
let segNoNav = 0
let ticksNav = 0
let ticksTotal = 0
const perf = {
  nav: { n: 0, arr: 0, ratio: [] as number[] },
  nonav: { n: 0, arr: 0, ratio: [] as number[] },
}
for (const r of rows) {
  const m = /-t(\d+)$/.exec(r.id)
  const start = m ? Number(m[1]) : 0
  let nav = 0
  for (let k = 0; k < r.len; k++) {
    const ts = types.get(`${r.game}:${start + k}`) ?? []
    if (ts.includes(NAV)) nav++
    ticksTotal++
  }
  ticksNav += nav
  if (nav === r.len) segAllNav++
  else if (nav > 0) segPartNav++
  else segNoNav++
  const key = nav > r.len / 2 ? 'nav' : 'nonav'
  perf[key].n++
  if (r.e.arrived) perf[key].arr++
  if (r.e.arrived && r.h.arrived) perf[key].ratio.push(r.e.ticks / Math.max(1, r.h.ticks))
}
const med = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1]! : 0)
console.log(`段 ${rows.length} · 段内拍 ${ticksTotal}`)
console.log(
  `  全 NAVIGATE 标签段 ${segAllNav} · 部分 ${segPartNav} · 完全无 NAVIGATE 标签 ${segNoNav}`,
)
console.log(
  `  拍级：含 NAVIGATE 标签 ${ticksNav}/${ticksTotal} = ${((100 * ticksNav) / ticksTotal).toFixed(1)}%`,
)
console.log(`\n按段内 NAVIGATE 占比分组的 exec 表现：`)
for (const k of ['nav', 'nonav'] as const) {
  console.log(
    `  ${k.padEnd(6)} n=${perf[k].n} 到达=${((100 * perf[k].arr) / perf[k].n).toFixed(1)}% 耗时比中位=${med(perf[k].ratio).toFixed(2)}`,
  )
}

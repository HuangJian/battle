#!/usr/bin/env bun
/**
 * diff-eval.ts — 按 `id` 对齐两份 eval-course-ckpt JSONL，逐局对比胜负。
 *
 * 用法：
 *   bun tools/sim/diff-eval.ts <base.jsonl> <alt.jsonl> [--limit N] [--json]
 *   bun tools/sim/diff-eval.ts tmp/rule-hard-refactor.jsonl tmp/rule-hard-module-refactor.jsonl
 *
 * 输出：两份文件各自汇总（局数 / 胜局 / 实验室），gained（alt 赢、base 输）与
 * lost（base 赢、alt 输）的局 id 列表；逐翻转行含 outcome/ticks/kills 便于定位。
 * 退出码恒为 0（对比工具，不是门禁；门禁看胜局数）。
 */
import { readFileSync } from 'node:fs'

interface EvalRow {
  id?: number
  seed?: number
  stageId?: number
  outcome?: string
  win?: boolean
  cleared?: boolean
  ticks?: number
  kills?: number
  baseHp?: number
  playerHp?: number
  [k: string]: unknown
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function load(path: string): Map<number, EvalRow> {
  const m = new Map<number, EvalRow>()
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
  let order = 0
  for (const line of lines) {
    if (!line.trim()) continue
    const row = JSON.parse(line) as EvalRow
    const key = typeof row.id === 'number' ? row.id : order++
    m.set(key, row)
  }
  return m
}

function summary(rows: Iterable<EvalRow>): string {
  const arr = [...rows]
  const wins = arr.filter((r) => r.win === true).length
  const baseDead = arr.filter((r) => r.outcome === 'base_dead' || r.outcome === 'base_dead').length
  const playerDead = arr.filter((r) => r.outcome === 'player_dead').length
  const ticks = arr.reduce((s, r) => s + (r.ticks ?? 0), 0)
  return `n=${arr.length} win=${wins}/${arr.length} (${arr.length ? ((wins / arr.length) * 100).toFixed(1) : '0.0'}%) baseDead=${baseDead} playerDead=${playerDead} ticks=${ticks}`
}

function short(r: EvalRow): string {
  const w = r.win ? 'W' : (r.outcome ?? '?')
  return `${w} t=${r.ticks ?? '?'} k=${r.kills ?? '?'}`
}

const files = process.argv.slice(2).filter((a) => !a.startsWith('--') && a !== argValue('--limit'))
if (files.length < 2) {
  console.error('usage: bun tools/sim/diff-eval.ts <base.jsonl> <alt.jsonl> [--limit N] [--json]')
  process.exit(2)
}
const limit = Number(argValue('--limit') ?? '40')
const asJson = process.argv.includes('--json')
const basePath = files[0]!
const altPath = files[1]!

const base = load(basePath)
const alt = load(altPath)
const gained: number[] = []
const lost: number[] = []
const missing: number[] = []
const tickDiffs: Array<{ id: number; base: number; alt: number }> = []

for (const [id, a] of base) {
  const b = alt.get(id)
  if (!b) {
    missing.push(id)
    continue
  }
  if (b.win && !a.win) gained.push(id)
  else if (!b.win && a.win) lost.push(id)
  else if (a.win && b.win && a.ticks !== undefined && b.ticks !== undefined) {
    const d = Math.abs(b.ticks - a.ticks)
    if (d > 400) tickDiffs.push({ id, base: a.ticks, alt: b.ticks })
  }
}

const out = {
  base: { path: basePath, summary: summary(base.values()) },
  alt: { path: altPath, summary: summary(alt.values()) },
  gained,
  lost,
  missing,
  flips: [...gained, ...lost].map((id) => ({
    id,
    base: short(base.get(id)!),
    alt: short(alt.get(id)!),
  })),
  tickDiffs: tickDiffs.slice(0, limit),
}

if (asJson) {
  console.log(JSON.stringify(out, null, 2))
} else {
  console.log(`base ${basePath}: ${out.base.summary}`)
  console.log(`alt  ${altPath}: ${out.alt.summary}`)
  console.log(
    `\nnet ${gained.length - lost.length >= 0 ? '+' : ''}${gained.length - lost.length}  gained ${gained.length}  lost ${lost.length}  missing ${missing.length}`,
  )
  console.log(`gained: ${gained.join(',') || '-'}`)
  console.log(`lost:   ${lost.join(',') || '-'}`)
  if (missing.length) {
    const shown = missing.slice(0, limit)
    console.log(
      `missing (${missing.length}): ${shown.join(',')}${missing.length > limit ? ` ...(+${missing.length - limit})` : ''}`,
    )
  }
  if (out.flips.length) {
    console.log('\nflips:')
    for (const f of out.flips.slice(0, limit))
      console.log(`  id=${f.id}  base[${f.base}]  alt[${f.alt}]`)
  }
  if (tickDiffs.length) {
    console.log(`\nslower/faster wins (>400 ticks): ${tickDiffs.length}`)
    for (const d of tickDiffs.slice(0, limit)) console.log(`  id=${d.id}  ${d.base} -> ${d.alt}`)
  }
}

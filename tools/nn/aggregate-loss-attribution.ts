/**
 * aggregate-loss-attribution.ts — P0 F9：当前 hard 0★ 口径的败局归因。
 *
 * 输入是现有 eval 运行的 `_eval_report.json` 目录（只读），输出 loss-attribution JSON/MD。
 * 不训练、不改任务侧；用于决定 P3 课程权重与机制门阈值。
 *
 * 说明：DECISIONS §2026-12-04 的 NN 66.00%（462/700）行没有在 tmp/hard0 找到
 * 对应的 700 份 `_eval_report.json`；这里并列 God 67.00% 与现存 NN 58.86%/63.29% 两档，
 * 明确标注口径缺口，不伪造 66% 的归因。
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'

interface RunSpec {
  label: string
  dir: string
}

interface Row {
  stage: number
  seed: number
  win: boolean
  outcome: string
  baseAlive: boolean
  lives: number
  ticks: number
  kills: number
  baseWallIntact: number
  baseWallTotal: number
}

const RUNS: RunSpec[] = [
  { label: 'god-67.00', dir: 'tmp/hard0/god.jsonl.run/local-batcheval' },
  { label: 'nn-def-58.86', dir: 'tmp/hard0/def-policy.jsonl.run/local-batcheval' },
  { label: 'nn-fixed-hunt-63.29', dir: 'tmp/hard0/fixed-hunt.jsonl.run/local-batcheval' },
  { label: 'nn-current-65.43', dir: 'tmp/hard0/nn66-700.jsonl.run/local-batcheval' },
]

const OUT = process.argv[2] ?? 'tmp/goal-labels'

function collectReports(dir: string): string[] {
  const out: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries: Dirent[]
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const p = join(cur, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.name === '_eval_report.json') out.push(p)
    }
  }
  return out
}

function parseRow(text: string): Row | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const j = raw as {
    stage?: number
    seed?: number
    win?: boolean
    outcome?: string
    baseAlive?: boolean
    lives?: number
    ticks?: number
    dims?: { progress?: { raw?: number } }
    baseWallIntact?: number
    baseWallTotal?: number
  }
  if (typeof j.stage !== 'number' || typeof j.win !== 'boolean') return null
  return {
    stage: j.stage,
    seed: j.seed ?? 0,
    win: j.win,
    outcome: j.outcome ?? 'unknown',
    baseAlive: j.baseAlive !== false,
    lives: j.lives ?? 0,
    ticks: j.ticks ?? 0,
    kills: j.dims?.progress?.raw ?? 0,
    baseWallIntact: j.baseWallIntact ?? 0,
    baseWallTotal: j.baseWallTotal ?? 0,
  }
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0
  const a = [...xs].sort((x, y) => x - y)
  const m = a.length >> 1
  return a.length % 2 === 0 ? (a[m - 1] + a[m]) / 2 : a[m]
}

function aggregate(spec: RunSpec): Record<string, unknown> | null {
  const files = collectReports(spec.dir)
  if (files.length === 0) return null
  const rows: Row[] = []
  for (const f of files) {
    const row = parseRow(readFileSync(f, 'utf8'))
    if (row) rows.push(row)
  }
  if (rows.length === 0) return null
  const wins = rows.filter((r) => r.win).length
  const losses = rows.length - wins
  const lossRows = rows.filter((r) => !r.win)
  const baseDestroyed = lossRows.filter((r) => !r.baseAlive).length
  const livesExhausted = lossRows.filter((r) => r.baseAlive && r.outcome !== 'timeout').length
  const timeout = lossRows.filter((r) => r.outcome === 'timeout').length
  const byStage = new Map<number, number>()
  for (const r of lossRows) byStage.set(r.stage, (byStage.get(r.stage) ?? 0) + 1)
  return {
    label: spec.label,
    dir: spec.dir,
    games: rows.length,
    wins,
    losses,
    winRate: wins / rows.length,
    outcomes: rows.reduce<Record<string, number>>((m, r) => {
      m[r.outcome] = (m[r.outcome] ?? 0) + 1
      return m
    }, {}),
    lossTypes: {
      base_destroyed: baseDestroyed,
      lives_exhausted: livesExhausted,
      timeout,
    },
    lossStageTop: [...byStage.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
    lossKillsMedian: median(lossRows.map((r) => r.kills)),
    winKillsMedian: median(rows.filter((r) => r.win).map((r) => r.kills)),
    lossTicksMedian: median(lossRows.map((r) => r.ticks)),
    winTicksMedian: median(rows.filter((r) => r.win).map((r) => r.ticks)),
  }
}

function main(): void {
  const out = RUNS.map(aggregate).filter((x): x is Record<string, unknown> => x !== null)
  const report = {
    generatedAt: new Date().toISOString(),
    note:
      'DECISIONS §2026-12-04 的 NN 66.00%（462/700）只在 degrade.jsonl/th-0.jsonl 等简化行里存在' +
      '（仅 win/kills/ticks，无 baseAlive/lives）；当前 HEAD 同面板/同权重/同 defense 全量重跑 = ' +
      '458/700 = 65.43%（完整终局字段）。4 局差不可复现，可能来自原 degrade 参数/代码快照；' +
      '本报告用 65.43% full-detail 作 current baseline，不伪造 66% 的败因拆分。',
    runs: out,
  }
  mkdirSync(OUT, { recursive: true })
  writeFileSync(`${OUT}/loss-attribution-current-hard0.json`, JSON.stringify(report, null, 2))
  const lines: string[] = ['# 当前 hard 0★ 败局归因（P0 F9）', '', report.note, '']
  for (const r of out) {
    lines.push(`## ${String(r.label)}`)
    lines.push('')
    lines.push(
      `- games: ${String(r.games)}  wins: ${String(r.wins)}  losses: ${String(r.losses)}  winRate: ${((r.winRate as number) * 100).toFixed(2)}%`,
    )
    lines.push(`- lossTypes: ${JSON.stringify(r.lossTypes)}`)
    lines.push(
      `- lossKillsMedian: ${String(r.lossKillsMedian)}  winKillsMedian: ${String(r.winKillsMedian)}`,
    )
    lines.push(
      `- lossTicksMedian: ${String(r.lossTicksMedian)}  winTicksMedian: ${String(r.winTicksMedian)}`,
    )
    lines.push(`- lossStageTop: ${JSON.stringify(r.lossStageTop)}`)
    lines.push('')
  }
  writeFileSync(`${OUT}/loss-attribution-current-hard0.md`, lines.join('\n'))
  console.log(lines.join('\n'))
}

if (import.meta.main) main()

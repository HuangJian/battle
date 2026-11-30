/**
 * scan-intent-concurrency.ts — 找 intent-exec 批跑的最优本机并行度（内存带宽争抢权衡）。
 *
 * 背景（用户 2026-08-27）：16 worker 全并行时 IntentNet forward 被 CPU/内存带宽争抢
 * 从 41ms 放大到 ~150ms。本工具在同一子集上跑不同 `--dist-local N` 的统一入口
 * eval-course-ckpt.ts，比较 wall-time 与单位时间吞吐，找总吞吐峰值并行度。
 *
 * 2026-11-29：m1-eval.ts 删除（其 --workers 8 本机无界并发造成整机 OOM）。本机
 * 并发的唯一旋钮改为 eval-course-ckpt 的 `--dist-local`（Python BatchEvalRunner
 * 的本机份额，一局一 bun 子进程、有界），不再是 TS 进程内无界 worker 池。
 *
 * 用法：bun tools/perf/scan-intent-concurrency.ts [--games 150] [--seed0 1] [--workers 2,4,8]
 * 注意：须在无其它大任务时跑（本工具自身串行跑各档，避免自相争抢污染测量）。
 */
import { spawnSync } from 'node:child_process'

const arg = (name: string, fb: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fb
}
const course = arg('course', 'classic35')
const games = Number(arg('games', '150'))
const seed0 = Number(arg('seed0', '1'))
const weights = arg('weights', 'tmp/intent-weights-Bp.json')
const workersList = (arg('workers', '8,4,2') ?? '8,4,2').split(',').map(Number)

const rows: Array<{ w: number; sec: number; games: number; wps: number }> = []
for (const w of workersList) {
  const t0 = Date.now()
  const r = spawnSync(
    'bun',
    [
      'tools/sim/eval-course-ckpt.ts',
      '--course',
      course,
      '--policy',
      'intent-exec',
      '--weights',
      weights,
      '--games',
      String(games),
      '--seed0',
      String(seed0),
      '--dist-local',
      String(w),
      '--out',
      `tmp/intent_scan_w${w}.jsonl`,
    ],
    { windowsHide: true, stdio: 'pipe', encoding: 'utf8' },
  )
  const sec = (Date.now() - t0) / 1000
  const out = r.stderr + '\n' + r.stdout
  const win = out.match(/pass rate[^\n]*/) ?? []
  rows.push({ w, sec, games, wps: games / sec })
  console.log(`[scan] w=${w}: ${sec.toFixed(1)}s  ${win[0] ?? ''}`)
}
console.log('---')
rows.sort((a, b) => b.wps - a.wps)
for (const r of rows) {
  console.log(
    `w=${r.w}: ${r.sec.toFixed(1)}s  ${r.games}/${r.sec.toFixed(1)}s = ${r.wps.toFixed(2)} 局/s  (vs best ${((r.wps / rows[0].wps) * 100).toFixed(0)}%)`,
  )
}
console.log(`最优并行度: w=${rows[0].w}`)

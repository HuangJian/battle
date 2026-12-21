/**
 * long-shoot-cmp.ts —— x202 里**每一段延续 ≥200 ticks 的人类 SHOOT** 的接管对照面板。
 *
 * 用法：
 *   bun tools/sim/human-replay/long-shoot-cmp.ts --games 202 --jobs 8 --out tmp/long-shoot
 *   bun tools/sim/human-replay/long-shoot-cmp.ts --min-len 500 --back 20 --out tmp/ls500
 *   # 胜率口径：每局首条长 SHOOT 段前 back=15 拍接管，跑到关卡终局
 *   bun tools/sim/human-replay/long-shoot-cmp.ts --games 202 --jobs 8 --until-end --first-only --out tmp/ls-win
 *   bun tools/sim/human-replay/long-shoot-cmp.ts --trace-game 30 --trace-seg 0 --out tmp/ls-tr
 *
 * 口径（用户 2026-12-15 最终选择）：段开始前 `back` 拍接管、注入当时人类目标集、跑到段尾；
 * 主读数 = 进入 SHOOT 的延迟 / 窗口内 SHOOT 拍数与最长连续段（对齐人类时长）。
 * 缺省 min-len=200、back=20：用户实测 back=200 闭环两条期望不可达（oracle 上界也不足），
 * 选择缩短到 back=20；代价见 docs/rule-ai.md「用户选择 back=20」节与 DECISIONS。
 * back=200 仍可用 `--back 200` 显式复现。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defaultWorkerCount, WorkerPool } from '../../lib/worker-pool'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import type { LongShootRow, LongShootTask } from './long-shoot-cmp-run'
import { longShootSegmentsOf } from './long-shoot-cmp-run'

const argv = process.argv.slice(2)
const argNum = (flag: string, dflt: number): number => {
  const j = argv.indexOf(flag)
  if (j < 0) return dflt
  const v = Number(argv[j + 1])
  return Number.isFinite(v) ? v : dflt
}
const jobs = Math.max(1, Math.floor(argNum('--jobs', defaultWorkerCount())))
const games = Math.max(1, Math.floor(argNum('--games', 202)))
const minLen = Math.max(1, Math.floor(argNum('--min-len', 200)))
const back = Math.max(0, Math.floor(argNum('--back', 20)))
const untilEnd = argv.includes('--until-end')
/** untilEnd 的超帧余量（缺省 2400，与整局面板一致）。 */
const tail = Math.max(0, Math.floor(argNum('--tail', 2400)))
/** 胜率口径：每局只取第一条长 SHOOT 段作接管点（避免同局多段重复计分）。 */
const firstOnly = argv.includes('--first-only')
const every = Math.max(1, Math.floor(argNum('--every', 6)))
const outDir = argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/long-shoot'
const LABELS = argv.includes('--labels')
  ? argv[argv.indexOf('--labels') + 1]!
  : 'tmp/human-goal-labels-x202'
const REPLAYS =
  argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x202.ndjson'
const traceGame = argv.includes('--trace-game') ? argNum('--trace-game', -1) : -1
const traceSeg = argv.includes('--trace-seg') ? argNum('--trace-seg', -1) : -1
const replayOut = argv.includes('--replay-out')
  ? argv[argv.indexOf('--replay-out') + 1]!
  : undefined
const over: Record<string, number | boolean> = argv.includes('--over')
  ? (JSON.parse(argv[argv.indexOf('--over') + 1]!) as Record<string, number | boolean>)
  : {}

const lines = readFileSync(REPLAYS, 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim())
const tasks: LongShootTask[] = []
for (let g = 0; g < Math.min(games, lines.length); g++) {
  const parsed = parseReplayFile(lines[g]!)
  if ('error' in parsed) continue
  const frames = unpackFrames(parsed.replay.frames)?.p1.length ?? 0
  const labelsFile = join(LABELS, `${g}.ndjson`)
  const segs = longShootSegmentsOf(labelsFile, frames, minLen)
  for (let s = 0; s < (firstOnly ? Math.min(1, segs.length) : segs.length); s++) {
    const sg = segs[s]!
    const trace = traceGame === g && (traceSeg < 0 || traceSeg === s)
    tasks.push({
      id: tasks.length,
      game: g,
      line: lines[g]!,
      labelsFile,
      segIndex: s,
      start: sg.start,
      end: sg.end,
      back,
      untilEnd,
      tail,
      every,
      over,
      trace,
      replayOut: trace && replayOut ? replayOut : undefined,
    })
  }
}

const pool = new WorkerPool<LongShootTask, { id: number; row: LongShootRow | null }>(
  () => new Worker(new URL('./long-shoot-cmp-worker.ts', import.meta.url).href),
  jobs,
  'long-shoot-cmp',
)
const out = await pool
  .runBatch(tasks, (done) => {
    if (done % 10 === 0 || done === tasks.length)
      process.stderr.write(`  ${done}/${tasks.length}\n`)
  })
  .finally(() => pool.terminate())
const rows = out.map((o) => o.row).filter((r): r is LongShootRow => r !== null)
mkdirSync(outDir, { recursive: true })
writeFileSync(
  join(outDir, 'rows.ndjson'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
  'utf8',
)

// ------------------------------------------------------------------ 汇总
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)
const median = (xs: number[]): number => {
  if (!xs.length) return NaN
  const s = xs.slice().sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}
const pct = (a: number, b: number): string => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`
const f1 = (x: number): string => (Number.isFinite(x) ? x.toFixed(1) : '—')
/** 新字段对旧结果文件可能缺失：统一兜底。 */
const num = (x: number | undefined, d = 0): number =>
  typeof x === 'number' && Number.isFinite(x) ? x : d
const sum = (f: (r: LongShootRow) => number): number => rows.reduce((a, r) => a + f(r), 0)
const n = rows.length
// `rEnterLag === -1` 才表示窗口内从没进过 SHOOT；负值 = 接管后的 lead-in 期内就切进去了
// （段首前 N 拍），属于「≤0」桶，不能算「没进过」。
const entered = rows.filter((r) => r.rEnterLag !== -1)
const lags = entered.map((r) => r.rEnterLag)
const bucketOf = (lag: number): string =>
  lag <= 0
    ? '≤0（段首前/当拍已在）'
    : lag <= 12
      ? '1–12'
      : lag <= 60
        ? '13–60'
        : lag <= 200
          ? '61–200'
          : '>200'
const lagBuckets = new Map<string, number>()
for (const lag of lags) lagBuckets.set(bucketOf(lag), (lagBuckets.get(bucketOf(lag)) ?? 0) + 1)
const never = n - entered.length

const L: string[] = []
L.push(`# 长 SHOOT 段接管对照（${n} 段 · ${new Set(rows.map((r) => r.game)).size} 局 · x202）`)
L.push('')
L.push(
  `- 口径：段长 ≥ **${minLen}** 拍 · 提前 **${back}** 拍接管 · 注入 t0 人类目标集 · ${
    untilEnd ? '跑到关卡终局（胜率口径）' : `跑到段尾`
  }（every=${every}${untilEnd ? ` · 超帧余量 +${tail}` : ''}）`,
)
if (untilEnd) {
  const gamesN = new Set(rows.map((r) => r.game)).size
  const oc = (f: (r: LongShootRow) => string): Record<string, number> => {
    const m: Record<string, number> = {}
    for (const r of rows) {
      const k = f(r)
      m[k] = (m[k] ?? 0) + 1
    }
    return m
  }
  const ro = oc((r) => r.rOutcome)
  const ho = oc((r) => r.hOutcome)
  const clear = ro['clear'] ?? 0
  const hClear = ho['clear'] ?? 0
  L.push('')
  L.push('## 胜率（从长 SHOOT 段前接管，跑到关卡终局）')
  L.push('')
  L.push(
    `- 分母：x202 中有 ≥${minLen} 拍长 SHOOT 段的 **${gamesN}** 局（每局取首段作接管点；其余局无长段、无接管点）`,
  )
  L.push(
    `- 规则：通关 **${clear}/${n}**（**${pct(clear, n)}**）· 基地被拆 ${ro['base'] ?? 0} · 阵亡 ${ro['died'] ?? 0} · 未到终局 ${ro['timeout'] ?? 0}`,
  )
  L.push(
    `- 同局人类录像结局：通关 ${hClear}（${pct(hClear, n)}）· 基地被拆 ${ho['base'] ?? 0} · 阵亡 ${ho['died'] ?? 0} · 未完 ${ho['timeout'] ?? 0}`,
  )
  L.push(
    `- 实际跑拍数（mean）${f1(mean(rows.map((r) => r.rTicks)))} · 从接管点到终局（mean）${f1(mean(rows.map((r) => r.rTicks - (r.t0 - r.start))))}`,
  )
  L.push('')
}
L.push(
  `- 注入：非 HOLD **${rows.filter((r) => r.injectedSig !== 'HOLD').length}/${n}**；执行器留住 **${rows.filter((r) => r.injectedKept).length}/${rows.filter((r) => r.injectedSig !== 'HOLD').length}**`,
)
const injCounts = new Map<string, number>()
for (const r of rows) injCounts.set(r.injectedSig, (injCounts.get(r.injectedSig) ?? 0) + 1)
L.push(
  `- 注入签名分布：${[...injCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ')}`,
)
L.push('')
L.push('## 进入 SHOOT 的速度')
L.push('')
L.push('| 桶（段首后拍） | 段数 | 占比 |')
L.push('|---|---:|---:|')
for (const b of ['≤0（段首前/当拍已在）', '1–12', '13–60', '61–200', '>200']) {
  const c = lagBuckets.get(b) ?? 0
  L.push(`| ${b} | ${c} | ${pct(c, n)} |`)
}
L.push(`| **没进过 SHOOT** | **${never}** | **${pct(never, n)}** |`)
L.push('')
L.push(
  `- 进入延迟（进了的段）：mean ${f1(mean(lags))} · p50 ${f1(median(lags))} · 最快 ${lags.length ? Math.min(...lags) : '—'} · 最慢 ${lags.length ? Math.max(...lags) : '—'}`,
)
L.push(`- 注入后第一拍 activeGoal：${[...new Set(rows.map((r) => r.rExitAtStart))].join(' / ')}`)
L.push('')
L.push('## 切换准确率（对齐人类的 SHOOT 起点）')
L.push('')
const byPre = new Map<string, LongShootRow[]>()
for (const r of rows) {
  const k = r.preSig
  const arr = byPre.get(k) ?? []
  arr.push(r)
  byPre.set(k, arr)
}
const hLag = rows.filter((r) => num(r.hSwitchTick, -1) >= 0).map((r) => num(r.hSwitchTick) - r.t0)
const deltas = rows
  .filter((r) => Number.isFinite(r.switchDelta))
  .map((r) => r.switchDelta as number)
const preNotShoot = rows.filter((r) => !r.preSig.includes('SHOOT'))
const nsEntered = preNotShoot.filter((r) => r.rEnterLag !== -1)
const nsDeltas = preNotShoot
  .filter((r) => Number.isFinite(r.switchDelta))
  .map((r) => r.switchDelta as number)
const near = (xs: number[], d: number): string =>
  pct(xs.filter((x) => Math.abs(x) <= d).length, xs.length)
L.push(
  `- 人类在接管后进入 SHOOT 的拍数（期望≈back=${back}，即段首）：mean ${f1(mean(hLag))} · p50 ${f1(median(hLag))}`,
)
L.push(
  `- **delta = 规则首次进 SHOOT − 人类首次 SHOOT**（正=晚切，负=早切）：mean ${f1(mean(deltas))} · p50 ${f1(median(deltas))} · |delta|≤10 **${near(deltas, 10)}** · ≤20 **${near(deltas, 20)}** · ≤30 **${near(deltas, 30)}** · 早于人类（<−10）**${pct(deltas.filter((x) => x < -10).length, deltas.length)}**`,
)
L.push(
  `- 接管时人类**还不是 SHOOT**（preSig 非 SHOOT）的段：${preNotShoot.length} 段 · 规则进了 **${pct(nsEntered.length, preNotShoot.length)}** · delta mean ${f1(mean(nsDeltas))} · p50 ${f1(median(nsDeltas))}`,
)
const shootBothSum = sum((r) => num(r.shootBoth))
const rShootSum = sum((r) => r.rShootTicks)
const winSum = sum((r) => num(r.rWinTicks, r.len))
L.push(
  `- **精确率**（规则 SHOOT 拍中人类也在 SHOOT）= ${pct(shootBothSum, rShootSum)} · **召回**（窗口内规则 SHOOT 覆盖）= ${pct(rShootSum, winSum)}`,
)
L.push('')
L.push('| preSig | 段数 | 进了 SHOOT | delta p50 | 精确率 | 召回 |')
L.push('|---|---:|---:|---:|---:|---:|')
for (const [k, rs] of [...byPre.entries()].sort((a, b) => b[1].length - a[1].length)) {
  const ent = rs.filter((r) => r.rEnterLag !== -1)
  const ds = rs.filter((r) => Number.isFinite(r.switchDelta)).map((r) => r.switchDelta as number)
  L.push(
    `| ${k} | ${rs.length} | ${pct(ent.length, rs.length)} | ${f1(median(ds))} | ${pct(
      sum((r) => num(r.shootBoth)),
      sum((r) => r.rShootTicks),
    )} | ${pct(
      sum((r) => r.rShootTicks),
      sum((r) => num(r.rWinTicks, r.len)),
    )} |`,
  )
}
L.push('')
L.push('## 持续时长对齐')
L.push('')
L.push('| 指标 | 人类 | 规则 |')
L.push('|---|---:|---:|')
L.push(
  `| 窗口 SHOOT 拍（mean） | ${f1(mean(rows.map((r) => r.hShootTicks)))} | ${f1(mean(rows.map((r) => r.rShootTicks)))} |`,
)
L.push(
  `| 最长连续 SHOOT 拍（mean） | ${f1(mean(rows.map((r) => r.len)))} | ${f1(mean(rows.map((r) => r.rLongestRun)))} |`,
)
L.push(`| SHOOT 区间数（mean） | 1 | ${f1(mean(rows.map((r) => r.rRuns)))} |`)
L.push(`| 持续比 rShoot/hShoot（mean） | — | ${f1(mean(rows.map((r) => r.durRatio)))} |`)
L.push(`| 最长段比 rLongest/hLen（mean） | — | ${f1(mean(rows.map((r) => r.longestRatio)))} |`)
L.push('')
const ratioBands: [string, (x: number) => boolean][] = [
  ['<0.25', (x) => x < 0.25],
  ['0.25–0.5', (x) => x >= 0.25 && x < 0.5],
  ['0.5–0.8', (x) => x >= 0.5 && x < 0.8],
  ['0.8–1.0', (x) => x >= 0.8 && x <= 1.0],
  ['>1.0（超人类）', (x) => x > 1.0],
]
L.push('| 持续比桶 | 段数 | 占比 |')
L.push('|---|---:|---:|')
for (const [name, f] of ratioBands) {
  const c = rows.filter((r) => f(r.durRatio)).length
  L.push(`| ${name} | ${c} | ${pct(c, n)} |`)
}
L.push('')
L.push(
  `- 持续比 ≥0.8：**${pct(rows.filter((r) => r.durRatio >= 0.8).length, n)}**；≥0.5：**${pct(rows.filter((r) => r.durRatio >= 0.5).length, n)}**`,
)
L.push('')
L.push('## 据守落点与人类选点（SHOOT）')
L.push('')
const entryHoldDists = rows
  .filter((r) => num(r.entryHoldDist, -1) >= 0)
  .map((r) => num(r.entryHoldDist))
const overlapDists = rows.flatMap((r) => r.stanceDists ?? [])
const within = (xs: number[], d: number): string => pct(xs.filter((x) => x <= d).length, xs.length)
const same = (xs: number[]): string => pct(xs.filter((x) => x === 0).length, xs.length)
L.push(
  `- 规则首次进 SHOOT 落点 vs 人类段首落点（n=${entryHoldDists.length}）：p50 **${f1(median(entryHoldDists))}** 格 · mean ${f1(mean(entryHoldDists))} · 同格 **${same(entryHoldDists)}** · ≤1 格 **${within(entryHoldDists, 1)}** · ≤2 格 **${within(entryHoldDists, 2)}** · ≤4 格 **${within(entryHoldDists, 4)}**`,
)
L.push(
  `- 双方同拍 SHOOT 时玩家格距（${overlapDists.length} 拍）：p50 **${f1(median(overlapDists))}** 格 · mean ${f1(mean(overlapDists))} · 同格 **${same(overlapDists)}** · ≤1 格 **${within(overlapDists, 1)}** · ≤2 格 **${within(overlapDists, 2)}** · ≤4 格 **${within(overlapDists, 4)}**`,
)
L.push('')
L.push('## 执行器实际 activeGoal 分布（窗口内）')
L.push('')
const actTime = new Map<string, number>()
for (const r of rows) {
  for (const p of r.actPhases) actTime.set(p.sig, (actTime.get(p.sig) ?? 0) + p.ticks)
}
const actTot = [...actTime.values()].reduce((a, b) => a + b, 0)
L.push('| activeGoal | 拍 | 占比 |')
L.push('|---|---:|---:|')
for (const [k, v] of [...actTime.entries()].sort((a, b) => b[1] - a[1])) {
  L.push(`| ${k} | ${v} | ${pct(v, actTot)} |`)
}
L.push('')
L.push('## 执行器统计（窗口内合计）')
L.push('')
const stSum = (k: keyof LongShootRow['st']): number => rows.reduce((a, r) => a + r.st[k], 0)
L.push(
  `- 弹槽 ${stSum('switches')} · targetGone ${stSum('targetGone')} · unreachable ${stSum('unreachable')} · invalid ${stSum('invalid')}`,
)
L.push(
  `- blockedShots ${stSum('blockedShots')}（无车道 ${stSum('blockedNoLane')} · 无解 ${stSum('blockedNoSolution')}）· silentNoLane ${stSum('silentNoLane')}`,
)
L.push(
  `- readyTicks ${stSum('readyTicks')} · firingTicks ${stSum('firingTicks')} · shootIdleTicks ${stSum('shootIdleTicks')}`,
)
L.push('')
const gateTot = new Map<string, number>()
for (const r of rows) {
  for (const [k, v] of Object.entries(r.gates)) gateTot.set(k, (gateTot.get(k) ?? 0) + v)
}
L.push('### 目标层拦截门累计（每次 replan 记一次，诊断用）')
L.push('')
L.push('| 门 | 次数 |')
L.push('|---|---:|')
for (const [k, v] of [...gateTot.entries()].sort((a, b) => b[1] - a[1])) {
  L.push(`| ${k} | ${v} |`)
}
L.push('')
const exitTot = new Map<string, number>()
for (const r of rows) {
  for (const [k, v] of Object.entries(r.exits ?? {})) exitTot.set(k, (exitTot.get(k) ?? 0) + v)
}
const exitSum = [...exitTot.values()].reduce((a, b) => a + b, 0)
L.push(`### SHOOT→非 SHOOT 转换归因（窗口内共 ${exitSum} 次；按当拍世界状态回溯，诊断用）`)
L.push('')
L.push('| 原因 | 次数 | 占比 |')
L.push('|---|---:|---:|')
for (const [k, v] of [...exitTot.entries()].sort((a, b) => b[1] - a[1])) {
  L.push(`| ${k} | ${v} | ${pct(v, exitSum)} |`)
}
L.push('')
L.push('## 窗口内交战效率（人类 vs 规则）')
L.push('')
L.push('| 指标 | 人类 | 规则 |')
L.push('|---|---:|---:|')
L.push(`| 开火 | ${sum((r) => r.hShots)} | ${sum((r) => r.rShots)} |`)
L.push(`| 命中 | ${sum((r) => r.hHits)} | ${sum((r) => r.rHits)} |`)
L.push(`| 击杀 | ${sum((r) => r.hKills)} | ${sum((r) => r.rKills)} |`)
L.push(`| 伤害 | ${sum((r) => r.hDmg)} | ${sum((r) => r.rDmg)} |`)
L.push(`| 基地掉血 | ${sum((r) => r.hBaseDmg)} | ${sum((r) => r.rBaseDmg)} |`)
L.push(
  `| **SHOOT 拍基地掉血** | ${f1(sum((r) => num(r.hShootBaseDmg)))} | ${f1(sum((r) => num(r.rShootBaseDmg)))} |`,
)
L.push(
  `| 每 SHOOT 拍伤害 | ${f1(
    sum((r) => r.hDmg) /
      Math.max(
        1,
        sum((r) => r.hShootTicks),
      ),
  )} | ${f1(
    sum((r) => r.rDmg) /
      Math.max(
        1,
        sum((r) => r.rShootTicks),
      ),
  )} |`,
)
L.push(`| 玩家掉血 | ${sum((r) => r.hHpDmg)} | ${sum((r) => r.rHpDmg)} |`)
L.push(
  `| 命中率 | ${pct(
    sum((r) => r.hHits),
    sum((r) => r.hShots),
  )} | ${pct(
    sum((r) => r.rHits),
    sum((r) => r.rShots),
  )} |`,
)
L.push(
  `| 目标集逐 tick 一致 | — | 全等 ${pct(
    sum((r) => r.agreeSet),
    sum((r) => r.cmpTicks),
  )} · 主目标 ${pct(
    sum((r) => r.agreePrimary),
    sum((r) => r.cmpTicks),
  )} |`,
)
L.push('')
L.push('## SHOOT 延续期间的基地压力（窗口内 basePressure，band=40）')
L.push('')
const winTot = sum((r) => num(r.hWinTicks, r.len))
L.push('| 指标 | 人类 | 规则 |')
L.push('|---|---:|---:|')
L.push(
  `| 压力均值 | ${f1(sum((r) => num(r.hPressMean) * num(r.hWinTicks, r.len)) / Math.max(1, winTot))} | ${f1(
    sum((r) => num(r.rPressMean) * num(r.rWinTicks, r.len)) /
      Math.max(
        1,
        sum((r) => num(r.rWinTicks, r.len)),
      ),
  )} |`,
)
L.push(
  `| 压力峰值（mean of max） | ${f1(mean(rows.map((r) => num(r.hPressMax))))} | ${f1(mean(rows.map((r) => num(r.rPressMax))))} |`,
)
L.push(
  `| 压力 >0.2 拍占比 | ${pct(
    sum((r) => num(r.hPressHigh)),
    winTot,
  )} | ${pct(
    sum((r) => num(r.rPressHigh)),
    sum((r) => num(r.rWinTicks, r.len)),
  )} |`,
)
L.push('')
L.push('## 按接管时人类签名分桶')
L.push('')
L.push(
  '| preSig | 段数 | 进了 SHOOT | 进入延迟 p50 | 持续比 mean | 最长段比 mean | 规则击杀 | 人类击杀 |',
)
L.push('|---|---:|---:|---:|---:|---:|---:|---:|')
for (const [k, rs] of [...byPre.entries()].sort((a, b) => b[1].length - a[1].length)) {
  // 与顶部口径一致：只有 `-1` 才是「没进过」，负 lag 属「≤0」桶（段首前已切入）。
  const ent = rs.filter((r) => r.rEnterLag !== -1)
  L.push(
    `| ${k} | ${rs.length} | ${pct(ent.length, rs.length)} | ${f1(median(ent.map((r) => r.rEnterLag)))} | ${f1(mean(rs.map((r) => r.durRatio)))} | ${f1(mean(rs.map((r) => r.longestRatio)))} | ${f1(mean(rs.map((r) => r.rKills)))} | ${f1(mean(rs.map((r) => r.hKills)))} |`,
  )
}
L.push('')
L.push('## 逐段明细（按持续比升序）')
L.push('')
L.push(
  '| game | seg | len | preSig | 注入 | 进SHOOT lag | SHOOT拍 | 持续比 | 最长段 | 区间 | 落点距 | 重叠拍距p50 | 人类 shot/kill | 规则 shot/kill | 规则终局 | 剩敌 | 人类终局 |',
)
L.push('|---:|---:|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|---|---|')
for (const r of rows.slice().sort((a, b) => a.durRatio - b.durRatio)) {
  L.push(
    `| ${r.game} | ${r.segIndex} | ${r.len} | ${r.preSig} | ${r.injectedSig} | ${r.rEnterLag} | ${r.rShootTicks} | ${r.durRatio.toFixed(2)} | ${r.rLongestRun} | ${r.rRuns} | ${num(r.entryHoldDist, -1) | 0} | ${f1(median(r.stanceDists ?? []))} | ${r.hShots}/${r.hKills} | ${r.rShots}/${r.rKills} | ${r.rOutcome} | ${num(r.rLeft)} | ${r.hOutcome} |`,
  )
}
L.push('')
const text = L.join('\n')
writeFileSync(join(outDir, 'report.md'), text + '\n', 'utf8')
console.log(text)
if (traceGame >= 0) {
  const tr = rows.find((r) => r.trace)?.trace ?? []
  writeFileSync(join(outDir, 'trace.txt'), tr.join('\n') + '\n', 'utf8')
  console.log(tr.join('\n'))
}

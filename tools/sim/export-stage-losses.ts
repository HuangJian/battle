#!/usr/bin/env bun
/**
 * export-stage-losses.ts — 从满池结果 JSONL 里挑出指定关卡的全部败局，
 * 逐个用 export-eval-game.ts 复现并导出 .replay（HTML「逐关表现」表格的
 * 「导出败局replay」按钮复制的就是这条命令）。
 *
 * 用法（在仓库根目录执行）：
 *   bun tools/sim/export-stage-losses.ts \
 *     --jsonl tmp/rule-hard-<tag>.jsonl \
 *     --stage 3 \
 *     [--course nn-training/levels/classic35.jsonc] \
 *     [--difficulty hard] \
 *     [--commit <数据来源commit>] \
 *     [--out reports/replays]
 *
 * 缺省直接导出到 `reports/replays/`（不建子目录）；如需集中存放可显式 `--out <dir>`。
 * 口径与报告一致：`--stage` 为课程内的 **0 基** 关序；「败局」= 池里的非胜局
 * （win !== true，含超时/命尽/拆家）；按 seed 去重后**逐局全量导出，不做二次过滤**
 * ——即使当前代码复现为通关也照导（池是筛选依据）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { arg } from '../lib/cli'
import type { RuleGameRow } from './report-html'

/** 仓库根：优先 cwd（报告复制的命令在仓库根执行），AOT 下再按本脚本位置回推。 */
function findRoot(): string {
  const fromFile = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  for (const c of [process.cwd(), fromFile]) {
    if (existsSync(resolve(c, 'tools/sim/export-eval-game.ts'))) return c
  }
  return process.cwd()
}

const ROOT = findRoot()

/** AOT 运行本脚本时 process.execPath 可能指向 tmp/aot/*.exe（不存在），所以显式解析 bun。 */
function findBun(): string {
  const envBun = process.env.BUN
  if (envBun && existsSync(envBun)) return envBun
  if (/^bun(\.exe)?$/i.test(basename(process.execPath))) return process.execPath
  const probe = process.platform === 'win32' ? 'where.exe' : 'command -v'
  const r = spawnSync(probe, ['bun'], { encoding: 'utf8', windowsHide: true })
  const first = String(r.stdout ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean)
  if (first && existsSync(first)) return first
  return 'bun'
}

const BUN = findBun()

function fail(msg: string): never {
  process.stderr.write(`[export-stage-losses] ${msg}\n`)
  process.exit(2)
}

const jsonlPath = arg('jsonl') ?? fail('--jsonl <满池结果.jsonl> 必填')
const stageArg = arg('stage') ?? fail('--stage <0 基关序> 必填')
const stageIndex = Number(stageArg)
if (!Number.isInteger(stageIndex) || stageIndex < 0) fail(`--stage 非法：${stageArg}`)
const course = arg('course')
const difficulty = arg('difficulty') ?? 'hard'
/** 可选：该池数据来源 commit；仅用于「败局转胜局」时给出恢复建议。 */
const commit = arg('commit')
const outDir = arg('out') ?? 'reports/replays'
const policy = arg('policy') ?? 'rule'

let rows: RuleGameRow[]
try {
  rows = readFileSync(jsonlPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as RuleGameRow)
} catch (e) {
  fail(`读取 jsonl 失败 ${jsonlPath}: ${(e as Error).message}`)
}

/** 与 report-html.stageIndexOf 同口径推 0 基关序。 */
function stageIndexOf(r: RuleGameRow): number {
  if (typeof r.stageId === 'number' && Number.isInteger(r.stageId) && r.stageId >= 2000) {
    return r.stageId - 2000
  }
  return typeof r.id === 'number' ? ((r.id % 35) + 35) % 35 : -1
}

const losses = rows
  .map((r, order) => ({ r, order }))
  .filter(({ r }) => stageIndexOf(r) === stageIndex)
  .filter(({ r }) => r.win !== true)
  .sort((a, b) => (a.r.seed ?? a.order) - (b.r.seed ?? b.order))

if (losses.length === 0) {
  process.stdout.write(
    `[export-stage-losses] ${jsonlPath} 第 ${stageIndex + 1} 关没有败局（无需导出）\n`,
  )
  process.exit(0)
}

mkdirSync(resolve(ROOT, outDir), { recursive: true })
// 中间产物（每局 --out 的落点）不进 reports/replays，统一丢到仓库 tmp。
const evalDir = resolve(ROOT, 'tmp/.export-stage-losses-eval')
mkdirSync(evalDir, { recursive: true })

const outAbs = resolve(ROOT, outDir)

let ok = 0
let failed = 0
const turnedWins: string[] = []
for (const { r } of losses) {
  const seed = r.seed ?? 0
  const args = [
    'tools/sim/export-eval-game.ts',
    '--policy',
    policy,
    ...(course ? ['--course', course] : []),
    '--stage',
    String(stageIndex),
    '--seed',
    String(seed),
    '--difficulty',
    difficulty,
    '--out',
    `${evalDir}/${r.id ?? stageIndex + '-' + seed}`,
    '--replay',
    outDir,
  ]
  let res = spawnSync(BUN, args, {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  })
  if (res.error && res.error.message.includes('ENOENT')) {
    // Windows 下裸名有时需 shell 解析；仍失败再用绝对/别名重试一次。
    res = spawnSync(BUN, args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'inherit'],
      shell: true,
      windowsHide: true,
    })
  }
  const line =
    String(res.stdout ?? '')
      .trim()
      .split(/\r?\n/)
      .pop() ?? ''
  if (line) process.stdout.write(`${line}\n`)
  if (res.status === 0) {
    ok++
    const win = /win=(true|false)/.exec(line)?.[1] === 'true'
    if (win) turnedWins.push(String(seed))
  } else {
    failed++
    process.stderr.write(
      `[export-stage-losses] 失败 id=${r.id ?? '-'} seed=${seed} exit=${res.status}${res.error ? ` (${res.error.message})` : ''}\n`,
    )
  }
}

process.stdout.write(
  `\n[export-stage-losses] 第 ${stageIndex + 1} 关败局 ${losses.length} 局：导出 ${ok} / 失败 ${failed}` +
    (turnedWins.length > 0
      ? `；其中 ${turnedWins.length} 局当前代码复现为胜局（seeds: ${turnedWins.join(',')}）`
      : '') +
    `\n[export-stage-losses] 录像目录 ${outDir}${existsSync(outAbs) ? '' : '（未创建）'}\n`,
)
if (turnedWins.length > 0) {
  const hint = commit
    ? `该池数据来自 commit ${commit}；如需逐拍复现历史败局，请切回该提交后重跑本命令（例如 git checkout ${commit} -- src/ai），或以其为基线对比。`
    : `未指定 --commit；如需逐拍复现历史败局，请用产出该 jsonl 的 git commit 恢复代码后重跑本命令。`
  process.stderr.write(
    `\n[提醒] ${turnedWins.length} 局「池内败局 → 当前复现胜局」：代码可能已经变化。${hint}\n`,
  )
}
if (failed > 0) process.exit(1)

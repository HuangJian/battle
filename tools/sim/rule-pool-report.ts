#!/usr/bin/env bun
/**
 * rule-pool-report.ts — 把 Rule AI 满池 2100 局 JSONL 渲染成 HTML 报告。
 *
 * 定位：commit 后的收尾动作（docs/rule-ai-debugging-methodology.md §6）。满池仿真的
 * 结果 jsonl 已由 `eval-course-ckpt --policy rule --games 2100` 产出，这里只负责
 * 「读 jsonl → 聚合/翻转对比 → 写 HTML」，不跑仿真；报告逻辑全在 report-html.ts。
 *
 * 用法：
 *   bun tools/sim/rule-pool-report.ts --cur tmp/rule-hard-<tag>.jsonl \
 *     [--baseline tmp/rule-hard-<baseline>.jsonl] \
 *     [--label "gXXX: 变更说明"] [--course classic35] [--difficulty hard] \
 *     [--seed0 43895720] [--commit <short-hash>] [--out <file>]
 *
 * 缺省：报告统一落到 `reports/html/rule-pool-<commit>.html`（`--commit` 缺省取
 * `git rev-parse --short HEAD`），避免 tmp 清理时误伤；`--label` = jsonl 文件名。
 */
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { arg } from '../lib/cli'
import { buildRulePoolHtml, parseRulePoolJsonl, type RuleGameRow } from './report-html'

/** 当前 HEAD 短 hash（仅用于报告文件名/标注）；非 git 环境退化为 undefined。 */
function gitShortHead(): string | undefined {
  try {
    const s = execSync('git rev-parse --short HEAD', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    return s || undefined
  } catch {
    return undefined
  }
}

function fail(msg: string): never {
  process.stderr.write(`[rule-pool-report] ${msg}\n`)
  process.exit(2)
}

const curPath = arg('cur') ?? fail('--cur <jsonl> required')
const baselinePath = arg('baseline')
const commitRaw = arg('commit') ?? gitShortHead() ?? 'nogit'
const commit = commitRaw.replace(/[^\w.-]/g, '') || 'nogit'
const outPath = arg('out') ?? `reports/html/rule-pool-${commit}.html`
const label = arg('label') ?? basename(curPath, '.jsonl')

let baselineRows: RuleGameRow[] = []
if (baselinePath) {
  try {
    baselineRows = parseRulePoolJsonl(readFileSync(baselinePath, 'utf8'))
  } catch (e) {
    fail(`读取基线失败 ${baselinePath}: ${(e as Error).message}`)
  }
}
let rows: RuleGameRow[]
try {
  rows = parseRulePoolJsonl(readFileSync(curPath, 'utf8'))
} catch (e) {
  fail(`读取本次结果失败 ${curPath}: ${(e as Error).message}`)
}

const seed0Raw = arg('seed0')
const course = arg('course')
const html = buildRulePoolHtml(rows, {
  label,
  commit,
  course,
  difficulty: arg('difficulty'),
  policy: 'rule',
  seed0: seed0Raw !== undefined ? Number(seed0Raw) : undefined,
  source: curPath,
  command:
    `bun tools/sim/eval-course-ckpt.ts --course ${course ?? 'nn-training/levels/classic35.jsonc'}` +
    ` --policy rule --games ${rows.length} --seed0 ${seed0Raw ?? '<seed0>'} --jobs 8 --out ${curPath}`,
  baseline: baselineRows.length > 0 ? baselineRows : undefined,
  baselineLabel: baselinePath ? basename(baselinePath, '.jsonl') : undefined,
  baselineSource: baselinePath,
})

mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, html)
process.stderr.write(
  `[rule-pool-report] ${rows.length} 局${baselineRows.length ? ` vs 基线 ${baselineRows.length} 局` : ''} → ${outPath}\n`,
)

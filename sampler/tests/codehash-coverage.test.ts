import { describe, expect, it } from 'bun:test'
import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import path from 'node:path'
import {
  collectCodeHashEntries,
  isSkippedCodeHashDir,
  isSkippedCodeHashFile,
} from '../codehash-files'

/**
 * codeHash 覆盖护栏（plan/sampler-engineering-refactor.plan.md W1-6）。
 *
 * 为什么需要它：`codehash-files.txt` 是节点可用性的唯一事实来源，但清单可以
 * 「少一行」；少登记不会让测试红——只会让云节点带着新文件跑旧逻辑（TS_CODE_DIRS
 * 整目录打包，`test_ts_code_tree_reproduces_code_hash` 抓不到）。
 *
 * 规则：
 *   ① `sampler/**` 下每个会被 import/执行的 .ts 必须在展开集里；
 *   ② 例外仅限三个明确不入集的诊断/占位脚本 + `tests/` + `scripts/`；
 *   ③ `sampler/agent/` 是目录条目，目录里出现非 .ts 文件会让 hash 多出 TS/Python
 *      两侧都没预期的内容 ⇒ 直接红。
 */

const SAMPLER = path.resolve(import.meta.dir, '..')

/** 明确不入集（诊断/占位脚本；与 codehash-files.txt 头注一致）。 */
const ALLOWED_UNHASHED = new Set(['codehash-report.ts', 'pool-page.ts', 'test-dist-ops.ts'])

function normalize(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 复刻 codehash walk 的过滤规则，枚举 agent/ 下真实会进 hash 的文件。 */
function filesUnder(dir: string, prefix = ''): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    if (isSkippedCodeHashDir(entry.name)) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), rel))
    else if (!isSkippedCodeHashFile(entry.name)) out.push(rel)
  }
  return out
}

describe('codeHash 覆盖护栏', () => {
  it('sampler 中每个非测试/脚本 .ts 都在展开集里（allowlist 仅三个诊断脚本）', () => {
    const hashed = new Set(collectCodeHashEntries().map((e) => normalize(e.relPath)))
    const missing = [...new Bun.Glob('**/*.ts').scanSync({ cwd: SAMPLER })]
      .map(normalize)
      .filter((f) => !f.split('/').some((seg) => isSkippedCodeHashDir(seg)))
      .filter((f) => !f.startsWith('tests/') && !f.startsWith('scripts/'))
      .filter((f) => !ALLOWED_UNHASHED.has(f))
      .filter((f) => !hashed.has(`sampler/${f}`))
    expect(missing).toEqual([])
  })

  it('sampler/agent 目录条目已登记，且目录里只有 .ts（目录条目会哈希所有文件）', () => {
    const manifest = readFileSync(path.join(SAMPLER, 'codehash-files.txt'), 'utf8')
    expect(manifest.split(/\r?\n/).some((line) => line.trim() === 'sampler/agent/')).toBe(true)

    const nonTs = filesUnder(path.join(SAMPLER, 'agent')).filter((f) => !f.endsWith('.ts'))
    expect(nonTs).toEqual([])
  })
})

/**
 * import-boundary.test.ts — sampler 子项目的导入面契约（plan/sampler-subproject.plan.md §4）。
 *
 * 子项目不是靠口头约定隔离的：这里扫全部 `sampler/*.ts` 的静态 import，任何越界
 * 依赖都让门禁红。允许的边只有四类：
 *   ① `node:*` / `bun:*` / `./*`（自身）
 *   ② `../src/**`（引擎，只读）
 *   ③ `../tools/lib/cores.ts`（核数唯一口径）
 *   ④ `../tools/sim/{export-*,serve-loop,serve-any,pack-container,eval-spec}.ts`（被 spawn 的导出器）
 *
 * 运行期零第三方依赖是**不变量**：出现裸包名（非 node:/bun:）即失败，不靠 lockfile 兜底。
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const SAMPLER = path.resolve(import.meta.dir, '..')
const REPO = path.resolve(SAMPLER, '..')

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^'\"]*?from\s+['\"]([^'\"]+)['\"]/g
/** `await import('...')` 也要管：pool.ts 里那类延迟 import 同样会越过边界。 */
const DYNAMIC_RE = /\bimport\s*\(\s*['\"]([^'\"]+)['\"]\s*\)/g

/** 允许被 sampler 直接 import 的 `tools/sim` 成员（名字，不含扩展名）。 */
const ALLOWED_SIM = new Set([
  'pack-container',
  'serve-any',
  'serve-loop',
  'eval-spec',
  'export-rl-rollout',
  'export-eval-game',
  'export-goal-rollout',
  'export-intent-rollout',
  'export-option-low-rollout',
  'export-option-low-gate',
  'export-godai-bc',
])

function sourceFiles(): string[] {
  return [...new Bun.Glob('*.ts').scanSync({ cwd: SAMPLER })].map((f) => path.join(SAMPLER, f))
}

function specifiers(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(IMPORT_RE)) out.push(m[1])
  for (const m of src.matchAll(DYNAMIC_RE)) out.push(m[1])
  return out
}

describe('sampler 导入边界', () => {
  it('没有第三方运行时依赖（裸包名 = 违约）', () => {
    const bad: string[] = []
    for (const file of sourceFiles()) {
      for (const spec of specifiers(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('.') || spec.startsWith('node:') || spec.startsWith('bun:')) continue
        bad.push(`${path.relative(REPO, file)} -> ${spec}`)
      }
    }
    expect(bad).toEqual([])
  })

  it('只读依赖 src/、tools/lib/cores 与白名单里的 tools/sim 导出器', () => {
    const bad: string[] = []
    for (const file of sourceFiles()) {
      for (const spec of specifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue
        const resolved = path.resolve(path.dirname(file), spec)
        if (resolved === SAMPLER || resolved.startsWith(SAMPLER + path.sep)) continue // 自身
        if (resolved.startsWith(path.join(REPO, 'src') + path.sep)) continue // 引擎只读
        if (resolved === path.join(REPO, 'tools', 'lib', 'cores')) continue
        const sim = path.join(REPO, 'tools', 'sim')
        if (resolved.startsWith(sim + path.sep)) {
          const name = path.basename(resolved)
          if (ALLOWED_SIM.has(name)) continue
          bad.push(`${path.relative(REPO, file)} -> tools/sim/${name}（不在白名单）`)
          continue
        }
        bad.push(`${path.relative(REPO, file)} -> ${spec}`)
      }
    }
    expect(bad).toEqual([])
  })

  it('入口不直接 import 导出器（只经白名单常量 spawn）', () => {
    const entry = readFileSync(path.join(SAMPLER, 'sampler-agent.ts'), 'utf8')
    const direct = specifiers(entry).filter((s) => /export-.*-rollout|export-eval-game/.test(s))
    expect(direct).toEqual([])
  })
})

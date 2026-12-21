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

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g
/** `await import('...')` 也要管：pool.ts 里那类延迟 import 同样会越过边界。 */
const DYNAMIC_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g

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
  // Windows 上 `Bun.Glob.scanSync` 返回反斜杠路径（`node_modules\@types\...`），
  // 不归一化成 `/` 会让下面的 `startsWith('node_modules/')` 过滤全部失效，
  // 把 @types 的 .d.ts 当成 sampler 源码扫出「第三方依赖」假红（2026-12-21）。
  return [...new Bun.Glob('**/*.ts').scanSync({ cwd: SAMPLER })]
    .map((f) => f.split(path.sep).join('/'))
    .filter(
      (f) => !f.startsWith('tests/') && !f.startsWith('scripts/') && !f.startsWith('node_modules/'),
    )
    .map((f) => path.join(SAMPLER, f))
}

function specifiers(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(IMPORT_RE)) out.push(m[1])
  for (const m of src.matchAll(DYNAMIC_RE)) out.push(m[1])
  return out
}

describe('sampler 导入边界', () => {
  it('扫描集覆盖 agent/（哨兵存在；空集也能绿是假门禁）', () => {
    const rel = sourceFiles().map((f) => path.relative(SAMPLER, f).split(path.sep).join('/'))
    expect(rel).toContain('agent/capabilities.ts')
    expect(rel).toContain('agent/paths.ts')
  })

  it('agent/** 不反向 import 入口或导出器（分层方向）', () => {
    const bad: string[] = []
    const entry = path.join(SAMPLER, 'sampler-agent.ts')
    const sim = path.join(REPO, 'tools', 'sim')
    for (const file of sourceFiles()) {
      const rel = path.relative(SAMPLER, file).split(path.sep).join('/')
      if (!rel.startsWith('agent/')) continue
      for (const spec of specifiers(readFileSync(file, 'utf8'))) {
        if (!spec.startsWith('.')) continue
        const resolved = path.resolve(path.dirname(file), spec)
        // 生产 import 常省略 .ts（Bun 直接解析）；候选集必须补扩展名，否则方向断言是空转。
        const candidates = [resolved, `${resolved}.ts`, path.join(resolved, 'index.ts')]
        if (candidates.includes(entry)) bad.push(`${rel} -> sampler-agent.ts`)
        if (candidates.some((p) => p.startsWith(sim + path.sep)))
          bad.push(`${rel} -> ${spec}（导出器）`)
      }
    }
    expect(bad).toEqual([])
  })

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
        // tools/lib 下的纯工具模块（无副作用、不引第三方）：cores 与 AOT 兼容性helper。
        if (
          resolved === path.join(REPO, 'tools', 'lib', 'cores') ||
          resolved === path.join(REPO, 'tools', 'lib', 'repo-root') ||
          resolved === path.join(REPO, 'tools', 'lib', 'bun-runtime')
        ) {
          continue
        }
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

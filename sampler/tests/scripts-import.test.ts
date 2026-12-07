/**
 * scripts-import.test.ts — 诊断/基准脚本的「import 不执行」契约（plan W4-3）。
 *
 * `codehash-report.ts` / `engine-bench.ts` 过去在模块顶层直接执行；被测试或工具 import
 * 时会打印报告/跑基准。现在入口包在 `if (import.meta.main)` 里：本文件用子进程 import
 * （同进程模块已缓存，模块体不会重跑），断言 stdout 没有脚本输出。
 */
import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { REPO_ROOT } from '../codehash-files'

function importQuiet(rel: string): { stdout: string; status: number | null } {
  const url = pathToFileURL(join(REPO_ROOT, 'sampler', rel)).href
  const r = spawnSync(process.execPath, ['-e', `await import(${JSON.stringify(url)})`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  })
  return { stdout: r.stdout ?? '', status: r.status }
}

describe('脚本 import 无副作用（W4-3）', () => {
  it('codehash-report：import 时不打印 TSV 报告', () => {
    const run = importQuiet('codehash-report.ts')
    expect(run.status).toBe(0)
    expect(run.stdout).not.toContain('codeHash=')
  })

  it('engine-bench：import 时不跑基准、不打印 BENCH', () => {
    const run = importQuiet('engine-bench.ts')
    expect(run.status).toBe(0)
    expect(run.stdout).not.toContain('BENCH ')
    expect(run.stdout).not.toContain('BENCH-ARM')
  })
})

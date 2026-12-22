#!/usr/bin/env bun
/**
 * typecheck-gate.ts — `bun run typecheck` 的唯一入口（TS 门禁：0 error + 0 warning）。
 *
 * 两步：
 *   1. `bun check -i --no-script` —— 全仓 TypeScript 类型检查；
 *   2. `bun compile --no-script --trim --asset sampler/codehash-files.txt ...` —— AOT 预编译
 *      门禁入口，暴露编译器静态分析告警（缺 --asset / Worker 入口不可判 / 固化了磁盘路径等）。
 *
 * 与 `bun lint --max-warnings=0` 同口径：**warning 不许静默放过**（2026-12-21）。
 * 编译告警不改变退出码，所以这里捕获输出并扫描 `warn:`/`warning:` 行，出现即红。
 */
import { bunInterpreter } from './lib/bun-runtime'

const COMPILE_OUT = 'tmp/aot/gate/eval-course-ckpt'
const COMPILE_ENTRY = 'tools/sim/eval-course-ckpt.ts'
const WARN_RE = /(^|\n)\s*(?:warn|warning):/i

function runStep(args: string[]): { exitCode: number; output: string } {
  const proc = Bun.spawnSync([bunInterpreter(), ...args], {
    cwd: process.env.BUN_AOT_REPO_ROOT || process.cwd(),
    windowsHide: true,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.stdout.length > 0) process.stdout.write(proc.stdout)
  if (proc.stderr.length > 0) process.stderr.write(proc.stderr)
  const output = `${proc.stdout.toString()}\n${proc.stderr.toString()}`
  return { exitCode: proc.exitCode ?? 1, output }
}

const typecheck = runStep(['check', '-i', '--no-script'])
if (typecheck.exitCode !== 0) process.exit(typecheck.exitCode)

const compile = runStep([
  'compile',
  '--no-script',
  '--trim',
  '--asset',
  'sampler/codehash-files.txt',
  '--outfile',
  COMPILE_OUT,
  COMPILE_ENTRY,
])

const warningCount = (compile.output.match(new RegExp(WARN_RE.source, 'gi')) ?? []).length
if (warningCount > 0) {
  console.error(
    `\ntypecheck gate failed: ${warningCount} compiler warning(s); warnings are forbidden (0 tolerance)`,
  )
  process.exit(1)
}
if (compile.exitCode !== 0) process.exit(compile.exitCode)

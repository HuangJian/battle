/**
 * repo-root.ts — 「仓库根」在**源码运行**与 **AOT 独立可执行**下都正确的求法。
 *
 * 背景：编译后的可执行里 `import.meta.dir` 指向只读虚拟盘（本机形如 `B:\~BUN\...`），
 * 用它拼出来的工作目录会 EROFS（实测 sampler-agent：`mkdir 'B:\~BUN\tmp\dist-agent'`）。
 *
 * 解析顺序：
 *   ① 环境变量 `BUN_AOT_REPO_ROOT`（由 `tools/aot-run.ts` 启动编译产物时注入，最明确）；
 *   ② 模块相对上溯一级后**确有** `tools/aot-run.ts`（源码/JIT 路径，保持原有语义）；
 *   ③ 退回 `process.cwd()`（aot-run 以仓库根为 cwd 启动，兜底够用）。
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export function repoRootFromModule(moduleDir: string, levelsUp = 1): string {
  const fromEnv = process.env.BUN_AOT_REPO_ROOT
  if (fromEnv && fromEnv.trim()) return fromEnv

  const candidate = resolve(moduleDir, ...Array<string>(levelsUp).fill('..'))
  if (existsSync(resolve(candidate, 'tools', 'aot-run.ts'))) return candidate

  // 编译产物：模块目录在只读虚拟盘上，上述判据不成立 ⇒ 用启动 cwd。
  return process.cwd()
}

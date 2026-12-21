/**
 * aot-default.ts — 「tools/ 脚本默认 AOT」的重入执行体（Bun 1.5 `bun compile`）。
 *
 * 由 `bunfig.toml` 的顶层 `preload = ["./tools/lib/aot-preload.ts"]` 驱动（AGENTS §5：
 * TS 脚本一律在仓库根目录执行，preload 只认 cwd 的 bunfig，所以这是唯一入口）。
 * preload 负责判断「argv[1] 是不是 tools/ 下的 .ts、有没有 --serve、是不是 aot-run 本身」，
 * 本模块只负责把命中的入口经 `tools/aot-run.ts` 编译执行并透传退出码。
 *
 * 语义与终止条件：
 * - 独立可执行里 `Bun.isStandaloneExecutable === true` ⇒ no-op（编译产物不会再起一层）；
 * - 逃逸口 `NO_AOT=1`；已在 AOT 运行链里（`BUN_AOT_RUN_ACTIVE=1`）也不再叠一层；
 * - 缓存键覆盖 src/tools 指纹（改码即重编）；编译失败按 aot-run 的 exit 2 退出。
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 从任意深度上溯找仓库根（判据：存在 tools/aot-run.ts），避免各处硬编码层级。 */
export function findRepoRoot(fromDir: string): string {
  let dir = fromDir
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'tools', 'aot-run.ts'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`[aot-default] 在 ${fromDir} 的上级链中找不到 tools/aot-run.ts`)
}

/** 把给定入口以 AOT 方式重入执行；调用方需已确认目标该走 AOT。 */
export function aotByDefault(opts: { dir: string; file: string }): void {
  if (Bun.isStandaloneExecutable) return
  if (process.env.NO_AOT === '1') return
  if (process.env.BUN_AOT_RUN_ACTIVE === '1') return

  const root = findRepoRoot(opts.dir)
  const child = Bun.spawnSync({
    cmd: [process.execPath, join(root, 'tools', 'aot-run.ts'), opts.file, ...process.argv.slice(2)],
    cwd: root,
    // stdin 必须继承：`--serve` 长驻池靠 stdin 逐行读协议；默认的 pipe 会立即 EOF
    // 让服务进程退出（实测 serve-any stdout 关闭）。
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
    windowsHide: true,
  })
  process.exit(child.exitCode ?? 1)
}

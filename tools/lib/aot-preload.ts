/**
 * aot-preload.ts — bunfig 顶层 `preload`：让 tools/ 下 TS 脚本默认 AOT（Bun 1.5）。
 *
 * 为什么用 preload：Bun 没有全局「默认 AOT」开关（bunfig 无对应键，`bun run --aot` 只作用于
 * 单次调用且实测更慢），而顶层 preload 会在**加载入口模块之前**执行——命中规则就用
 * `tools/aot-run.ts` 编译后的二进制替换掉当前进程。项目有 60+ 个入口，一处配置即可全覆盖，
 * 新增脚本自动继承，对 `tools/` 之外（tests / dashboard / sampler / src）零影响。
 *
 * 作用域（保守）：仅当直接执行的 `.ts/.tsx` 位于 `<repo>/tools/`；排除
 * `tools/githook/`（提交钩子里的轻量脚本，编译开销大于收益）与 `tools/lib/`（helper 自身）。
 * `bun test` / `bun run <script>` / 包管理子命令的 `argv[1]` 不是 `.ts` 路径，天然不触发。
 *
 * `--serve` 长驻池/服务模式**同样走 AOT**（它才是本项目最重的负载）：这些入口靠 stdin 逐行
 * 读协议，所以 `aot-default` 的 spawnSync 必须 `stdin: 'inherit'`——否则子进程拿到空 pipe、
 * 立刻 EOF 退出（实测 serve-any stdout 关闭 / 6 个 serve 用例变红）。
 *
 * 前提：TS 脚本一律在仓库根目录执行（AGENTS §5）——Bun 只在 cwd 读 bunfig.toml，子目录运行
 * 不会加载本 preload。
 *
 * 注意：preload 以 CommonJS 语义加载，**不能用顶层 `return`**（会被判成 CJS 而拒绝 import），
 * 所以逻辑收在一个函数里。
 */
import { dirname, resolve } from 'node:path'
import { aotByDefault, findRepoRoot } from './aot-default'

// 供 AOT 独立可执行内部再拉子 AOT 入口时使用：直接 spawn 缓存产物前必须过
// `aotBinaryFresh`，否则改了 src/tools 后仍会跑旧二进制（rule-pool-debug 事故）。
export { aotBinaryFresh, fingerprint, walkAotSources } from './aot-default'

/**
 * AOT 已知不稳定入口（本机 Windows 实测，诊断前从默认 AOT 排除）：
 * `export-option-low-rollout.ts` 的编译产物在首个 forward 之前**间歇性静默 exit 5**
 * （无 stdout/stderr；同参数 JIT 8/8 稳定；关掉原生内核 `NN_NATIVE=0` 后 8/8 稳定）——
 * 指向 bun:ffi/dlopen 原生内核在 AOT 下的启动不稳定。恢复方式：删掉本行并复测。
 */
const AOT_DENYLIST = new Set(['export-option-low-rollout.ts'])

function maybeReexec(): void {
  const target = process.argv[1]
  if (!target) return
  if (!target.endsWith('.ts') && !target.endsWith('.tsx')) return

  const abs = resolve(target)
  const segments = abs.split(/[\\/]/)
  const base = segments[segments.length - 1]!
  if (base === 'aot-run.ts') return
  if (AOT_DENYLIST.has(base)) return

  const root = findRepoRoot(dirname(abs))
  const rel = abs
    .slice(root.length + 1)
    .split(/[\\/]/)
    .join('/')
  if (!rel.startsWith('tools/')) return
  if (rel.startsWith('tools/githook/') || rel.startsWith('tools/lib/')) return

  aotByDefault({ dir: dirname(abs), file: abs })
}

try {
  maybeReexec()
} catch {
  // preload 永不影响宿主进程（如不在本仓库内运行、找不到根等）
}

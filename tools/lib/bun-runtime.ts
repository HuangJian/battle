/**
 * bun-runtime.ts — 「真正的 bun 解释器」在**源码运行**与 **AOT 独立可执行**下都正确的求法。
 *
 * 独立可执行里 `process.execPath` 是编译出的 `.exe`：它不支持 `-e`，也不会把
 * `.ts` 路径当脚本跑（会忽略参数去执行自己的 main）。任何要在运行时**再拉子进程**
 * 的地方（serve worker 池、探针、`bun build`）都必须改用本函数。
 *
 * 解析顺序：非 standalone ⇒ `process.execPath`；否则 `BUN_EXEC_PATH`（由
 * `tools/aot-run.ts` 注入，最明确）；再否则 PATH 上的 `bun`。
 */
export function bunInterpreter(): string {
  if (!Bun.isStandaloneExecutable) return process.execPath
  const behind = process.env.BUN_EXEC_PATH
  if (behind && behind.trim()) return behind
  return 'bun'
}

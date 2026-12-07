/**
 * 端口绑定重试（W4 收尾）。原住入口，搬出仅为让 bootstrap 只读：
 *
 * restart 后新实例会撞 EADDRINUSE，两种来源：
 *   ① 旧实例尚在退出（spawn 先于 exit，窗口 = delayMs）；
 *   ② 旧实例退出后监听 socket 处于 TIME_WAIT（最长 ~60s，20s 保活连接的半开
 *      状态所致——此时 lsof 看不到任何进程，2026-08-30 远程实测）。
 * 处置：Linux 开 reusePort（SO_REUSEPORT，重启链两端都设置后可即时重绑）+
 * 重试预算 120s（覆盖整个 TIME_WAIT 窗口）+ 错误匹配兜底（Bun 抛出的
 * SystemError 的 .code 在某些版本可能缺失，回退匹配 message 文本）。
 */
export function serveWithRetry(
  port: number,
  fetchFn: (req: Request) => Promise<Response>,
): ReturnType<typeof Bun.serve> {
  const opts = {
    port,
    idleTimeout: 255,
    fetch: fetchFn,
    ...(process.platform === 'linux' ? { reusePort: true } : {}),
  } as Parameters<typeof Bun.serve>[0]
  const isAddrInUse = (e: unknown): boolean => {
    const code = (e as { code?: string })?.code ?? ''
    if (code.includes('EADDRINUSE')) return true
    return /EADDRINUSE|address in use/i.test(e instanceof Error ? e.message : String(e))
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return Bun.serve(opts)
    } catch (e) {
      if (!isAddrInUse(e) || attempt >= 240) throw e
      Bun.sleepSync(500) // 旧实例退出 / TIME_WAIT 消散
    }
  }
}

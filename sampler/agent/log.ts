/**
 * agent 日志（W3-6）：`log/logErr` 统一带本地 `[HH:MM:SS]` 前缀。
 *
 * 不再替换全局 `console`：测试与诊断工具 import 本模块时，stdout/stderr 仍是调用方的；
 * bootstrap 只把 logger 传给需要的模块（ticker / 权重回查 / HTTP）。行文案本身不变——
 * 云机 `rollout_node.py` 与 dashboard 仍按原字符串 grep。
 */

export interface Logger {
  log: (...a: unknown[]) => void
  err: (...a: unknown[]) => void
}

export interface LoggerOptions {
  /** 墙钟注入（单测固定时间）。 */
  now?: () => Date
  /** 真实输出端；缺省 console。 */
  sink?: Pick<Console, 'log' | 'error'>
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const sink = opts.sink ?? console
  const now = opts.now ?? (() => new Date())
  const stamp = (): string => now().toLocaleTimeString('sv-SE')
  return {
    log: (...a) => sink.log(`[${stamp()}]`, ...a),
    err: (...a) => sink.error(`[${stamp()}]`, ...a),
  }
}

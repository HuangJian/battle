/**
 * activeCode generation（训练侧 dev 快照 / `POST /v1/code` 的节点侧状态）。
 *
 * 一个节点同一时刻只有**一份**训练代码；`generation` 是它的单调版本号。池 worker 记住
 * 自己 spawn 时的 generation，切代码时只回收旧 generation 的 worker（空闲立即杀、在飞
 * 跑完这一局再杀），新任务只发给新 generation —— 旧 worker 不会把旧代码的结果混进新批次。
 *
 * 纯内存状态，不读盘；`activate` 的 root 由调用方保证已经落盘并校验过。
 */
export interface ActiveCode {
  /** 单调递增；0 = 启动时的仓库代码。 */
  generation: number
  /** 代码根（bundle 解包目录或 REPO_ROOT）。 */
  root: string
  /** 代码身份（bundle digest / codeHash），进 `/v1/status` 与日志。 */
  codeHash: string
  /** 代码来源：启动仓库 or `/v1/code` 切换的 dev 快照。 */
  source: 'repo' | 'dev'
}

export type ActiveCodeListener = (code: ActiveCode) => void

export interface ActiveCodeStore {
  current(): ActiveCode
  /**
   * 切到新代码。同 root+codeHash 是幂等空操作（不递增 generation，不触发池回收）；
   * 否则 generation + 1 并同步通知订阅者。
   */
  activate(input: { root: string; codeHash: string; source?: 'repo' | 'dev' }): ActiveCode
  subscribe(listener: ActiveCodeListener): () => void
}

export function createActiveCodeStore(initial: ActiveCode): ActiveCodeStore {
  let code: ActiveCode = { ...initial, source: initial.source ?? 'repo' }
  const listeners = new Set<ActiveCodeListener>()

  return {
    current: () => code,

    activate(input) {
      if (input.root === code.root && input.codeHash === code.codeHash) return code
      code = {
        generation: code.generation + 1,
        root: input.root,
        codeHash: input.codeHash,
        source: input.source ?? 'dev',
      }
      for (const listener of Array.from(listeners)) {
        try {
          listener(code)
        } catch {
          /* 单个订阅者失败不影响切换本身 */
        }
      }
      return code
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

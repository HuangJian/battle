import { createRuntime } from '../../runtime'
import { loadConfig } from '../config'
import { detectRole, type Role } from '../selectors'
import { startFrame } from './roles/frame'
import { startHost } from './roles/host'
import { startSingle } from './roles/single'

export interface BootEnv {
  doc?: Document
  referrer?: string
}

export interface BootResult {
  role: Role
  hasRuntime: boolean
  dispose?: () => void
}

function makeLog(scope: Record<string, unknown>): (msg: string) => void {
  const info = (scope.console as { info?: (msg: string) => void } | undefined)?.info
  return (msg) => info?.(`[bnc] ${msg}`)
}

/**
 * 唯一入口（index.user.ts 调）：组合根。只做 `detectRole` → 建 runtime → 等 body →
 * 调对应角色（`roles/*`）→ 返回 dispose。角色差异全部在角色模块/端口里，这里不带业务分支。
 */
export function boot(
  scope: Record<string, unknown>,
  href: string,
  env: BootEnv = {},
): BootResult | null {
  const role = detectRole(href)
  if (role === null) return null
  const runtime = createRuntime(scope)
  const doc = env.doc ?? (scope.document as Document | undefined)
  if (!runtime || !doc) return { role, hasRuntime: runtime !== null }
  const config = loadConfig(runtime)
  const log = makeLog(scope)
  const win = (scope.window ?? (doc.defaultView as Window | null)) as Window | null
  if (!win) return { role, hasRuntime: true }

  const start = (): (() => void) => {
    if (role === 'frame') return startFrame(doc, win, href, config, runtime, log)
    if (role === 'single') return startSingle(doc, win, href, config, runtime, log)
    return startHost(doc, win, href, config, runtime, log)
  }

  if (doc.body === null) {
    doc.addEventListener('DOMContentLoaded', () => start(), { once: true })
    return { role, hasRuntime: true }
  }
  return { role, hasRuntime: true, dispose: start() }
}

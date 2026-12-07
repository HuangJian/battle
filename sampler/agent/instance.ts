/**
 * 单实例互斥的 **IO 侧**（W3-7）：锁文件读写 + 本机探活 + 起听前判定接线。
 *
 * 判定表仍住 `single-instance.ts`（纯函数，无 fs/网络）；本模块只做 IO，并把
 * port / authKey / bootId / startedAt / codeHash 注入进来——这样临时目录里的锁
 * 读写可以在单测里直接驱动，不用起服务。
 *
 * 事故背景（plan/sampler-single-instance.plan.md）：Linux 上 `reusePort` 让第二个
 * 实例绑同一端口静默成功 ⇒ 必须在 bind 之前用「HTTP 探活优先 + pid 锁兜底」拒起。
 */
import fs from 'node:fs'
import {
  HANDOFF_BOOTID_ENV,
  HANDOFF_ENV,
  PROBE_PATH,
  PROBE_TIMEOUT_MS,
  REFUSE_EXIT_CODE,
  decideSingleInstance,
  emptyProbe,
  instanceGuardOf,
  probeFromStatusJson,
  type InstanceGuard,
  type LockInfo,
  type ProbeInfo,
} from '../single-instance'
import { LOCK_PATH } from './paths'

/** 锁内容与探活请求需要的进程事实（由 bootstrap 注入，模块内不读全局单例）。 */
export interface InstanceIdentity {
  port: number
  bootId: string
  startedAt: number
  /** 惰性 authKey：探活要带 Bearer，但 import 时不能生成/写秘密文件。 */
  authKey: () => string
  /** 运行中代码的 hash（锁里只落前 8 位）。 */
  codeHash: () => string
}

export interface InstanceIoOptions extends InstanceIdentity {
  /** 测试注入临时目录；生产缺省 `LOCK_PATH`。 */
  lockPath?: string
  log?: (line: string) => void
  logErr?: (line: string) => void
}

export interface InstanceGuardOptions extends InstanceIoOptions {
  takeover: boolean
  /** 注入进程环境/父 pid/自身 pid/退出（单测用）。 */
  env?: Record<string, string | undefined>
  ppid?: number
  selfPid?: number
  exit?: (code: number) => void
  probeTimeoutMs?: number
  /** 探活 fetch 注入（单测不碰网络）。 */
  fetchFn?: typeof fetch
}

/** `process.kill(pid, 0)`：ESRCH = 已死；EPERM = 活着但不属于本进程（也算活着）。 */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM'
  }
}

/** 读锁（坏 JSON / 缺 pid 一律 null ⇒ 退回探活判据）；pidAlive/isSelf 在此就地推出。 */
export function readInstanceLock(lockPath: string = LOCK_PATH): LockInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
      pid?: unknown
      bootId?: unknown
    }
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null
    return {
      pid: raw.pid,
      pidAlive: pidAlive(raw.pid),
      isSelf: raw.pid === process.pid,
      ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
    }
  } catch {
    return null
  }
}

/** 锁内容（§3.3）：pid + bootId + startedAt + codeHash8——「谁在服务」的最小事实集。 */
function instanceLockBody(identity: InstanceIdentity): Record<string, unknown> {
  return {
    pid: process.pid,
    bootId: identity.bootId,
    startedAt: identity.startedAt,
    codeHash8: identity.codeHash().slice(0, 8),
  }
}

/** 原子抢占（'wx' 独占创建）。false = 已有锁（另一个实例先到）= 冷启动竞态的输家判决。 */
export function acquireInstanceLock(
  identity: InstanceIdentity,
  lockPath: string = LOCK_PATH,
): boolean {
  try {
    fs.writeFileSync(lockPath, JSON.stringify(instanceLockBody(identity)), { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

/** 覆盖写（自己拥有时刷新；交接 child 接管后落自己的事实）。 */
export function writeInstanceLock(identity: InstanceIdentity, lockPath: string = LOCK_PATH): void {
  try {
    fs.writeFileSync(lockPath, JSON.stringify(instanceLockBody(identity)))
  } catch {
    /* best effort */
  }
}

/** 尽力删锁（退出 / 交接路径；失败无害——陈旧判定会兜）。 */
export function removeInstanceLock(lockPath: string = LOCK_PATH): void {
  try {
    fs.rmSync(lockPath, { force: true })
  } catch {
    /* best effort */
  }
}

/** 本机探活：`127.0.0.1:<port>/v1/status`（带 authKey）。任何失败 = 探不到。 */
export async function probeLocalInstance(
  opts: Pick<InstanceIoOptions, 'port' | 'authKey'> & {
    timeoutMs?: number
    fetchFn?: typeof fetch
  },
): Promise<ProbeInfo> {
  const fetchFn = opts.fetchFn ?? fetch
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? PROBE_TIMEOUT_MS)
  try {
    const res = await fetchFn(`http://127.0.0.1:${opts.port}${PROBE_PATH}`, {
      headers: { authorization: `Bearer ${opts.authKey()}` },
      signal: ac.signal,
    })
    if (!res.ok) return emptyProbe()
    return probeFromStatusJson(await res.json())
  } catch {
    return emptyProbe()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 起听前的互斥判定（§3.1）：refuse ⇒ 响亮拒起（exit 非 0 + 指路）；否则抢到锁才继续。
 * 判定与抢锁之间仍有窄窗口（另一个实例同时冷启动）⇒ 'wx' 失败者同样拒起。
 *
 * 返回观测值（`/v1/status.instanceGuard`）；拒起路径不返回。
 */
export async function runInstanceGuard(opts: InstanceGuardOptions): Promise<InstanceGuard> {
  const selfPid = opts.selfPid ?? process.pid
  const env = opts.env ?? process.env
  const exit = opts.exit ?? ((code: number) => process.exit(code))
  const log = opts.log ?? (() => {})
  const logErr = opts.logErr ?? (() => {})
  const lockPath = opts.lockPath ?? LOCK_PATH

  const verdict = decideSingleInstance({
    selfPid,
    lock: readInstanceLock(lockPath),
    probe: await probeLocalInstance({
      port: opts.port,
      authKey: opts.authKey,
      timeoutMs: opts.probeTimeoutMs,
      fetchFn: opts.fetchFn,
    }),
    handoff: env[HANDOFF_ENV] === '1',
    takeover: opts.takeover,
    handoffParentPid: opts.ppid ?? process.ppid,
    handoffBootId: env[HANDOFF_BOOTID_ENV] ?? null,
  })
  if (verdict.action === 'refuse') {
    logErr(`[sampler-agent] refusing to start: ${verdict.reason}`)
    exit(REFUSE_EXIT_CODE)
    return 'fresh' // 注入的 exit 可能不抛（测试）；生产 process.exit 不会走到这里。
  }
  // 接管既有事实（交接 child / 陈旧残留 / 显式 --takeover）：先清旧锁再原子抢占。
  if (opts.takeover || verdict.action !== 'serve') removeInstanceLock(lockPath)
  if (!acquireInstanceLock(opts, lockPath)) {
    logErr(
      `[sampler-agent] refusing to start: another instance won the lock race (${lockPath})` +
        ` — 停掉既有实例后重启本进程；确认强接管请用 --takeover`,
    )
    exit(REFUSE_EXIT_CODE)
    return 'fresh'
  }
  log(`[sampler-agent] instance guard: ${verdict.action} (${verdict.reason})`)
  return instanceGuardOf(verdict.action)
}

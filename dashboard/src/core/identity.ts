/** identity.ts — **组件自证身份**与接管判据（plan/dashboard-orphan-adoption §4/§5）。
 *
 *  事故形状（2026-11-28）：旧 dashboard 留下的 self-node / hub-server 还活着，新 dashboard 的
 *  账本里没有它们 ⇒ 卡片「未启动」，点「启动」却提示「已在运行」——用户被迫去命令行杀进程。
 *  根因是**只有一份判据（账本）**：账本没写过的活实例在系统里不存在任何表达。
 *
 *  本模块提供**第二份判据**：让组件自己说「我是谁（pid / 启动时刻 / 角色）」。它只回答证据，
 *  不做动作（写账本在 `stack/hub.ts::adopt*`，杀进程在 `actions/restart.ts`）——
 *  证据与副作用分开，才能让「不确认身份就不杀」成为一条可测的线。
 *
 *  ## 三条来源（按可信度，判据在 `probeTrainerIdentity`）
 *
 *  · `self-report`：selfNode `/v1/ping` 与 hub `/admin/identity` 自报 `pid`/`startedAt`；
 *  · `heartbeat`：共享 trainer 每 5s 写的 `tmp/trainer-heartbeat.json`（pid + 新鲜度）；
 *  · `lock`：`nn-training/.run_cluster.lock`（`pid|exe|ts`）——它是 trainer 抢到的**单实例锁**，
 *    锁被活进程持有时 pid 就属于那个进程（python 侧写锁时 pid 是自身）。
 *
 *  ## 一条纪律：`reason !== null` ⇒ 不可接管
 *
 *  `pid` 与 `reason` 是**并存**的：我们有证据「端口上有个进程（PID x）」，但证据不足以证明
 *  「它就是我们的组件」时，pid 仍然返回（给 UI 展示、给重启确认框），而 `reason` 说明为什么
 *  不能自动接管。`adoptable` 由调用方按 `pid !== null && reason === null` 推出。
 */

import { readFileSync } from 'fs'
import { CONFIG_PATH, trainerHeartbeatPath } from './paths'
import { pidAlive, sha256Hex } from './net'
import { lockPathFor, sharedHubUrl } from './slots'
import { HEARTBEAT_STALE_SEC, heartbeatVerdict, readHeartbeat } from './trainer-heartbeat'
import type { Component, RlConfig } from './types'

/** 身份探测预算（回环、毫秒级应答；超时 = 不可知 ≠ 有病）。 */
export const IDENTITY_TIMEOUT_MS = 1200
/** token 指纹长度（hex 字符数）。两侧**同一常量**：hub 侧见 `hub/boot.py::token_fingerprint`。 */
export const TOKEN_FINGERPRINT_LEN = 16
/** 共享 trainer 的入口（自报/日志里用它作为 `entry`）。 */
export const TRAINER_ENTRY = 'trainer/run_rl_cluster.py'

/** 身份证据的来源。`null` = 没拿到任何可用证据。 */
export type IdentitySource = 'self-report' | 'heartbeat' | 'lock'

/** 一个组件的身份证据（`plan` §4 的 `pidSource` / `startedAt` 就从这里来）。 */
export interface ComponentIdentity {
  key: Component
  /** 自证/锁/心跳给出的 pid；null = 没有任何可信来源。 */
  pid: number | null
  /** 启动时刻（epoch ms）；null = 来源没给。 */
  startedAt: number | null
  source: IdentitySource | null
  /** 入口（人话展示用；`null` = 来源没给）。 */
  entry: string | null
  /** hub 自报的 token 指纹（仅 hub；其余 null）。 */
  tokenFingerprint: string | null
  /** 需要人知道但**不阻止**接管的事实（如配置在启动后变过）。 */
  note: string | null
  /** 身份**不可用**的原因（人话）。null = 可以接管。 */
  reason: string | null
}

/** 身份探测的注入面（单测用；默认真实 HTTP / 真实文件 / 真实进程表）。 */
export interface IdentityIO {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  now?: () => number
  heartbeatPath?: string
  lockPath?: string
  /** 读 rl-config 原始字节（算 configHash）；返回 null = 不读（跳过比对）。 */
  readConfig?: () => Uint8Array | null
  alive?: (pid: number | undefined | null) => boolean
  /** **同步取证**（生产路径）：机群级 SWR 缓存里上一拍的证据，`null` = 还没探过。
   *
   *  为什么要有它：`/api/state` 的请求路径上**一次网络探测都不许 await**（否则孤儿实例的
   *  1.2s 超时会把整帧压住——`tests/server-api-course-switch.test.ts` 就是这条纪律的闸）。
   *  缺席（单测/直连调用方）⇒ 现场探一次，口径与真实路径同源（`probeComponentIdentity`）。 */
  lookup?: (key: Component) => ComponentIdentity | null
}

function emptyIdentity(key: Component, reason: string | null): ComponentIdentity {
  return {
    key,
    pid: null,
    startedAt: null,
    source: null,
    entry: null,
    tokenFingerprint: null,
    note: null,
    reason,
  }
}

/** 正整数（pid）或 null——JSON 里的数字不可信，不 parseInt 字符串。 */
function intField(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** token 指纹（与 `hub/boot.py::token_fingerprint` 同算法：sha256(utf-8) 的 hex 前 16 位）。 */
export async function tokenFingerprint(token: string): Promise<string> {
  const digest = await sha256Hex(new TextEncoder().encode(token))
  return digest.slice(0, TOKEN_FINGERPRINT_LEN)
}

/** 本机 rl-config 的 sha256（hex）；读不到 → null（不比对，不判死）。 */
export async function localConfigHash(io: IdentityIO = {}): Promise<string | null> {
  try {
    const bytes = (io.readConfig ?? (() => readFileSync(CONFIG_PATH)))()
    return bytes ? await sha256Hex(bytes) : null
  } catch {
    return null
  }
}

/** selfNode（sampler-agent）身份：`/v1/ping` 自报 `pid` / `startedAt`。
 *
 *  `startedAt` 是 2026-11-29 才加进 ping 的加法字段（旧 agent 没有 ⇒ null，仍可只看 pid 接管）。
 */
export async function probeSelfNodeIdentity(
  cfg: RlConfig,
  io: IdentityIO = {},
): Promise<ComponentIdentity> {
  const selfKey = cfg.nodes.find((n) => n.id === 'self')?.authKey ?? ''
  const url = `http://127.0.0.1:${cfg.rl.agent_port}/v1/ping`
  try {
    const resp = await (io.fetch ?? fetch)(url, {
      headers: selfKey ? { Authorization: `Bearer ${selfKey}` } : {},
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    })
    if (!resp.ok) return emptyIdentity('selfNode', `/v1/ping 返回 HTTP ${resp.status}`)
    const body = (await resp.json()) as Record<string, unknown>
    const pid = intField(body.pid)
    if (pid === null)
      return emptyIdentity('selfNode', '/v1/ping 没有自报 pid（旧版本 agent）——身份不可证')
    return {
      key: 'selfNode',
      pid,
      startedAt: intField(body.startedAt),
      source: 'self-report',
      entry: typeof body.entry === 'string' && body.entry ? body.entry : 'sampler-agent',
      tokenFingerprint: null,
      note: null,
      reason: null,
    }
  } catch (e) {
    return emptyIdentity('selfNode', `/v1/ping 不可达（${errText(e)}）`)
  }
}

/** hubServer 身份：`/admin/identity`（token 鉴权；旧 hub 没有这个端点 ⇒ 404）。
 *
 *  鉴权本身就是一次身份校验：能拿 200 说明**我们手里的 token 就是它在用的 token**
 *  （「另一个工作区 / 旧 token」那一类在 401 就分开了）。`tokenFingerprint` 是第二道确认：
 *  它让「同一台机器上两个 dashboard 用不同 token」这类情况在返回值里可读，而不是只能靠猜。
 *
 *  `configHash` **不拦接管**：rl-config 是控制台频繁写的活文件（节点登记、开关），hub 启动后
 *  它必然可能变。变了只说明「重启才吃新配置」，而接管的目标恰恰是**不重启**——把它当冲突
 *  会把最常见的现场（配置改过一次）逼成重启。
 */
export async function probeHubIdentity(
  cfg: RlConfig,
  io: IdentityIO = {},
): Promise<ComponentIdentity> {
  const token = cfg.rl.remote_token ?? ''
  const url = `${sharedHubUrl(cfg)}/admin/identity`
  let resp: Response
  try {
    resp = await (io.fetch ?? fetch)(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    })
  } catch (e) {
    return emptyIdentity('hubServer', `/admin/identity 不可达（${errText(e)}）`)
  }
  if (resp.status === 404)
    return emptyIdentity(
      'hubServer',
      '旧版本 hub 没有身份端点（/admin/identity 404）——无法自证身份',
    )
  if (resp.status === 401 || resp.status === 403)
    return emptyIdentity('hubServer', `身份端点鉴权失败（HTTP ${resp.status}）——token 不一致`)
  if (!resp.ok) return emptyIdentity('hubServer', `/admin/identity 返回 HTTP ${resp.status}`)
  let body: Record<string, unknown>
  try {
    body = (await resp.json()) as Record<string, unknown>
  } catch {
    return emptyIdentity('hubServer', '/admin/identity 响应不是 JSON')
  }
  const pid = intField(body.pid)
  const startedAt = intField(body.startedAt)
  const role = typeof body.role === 'string' ? body.role : ''
  const fp = typeof body.tokenFingerprint === 'string' ? body.tokenFingerprint : ''
  const cfgHash = typeof body.configHash === 'string' ? body.configHash : ''

  const out = emptyIdentity('hubServer', null)
  out.pid = pid
  out.startedAt = startedAt
  out.tokenFingerprint = fp || null
  out.source = pid === null ? null : 'self-report'
  out.entry = role || null

  if (role !== 'hub') {
    out.reason = `端口上的服务不是 hub（自报 role=${role || '(空)'}）`
  } else if (pid === null) {
    out.reason = '/admin/identity 没有自报 pid'
  } else if (!fp) {
    out.reason = 'hub 未自报 token 指纹——无法确认它属于本工作区'
  } else if (fp !== (await tokenFingerprint(token))) {
    out.reason = `token 指纹不一致（hub ${fp.slice(0, 8)}… / 本机 ${(await tokenFingerprint(token)).slice(0, 8)}…）——旧 token 或另一个工作区`
  }

  const localHash = await localConfigHash(io)
  if (out.reason === null && cfgHash && localHash && cfgHash !== localHash) {
    out.note = '配置在本 hub 启动后变过：接管不停机，新配置要等下次重启才生效'
  }
  return out
}

/** 锁文件 → `{ pid, startedAt }`（`pid|exe|ts`；持有者必须活着）。 */
export function readLockIdentity(
  io: IdentityIO = {},
): { pid: number; startedAt: number | null } | null {
  const alive = io.alive ?? pidAlive
  let raw = ''
  try {
    raw = readFileSync(io.lockPath ?? lockPathFor('', 'run_cluster'), 'utf-8').trim()
  } catch {
    return null
  }
  const parts = raw.split('|')
  const pid = Number.parseInt(parts[0] ?? '', 10)
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return null
  const ts = Number.parseInt(parts[2] ?? '', 10)
  return { pid, startedAt: Number.isInteger(ts) && ts > 0 ? ts * 1000 : null }
}

/** 共享 trainer 身份：锁 + 心跳**两把证据都要对上**。
 *
 *  为什么两把都要：单看锁 = 「有进程拿着锁」（崩溃残留的 pid 可能已被复用给别的程序）；
 *  单看心跳 = 「有个进程在写这个文件」（旧版本进程、冒烟预演都可能写）。交集才是
 *  「锁持有者就是那个每 5s 还在写心跳的共享 trainer」。
 *
 *  心跳缺失/过期 ⇒ conflict（不是「不存在」）：锁被活进程持有时，起第二个 trainer 就是
 *  两套调度器抢同一批 traj（单实例锁防的正事），所以这里必须给出「重启」而不是沉默。
 */
export function probeTrainerIdentity(io: IdentityIO = {}): ComponentIdentity {
  const alive = io.alive ?? pidAlive
  const now = io.now ?? ((): number => Date.now())
  const hb = (() => {
    try {
      return readHeartbeat(io.heartbeatPath ?? trainerHeartbeatPath())
    } catch {
      return null
    }
  })()
  const lock = readLockIdentity(io)

  if (lock && hb) {
    if (hb.pid !== lock.pid)
      return {
        ...emptyIdentity(
          'trainingLoop',
          `锁持有者与心跳不同源（锁 PID ${lock.pid} / 心跳 PID ${hb.pid}）`,
        ),
        pid: lock.pid,
        startedAt: lock.startedAt,
      }
    const verdict = heartbeatVerdict({ pid: lock.pid }, hb, now())
    if (verdict === 'fresh')
      return {
        key: 'trainingLoop',
        pid: lock.pid,
        startedAt: lock.startedAt,
        source: 'heartbeat',
        entry: TRAINER_ENTRY,
        tokenFingerprint: null,
        note: null,
        reason: null,
      }
    if (verdict === 'stale')
      return {
        ...emptyIdentity(
          'trainingLoop',
          `心跳已过期（超过 ${HEARTBEAT_STALE_SEC}s 未更新）——疑似卡死`,
        ),
        pid: lock.pid,
        startedAt: lock.startedAt,
      }
  }

  if (lock && !hb)
    return {
      ...emptyIdentity('trainingLoop', '锁持有者没有心跳文件——无法确认它是不是共享 trainer'),
      pid: lock.pid,
      startedAt: lock.startedAt,
    }

  if (!lock && hb) {
    // 没锁但有活的心跳：心跳是 5s 周期写的，`ts` 新鲜 + pid 活着 ⇒ 证据成立
    // （pid 复用解释不了「300s 内写过这个文件」）。`startedAt` 未知（心跳不带它）。
    const verdict = heartbeatVerdict({ pid: hb.pid }, hb, now())
    if (verdict === 'fresh' && alive(hb.pid))
      return {
        key: 'trainingLoop',
        pid: hb.pid,
        startedAt: null,
        source: 'heartbeat',
        entry: TRAINER_ENTRY,
        tokenFingerprint: null,
        note: '锁文件不在（可能是被手工删除）——身份来自心跳',
        reason: null,
      }
    // 过期也把 pid 交出去：那是**可疑**（可能是卡死），但它能让启动侧拒起第二个实例，
    // 而不是靠“没证据就当作没人跑”把两套调度器放到同一批 traj 上。
    return {
      ...emptyIdentity('trainingLoop', '心跳过期且没有锁——无法确认它还是共享 trainer'),
      pid: alive(hb.pid) ? hb.pid : null,
    }
  }

  return emptyIdentity('trainingLoop', '既没有锁文件也没有心跳——trainer 未在运行')
}

/** 任意组件的身份证据（`localWorker` / `cloudflared` 没有身份端点 ⇒ 恒 reason）。
 *
 *  这两个组件**刻意**不做自动接管（plan §5.4/§5.5 Phase D 缩减）：cloudflared 是第三方二进制
 *  （没有自报面），localWorker 是出站轮询者（没有 HTTP 端点）。它们的卡片只显示「未接管」+
 *  「重启」，不猜 pid —— 猜错就会去杀别人的进程。 */
export function probeComponentIdentity(
  key: Component,
  cfg: RlConfig,
  io: IdentityIO = {},
): Promise<ComponentIdentity> | ComponentIdentity {
  switch (key) {
    case 'selfNode':
      return probeSelfNodeIdentity(cfg, io)
    case 'hubServer':
      return probeHubIdentity(cfg, io)
    case 'trainingLoop':
      return probeTrainerIdentity(io)
    default:
      return emptyIdentity(key, `${key} 没有身份端点（只能按账本/端口判定）`)
  }
}

/** 身份的展示行（卡片 detail / 确认框共用一份措辞）。
 *
 *  两种句型，因为它们是两个不同的问题：
 *   · 可接管 ⇒ 「外部实例：<entry>，2026-11-27 22:02 启动」——告诉人**这是谁**；
 *   · 不可接管 ⇒ 「身份未通过：<reason>」——告诉人**为什么不能一键接管**。
 */
export function identityDetail(identity: ComponentIdentity): string {
  const who = identity.entry ?? '未登记实例'
  const when = identity.startedAt ? formatStamp(identity.startedAt) : '启动时刻未知'
  const base =
    identity.reason !== null
      ? `身份未通过：${identity.reason}`
      : `外部实例：${who}${identity.pid ? `（PID ${identity.pid}）` : ''}，${when} 启动`
  return identity.note ? `${base}；${identity.note}` : base
}

/** `YYYY-MM-DD HH:mm` 本地时刻（与 `fmtTs` 同口径；只在服务端 detail 里用）。 */
export function formatStamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

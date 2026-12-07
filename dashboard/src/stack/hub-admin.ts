/** hub-admin.ts — hub-server 的 /admin/* 观测面客户端（控制台多课程总览 + worker 登记）。
 *
 *  为什么需要这一层：hub 是**独立 python 进程**，多课程后一个进程同时服务 N 门课
 *  （`/admin/queue` 的 courses 块覆盖全部课程表）。控制台要回答「哪门课在饿着 / 谁是
 *  在飞持有人 / push 派发器登记了哪几台」，只能问它；而进程内既没有这些状态，也不该有
 *  （调度状态归 hub，控制台只读）。
 *
 *  基址解析（`liveHub`）：多课程下「哪台 hub」不再唯一由查看课程决定——课程表是 hub
 *  启动参数给的，控制台按**账本里活着的 hub 条目**逐个试，第一个应答的就用它。这样
 *  单 hub 服务多课（新形状）与每课一 hub（旧形状）都能读对，且不引入新的配置键。
 *  都没有 → null（面板显示「无 hub 应答」，而不是编一个 URL）。
 *
 *  鉴权：与 hub 其余端点同源（`Authorization: Bearer <rl.remote_token>`）。失败一律
 *  返回 null（缺字段/401/超时同一处理）——观测面坏了不该把整页 /api/state 带崩。
 */

import { pidAlive } from '../core/net'
import { loadRegistry } from '../core/registry'
import { sharedHubUrl } from '../core/slots'
import type { RlConfig } from '../core/types'
import {
  type HubQueueView,
  type OfflineAdminView,
  type OfflinePushStateView,
  type PushWorkerView,
  type OfflineRunView,
  type WorkerErrorReport,
  parseHubQueue,
  parseOfflineAdmin,
  parseOfflinePushState,
} from '../web/view'

/** GET 一个 hub 管理端点 → 解析后的 JSON；网络失败/非 2xx/坏 JSON → null。 */
async function hubGet(url: string, token: string, timeoutMs: number): Promise<unknown | null> {
  try {
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (resp.status !== 200) return null
    return (await resp.json()) as unknown
  } catch {
    return null
  }
}

/** hub 候选基址（按可信度排序）：账本里**活着**的 hub 条目 → 查看课程的槽位端口。
 *  账本条目带 url（登记时写入），故不必重算端口；末位兜底用槽位算术。 */
export function hubCandidates(cfg: RlConfig, course: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  try {
    const reg = loadRegistry()
    for (const ent of Object.values(reg.hubServers ?? {})) {
      if (!ent || typeof ent.pid !== 'number' || !pidAlive(ent.pid)) continue
      const u = typeof ent.url === 'string' ? ent.url.replace(/\/+$/, '') : ''
      if (u && !seen.has(u)) {
        seen.add(u)
        out.push(u)
      }
    }
  } catch {
    /* 账本不可读 → 只留槽位兜底 */
  }
  // 末位兜底 = **共享** hub 地址（2026-09-18）：一个进程服务所有课程，地址与 course 无关。
  void course
  const fallback = sharedHubUrl(cfg)
  if (!seen.has(fallback)) out.push(fallback)
  return out
}

/** 探测超时：控制台轮询间隔最密 60s，而 hub 在本机——1.2s 足够，且总预算
 *  （候选数 × 1.2s）仍远小于慢快照 5s 的刷新周期。 */
export const HUB_PROBE_TIMEOUT_MS = 1200

/** 找出应答 `/admin/queue` 的 hub 基址 + 它的队列视图。 */
export async function liveHub(
  cfg: RlConfig,
  course: string,
): Promise<{ url: string; queue: HubQueueView } | null> {
  const token = String(cfg.rl?.remote_token ?? '')
  for (const base of hubCandidates(cfg, course)) {
    const body = await hubGet(`${base}/admin/queue`, token, HUB_PROBE_TIMEOUT_MS)
    const queue = parseHubQueue(body)
    if (queue) return { url: base, queue }
  }
  return null
}

/** `/admin/offline` 的完整观测面（逐课进度 + 段末摘要 + 停滞告警）；hub 不可达 / 旧版本 → null。
 *
 *  ★ 2026-10-03（plan/auto-offline-handoff T6/T8）：从「只取 progress」扩成三段。段末摘要
 *  是导入转交的判决输入（`run_id` + `end_it_reached`），停滞告警是自动交接固有代价的
 *  显式出口——三块同一个端点、同一次探测，分两次取只会让「面板与导入看到不同的 hub」。 */
export async function hubOfflineAdmin(
  url: string,
  token: string,
): Promise<OfflineAdminView | null> {
  return parseOfflineAdmin(await hubGet(`${url}/admin/offline`, token, HUB_PROBE_TIMEOUT_MS))
}

/** `GET /admin/errors?since=<秒>` 的增量读面（plan/component-error-registry §4.3-S3b）：
 *  云机的**纯观测**上报（E4/E5：机器级停滞 / 瞬时失败 / 离线段失败）；hub 侧只是 TTL ring。
 *
 *  与其它 hub 读面同规：hub 不可达/旧 hub 404 **一律 null**（登记表那一条腿当拍空跑，不编事实）。
 *  `since` = 上次游标（秒），0 = 拿 ring 里的全部（ring 自己按 `WORKER_ERROR_TTL_SEC` 有界）。 */
export async function hubWorkerErrors(
  url: string,
  token: string,
  since: number,
): Promise<WorkerErrorReport[] | null> {
  const body = await hubGet(
    `${url}/admin/errors?since=${Math.max(0, Math.floor(since))}`,
    token,
    HUB_PROBE_TIMEOUT_MS,
  )
  return parseWorkerErrors(body)
}

/** 上报体归一化（**只认有归属、有 reason 的那些** —— 与 hub 端点 400 的判据同源）：
 *  读面是观测面，一个坏条目不该把整张登记表带成 500。 */
export function parseWorkerErrors(body: unknown): WorkerErrorReport[] | null {
  if (!body || typeof body !== 'object') return null
  const raw = (body as Record<string, unknown>).errors
  if (!Array.isArray(raw)) return null
  const out: WorkerErrorReport[] = []
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue
    const rec = r as Record<string, unknown>
    const worker = typeof rec.worker === 'string' ? rec.worker : ''
    const reason = typeof rec.reason === 'string' ? rec.reason : ''
    if (!worker || !reason) continue
    out.push({
      worker,
      reason,
      component: typeof rec.component === 'string' ? rec.component : '',
      course: typeof rec.course === 'string' ? rec.course : '',
      job_id: typeof rec.job_id === 'string' ? rec.job_id : '',
      severity: typeof rec.severity === 'string' ? rec.severity : '',
      detail: typeof rec.detail === 'string' ? rec.detail : '',
      ts: typeof rec.ts === 'number' ? rec.ts : 0,
    })
  }
  return out
}

/** 只取逐课进度的薄壳（旧读面：overview / 课程行；hub 不可达 → null）。 */
export async function hubOfflineProgress(
  url: string,
  token: string,
): Promise<Record<string, Record<string, OfflineRunView>> | null> {
  return (await hubOfflineAdmin(url, token))?.progress ?? null
}

/** `/admin/push-workers` 的登记表归一化：id → hub 侧探活结论。
 *  hub 未启用 push 派发时该端点 409 ⇒ null（面板显示「未挂载」）。 */
export function parsePushWorkerRegistry(body: unknown): Map<string, boolean> | null {
  if (!body || typeof body !== 'object') return null
  const reg = (body as Record<string, unknown>).registry
  if (!reg || typeof reg !== 'object') return null
  const workers = (reg as Record<string, unknown>).workers
  if (!Array.isArray(workers)) return null
  const out = new Map<string, boolean>()
  for (const w of workers) {
    if (!w || typeof w !== 'object') continue
    const rec = w as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id : ''
    if (!id) continue
    out.set(id, rec.online === true)
  }
  return out
}

/** hub 的 push worker 登记表 + 派发器状态；hub 不可达 / 未启用 → null。 */
export async function hubPushWorkers(
  url: string,
  token: string,
): Promise<Map<string, boolean> | null> {
  return parsePushWorkerRegistry(
    await hubGet(`${url}/admin/push-workers`, token, HUB_PROBE_TIMEOUT_MS),
  )
}

/** `/admin/offline-push-workers` 的探测结果。
 *
 *  `mounted:false` 是**确定的否定事实**（hub 在应答但没带 `--offline-push`，409/404），
 *  与 `null`（连不上/超时 = 不可知）分开：控制台对前者显示「未挂载」，对后者什么都不编。 */
export interface OfflinePushProbe {
  mounted: boolean
  state: OfflinePushStateView | null
}

/** 离线 push 派发器读面（W6-3）：在途 assignment + 每台 worker 的 proto/忙闲。
 *  鉴权/超时同其余读面；200 但形状不认识（旧 hub）⇒ `{mounted:true, state:null}`。 */
export async function hubOfflinePushWorkers(
  url: string,
  token: string,
): Promise<OfflinePushProbe | null> {
  try {
    const resp = await fetch(`${url}/admin/offline-push-workers`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(HUB_PROBE_TIMEOUT_MS),
    })
    if (resp.status === 409 || resp.status === 404) return { mounted: false, state: null }
    if (resp.status !== 200) return null
    return { mounted: true, state: parseOfflinePushState(await resp.json()) }
  } catch {
    return null
  }
}

/** 让 hub **立刻**重读 rl-config（不等下一拍）。返回是否成功。
 *  best-effort：失败不抛——配置已经落盘，hub 下一拍的热重载仍会拾取新条目。 */
export async function hubReloadPushWorkers(url: string, token: string): Promise<boolean> {
  try {
    const resp = await fetch(`${url}/admin/push-workers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'reload' }),
      signal: AbortSignal.timeout(3000),
    })
    return resp.status === 200
  } catch {
    return false
  }
}

// ★M4：`hubSetCourseMode()`（`POST /admin/courses?course=X&mode=…[&pin=…][&drop_jobs=1]`）
// 已删除——「课程模式」这个语义随 plan/worker-type-dispatch-model §3-M4 退役：hub 侧不再有
// `_modes`/pin（M4 同批删），控制台也不再有意图表可落。**取代它的唯一写面** = 下面的
// `hubReleaseCourseHold`（人工解除接管）与自主 worker 的 claim 链（后者不经过控制台）。

/** **强制解除接管**（plan §1.3 状态表「强制解除」行）：
 *  `POST /admin/courses?course=<课>&release_hold=1`（★M1b 起的 hub 端点）。
 *
 *  语义（hub 侧同口径）：走 `revoke_offline_lease` 立**墓碑**——现场看得见「有人把它踢下来了」
 *  （`holder_info` 照返 tombstone 形状），下一次 claim 直接覆盖；而不是一个凭空消失的 owner。
 *  这是「live hold 不可被顶」（不变量 3）留给人的那条出口。
 *
 *  返回 `{ok, message}`：200 = 已解除；409 = 本来就没接管（「没接管可解」与「解不了」是
 *  两件事，混成 false 会让操作员重复点）。 */
export async function hubReleaseCourseHold(
  url: string,
  token: string,
  course: string,
): Promise<{ ok: boolean; message: string }> {
  const qs = `course=${encodeURIComponent(course)}&release_hold=1`
  try {
    const resp = await fetch(`${url.replace(/\/+$/, '')}/admin/courses?${qs}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    })
    const body = (await resp.json().catch(() => null)) as { error?: unknown } | null
    if (resp.status === 200) {
      return { ok: true, message: '已解除接管（已立墓碑，下一次 claim 可直接覆盖）' }
    }
    const err = typeof body?.error === 'string' ? body.error : `HTTP ${resp.status}`
    if (resp.status === 409) {
      return { ok: true, message: '这门课当前没有被接管（无需解除）' }
    }
    return { ok: false, message: err }
  } catch (e) {
    return { ok: false, message: `hub 不可达：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 人工解冻一份被毒包熔断冻住的 job（§4.1 唯一的可逆口）：`POST /admin/unfreeze?job_id=`。
 *
 *  语义（hub 侧同口径）：解冻 = 清冻结 + **清计数**（下一次重领从头计数）⇒ job 立即回池可重领。
 *  重发（`publish`）**刻意不**走这条路（重发不清冻结，否则「重发即重试」会把熔断当场抹掉）；
 *  所以这是操作员唯一的确认口：看懂了为什么它被冻（`reclaims` 次零回传）再放回去。
 *
 *  返回 `{ok, message}`：404（未知 job）/409（本来就没冻）都要把 hub 的原话带回来
 *  ——「没冻可解」与「解冻失败」是两件事，静默把它们混成 false 会让操作员重复点。 */
export async function hubUnfreeze(
  url: string,
  token: string,
  jobId: string,
): Promise<{ ok: boolean; message: string }> {
  const base = url.replace(/\/+$/, '')
  const qs = `job_id=${encodeURIComponent(jobId)}`
  try {
    const resp = await fetch(`${base}/admin/unfreeze?${qs}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    })
    const body = (await resp.json().catch(() => null)) as { error?: unknown } | null
    if (resp.status === 200) return { ok: true, message: '已解冻，回池可重领' }
    const err = typeof body?.error === 'string' ? body.error : `HTTP ${resp.status}`
    return { ok: false, message: err }
  } catch (e) {
    return { ok: false, message: `hub 不可达：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 读单个 job 的状态：`GET /jobs/{id}/status` 的 `state`；不可达/坏形状 → null（观测面坏不撒谎）。
 *
 *  线上形状是 `state`（`pending/leased/done/failed/cancelled`）；旧实现读 `status`
 *  ⇒ 临时任务面板永远「未知」（2026-12-07 实测）。保留 `status` 兜底，兼容老 hub。 */
export async function hubJobStatus(
  url: string,
  token: string,
  jobId: string,
): Promise<string | null> {
  const base = url.replace(/\/+$/, '')
  const body = await hubGet(
    `${base}/jobs/${encodeURIComponent(jobId)}/status`,
    token,
    HUB_PROBE_TIMEOUT_MS,
  )
  if (!body || typeof body !== 'object') return null
  const s = (body as { state?: unknown; status?: unknown }).state
  if (typeof s === 'string') return s
  const legacy = (body as { status?: unknown }).status
  return typeof legacy === 'string' ? legacy : null
}

/** 读一个**运行中** job 的日志尾（`GET /jobs/{id}/log`；2026-12-07 强制回传）。
 *
 *  worker 每 15s 把 `log.txt` 尾（200 行）推到 hub；排队/旧 hub 没有这个端点 ⇒ 空串
 *  （调用方再回落 `/result` 的 `log.tail`，不伪造）。 */
export async function hubJobLiveLog(url: string, token: string, jobId: string): Promise<string> {
  const base = url.replace(/\/+$/, '')
  const body = await hubGet(
    `${base}/jobs/${encodeURIComponent(jobId)}/log`,
    token,
    HUB_PROBE_TIMEOUT_MS,
  )
  const tail = (body as { tail?: unknown } | null)?.tail
  return typeof tail === 'string' ? tail : ''
}

/** 读一个**已完成** job 的 result 里的日志尾（`GET /jobs/{id}/result` 的 `log.tail`）。
 *
 *  用途：提交时没加 `--follow` 的临时任务，完成后也能在控制台看日志（200 行尾）。
 *  best-effort：排队/在跑/不可达/旧 hub 没这个形状 ⇒ 空串（不伪造）。 */
export async function hubJobResultLog(url: string, token: string, jobId: string): Promise<string> {
  const base = url.replace(/\/+$/, '')
  const body = await hubGet(
    `${base}/jobs/${encodeURIComponent(jobId)}/result`,
    token,
    HUB_PROBE_TIMEOUT_MS,
  )
  const tail = (body as { log?: { tail?: unknown } } | null)?.log?.tail
  return typeof tail === 'string' ? tail : ''
}

/** 读已完成 job 的 **exit_code 元数据**（`GET /jobs/{id}/result`）。
 *
 *  为什么需要：hub 的 `/jobs/{id}/status` 只看 `result/result.json` 在不在 ⇒ `state=done`，
 *  脚本 `exit_code != 0` 也会被显示成「完成」（2026-12-07 用户报障）。提交时没带 `--follow`
 *  时本地没有 result，控制台只能再问一次 hub 的 result 面。
 *  `HUB_RESULT_TIMEOUT_MS` 比探活长：result 体可能含产物 zip（虽已压到 ≤8MB）。 */
export const HUB_RESULT_TIMEOUT_MS = 5000

export interface HubJobResultMeta {
  exitCode: number
  durationSec: number | null
  artifacts: unknown
}

export async function hubJobResultMeta(
  url: string,
  token: string,
  jobId: string,
): Promise<HubJobResultMeta | null> {
  const base = url.replace(/\/+$/, '')
  const body = await hubGet(
    `${base}/jobs/${encodeURIComponent(jobId)}/result`,
    token,
    HUB_RESULT_TIMEOUT_MS,
  )
  if (!body || typeof body !== 'object') return null
  const b = body as { exit_code?: unknown; duration_sec?: unknown; artifacts?: unknown }
  if (typeof b.exit_code !== 'number') return null
  return {
    exitCode: b.exit_code,
    durationSec: typeof b.duration_sec === 'number' ? b.duration_sec : null,
    artifacts: b.artifacts,
  }
}

/** **作废一个临时任务**：`POST /admin/cancel-job?job_id=`（plan/temp-training-jobs §4.6）。
 *
 *  语义照 `redo-ppo` 的裁决：hub 对在飞（已租出）的活回 409，控制台把原话带回、
 *  不替它决定强杀——「在算的不管，只管没领的」。 */
export async function hubCancelJob(
  url: string,
  token: string,
  jobId: string,
): Promise<{ ok: boolean; message: string }> {
  const base = url.replace(/\/+$/, '')
  try {
    const resp = await fetch(`${base}/admin/cancel-job?job_id=${encodeURIComponent(jobId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    })
    const body = (await resp.json().catch(() => null)) as {
      error?: unknown
      message?: unknown
    } | null
    if (resp.status === 200) {
      const m = typeof body?.message === 'string' ? body.message : '已请求作废（未领取的立即下架）'
      return { ok: true, message: m }
    }
    const err = typeof body?.error === 'string' ? body.error : `HTTP ${resp.status}`
    return { ok: false, message: err }
  } catch (e) {
    return { ok: false, message: `hub 不可达：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** **清空课程级 BC 续训索引**（#8）：`POST /admin/bc-resume/clear?course=<课>`。
 *
 *  只删 hub 的 `bc-resume/by-course/<course>/*.json` 别名——下一次开课从 ep1 起。
 *  `reachable` 与 `ok` 分开：hub 连不上（换候选继续试）≠ hub 拒绝（把原话带回去）。
 *  没有索引 = 200 + cleared 0（幂等，不编「失败」）。 */
export async function hubClearBcResume(
  url: string,
  token: string,
  course: string,
): Promise<{ reachable: boolean; ok: boolean; cleared: number; message: string }> {
  const base = url.replace(/\/+$/, '')
  try {
    const resp = await fetch(`${base}/admin/bc-resume/clear?course=${encodeURIComponent(course)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    })
    const body = (await resp.json().catch(() => null)) as {
      cleared?: unknown
      error?: unknown
    } | null
    if (resp.status === 200) {
      return {
        reachable: true,
        ok: true,
        cleared: typeof body?.cleared === 'number' ? body.cleared : 0,
        message: '已清空',
      }
    }
    const err = typeof body?.error === 'string' ? body.error : `HTTP ${resp.status}`
    return { reachable: true, ok: false, cleared: 0, message: err }
  } catch (e) {
    return {
      reachable: false,
      ok: false,
      cleared: 0,
      message: `hub 不可达：${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

/** **人工解除 BC 课程独占**（2026-11-12）：`POST /admin/bc-exclusive/clear?course=<课>`。
 *
 *  只删 hub 的 `bc-exclusive.json`——不碰租约/进度/权重。在跑的 worker 下一次 epoch 会
 *  重建锁，所以语义是「现在就放下一份进来」（worker 已死/换机时的手动出口）。
 *  无锁 = 200 + `cleared:false`（幂等，不编「失败」）。 */
export async function hubReleaseBcExclusive(
  url: string,
  token: string,
  course: string,
): Promise<{
  reachable: boolean
  ok: boolean
  cleared: boolean
  worker_id: string
  job_id: string
  message: string
}> {
  const base = url.replace(/\/+$/, '')
  try {
    const resp = await fetch(
      `${base}/admin/bc-exclusive/clear?course=${encodeURIComponent(course)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      },
    )
    const body = (await resp.json().catch(() => null)) as {
      cleared?: unknown
      worker_id?: unknown
      job_id?: unknown
      error?: unknown
    } | null
    if (resp.status === 200) {
      return {
        reachable: true,
        ok: true,
        cleared: body?.cleared === true,
        worker_id: typeof body?.worker_id === 'string' ? body.worker_id : '',
        job_id: typeof body?.job_id === 'string' ? body.job_id : '',
        message: '已解除',
      }
    }
    const err = typeof body?.error === 'string' ? body.error : `HTTP ${resp.status}`
    return {
      reachable: true,
      ok: false,
      cleared: false,
      worker_id: '',
      job_id: '',
      message: err,
    }
  } catch (e) {
    return {
      reachable: false,
      ok: false,
      cleared: false,
      worker_id: '',
      job_id: '',
      message: `hub 不可达：${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

/** 直探一台 worker_server 的 `/ping`（登记/列表用）：`{online, busy}`。
 *  `online=false` 与「未探」是**两种**状态：前者是探过不通（隧道没起来/机器没开），
 *  后者是根本没法探（无鉴权键 / 已停用）——面板要给不同的提示。 */
export async function probePushWorker(
  url: string,
  authKey: string,
  timeoutMs = 1500,
): Promise<{ online: boolean; busy: boolean | null }> {
  const key = authKey.trim()
  if (!key) return { online: false, busy: null }
  try {
    const resp = await fetch(`${url.replace(/\/+$/, '')}/ping`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (resp.status !== 200) return { online: false, busy: null }
    const body = (await resp.json().catch(() => null)) as { busy?: unknown } | null
    return { online: true, busy: typeof body?.busy === 'boolean' ? body.busy : null }
  } catch {
    return { online: false, busy: null }
  }
}

/** push worker 视图的直探填充（并发探；任一失败只影响自己那一行）。 */
export async function withWorkerProbes(
  rows: Array<Omit<PushWorkerView, 'online' | 'busy' | 'kind'>>,
  cfg: RlConfig,
): Promise<PushWorkerView[]> {
  const keyById = new Map(
    (cfg.nodes ?? []).map((n) => [String(n.id ?? ''), String(n.authKey ?? '')] as const),
  )
  // `kind`（★P2-5）不在这里定：它要 hub 观测面（接管/报名/在飞），由 `overview.getHubAdmin` 补。
  return Promise.all(
    rows.map(async (row) => {
      if (!row.enabled) return { ...row, online: null, busy: null, kind: null }
      const key = keyById.get(row.id) ?? ''
      if (!key.trim()) return { ...row, online: null, busy: null, kind: null }
      const r = await probePushWorker(row.url, key)
      return { ...row, online: r.online, busy: r.busy, kind: null }
    }),
  )
}

/** api-client.ts — 客户端动作/数据拉取（client-safe：只有 fetch / JSON，零服务端 import）。
 *
 *  动作语义不变（§1 硬约束 3）：POST → 服务端写回 → 客户端拉一次 state。409 busy
 *  互斥转译为人话（GLM-U4）。 */

import type {
  CompareMetric,
  CompareTrendsView,
  ConsoleStateView,
  EvalBoardView,
  EvalCkptsView,
  EvalGamesView,
  EvalReplayJobView,
  EvalRoundsView,
  LogPayload,
  PoolView,
  TempJobsView,
  TrendSeriesView,
  TrendSource,
} from '../../view'

export interface ActionResult {
  ok: boolean
  message: string
  detail?: string[]
  /** 业务失败类别（`conflict` = 端口上有身份不明的实例，只能重启）。 */
  code?: 'conflict'
  /** 失败后是否该给「重启」按钮（服务端 `canRestart`）。 */
  canRestart?: boolean
  /** 本次启动实为接管已有实例（没起第二个进程）。 */
  adopted?: boolean
  /** 接管/冲突/重启涉及的 PID。 */
  pid?: number | null
  /** 重启步骤轨迹（停旧 → 等端口 → 起新 → 账本）。 */
  steps?: string[]
}

export async function postAction(
  act: string,
  body: Record<string, unknown> = {},
): Promise<ActionResult> {
  try {
    const r = await fetch(`/api/${act}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    let data: Record<string, unknown> = {}
    try {
      data = (await r.json()) as Record<string, unknown>
    } catch {
      /* non-json body */
    }
    let message =
      typeof data.message === 'string' ? data.message : r.ok ? '完成' : `HTTP ${r.status}`
    if (Array.isArray(data.detail) && data.detail.length > 0) {
      message += `\n${(data.detail as string[]).join('\n')}`
    }
    if (
      r.status === 409 &&
      (!data.message || String(data.message as string).includes('动作进行中'))
    ) {
      message = '该组件正在执行另一动作（启动/停止/冒烟/重启），请稍候再试'
    }
    return {
      ok: r.ok && data.ok !== false,
      message,
      detail: data.detail as string[] | undefined,
      // 接管/冲突/重启的业务字段：跨层时**原样透传**（UI 按 code 渲染按钮，不重新解释）。
      code: data.code === 'conflict' ? 'conflict' : undefined,
      canRestart: data.canRestart === true,
      adopted: data.adopted === true,
      pid: typeof data.pid === 'number' ? data.pid : null,
      steps: Array.isArray(data.steps) ? (data.steps as string[]) : undefined,
    }
  } catch (e) {
    return { ok: false, message: String(e) }
  }
}

export async function fetchState(course = ''): Promise<ConsoleStateView> {
  const q = course ? `?course=${encodeURIComponent(course)}` : ''
  const r = await fetch(`/api/state${q}`)
  if (!r.ok) throw new Error(`/api/state HTTP ${r.status}`)
  return (await r.json()) as ConsoleStateView
}

/** 拉「临时任务」只读列表（plan/temp-training-jobs §4.6；hub 不可达也只是状态降级）。 */
export async function fetchTempJobs(): Promise<TempJobsView> {
  const r = await fetch('/api/temp-jobs')
  if (!r.ok) throw new Error(`/api/temp-jobs HTTP ${r.status}`)
  return (await r.json()) as TempJobsView
}

/** 单个临时任务的日志（点总览 pill 时取；2026-12-07）。 */
export interface TempJobLogView {
  jid: string
  log: string
  source: 'local' | 'live' | 'result' | 'none'
  message: string
}

export async function fetchTempJobLog(jid: string): Promise<TempJobLogView> {
  const r = await fetch(`/api/temp-job-log?jid=${encodeURIComponent(jid)}`)
  if (!r.ok) throw new Error(`/api/temp-job-log HTTP ${r.status}`)
  return (await r.json()) as TempJobLogView
}

/** 拉池视图。`days` = 本地日窗口（today/yesterday/7/all/N，缺省 today）。
 *  ★ 2026-09-26：`?course=` 已移除（池视图与课程无关，切天只改窗口、不重算探测）。 */
export async function fetchPool(fresh = false, days = 'today'): Promise<PoolView> {
  const params = new URLSearchParams({ days })
  if (fresh) params.set('fresh', '1')
  const q = params.toString()
  const r = await fetch(`/api/pool${q ? `?${q}` : ''}`)
  if (!r.ok) throw new Error(`/api/pool HTTP ${r.status}`)
  const raw = (await r.json()) as PoolView
  // 旧服务端进程可能尚未带上 avgWallSec——归一成 null，避免 UI 渲染 "undefineds"。
  const normRow = <T extends { avgWallSec?: number | null }>(row: T): T => ({
    ...row,
    avgWallSec: row.avgWallSec ?? null,
  })
  return {
    ...raw,
    nodes: (raw.nodes ?? []).map(normRow),
    local: raw.local ? normRow(raw.local) : raw.local,
  }
}

export async function fetchLog(
  key: string,
  lines: number | 'all',
  course = '',
): Promise<LogPayload> {
  const params = new URLSearchParams({ lines: String(lines) })
  if (course) params.set('course', course)
  const r = await fetch(`/api/log/${key}?${params.toString()}`)
  if (!r.ok) throw new Error(`/api/log/${key} HTTP ${r.status}`)
  return (await r.json()) as LogPayload
}

/** 比较课程（弹窗打开期间自持轮询）：`GET /api/compareTrends`。
 *  `from`/`to` = null 表示全量；非法参数由调用方先过 `parseIterRange`（这里只管发请求）。 */
export async function fetchCompareTrends(params: {
  courses: string[]
  metric: CompareMetric
  source: TrendSource
  from: number | null
  to: number | null
}): Promise<CompareTrendsView> {
  const q = new URLSearchParams({
    courses: params.courses.join(','),
    metric: params.metric,
    source: params.source,
  })
  if (params.from != null) q.set('from', String(params.from))
  if (params.to != null) q.set('to', String(params.to))
  const r = await fetch(`/api/compareTrends?${q.toString()}`)
  if (!r.ok) throw new Error(`/api/compareTrends HTTP ${r.status}`)
  return (await r.json()) as CompareTrendsView
}

/** 首页走势图多课同图：按显式序列键批量取对比课（`GET /api/trendSeries`）。
 *  当前课不走这里——Hero 已有 `/api/state.metrics.iters`，客户端现算。 */
export async function fetchTrendSeries(params: {
  courses: string[]
  keys: string[]
  from?: number | null
  to?: number | null
}): Promise<TrendSeriesView> {
  const q = new URLSearchParams({
    courses: params.courses.join(','),
    keys: params.keys.join(','),
  })
  if (params.from != null) q.set('from', String(params.from))
  if (params.to != null) q.set('to', String(params.to))
  const r = await fetch(`/api/trendSeries?${q.toString()}`)
  if (!r.ok) throw new Error(`/api/trendSeries HTTP ${r.status}`)
  return (await r.json()) as TrendSeriesView
}

export async function fetchEvalBoard(fresh = false, course = ''): Promise<EvalBoardView> {
  const params = new URLSearchParams()
  if (fresh) params.set('fresh', '1')
  if (course) params.set('course', course)
  const q = params.toString()
  const r = await fetch(`/api/evalboard${q ? `?${q}` : ''}`)
  if (!r.ok) throw new Error(`/api/evalboard HTTP ${r.status}`)
  return (await r.json()) as EvalBoardView
}

/** R7：ckpt/iter 发现（?leg= 懒加载单腿明细）。 */
export async function fetchEvalCkpts(course = '', leg = ''): Promise<EvalCkptsView> {
  const params = new URLSearchParams()
  if (course) params.set('course', course)
  if (leg) params.set('leg', leg)
  const q = params.toString()
  const r = await fetch(`/api/evalCkpts${q ? `?${q}` : ''}`)
  if (!r.ok) throw new Error(`/api/evalCkpts HTTP ${r.status}`)
  return (await r.json()) as EvalCkptsView
}

/** 导出 replay：一轮 in-loop eval 逐局视图（弹窗打开时 + 切轮时拉取）。
 *  `iter` 缺省 = 最新轮（服务端口径）；给了但该轮不存在 ⇒ 返回 `available:false`。 */
export async function fetchEvalGames(course = '', iter?: number): Promise<EvalGamesView> {
  const params = new URLSearchParams()
  if (course) params.set('course', course)
  if (iter != null) params.set('iter', String(iter))
  const q = params.toString()
  const r = await fetch(`/api/evalGames${q ? `?${q}` : ''}`)
  if (!r.ok) throw new Error(`/api/evalGames HTTP ${r.status}`)
  return (await r.json()) as EvalGamesView
}

/** 导出 replay：该课程的全部可导出 eval 轮（轮次选择器数据源；summary-only 扫描）。 */
export async function fetchEvalRounds(course = ''): Promise<EvalRoundsView> {
  const q = course ? `?course=${encodeURIComponent(course)}` : ''
  const r = await fetch(`/api/evalRounds${q}`)
  if (!r.ok) throw new Error(`/api/evalRounds HTTP ${r.status}`)
  return (await r.json()) as EvalRoundsView
}

/** 导出 replay：任务态轮询（running / manifest / 日志尾）。 */
export async function fetchEvalReplayJob(course = ''): Promise<EvalReplayJobView> {
  const q = course ? `?course=${encodeURIComponent(course)}` : ''
  const r = await fetch(`/api/evalReplayJob${q}`)
  if (!r.ok) throw new Error(`/api/evalReplayJob HTTP ${r.status}`)
  return (await r.json()) as EvalReplayJobView
}

// ────────────────────────── 任务包导出 / 产物导入 ──────────────────────────

/** 上次导出的成败（`export-status.json` 的三态投影；`null` = **不可知**，不是成功）。
 *
 *  ★ 2026-10-15（J3，plan/offline-open-ended-iters-and-loud-export §3.3）：导出是 detached
 *  子进程（面板拿不到退出码）⇒ 成败只能从 python 在退出层写的那份旁挂件读。
 *  **不可知**与**成功**必须是两个值：旧面板把两者都显示成「没问题」。 */
export interface TaskBundleExportStatus {
  /** `true` = 这次导出真的产出了包，且状态没有过期（见 `stale`/`expired`）。 */
  ok: boolean
  /** 文件说「进行中」（python 启动时写的运行态）。渲染前先看 `expired`。 */
  running: boolean
  /** 状态早于本课任务包的作废/新包 ⇒ **不可知**（不是成功）。 */
  stale: boolean
  /** `running` 但超时 / 进程不在 ⇒ **不可知**（不是成功，也不是失败）。 */
  expired: boolean
  /** `running` 时的已跑秒数（其余为 0）。 */
  elapsedSec: number
  reason: string
  at: number
}

/** 任务包产出态（`GET /api/taskBundleInfo`）：面板靠它判断「能不能下载」。 */
export interface TaskBundleInfo {
  exists: boolean
  name: string
  bytes: number
  mtimeMs: number
  log: string
  /** 人读的一行状态（含三态）；没有状态文件时也给出那句「不可知」。 */
  statusLine: string
  /** 结构化状态；`null` = 不可知。 */
  status: TaskBundleExportStatus | null
}

export async function fetchTaskBundleInfo(course: string): Promise<TaskBundleInfo> {
  const r = await fetch(`/api/taskBundleInfo?course=${encodeURIComponent(course)}`)
  if (!r.ok) throw new Error(`/api/taskBundleInfo HTTP ${r.status}`)
  const d = (await r.json()) as Record<string, unknown>
  const st = (d.status ?? null) as Record<string, unknown> | null
  return {
    exists: d.exists === true,
    name: typeof d.name === 'string' ? d.name : '',
    bytes: typeof d.bytes === 'number' ? d.bytes : 0,
    mtimeMs: typeof d.mtimeMs === 'number' ? d.mtimeMs : 0,
    log: typeof d.log === 'string' ? d.log : '',
    statusLine: typeof d.statusLine === 'string' ? d.statusLine : '',
    status: st
      ? {
          ok: st.ok === true,
          running: st.running === true,
          stale: st.stale === true,
          expired: st.expired === true,
          elapsedSec: typeof st.elapsedSec === 'number' ? st.elapsedSec : 0,
          reason: typeof st.reason === 'string' ? st.reason : '',
          at: typeof st.at === 'number' ? st.at : 0,
        }
      : null,
  }
}

/** 任务包下载地址（浏览器直接导航即可，服务端带 `attachment` 文件名）。 */
export function taskBundleDownloadUrl(course: string): string {
  return `/api/taskBundle?course=${encodeURIComponent(course)}`
}

/** 训练产物上传（multipart；文件不走 JSON——几十 MB 的 base64 是纯浪费）。 */
export async function uploadDeliverZip(
  course: string,
  file: File,
): Promise<ActionResult & { evalStarted?: boolean }> {
  try {
    const form = new FormData()
    form.append('file', file)
    const r = await fetch(`/api/deliverUpload?course=${encodeURIComponent(course)}`, {
      method: 'POST',
      body: form,
    })
    let data: Record<string, unknown> = {}
    try {
      data = (await r.json()) as Record<string, unknown>
    } catch {
      /* non-json */
    }
    const message =
      typeof data.message === 'string' ? data.message : r.ok ? '导入完成' : `HTTP ${r.status}`
    return {
      ok: r.ok && data.ok !== false,
      message,
      detail: Array.isArray(data.detail) ? (data.detail as string[]) : undefined,
      evalStarted: data.evalStarted === true,
    }
  } catch (e) {
    return { ok: false, message: `上传失败：${String(e)}` }
  }
}

/** 导出 replay：**单局** .replay 拉取（Blob；写入选定目录或触发下载由调用方决定）。 */
export async function fetchEvalReplayFile(course: string, file: string): Promise<Blob> {
  const params = new URLSearchParams({ file })
  if (course) params.set('course', course)
  const r = await fetch(`/api/evalReplayFile?${params.toString()}`)
  if (!r.ok) {
    let message = `/api/evalReplayFile HTTP ${r.status}`
    try {
      const d = (await r.json()) as { message?: string }
      if (d.message) message = d.message
    } catch {
      /* non-json */
    }
    throw new Error(message)
  }
  return r.blob()
}

/** 逐局写入用户指定目录/下载（File System Access API 结构最小面——
 *  TS DOM lib 未收录 showDirectoryPicker，这里只声明用到的三个方法，零 any）。 */
export interface ReplayDirHandle {
  name: string
  getFileHandle: (
    name: string,
    opts?: { create?: boolean },
  ) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>
      close: () => Promise<void>
    }>
  }>
}

/** 目录选择器可用性（Chromium；Firefox/Safari 无 → 退化为逐文件浏览器下载）。 */
export function canPickDirectory(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window
}

/** 弹目录选择器；用户取消/拒绝 → null。 */
export async function pickReplayDirectory(): Promise<ReplayDirHandle | null> {
  const fn = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: string }) => Promise<ReplayDirHandle>
    }
  ).showDirectoryPicker
  if (!fn) return null
  try {
    return await fn({ mode: 'readwrite' })
  } catch {
    return null
  }
}

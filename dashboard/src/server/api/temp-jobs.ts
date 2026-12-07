/**
 * temp-jobs.ts — 「临时任务」只读列表（`GET /api/temp-jobs`；plan/temp-training-jobs.plan.md §4.6）。
 *
 *  数据 = **本地提交记录**（`tmp/_temp-jobs/records/<jid>.json`，由 `remote.temp_submit`
 *  写）× **跟随结果**（`<jid>/result.json`）× **hub 实时状态**（`GET /jobs/{id}/status`）。
 *  三者的分工：记录给「提交了什么」，结果给终态与产物，hub 只补「还在排队/在跑」。
 *
 *  hub 那一路是 best-effort：不可达 ⇒ `hubReachable:false`，非终态一律 `unknown`
 *  （与 `OfflinePushPanel` 的「未知 vs 确定的否定」同口径——不编状态）。
 *
 *  取消不在这里：动作面走 `POST /api/temp-job-cancel`（`api/route.ts`），服务端拿
 *  `rl.remote_hub_url`/`remote_token` 打 `/admin/cancel-job`。
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  hubCandidates,
  hubJobLiveLog,
  hubJobResultLog,
  hubJobResultMeta,
  hubJobStatus,
  type HubJobResultMeta,
} from '../../stack/hub-admin'
import type { TempJobResultMeta, TempJobsView } from '../../web/view'
import { summarizeTempJobRow } from '../../web/view'
import { tempJobsRoot } from '../../core/paths'
import { loadConfigSafe } from './config'

/** 与 hub 工作根同居（`tmp/_temp-jobs/`）：删掉该目录 ⇒ 记录与产物一起消失，
 *  控制台「临时任务」面板的痕迹同步清空（2026-12-07 用户口径）。 */
export const TEMP_JOBS_DIR = path.join(tempJobsRoot(), 'records')

/** `<jid>.json` 的文件名形状（16 hex；与 `script_job_id` 一致）。 */
const RECORD_NAME_RE = /^[0-9a-f]{16}\.json$/

/** 单个临时任务的日志读面（`GET /api/temp-job-log?jid=`；2026-12-07 用户口径：
 *  点总览的临时任务 pill ⇒ 首页显示该任务 logs）。
 *
 *  来源优先级：① `records/<jid>/log.txt`（`temp_submit --follow` 落盘的云机日志尾）；
 *  ② `records/<jid>/result.json` 的 `log.tail`（只有结果、没有 log.txt 的旧记录）；
 *  ③ 都没有 ⇒ 空日志 + 明确说明（**不伪造**）。
 *
 *  ⚠ 能力边界：云端**在跑时**没有实时日志通道（hub `/jobs/{id}/log` 仍未实现），
 *  排队/在跑且未 `--follow` 时本地确实没有日志可显示。 */
export interface TempJobLogView {
  jid: string
  log: string
  /** `live` = 运行中日志（worker 每 15s 回传）；`local`/`result` = 已落盘的整份尾。 */
  source: 'local' | 'live' | 'result' | 'none'
  message: string
}

const JID_RE = /^[0-9a-f]{16}$/
const LOG_TAIL_MAX = 256 * 1024

function tailText(raw: Buffer | string): string {
  const buf = typeof raw === 'string' ? Buffer.from(raw) : raw
  const slice = buf.byteLength > LOG_TAIL_MAX ? buf.subarray(buf.byteLength - LOG_TAIL_MAX) : buf
  return slice.toString('utf8')
}

/** 纯读盘（目录可注入便于单测）；坏 jid 直接抛（路由层翻 400，不落到路径拼接）。 */
export function buildTempJobLogView(jid: string, dir: string = TEMP_JOBS_DIR): TempJobLogView {
  if (!JID_RE.test(jid)) throw new Error(`坏 jid: ${jid}`)
  try {
    return {
      jid,
      log: tailText(readFileSync(path.join(dir, jid, 'log.txt'))),
      source: 'local',
      message: '',
    }
  } catch {
    /* 没有 log.txt ⇒ 试 result.json */
  }
  try {
    const res = JSON.parse(readFileSync(path.join(dir, jid, 'result.json'), 'utf8')) as {
      log?: { tail?: unknown }
    }
    const tail = typeof res.log?.tail === 'string' ? res.log.tail : ''
    if (tail) return { jid, log: tailText(tail), source: 'result', message: '' }
  } catch {
    /* 没有/坏 result.json ⇒ none */
  }
  return {
    jid,
    log: '',
    source: 'none',
    message:
      '尚无日志回传：任务仍在排队/在跑，或提交时未加 --follow（云端日志随结果回传；' +
      '加 --follow 可落盘 log.txt）。',
  }
}

/** 路由用：本地优先；本地没有时先取 hub 的**运行中日志尾**，再回落已完成 result 的日志尾。 */
export async function buildTempJobLogViewLive(jid: string): Promise<TempJobLogView> {
  const local = buildTempJobLogView(jid)
  if (local.source !== 'none') return local
  try {
    const cfg = loadConfigSafe()
    const base = hubCandidates(cfg, '')[0] ?? ''
    if (base) {
      const token = String(cfg.rl?.remote_token ?? '')
      const live = await hubJobLiveLog(base, token, jid)
      if (live) return { ...local, log: live, source: 'live', message: '' }
      const tail = await hubJobResultLog(base, token, jid)
      if (tail) return { ...local, log: tail, source: 'result', message: '' }
    }
  } catch {
    /* hub 不可达 = 保持「尚无日志回传」，不伪造 */
  }
  return local
}

/** python 写的 `result.json`（exit_code / duration_sec）→ 视图用的 camelCase 元数据。 */
function normalizeWireResult(raw: Record<string, unknown> | null): TempJobResultMeta | null {
  if (!raw) return null
  return {
    exitCode: raw.exit_code,
    durationSec: raw.duration_sec,
    artifacts: raw.artifacts,
  }
}

function readJsonFile(p: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(p, 'utf8')) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export interface ScannedTempRecord {
  jid: string
  ts?: unknown
  script?: unknown
  argv?: unknown
  timeout_sec?: unknown
  result: TempJobResultMeta | null
  /** 归档时刻（`<jid>/archived.json`）；未归档为 null。 */
  archivedAt: number | null
}

/** 归档/恢复一个临时任务（**只写展示标记**；不删记录、日志、产物）。
 *
 *  `archived = true` 写 `<jid>/archived.json`，总览 pill 据此隐藏；`false` 删标记。
 *  记录不存在 ⇒ 抛（路由翻 404），防止对任意 jid 造标记。 */
export function setTempJobArchived(
  jid: string,
  archived: boolean,
  dir: string = TEMP_JOBS_DIR,
): number | null {
  if (!JID_RE.test(jid)) throw new Error(`坏 jid: ${jid}`)
  const rec = readJsonFile(path.join(dir, `${jid}.json`))
  if (!rec || rec.jid !== jid) throw new Error(`临时任务不存在: ${jid}`)
  const d = path.join(dir, jid)
  const marker = path.join(d, 'archived.json')
  if (!archived) {
    rmSync(marker, { force: true })
    return null
  }
  mkdirSync(d, { recursive: true })
  const at = Math.floor(Date.now() / 1000)
  writeFileSync(marker, JSON.stringify({ jid, archived_at: at }), 'utf8')
  return at
}

/** 扫本地提交记录（纯 IO，目录可注入便于单测；坏记录跳过而不是抛）。 */
export function scanTempJobRecords(dir: string = TEMP_JOBS_DIR): ScannedTempRecord[] {
  let names: string[] = []
  try {
    names = readdirSync(dir)
      .filter((n) => RECORD_NAME_RE.test(n))
      .sort()
  } catch {
    return []
  }
  const out: ScannedTempRecord[] = []
  for (const name of names) {
    const jid = name.replace(/\.json$/, '')
    const rec = readJsonFile(path.join(dir, name))
    if (!rec || rec.jid !== jid) continue // 文件名与内容不自洽 ⇒ 不当数据
    const marker = readJsonFile(path.join(dir, jid, 'archived.json'))
    const archivedAt =
      typeof marker?.archived_at === 'number' && Number.isFinite(marker.archived_at)
        ? marker.archived_at
        : null
    out.push({
      jid,
      ts: rec.ts,
      script: rec.script,
      argv: rec.argv,
      timeout_sec: rec.timeout_sec,
      // result.json 是**wire 形状**（python 侧写的 snake_case）；视图内部统一 camelCase。
      result: normalizeWireResult(readJsonFile(path.join(dir, jid, 'result.json'))),
      archivedAt,
    })
  }
  return out
}

/** 现探一次：本地记录 + hub 状态合并成页面读面。任何一段失败只掉那一项，不回 500。 */
/** 并发探活上限：每行 `HUB_PROBE_TIMEOUT_MS=1200`，串行 N 行能把面板拖到 N×1.2s。 */
const PROBE_CONCURRENCY = 4

/** 给「hub 已 done、但本地没有 result」的行补一次 exit_code（2026-12-07 用户报障）。
 *
 *  hub 的 `/jobs/{id}/status` 只看 `result/result.json` 在不在 ⇒ `state=done`，脚本
 *  `exit_code=1` 也会被显示成「完成」。提交时没带 `--follow` 时本地没有 result，
 *  只能再问一次 hub 的 `/jobs/{id}/result`；拿到后**归档到 `<jid>/result.json`**
 *  （与 `--follow` 的落点相同），下一轮 `scanTempJobRecords` 直接读到，不再重复请求。
 *
 *  `fetchMeta` 显式注入（生产 = `hubJobResultMeta`），测试不必起真 hub。 */
export async function fillMissingResultMetas(
  dir: string,
  recs: ScannedTempRecord[],
  statuses: Map<string, string | null>,
  fetchMeta: (jid: string) => Promise<HubJobResultMeta | null>,
): Promise<Map<string, TempJobResultMeta>> {
  const out = new Map<string, TempJobResultMeta>()
  for (const r of recs) {
    if (r.result || statuses.get(r.jid) !== 'done') continue
    const meta = await fetchMeta(r.jid)
    if (!meta) continue
    out.set(r.jid, meta)
    try {
      const d = path.join(dir, r.jid)
      mkdirSync(d, { recursive: true })
      writeFileSync(
        path.join(d, 'result.json'),
        JSON.stringify({
          exit_code: meta.exitCode,
          duration_sec: meta.durationSec,
          artifacts: meta.artifacts,
        }),
        'utf8',
      )
    } catch {
      /* 只读盘：本轮用内存 meta 显示，下一轮再试 */
    }
  }
  return out
}

export async function buildTempJobsView(dir: string = TEMP_JOBS_DIR): Promise<TempJobsView> {
  const recs = scanTempJobRecords(dir)
  let hubBase = ''
  let token = ''
  let hubConfigured = false
  try {
    const cfg = loadConfigSafe()
    const cands = hubCandidates(cfg, '')
    if (cands.length > 0) {
      hubBase = cands[0] ?? ''
      token = String(cfg.rl?.remote_token ?? '')
      hubConfigured = hubBase !== ''
    }
  } catch {
    /* 配置不可读 ⇒ 当作无 hub */
  }
  // hub 状态的**一次**探活结果：第一次失败就短路（半死隧道下别把每一行都等满 1.2s）；
  // `hubReachable` 是**真探活**的结论，不是「配置里有 url」（旧实现把两者混为一谈）。
  const statuses = new Map<string, string | null>()
  let hubDead = !hubConfigured
  const probeOne = async (jid: string): Promise<void> => {
    if (hubDead) return
    try {
      statuses.set(jid, await hubJobStatus(hubBase, token, jid))
    } catch {
      hubDead = true // 抛异常 = 这一轮不再试别人
    }
  }
  for (let i = 0; i < recs.length; i += PROBE_CONCURRENCY) {
    if (hubDead) break
    await Promise.all(recs.slice(i, i + PROBE_CONCURRENCY).map((r) => probeOne(r.jid)))
  }
  const hubReachable = hubConfigured && !hubDead
  // 已 done 但本地没 result（提交没带 --follow）⇒ 补一次 exit_code，避免 exit≠0 显示「完成」。
  const metaByJid = hubReachable
    ? await fillMissingResultMetas(dir, recs, statuses, (jid) =>
        hubJobResultMeta(hubBase, token, jid),
      )
    : new Map<string, TempJobResultMeta>()
  const rows = recs.map((r) =>
    summarizeTempJobRow({
      ...r,
      result: r.result ?? metaByJid.get(r.jid) ?? null,
      hubStatus: statuses.get(r.jid) ?? null,
    }),
  )
  // 新的在前；没有时间戳的排最后（不编顺序）。
  rows.sort((a, b) => (b.submittedAt ?? -1) - (a.submittedAt ?? -1))
  return { rows, hubBase, hubReachable }
}

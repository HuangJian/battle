/**
 * temp-jobs.ts — 「临时任务」只读列表（`GET /api/temp-jobs`；plan/temp-training-jobs.plan.md §4.6）。
 *
 *  数据 = **本地提交记录**（`nn-training/tmp/temp-jobs/<jid>.json`，由 `remote.temp_submit`
 *  写）× **跟随结果**（`<jid>/result.json`）× **hub 实时状态**（`GET /jobs/{id}/status`）。
 *  三者的分工：记录给「提交了什么」，结果给终态与产物，hub 只补「还在排队/在跑」。
 *
 *  hub 那一路是 best-effort：不可达 ⇒ `hubReachable:false`，非终态一律 `unknown`
 *  （与 `OfflinePushPanel` 的「未知 vs 确定的否定」同口径——不编状态）。
 *
 *  取消不在这里：动作面走 `POST /api/temp-job-cancel`（`api/route.ts`），服务端拿
 *  `rl.remote_hub_url`/`remote_token` 打 `/admin/cancel-job`。
 */

import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { hubCandidates, hubJobStatus } from '../../stack/hub-admin'
import type { TempJobResultMeta, TempJobsView } from '../../web/view'
import { summarizeTempJobRow } from '../../web/view'
import { NN_TRAINING } from '../../core/paths'
import { loadConfigSafe } from './config'

export const TEMP_JOBS_DIR = path.join(NN_TRAINING, 'tmp', 'temp-jobs')

/** `<jid>.json` 的文件名形状（16 hex；与 `script_job_id` 一致）。 */
const RECORD_NAME_RE = /^[0-9a-f]{16}\.json$/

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
    out.push({
      jid,
      ts: rec.ts,
      script: rec.script,
      argv: rec.argv,
      timeout_sec: rec.timeout_sec,
      // result.json 是**wire 形状**（python 侧写的 snake_case）；视图内部统一 camelCase。
      result: normalizeWireResult(readJsonFile(path.join(dir, jid, 'result.json'))),
    })
  }
  return out
}

/** 现探一次：本地记录 + hub 状态合并成页面读面。任何一段失败只掉那一项，不回 500。 */
/** 并发探活上限：每行 `HUB_PROBE_TIMEOUT_MS=1200`，串行 N 行能把面板拖到 N×1.2s。 */
const PROBE_CONCURRENCY = 4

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
  const rows = recs.map((r) =>
    summarizeTempJobRow({ ...r, hubStatus: statuses.get(r.jid) ?? null }),
  )
  // 新的在前；没有时间戳的排最后（不编顺序）。
  rows.sort((a, b) => (b.submittedAt ?? -1) - (a.submittedAt ?? -1))
  return { rows, hubBase, hubReachable }
}

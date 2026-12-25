/**
 * dist-job.ts — ad-hoc A/B 分布式仿真 CLI（plan/ad-hoc-sim-jobs.plan.md §6）。
 *
 * 流程：解析参数/任务 → 探节点（非 self + jobSupport + 可达 + 磁盘预检）→
 * `assertAbScale`（>100 且无集群 ⇒ exit 2，打包之前）→ 扫入口闭包 + 基线 + include →
 * 内容寻址 bundle → 推送/建作业 → 按单局轮询 → JSONL。
 *
 * 纪律：
 *   - `--resume` 第一行必须是 meta，且 bundleHash/entry/params/jobId 全一致（AGENTS §15.5）；
 *   - ≤100 局全节点失败才允许 `--local-slots` 本机兜底；>100 不本地续跑；
 *   - 入口返回值不得覆盖保留键（id/jobId/bundleHash/entry/node/elapsedMs）。
 *
 * 本文件导出 `main(argv, deps?)`（无顶层副作用），`bun tools/sim/dist-job.ts …` 才执行。
 */
import fs from 'node:fs'
import path from 'node:path'
import { physicalCores } from '../lib/cores'
import {
  assembleBundleFiles,
  CodeBundleError,
  encodeBundle,
  type CodeBundleFile,
} from '../lib/code-bundle'
import { REPO_ROOT } from '../../sampler/codehash-files'
import { DEV_BUNDLE_LIMITS } from '../../sampler/code-snapshot'
import {
  AB_CLUSTER_THRESHOLD,
  AbPolicyError,
  assertAbScale,
  assertResumeMeta,
  generateTasks,
  jobIdFor,
  resumeSkipIds,
  validateTasks,
  type AbTask,
  type ResultMeta,
} from './ab-policy'

export class DistJobError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 2) {
    super(message)
    this.name = 'DistJobError'
    this.exitCode = exitCode
  }
}

export interface DistJobArgs {
  entry: string
  games: number
  seed0: number
  tasksFile: string | null
  params: Record<string, string>
  includes: string[]
  includeCode: string[]
  out: string | null
  nodesConfig: string
  onlyNodes: string[]
  workers: number
  /** 每 N 局换 worker（0 = 关，节点默认）。 */
  freshEvery: number
  inflight: number
  localSlots: number
  resume: boolean
  dryRun: boolean
  taskTimeoutMs: number
  waitMs: number
  /** 本机 fallback 遇到训练忙时等待（需要 deps.isTrainingBusy 注入；缺省不启用）。 */
  waitTraining: boolean
  help: boolean
}

export interface DistJobNode {
  id: string
  url: string
  authKey: string
  enabled: boolean
  concurrency?: number
}

interface NodePing {
  jobSupport?: unknown
  diskLevel?: unknown
  workers?: unknown
}

export interface DistJobDeps {
  repoRoot: string
  cwd?: string
  fetch?: typeof fetch
  log?: (line: string) => void
  err?: (line: string) => void
  now?: () => number
  cores?: number
  sleep?: (ms: number) => Promise<void>
  /** 本机训练忙探针（缺省无：不阻塞本机 fallback）。 */
  isTrainingBusy?: () => boolean
}

const PING_TIMEOUT_MS = 2_500
const REQUEST_TIMEOUT_MS = 15_000
const POLL_INTERVAL_MS = 250
const DEFAULT_TASK_TIMEOUT_MS = 600_000

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function positiveInt(raw: string | undefined, flag: string, min = 0): number {
  if (raw === undefined) throw new DistJobError(`${flag} needs an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min)
    throw new DistJobError(`${flag} must be an integer >= ${min} (got ${raw})`)
  return value
}

export function parseDistJobArgs(argv: readonly string[]): DistJobArgs {
  const args: DistJobArgs = {
    entry: '',
    games: 0,
    seed0: 0,
    tasksFile: null,
    params: {},
    includes: [],
    includeCode: [],
    out: null,
    nodesConfig: 'nn-training/rl-config.json',
    onlyNodes: [],
    workers: 4,
    freshEvery: 0,
    inflight: 0,
    localSlots: 0,
    resume: false,
    dryRun: false,
    taskTimeoutMs: DEFAULT_TASK_TIMEOUT_MS,
    waitMs: 30 * 60_000,
    waitTraining: false,
    help: false,
  }
  const next = (i: number, flag: string): string => {
    const value = argv[i + 1]
    if (value === undefined) throw new DistJobError(`${flag} needs a value`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    switch (arg) {
      case '--entry':
        args.entry = next(i, arg)
        i++
        break
      case '--games':
        args.games = positiveInt(next(i, arg), arg, 0)
        i++
        break
      case '--seed0':
        args.seed0 = positiveInt(next(i, arg), arg, 0)
        i++
        break
      case '--tasks':
        args.tasksFile = next(i, arg)
        i++
        break
      case '--param': {
        const pair = next(i, arg)
        i++
        const eq = pair.indexOf('=')
        if (eq <= 0) throw new DistJobError(`--param expects k=v (got ${pair})`)
        args.params[pair.slice(0, eq)] = pair.slice(eq + 1)
        break
      }
      case '--include':
        args.includes.push(next(i, arg))
        i++
        break
      case '--include-code':
        args.includeCode.push(next(i, arg))
        i++
        break
      case '--out':
        args.out = next(i, arg)
        i++
        break
      case '--nodes-config':
        args.nodesConfig = next(i, arg)
        i++
        break
      case '--node':
        args.onlyNodes.push(next(i, arg))
        i++
        break
      case '--nodes':
        for (const name of next(i, arg)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean))
          args.onlyNodes.push(name)
        i++
        break
      case '--workers':
        args.workers = positiveInt(next(i, arg), arg, 1)
        i++
        break
      case '--inflight':
        args.inflight = positiveInt(next(i, arg), arg, 1)
        i++
        break
      case '--fresh-every':
        args.freshEvery = positiveInt(next(i, arg), arg, 0)
        i++
        break
      case '--local-slots':
        args.localSlots = positiveInt(next(i, arg), arg, 0)
        i++
        break
      case '--task-timeout-ms':
        args.taskTimeoutMs = positiveInt(next(i, arg), arg, 1000)
        i++
        break
      case '--wait-ms':
        args.waitMs = positiveInt(next(i, arg), arg, 0)
        i++
        break
      case '--resume':
        args.resume = true
        break
      case '--wait-training':
        args.waitTraining = true
        break
      case '--dry-run':
        args.dryRun = true
        break
      case '--help':
      case '-h':
        args.help = true
        break
      default:
        throw new DistJobError(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  if (args.help) return args
  if (!args.entry) throw new DistJobError('--entry is required')
  if (args.games > 0 && args.tasksFile)
    throw new DistJobError('use either --games or --tasks, not both')
  if (args.games <= 0 && !args.tasksFile)
    throw new DistJobError('one of --games (>0) or --tasks is required')
  if (args.inflight === 0) args.inflight = Math.max(1, args.workers * 2)
  if (!args.dryRun && !args.out) throw new DistJobError('--out is required (or use --dry-run)')
  return args
}

export function usage(): string {
  return (
    'usage: bun tools/sim/dist-job.ts --entry <repo-rel.ts> ' +
    '(--games N | --tasks <jsonl>) [--seed0 S] [--param k=v]…\n' +
    '       [--include <file>]… [--include-code <file>]… --out <jsonl>\n' +
    '       [--nodes-config <json>] [--nodes a,b | --node <id>]… [--workers N] [--inflight N] [--fresh-every N]\n' +
    '       [--local-slots N] [--wait-training] [--resume] [--dry-run] [--task-timeout-ms N] [--wait-ms N]\n' +
    `\n>${AB_CLUSTER_THRESHOLD} games require a reachable node with jobSupport; no local fallback.`
  )
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function readJson(file: string): unknown {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    throw new DistJobError(`cannot read ${file}: ${errorText(e)}`, 2)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (e) {
    throw new DistJobError(`${file} is not valid JSON: ${errorText(e)}`, 2)
  }
}

/** 读 rl-config 的 nodes；只保留 enabled（缺省 true）与 `--node` 选择。 */
export function readNodeConfig(file: string, only: readonly string[] = []): DistJobNode[] {
  const parsed = readJson(file)
  const rawNodes =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { nodes?: unknown }).nodes)
      ? ((parsed as { nodes: unknown[] }).nodes as unknown[])
      : null
  if (!rawNodes) throw new DistJobError(`${file}: missing nodes[]`, 2)
  const nodes: DistJobNode[] = []
  for (const raw of rawNodes) {
    if (raw === null || typeof raw !== 'object') continue
    const obj = raw as Record<string, unknown>
    if (typeof obj.id !== 'string' || typeof obj.url !== 'string') continue
    if (obj.enabled === false) continue
    nodes.push({
      id: obj.id,
      url: obj.url.replace(/\/+$/, ''),
      authKey: typeof obj.authKey === 'string' ? obj.authKey : '',
      enabled: true,
      concurrency:
        typeof obj.concurrency === 'number' && obj.concurrency > 0 ? obj.concurrency : undefined,
    })
  }
  if (only.length === 0) return nodes
  const wanted = new Set(only)
  const selected = nodes.filter((node) => wanted.has(node.id))
  for (const id of wanted)
    if (!selected.some((node) => node.id === id))
      throw new DistJobError(`--node ${id}: not found/enabled in ${file}`, 2)
  return selected
}

function taskFromJsonl(file: string, params: Record<string, string>): AbTask[] {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    throw new DistJobError(`cannot read --tasks ${file}: ${errorText(e)}`, 2)
  }
  const tasks: AbTask[] = []
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch (e) {
      throw new DistJobError(`${file}:${index + 1}: invalid JSON (${errorText(e)})`, 2)
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new DistJobError(`${file}:${index + 1}: task must be an object`, 2)
    const obj = parsed as Record<string, unknown>
    const id = typeof obj.id === 'number' ? obj.id : tasks.length
    tasks.push({
      id,
      game: typeof obj.game === 'number' ? obj.game : id,
      seed: obj.seed as number,
      ...(typeof obj.stage === 'number' ? { stage: obj.stage } : {}),
      params: {
        ...params,
        ...(obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
          ? (obj.params as Record<string, string>)
          : {}),
      },
    })
  }
  return tasks
}

function authHeaders(node: DistJobNode): Record<string, string> {
  return node.authKey ? { authorization: `Bearer ${node.authKey}` } : {}
}

async function timedFetch(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  ;(timer as ReturnType<typeof setTimeout>).unref?.()
  try {
    return await doFetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

interface ProbedNode {
  node: DistJobNode
  ping: NodePing | null
  usable: boolean
  /** 可参与 `clusterAvailable`：非 self + jobSupport + 可达 + 磁盘/权限预检。 */
  cluster: boolean
}

async function probeNode(node: DistJobNode, doFetch: typeof fetch): Promise<ProbedNode> {
  try {
    const res = await timedFetch(
      doFetch,
      `${node.url}/v1/ping`,
      { headers: authHeaders(node) },
      PING_TIMEOUT_MS,
    )
    if (!res.ok) return { node, ping: null, usable: false, cluster: false }
    const ping = (await res.json()) as NodePing
    const jobSupport = ping.jobSupport === true
    const workers = typeof ping.workers === 'number' ? ping.workers : 0
    const diskOk = ping.diskLevel !== 'critical'
    const usable = jobSupport && workers > 0 && diskOk
    // self 节点算「本机」：可用于 ≤100 的作业，但不构成 >100 的集群预检。
    return { node, ping, usable, cluster: usable && node.id !== 'self' }
  } catch {
    return { node, ping: null, usable: false, cluster: false }
  }
}

interface DispatchDeps {
  doFetch: typeof fetch
  log: (line: string) => void
  err: (line: string) => void
  sleep: (ms: number) => Promise<void>
  now: () => number
}

interface TaskRow {
  id: number
  ok: boolean
  error?: string
  backend?: AdhocBackend
  [key: string]: unknown
}

/** 结果行后端契约：入口必须自报实际推理后端；缺席/非法值记 unknown，CLI 不猜。 */
export type AdhocBackend = 'native' | 'wasm' | 'ts' | 'unknown'

const ADHOC_BACKENDS = new Set<AdhocBackend>(['native', 'wasm', 'ts'])

/**
 * `runOne` 结果对象可带 `backend`（首选）或历史导出器的 `feat`；两者都必须是
 * native/wasm/ts。缺失/其它值 ⇒ unknown。跨后端逐字节比较前先看这一列。
 */
export function backendOfResult(value: unknown): AdhocBackend {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown'
  const obj = value as Record<string, unknown>
  const raw = obj.backend ?? obj.feat
  return typeof raw === 'string' && ADHOC_BACKENDS.has(raw as AdhocBackend)
    ? (raw as AdhocBackend)
    : 'unknown'
}

async function submitAndPoll(
  node: DistJobNode,
  jobId: string,
  task: AbTask,
  deps: DispatchDeps,
  taskTimeoutMs: number,
  waitMs: number,
): Promise<TaskRow | 'retry' | 'node-fail'> {
  const started = deps.now()
  const deadline = started + taskTimeoutMs
  const waitUntil = started + waitMs
  for (;;) {
    let res: Response
    try {
      res = await timedFetch(
        deps.doFetch,
        `${node.url}/v1/job/task`,
        {
          method: 'POST',
          headers: { ...authHeaders(node), 'content-type': 'application/json' },
          body: JSON.stringify({ jobId, task }),
        },
        REQUEST_TIMEOUT_MS,
      )
    } catch {
      return 'node-fail'
    }
    if (res.status === 429) {
      if (deps.now() >= waitUntil) return 'retry'
      await deps.sleep(1_000)
      continue
    }
    if (!res.ok) return 'node-fail'
    const accepted = (await res.json()) as { token?: unknown }
    if (typeof accepted.token !== 'string') return 'node-fail'
    const token = accepted.token
    for (;;) {
      if (deps.now() > deadline) {
        // 节点级超时：排除该节点并把本任务回队；真正较慢的任务由 --task-timeout-ms 决定。
        deps.err(`[dist-job] node ${node.id} task timeout after ${taskTimeoutMs}ms; excluding node`)
        return 'node-fail'
      }
      let poll: Response
      try {
        poll = await timedFetch(
          deps.doFetch,
          `${node.url}/v1/job/result?jobId=${encodeURIComponent(jobId)}&token=${encodeURIComponent(token)}`,
          { headers: authHeaders(node) },
          REQUEST_TIMEOUT_MS,
        )
      } catch {
        return 'node-fail'
      }
      if (poll.status === 202) {
        await deps.sleep(POLL_INTERVAL_MS)
        continue
      }
      if (!poll.ok) return 'node-fail'
      const body = (await poll.json()) as {
        id?: unknown
        ok?: unknown
        result?: unknown
        error?: unknown
        elapsedMs?: unknown
      }
      const id = typeof body.id === 'number' ? body.id : task.id
      const elapsedMs = typeof body.elapsedMs === 'number' ? body.elapsedMs : deps.now() - started
      if (body.ok === true) {
        const value = body.result
        const base =
          value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : { value }
        return {
          ...base,
          id,
          ok: true,
          node: node.id,
          elapsedMs,
          backend: backendOfResult(value),
        }
      }
      return {
        id,
        ok: false,
        error: typeof body.error === 'string' ? body.error : 'task failed',
        node: node.id,
        elapsedMs,
      }
    }
  }
}

function ensureParent(file: string): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true })
}

function readResume(file: string, expected: ResultMeta): { skip: Set<number>; rows: TaskRow[] } {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { skip: new Set(), rows: [] }
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length === 0) return { skip: new Set(), rows: [] }
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(lines[0]!) as Record<string, unknown>
  } catch {
    throw new DistJobError('--resume: first line of --out is not valid JSON', 2)
  }
  if (meta.__meta !== true)
    throw new DistJobError('--resume: existing --out has no meta line; refuse to resume', 2)
  assertResumeMeta(meta as Partial<ResultMeta>, expected)
  const rows = lines.slice(1).map((line, index) => {
    try {
      return JSON.parse(line) as TaskRow
    } catch {
      throw new DistJobError(`--resume: row ${index + 1} is not valid JSON`, 2)
    }
  })
  return {
    skip: new Set(resumeSkipIds(rows, { bundleHash: expected.bundleHash })),
    rows,
  }
}

/** 本机 fallback 也走节点同款 `sim-job-serve --once`，保证 workDir/env/入口契约一致。 */
async function runLocalOnce(
  root: string,
  entry: string,
  jobId: string,
  task: AbTask,
  timeoutMs: number,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const proc = Bun.spawnSync(
    [process.execPath, path.join(root, 'tools', 'sim', 'sim-job-serve.ts'), '--once'],
    {
      cwd: root,
      env: { ...process.env, SIM_JOB_ENTRY: entry, SIM_JOB_ID: jobId },
      // Windows：隐藏本地 worker 的控制台窗口（与 task-run 一致）。
      windowsHide: true,
      stdin: Buffer.from(JSON.stringify({ task }) + '\n'),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: Math.max(1, timeoutMs),
    },
  )
  const out = proc.stdout.toString()
  const line = out.split('\n').find((l) => l.startsWith('__JOB_RESULT__ '))
  if (!line)
    return {
      ok: false,
      error:
        `local worker produced no result (exit=${proc.exitCode})` +
        (proc.stderr.toString() ? `: ${proc.stderr.toString().slice(-600)}` : ''),
    }
  try {
    const payload = JSON.parse(line.slice('__JOB_RESULT__ '.length)) as {
      ok?: boolean
      result?: unknown
      error?: unknown
    }
    if (payload.ok) return { ok: true, result: payload.result }
    return {
      ok: false,
      error: typeof payload.error === 'string' ? payload.error : 'local task failed',
    }
  } catch (e) {
    return { ok: false, error: `bad local result: ${errorText(e)}` }
  }
}

function prepareLocalRoot(
  files: readonly CodeBundleFile[],
  repoRoot: string,
  jobId: string,
): string {
  const root = path.resolve(repoRoot, 'tmp', 'dist-job', `local-${jobId}`, 'root')
  fs.mkdirSync(root, { recursive: true })
  for (const file of files) {
    const abs = path.resolve(root, file.path)
    if (!abs.startsWith(root + path.sep))
      throw new DistJobError(`local bundle path escapes root: ${file.path}`, 2)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, file.content)
  }
  return root
}

export async function main(
  argv: readonly string[],
  overrides: Partial<DistJobDeps> = {},
): Promise<number> {
  const deps: DistJobDeps = { repoRoot: REPO_ROOT, ...overrides }
  const doFetch = deps.fetch ?? fetch
  const log = deps.log ?? ((line: string) => process.stderr.write(line + '\n'))
  const err = deps.err ?? ((line: string) => process.stderr.write(line + '\n'))
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? defaultSleep
  const cwd = deps.cwd ?? process.cwd()
  const repoRoot = path.resolve(deps.repoRoot)

  let args: DistJobArgs
  try {
    args = parseDistJobArgs(argv)
  } catch (e) {
    err(e instanceof Error ? e.message : String(e))
    return 2
  }
  if (args.help) {
    log(usage())
    return 0
  }

  try {
    const tasks =
      args.tasksFile !== null
        ? taskFromJsonl(path.resolve(cwd, args.tasksFile), args.params)
        : generateTasks(args.games, args.seed0, args.params)
    validateTasks(tasks)
    const total = tasks.length
    if (total === 0) throw new DistJobError('no tasks to run', 2)

    const nodes = readNodeConfig(path.resolve(cwd, args.nodesConfig), args.onlyNodes)
    const probed = await Promise.all(nodes.map((node) => probeNode(node, doFetch)))
    const clusterAvailable = probed.some((entry) => entry.cluster)
    const decision = assertAbScale({ total, clusterAvailable })
    log(
      `[dist-job] ${decision.reason}${total <= AB_CLUSTER_THRESHOLD ? ' (scale=sentinel)' : ''} ` +
        `clusterAvailable=${clusterAvailable}`,
    )

    const files = assembleBundleFiles({
      entry: args.entry,
      repoRoot,
      includes: args.includes,
      includeCode: args.includeCode,
    })
    const encoded = encodeBundle(files)
    const rawBytes = files.reduce((sum, file) => sum + file.content.length, 0)
    if (
      encoded.bytes > DEV_BUNDLE_LIMITS.maxCompressedBytes ||
      rawBytes > DEV_BUNDLE_LIMITS.maxDecompressedBytes
    )
      throw new DistJobError(
        `bundle too large: ${(encoded.bytes / 1048576).toFixed(2)}MB gzip / ` +
          `${(rawBytes / 1048576).toFixed(2)}MB raw; node limit is ` +
          `${DEV_BUNDLE_LIMITS.maxCompressedBytes / 1048576}MB / ` +
          `${DEV_BUNDLE_LIMITS.maxDecompressedBytes / 1048576}MB. ` +
          'Trim --include or the baseline.',
        2,
      )
    const bundleHash = encoded.codeHash
    const jobId = jobIdFor(bundleHash, args.entry, tasks, args.params)
    const expected: ResultMeta = { jobId, bundleHash, entry: args.entry, params: args.params }
    log(
      `[dist-job] bundle ${bundleHash.slice(0, 16)}… files=${encoded.entries} ` +
        `bytes=${encoded.bytes} jobId=${jobId}`,
    )

    if (args.dryRun) {
      log(`[dist-job] dry-run: ${total} task(s); no bundle pushed`)
      return 0
    }

    const out = args.out!
    let skip = new Set<number>()
    let resumedRows: TaskRow[] = []
    if (args.resume) {
      const resumed = readResume(path.resolve(cwd, out), expected)
      skip = resumed.skip
      resumedRows = resumed.rows
      log(
        `[dist-job] resume: ${skip.size}/${total} task(s) already ok (${resumed.rows.length} rows)`,
      )
    } else if (fs.existsSync(path.resolve(cwd, out))) {
      throw new DistJobError(`${out} exists; use --resume (same bundle) or a new --out`, 2)
    }

    ensureParent(path.resolve(cwd, out))
    const outPath = path.resolve(cwd, out)
    if (!args.resume || !fs.existsSync(outPath)) {
      fs.writeFileSync(
        outPath,
        JSON.stringify({ __meta: true, v: 1, ...expected, tasks: total }) + '\n',
      )
    }

    const pending = tasks.filter((task) => !skip.has(task.id))
    const dispatchDeps: DispatchDeps = { doFetch, log, err, sleep, now }
    const queue = [...pending]
    const rows: TaskRow[] = []
    const startedAt = now()
    const doneByNode = new Map<string, number>()
    const failedByNode = new Map<string, number>()
    const writeRow = (row: TaskRow): void => {
      const stamped = {
        ...row,
        jobId,
        bundleHash,
        entry: args.entry,
        // 保留键最后盖：入口返回的同名字段不得伪造后端。
        backend: backendOfResult(row),
      }
      fs.appendFileSync(outPath, JSON.stringify(stamped) + '\n')
      rows.push(stamped)
      const node = typeof row.node === 'string' ? row.node : '?'
      doneByNode.set(node, (doneByNode.get(node) ?? 0) + 1)
      if (row.ok !== true) failedByNode.set(node, (failedByNode.get(node) ?? 0) + 1)
    }
    // §6.3：每 2s 一行；ETA 只在已有完成行且未结束时给出。
    const progressTimer = setInterval(() => {
      const done = rows.length
      const elapsedSec = Math.max(0.001, (now() - startedAt) / 1000)
      const etaSec = done > 0 ? (elapsedSec / done) * Math.max(0, pending.length - done) : null
      const nodes = [...doneByNode.entries()].map(([id, n]) => `${id}:${n}`).join(',') || '-'
      err(
        `[dist-job] ${done}/${pending.length} done, nodes=${nodes}, queued=${queue.length}, ` +
          `failed=${[...failedByNode.values()].reduce((a, b) => a + b, 0)}` +
          (etaSec === null ? '' : `, eta=${Math.ceil(etaSec)}s`),
      )
    }, 2_000)
    ;(progressTimer as ReturnType<typeof setInterval>).unref?.()

    const usable = probed.filter((entry) => entry.usable)
    const active: Array<{ entry: ProbedNode; failed: boolean }> = []
    for (const entry of usable) {
      try {
        const probe = await timedFetch(
          doFetch,
          `${entry.node.url}/v1/bundle?sha=${bundleHash}`,
          { headers: authHeaders(entry.node) },
          REQUEST_TIMEOUT_MS,
        )
        let cached = false
        if (probe.ok) {
          const body = (await probe.json()) as { cached?: unknown }
          cached = body.cached === true
        }
        if (!cached) {
          const upload = await timedFetch(
            doFetch,
            `${entry.node.url}/v1/bundle?sha=${bundleHash}`,
            {
              method: 'POST',
              headers: { ...authHeaders(entry.node), 'content-type': 'application/gzip' },
              // 复制进新的 ArrayBuffer：`Uint8Array<ArrayBufferLike>` 不满足 BodyInit 泛型。
              body: new Uint8Array(encoded.raw),
            },
            60_000,
          )
          if (!upload.ok)
            throw new DistJobError(`bundle upload failed on ${entry.node.id}: ${upload.status}`, 1)
        }
        const created = await timedFetch(
          doFetch,
          `${entry.node.url}/v1/job`,
          {
            method: 'POST',
            headers: { ...authHeaders(entry.node), 'content-type': 'application/json' },
            body: JSON.stringify({
              jobId,
              bundleHash,
              entry: args.entry,
              workers: Math.min(args.workers, entry.node.concurrency ?? args.workers),
              freshEvery: args.freshEvery,
            }),
          },
          REQUEST_TIMEOUT_MS,
        )
        if (!created.ok) {
          const detail = await created.text().catch(() => '')
          throw new DistJobError(
            `job create failed on ${entry.node.id}: ${created.status} ${detail.slice(0, 300)}`,
            1,
          )
        }
        active.push({ entry, failed: false })
        log(`[dist-job] node ${entry.node.id}: bundle ${cached ? 'cached' : 'pushed'}, job ready`)
      } catch (e) {
        err(`[dist-job] node ${entry.node.id} unavailable: ${errorText(e)}`)
      }
    }

    const runNode = async (state: (typeof active)[number]): Promise<void> => {
      while (queue.length > 0 && !state.failed) {
        const task = queue.shift()!
        const result = await submitAndPoll(
          state.entry.node,
          jobId,
          task,
          dispatchDeps,
          args.taskTimeoutMs,
          args.waitMs,
        )
        if (result === 'retry') {
          queue.unshift(task)
          await sleep(2_000)
          continue
        }
        if (result === 'node-fail') {
          state.failed = true
          queue.unshift(task)
          err(`[dist-job] node ${state.entry.node.id} failed; requeueing remaining tasks`)
          return
        }
        writeRow(result)
      }
    }

    while (queue.length > 0 && active.some((state) => !state.failed)) {
      const live = active.filter((state) => !state.failed)
      await Promise.all(
        live.flatMap((state) => Array.from({ length: args.inflight }, () => runNode(state))),
      )
    }

    let localUsed = false
    if (queue.length > 0) {
      if (total > AB_CLUSTER_THRESHOLD)
        throw new DistJobError(
          `all nodes failed with ${queue.length} task(s) outstanding; ` +
            `>${AB_CLUSTER_THRESHOLD} games never fall back to local. ` +
            'Keep --out and rerun with --resume when the cluster is back.',
          1,
        )
      if (args.localSlots > 0) {
        localUsed = true
        const root = prepareLocalRoot(files, repoRoot, jobId)
        const workDir = path.resolve(repoRoot, 'tmp', 'dist-job', `local-${jobId}`, 'work')
        fs.mkdirSync(workDir, { recursive: true })
        if (args.waitTraining && !deps.isTrainingBusy)
          throw new DistJobError(
            '--wait-training requires a local training probe (deps.isTrainingBusy); ' +
              'none is wired in this CLI build',
            2,
          )
        const waitForTraining = async (): Promise<void> => {
          if (!args.waitTraining || !deps.isTrainingBusy) return
          const deadline = now() + args.waitMs
          while (deps.isTrainingBusy()) {
            if (now() > deadline)
              throw new DistJobError(
                `local fallback waiting for training >${args.waitMs}ms; rerun with --wait-ms or wait`,
                1,
              )
            log('[dist-job] local fallback waiting for training to finish')
            await sleep(5_000)
          }
        }
        await waitForTraining()
        const slots = Math.max(
          1,
          Math.min(args.localSlots, deps.cores ?? physicalCores(), queue.length),
        )
        log(`[dist-job] local fallback: ${queue.length} task(s), ${slots} slot(s)`)
        await Promise.all(
          Array.from({ length: slots }, async () => {
            while (queue.length > 0) {
              const task = queue.shift()!
              const started = now()
              let row: TaskRow
              try {
                await waitForTraining()
                const outcome = await runLocalOnce(
                  root,
                  args.entry,
                  jobId,
                  { ...task, params: { ...task.params }, workDir } as AbTask,
                  args.taskTimeoutMs,
                )
                if (!outcome.ok) {
                  row = {
                    id: task.id,
                    ok: false,
                    error: outcome.error,
                    node: 'local',
                    elapsedMs: now() - started,
                  }
                } else {
                  const value = outcome.result
                  const base =
                    value && typeof value === 'object' && !Array.isArray(value)
                      ? (value as Record<string, unknown>)
                      : { value }
                  row = {
                    ...base,
                    id: task.id,
                    ok: true,
                    node: 'local',
                    elapsedMs: now() - started,
                    backend: backendOfResult(value),
                  }
                }
              } catch (e) {
                row = {
                  id: task.id,
                  ok: false,
                  error: e instanceof Error ? e.message : String(e),
                  node: 'local',
                  elapsedMs: now() - started,
                }
              }
              writeRow(row)
            }
          }),
        )
      }
    }

    // 完成顺序随机（多节点/多在飞）⇒ 落盘按 id 排序；resume 的旧行一并去重（同 id 优先成功）。
    if (rows.length > 0) {
      const byId = new Map<number, TaskRow>()
      for (const row of [...resumedRows, ...rows]) {
        const prev = byId.get(row.id)
        if (!prev || row.ok || !prev.ok) byId.set(row.id, row)
      }
      const sorted = [...byId.values()].sort((a, b) => a.id - b.id)
      fs.writeFileSync(
        outPath,
        JSON.stringify({ __meta: true, v: 1, ...expected, tasks: total }) +
          '\n' +
          sorted.map((row) => JSON.stringify(row)).join('\n') +
          (sorted.length > 0 ? '\n' : ''),
      )
    }

    clearInterval(progressTimer)
    const failed = rows.filter((row) => row.ok !== true).length
    const nodeSummary = [...doneByNode.entries()]
      .map(([id, n]) => `${id}:${n}${failedByNode.get(id) ? `(fail=${failedByNode.get(id)})` : ''}`)
      .join(', ')
    const paramSummary = new Map<string, number>()
    for (const task of tasks)
      for (const key of Object.keys(task.params)) {
        const value = task.params[key]!
        const bucket = `${key}=${value}`
        paramSummary.set(bucket, (paramSummary.get(bucket) ?? 0) + 1)
      }
    err(
      `[dist-job] done ${rows.length}/${pending.length} ok=${rows.length - failed} fail=${failed}` +
        (localUsed ? ' (local fallback used)' : '') +
        (rows.length < pending.length ? ` missing=${pending.length - rows.length}` : '') +
        (nodeSummary ? ` by-node=${nodeSummary}` : '') +
        (paramSummary.size
          ? ` by-param=${[...paramSummary].map(([k, n]) => `${k}:${n}`).join(',')}`
          : ''),
    )
    return failed > 0 || rows.length < pending.length ? 1 : 0
  } catch (e) {
    if (e instanceof AbPolicyError) {
      err(`[dist-job] ${e.code}: ${e.message}`)
      return 2
    }
    if (e instanceof CodeBundleError) {
      err(`[dist-job] bundle: ${e.code}: ${e.message}${e.path ? ` (${e.path})` : ''}`)
      return 2
    }
    err(`[dist-job] ${e instanceof Error ? e.message : String(e)}`)
    return e instanceof DistJobError ? e.exitCode : 1
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)))
}

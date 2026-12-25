/**
 * ab-policy.ts — ad-hoc 仿真的纯策略：规模闸门、任务生成、jobId、resume/合并键。
 *
 * 这里不碰 HTTP/文件系统，所有 CLI 与服务端共用同一套判据：
 *   - `>100` 局必须集群；`clusterAvailable` 由打包前的预检（非 self + jobSupport + 可达 +
 *     磁盘/权限）决定，bundle 推送失败是后续独立失败路径；
 *   - `--resume` 必须绑定 bundleHash/entry/params，不能跨代码/数据改动续跑（AGENTS §15.5）；
 *   - 两个臂各自 id 0..N 时，合并键必须带 jobId（或 arm），否则同一 JSONL 会撞 id。
 */
export const AB_CLUSTER_THRESHOLD = 100

export type AbPolicyErrorCode = 'ab-scale' | 'ab-task' | 'ab-resume' | 'ab-meta'

export class AbPolicyError extends Error {
  readonly code: AbPolicyErrorCode

  constructor(code: AbPolicyErrorCode, message: string) {
    super(message)
    this.name = 'AbPolicyError'
    this.code = code
  }
}

export interface AbScaleInput {
  total: number
  /** 打包前预检：至少一个非 self、jobSupport、可达、磁盘/权限预检通过的远端节点。 */
  clusterAvailable: boolean
}

export interface AbScaleDecision {
  total: number
  clusterRequired: boolean
  localAllowed: boolean
  reason: string
}

/** 纯决策：不抛错，供 `--dry-run`/测试直接读。 */
export function abScaleDecision(input: AbScaleInput): AbScaleDecision {
  const total = input.total
  if (!Number.isInteger(total) || total < 0)
    throw new AbPolicyError('ab-scale', `total must be a non-negative integer (got ${total})`)
  const clusterRequired = total > AB_CLUSTER_THRESHOLD
  return {
    total,
    clusterRequired,
    localAllowed: !clusterRequired,
    reason: clusterRequired
      ? `本轮 ${total} 局 > ${AB_CLUSTER_THRESHOLD}：必须集群`
      : `本轮 ${total} 局 ≤ ${AB_CLUSTER_THRESHOLD}：允许本机/集群`,
  }
}

/**
 * 硬门：`>100` 且预检无集群 ⇒ 抛 `AbPolicyError('ab-scale')`（CLI 应 exit 2）。
 * `>100` 且集群可用时也不允许本机兜底（`localAllowed=false`）。
 */
export function assertAbScale(input: AbScaleInput): AbScaleDecision {
  const decision = abScaleDecision(input)
  if (decision.clusterRequired && !input.clusterAvailable)
    throw new AbPolicyError(
      'ab-scale',
      `${decision.reason}；预检没有可用节点。先配置可用 nodes，或把规模降到 ≤${AB_CLUSTER_THRESHOLD}。`,
    )
  return decision
}

export interface AbTask {
  /** 协调器分配；一个 job 内唯一。 */
  id: number
  /** 第几局（0-based）。 */
  game: number
  /** 本局唯一种子；入口只能走它。 */
  seed: number
  /** 可选关卡序号；缺省由入口从 game 推。 */
  stage?: number
  /** `--param k=v`。 */
  params: Record<string, string>
}

function assertSafeInt(value: number, name: string, min = 0): void {
  if (!Number.isInteger(value) || value < min || !Number.isSafeInteger(value))
    throw new AbPolicyError('ab-task', `${name} must be a safe integer >= ${min} (got ${value})`)
}

function assertParams(params: Record<string, string>, where: string): void {
  if (params === null || typeof params !== 'object' || Array.isArray(params))
    throw new AbPolicyError('ab-task', `${where}: params must be an object`)
  for (const [key, value] of Object.entries(params)) {
    if (!key || typeof value !== 'string')
      throw new AbPolicyError('ab-task', `${where}: params must be string→string`)
  }
}

/** 默认任务集：`{id:g, game:g, seed:seed0+g}`；`stage` 留给入口算。 */
export function generateTasks(
  games: number,
  seed0: number,
  params: Record<string, string> = {},
): AbTask[] {
  assertSafeInt(games, 'games')
  assertSafeInt(seed0, 'seed0')
  assertParams(params, 'generateTasks')
  const tasks: AbTask[] = []
  for (let g = 0; g < games; g++) {
    const seed = seed0 + g
    assertSafeInt(seed, `seed0+${g}`)
    tasks.push({ id: g, game: g, seed, params: { ...params } })
  }
  return tasks
}

/** 唯一 id / 数值域校验；重复 id 在启动前失败，不把重复行写进结果。 */
export function validateTasks(tasks: readonly AbTask[]): void {
  if (!Array.isArray(tasks)) throw new AbPolicyError('ab-task', 'tasks must be an array')
  const seen = new Set<number>()
  for (const task of tasks) {
    assertSafeInt(task.id, 'task.id')
    assertSafeInt(task.game, 'task.game')
    assertSafeInt(task.seed, 'task.seed')
    if (task.stage !== undefined) assertSafeInt(task.stage, 'task.stage')
    assertParams(task.params, `task ${task.id}`)
    if (seen.has(task.id)) throw new AbPolicyError('ab-task', `duplicate task id ${task.id}`)
    seen.add(task.id)
  }
}

function stableParams(params: Record<string, string>): Array<[string, string]> {
  return Object.keys(params)
    .sort()
    .map((key) => [key, params[key]!] as [string, string])
}

function stableTask(task: AbTask): Record<string, unknown> {
  return {
    id: task.id,
    game: task.game,
    seed: task.seed,
    stage: task.stage ?? null,
    params: stableParams(task.params),
  }
}

function sha256Hex(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex')
}

/**
 * `jobId = bundleHash[:16] + '-' + sha256(entry + canonical tasks + params)[:16]`。
 * tasks 按 id 排序后参与 hash ⇒ 输入行顺序不影响身份。
 */
export function jobIdFor(
  bundleHash: string,
  entry: string,
  tasks: readonly AbTask[],
  params: Record<string, string> = {},
): string {
  if (!/^[0-9a-f]{64}$/.test(bundleHash))
    throw new AbPolicyError('ab-task', 'bundleHash must be 64 lowercase hex')
  if (!entry) throw new AbPolicyError('ab-task', 'entry must be non-empty')
  assertParams(params, 'jobIdFor')
  const sorted = [...tasks].sort((a, b) => a.id - b.id)
  validateTasks(sorted)
  const payload = JSON.stringify({
    entry,
    params: stableParams(params),
    tasks: sorted.map(stableTask),
  })
  return `${bundleHash.slice(0, 16)}-${sha256Hex(payload).slice(0, 16)}`
}

export interface ResultMeta {
  jobId: string
  bundleHash: string
  entry: string
  params: Record<string, string>
}

function sameParams(a: Record<string, string>, b: Record<string, string>): boolean {
  const left = stableParams(a)
  const right = stableParams(b)
  return JSON.stringify(left) === JSON.stringify(right)
}

/**
 * resume 前的 meta 对账：旧文件没有 meta、或任何身份字段变了 ⇒ 拒绝。
 * 这不是“可选优化”：跨代码/数据改动复用 `--out` 会把两代结果混成一份读数。
 */
export function assertResumeMeta(
  meta: Partial<ResultMeta> | undefined,
  expected: ResultMeta,
): void {
  if (!meta)
    throw new AbPolicyError('ab-resume', 'existing --out has no meta line; refuse to resume')
  for (const key of ['jobId', 'bundleHash', 'entry'] as const) {
    if (meta[key] !== expected[key])
      throw new AbPolicyError(
        'ab-resume',
        `resume mismatch on ${key}: existing=${String(meta[key])} expected=${expected[key]}`,
      )
  }
  if (!sameParams(meta.params ?? {}, expected.params))
    throw new AbPolicyError('ab-resume', 'resume mismatch on params')
}

export interface ResultRow {
  id: number
  ok?: boolean
  error?: unknown
  jobId?: string
  bundleHash?: string
}

/**
 * 只跳过**成功**行；失败行/坏行重新入队。Resume 的 meta 已由 `assertResumeMeta` 对账，
 * 这里再防一手“同一文件里混了别的 bundle 的行”。
 */
export function resumeSkipIds(
  rows: readonly ResultRow[],
  expected: Pick<ResultMeta, 'bundleHash'>,
): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  for (const row of rows) {
    if (!Number.isInteger(row.id) || row.id < 0)
      throw new AbPolicyError('ab-resume', `invalid result row id ${row.id}`)
    if (row.bundleHash && row.bundleHash !== expected.bundleHash)
      throw new AbPolicyError(
        'ab-resume',
        `row ${row.id} belongs to bundle ${row.bundleHash}, expected ${expected.bundleHash}`,
      )
    // 只有“确证成功”的行可跳过；缺 ok / ok=false / 带 error 都必须重跑。
    if (row.ok !== true || row.error !== undefined) continue
    if (seen.has(row.id))
      throw new AbPolicyError('ab-resume', `duplicate result id ${row.id} in --out`)
    seen.add(row.id)
    out.push(row.id)
  }
  return out.sort((a, b) => a - b)
}

/** A/B 合并键：两个臂各自 id 0..N 时必须带 jobId（或 arm），不能裸 id。 */
export function resultKey(row: {
  id: number
  jobId?: string
  params?: Record<string, string>
}): string {
  const arm = row.jobId ?? row.params?.arm ?? row.params?.job ?? ''
  return `${arm}:${row.id}`
}

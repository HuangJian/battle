/**
 * 节点状态载荷契约（W2b）：`/v1/ping` 与 `/v1/status` 的共享基础字段、能力位单表。
 *
 * 纪律：
 *  - 基础字段只在这里拼一次；两路由各自追加差异字段。
 *  - 能力位只在 `/v1/ping`（`*Support`）；`/v1/status` 的字段集不得混入能力位。
 *  - `inflight` 两处形状不同（ping=数量，status=数组），不强行共用。
 *  - 磁盘五字段由调用方传入的同一份 `diskReport()` 结果展开，保证同源同拍。
 */

import type { AdmissionCounters } from '../admission-queue'
import type { OutputWindow } from '../output-window'

/** 能力位唯一表：新增能力只改这里，ping 自动带上。 */
export const CAPABILITIES = Object.freeze({
  evalSupport: true,
  stageJsonSupport: true,
  decisionEventsSupport: true,
  decisionKSupport: true,
  targetModeSupport: true,
  optionLowRolloutSupport: true,
  optionLowGateSupport: true,
  optionLowAlphaSupport: true,
  skipSteelOnlyShotsSupport: true,
  breakBricksOnPathSupport: true,
  suppressUselessFireSupport: true,
  suppressLeadMissFireSupport: true,
  openingConnectSupport: true,
  evalReplanSupport: true,
  replayCorpusSupport: true,
  bcSupport: true,
  bcV6Support: true,
  greedyRolloutSupport: true,
  cancelSupport: true,
} as const)

export type CapabilityKey = keyof typeof CAPABILITIES

/** 磁盘五字段（wire 契约；调用方用 `diskReport()` 单点产出）。 */
export interface DiskSnapshot {
  diskFreeMB: number | null
  diskLevel: 'ok' | 'warn' | 'critical' | null
  diskWarnMB: number
  diskFloorMB: number
  diskLevelSince: number | null
}

/** 两载荷共享的事实。路由每请求构造一次，避免各拼一遍。 */
export interface AgentFacts {
  pid: number
  bootId: string
  instanceGuard: string
  codeHash: string
  /** 当前执行代码来源（repo / dev 快照）。 */
  codeSource: 'repo' | 'dev'
  /** agent 启动时的代码 hash；切 dev 快照后仍指向 agent 本体。 */
  agentCodeHash: string
  bunVersion: string
  agentVersion: string
  cpus: number
  workers: number
  admission: AdmissionCounters & { active: number; waiting: number }
  rolloutEngine: string
  nodeVersion: string | null
  disk: DiskSnapshot
}

export interface PingSnapshot extends AgentFacts {
  /** ping 的 inflight 是数量（status 是数组，不同形状不强行共用）。 */
  inflight: number
  startedAt: number
  /** 本节点是否接受 ad-hoc 作业（`--allow-jobs`）；协调器据此选节点。 */
  jobSupport: boolean
  /** 作业可用槽位上限（`--job-max-workers`）。 */
  jobWorkers: number
  /** 本节点是否接受 dev 代码快照（`--dev-code`）；缺位 = 旧节点/未开启。 */
  devCodeSupport: boolean
}

/** status 的 inflight 元素（signal/cancel 仍随旧载荷透传，JSON 序列化会丢弃函数）。 */
export interface InflightWire {
  key: string
  stage: number
  seed: number
  startedAt: number
  cancelled: boolean
  elapsedSec: number
  [key: string]: unknown
}

/**
 * `/v1/status` wire 字段的唯一来源（W3a 自动对账）：dashboard 测试直接 import 本常量，
 * 不再各自维护第二份 37 键清单。新增/删除字段必须同时改 `StatusSnapshot` 与此表；
 * `satisfies` 挡住表中拼错/多出的键，下面的类型断言挡住接口新增却漏登记。
 */
export const STATUS_WIRE_KEYS = Object.freeze([
  'nodeId',
  'pid',
  'bootId',
  'instanceGuard',
  'codeHash',
  'codeSource',
  'agentCodeHash',
  'bunVersion',
  'agentVersion',
  'cpus',
  'workers',
  'admission',
  'rolloutEngine',
  'nodeVersion',
  'diskFreeMB',
  'diskLevel',
  'diskWarnMB',
  'diskFloorMB',
  'diskLevelSince',
  'uptimeSec',
  'persist',
  'persistPoolSize',
  'persistReady',
  'persistFailStreak',
  'persistStopped',
  'persistFloor',
  'persistIdleMs',
  'gamesDoneTotal',
  'gamesDoneByIter',
  'output',
  'outputLine',
  'codeGeneration',
  'codeRoot',
  'codeCache',
  'jobs',
  'trainingLeaseUntil',
  'inflight',
  'lastError',
  'recentFailed',
  'cacheHits',
  'cacheEvicted',
  'rejectedCount',
  'cancelledTotal',
  'resultCache',
] as const satisfies readonly (keyof StatusSnapshot | keyof DiskSnapshot)[])

/** 编译期门：接口里的键必须全部出现在 wire 表里（漏一个就报错）。
 *  `disk` 只是 buildStatus 的内部展开源，不作为 wire 键；它的五个字段是扁平展开的。 */
type MissingStatusWireKey = Exclude<
  Exclude<keyof StatusSnapshot, 'disk'> | keyof DiskSnapshot,
  (typeof STATUS_WIRE_KEYS)[number]
>
const _statusWireKeysExhaustive: MissingStatusWireKey extends never ? true : never = true
Boolean(_statusWireKeysExhaustive)

export interface StatusSnapshot extends AgentFacts {
  nodeId: string
  uptimeSec: number
  persist: boolean
  persistPoolSize: number
  persistReady: number
  persistFailStreak: number
  persistStopped: boolean
  persistFloor: number
  persistIdleMs: number
  gamesDoneTotal: number
  gamesDoneByIter: Record<string, number>
  output: OutputWindow
  outputLine: string
  /** 当前训练代码 generation/root（`POST /v1/code` 切换后递增）。 */
  codeGeneration: number
  codeRoot: string
  codeCache: { active: boolean; snapshots: number; bytes: number }
  /** ad-hoc 训练让路 lease（epoch ms；0 = 空闲）。 */
  trainingLeaseUntil: number
  /** ad-hoc 作业摘要（不暴露任务内容）。 */
  jobs: unknown[]
  inflight: InflightWire[]
  lastError: string
  recentFailed: number
  cacheHits: number
  cacheEvicted: number
  rejectedCount: number
  cancelledTotal: number
  resultCache: { items: number; bytes: number }
}

function baseFields(f: AgentFacts): Record<string, unknown> {
  return {
    pid: f.pid,
    bootId: f.bootId,
    instanceGuard: f.instanceGuard,
    codeHash: f.codeHash,
    codeSource: f.codeSource,
    agentCodeHash: f.agentCodeHash,
    bunVersion: f.bunVersion,
    agentVersion: f.agentVersion,
    cpus: f.cpus,
    workers: f.workers,
    admission: f.admission,
    rolloutEngine: f.rolloutEngine,
    nodeVersion: f.nodeVersion,
    ...f.disk,
  }
}

/** `/v1/ping`：存活/身份/基础事实 + 全部能力位。 */
export function buildPing(s: PingSnapshot): Record<string, unknown> {
  return {
    ok: true,
    inflight: s.inflight,
    ...baseFields(s),
    startedAt: s.startedAt,
    entry: 'sampler-agent',
    ...CAPABILITIES,
    // 运行期能力（随 `--allow-jobs` / `--dev-code` 变化，不能进 CAPABILITIES 常量表）。
    jobSupport: s.jobSupport,
    jobWorkers: s.jobWorkers,
    devCodeSupport: s.devCodeSupport,
  }
}

/** `/v1/status`：基础事实 + 池/计数器/产出窗口；**不**带能力位。 */
export function buildStatus(s: StatusSnapshot): Record<string, unknown> {
  return {
    nodeId: s.nodeId,
    ...baseFields(s),
    uptimeSec: s.uptimeSec,
    persist: s.persist,
    persistPoolSize: s.persistPoolSize,
    persistReady: s.persistReady,
    persistFailStreak: s.persistFailStreak,
    persistStopped: s.persistStopped,
    persistFloor: s.persistFloor,
    persistIdleMs: s.persistIdleMs,
    gamesDoneTotal: s.gamesDoneTotal,
    gamesDoneByIter: s.gamesDoneByIter,
    output: s.output,
    outputLine: s.outputLine,
    codeGeneration: s.codeGeneration,
    codeRoot: s.codeRoot,
    codeCache: s.codeCache,
    jobs: s.jobs,
    trainingLeaseUntil: s.trainingLeaseUntil,
    inflight: s.inflight,
    lastError: s.lastError,
    recentFailed: s.recentFailed,
    cacheHits: s.cacheHits,
    cacheEvicted: s.cacheEvicted,
    rejectedCount: s.rejectedCount,
    cancelledTotal: s.cancelledTotal,
    resultCache: s.resultCache,
  }
}

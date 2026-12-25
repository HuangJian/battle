import { describe, expect, it } from 'bun:test'
import {
  CAPABILITIES,
  STATUS_WIRE_KEYS,
  buildPing,
  buildStatus,
  type AgentFacts,
  type PingSnapshot,
  type StatusSnapshot,
} from '../agent/capabilities'

const FACTS: AgentFacts = {
  pid: 4242,
  bootId: 'boot-1',
  instanceGuard: 'fresh',
  codeHash: 'hash-1',
  codeSource: 'repo',
  agentCodeHash: 'hash-1',
  bunVersion: '1.2.0',
  agentVersion: 'abc1234',
  cpus: 16,
  workers: 4,
  admission: {
    active: 2,
    waiting: 1,
    admitted: 10,
    rejected: 2,
    queueFull: 1,
    timedOut: 1,
    peakWaiting: 3,
  },
  rolloutEngine: 'bun',
  nodeVersion: null,
  disk: {
    diskFreeMB: 8192,
    diskLevel: 'ok',
    diskWarnMB: 4096,
    diskFloorMB: 2048,
    diskLevelSince: 1700000000000,
  },
}

const PING: PingSnapshot = {
  ...FACTS,
  inflight: 2,
  startedAt: 1700000000000,
  jobSupport: true,
  jobWorkers: 4,
  devCodeSupport: true,
}
const STATUS: StatusSnapshot = {
  ...FACTS,
  nodeId: 'bun-4242',
  uptimeSec: 12,
  codeGeneration: 3,
  codeRoot: '/repo',
  codeCache: { active: true, snapshots: 2, bytes: 2048 },
  trainingLeaseUntil: 0,
  jobs: [{ jobId: 'a'.repeat(16) + '-' + 'b'.repeat(16) }],
  persist: true,
  persistPoolSize: 4,
  persistReady: 3,
  persistFailStreak: 0,
  persistStopped: false,
  persistFloor: 2,
  persistIdleMs: 600000,
  gamesDoneTotal: 100,
  gamesDoneByIter: { iter1: 100 },
  output: {
    games: 100,
    rollout: 90,
    eval: 10,
    fail: 1,
    iters: 1,
    perMin: 5.5,
    spanMin: 18,
    truncated: false,
  },
  outputLine: 'games=100',
  inflight: [],
  lastError: '',
  recentFailed: 1,
  cacheHits: 7,
  cacheEvicted: 2,
  rejectedCount: 3,
  cancelledTotal: 4,
  resultCache: { items: 5, bytes: 1024 },
}

/** 显式钉住 19 个能力位：缩表/改名必须改测试，不能让 ping 静默少位。 */
const CAPABILITY_KEYS = [
  'bcSupport',
  'bcV6Support',
  'breakBricksOnPathSupport',
  'cancelSupport',
  'decisionEventsSupport',
  'decisionKSupport',
  'evalReplanSupport',
  'evalSupport',
  'greedyRolloutSupport',
  'openingConnectSupport',
  'optionLowAlphaSupport',
  'optionLowGateSupport',
  'optionLowRolloutSupport',
  'replayCorpusSupport',
  'skipSteelOnlyShotsSupport',
  'stageJsonSupport',
  'suppressLeadMissFireSupport',
  'suppressUselessFireSupport',
  'targetModeSupport',
] as const

const DISK_KEYS = [
  'diskFreeMB',
  'diskLevel',
  'diskWarnMB',
  'diskFloorMB',
  'diskLevelSince',
] as const

describe('CAPABILITIES 单表', () => {
  it('恰好 19 个能力位，且全部为 true', () => {
    expect(Object.keys(CAPABILITIES).sort()).toEqual([...CAPABILITY_KEYS].sort())
    expect(Object.values(CAPABILITIES).every((v) => v === true)).toBe(true)
  })
})

describe('/v1/ping 载荷', () => {
  const ping = buildPing(PING)

  it('带上全部能力位（旧 agent 缺位时 trainer fail-closed）', () => {
    for (const k of CAPABILITY_KEYS) expect(ping[k]).toBe(true)
    expect(ping.ok).toBe(true)
    expect(ping.entry).toBe('sampler-agent')
  })

  it('inflight 是数量，不是 status 的数组', () => {
    expect(ping.inflight).toBe(2)
    expect(Array.isArray(ping.inflight)).toBe(false)
  })

  it('devCodeSupport 是运行期能力位：--dev-code 关闭时为 false', () => {
    expect(buildPing({ ...PING, devCodeSupport: false }).devCodeSupport).toBe(false)
    expect(ping.devCodeSupport).toBe(true)
  })

  it('携带 codeSource / agentCodeHash（dev 切换后仍能看出 agent 本体）', () => {
    expect(ping.codeSource).toBe('repo')
    expect(ping.agentCodeHash).toBe('hash-1')
  })

  it('dev 快照下 codeHash 与 agentCodeHash 分离：前者随 active 变，后者锁死 agent 本体', () => {
    const devPing = buildPing({
      ...PING,
      codeHash: 'dev-code-hash',
      codeSource: 'dev',
      agentCodeHash: 'agent-boot-hash',
    })
    expect(devPing.codeHash).toBe('dev-code-hash')
    expect(devPing.codeSource).toBe('dev')
    expect(devPing.agentCodeHash).toBe('agent-boot-hash')
  })
})

describe('/v1/status 载荷', () => {
  const status = buildStatus(STATUS)

  it('wire 字段与 STATUS_WIRE_KEYS 一一对应，且不混入任何 *Support 能力位', () => {
    expect(Object.keys(status).sort()).toEqual([...STATUS_WIRE_KEYS].sort())
    expect(Object.keys(status).filter((k) => k.endsWith('Support'))).toEqual([])
  })

  it('codeCache 形状固定为 {active, snapshots, bytes}', () => {
    expect(status.codeCache).toEqual({ active: true, snapshots: 2, bytes: 2048 })
  })
})

describe('ping/status 磁盘字段同源', () => {
  it('五字段逐值相等（同一份 diskReport 结果展开）', () => {
    const ping = buildPing(PING)
    const status = buildStatus(STATUS)
    for (const k of DISK_KEYS) expect(status[k]).toBe(ping[k])
  })
})

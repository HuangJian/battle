import { describe, expect, it } from 'bun:test'
import { parseSelfStatus } from '../src/server/api/pool'

/**
 * 读取端对账：fixture 是 `sampler/agent/capabilities.ts::StatusSnapshot` 的完整 W2b 字段集
 * （37 键，见 `sampler/tests/status-payload.test.ts`）。dashboard 只消费其中 11 个；
 * 多余字段必须被忽略，缺字段必须按旧 agent 降级，不能把 undefined 带进视图。
 */
const AGENT_STATUS = {
  nodeId: 'bun-4242',
  pid: 4242,
  bootId: 'boot-1',
  instanceGuard: 'fresh',
  uptimeSec: 12,
  codeHash: 'hash-1',
  bunVersion: '1.4.4',
  agentVersion: 'abc1234',
  cpus: 16,
  rolloutEngine: 'bun',
  nodeVersion: null,
  diskFreeMB: 8192,
  diskLevel: 'warn',
  diskWarnMB: 4096,
  diskFloorMB: 2048,
  diskLevelSince: 1700000000000,
  workers: 4,
  admission: {
    active: 2,
    waiting: 1,
    admitted: 10,
    rejected: 2,
    peakWaiting: 3,
    queueFull: 0,
    timedOut: 0,
  },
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
  inflight: [{ key: 'k1' }, { key: 'k2' }],
  lastError: '2026-12-07T00:00:00.000Z child failed',
  recentFailed: 1,
  cacheHits: 7,
  cacheEvicted: 2,
  rejectedCount: 3,
  cancelledTotal: 4,
  resultCache: { items: 5, bytes: 1024 },
}

describe('dashboard selfStatus 对 W2b 状态快照的读取契约', () => {
  it('fixture 与 W2b status 字段集一一对应（37 键，不靠记忆）', () => {
    expect(Object.keys(AGENT_STATUS).sort()).toEqual(
      [
        'nodeId',
        'pid',
        'bootId',
        'instanceGuard',
        'uptimeSec',
        'codeHash',
        'bunVersion',
        'agentVersion',
        'cpus',
        'rolloutEngine',
        'nodeVersion',
        'diskFreeMB',
        'diskLevel',
        'diskWarnMB',
        'diskFloorMB',
        'diskLevelSince',
        'workers',
        'admission',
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
        'inflight',
        'lastError',
        'recentFailed',
        'cacheHits',
        'cacheEvicted',
        'rejectedCount',
        'cancelledTotal',
        'resultCache',
      ].sort(),
    )
  })

  it('消费字段逐值正确；未知/能力位字段被忽略', () => {
    const st = parseSelfStatus(AGENT_STATUS)
    expect(st).toEqual({
      workers: 4,
      inflight: 2,
      gamesDoneTotal: 100,
      diskFreeMB: 8192,
      diskLevel: 'warn',
      diskWarnMB: 4096,
      diskFloorMB: 2048,
      lastError: 'child failed',
      uptimeSec: 12,
      resultCacheItems: 5,
      resultCacheBytes: 1024,
      recentFailed: 1,
    })
  })

  it('旧 agent 缺磁盘/缓存字段：降级为 null/0，不伪造档位', () => {
    const st = parseSelfStatus({ workers: 2, gamesDoneTotal: 10, inflight: [] })
    expect(st).not.toBeNull()
    expect(st!.diskFreeMB).toBeNull()
    expect(st!.diskLevel).toBeNull()
    expect(st!.diskWarnMB).toBeNull()
    expect(st!.diskFloorMB).toBeNull()
    expect(st!.resultCacheItems).toBe(0)
    expect(st!.resultCacheBytes).toBe(0)
  })

  it('非对象 body 返回 null（fetch 层按「未启动」占位）', () => {
    expect(parseSelfStatus(null)).toBeNull()
    expect(parseSelfStatus('nope')).toBeNull()
  })
})

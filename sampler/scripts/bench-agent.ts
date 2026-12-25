/**
 * bench-agent.ts — sampler-agent 的 W1/W2 性能基线（plan/sampler-engineering-refactor.plan.md §5.3）。
 *
 * 运行：`cd sampler && bun run bench:agent`
 *
 * 纪律：
 *  - 只测「每请求 / 每局一次」的路径，不碰 per-tick 导出器（那在子进程里）。
 *  - taskKey：本脚本保留一份旧签名 oracle（仅 bench，不入 codeHash），与 W2 的
 *    `taskKeyOf(TaskKeyParts)` 用同一组输入 A/B。W1 记录 6.24M ops/s，但本机对
 *    821cd023 原样复测也是 ~2.15M（宿主差异）；看相对值，不看绝对值。
 *    每轮先打 `ENV` 行（bun/CPU 型号/核数/load1/内存），跨机器对账先比环境指纹。
 *  - LRU 目前是 sampler-agent 内的闭包实现，W3 抽成 ResultCache 后改成直接 import；
 *    这里复刻同一段 Map 逻辑，先给基线。
 *  - 脚本本身**不入 codeHash 集**（`sampler/scripts/**` 是测试/工具，不是节点行为）。
 */
import { cpus, loadavg, totalmem } from 'node:os'
import { createAdmission } from '../admission-queue'
import { buildStatus, type StatusSnapshot } from '../agent/capabilities'
import { parseTaskQuery, taskKeyOf, type TaskKeyParts } from '../agent/task-request'

function bench(name: string, iterations: number, run: () => void): void {
  const warmup = Math.min(iterations, 5_000)
  for (let i = 0; i < warmup; i++) run()
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) run()
  const ms = performance.now() - t0
  console.log(
    `BENCH ${name}\t${iterations}\t${ms.toFixed(1)}ms\t${((iterations / ms) * 1000).toFixed(0)} ops/s`,
  )
}

async function benchAsync(
  name: string,
  iterations: number,
  run: () => Promise<void>,
): Promise<void> {
  for (let i = 0; i < Math.min(iterations, 5_000); i++) await run()
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) await run()
  const ms = performance.now() - t0
  console.log(
    `BENCH ${name}\t${iterations}\t${ms.toFixed(1)}ms\t${((iterations / ms) * 1000).toFixed(0)} ops/s`,
  )
}

/** W1 旧实现 oracle（仅 A/B；生产签名已删除）。 */
function legacyTaskKey(
  iterId: string,
  mode: string,
  kind: string,
  stage: number,
  seed: number,
  sjHash = '',
  courseFp = '',
  de = '',
  dk = '',
  lm = '',
  sso = '',
  bbo = '',
  suf = '',
  slm = '',
  oc = '',
  cf = '',
  tm = '',
  ow = '',
  oa = '',
  rp = '',
): string {
  let base: string
  if (sjHash && courseFp)
    base = `${iterId}:${mode}:${kind}:${stage}:${seed}:${sjHash}:${courseFp.slice(0, 16)}`
  else if (sjHash) base = `${iterId}:${mode}:${kind}:${stage}:${seed}:${sjHash}`
  else if (courseFp) base = `${iterId}:${mode}:${kind}:${stage}:${seed}:c${courseFp.slice(0, 16)}`
  else base = `${iterId}:${mode}:${kind}:${stage}:${seed}`
  return `${base}${de ? ':de1' : ''}${dk ? `:k${dk}` : ''}${lm ? `:lm${lm}` : ''}${sso ? ':skipSteelShots' : ''}${bbo ? ':breakBricks' : ''}${suf ? ':suppressUselessFire' : ''}${slm ? ':suppressLeadMissFire' : ''}${oc ? ':hybridOpen' : ''}${cf ? ':cfr' : ''}${tm ? `:tm${tm}` : ''}${ow ? `:ow${ow.slice(0, 16)}` : ''}${oa ? `:oa${oa}` : ''}${rp ? `:rp${rp}` : ''}`
}

const KEY_PARTS: TaskKeyParts = {
  iterId: 'it1',
  mode: 'rollout',
  kind: 'rollout',
  stage: 2000,
  seed: 7,
  sjHash: 'abcdef1234567890',
  courseFp: 'coursefp1234567890',
  de: 'de1',
  dk: '5',
  lm: 'argmax',
  sso: '1',
  bbo: '1',
  suf: '1',
  slm: '1',
  oc: '1',
  cf: 'replay',
  tm: 'defense',
  ow: 'ow1234567890abcdef',
  oa: '0.25',
  rp: '120',
}

const BENCH_QUERY = new URLSearchParams(
  'iterId=it1&wver=abc123&stage=2000&seed=7&maxTicks=1000&mode=rollout&kind=rollout',
)

const STATUS_SNAPSHOT: StatusSnapshot = {
  pid: process.pid,
  bootId: 'bench-boot',
  instanceGuard: 'fresh',
  codeHash: 'bench-hash',
  codeSource: 'repo',
  agentCodeHash: 'bench-hash',
  bunVersion: Bun.version,
  agentVersion: 'bench000',
  cpus: 16,
  workers: 4,
  admission: {
    active: 2,
    waiting: 0,
    admitted: 100,
    rejected: 1,
    queueFull: 0,
    timedOut: 0,
    peakWaiting: 2,
  },
  rolloutEngine: 'bun',
  nodeVersion: null,
  disk: {
    diskFreeMB: 8192,
    diskLevel: 'ok',
    diskWarnMB: 4096,
    diskFloorMB: 2048,
    diskLevelSince: 1,
  },
  nodeId: 'bench-node',
  uptimeSec: 60,
  codeGeneration: 0,
  codeRoot: '/repo',
  codeCache: { active: false, snapshots: 0, bytes: 0 },
  trainingLeaseUntil: 0,
  jobs: [],
  persist: true,
  persistPoolSize: 4,
  persistReady: 3,
  persistFailStreak: 0,
  persistStopped: false,
  persistFloor: 2,
  persistIdleMs: 600000,
  gamesDoneTotal: 100,
  gamesDoneByIter: { it1: 100 },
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

async function main(): Promise<void> {
  const cores = cpus()
  const [load1 = 0] = loadavg()
  const cpuModel = cores[0]?.model?.trim() ?? 'unknown'
  console.log(
    `ENV bun=${Bun.version} platform=${process.platform}/${process.arch} ` +
      `cpus=${cores.length} model=${cpuModel} load1=${load1.toFixed(2)} ` +
      `memGB=${(totalmem() / 1024 ** 3).toFixed(1)}`,
  )

  // 同一组输入：W1 旧签名 vs W2 `taskKeyOf`（对象在循环外，测纯键拼装）。
  bench('taskKey-legacy', 1_000_000, () => {
    legacyTaskKey(
      'it1',
      'rollout',
      'rollout',
      2000,
      7,
      'abcdef1234567890',
      'coursefp1234567890',
      'de1',
      '5',
      'argmax',
      '1',
      '1',
      '1',
      '1',
      '1',
      'replay',
      'defense',
      'ow1234567890abcdef',
      '0.25',
      '120',
    )
  })
  bench('taskKeyOf', 1_000_000, () => {
    taskKeyOf(KEY_PARTS)
  })

  bench('parseTaskQuery', 200_000, () => {
    parseTaskQuery(BENCH_QUERY)
  })
  bench('buildStatus', 200_000, () => {
    buildStatus(STATUS_SNAPSHOT)
  })

  const gate = createAdmission({ capacity: () => 8, waitMs: 0 })
  await benchAsync('admission', 100_000, async () => {
    await gate.acquire()
    gate.release()
  })

  // 与 sampler-agent::lruPut 同语义：同 key 覆盖不双计；逐出最旧直到双限额满足。
  const lru = new Map<string, { bytes: number }>()
  const lruSample = Buffer.alloc(1024)
  const maxItems = 32
  const maxBytes = 2 * 1024 * 1024
  let lruBytes = 0
  let lruI = 0
  bench('lru-put', 200_000, () => {
    const key = `k${lruI++ % 4096}`
    const previous = lru.get(key)
    if (previous) {
      lruBytes -= previous.bytes
      lru.delete(key)
    }
    lru.set(key, { bytes: lruSample.length })
    lruBytes += lruSample.length
    while ((lru.size > maxItems || lruBytes > maxBytes) && lru.size > 0) {
      const oldest = lru.keys().next().value
      if (oldest === undefined) break
      const evicted = lru.get(oldest)
      if (evicted) lruBytes -= evicted.bytes
      lru.delete(oldest)
    }
  })

  // 与 persist stdout 切行同语义：一个 chunk 一次 split，残留半行留给下一拍。
  const chunk =
    Array.from({ length: 50 }, (_, i) => `line-${i}-${'x'.repeat(40)}`).join('\n') + '\n'
  let carry = ''
  bench('pool-split', 20_000, () => {
    const data = carry + chunk
    const lastNl = data.lastIndexOf('\n')
    if (lastNl < 0) {
      carry = data
      return
    }
    const lines = data.slice(0, lastNl).split('\n')
    carry = data.slice(lastNl + 1)
    if (lines.length === 0) carry = ''
  })
}

await main()

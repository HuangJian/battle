/**
 * worker-contribution.test.ts — 并行 worker 贡献度（plan/worker-contribution-view）。
 *
 * 覆盖三层：
 *   ① 纯函数（`src/web/view/contribution.ts`）：份额分母组内自洽、缺数据「—」不是 0%、
 *      课程矩阵单点标记、角色隔离（同名不合并）、缩略是同一份聚合的裁剪；
 *   ② 采样窗口（`src/server/pool-history.ts`）：滚动窗吃**子日事件环**（日桶之外的新数据面），
 *      课维度 day/rolling 两种窗口都按课名切；
 *   ③ PPO 归属（`src/server/contribution.ts`）：`job_completed` **按 job_id join**
 *      `job_result_accepted` 取 worker；`job_rejected` 是「晚到·白算」。
 */

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DASHBOARD_ROOT } from '../src/core/paths'
import { poolHistoryCounters, resetPoolHistoryCounters } from '../src/server/pool-history'
import { h } from 'preact'
import { renderToString } from 'preact-render-to-string'
import { NodePills } from '../src/web/app/panels/NodePills'
import {
  PpoBrief,
  SamplingBrief,
  WorkerContribution,
} from '../src/web/app/panels/WorkerContribution'
import {
  BRIEF_ALL,
  buildContributionMatrix,
  buildPpoContribution,
  buildSamplingContribution,
  compactSummary,
  filterBriefSampling,
  fmtCount,
  fmtShare,
  machineOf,
  WINDOW_OPTIONS,
  type ContributionView,
  type NodeView,
} from '../src/web/view'
import {
  type HistoryAggregate,
  ROLLING_KEEP_MS,
  aggregateNodeHistory,
  invalidateNodeHistoryMemo,
  projectCourseBreakdown,
  projectWindow,
  resolveWindow,
} from '../src/server/pool-history'
import {
  buildContributionView,
  invalidatePpoAttributionMemo,
  readPpoAttribution,
} from '../src/server/contribution'

// ────────────────────────── ① 纯函数 ──────────────────────────

describe('contribution 纯函数（份额 / 缺数据 / 矩阵 / 缩略）', () => {
  it('份额分母组内自洽：采样与 PPO 各用各的分母，绝不互加（W0-①）', () => {
    const s = buildSamplingContribution([
      { id: 'a', split: { rollout: 3, eval: 0, fail: 0 } },
      { id: 'b', split: { rollout: 1, eval: 0, fail: 0 } },
    ])
    expect(s.rows.find((r) => r.id === 'a')!.share).toBeCloseTo(0.75)
    expect(s.total).toEqual({ rollout: 4, eval: 0, fail: 0 })
    // 采样局数不进 PPO 分母（两个单位组永不合并）
    const p = buildPpoContribution([
      { worker: 'x', done: 3, rejected: 0 },
      { worker: 'y', done: 1, rejected: 0 },
    ])
    expect(p.rows.find((r) => r.worker === 'x')!.share).toBeCloseTo(0.75)
    expect(p.totalDone).toBe(4)
  })

  it('缺数据渲染「—」而不是 0%（W0-②）：分母 0 ⇒ share null；格式化细则', () => {
    const s = buildSamplingContribution([{ id: 'a', split: { rollout: 0, eval: 0, fail: 2 } }])
    expect(s.rows[0]!.share).toBeNull()
    expect(fmtShare(s.rows[0]!.share)).toBe('—')
    expect(fmtShare(0)).toBe('0.0%')
    expect(fmtShare(0.00001)).toBe('<0.1%')
    expect(fmtShare(0.5)).toBe('50.0%')
    expect(fmtCount(12345)).toBe('12,345')
  })

  it('矩阵单点依赖标记（W0-③/G5）：某课只有一个身份有贡献 ⇒ 该组 solo 列表命中', () => {
    const m = buildContributionMatrix(
      {
        self: { k25: { rollout: 2, eval: 0, fail: 0 }, c0: { rollout: 1, eval: 0, fail: 0 } },
        mac: { c0: { rollout: 1, eval: 0, fail: 0 } },
      },
      { cloudA: { k25: { done: 3, rejected: 0 } } },
    )
    expect(m.courses).toEqual(['c0', 'k25'])
    expect(m.soloSamplingCourses).toEqual(['k25']) // c0 有 self+mac 两身份
    expect(m.soloPpoCourses).toEqual(['k25'])
    // 格位定位正确：self 在 k25 上 2 局、在 c0 上 1 局
    const selfRow = m.samplingRows.find((r) => r.id === 'self')!
    expect(selfRow.cells[m.courses.indexOf('k25')]!.split.rollout).toBe(2)
    expect(selfRow.cells[m.courses.indexOf('c0')]!.split.rollout).toBe(1)
  })

  it('角色隔离（G9）：同名身份在两组各自成行，绝不互相补数/归并', () => {
    const m = buildContributionMatrix(
      { self: { k25: { rollout: 2, eval: 0, fail: 0 } } },
      { self: { k25: { done: 5, rejected: 1 } } },
    )
    expect(m.samplingRows.map((r) => r.id)).toEqual(['self'])
    expect(m.ppoRows.map((r) => r.worker)).toEqual(['self'])
    // 矩阵行内不混单位：采样格 done=0、PPO 格 split 全零
    expect(m.samplingRows[0]!.cells[0]!.done).toBe(0)
    expect(m.ppoRows[0]!.cells[0]!.split).toEqual({ rollout: 0, eval: 0, fail: 0 })
    expect(m.ppoRows[0]!.cells[0]!.done).toBe(5)
    expect(m.ppoRows[0]!.cells[0]!.rejected).toBe(1)
  })

  it('缩略 = 同一份聚合的裁剪：组总量逐字相等、top 是排序前缀（W3b 一致性）', () => {
    const view: ContributionView = {
      sampling: buildSamplingContribution([
        { id: 'self', split: { rollout: 5, eval: 1, fail: 1 } },
        { id: 'mac', split: { rollout: 2, eval: 0, fail: 0 } },
      ]),
      ppo: buildPpoContribution([
        { worker: 'cloudA', done: 4, rejected: 1 },
        { worker: 'cloudB', done: 2, rejected: 0 },
      ]),
      matrix: {
        courses: [],
        samplingRows: [],
        ppoRows: [],
        soloSamplingCourses: [],
        soloPpoCourses: [],
      },
      samplingSources: { flows: 0, truncated: false, rollingTruncated: false },
      ppoSources: { ledgers: 0 },
    }
    const brief = compactSummary(view)
    expect(brief.sampling.total).toBe(5 + 1 + 1 + 2)
    expect(brief.ppo.totalDone).toBe(6)
    expect(brief.ppo.top.map((t) => t.worker)).toEqual(
      view.ppo.rows.slice(0, 3).map((r) => r.worker),
    )
    expect(brief.sampling.top.map((t) => t.id)).toEqual(
      view.sampling.rows.slice(0, 3).map((r) => r.id),
    )
  })

  // ★ 2026-10-03（用户报障「首页显示了 332 ppo worker」）：旧身份 `hostname:pid` 里
  // **每个 job 一个 pid** ⇒ 一天攒出 332 个「身份」各 1 job。归并到机器级是这条病的根治。
  it('machineOf：剥掉 `:pid`；新命名（不含冒号）恒等；空机器名不吞', () => {
    expect(machineOf('113ffa2bffc6:24134')).toBe('113ffa2bffc6')
    expect(machineOf('kaggle-c')).toBe('kaggle-c') // worker-name plan 落地后走这条
    expect(machineOf('')).toBe('')
    expect(machineOf(':999')).toBe(':999') // 机器名为空 ⇒ 原样（不吞成一个空串身份）
  })

  it('PPO 按机器归并：332 个 pid → 2 行；总量与份额口径不变', () => {
    const host = '113ffa2bffc6'
    const inputs = Array.from({ length: 332 }, (_, i) => ({
      worker: i === 0 ? '' : `${host}:${24134 + i * 100}`, // 第 0 条 = 匿名（无 X-Worker-Id）
      done: 1,
      rejected: 0,
    }))
    const ppo = buildPpoContribution(inputs)
    expect(ppo.rows).toHaveLength(2)
    expect(ppo.rows.map((r) => r.worker).sort()).toEqual(['', host])
    expect(ppo.rows.find((r) => r.worker === host)!.done).toBe(331)
    // 归并**不改变**组内总量（同一批数相加）与份额分母
    expect(ppo.totalDone).toBe(332)
    expect(ppo.rows.reduce((a, r) => a + (r.share ?? 0), 0)).toBeCloseTo(1, 10)
  })

  it('归并后的份额按机器算：同机 pid 各 1 job ⇒ 合并成一台的份额是它们之和', () => {
    const ppo = buildPpoContribution([
      { worker: 'h:1', done: 1, rejected: 0 },
      { worker: 'h:2', done: 1, rejected: 0 },
      { worker: 'other:9', done: 2, rejected: 0 },
    ])
    const h = ppo.rows.find((r) => r.worker === 'h')!
    expect(h.done).toBe(2)
    expect(h.share).toBeCloseTo(0.5, 10)
  })
})

// ────────────────────────── ①b 窗口档：24h 滚动（2026-10-03 用户） ──────────────────────────

describe('滚动窗口档 24h', () => {
  it('24h：kind=rolling、时长 24h、起点 = now−24h（跨日不回零，与「今天」不同）', () => {
    const now = 1_700_000_000_000
    const w = resolveWindow('24h', now, 0)
    expect(w.kind).toBe('rolling')
    expect(w.key).toBe('24h')
    expect(w.label).toBe('近 24 小时')
    expect(w.durationMs).toBe(24 * 60 * 60_000)
    expect(w.startMs).toBe(now - 24 * 60 * 60_000)
    expect(w.endMs).toBe(now)
  })

  it('★ 数据源必须 ≥ 最长滚动档：环保留 < 24h ⇒ 24h 窗口静默偏低（错配比崩溃贵）', () => {
    // 这条断言的意义：`ROLLING_KEEP_MS` 是滚动窗的**唯一**数据源，环短于窗口时
    // 数字会少算且**没有任何标记** —— 所以「加档」与「抬环」必须绑在一起测。
    expect(ROLLING_KEEP_MS).toBeGreaterThanOrEqual(24 * 60 * 60_000)
  })

  it('窗口选项表含 24h（UI Segmented 与服务端 `?days=` 同键）', () => {
    expect(WINDOW_OPTIONS.map((o) => o.key)).toContain('24h')
  })
})

// ────────────────────────── ② 采样窗口（滚动环 + 课维度） ──────────────────────────

const pad = (n: number): string => String(n).padStart(2, '0')
function tsFromMs(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function withPoolRoot(
  flows: Array<{ name: string; meta: string[] }>,
  fn: (root: string) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), 'bcity-contrib-'))
  const prev = process.env.BCITY_POOL_DIR
  const prevMetrics = process.env.BCITY_COURSE_METRICS
  process.env.BCITY_POOL_DIR = root
  // ★ 2026-11-02：热备份库也要重定向。`scanPoolStreams` 会把 `data/course-metrics/` 里已清的历史课
  // 补进候选（`addHotMirrorCandidates`，生产语义正确）——本机训练过几十门课 ⇒「临时根里只有我
  // 写的那本账」这个前提被真实数据打破，三条断言账本数的用例假红（实测 67 本）。指向一个不存在的
  // 目录 = 零热备份课，与「池根是空的」同一个隔离意图。
  process.env.BCITY_COURSE_METRICS = join(root, '__no-metrics')
  invalidateNodeHistoryMemo()
  invalidatePpoAttributionMemo()
  try {
    for (const f of flows) {
      const dir = join(root, f.name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'dist-agent-meta.jsonl'), `${f.meta.join('\n')}\n`, 'utf8')
    }
    fn(root)
  } finally {
    if (prev === undefined) delete process.env.BCITY_POOL_DIR
    else process.env.BCITY_POOL_DIR = prev
    if (prevMetrics === undefined) delete process.env.BCITY_COURSE_METRICS
    else process.env.BCITY_COURSE_METRICS = prevMetrics
    invalidateNodeHistoryMemo()
    invalidatePpoAttributionMemo()
    rmSync(root, { recursive: true, force: true })
  }
}

const metaRow = (node: string, ms: number, mode = 'rollout', ok = true, it = 1): string =>
  JSON.stringify({ node, mode, ok, it, elapsedSec: 1.2, ts: tsFromMs(ms) })

/** 固定时钟（与 server-pool-history.test.ts 同规）：bun test 的 TZ 是 UTC，墙钟 `now - 45min`
 *  在 UTC 午夜后 45 分钟内落到**昨天** ⇒ 「日窗应含 45 分钟前的局」两条用例假红
 *  （2026-10-03 08:0x HKT 实测；此前绿只是恰好跑在 UTC 日内）。取固定正午：任何 TZ 下
 *  ±45 分钟都不跨天，且不锚墙钟。 */
const FIXED_NOW = Date.parse('2026-09-15T12:00:00')

describe('pool-history 滚动窗与课维度（plan §4.4 / §4.3）', () => {
  it('滚动窗只计窗内事件：45 分钟前的局进日窗但不进「近 30 分钟」', () => {
    const now = FIXED_NOW
    withPoolRoot(
      [
        {
          name: 'k25',
          meta: [
            metaRow('a1', now - 5 * 60_000),
            metaRow('a1', now - 45 * 60_000),
            metaRow('a2', now - 10 * 60_000, 'eval'),
          ],
        },
      ],
      (root) => {
        const agg = aggregateNodeHistory(now)
        expect(agg.rolling.get('a1')).toHaveLength(2) // 环收 2h 内全部事件（含窗外的 45 分钟前）
        const w = resolveWindow('30m', now, agg.epochMs)
        expect(w.kind).toBe('rolling')
        expect(w.durationMs).toBe(30 * 60_000)
        const win = projectWindow(agg, w)
        expect(win.hist.get('a1')!.winRollout).toBe(1)
        expect(win.hist.get('a2')!.winEval).toBe(1)
        // 日窗仍见到 a1 两条（滚动环不改变日窗）
        const day = projectWindow(agg, resolveWindow('today', now, agg.epochMs))
        expect(day.hist.get('a1')!.winRollout).toBe(2)
        expect(root).toBeTruthy()
      },
    )
  })

  it('课维度：day/rolling 两种窗口都按课名（流目录首段）切，不用 it', () => {
    const now = FIXED_NOW
    withPoolRoot(
      [
        {
          name: 'k25',
          meta: [metaRow('a1', now - 5 * 60_000), metaRow('a1', now - 40 * 60_000)],
        },
      ],
      (root) => {
        const agg = aggregateNodeHistory(now)
        const day = projectCourseBreakdown(agg, resolveWindow('today', now, agg.epochMs))
        expect(day.get('a1')!.get('k25')!.rollout).toBe(2)
        const roll = projectCourseBreakdown(agg, resolveWindow('30m', now, agg.epochMs))
        expect(roll.get('a1')!.get('k25')!.rollout).toBe(1)
        expect(root).toBeTruthy()
      },
    )
  })
})

// ────────────────────────── ③ PPO 归属（读侧 join） ──────────────────────────

describe('server/contribution PPO 归属（job_completed join job_result_accepted）', () => {
  it('完成按 job_id 取承接 worker；job_rejected 单列；不同课不串册', () => {
    const now = Date.now()
    // 事件全部落在窗口末刻**之前**（否则 done/rejected 掉出 endMs 边界）。
    const ts = (now - 60_000) / 1000
    withPoolRoot([], (root) => {
      mkdirSync(join(root, 'k25'), { recursive: true })
      writeFileSync(
        join(root, 'k25', 'training_log.jsonl'),
        [
          JSON.stringify({ event: 'job_result_accepted', job_id: 'j1', worker: 'cloudA', ts }),
          JSON.stringify({ event: 'job_completed', job_id: 'j1', ts: ts + 1 }),
          JSON.stringify({
            event: 'job_rejected',
            job_id: 'j2',
            worker: 'cloudB',
            reason: 'result already stored',
            ts: ts + 2,
          }),
          JSON.stringify({ event: 'job_completed', job_id: 'j3', ts: ts + 3 }), // 无承接记录（旧数据）
        ].join('\n') + '\n',
        'utf8',
      )
      const agg = readPpoAttribution(now, 0)
      expect(agg.ledgers).toBe(1)
      const done = agg.events.filter((e) => e.kind === 'done')
      expect(done.map((e) => e.worker).sort()).toEqual(['', 'cloudA'])
      expect(done.find((e) => e.worker === 'cloudA')!.course).toBe('k25')
      const rej = agg.events.filter((e) => e.kind === 'rejected')
      expect(rej).toHaveLength(1)
      expect(rej[0]!.worker).toBe('cloudB')

      // 组装视图：窗口含全部事件；未归属的旧 job_completed 保留成「(空 worker)」行（诚实）
      const stub: HistoryAggregate = {
        byDay: new Map(),
        byCourse: new Map(),
        rolling: new Map(),
        rollingTruncated: new Set(),
        sources: [],
        epochMs: 0,
        lastContrib: new Map(),
        latestRound: null,
      }
      const view = buildContributionView(stub, resolveWindow('today', now, 0))
      const cloudA = view.ppo.rows.find((r) => r.worker === 'cloudA')!
      expect(cloudA.done).toBe(1)
      expect(view.ppo.rows.find((r) => r.worker === 'cloudB')!.rejected).toBe(1)
      expect(view.ppo.totalDone).toBe(2)
      // 共享矩阵：cloudA 在 k25 有 1 个完成
      expect(view.matrix.ppoRows.find((r) => r.worker === 'cloudA')!.cells[0]!.done).toBe(1)
    })
  })

  it('自主腿（offline_artifact）计入 PPO 组：可读名 > claim 身份 > 「(未登记)」，不进采样组', () => {
    // plan/offline-leg-ppo-attribution（2026-10-12 用户报障）：自主盘跑完的每一轮在 hub 账本里
    // 是一条 `offline_artifact`（**没有 `job_id`** ⇒ 原先被 job 腿那个 `continue` 整行丢掉）。
    // 单位口径 = **1 条 = 1 个 job 等价单位**（队列腿 1 job = 1 轮 it）。
    const now = Date.now()
    const ts = (now - 60_000) / 1000
    withPoolRoot([], (root) => {
      mkdirSync(join(root, 'k25'), { recursive: true })
      writeFileSync(
        join(root, 'k25', 'training_log.jsonl'),
        [
          // ① 可读名（hub 侧 `worker_name`）：面板列名就是它（`kaggle-o` = 离线链路那个可读名）
          JSON.stringify({
            event: 'offline_artifact',
            run_id: 'r1',
            it: 1,
            worker: '3908d414c3ca-217c4984',
            worker_name: 'kaggle-o',
            ts,
          }),
          // ② 只有 claim 身份（旧端 / 手动补传）⇒ 显示 claim 身份；`:pid` 走 machineOf 归并
          JSON.stringify({
            event: 'offline_artifact',
            run_id: 'r1',
            it: 2,
            worker: 'host-abc:1234',
            ts: ts + 1,
          }),
          // ③ 两个都没有（历史 602 行就是这个形状）⇒ 空身份 ⇒「(未登记)」，但**不吞掉这一轮**
          JSON.stringify({ event: 'offline_artifact', run_id: 'r1', it: 3, ts: ts + 2 }),
          // ④ 与既有 job 腿混合：各自计数、归并生效（同名/同机器合成一行）
          JSON.stringify({
            event: 'job_result_accepted',
            job_id: 'j1',
            worker: 'kaggle-o',
            ts: ts + 3,
          }),
          JSON.stringify({ event: 'job_completed', job_id: 'j1', ts: ts + 4 }),
          JSON.stringify({
            event: 'job_result_accepted',
            job_id: 'j2',
            worker: 'host-abc:9999',
            ts: ts + 5,
          }),
          JSON.stringify({ event: 'job_completed', job_id: 'j2', ts: ts + 6 }),
        ].join('\n') + '\n',
        'utf8',
      )
      const agg = readPpoAttribution(now, 0)
      const done = agg.events.filter((e) => e.kind === 'done')
      expect(done).toHaveLength(5) // 3 条自主腿 + 2 条 job 腿
      expect(done.filter((e) => e.worker === 'kaggle-o')).toHaveLength(2)
      expect(done.filter((e) => e.worker === 'host-abc:1234')).toHaveLength(1)
      expect(done.filter((e) => e.worker === '')).toHaveLength(1)
      expect(new Set(done.map((e) => e.course))).toEqual(new Set(['k25']))

      const stub: HistoryAggregate = {
        byDay: new Map(),
        byCourse: new Map(),
        rolling: new Map(),
        rollingTruncated: new Set(),
        sources: [],
        epochMs: 0,
        lastContrib: new Map(),
        latestRound: null,
      }
      const view = buildContributionView(stub, resolveWindow('today', now, 0))
      expect(view.ppo.rows.find((r) => r.worker === 'kaggle-o')!.done).toBe(2)
      // `host-abc:1234`（自主腿）与 `host-abc:9999`（job 腿）归并成同一行
      expect(view.ppo.rows.find((r) => r.worker === 'host-abc')!.done).toBe(2)
      expect(view.ppo.rows.find((r) => r.worker === '')!.done).toBe(1)
      expect(view.ppo.totalDone).toBe(5)
      expect(view.ppo.rows.find((r) => r.worker === '')!.share).toBeCloseTo(0.2)
      // 课程矩阵：kaggle-o 在 k25 有 2 个完成
      expect(view.matrix.ppoRows.find((r) => r.worker === 'kaggle-o')!.cells[0]!.done).toBe(2)
      // 角色隔离（WC-plan §4.1b）：自主腿绝不进采样组
      expect(view.sampling.rows.map((r) => r.id)).toEqual([])
      expect(view.matrix.samplingRows.map((r) => r.id)).toEqual([])
    })
  })
})

// ────────────────────────── ④ SSR（full / compact / NodePills 接入） ──────────────────────────

function sampleView(): ContributionView {
  const sampling = buildSamplingContribution([
    { id: 'self', split: { rollout: 5, eval: 1, fail: 0 } },
    { id: 'mac', split: { rollout: 0, eval: 0, fail: 2 } }, // 只有失败 ⇒ 份额「—」
  ])
  const ppo = buildPpoContribution([
    { worker: 'cloudA', done: 4, rejected: 1, inflight: 1 },
    { worker: 'cloudB', done: 2, rejected: 0 },
  ])
  return {
    sampling,
    ppo,
    matrix: buildContributionMatrix(
      {
        self: { k25: { rollout: 5, eval: 1, fail: 0 } },
        mac: { k25: { rollout: 0, eval: 0, fail: 2 } },
      },
      { cloudA: { k25: { done: 4, rejected: 1 } }, cloudB: { k25: { done: 2, rejected: 0 } } },
    ),
    samplingSources: { flows: 2, truncated: false, rollingTruncated: false },
    ppoSources: { ledgers: 1 },
  }
}

describe('WorkerContribution SSR（plan W3a/W3b）', () => {
  it('full 首帧：两组表头 + 份额列 + 口径脚注；缺数据渲染「—」（不是 0%）', () => {
    const html = renderToString(
      h(WorkerContribution, {
        variant: 'full',
        contribution: sampleView(),
        windowLabel: '今天',
      }),
    )
    expect(html).toContain('云端 PPO worker（job）')
    expect(html).toContain('采样节点（局）')
    expect(html).toContain('份额')
    expect(html).toContain('晚到·白算')
    expect(html).toContain('窗口「今天」')
    expect(html).toContain('课程矩阵') // 视图切换键在首帧
    expect(html).toContain('训练机本地时')
    // 分母 0（组内没有任何成功局）⇒ 份额「—」，不是 0%（G7）
    const zero = sampleView()
    zero.sampling = buildSamplingContribution([
      { id: 'self', split: { rollout: 0, eval: 0, fail: 1 } },
    ])
    const zeroHtml = renderToString(
      h(WorkerContribution, { variant: 'full', contribution: zero, windowLabel: '今天' }),
    )
    expect(zeroHtml).toContain('—')
    expect(zeroHtml).not.toContain('0.0%')
  })

  // ★ 2026-10-03（用户报障「rollout 节点与 ppo 节点混在一起，数据混乱」）：旧的
  // `variant="compact"`（两组挤一个按钮）已拆成两个独立形态——采样读数归采样块头、
  // PPO worker 另起子块。下面三条钉住「分区」这件事本身，不只是钉住渲染。
  it('首页分区：采样份额行只带采样一侧；PPO 子块只带 PPO 一侧（两类不混行）', () => {
    const view = sampleView()
    const brief = compactSummary(view, 3, BRIEF_ALL)

    const smpHtml = renderToString(h(SamplingBrief, { brief }))
    expect(smpHtml).toContain('tc-contrib-brief--sampling')
    expect(smpHtml).toContain('采样合计')
    expect(smpHtml).toContain('tc-contrib-briefchip')
    expect(smpHtml).toContain('self')
    // 采样份额行里**不得**出现 PPO 的身份与口径（这就是「混在一起」的反面）
    expect(smpHtml).not.toContain('cloudA')
    expect(smpHtml).not.toContain('合计 6 job')

    const ppoHtml = renderToString(h(PpoBrief, { brief }))
    expect(ppoHtml).toContain('tc-contrib-brief--ppo')
    expect(ppoHtml).toContain('PPO 合计')
    expect(ppoHtml).toContain('6 job')
    // 与采样行同一签样式（2026-10-19「同样样式应用到 PPO 合计」）
    expect(ppoHtml).toContain('tc-contrib-briefchips')
    expect(ppoHtml).toContain('tc-contrib-briefchip-id')
    expect(ppoHtml).toContain('cloudA')
    expect(ppoHtml).toContain('cloudB')
    // ★ 用户 2026-10-04：「不需要百分比 progress bar，像采样合计一样缩略显示即可」——
    //   进度条与逐行列表（`<li>`）都不得出现（那是节点页 full 变体的形态）。
    expect(ppoHtml).not.toContain('tc-contrib-bar')
    expect(ppoHtml).not.toContain('<li')
    expect(ppoHtml).not.toContain('tc-contrib-table')
    // PPO 行里不得出现采样节点的身份
    expect(ppoHtml).not.toContain('self')
    expect(ppoHtml).not.toContain('采样合计')
  })

  // ★ 2026-10-19（用户口径）：采样合计从「固定 top-3」改成「所有份额 >10% 的节点」——
  // 阈值必须在**全量**行上过筛，所以服务端改成 BRIEF_ALL；这里同时钉住严格大于与全量前提。
  it('采样合计：份额严格 >10% 的节点全打印；=10% / 缺数据 / 长尾都不打印', () => {
    const sampling = buildSamplingContribution([
      { id: 'alpha', split: { rollout: 5, eval: 0, fail: 0 } }, // 50%
      { id: 'beta', split: { rollout: 3, eval: 0, fail: 0 } }, // 30%
      { id: 'gamma', split: { rollout: 1, eval: 0, fail: 0 } }, // 恰好 10% ⇒ 不打印
      { id: 'delta', split: { rollout: 1, eval: 0, fail: 0 } }, // 恰好 10% ⇒ 不打印
      { id: 'epsilon', split: { rollout: 0, eval: 0, fail: 2 } }, // 只有失败 ⇒ share null
    ])
    const view: ContributionView = { ...sampleView(), sampling }
    const brief = compactSummary(view, BRIEF_ALL, BRIEF_ALL)
    expect(filterBriefSampling(brief.sampling.top).map((r) => r.id)).toEqual(['alpha', 'beta'])

    const html = renderToString(h(SamplingBrief, { brief }))
    expect(html).toContain('tc-contrib-briefchips')
    expect(html).toContain('alpha')
    expect(html).toContain('50.0%')
    expect(html).toContain('beta')
    expect(html).toContain('30.0%')
    // 恰好 10%、null、以及长尾都不出现在这一行
    expect(html).not.toContain('gamma')
    expect(html).not.toContain('delta')
    expect(html).not.toContain('epsilon')
    expect(html).not.toContain('10.0%')
  })

  it('10.04% 显示为 10.0% ⇒ 不进「>10%」列表（判据与 fmtShare 同规）', () => {
    const sampling = buildSamplingContribution([
      { id: 'edge', split: { rollout: 251, eval: 0, fail: 0 } }, // 251/2500 = 10.04%
      { id: 'bulk', split: { rollout: 2249, eval: 0, fail: 0 } },
    ])
    const brief = compactSummary({ ...sampleView(), sampling }, BRIEF_ALL)
    expect(fmtShare(sampling.rows.find((r) => r.id === 'edge')!.share)).toBe('10.0%')
    expect(filterBriefSampling(brief.sampling.top).map((r) => r.id)).toEqual(['bulk'])
  })

  it('阈值需要全量行：top-3 裁切会漏掉「同样 >10%」的第 4/5 名（服务端必须 BRIEF_ALL）', () => {
    const sampling = buildSamplingContribution(
      ['n1', 'n2', 'n3', 'n4', 'n5'].map((id) => ({
        id,
        split: { rollout: 2, eval: 0, fail: 0 }, // 每组 20% ⇒ 全部 >10%
      })),
    )
    const view: ContributionView = { ...sampleView(), sampling }
    const narrow = compactSummary(view, 3, BRIEF_ALL)
    expect(filterBriefSampling(narrow.sampling.top)).toHaveLength(3)
    const full = compactSummary(view, BRIEF_ALL, BRIEF_ALL)
    expect(filterBriefSampling(full.sampling.top)).toHaveLength(5)
    const html = renderToString(h(SamplingBrief, { brief: full }))
    for (const id of ['n1', 'n2', 'n3', 'n4', 'n5']) expect(html).toContain(id)
  })

  it('全部节点 ≤10% ⇒ 不给空行：明说「无节点 >10%」', () => {
    // 10 个节点各 1 局 ⇒ 每个恰好 10%（严格大于的阈值下全部不打印）
    const sampling = buildSamplingContribution(
      Array.from({ length: 10 }, (_, i) => ({
        id: `tiny-${i}`,
        split: { rollout: 1, eval: 0, fail: 0 },
      })),
    )
    const html = renderToString(
      h(SamplingBrief, { brief: compactSummary({ ...sampleView(), sampling }, BRIEF_ALL) }),
    )
    expect(html).toContain('无节点 >10%')
    expect(html).not.toContain('tc-contrib-briefchip')
  })

  it('缺数据 ⇒ 两段合计读数都不渲染（空壳会被读成「有东西没加载出来」）', () => {
    expect(renderToString(h(SamplingBrief, { brief: null }))).toBe('')
    expect(renderToString(h(PpoBrief, { brief: null }))).toBe('')
  })

  it('PPO 合计：同一签样式，但不过 >10% 阈值（1% 的 worker 也列）', () => {
    const view = sampleView()
    view.ppo = buildPpoContribution(
      [50, 30, 12, 7, 1].map((done, i) => ({ worker: `w${i}`, done, rejected: 0 })),
    )
    const brief = compactSummary(view, BRIEF_ALL, BRIEF_ALL)
    const html = renderToString(h(PpoBrief, { brief }))
    for (const id of ['w0', 'w1', 'w2', 'w3', 'w4']) expect(html).toContain(id)
    expect(html).toContain('50.0%')
    expect(html).toContain('1.0%') // 阈值只属于采样行；PPO 仍是「全部活跃 worker 都列」
    expect(html).not.toContain('无节点') // 没有空态文案（不是阈值过筛）
  })

  it('两侧 N 独立：PPO 全列不连带采样；采样 N 由调用方给（首页 = 全列 + 阈值过筛）', () => {
    const view = sampleView()
    const five = ['cloudA', 'cloudB', 'cloudC', 'cloudD', 'cloudE']
    view.ppo = buildPpoContribution(five.map((worker, i) => ({ worker, done: 5 - i, rejected: 0 })))
    const brief = compactSummary(view, 3, BRIEF_ALL)
    expect(brief.ppo.top.map((t) => t.worker)).toEqual(five)
    expect(brief.sampling.top.length).toBeLessThanOrEqual(3)
    const html = renderToString(h(PpoBrief, { brief }))
    for (const w of five) expect(html).toContain(w)
  })

  it('NodePills 接入：采样 / PPO 两块分开且样式不同，深链**只有一个**（旧的按钮内 + 区尾两个入口已收成一个）', () => {
    const html = renderToString(
      h(NodePills, {
        nodes: [],
        brief: compactSummary(sampleView(), 3, BRIEF_ALL),
        onAction: () => {},
        onMore: () => {},
      }),
    )
    // 2026-11-02 用户：rollout 节点与 ppo push 节点要分开、不同样式 ⇒ 两个 group 各成一节
    expect(html).toContain('tc-nodes__group--rollout')
    expect(html).toContain('tc-nodes__group--ppo')
    expect(html).toContain('aria-label="采样节点（rollout / eval）"')
    expect(html).toContain('aria-label="PPO worker（push）"')
    // 2026-11-15 用户：块头解释里去掉单位后缀（单位由合计读数自身给出：局 / job），
    // 随后再要求 PPO 块头连「云端 push」也去掉 ⇒ PPO 块头只剩标题 + 时间跨度 + 合计。
    expect(html).toContain('<span class="tc-muted tc-small">rollout / eval</span>')
    expect(html).not.toContain('云端 push')
    // 时间跨度选择：两块头各一枚、**互不联动**；options 与节点统计页同档，默认都是近 24 小时。
    expect(html.split('tc-nodes__window').length - 1).toBe(2)
    expect(html.split('aria-label="采样块时间跨度"').length - 1).toBe(1)
    expect(html.split('aria-label="PPO 块时间跨度"').length - 1).toBe(1)
    for (const o of WINDOW_OPTIONS) expect(html).toContain(`>${o.label}</option>`)
    expect(html.split('<option selected value="24h">近 24 小时</option>').length - 1).toBe(2)
    expect(html).toContain('tc-contrib-brief--sampling')
    expect(html).toContain('tc-contrib-brief--ppo')
    expect(html).toContain('采样合计')
    expect(html).toContain('PPO 合计')
    // ★ 2026-11-09 用户：两块合计分别并入各自标题行（不再在块尾单开一条）。
    // 断言「在块头 div 内」而不是「页面上存在」——重复一份在块尾也会被这条抓住。
    const rollHeadStart = html.indexOf(
      'tc-nodes__grouphd',
      html.indexOf('tc-nodes__group--rollout'),
    )
    const rollHead = html.slice(rollHeadStart, html.indexOf('</div>', rollHeadStart))
    expect(rollHead).toContain('采样合计')
    expect(rollHead).toContain('tc-contrib-brief--sampling')
    expect(rollHead).toContain('self')
    // 选择器紧挨在合计读数前（不是吊在块尾的另一套窗口控制）。
    expect(rollHead.indexOf('tc-nodes__window')).toBeGreaterThan(-1)
    expect(rollHead.indexOf('tc-nodes__window')).toBeLessThan(rollHead.indexOf('采样合计'))
    const ppoHeadStart = html.indexOf('tc-nodes__grouphd', html.indexOf('tc-nodes__group--ppo'))
    const ppoHead = html.slice(ppoHeadStart, html.indexOf('</div>', ppoHeadStart))
    expect(ppoHead).toContain('PPO 合计')
    expect(ppoHead).toContain('tc-contrib-brief--ppo')
    expect(ppoHead).toContain('cloudA')
    expect(ppoHead.indexOf('tc-nodes__window')).toBeGreaterThan(-1)
    expect(ppoHead.indexOf('tc-nodes__window')).toBeLessThan(ppoHead.indexOf('PPO 合计'))
    expect(html.split('采样合计').length - 1).toBe(1)
    expect(html.split('PPO 合计').length - 1).toBe(1)
    // 采样块在上、PPO 块在下（采样块头在 PPO 块之前）
    expect(html.indexOf('tc-nodes__group--rollout')).toBeLessThan(
      html.indexOf('tc-nodes__group--ppo'),
    )
    expect(html.split('节点统计 ›').length - 1).toBe(1)
    // 2026-11-02 用户：「节点」区块标题去掉（两块各有块头，再包一层是同一句话写两遍）；
    // 「节点统计」深链移到采样块头右上角，不再吊在整区末尾。
    expect(html).not.toContain('tc-sechd')
    const rollHd = html.slice(
      html.indexOf('tc-nodes__group--rollout'),
      html.indexOf('tc-nodes__group--ppo'),
    )
    expect(rollHd).toContain('tc-nodes__grouphd')
    expect(rollHd).toContain('节点统计 ›')
  })

  // ★ 2026-11-20 用户：「采样节点」区域加「采样格式：auto | full | replay」toggle，置于
  //   「节点统计」左边，默认 auto —— 全局开关（网络差切 replay、网络好且样本不大切 full）。
  it('采样格式 toggle：块头内、紧挨「节点统计 ›」左边，缺省 auto', () => {
    const html = renderToString(
      h(NodePills, { nodes: [], brief: null, onAction: () => {}, onMore: () => {} }),
    )
    const fmtAt = html.indexOf('aria-label="采样格式（全局）"')
    expect(fmtAt).toBeGreaterThan(-1)
    // 位置：在「节点统计 ›」**左边**（同一块头里，不是页尾另一套控件）。
    expect(fmtAt).toBeLessThan(html.indexOf('节点统计 ›'))
    const seg = html.slice(fmtAt, html.indexOf('节点统计 ›'))
    for (const v of ['auto', 'full', 'replay']) expect(seg).toContain(`>${v}</button>`)
    // 缺省 auto（且只有一档点亮）
    expect(seg).toMatch(/tc-segmented__btn--on"[^>]*>auto<\/button>/)
    expect(seg.split('tc-segmented__btn--on').length - 1).toBe(1)
    expect(seg).not.toContain('disabled')
  })

  it('采样格式 toggle：显示服务端当前值；只读视图不物理禁用（只读是动作边界，服务端 403 兜底）', () => {
    const html = renderToString(
      h(NodePills, {
        nodes: [],
        brief: null,
        samplingFmt: 'replay',
        readOnly: true,
        onAction: () => {},
        onMore: () => {},
      }),
    )
    const seg = html.slice(
      html.indexOf('aria-label="采样格式（全局）"'),
      html.indexOf('节点统计 ›'),
    )
    expect(seg).toMatch(/tc-segmented__btn--on"[^>]*>replay<\/button>/)
    expect(seg).not.toContain('disabled')
    // 悬停提示说明「仅限本机 localhost」（与同区其余动作控件的只读口径一致）
    expect(html).toContain('title="采样格式（全局，下一轮生效）')
    expect(html).toContain('只读模式：节点编辑/冒烟仅限本机 localhost')
  })

  // ★ 2026-12-02 用户：PPO worker 区域加「epoch 倍数」select，默认 auto、挡位 0.5x… 10x。
  //   auto = 各课 notebook 的 CFG.epoch_mult；其它 = 全局覆盖（不用重启 notebook cell）。
  it('epoch 倍数 select：PPO 块头内、缺省 auto、挡位齐全、显示服务端当前值', () => {
    const push: NodeView = {
      id: 'gpu1',
      url: 'http://gpu1',
      gpuPush: true,
      enabled: true,
      concurrency: 2,
      online: true,
      slow: false,
      codeHash: null,
      cpus: 8,
      disk: null,
      busy: false,
      lastContrib: 0,
    }
    const render = (epochMult?: number) =>
      renderToString(
        h(NodePills, {
          nodes: [push],
          epochMult: epochMult ?? null,
          onAction: () => {},
          onMore: () => {},
        }),
      )
    const html = render()
    const ppoStart = html.indexOf('tc-nodes__group--ppo')
    const headStart = html.indexOf('tc-nodes__grouphd', ppoStart)
    const head = html.slice(headStart, html.indexOf('</div>', headStart))
    expect(head).toContain('epoch 倍数')
    // ★ 2026-12-02 用户：放区域**右边**——住块头右端的 `.tc-nodes__epoch`
    //   （`margin-left:auto` 顶到最右，与「节点统计」深链同一套口径），
    //   在时间跨度选择/合计读数之后，而不是紧贴标题。
    expect(head).toContain('tc-nodes__epoch')
    expect(head.indexOf('aria-label="epoch 倍数（全局）"')).toBeGreaterThan(
      head.indexOf('aria-label="PPO 块时间跨度"'),
    )
    const rollHead = html.slice(html.indexOf('tc-nodes__group--rollout'), ppoStart)
    expect(rollHead).not.toContain('epoch 倍数')
    const seg = (src: string): string => {
      const start = src.indexOf('aria-label="epoch 倍数（全局）"')
      return src.slice(start, src.indexOf('</select>', start))
    }
    expect(seg(html).length).toBeGreaterThan(0)
    // 挡位：auto + 0.5x … 10x（含 1x —— 1x 不等于 auto：它把 notebook 的值压成 1 遍）
    expect(seg(html)).toMatch(/<option selected value="auto">auto<\/option>/)
    for (const n of [
      '0.5',
      '0.8',
      '1',
      '1.5',
      '2',
      '2.5',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
    ]) {
      expect(seg(html)).toContain(`<option value="${n}">${n}x</option>`)
    }
    // 缺省 auto 选中（epoch 这一枚 select 里只有一个挡位被选中）
    expect(seg(html).split(' selected').length - 1).toBe(1)
    // 显示服务端当前值
    expect(seg(render(2))).toMatch(/<option selected value="2">2x<\/option>/)
    // 右对齐的样式契约在 theme.css（SSR 不计算 CSS，这里只钉 class 在块头里的人）
  })

  it('没有 PPO 读数 ⇒ 不画 PPO 块（空壳标题会被读成「有东西没加载出来」）', () => {
    const html = renderToString(
      h(NodePills, { nodes: [], brief: null, onAction: () => {}, onMore: () => {} }),
    )
    expect(html).toContain('tc-nodes__group--rollout')
    expect(html).not.toContain('tc-nodes__group--ppo')
  })

  // ★ 2026-11-02（用户报障「push worker 节点还是混在了采样节点区域，如 colab-o 和 kaggleO」）：
  // 三类条目同住 rl-config `nodes[]`，身份只能由**能力键**判（`nodeRole`）——不是名字、也不是有没有并发数。
  it('NodePills 接入：push 节点（gpu_push / offline_push）只住 PPO 块，绝不进采样块', () => {
    const mk = (over: Partial<NodeView>): NodeView => ({
      id: 'a1',
      url: 'http://a1',
      gpuPush: false,
      enabled: true,
      concurrency: 2,
      online: true,
      slow: false,
      codeHash: null,
      cpus: 8,
      disk: null,
      busy: false,
      lastContrib: 3,
      ...over,
    })
    const html = renderToString(
      h(NodePills, {
        nodes: [
          mk({ id: 'a1' }),
          mk({ id: 'kaggleO', gpuPush: true, enabled: true, concurrency: 4 }),
          mk({ id: 'colab-o', offlinePush: true, enabled: false, online: null }),
        ],
        onAction: () => {},
        onMore: () => {},
      }),
    )
    const iRollout = html.indexOf('tc-nodes__group--rollout')
    const iPpo = html.indexOf('tc-nodes__group--ppo')
    expect(iRollout).toBeGreaterThan(-1)
    expect(iPpo).toBeGreaterThan(iRollout)
    const samplingBlock = html.slice(iRollout, iPpo)
    // 采样节点在采样块里；push 节点一个都不在（用户点名的那两枚）
    expect(samplingBlock).toContain('>a1</b>')
    for (const id of ['kaggleO', 'colab-o']) {
      expect(samplingBlock).not.toContain(`>${id}</b>`)
      expect(html.indexOf(`>${id}</b>`)).toBeGreaterThan(iPpo)
    }
    // 两条派发腿在 PPO 块里各自成徽章；值列是并行度/停用（不是「局」）
    const ppoBlock = html.slice(iPpo)
    expect(ppoBlock).toContain('GPU push')
    expect(ppoBlock).toContain('离线 push')
    expect(ppoBlock).toContain('4 并发')
    expect(ppoBlock).toContain('>停用</span>')
    // 停用的 push 节点**不**折进采样块的「停用 N」折叠桶（那会把它藏起来）；
    // 采样块里没有任何 push 行（`tc-row--push` 是它们的身份类）。
    expect(samplingBlock).not.toContain('tc-row--push')
    expect(samplingBlock).not.toContain('停用 1')
  })
})

// ────────────────────────── R3：PPO 侧统一扫描 + memo 前置（reload-perf W3） ──────────────────────────

describe('server/contribution · 统一扫描与 memo 前置（reload-perf W3）', () => {
  it('W3-①：账本清单消费同一份扫描（不再独立 readdir）——源码结构断言', () => {
    const raw = readFileSync(join(DASHBOARD_ROOT, 'src', 'server', 'contribution.ts'), 'utf-8')
    // 只看代码行（注释里解释「不再自己 readdirSync」——那不是回退）。
    const code = raw
      .split('\n')
      .filter(
        (l) =>
          !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*'),
      )
      .join('\n')
    expect(code).toContain('scanPoolStreams(')
    expect(code).not.toContain('readdirSync')
    expect(code).not.toContain('existsSync')
  })

  it('W3-②：memo 判定在读取之前——窗口内第二次调用**零读盘**', () => {
    const now = Date.now()
    const ts = (now - 60_000) / 1000
    withPoolRoot([], (root) => {
      mkdirSync(join(root, 'k25'), { recursive: true })
      writeFileSync(
        join(root, 'k25', 'training_log.jsonl'),
        `${JSON.stringify({ event: 'job_completed', job_id: 'j1', ts })}\n`,
        'utf8',
      )
      invalidatePpoAttributionMemo()
      const first = readPpoAttribution(now, 30_000)
      expect(first.ledgers).toBe(1)
      // 同一窗口内再调（指纹相同 ⇒ 一字节账本都不读）
      const second = readPpoAttribution(now + 1000, 30_000)
      expect(second).toBe(first) // 同一对象（memo 命中）
      // 跨过窗口 ⇒ 重读（拿到新事件）
      writeFileSync(
        join(root, 'k25', 'training_log.jsonl'),
        [
          JSON.stringify({ event: 'job_completed', job_id: 'j1', ts }),
          JSON.stringify({ event: 'job_result_accepted', job_id: 'j2', worker: 'w1', ts: ts + 1 }),
          JSON.stringify({ event: 'job_completed', job_id: 'j2', ts: ts + 2 }),
        ].join('\n') + '\n',
        'utf8',
      )
      const third = readPpoAttribution(now + 60_000, 30_000)
      expect(third.events.length).toBeGreaterThan(first.events.length)
    })
  })

  it('W3-③：同一拍内采样聚合与 PPO 只 walk 一次（scans 计数只增 1）', () => {
    const now = Date.now()
    withPoolRoot([{ name: 'k25', meta: [metaRow('a1', now - 5 * 60_000)] }], (root) => {
      mkdirSync(join(root, 'k25'), { recursive: true })
      writeFileSync(
        join(root, 'k25', 'training_log.jsonl'),
        `${JSON.stringify({ event: 'job_completed', job_id: 'j1', ts: (now - 60_000) / 1000 })}\n`,
        'utf8',
      )
      invalidateNodeHistoryMemo()
      invalidatePpoAttributionMemo()
      resetPoolHistoryCounters()
      aggregateNodeHistory(now)
      readPpoAttribution(now, 0)
      // 第一次调用 walk 了一次；第二次调用（PPO）命中扫描 memo ⇒ scans 仍是 1。
      expect(poolHistoryCounters().scans).toBe(1)
    })
  })
})

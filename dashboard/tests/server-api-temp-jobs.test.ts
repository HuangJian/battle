/** 「临时任务」只读列表（M4，plan/temp-training-jobs §4.6）。
 *
 *  钉三件事：
 *   · 本地记录 × 结果合并成行（终态看 result.json；无结果且无 hub ⇒ unknown）；
 *   · 坏记录 / 文件名与内容不自洽 ⇒ 跳过而不是抛；
 *   · `/api/temp-jobs` 路由在表里、GET 落到 handler（缺 handler 启动期就该抛）。
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildRouteTable, CONSOLE_ROUTES, type RouteHandlers } from '../src/server/route-table'
import {
  buildTempJobsView,
  buildTempJobLogView,
  fillMissingResultMetas,
  scanTempJobRecords,
  setTempJobArchived,
} from '../src/server/api'
import { hubStatusToTempState, summarizeTempJobRow } from '../src/web/view'
import {
  TEMP_PILL_STATE_TEXT,
  tempPillArchivable,
  tempPillLabel,
  tempPillTone,
} from '../src/web/app/panels/temp-job-pill'

const dirs: string[] = []
function fixtureDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'temp-jobs-test-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop()
    if (d) rmSync(d, { recursive: true, force: true })
  }
})

const JID = 'abc123def4567890'

function writeRecord(dir: string, rec: Record<string, unknown>, jid = JID): void {
  writeFileSync(path.join(dir, `${jid}.json`), JSON.stringify(rec), 'utf8')
}

describe('scanTempJobRecords', () => {
  it('空目录 ⇒ 空数组（不抛）', () => {
    expect(scanTempJobRecords(fixtureDir())).toEqual([])
  })

  it('合并 result.json；文件名与内容不自洽的记录跳过', () => {
    const dir = fixtureDir()
    writeRecord(dir, {
      jid: JID,
      ts: 1_700_000_000,
      script: 'probes/x.py',
      argv: ['--limit', '2'],
      timeout_sec: 120,
    })
    mkdirSync(path.join(dir, JID))
    writeFileSync(
      path.join(dir, JID, 'result.json'),
      JSON.stringify({
        exit_code: 0,
        duration_sec: 2.5,
        artifacts: [{ path: 'tmp/out/report.json' }],
      }),
      'utf8',
    )
    writeRecord(dir, { jid: 'ffffffffffffffff', ts: 1 }, '0000000000000000') // jid≠文件名 ⇒ 丢
    const rows = scanTempJobRecords(dir)
    expect(rows.length).toBe(1)
    expect(rows[0]?.jid).toBe(JID)
    expect(rows[0]?.result?.exitCode).toBe(0)
  })
})

describe('summarizeTempJobRow', () => {
  it('有结果 ⇒ 终态由 exit_code 决定；产物索引带上路径', () => {
    const row = summarizeTempJobRow({
      jid: JID,
      ts: 1_700_000_000,
      script: 'probes/x.py',
      argv: ['--epochs', '1'],
      timeout_sec: 60,
      result: { exitCode: 0, durationSec: 1.2, artifacts: [{ path: 'tmp/a.json' }] },
      hubStatus: null,
    })
    expect(row.state).toBe('done')
    expect(row.artifacts).toEqual(['tmp/a.json'])
    const failed = summarizeTempJobRow({
      jid: JID,
      script: 'x',
      argv: [],
      result: { exitCode: 137 },
      hubStatus: null,
    })
    expect(failed.state).toBe('failed')
  })

  it('归档标记进视图；未归档行 archived=false', () => {
    const base = {
      jid: JID,
      script: 'x',
      argv: [],
      result: { exitCode: 0 },
      hubStatus: null,
    }
    expect(summarizeTempJobRow(base).archived).toBe(false)
    const row = summarizeTempJobRow({ ...base, archivedAt: 1_700_000_000 })
    expect(row.archived).toBe(true)
    expect(row.archivedAt).toBe(1_700_000_000)
  })

  it('无结果时状态来自 hub；hub 也没答 ⇒ unknown（不编状态）', () => {
    expect(
      summarizeTempJobRow({ jid: JID, script: 'x', argv: [], result: null, hubStatus: 'leased' })
        .state,
    ).toBe('running')
    expect(
      summarizeTempJobRow({ jid: JID, script: 'x', argv: [], result: null, hubStatus: null }).state,
    ).toBe('unknown')
  })

  it('hub 状态映射：pending/cancelled 之外未知值不硬塞', () => {
    expect(hubStatusToTempState('pending')).toBe('queued')
    expect(hubStatusToTempState('cancelled')).toBe('cancelled')
    expect(hubStatusToTempState('weird')).toBe('unknown')
  })
})

describe('临时任务 pill（总览区，2026-12-07 用户口径）', () => {
  const row = (script: string, argv: string[]) =>
    summarizeTempJobRow({
      jid: 'abcdef1234567890',
      script,
      argv,
      result: null,
      hubStatus: 'pending',
    })

  it('名称：优先 `--out` 末段；否则脚本名去 .py；再退 jid 前 8 位', () => {
    expect(
      tempPillLabel(row('probes/p1c_v2_goal_action.py', ['--out', 'tmp/p1c-x104-s20261206-flat'])),
    ).toBe('p1c-x104-s20261206-flat')
    expect(tempPillLabel(row('probes/p1c_v2_goal_action.py', ['--epochs', '6']))).toBe(
      'p1c_v2_goal_action',
    )
    expect(
      tempPillLabel(
        summarizeTempJobRow({
          jid: 'ffffffffffffffff',
          script: '',
          argv: [],
          result: null,
          hubStatus: null,
        }),
      ),
    ).toBe('ffffffff')
  })

  it('只有终态能归档：排队/运行中不给归档键', () => {
    expect(tempPillArchivable('done')).toBe(true)
    expect(tempPillArchivable('failed')).toBe(true)
    expect(tempPillArchivable('cancelled')).toBe(true)
    expect(tempPillArchivable('queued')).toBe(false)
    expect(tempPillArchivable('running')).toBe(false)
    expect(tempPillArchivable('unknown')).toBe(false)
  })

  it('状态词与色调：排队=黄、运行/完成=绿、失败=红、其余灰', () => {
    expect(TEMP_PILL_STATE_TEXT.queued).toBe('排队中')
    expect(TEMP_PILL_STATE_TEXT.running).toBe('运行中')
    expect(tempPillTone('queued')).toBe('y')
    expect(tempPillTone('running')).toBe('g')
    expect(tempPillTone('done')).toBe('g')
    expect(tempPillTone('failed')).toBe('r')
    expect(tempPillTone('cancelled')).toBe('gray')
    expect(tempPillTone('unknown')).toBe('gray')
  })
})

describe('setTempJobArchived（归档只写展示标记）', () => {
  it('归档写 marker，scan 读出；恢复删 marker，result/log 原样保留', () => {
    const dir = fixtureDir()
    writeRecord(dir, { jid: JID, ts: 1, script: 'x', argv: [] })
    mkdirSync(path.join(dir, JID))
    writeFileSync(path.join(dir, JID, 'result.json'), JSON.stringify({ exit_code: 0 }), 'utf8')
    writeFileSync(path.join(dir, JID, 'log.txt'), 'keep me', 'utf8')

    const at = setTempJobArchived(JID, true, dir)
    expect(at).toBeNumber()
    expect(scanTempJobRecords(dir)[0]?.archivedAt).toBe(at)
    expect(summarizeTempJobRow({ ...scanTempJobRecords(dir)[0]!, hubStatus: null }).archived).toBe(
      true,
    )

    setTempJobArchived(JID, false, dir)
    expect(scanTempJobRecords(dir)[0]?.archivedAt).toBeNull()
    expect(existsSync(path.join(dir, JID, 'result.json'))).toBe(true)
    expect(existsSync(path.join(dir, JID, 'log.txt'))).toBe(true)
  })

  it('不存在/坏 jid 直接拒绝，不造孤儿标记', () => {
    const dir = fixtureDir()
    expect(() => setTempJobArchived(JID, true, dir)).toThrow('不存在')
    expect(() => setTempJobArchived('bad', true, dir)).toThrow('坏 jid')
    expect(existsSync(path.join(dir, JID, 'archived.json'))).toBe(false)
  })
})

describe('buildTempJobsView', () => {
  it('空记录目录 ⇒ rows:[]，形状稳定', async () => {
    const v = await buildTempJobsView(fixtureDir())
    expect(v.rows).toEqual([])
    expect(typeof v.hubReachable).toBe('boolean')
  })
})

describe('fillMissingResultMetas（hub done 但 exit≠0，2026-12-07）', () => {
  it('只对 done 且本地无 result 的行拉一次；归档后下一轮不再请求', async () => {
    const dir = fixtureDir()
    writeRecord(dir, { jid: JID, ts: 1, script: 'x', argv: [] })
    const statuses = new Map<string, string | null>([[JID, 'done']])
    const calls: string[] = []
    const metas = await fillMissingResultMetas(
      dir,
      scanTempJobRecords(dir),
      statuses,
      async (jid) => {
        calls.push(jid)
        return { exitCode: 1, durationSec: 2.0, artifacts: [] }
      },
    )
    expect(calls).toEqual([JID])
    expect(metas.get(JID)?.exitCode).toBe(1)

    // 归档到 <jid>/result.json ⇒ 下一轮 scan 直接读到，状态判 failed
    const rows = scanTempJobRecords(dir)
    expect(rows[0]?.result?.exitCode).toBe(1)
    expect(summarizeTempJobRow({ ...rows[0]!, hubStatus: 'done' }).state).toBe('failed')

    const calls2: string[] = []
    await fillMissingResultMetas(dir, rows, statuses, async (jid) => {
      calls2.push(jid)
      return null
    })
    expect(calls2).toEqual([])
  })

  it('未 done 的行不拉 result（排队/在跑不产生请求）', async () => {
    const dir = fixtureDir()
    writeRecord(dir, { jid: JID, ts: 1, script: 'x', argv: [] })
    const calls: string[] = []
    await fillMissingResultMetas(
      dir,
      scanTempJobRecords(dir),
      new Map([[JID, 'leased']]),
      async (jid) => {
        calls.push(jid)
        return { exitCode: 0, durationSec: null, artifacts: [] }
      },
    )
    expect(calls).toEqual([])
  })
})

describe('temp-job-archive 动作', () => {
  it('坏 jid 400；记录不存在 404（不写孤儿归档标记）', async () => {
    const { routeAction } = await import('../src/server/api/route')
    const bad = await routeAction('temp-job-archive', { jobId: 'bad' })
    expect(bad?.status).toBe(400)
    const missing = await routeAction('temp-job-archive', { jobId: '0123456789abcdef' })
    expect(missing?.status).toBe(404)
  })
})

describe('hubJobStatus', () => {
  it('读 hub wire 的 `state`（旧实现读 status ⇒ 面板全 unknown）', async () => {
    const { hubJobStatus } = await import('../src/stack/hub-admin')
    const srv = Bun.serve({
      port: 0,
      fetch: () => Response.json({ job_id: JID, state: 'pending', landed: false }),
    })
    try {
      expect(await hubJobStatus(`http://127.0.0.1:${srv.port}`, '', JID)).toBe('pending')
    } finally {
      void srv.stop(true)
    }
  })
})

describe('hubJobLiveLog', () => {
  it('读 `GET /jobs/{id}/log` 的 tail（运行中日志，2026-12-07）', async () => {
    const { hubJobLiveLog } = await import('../src/stack/hub-admin')
    const srv = Bun.serve({
      port: 0,
      fetch: () => Response.json({ job_id: JID, tail: 'live-tail' }),
    })
    try {
      expect(await hubJobLiveLog(`http://127.0.0.1:${srv.port}`, '', JID)).toBe('live-tail')
    } finally {
      void srv.stop(true)
    }
  })
})

describe('buildTempJobLogView（点 pill 看日志，2026-12-07）', () => {
  const LOG_JID = 'a1b2c3d4e5f60718'

  it('优先 log.txt；其次 result.json 的 log.tail；都没有 ⇒ 明确说明', () => {
    const dir = fixtureDir()
    const none = buildTempJobLogView(LOG_JID, dir)
    expect(none.source).toBe('none')
    expect(none.message).toContain('尚无日志回传')

    mkdirSync(path.join(dir, LOG_JID))
    writeFileSync(
      path.join(dir, LOG_JID, 'result.json'),
      JSON.stringify({ log: { tail: 'from result' } }),
    )
    const fromResult = buildTempJobLogView(LOG_JID, dir)
    expect(fromResult.source).toBe('result')
    expect(fromResult.log).toContain('from result')

    writeFileSync(path.join(dir, LOG_JID, 'log.txt'), 'from local')
    const fromLocal = buildTempJobLogView(LOG_JID, dir)
    expect(fromLocal.source).toBe('local')
    expect(fromLocal.log).toBe('from local')
  })

  it('坏 jid 直接抛（路由层翻 400，不落路径拼接）', () => {
    expect(() => buildTempJobLogView('../etc', fixtureDir())).toThrow()
    expect(() => buildTempJobLogView('zzzz', fixtureDir())).toThrow()
  })
})

describe('GET /api/temp-jobs 路由', () => {
  it('在路由表里，且 GET 命中 handler（缺 handler 会在 buildRouteTable 抛）', async () => {
    const route = CONSOLE_ROUTES.find((r) => r.path === '/api/temp-jobs')
    expect(route?.methods).toEqual(['GET'])

    const handlers: RouteHandlers<() => Response> = Object.fromEntries(
      CONSOLE_ROUTES.map((r) => [
        r.path,
        {
          GET: () => new Response('{}', { status: 200 }),
          POST: () => new Response('{}', { status: 200 }),
        },
      ]),
    ) as RouteHandlers<() => Response>
    handlers['/api/temp-jobs'] = {
      GET: () =>
        new Response(JSON.stringify({ rows: [{ jid: JID }], hubBase: '', hubReachable: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    }
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      routes: buildRouteTable(CONSOLE_ROUTES, handlers),
    })
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/api/temp-jobs`)
      expect(r.status).toBe(200)
      const body = (await r.json()) as { rows: Array<{ jid: string }> }
      expect(body.rows[0]?.jid).toBe(JID)
    } finally {
      void server.stop(true)
    }
  })
})

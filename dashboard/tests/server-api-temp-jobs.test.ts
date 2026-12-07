/** 「临时任务」只读列表（M4，plan/temp-training-jobs §4.6）。
 *
 *  钉三件事：
 *   · 本地记录 × 结果合并成行（终态看 result.json；无结果且无 hub ⇒ unknown）；
 *   · 坏记录 / 文件名与内容不自洽 ⇒ 跳过而不是抛；
 *   · `/api/temp-jobs` 路由在表里、GET 落到 handler（缺 handler 启动期就该抛）。
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildRouteTable, CONSOLE_ROUTES, type RouteHandlers } from '../src/server/route-table'
import { buildTempJobsView, scanTempJobRecords } from '../src/server/api'
import { hubStatusToTempState, summarizeTempJobRow } from '../src/web/view'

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

describe('buildTempJobsView', () => {
  it('空记录目录 ⇒ rows:[]，形状稳定', async () => {
    const v = await buildTempJobsView(fixtureDir())
    expect(v.rows).toEqual([])
    expect(typeof v.hubReachable).toBe('boolean')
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
      server.stop(true)
    }
  })
})

/**
 * dist-job CLI 的 fake-node HTTP 验收（不起真节点/不 spawn）：
 *   - 正常分派：入口闭包 + `--include` 进 bundle，逐局结果写 JSONL（meta 首行）；
 *   - `--resume`：meta 全字段绑定，只补缺失的 id；
 *   - `>100` 集群闸门：只有 self 节点 ⇒ 打包前 exit 2，零上传；
 *   - resume 身份不符 / include 路径穿越 ⇒ 失败且不分派。
 */
import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { backendOfResult, main } from '../../tools/sim/dist-job'

interface FakeTask {
  id: number
  game: number
  seed: number
  stage?: number
  params: Record<string, string>
}

interface NodeState {
  bundles: Map<string, Uint8Array>
  uploads: number
  tasks: FakeTask[]
  jobs: string[]
  jobFresh: number[]
  failPing: boolean
  failTaskAfter: number | null
}

interface Harness {
  repo: string
  cfg: string
  server: ReturnType<typeof Bun.serve>
  state: NodeState
  lines: string[]
  close: () => void
}

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-job-'))
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'util.ts'), 'export const bump = (n: number) => n + 1\n')
  fs.mkdirSync(path.join(dir, 'tools', 'sim'), { recursive: true })
  fs.copyFileSync(
    path.resolve(import.meta.dir, '..', '..', 'tools', 'sim', 'sim-job-serve.ts'),
    path.join(dir, 'tools', 'sim', 'sim-job-serve.ts'),
  )
  fs.mkdirSync(path.join(dir, 'tmp'))
  fs.writeFileSync(
    path.join(dir, 'tmp', 'entry.ts'),
    "import { bump } from '../src/util'\n" +
      'export function runOne(task: { seed: number }) {\n' +
      '  return { seed: task.seed, bumped: bump(task.seed) }\n' +
      '}\n',
  )
  fs.mkdirSync(path.join(dir, 'data'))
  fs.writeFileSync(path.join(dir, 'data', 'weights.json'), '{"w":1}\n')
  return dir
}

function makeHarness(nodeId = 'fake'): Harness {
  const repo = makeRepo()
  const state: NodeState = {
    bundles: new Map(),
    uploads: 0,
    tasks: [],
    jobs: [],
    jobFresh: [],
    failPing: false,
    failTaskAfter: null,
  }
  const lines: string[] = []
  const results = new Map<string, unknown>()
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (req.headers.get('authorization') !== 'Bearer test-key')
        return json({ error: 'unauthorized' }, 401)
      if (url.pathname === '/v1/ping') {
        if (state.failPing) return json({ error: 'down' }, 503)
        return json({ jobSupport: true, workers: 4, diskLevel: 'ok' })
      }
      if (url.pathname === '/v1/bundle') {
        const sha = url.searchParams.get('sha') ?? ''
        if (req.method === 'GET') return json({ cached: state.bundles.has(sha) })
        if (req.method === 'POST') {
          state.uploads++
          state.bundles.set(sha, new Uint8Array(await req.arrayBuffer()))
          return json({ ok: true, codeHash: sha, cached: false })
        }
      }
      if (url.pathname === '/v1/job' && req.method === 'POST') {
        const body = (await req.json()) as { jobId: string; freshEvery?: number }
        state.jobs.push(body.jobId)
        state.jobFresh.push(body.freshEvery ?? 0)
        return json({ ok: true, jobId: body.jobId })
      }
      if (url.pathname === '/v1/job/task' && req.method === 'POST') {
        const body = (await req.json()) as { jobId: string; task: FakeTask }
        if (state.failTaskAfter !== null && state.tasks.length >= state.failTaskAfter)
          return json({ error: 'task failed' }, 500)
        state.tasks.push(body.task)
        const token = `${body.jobId}:${body.task.id}`
        results.set(token, {
          id: body.task.id,
          ok: true,
          result: { win: body.task.seed % 2 === 0, seed: body.task.seed, backend: 'native' },
          elapsedMs: 1,
        })
        return json({ status: 'accepted', token }, 202)
      }
      if (url.pathname === '/v1/job/result' && req.method === 'GET') {
        const token = url.searchParams.get('token') ?? ''
        const result = results.get(token)
        if (!result) return json({ error: 'unknown' }, 404)
        return json(result)
      }
      return json({ error: 'not found' }, 404)
    },
  })
  const cfg = path.join(repo, 'nodes.json')
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      nodes: [
        {
          id: nodeId,
          url: `http://127.0.0.1:${server.port}`,
          authKey: 'test-key',
          enabled: true,
          concurrency: 4,
        },
      ],
    }),
  )
  return {
    repo,
    cfg,
    server,
    state,
    lines,
    close: () => server.stop(true),
  }
}

const servers: Harness[] = []
afterEach(() => {
  for (const h of servers.splice(0)) h.close()
})

function harness(nodeId = 'fake'): Harness {
  const h = makeHarness(nodeId)
  servers.push(h)
  return h
}

function baseArgs(h: Harness, extra: string[] = []): string[] {
  return [
    '--entry',
    'tmp/entry.ts',
    '--games',
    '3',
    '--seed0',
    '10',
    '--out',
    'out.jsonl',
    '--include',
    'data/weights.json',
    '--nodes-config',
    h.cfg,
    ...extra,
  ]
}

async function run(h: Harness, argv: string[]): Promise<number> {
  return main(argv, {
    repoRoot: h.repo,
    cwd: h.repo,
    cores: 2,
    log: (line) => h.lines.push(line),
    err: (line) => h.lines.push(line),
  })
}

function readRows(h: Harness, file = 'out.jsonl'): Array<Record<string, unknown>> {
  return fs
    .readFileSync(path.join(h.repo, file), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('dist-job：include + 分派 + resume', () => {
  it('bundle 含入口闭包与 --include 数据；JSONL 首行 meta，逐局结果保留保留键', async () => {
    const h = harness()
    expect(await run(h, baseArgs(h))).toBe(0)
    expect(h.state.uploads).toBe(1)
    // 分派是并发的：节点收到任务的顺序不保证，但 id/seed 集合必须完整。
    expect(h.state.tasks.map((task) => task.seed).sort((a, b) => a - b)).toEqual([10, 11, 12])

    const rows = readRows(h)
    expect(rows).toHaveLength(4)
    const meta = rows[0]!
    expect(meta.__meta).toBe(true)
    expect(meta.entry).toBe('tmp/entry.ts')
    expect(meta.tasks).toBe(3)

    for (const [index, row] of rows.slice(1).entries()) {
      expect(row.id).toBe(index)
      expect(row.ok).toBe(true)
      expect(row.seed).toBe(10 + index)
      expect(row.win).toBe((10 + index) % 2 === 0)
      expect(row.node).toBe('fake')
      expect(row.jobId).toBe(meta.jobId as string)
      expect(row.bundleHash).toBe(meta.bundleHash as string)
      expect(row.backend).toBe('native')
    }

    const uploaded = [...h.state.bundles.values()][0]!
    const bundle = JSON.parse(gunzipSync(Buffer.from(uploaded)).toString('utf8')) as {
      entries: Array<{ p: string }>
    }
    const paths = bundle.entries.map((entry) => entry.p)
    expect(paths).toContain('tmp/entry.ts')
    expect(paths).toContain('src/util.ts')
    expect(paths).toContain('data/weights.json')
  })

  it('--fresh-every 透传到 /v1/job（节点侧按局换 worker）', async () => {
    const h = harness()
    expect(await run(h, [...baseArgs(h), '--fresh-every', '2'])).toBe(0)
    expect(h.state.jobFresh).toEqual([2])
  })

  it('--nodes a,b 是 --node 的逗号别名；只向命中的节点分派', async () => {
    const h = harness()
    expect(await run(h, [...baseArgs(h), '--nodes', 'fake'])).toBe(0)
    expect(h.state.tasks).toHaveLength(3)
  })

  it('--tasks：自定义 id/stage/params 原样下发，行数计入闸门', async () => {
    const h = harness()
    fs.writeFileSync(
      path.join(h.repo, 'tasks.jsonl'),
      [
        JSON.stringify({ id: 5, game: 0, seed: 1, stage: 7, params: { arm: 'a' } }),
        JSON.stringify({ id: 9, game: 1, seed: 2, stage: 8 }),
      ].join('\n'),
    )
    const argv = [
      '--entry',
      'tmp/entry.ts',
      '--tasks',
      'tasks.jsonl',
      '--out',
      'tasks-out.jsonl',
      '--nodes-config',
      h.cfg,
      '--param',
      'run=x',
    ]
    expect(await run(h, argv)).toBe(0)
    const received = [...h.state.tasks].sort((a, b) => a.id - b.id)
    expect(received.map((task) => task.id)).toEqual([5, 9])
    expect(received[0]!.stage).toBe(7)
    expect(received[0]!.params).toEqual({ run: 'x', arm: 'a' })
    expect(received[1]!.params).toEqual({ run: 'x' })
    expect(
      readRows(h, 'tasks-out.jsonl')
        .slice(1)
        .map((row) => row.id),
    ).toEqual([5, 9])
  })

  it('--resume 绑定 meta：只补缺失 id，不重跑已完成局', async () => {
    const h = harness()
    expect(await run(h, baseArgs(h))).toBe(0)
    h.state.tasks.length = 0

    expect(await run(h, baseArgs(h, ['--resume']))).toBe(0)
    expect(h.state.tasks).toHaveLength(0)
    expect(readRows(h)).toHaveLength(4)
  })

  it('--resume 的 bundle/job 身份变了 ⇒ 拒绝续跑，且不分派', async () => {
    const h = harness()
    expect(await run(h, baseArgs(h))).toBe(0)
    h.state.tasks.length = 0

    const argv = baseArgs(h, ['--resume', '--games', '2'])
    expect(await run(h, argv)).toBe(2)
    expect(h.state.tasks).toHaveLength(0)
  })
})

describe('dist-job：backend 契约', () => {
  it('backend 首选、feat 兼容；缺失/非法值一律 unknown', () => {
    expect(backendOfResult({ backend: 'native' })).toBe('native')
    expect(backendOfResult({ feat: 'wasm' })).toBe('wasm')
    expect(backendOfResult({ backend: 'ts', feat: 'wasm' })).toBe('ts')
    expect(backendOfResult({ backend: 'cuda' })).toBe('unknown')
    expect(backendOfResult({})).toBe('unknown')
    expect(backendOfResult(42)).toBe('unknown')
  })
})

describe('dist-job：>100 集群闸门', () => {
  it('101 局且只有 self 节点 ⇒ 打包前 exit 2，零上传/零任务', async () => {
    const h = harness('self')
    const argv = [
      '--entry',
      'tmp/entry.ts',
      '--games',
      '101',
      '--out',
      'out.jsonl',
      '--nodes-config',
      h.cfg,
    ]
    expect(await run(h, argv)).toBe(2)
    expect(h.state.uploads).toBe(0)
    expect(h.state.tasks).toHaveLength(0)
    expect(h.lines.join('\n')).toContain('ab-scale')
  })

  it('include 路径穿越在打包前失败', async () => {
    const h = harness()
    const argv = baseArgs(h, ['--include', '../outside.json'])
    expect(await run(h, argv)).toBe(2)
    expect(h.state.uploads).toBe(0)
  })
})

describe('dist-job：节点全失败与本机 fallback', () => {
  it('≤100 且全节点不可用 ⇒ --local-slots 本机同 wrapper 跑完', async () => {
    const h = harness()
    h.state.failPing = true
    expect(await run(h, [...baseArgs(h), '--local-slots', '1'])).toBe(0)
    expect(h.state.tasks).toHaveLength(0)
    const rows = readRows(h).slice(1)
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => row.ok === true && row.node === 'local')).toBe(true)
    expect(rows.map((row) => row.seed).sort((a, b) => Number(a) - Number(b))).toEqual([10, 11, 12])
    expect(h.lines.join('\n')).toContain('local fallback used')
  })

  it('>100 且节点中途全部掉线 ⇒ 直接失败，不本地续跑；保留已完成行', async () => {
    const h = harness()
    h.state.failTaskAfter = 1
    const argv = [
      '--entry',
      'tmp/entry.ts',
      '--games',
      '101',
      '--out',
      'out.jsonl',
      '--nodes-config',
      h.cfg,
      '--workers',
      '1',
      '--inflight',
      '1',
      '--local-slots',
      '1',
    ]
    expect(await run(h, argv)).toBe(1)
    const rows = readRows(h).slice(1)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.node).toBe('fake')
    expect(h.lines.join('\n')).toContain('>100 games never fall back to local')
    expect(h.lines.join('\n')).not.toContain('local fallback:')
  })
})

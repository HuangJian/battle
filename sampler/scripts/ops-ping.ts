/**
 * ops-ping.ts — rollout 节点连通性/运维 CLI（/v1/update、/v1/restart）。
 *
 * 用法：bun sampler/scripts/ops-ping.ts [--node mac] [--branch intent-ai]
 *   --pull  执行一次 /v1/update（git pull 指定 branch）
 *   --restart 执行一次 /v1/restart（重启 agent，应用最新代码）
 * 缺省只 ping 各节点报告存活/版本。
 *
 * 从 `sampler/test-dist-ops.ts` 迁来（W4-3）：名字不再伪装成测试，且按 `import.meta.dir`
 * 定位仓库根读取 `nn-training/rl-config.json`——不再依赖调用方 cwd。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { scriptArgs } from '../agent/config'

const argv = scriptArgs()
const arg = (n: string, fb?: string) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : fb
}
const only = arg('node', 'mac')
const doPull = argv.includes('--pull')
const doRestart = argv.includes('--restart')
const branch = arg('branch', '')

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..')
const cfg = JSON.parse(
  readFileSync(path.join(REPO_ROOT, 'nn-training/rl-config.json'), 'utf8'),
) as {
  nodes: Array<{
    id: string
    url: string
    authKey: string
    concurrency?: number
    enabled?: boolean
  }>
}

async function ping(n: {
  id: string
  url: string
  authKey: string
}): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(`${n.url}/v1/ping`, {
      headers: { Authorization: `Bearer ${n.authKey}` },
      signal: AbortSignal.timeout(5000),
    })
    if (r.status !== 200) return { http: r.status } as Record<string, unknown>
    return (await r.json()) as Record<string, unknown>
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) } as Record<string, unknown>
  }
}

const targets = cfg.nodes.filter((n) => only === 'all' || n.id === only)
for (const n of targets) {
  console.log(`=== node ${n.id} (${n.url}) ===`)
  const p0 = await ping(n)
  console.log('ping:', JSON.stringify(p0))
  if (doPull) {
    try {
      const r = await fetch(`${n.url}/v1/update`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${n.authKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: branch || undefined }),
        signal: AbortSignal.timeout(150_000),
      })
      console.log('update:', r.status, await r.text())
    } catch (e) {
      console.log('update error:', e instanceof Error ? e.message : String(e))
    }
  }
  if (doRestart) {
    try {
      const r = await fetch(`${n.url}/v1/restart`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${n.authKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pullBranch: branch || undefined, delayMs: 800 }),
        signal: AbortSignal.timeout(30_000),
      })
      console.log('restart:', r.status, await r.text())
    } catch (e) {
      console.log('restart error:', e instanceof Error ? e.message : String(e))
    }
    await new Promise((res) => setTimeout(res, 6000))
    const p1 = await ping(n)
    console.log('re-ping after restart:', JSON.stringify(p1))
  }
}

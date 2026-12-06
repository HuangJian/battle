/**
 * WeightStore（W3-3）：POST 落盘 / kept / 驱逐 / 重启回查 / 在飞文件集合。
 *
 * 这些路径原先分散在入口与纯函数之间；现在 store 是唯一写者，测试直接钉工厂契约。
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createWeightStore, WEIGHT_BUCKETS_PER_KIND, weightFileBase } from '../agent/weights'
import { REPO_ROOT } from '../codehash-files'

function tmpDir(tag: string): string {
  const parent = join(REPO_ROOT, 'tmp', 'pytest-tmp')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, `weights-store-${tag}-`))
}

function body(tag: string): { sha: string; bytes: Buffer } {
  const bytes = Buffer.from(`weights-${tag}`)
  return { sha: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'), bytes }
}

describe('WeightStore', () => {
  it('put：首写落盘 + 进桶；同 sha 第二次 kept 不重写', () => {
    const dir = tmpDir('put')
    try {
      const made = body('a')
      const store = createWeightStore({ dir, log: () => {} })
      const first = store.put('rollout', made.sha, made.bytes, 'it1', 'c1')
      expect(first).toEqual({ cache: 'purged', bucketSize: 1 })
      expect(existsSync(join(dir, weightFileBase('rollout', made.sha)))).toBe(true)
      expect(store.get('rollout', made.sha, 'c1')?.iterId).toBe('it1')
      const second = store.put('rollout', made.sha, Buffer.from('different'), 'it2', 'c1')
      expect(second).toEqual({ cache: 'kept' })
      // 文件保持首写内容（kept 不得覆盖）
      expect(store.get('rollout', made.sha, 'c1')?.iterId).toBe('it1')
      expect([...store.liveFiles()]).toEqual([weightFileBase('rollout', made.sha)])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('新实例（模拟重启）：内存空 → get/latest 从盘回查并回填，日志只打一次', () => {
    const dir = tmpDir('rehydrate')
    try {
      const made = body('b')
      const goal = body('g')
      const writer = createWeightStore({ dir, log: () => {} })
      writer.put('intent', made.sha, made.bytes, 'it9')
      writer.put('goal', goal.sha, goal.bytes, 'it10')

      const logs: string[] = []
      const reader = createWeightStore({ dir, log: (l) => logs.push(l) })
      expect(reader.get('intent', made.sha)?.sha).toBe(made.sha)
      expect(reader.get('intent', made.sha)?.sha).toBe(made.sha)
      expect(logs.filter((l) => l.includes('rehydrated')).length).toBe(1)
      expect(reader.latest('goal')?.sha).toBe(goal.sha)
      expect(reader.latest('goal')?.sha).toBe(goal.sha)
      expect(logs.filter((l) => l.includes('rehydrated latest')).length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it(`桶超过 ${WEIGHT_BUCKETS_PER_KIND} 份：驱逐最旧并删文件`, () => {
    const dir = tmpDir('evict')
    try {
      const store = createWeightStore({ dir, log: () => {} })
      const made = Array.from({ length: WEIGHT_BUCKETS_PER_KIND + 1 }, (_, i) => body(`e${i}`))
      for (const m of made) store.put('rollout', m.sha, m.bytes, 'it')
      const files = readdirSync(dir).filter((n) => n.startsWith('weights-rollout-'))
      expect(files.length).toBe(WEIGHT_BUCKETS_PER_KIND)
      expect(existsSync(join(dir, weightFileBase('rollout', made[0].sha)))).toBe(false)
      expect(store.get('rollout', made[0].sha)).toBeNull()
      expect(store.liveFiles().size).toBe(WEIGHT_BUCKETS_PER_KIND)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * 权重桶存储（W3-3）：内存桶 + 磁盘回查 + retention 的单一实现。
 *
 * 为什么成对抽：POST 落盘、`weightsOf` 回查、`latestWeightsOfKind` 选最新、boot 清扫的
 * 「谁还在用」都读写同一份桶；散在入口里时任何一处漏调用都会造成 409 或误删。
 * 工厂注入工作目录与日志，状态住闭包；纯函数（文件名/键校验/读盘）仍导出给诊断工具。
 */
import fs from 'node:fs'
import path from 'node:path'
import { bucketKey, findSha, latestOfKind } from '../weight-buckets'
import { WORK_DIR } from './paths'

export const WEIGHT_BUCKETS_PER_KIND = 64

export interface WeightsState {
  sha: string
  iterId: string
  file: string
}

/** 权重文件基名（POST 落盘、磁盘回查、retention 清理必须同名）。 */
export function weightFileBase(kind: string, sha: string): string {
  return `weights-${kind}-${sha.slice(0, 16)}.json`
}

/** kind 合法性（kind 直接进文件名 ⇒ 防路径穿越）。 */
export function kindOk(kind: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/.test(kind)
}

/** 键合法性（kind 进文件名 + sha 必须是全量 64 hex）。 */
export function weightsKeyOk(kind: string, sha: string): boolean {
  return kindOk(kind) && /^[0-9a-f]{64}$/.test(sha)
}

/** 磁盘回查：按字节重算 sha256，全量一致才算命中（文件名只有 16 hex 前缀）。 */
export function readWeightsFile(
  kind: string,
  sha: string,
  dir: string = WORK_DIR,
): WeightsState | null {
  if (!weightsKeyOk(kind, sha)) return null
  const file = path.join(dir, weightFileBase(kind, sha))
  try {
    const bytes = fs.readFileSync(file)
    if (new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== sha) return null
    return { sha, iterId: '', file }
  } catch {
    return null
  }
}

/** 桶满驱逐最旧；文件尽力删（忙时留给 retention 扫）。 */
export function evictWeightBucket(bucket: Map<string, WeightsState>): void {
  while (bucket.size > WEIGHT_BUCKETS_PER_KIND) {
    const oldestSha = bucket.keys().next().value as string
    const oldest = bucket.get(oldestSha)
    bucket.delete(oldestSha)
    if (oldest) {
      try {
        fs.rmSync(oldest.file, { force: true })
      } catch {
        /* in-flight game holds the handle — best effort */
      }
    }
  }
}

/** 磁盘上的「最新一份」该 kind 权重（mtime 最新 + 内容 sha 与文件名前缀一致）。 */
export function latestWeightsOnDisk(kind: string, dir: string): WeightsState | null {
  if (!kindOk(kind)) return null
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  const re = new RegExp(`^weights-${kind}-([0-9a-f]{16})\\.json$`)
  const cands: { file: string; prefix: string; mtimeMs: number }[] = []
  for (const n of names) {
    const m = re.exec(n)
    if (!m) continue
    const file = path.join(dir, n)
    try {
      cands.push({ file, prefix: m[1]!, mtimeMs: fs.statSync(file).mtimeMs })
    } catch {
      /* 并发删除 — 跳过该候选 */
    }
  }
  if (cands.length > 1) cands.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const c of cands) {
    try {
      const sha = new Bun.CryptoHasher('sha256').update(fs.readFileSync(c.file)).digest('hex')
      if (sha.slice(0, 16) !== c.prefix) continue
      return { sha, iterId: '', file: c.file }
    } catch {
      /* 读不到 — 试下一个候选 */
    }
  }
  return null
}

/** 探针纯函数：该 kind 桶是否已持有 sha。 */
export function weightsCachedInBucket(
  bucket: Map<string, unknown> | undefined,
  sha: string,
): boolean {
  return Boolean(sha) && (bucket?.has(sha) ?? false)
}

export interface WeightStore {
  /** 内存桶 → 磁盘回查；命中即回填并驱逐超限桶。 */
  get(kind: string, wver: string, course?: string, dir?: string): WeightsState | null
  /** 最新桶（intent/goal 评估）；桶空则取盘上 mtime 最新。 */
  latest(kind: string, dir?: string): WeightsState | null
  /** POST：已缓存返回 kept；否则写盘 + 进桶 + 驱逐，返回桶大小。 */
  put(
    kind: string,
    sha: string,
    bytes: Uint8Array,
    iterId: string,
    course?: string,
  ): { cache: 'kept' } | { cache: 'purged'; bucketSize: number }
  /** boot 清扫的在飞集合（文件名）。 */
  liveFiles(): Set<string>
}

export interface WeightStoreOptions {
  dir?: string
  log?: (line: string) => void
}

export function createWeightStore(opts: WeightStoreOptions = {}): WeightStore {
  const dir = opts.dir ?? WORK_DIR
  const log = opts.log ?? (() => {})
  const byBucket: Map<string, Map<string, WeightsState>> = new Map()

  function bucketFor(course: string, kind: string): Map<string, WeightsState> {
    const bkey = bucketKey(course, kind)
    let bucket = byBucket.get(bkey)
    if (!bucket) {
      bucket = new Map()
      byBucket.set(bkey, bucket)
    }
    return bucket
  }

  return {
    get(kind, wver, course = '', readDir = dir) {
      const hit = findSha(byBucket, course, kind, wver)
      if (hit) return hit
      const fromDisk = readWeightsFile(kind, wver, readDir)
      if (!fromDisk) return null
      const target = bucketFor(course, kind)
      target.set(wver, fromDisk)
      evictWeightBucket(target)
      log(
        `[sampler-agent] weights[course=${course || '-'} kind=${kind}] rehydrated ` +
          `${wver.slice(0, 12)}… from disk (in-memory bucket was empty — agent restarted)`,
      )
      return fromDisk
    },

    latest(kind, readDir = dir) {
      const latest = latestOfKind(byBucket, kind)
      if (latest) return latest
      const fromDisk = latestWeightsOnDisk(kind, readDir)
      if (!fromDisk) return null
      const target = bucketFor('', kind)
      if (!target.has(fromDisk.sha)) {
        target.set(fromDisk.sha, fromDisk)
        evictWeightBucket(target)
      }
      log(
        `[sampler-agent] weights[${kind}] rehydrated latest ${fromDisk.sha.slice(0, 12)}… from disk` +
          ' (in-memory bucket was empty — agent restarted)',
      )
      return fromDisk
    },

    put(kind, sha, bytes, iterId, course = '') {
      const bucket = bucketFor(course, kind)
      if (bucket.has(sha)) return { cache: 'kept' }
      const file = path.join(dir, weightFileBase(kind, sha))
      fs.writeFileSync(file, bytes)
      bucket.set(sha, { sha, iterId, file })
      evictWeightBucket(bucket)
      return { cache: 'purged', bucketSize: bucket.size }
    },

    liveFiles() {
      const live = new Set<string>()
      for (const bucket of byBucket.values())
        for (const ws of bucket.values()) live.add(path.basename(ws.file))
      return live
    },
  }
}

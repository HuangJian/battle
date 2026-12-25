/**
 * 内容寻址 bundle 仓库（节点侧落盘）：`<dir>/<bundleHash>/`。
 *
 * `sampler/code-snapshot.ts` 负责形状/路径/逐文件 sha/整体 digest；这里只做原子落盘：
 *   - 先写 `<dir>/.tmp-<hash>-<pid>-<rand>/`，全写完再 rename 到最终目录；
 *   - 目标已存在 ⇒ 丢弃临时目录、返回 cached（同 hash 内容相同，不重复解包）；
 *   - 解包失败/中断不会留下半个 `<hash>` 目录。
 *
 * 目录是**只读**的作业代码根：entry/include 数据都在里面，作业可写目录由 JobManager 另建。
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DevBundleError, parseDevBundle, planExtract, type DevBundle } from '../code-snapshot'

export interface BundleStore {
  readonly dir: string
  has(codeHash: string): boolean
  rootFor(codeHash: string): string
  /**
   * 校验并落盘。`expectedHash`（可选）必须与 bundle 头一致，否则 422。
   * 返回的 `root` 恒为 `<dir>/<codeHash>`。
   */
  ensure(
    raw: Uint8Array,
    expectedHash?: string,
  ): { codeHash: string; root: string; cached: boolean; entries: number }
  /**
   * 只保留最近 `keep` 个（按目录 mtime），返回被删的 hash。
   * `protect` 里的 hash 是活跃引用（在飞/可重建的作业 + activeCode）：再多也不删。
   */
  prune(keep: number, protect?: Iterable<string>): string[]
  /** 已落盘的完整快照数 + 字节数（`/v1/status.codeCache`；只读盘、不触发清理）。 */
  stats(): { snapshots: number; bytes: number }
}

const HASH64 = /^[0-9a-f]{64}$/

function removeQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

function dirBytes(p: string): number {
  let total = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(p, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const abs = path.join(p, e.name)
    if (e.isDirectory()) total += dirBytes(abs)
    else if (e.isFile()) {
      try {
        total += fs.statSync(abs).size
      } catch {
        /* raced away */
      }
    }
  }
  return total
}

export function createBundleStore(opts: {
  dir: string
  log?: (line: string) => void
}): BundleStore {
  const log = opts.log ?? (() => {})

  function ensure(raw: Uint8Array, expectedHash?: string) {
    const bundle: DevBundle = parseDevBundle(raw)
    if (expectedHash && expectedHash !== bundle.codeHash)
      throw new DevBundleError(
        'digest-mismatch',
        `bundle hash mismatch: header=${bundle.codeHash} requested=${expectedHash}`,
      )
    if (!HASH64.test(bundle.codeHash))
      throw new DevBundleError('bundle-format', `invalid bundle hash ${bundle.codeHash}`)
    const dest = path.join(opts.dir, bundle.codeHash)
    if (fs.existsSync(path.join(dest, '.complete'))) {
      return { codeHash: bundle.codeHash, root: dest, cached: true, entries: bundle.entries.length }
    }

    fs.mkdirSync(opts.dir, { recursive: true })
    const tmp = path.join(
      opts.dir,
      `.tmp-${bundle.codeHash.slice(0, 16)}-${process.pid}-${randomBytes(4).toString('hex')}`,
    )
    removeQuiet(tmp)
    fs.mkdirSync(tmp, { recursive: true })
    try {
      for (const planned of planExtract(bundle.entries, tmp)) {
        fs.mkdirSync(path.dirname(planned.absPath), { recursive: true })
        fs.writeFileSync(planned.absPath, planned.content)
      }
      // 完成标记：只有整个目录写成功后才存在；崩溃留下的半目录不会被当成 cached。
      fs.writeFileSync(path.join(tmp, '.complete'), `${bundle.codeHash}\n`)
      // 上次崩溃留下的半目录（无 .complete）：先清掉，否则 rename 会一直撞 EEXIST。
      if (fs.existsSync(dest) && !fs.existsSync(path.join(dest, '.complete'))) removeQuiet(dest)
      try {
        fs.renameSync(tmp, dest)
      } catch (e) {
        // 另一请求/另一进程已经落盘同 hash：内容寻址 ⇒ 可安全丢弃。
        if (fs.existsSync(path.join(dest, '.complete'))) {
          removeQuiet(tmp)
          return {
            codeHash: bundle.codeHash,
            root: dest,
            cached: true,
            entries: bundle.entries.length,
          }
        }
        throw e
      }
      log(
        `[sampler-agent] bundle stored ${bundle.codeHash.slice(0, 16)}… ` +
          `entries=${bundle.entries.length}`,
      )
      return {
        codeHash: bundle.codeHash,
        root: dest,
        cached: false,
        entries: bundle.entries.length,
      }
    } catch (e) {
      removeQuiet(tmp)
      throw e
    }
  }

  return {
    dir: opts.dir,
    has: (codeHash) =>
      HASH64.test(codeHash) && fs.existsSync(path.join(opts.dir, codeHash, '.complete')),
    rootFor: (codeHash) => path.join(opts.dir, codeHash),
    ensure,
    stats() {
      let names: string[]
      try {
        names = fs.readdirSync(opts.dir)
      } catch {
        return { snapshots: 0, bytes: 0 }
      }
      let snapshots = 0
      let bytes = 0
      for (const name of names) {
        if (!HASH64.test(name) || !fs.existsSync(path.join(opts.dir, name, '.complete'))) continue
        snapshots++
        bytes += dirBytes(path.join(opts.dir, name))
      }
      return { snapshots, bytes }
    },

    prune(keep, protect) {
      if (!Number.isInteger(keep) || keep < 0) return []
      const pinned = new Set(protect ?? [])
      let names: string[]
      try {
        names = fs.readdirSync(opts.dir)
      } catch {
        return []
      }
      const dirs = names
        .filter((name) => HASH64.test(name))
        .map((name) => {
          const abs = path.join(opts.dir, name)
          let mtimeMs = 0
          try {
            mtimeMs = fs.statSync(abs).mtimeMs
          } catch {
            /* raced away */
          }
          return { name, mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      // 引用计数：被 pin 的目录不参与 LRU 排序/删除（它们不是「最近 K 个」的候选）。
      const remove = dirs
        .filter((dir) => !pinned.has(dir.name))
        .slice(keep)
        .map((dir) => dir.name)
      for (const name of remove) removeQuiet(path.join(opts.dir, name))
      // 崩溃残留的临时目录：同一次清理顺手回收（只认自己的前缀）。
      for (const name of names) {
        if (name.startsWith('.tmp-')) removeQuiet(path.join(opts.dir, name))
      }
      return remove.sort()
    },
  }
}

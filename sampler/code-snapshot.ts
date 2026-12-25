/**
 * code-snapshot.ts — dev / ad-hoc bundle 的共享纯逻辑。
 *
 * 两种入口（训练侧 `POST /v1/code` 与临时作业 `POST /v1/bundle`）用**同一份**格式：
 *   gzip(JSON { v:1, codeHash, entries:[{p, sha256, d}] })
 *
 * 这里只做形状/路径/逐文件 sha/整体 digest/agent guard/prune 计划；不落盘、不读仓库。
 * 落盘与原子 rename 在 agent 侧（route 层），这样单测不需要起 HTTP 或写真实快照根。
 *
 * 纪律：
 *   - 路径只接受 posix 相对路径，拒绝绝对路径、`..`、空段、反斜杠、盘符、NUL；
 *   - 逐文件 sha256 + 整体 digest 都校验（顺序无关）；
 *   - agent guard 只遍历 bootDigests（manifest 的 `sampler/` 条目），
 *     忽略 `sampler/tests|scripts` 的额外条目——`pack_ts_code_zip` 会把 tests 打进包。
 */
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  collectCodeHashEntries,
  computeCodeHashAt,
  computeCodeHashFromFiles,
} from './codehash-files'

export interface DevBundleLimits {
  maxCompressedBytes: number
  maxDecompressedBytes: number
  maxFileBytes: number
  maxEntries: number
}

/** 与 dev-code-snapshot.plan.md §5.3 v2 对齐（8MB 压缩 / 32MB 解压）。 */
export const DEV_BUNDLE_LIMITS: Readonly<DevBundleLimits> = Object.freeze({
  maxCompressedBytes: 8 * 1024 * 1024,
  maxDecompressedBytes: 32 * 1024 * 1024,
  maxFileBytes: 64 * 1024 * 1024,
  maxEntries: 4096,
})

export type DevBundleErrorCode =
  | 'bundle-too-large'
  | 'gzip-error'
  | 'bundle-format'
  | 'bad-path'
  | 'duplicate-entry'
  | 'file-too-large'
  | 'too-many-entries'
  | 'bad-digest'
  | 'digest-mismatch'
  | 'codehash-mismatch'
  | 'manifest-changed'
  | 'agent-code-changed'

export class DevBundleError extends Error {
  readonly code: DevBundleErrorCode
  readonly path: string | undefined

  constructor(code: DevBundleErrorCode, message: string, path?: string) {
    super(message)
    this.name = 'DevBundleError'
    this.code = code
    this.path = path
  }
}

/** 路由层用：错误码 → HTTP 状态（超限 413、路径/哈希 422、形状 400）。 */
export function bundleErrorStatus(code: DevBundleErrorCode): number {
  if (code === 'bundle-too-large' || code === 'file-too-large' || code === 'too-many-entries')
    return 413
  if (code === 'bundle-format' || code === 'gzip-error') return 400
  if (code === 'manifest-changed' || code === 'agent-code-changed') return 409
  return 422
}

export interface DevBundleEntry {
  /** posix 相对路径（已归一化）。 */
  path: string
  /** 小写 sha256 hex。 */
  sha256: string
  content: Buffer
}

export interface DevBundle {
  version: 1
  /**
   * 代码身份。ad-hoc 作业 = 全部条目的 digest（旧格式唯一字段）；dev 快照 =
   * `sampler/codehash-files.txt` 展开后的 codeHash。
   */
  codeHash: string
  /**
   * 全部条目的 digest（`bundleDigest`）。旧格式缺席时等于 `codeHash`；dev 快照
   * 因包含清单之外的测试/数据件而必然不同，必须显式带 `digest`。
   */
  digest: string
  entries: DevBundleEntry[]
}

export interface ParseDevBundleOptions {
  /** 缺省自动按 gzip magic 识别；显式 true/false 可强制。 */
  gzip?: boolean
  limits?: Partial<DevBundleLimits>
}

const HEX64 = /^[0-9a-f]{64}$/
const PATH_RE = /^[A-Za-z0-9._/-]+$/
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function sha256Hex(content: Buffer): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex')
}

/**
 * 校验并归一化 bundle 条目路径。抛 `DevBundleError('bad-path')`。
 * 只允许 ASCII 源码路径；未来出现 CJK 文件名时显式放宽并补用例，不在这里静默吞。
 */
export function validateEntryPath(p: string): string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 512)
    throw new DevBundleError('bad-path', 'path is empty or too long', p)
  if (p.includes('\\') || p.includes('\0'))
    throw new DevBundleError('bad-path', 'path contains backslash or NUL', p)
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p))
    throw new DevBundleError('bad-path', 'absolute path is not allowed', p)
  if (!PATH_RE.test(p)) throw new DevBundleError('bad-path', 'path has illegal characters', p)
  const parts = p.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..'))
    throw new DevBundleError('bad-path', 'path has empty/dot/dotdot segment', p)
  return p
}

/** 整体 digest：排序后 sha256(path)+sha256(content)，与 codeHash 同配方。 */
export function bundleDigest(entries: readonly { path: string; content: Buffer }[]): string {
  return computeCodeHashFromFiles(
    entries.map((entry) => ({ relPath: validateEntryPath(entry.path), content: entry.content })),
  )
}

function decodeBase64(raw: unknown, path: string): Buffer {
  if (typeof raw !== 'string' || !BASE64_RE.test(raw))
    throw new DevBundleError('bundle-format', 'entry.d must be strict base64', path)
  return Buffer.from(raw, 'base64')
}

function isGzip(raw: Uint8Array): boolean {
  return raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
}

/** 解析并完整校验一个 bundle（gzip 自动识别）。 */
export function parseDevBundle(raw: Uint8Array, opts: ParseDevBundleOptions = {}): DevBundle {
  const limits: DevBundleLimits = { ...DEV_BUNDLE_LIMITS, ...opts.limits }
  if (raw.length > limits.maxCompressedBytes)
    throw new DevBundleError(
      'bundle-too-large',
      `compressed bundle ${raw.length} > ${limits.maxCompressedBytes}`,
    )

  let jsonBytes: Uint8Array = raw
  const gzip = opts.gzip ?? isGzip(raw)
  if (gzip) {
    try {
      jsonBytes = gunzipSync(raw)
    } catch (e) {
      throw new DevBundleError(
        'gzip-error',
        `gunzip failed: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
    if (jsonBytes.length > limits.maxDecompressedBytes)
      throw new DevBundleError(
        'bundle-too-large',
        `decompressed bundle ${jsonBytes.length} > ${limits.maxDecompressedBytes}`,
      )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(jsonBytes).toString('utf8'))
  } catch (e) {
    throw new DevBundleError(
      'bundle-format',
      `invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new DevBundleError('bundle-format', 'bundle must be a JSON object')
  const obj = parsed as Record<string, unknown>
  if (obj.v !== 1) throw new DevBundleError('bundle-format', `unsupported version ${String(obj.v)}`)
  if (typeof obj.codeHash !== 'string' || !HEX64.test(obj.codeHash))
    throw new DevBundleError('bundle-format', 'codeHash must be 64 lowercase hex')
  if (obj.digest !== undefined && (typeof obj.digest !== 'string' || !HEX64.test(obj.digest)))
    throw new DevBundleError('bundle-format', 'digest must be 64 lowercase hex')
  if (!Array.isArray(obj.entries))
    throw new DevBundleError('bundle-format', 'entries must be an array')
  if (obj.entries.length > limits.maxEntries)
    throw new DevBundleError(
      'too-many-entries',
      `${obj.entries.length} entries > ${limits.maxEntries}`,
    )

  const seen = new Set<string>()
  const entries: DevBundleEntry[] = []
  let total = 0
  for (const rawEntry of obj.entries) {
    if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry))
      throw new DevBundleError('bundle-format', 'entry must be an object')
    const entry = rawEntry as Record<string, unknown>
    const p = validateEntryPath(entry.p as string)
    if (seen.has(p)) throw new DevBundleError('duplicate-entry', `duplicate path ${p}`, p)
    seen.add(p)
    if (typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256))
      throw new DevBundleError('bundle-format', 'entry.sha256 must be 64 lowercase hex', p)
    const content = decodeBase64(entry.d, p)
    if (content.length > limits.maxFileBytes)
      throw new DevBundleError(
        'file-too-large',
        `${p} is ${content.length} > ${limits.maxFileBytes}`,
        p,
      )
    total += content.length
    if (total > limits.maxDecompressedBytes)
      throw new DevBundleError(
        'bundle-too-large',
        `total entry bytes ${total} > ${limits.maxDecompressedBytes}`,
      )
    const got = sha256Hex(content)
    if (got !== entry.sha256)
      throw new DevBundleError(
        'bad-digest',
        `entry sha mismatch for ${p}: got ${got} expected ${entry.sha256}`,
        p,
      )
    entries.push({ path: p, sha256: entry.sha256, content })
  }

  // 解析顺序不参与身份；digest 排序。返回排序后的 entries，调用方无需再排。
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const digest = bundleDigest(entries)
  const declared = typeof obj.digest === 'string' ? obj.digest : obj.codeHash
  if (digest !== declared)
    throw new DevBundleError('digest-mismatch', `bundle digest ${digest} != header ${declared}`)
  return { version: 1, codeHash: obj.codeHash, digest, entries }
}

export interface PlannedExtraction {
  path: string
  absPath: string
  content: Buffer
}

/**
 * 计算每个条目在 destDir 下的绝对落点；拒绝任何逃出 destDir 的解析结果。
 * 不写盘、不建目录（原子 rename 由调用方负责）。
 */
export function planExtract(
  entries: readonly DevBundleEntry[],
  destDir: string,
): PlannedExtraction[] {
  const root = destDir.replace(/\\/g, '/').replace(/\/+$/, '')
  const out: PlannedExtraction[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const p = validateEntryPath(entry.path)
    if (seen.has(p)) throw new DevBundleError('duplicate-entry', `duplicate path ${p}`, p)
    seen.add(p)
    const absPath = `${root}/${p}`
    const normalized = absPath.replace(/\\/g, '/')
    if (normalized !== root && !normalized.startsWith(`${root}/`))
      throw new DevBundleError('bad-path', `entry escapes destination: ${p}`, p)
    out.push({ path: p, absPath, content: entry.content })
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return out
}

const MANIFEST_COMMENT = /^\s*(?:#|$)/

/**
 * 校验清单本身不越界（`verifySnapshotCodeHash` 的入口防线）。
 * 目录条目允许尾随 `/`；注释/空行跳过。
 */
export function assertManifestPaths(manifestPath: string): void {
  // 同步读：这个模块的其余 API 都是同步的（单测/route 都按同步契约调用）。
  const text = readFileSync(manifestPath, 'utf8')
  for (const raw of text.split(/\r?\n/)) {
    if (MANIFEST_COMMENT.test(raw)) continue
    const spec = raw.trim().replace(/\/+$/, '')
    try {
      validateEntryPath(spec)
    } catch {
      throw new DevBundleError(
        'bad-path',
        `manifest entry is not a safe relative path: ${raw.trim()}`,
        spec,
      )
    }
  }
}

/**
 * 在快照根上重算 codeHash 并与 header 对账。清单路径先过 `assertManifestPaths`，
 * 防止 `../` 把根外文件带进哈希。
 */
export function verifySnapshotCodeHash(
  root: string,
  manifestPath: string,
  expected: string,
): string {
  if (!HEX64.test(expected))
    throw new DevBundleError('bundle-format', 'expected codeHash must be 64 lowercase hex')
  // 清单本身也必须在快照根内：否则调用方传错路径时会把外部清单当快照契约。
  const rootAbs = path.resolve(root)
  const manifestAbs = path.resolve(manifestPath)
  let realRoot: string
  let realManifest: string
  try {
    realRoot = realpathSync(rootAbs)
    realManifest = realpathSync(manifestAbs)
  } catch {
    throw new DevBundleError('bad-path', `snapshot root or manifest is not readable`, manifestPath)
  }
  const rel = path.relative(realRoot, realManifest)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel))
    throw new DevBundleError('bad-path', `manifest escapes snapshot root: ${manifestPath}`)
  assertManifestPaths(manifestPath)
  const actual = computeCodeHashAt(root, manifestPath)
  if (actual !== expected)
    throw new DevBundleError(
      'digest-mismatch',
      `snapshot codeHash ${actual} != expected ${expected}`,
    )
  return actual
}

export interface AgentGuardResult {
  ok: boolean
  missing: string[]
  mismatched: string[]
  unexpected: string[]
}

/** 启动时锁存 agent 自己的清单/字节：dev 快照不得换掉正在运行的 agent。 */
export interface SnapshotBootGuard {
  manifestSha256: string
  agentDigests: Map<string, string>
}

function sha256File(abs: string): string {
  return new Bun.CryptoHasher('sha256').update(readFileSync(abs)).digest('hex')
}

/** 在进程启动时调用一次（`sampler-agent.ts`）；之后快照必须逐字节匹配这份锁存。 */
export function createSnapshotBootGuard(root: string): SnapshotBootGuard {
  const manifest = path.join(root, 'sampler', 'codehash-files.txt')
  const agentDigests = new Map<string, string>()
  for (const entry of collectCodeHashEntries(manifest, root)) {
    if (!entry.relPath.startsWith('sampler/')) continue
    agentDigests.set(
      entry.relPath,
      new Bun.CryptoHasher('sha256').update(entry.content).digest('hex'),
    )
  }
  return { manifestSha256: sha256File(manifest), agentDigests }
}

/** 对已落盘快照做 agent 文件护栏（bootDigests 之外的多余 sampler 件也拒绝）。 */
export function verifyAgentRoot(
  root: string,
  bootDigests: ReadonlyMap<string, string>,
  opts: { allowUnexpectedPrefixes?: readonly string[] } = {},
): AgentGuardResult {
  const entries: DevBundleEntry[] = []
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, item.name)
      if (item.isDirectory()) {
        walk(abs)
        continue
      }
      if (!item.isFile()) continue
      const content = readFileSync(abs)
      entries.push({
        path: path.relative(root, abs).replace(/\\/g, '/'),
        sha256: new Bun.CryptoHasher('sha256').update(content).digest('hex'),
        content,
      })
    }
  }
  const samplerRoot = path.join(root, 'sampler')
  try {
    walk(samplerRoot)
  } catch {
    return { ok: false, missing: [...bootDigests.keys()].sort(), mismatched: [], unexpected: [] }
  }
  // 清单单独走 `manifestSha256` 对账；诊断件 `codehash-report.ts` 按设计不入清单，
  // 但会被 `pack_ts_code_zip` 带进快照——两者都不是 agent 行为，不能算 unexpected。
  const notAgent = new Set(['sampler/codehash-files.txt', 'sampler/codehash-report.ts'])
  return agentFileGuard(
    bootDigests,
    entries.filter((entry) => !notAgent.has(entry.path)),
    opts,
  )
}

/**
 * agent 文件护栏：**只遍历 bootDigests**。
 *
 * 额外的 `sampler/tests/**`、`sampler/scripts/**` 是 `pack_ts_code_zip` 正常带上的
 * 非执行件，默认忽略；其他未知 `sampler/` 条目拒绝（防改名后自洽的漏网）。
 */
export function agentFileGuard(
  bootDigests: ReadonlyMap<string, string>,
  entries: readonly DevBundleEntry[],
  opts: { allowUnexpectedPrefixes?: readonly string[] } = {},
): AgentGuardResult {
  const allow = opts.allowUnexpectedPrefixes ?? ['sampler/tests/', 'sampler/scripts/']
  const byPath = new Map(entries.map((entry) => [entry.path, entry]))
  const missing: string[] = []
  const mismatched: string[] = []
  for (const [p, sha] of bootDigests) {
    const entry = byPath.get(p)
    if (!entry) missing.push(p)
    else if (entry.sha256 !== sha) mismatched.push(p)
  }
  const unexpected = entries
    .filter(
      (entry) =>
        entry.path.startsWith('sampler/') &&
        !bootDigests.has(entry.path) &&
        !allow.some((prefix) => entry.path.startsWith(prefix)),
    )
    .map((entry) => entry.path)
  missing.sort()
  mismatched.sort()
  unexpected.sort()
  return {
    ok: missing.length === 0 && mismatched.length === 0 && unexpected.length === 0,
    missing,
    mismatched,
    unexpected,
  }
}

export interface SnapshotDirEntry {
  name: string
  mtimeMs: number
}

/**
 * 快照目录回收计划：保 active + 最近 KEEP 个 hash 目录；只返回 16-hex 目录名，
 * 永远不返回 active，也不碰 `.tmp-*` / 非本机制目录（调用方只删计划内名字）。
 */
export function prunePlan(
  dirs: readonly SnapshotDirEntry[],
  activeHash16: string,
  keep: number,
): string[] {
  if (!Number.isInteger(keep) || keep < 0)
    throw new DevBundleError('bundle-format', `keep must be a non-negative integer (got ${keep})`)
  const active = activeHash16.slice(0, 16).toLowerCase()
  const valid = dirs
    .filter((dir) => /^[0-9a-f]{16}$/.test(dir.name.toLowerCase()))
    .filter((dir) => dir.name.toLowerCase() !== active)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const kept = new Set(valid.slice(0, keep).map((dir) => dir.name.toLowerCase()))
  return valid
    .filter((dir) => !kept.has(dir.name.toLowerCase()))
    .map((dir) => dir.name)
    .sort()
}

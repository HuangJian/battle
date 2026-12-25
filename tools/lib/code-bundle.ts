/**
 * code-bundle.ts — 临时仿真入口的**依赖闭包**与数据 include 校验（coordinator 侧纯逻辑）。
 *
 * 为什么单独成模块：ad-hoc 作业最贵的错误是「包看起来成功了，节点上少一个 helper」。
 * 这里把三条边界做成可单测的函数：
 *   1. 静态 import / re-export / `new URL(<literal>, import.meta.url)` 的递归闭包；
 *   2. 非字面量 `import(variable)` / `require(variable)` / `new URL(variable, import.meta.url)`
 *      **响亮失败**（Bun.Transpiler.scanImports 不会返回它们——实测，必须自己扫）；
 *   3. `--include` 路径：仓库内普通文件、无 `..`/绝对路径/盘符/反斜杠/symlink。
 *
 * 数据文件不自动推断：`readFileSync('nn-training/weights/x.json')` 是运行时字符串，
 * 不是 import；自动扫字符串会把日志/输出/secrets 误收。代码靠闭包，数据靠 `--include`。
 */
import fs from 'node:fs'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { bundleDigest } from '../../sampler/code-snapshot'
import { REPO_ROOT } from '../../sampler/codehash-files'
import { validateEntryPath } from '../../sampler/code-snapshot'

export type CodeBundleErrorCode =
  | 'entry-missing'
  | 'bare-package'
  | 'cannot-resolve'
  | 'dynamic-import'
  | 'dynamic-url'
  | 'outside-root'
  | 'symlink'
  | 'not-file'
  | 'too-many-files'
  | 'too-large'

export class CodeBundleError extends Error {
  readonly code: CodeBundleErrorCode
  readonly path: string | undefined

  constructor(code: CodeBundleErrorCode, message: string, filePath?: string) {
    super(message)
    this.name = 'CodeBundleError'
    this.code = code
    this.path = filePath
  }
}

export interface CodeBundleFile {
  /** 仓库相对 posix 路径。 */
  path: string
  content: Buffer
}

export interface ClosureOptions {
  repoRoot?: string
  maxFiles?: number
  maxBytes?: number
  /** 这些前缀的文件会整树进入 bundle，动态 import/URL 不会漏（默认 src/tools/sampler）。 */
  baselinePrefixes?: readonly string[]
}

const CODE_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts']
/** 仓内既有代码大量写 `from 'fs'`（不是 `node:fs`）；两者都不是第三方包。 */
const BUILTINS = new Set(builtinModules)
const RESOLVE_EXT = [...CODE_EXT, '.json', '.jsonc', '.wasm']
const DEFAULT_MAX_FILES = 2000
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_BASELINE = ['src/', 'tools/', 'sampler/'] as const

function posix(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 把 bundle 路径错误统一成 coordinator 的 CodeBundleError（路由/CLI 只认一类）。 */
function safeBundlePath(p: string): string {
  try {
    return validateEntryPath(posix(p))
  } catch (e) {
    throw new CodeBundleError(
      'outside-root',
      e instanceof Error ? e.message : `invalid path ${p}`,
      p,
    )
  }
}

function isInside(root: string, abs: string): boolean {
  const rel = path.relative(root, abs)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isBareSpecifier(spec: string): boolean {
  return !spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('/')
}

function stripQuery(spec: string): string {
  return spec.replace(/[?#].*$/, '')
}

function resolveInside(root: string, abs: string, original: string): string {
  let real: string
  try {
    real = fs.realpathSync(abs)
  } catch {
    throw new CodeBundleError('cannot-resolve', `cannot resolve ${original}`, original)
  }
  if (!isInside(root, real))
    throw new CodeBundleError('outside-root', `${original} resolves outside repo`, original)
  return real
}

/** 入口/依赖的扩展名解析：原样 → 补后缀 → 目录 index.*。 */
function resolveFile(spec: string, fromFile: string, root: string): string {
  const base = path.resolve(path.dirname(fromFile), spec)
  const candidates: string[] = [base]
  for (const ext of RESOLVE_EXT) candidates.push(`${base}${ext}`)
  // TS 的 bundler 解析允许 `./x.js` 指向 `x.ts`；这是仓内常见的 ESM 写法。
  if (base.endsWith('.js')) {
    const stem = base.slice(0, -3)
    for (const ext of CODE_EXT) candidates.push(`${stem}${ext}`)
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return resolveInside(root, candidate, spec)
    } catch {
      /* try next */
    }
  }
  try {
    if (fs.statSync(base).isDirectory()) {
      for (const ext of RESOLVE_EXT) {
        const index = path.join(base, `index${ext}`)
        try {
          if (fs.statSync(index).isFile()) return resolveInside(root, index, spec)
        } catch {
          /* try next */
        }
      }
    }
  } catch {
    /* not a dir */
  }
  throw new CodeBundleError('cannot-resolve', `cannot resolve '${spec}' from ${fromFile}`, spec)
}

function loaderFor(file: string): 'ts' | 'tsx' | 'js' | 'jsx' | null {
  if (file.endsWith('.tsx')) return 'tsx'
  if (file.endsWith('.ts') || file.endsWith('.mts') || file.endsWith('.cts')) return 'ts'
  if (file.endsWith('.jsx')) return 'jsx'
  if (file.endsWith('.js')) return 'js'
  return null
}

// ---------------- 字面量/注释安全的调用扫描 ----------------

interface DependencyCalls {
  /** `import('./x')` / `require('./x')` 的字面量（scanImports 也覆盖静态 import）。 */
  literals: string[]
  dynamicImports: string[]
  newUrlLiterals: string[]
  dynamicUrls: string[]
}

function isIdentStart(c: string): boolean {
  return /[A-Za-z_$]/.test(c)
}
function isIdentPart(c: string): boolean {
  return /[A-Za-z0-9_$]/.test(c)
}
function skipSpace(src: string, i: number): number {
  while (i < src.length && /\s/.test(src[i]!)) i++
  return i
}
function skipLineComment(src: string, i: number): number {
  while (i < src.length && src[i] !== '\n') i++
  return i
}
function skipBlockComment(src: string, i: number): number {
  i += 2
  while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
  return Math.min(src.length, i + 2)
}
/** 从引号位置跳过整个字符串；返回结束位置与模板是否含 `${}`。 */
function skipString(src: string, i: number): { end: number; interpolated: boolean } {
  const quote = src[i]!
  let interpolated = false
  i++
  while (i < src.length) {
    const c = src[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (quote === '`' && c === '$' && src[i + 1] === '{') interpolated = true
    if (c === quote) return { end: i + 1, interpolated }
    i++
  }
  return { end: i, interpolated }
}

function readWord(src: string, i: number): { word: string; end: number } {
  let end = i + 1
  while (end < src.length && isIdentPart(src[end]!)) end++
  return { word: src.slice(i, end), end }
}

/**
 * 扫描 import()/require()/new URL() 调用。
 *
 * Bun.Transpiler.scanImports 实测：
 *   - 返回 `import('./b')`（dynamic-import）与 `require('./d')`（require-call）；
 *   - **不返回** `import(variable)`，也不返回 type-only。
 * 所以变量形式必须由本函数补扫；字面量重复收集无害（调用方 Set 去重）。
 */
export function findDependencyCalls(src: string): DependencyCalls {
  const out: DependencyCalls = {
    literals: [],
    dynamicImports: [],
    newUrlLiterals: [],
    dynamicUrls: [],
  }
  let i = 0
  while (i < src.length) {
    const c = src[i]!
    if (c === '/' && src[i + 1] === '/') {
      i = skipLineComment(src, i)
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      i = skipBlockComment(src, i)
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      i = skipString(src, i).end
      continue
    }
    if (!isIdentStart(c)) {
      i++
      continue
    }
    // `obj.import(...)` / `obj.require(...)` 是成员调用，不是模块依赖。
    if (src[i - 1] === '.') {
      i++
      continue
    }
    const { word, end } = readWord(src, i)
    if (word === 'import' || word === 'require') {
      const open = skipSpace(src, end)
      if (src[open] !== '(') {
        i = end
        continue
      }
      const arg = skipSpace(src, open + 1)
      const q = src[arg]
      if (q === "'" || q === '"') {
        const lit = skipString(src, arg)
        out.literals.push(src.slice(arg + 1, lit.end - 1))
        i = lit.end
        continue
      }
      if (q === '`') {
        const lit = skipString(src, arg)
        if (lit.interpolated) out.dynamicImports.push(word)
        else out.literals.push(src.slice(arg + 1, lit.end - 1))
        i = lit.end
        continue
      }
      out.dynamicImports.push(word)
      i = open + 1
      continue
    }
    if (word === 'new') {
      const afterNew = skipSpace(src, end)
      const urlWord = readWord(src, afterNew)
      if (urlWord.word !== 'URL') {
        i = end
        continue
      }
      const open = skipSpace(src, urlWord.end)
      if (src[open] !== '(') {
        i = urlWord.end
        continue
      }
      const arg = skipSpace(src, open + 1)
      const q = src[arg]
      const tail = src.slice(open, Math.min(src.length, open + 240))
      const usesMeta = tail.includes('import.meta.url')
      if (q === "'" || q === '"' || q === '`') {
        const lit = skipString(src, arg)
        const value = src.slice(arg + 1, lit.end - 1)
        if (usesMeta && !lit.interpolated && !/^[a-z]+:\/\//i.test(value)) {
          out.newUrlLiterals.push(value)
        } else if (usesMeta && lit.interpolated) {
          out.dynamicUrls.push(value)
        }
        i = lit.end
        continue
      }
      if (usesMeta) out.dynamicUrls.push(word)
      i = open + 1
      continue
    }
    i = end
  }
  return out
}

function scanImportsOf(file: string, source: string): string[] {
  const loader = loaderFor(file)
  if (!loader) return []
  // 导出器带 `#!/usr/bin/env bun`；Transpiler 不接受 shebang，先剥掉（位置不影响 import）。
  const code = source.replace(/^#![^\n]*\n/, '')
  const imports = new Bun.Transpiler({ loader }).scanImports(code) as Array<{
    path: string
  }>
  return imports.map((entry) => entry.path)
}

function listNewUrlDependencies(calls: DependencyCalls, fromFile: string): string[] {
  return calls.newUrlLiterals.map((spec) => {
    const clean = stripQuery(spec)
    if (clean.startsWith('/') || /^[a-z]+:\/\//i.test(clean))
      throw new CodeBundleError('outside-root', `absolute new URL asset ${spec}`, fromFile)
    return clean
  })
}

/**
 * 从一个入口递归收集相对依赖。返回仓库相对路径（排序、去重）。
 * 入口与每个依赖都必须留在 repoRoot 内；同内容/同 realpath 只收一次。
 */
export function scanEntryClosure(entryRel: string, opts: ClosureOptions = {}): string[] {
  const root = path.resolve(opts.repoRoot ?? REPO_ROOT)
  // 仓库根本身可能是 symlink；用 realpath 做包含判定，relPath 仍相对词法根。
  let realRoot: string
  try {
    realRoot = fs.realpathSync(root)
  } catch {
    throw new CodeBundleError('entry-missing', `repo root not found: ${root}`)
  }
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const baseline = opts.baselinePrefixes ?? DEFAULT_BASELINE
  const normalized = safeBundlePath(entryRel)
  const entryAbs = path.resolve(realRoot, normalized)
  if (!isInside(realRoot, entryAbs))
    throw new CodeBundleError('outside-root', `entry ${entryRel} is outside repo`, entryRel)
  let entryReal: string
  try {
    entryReal = fs.realpathSync(entryAbs)
  } catch {
    throw new CodeBundleError('entry-missing', `entry not found: ${entryRel}`, entryRel)
  }
  if (!isInside(realRoot, entryReal))
    throw new CodeBundleError('outside-root', `entry ${entryRel} resolves outside repo`, entryRel)
  if (!fs.statSync(entryReal).isFile())
    throw new CodeBundleError('entry-missing', `entry is not a file: ${entryRel}`, entryRel)

  const seen = new Set<string>([entryReal])
  const out = new Set<string>()
  const queue: string[] = [entryReal]
  let totalBytes = 0
  while (queue.length > 0) {
    const file = queue.shift()!
    const rel = posix(path.relative(realRoot, file))
    out.add(rel)
    totalBytes += fs.statSync(file).size
    if (out.size > maxFiles)
      throw new CodeBundleError('too-many-files', `closure has >${maxFiles} files`, rel)
    if (totalBytes > maxBytes)
      throw new CodeBundleError('too-large', `closure has >${maxBytes} bytes`, rel)

    // 非代码资产（.json/.jsonc/.wasm）只作为闭包叶子，不扫内容；
    // 否则 JSON 字符串里的 "import(" 会被误判成动态依赖。
    if (loaderFor(file) === null) continue
    const source = fs.readFileSync(file, 'utf8')
    const calls = findDependencyCalls(source)
    // baseline 目录整树进包（src/tools/sampler）：动态依赖不会漏，允许。
    // 只有 tmp/其它闭包 helper 里的动态依赖无法证明，必须响亮失败。
    const inBaseline = baseline.some((prefix) => rel.startsWith(prefix))
    if (!inBaseline && calls.dynamicImports.length > 0)
      throw new CodeBundleError(
        'dynamic-import',
        `non-literal ${calls.dynamicImports[0]}() in ${rel}; add --include-code or use a literal`,
        rel,
      )
    if (!inBaseline && calls.dynamicUrls.length > 0)
      throw new CodeBundleError(
        'dynamic-url',
        `non-literal new URL(...) with import.meta.url in ${rel}; add --include-code`,
        rel,
      )

    const specs = new Set<string>(scanImportsOf(file, source))
    for (const literal of calls.literals) specs.add(literal)
    for (const asset of listNewUrlDependencies(calls, rel)) specs.add(asset)
    for (const spec of specs) {
      if (spec.startsWith('node:') || spec.startsWith('bun:') || BUILTINS.has(spec)) continue
      const clean = stripQuery(spec)
      if (!clean) continue
      if (clean.startsWith('/') || /^[a-z]+:\/\//i.test(clean))
        throw new CodeBundleError('outside-root', `absolute dependency ${spec}`, rel)
      if (isBareSpecifier(clean))
        throw new CodeBundleError(
          'bare-package',
          `third-party/bare import '${spec}' in ${rel}; use a repo file`,
          rel,
        )
      const dep = resolveFile(clean, file, realRoot)
      if (!seen.has(dep)) {
        seen.add(dep)
        queue.push(dep)
      }
    }
  }
  return [...out].sort()
}

/** 校验 `--include` 路径：仓库内、普通文件、无 `..`/绝对路径/盘符/反斜杠/symlink。 */
export function validateIncludePath(rel: string, repoRoot: string = REPO_ROOT): string {
  const p = safeBundlePath(rel)
  const root = path.resolve(repoRoot)
  const abs = path.resolve(root, p)
  if (!isInside(root, abs))
    throw new CodeBundleError('outside-root', `include ${rel} is outside repo`, rel)
  let st: fs.Stats
  try {
    st = fs.lstatSync(abs)
  } catch {
    throw new CodeBundleError('not-file', `include not found: ${rel}`, rel)
  }
  if (st.isSymbolicLink()) throw new CodeBundleError('symlink', `include is a symlink: ${rel}`, rel)
  if (!st.isFile())
    throw new CodeBundleError('not-file', `include is not a regular file: ${rel}`, rel)
  // 父目录也可能是 symlink：final lstat 是普通文件并不够，realpath 也必须留在根内。
  try {
    const realRoot = fs.realpathSync(root)
    const realAbs = fs.realpathSync(abs)
    if (!isInside(realRoot, realAbs))
      throw new CodeBundleError('outside-root', `include ${rel} resolves outside repo`, rel)
  } catch (e) {
    if (e instanceof CodeBundleError) throw e
    throw new CodeBundleError('not-file', `include cannot be resolved: ${rel}`, rel)
  }
  return p
}

export interface IncludeOptions {
  repoRoot?: string
  maxFileBytes?: number
  maxTotalBytes?: number
}

/** 读 `--include` 文件；同路径只收一次，超限抛 `too-large`。 */
export function collectIncludes(
  rels: readonly string[],
  opts: IncludeOptions = {},
): CodeBundleFile[] {
  const root = path.resolve(opts.repoRoot ?? REPO_ROOT)
  const maxFile = opts.maxFileBytes ?? 16 * 1024 * 1024
  const maxTotal = opts.maxTotalBytes ?? 128 * 1024 * 1024
  const out = new Map<string, Buffer>()
  let total = 0
  for (const rel of rels) {
    const p = validateIncludePath(rel, root)
    if (out.has(p)) continue
    const content = fs.readFileSync(path.resolve(root, p))
    if (content.length > maxFile)
      throw new CodeBundleError('too-large', `${p} is ${content.length} > ${maxFile}`, p)
    total += content.length
    if (total > maxTotal)
      throw new CodeBundleError('too-large', `includes total ${total} > ${maxTotal}`, p)
    out.set(p, content)
  }
  return [...out.entries()]
    .map(([p, content]) => ({ path: p, content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** bundle 身份：排序 path + 每文件 sha256（与 `sampler/code-snapshot` 同式）。 */
export function codeBundleDigest(files: readonly CodeBundleFile[]): string {
  return bundleDigest(files.map((file) => ({ path: file.path, content: file.content })))
}

// ---------------- 基线文件集 / bundle 组装 ----------------

const BASELINE_DIRS = ['src', 'tools', 'sampler'] as const
const BASELINE_EXT = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.json',
  '.jsonc',
  '.wasm',
  '.c',
  '.h',
  '.dll',
  '.so',
  '.dylib',
  '.node',
])
/** 显式清单（不在扩展名白名单里的纯文本契约）。 */
const BASELINE_FILES = ['tools/det-golden.v1.sha256', 'sampler/codehash-files.txt']
const SKIP_DIRS = new Set(['node_modules', '__pycache__', '.git', '.venv', 'dist', 'tmp'])
const SKIP_FILE_SUFFIX = ['.pyc', '.orig', '.rej', '.bak', '.tmp', '.log', '.swp', '~']
const DEFAULT_MAX_BASELINE_FILES = 5000
const DEFAULT_MAX_BASELINE_BYTES = 128 * 1024 * 1024

export interface BaselineOptions {
  repoRoot?: string
  prefixes?: readonly string[]
  maxFiles?: number
  maxBytes?: number
}

/**
 * 基线代码集：`src/**` + `tools/**` + `sampler/**`（按扩展名白名单）。
 *
 * 为什么需要基线而不是只发闭包：基线目录里的**动态依赖**（`import.meta.url` 变量、
 * 运行时 `readFileSync`）无法静态证明；整树进包才能保证闭包外的运行时代码也到位。
 * 排除 tests（`*.test.ts` 不进作业）、node_modules、tmp、隐藏项与缓存文件。
 */
export function collectBaselineFiles(opts: BaselineOptions = {}): CodeBundleFile[] {
  const root = path.resolve(opts.repoRoot ?? REPO_ROOT)
  const prefixes = opts.prefixes ?? BASELINE_DIRS
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_BASELINE_FILES
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BASELINE_BYTES
  const out = new Map<string, Buffer>()
  let total = 0

  const add = (abs: string): void => {
    const rel = posix(path.relative(root, abs))
    const content = fs.readFileSync(abs)
    out.set(rel, content)
    total += content.length
    if (out.size > maxFiles)
      throw new CodeBundleError('too-many-files', `baseline has >${maxFiles} files`, rel)
    if (total > maxBytes)
      throw new CodeBundleError('too-large', `baseline has >${maxBytes} bytes`, rel)
  }

  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (entry.name === 'tests' || entry.name === '__tests__') continue
        walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.spec.ts')) continue
      if (SKIP_FILE_SUFFIX.some((suffix) => entry.name.endsWith(suffix))) continue
      if (!BASELINE_EXT.has(path.extname(entry.name))) continue
      add(abs)
    }
  }

  for (const prefix of prefixes) {
    const abs = path.join(root, prefix)
    try {
      if (fs.statSync(abs).isDirectory()) walk(abs)
    } catch {
      /* prefix 不存在（测试临时仓库） */
    }
  }
  for (const rel of BASELINE_FILES) {
    const abs = path.join(root, rel)
    try {
      if (fs.statSync(abs).isFile()) add(abs)
    } catch {
      /* 旧仓库没有该文件 */
    }
  }
  return [...out.entries()]
    .map(([p, content]) => ({ path: p, content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

export interface AssembleOptions {
  entry: string
  repoRoot?: string
  /** 数据文件（权重/课程/replay），按仓库相对路径落根。 */
  includes?: readonly string[]
  /** 闭包外的显式 helper。 */
  includeCode?: readonly string[]
  /** 默认 true；测试可关掉基线只验闭包。 */
  includeBaseline?: boolean
  maxTotalBytes?: number
}

/**
 * 组装完整 bundle 文件集：基线 + 入口闭包 + `--include-code` + `--include`。
 * 同路径必须字节相同，否则 `outside-root`（不允许 include 覆盖代码）。
 */
export function assembleBundleFiles(opts: AssembleOptions): CodeBundleFile[] {
  const root = path.resolve(opts.repoRoot ?? REPO_ROOT)
  const files = new Map<string, Buffer>()
  const add = (file: CodeBundleFile, source: string): void => {
    const existing = files.get(file.path)
    if (existing && !existing.equals(file.content))
      throw new CodeBundleError(
        'outside-root',
        `${file.path} appears with different content (${source})`,
        file.path,
      )
    files.set(file.path, file.content)
  }

  if (opts.includeBaseline !== false)
    for (const file of collectBaselineFiles({ repoRoot: root })) add(file, 'baseline')

  for (const rel of scanEntryClosure(opts.entry, { repoRoot: root })) {
    const abs = path.join(fs.realpathSync(root), rel)
    add({ path: rel, content: fs.readFileSync(abs) }, 'entry closure')
  }

  for (const rel of opts.includeCode ?? []) {
    const p = validateIncludePath(rel, root)
    add({ path: p, content: fs.readFileSync(path.join(root, p)) }, '--include-code')
  }

  for (const file of collectIncludes(opts.includes ?? [], { repoRoot: root }))
    add(file, '--include')

  const sorted = [...files.entries()]
    .map(([p, content]) => ({ path: p, content }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const total = sorted.reduce((sum, file) => sum + file.content.length, 0)
  const maxTotal = opts.maxTotalBytes ?? 128 * 1024 * 1024
  if (total > maxTotal)
    throw new CodeBundleError('too-large', `bundle has ${total} > ${maxTotal} bytes`)
  return sorted
}

/** 编码 `dev-json-v1` gzip bundle；`codeHash` = bundleDigest（排序 path+sha）。 */
export function encodeBundle(files: readonly CodeBundleFile[]): {
  raw: Uint8Array
  codeHash: string
  bytes: number
  entries: number
} {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const codeHash = bundleDigest(sorted.map((f) => ({ path: f.path, content: f.content })))
  const entries = sorted.map((file) => ({
    p: file.path,
    sha256: new Bun.CryptoHasher('sha256').update(file.content).digest('hex'),
    d: file.content.toString('base64'),
  }))
  const json = JSON.stringify({ v: 1, codeHash, entries })
  const raw = gzipSync(Buffer.from(json, 'utf8'), { level: 9 })
  return { raw, codeHash, bytes: raw.length, entries: entries.length }
}

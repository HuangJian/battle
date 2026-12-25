/**
 * codehash-files.ts — codeHash 文件集展开（TS 侧；与 nn-training/common/distribution.py 逐字节
 * 一致的双语契约，2026-09-01 事故防线）。
 *
 * 从 sampler-agent.ts 抽出（plan/dist-codehash-stale-fix.md F3/F4）：sampler-agent
 * 模块加载无副作用（agent.auth 生成 / workdir 清扫 / 日志都只在 entry 或显式调用时发生），诊断
 * 工具与单测不应连带触发；且 F3 过滤规则需要一个两侧对拍的纯实现。
 *
 * 本文件**必须在 codehash-files.txt 集内**（它决定 codeHash 的取值规则，不在集内则
 * 单独改动不触发升级波——与 2026-09-01 事故同源的风险）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { repoRootFromModule } from '../tools/lib/repo-root'

export const REPO_ROOT = repoRootFromModule(import.meta.dir)
/**
 * 清单文件：优先模块旁（源码/JIT）；AOT 独立可执行里 `import.meta.dir` 在只读虚拟盘上，
 * 改读仓库根下的那份（由 `repoRootFromModule` 解析，见 tools/lib/repo-root.ts）。
 */
export const CODE_HASH_MANIFEST =
  [
    path.join(import.meta.dir, 'codehash-files.txt'),
    path.join(REPO_ROOT, 'sampler', 'codehash-files.txt'),
  ].find((p) => fs.existsSync(p)) ?? path.join(REPO_ROOT, 'sampler', 'codehash-files.txt')

// ---------------- F3 噪声过滤（契约写死在 codehash-files.txt 头部注释） ----------------
/** 目录递归时的跳过规则（F3）：任一路径段以 '.' 开头（隐藏项 .git/.DS_Store/.venv）
 * 或名为 __pycache__ / node_modules。与 common.distribution._skip_codehash_dir 逐条对齐。 */
export function isSkippedCodeHashDir(name: string): boolean {
  return name.startsWith('.') || name === '__pycache__' || name === 'node_modules'
}

/** 文件级跳过规则（F3）：隐藏项（. 开头）+ 编辑器/构建临时后缀。
 * 与 common.distribution._skip_codehash_file 逐条对齐。 */
export function isSkippedCodeHashFile(name: string): boolean {
  return (
    name.startsWith('.') || /\.(pyc|orig|rej|bak|tmp|log|swp)$/.test(name) || name.endsWith('~')
  )
}

/** 对 entries（posix 相对路径 + 内容）按路径字典序，依次喂 sha256(path)+sha256(content)。 */
export function computeCodeHashFromFiles(entries: { relPath: string; content: Buffer }[]): string {
  const sorted = [...entries].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  )
  const h = new Bun.CryptoHasher('sha256')
  for (const e of sorted) {
    h.update(e.relPath.replace(/\\/g, '/'))
    h.update(new Bun.CryptoHasher('sha256').update(e.content).digest())
  }
  return h.digest('hex')
}

/**
 * 按 SSOT 清单 codehash-files.txt 展开 codeHash 文件集（与 common/distribution.py 同源）。
 * 清单每行一个条目：'#' 注释 / 空行忽略；以 '/' 结尾 = 目录（递归，受 F3 过滤）；
 * 其余 = 具体文件（相对 repo 根、posix 路径；不存在则跳过，单文件条目不过滤）。
 * manifestPath 可注入（测试用 fixture 清单）。
 */
export function collectCodeHashEntries(
  manifestPath: string = CODE_HASH_MANIFEST,
  root: string = REPO_ROOT,
): { relPath: string; content: Buffer }[] {
  const out: { relPath: string; content: Buffer }[] = []
  let text
  try {
    text = String(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return out
  }
  // 2026-11-17 性能（identity 逐字节不变）：旧版对每个条目先 stat 再读——walk 里每项一次
  // `statSync`，清单文件项还多一次 `existsSync`。180 个文件实测 15–17 ms/次，而 sha256 本身
  // ≈0 ms：成本全在**多余的 syscall**（Windows 上每次 open/stat 数十 µs）。现在目录判定走
  // `withFileTypes` 的 dirent，缺失/非普通文件只在**读失败后**用一次 stat 兜底区分 ⇒ entry 集
  // 与内容不变，syscall 减一半左右。
  const push = (p: string): void => {
    let content: Buffer
    try {
      content = fs.readFileSync(p)
    } catch (e) {
      // 慢路径（仅这份条目读不出来时）：区分「本来就不该收」与真 I/O 故障。
      // 静默吞掉 EACCES/EBUSY 会给出一个「少文件」的错 hash —— 比崩掉更危险，故照旧上抛。
      let isFile
      try {
        isFile = fs.statSync(p).isFile()
      } catch {
        isFile = false
      }
      if (!isFile) return // 不存在 / 目录 / 非普通文件 ⇒ 与旧 existsSync+isFile 同义
      throw e
    }
    out.push({ relPath: path.relative(root, p), content })
  }
  /** 清单条目必须留在 root 内：拒绝绝对路径、盘符、空段与 `..`（快照根校验的底层防线）。 */
  const manifestPathFor = (spec: string): string | null => {
    const s = spec.replace(/\\/g, '/')
    if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('\0')) return null
    const parts = s.split('/')
    if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
    return path.join(root, ...parts)
  }
  const walk = (dir: string): void => {
    const entries: { name: string; isDir: boolean; isLink: boolean }[] = []
    try {
      const raw = fs.readdirSync(dir, { withFileTypes: true })
      // 复制进自有字面量：AOT 编译器不信任 readdirSync 的 builtin 返回形状。
      for (let i = 0; i < raw.length; i++) {
        const e = raw[i]
        entries.push({
          name: String(e.name),
          isDir: Boolean(e.isDirectory()),
          isLink: Boolean(e.isSymbolicLink()),
        })
      }
    } catch {
      return // 目录不存在（旧版 existsSync 守卫同义）
    }
    for (const e of entries) {
      if (isSkippedCodeHashDir(e.name)) continue
      const p = path.join(dir, e.name)
      // 符号链接按旧语义跟随（旧版 statSync 会解引用，dirent 不会）
      let isDir = e.isDir
      if (!isDir && e.isLink) {
        try {
          isDir = fs.statSync(p).isDirectory()
        } catch {
          isDir = false
        }
      }
      if (isDir) walk(p)
      else if (!isSkippedCodeHashFile(e.name)) push(p)
    }
  }
  for (const raw of text.split(/\r?\n/)) {
    const spec = raw.trim()
    if (!spec || spec.startsWith('#')) continue
    const s = spec.replace(/\\/g, '/')
    const target = manifestPathFor(s.endsWith('/') ? s.slice(0, -1) : s)
    if (!target) continue // 非法条目当作不存在（verifySnapshotCodeHash 会先显式拒绝）
    if (s.endsWith('/')) walk(target)
    else push(target)
  }
  // relPath 归一化正斜杠——Windows 上的 self agent 用 path.relative 会产出反斜杠，
  // 与 Python 侧（已归一化）哈希不一致 ⇒ self 永远 codeHash 红姻。
  for (const e of out) e.relPath = e.relPath.replace(/\\/g, '/')
  return out
}

export function computeCodeHash(manifestPath?: string): string {
  return computeCodeHashFromFiles(collectCodeHashEntries(manifestPath))
}

/**
 * 以任意仓库根（dev 快照）计算 codeHash。
 *
 * 与 `computeCodeHash()` 的唯一区别是 root：清单里的相对路径都从 `root` 展开，
 * `relPath` 也相对 `root` 归一化。节点验证快照必须走这里，不能在 agent 里另写一份哈希。
 * 默认清单 = `<root>/sampler/codehash-files.txt`。
 */
export function computeCodeHashAt(root: string, manifestPath?: string): string {
  const manifest = manifestPath ?? path.join(root, 'sampler', 'codehash-files.txt')
  return computeCodeHashFromFiles(collectCodeHashEntries(manifest, root))
}

// ---------------- engine_epoch（EvalBench §2.5/§6.6；2026-09-17 统一到本清单） ----------------
/**
 * engine_epoch = sha256(codeHash)[0:16]（与 common.distribution.compute_engine_epoch 同式）。
 *
 * 2026-09-17 用户指令：rollout 与 eval 的「节点是否可用」必须同源 = codehash-files.txt。
 * 旧式 epoch = sha256(git_full_commit + GAMEPLAY_SPECS 指纹)[0:16] 掺了 git commit ⇒
 * 任何与 rollout/eval 无关的提交（dashboard / nn-training / docs）都把全节点判 stale、
 * 逼运维重启 sampler-agent。现改为 codeHash 的纯函数：无关提交不动清单内容 ⇒ epoch 不变。
 * 引擎文件（src/game/** 等）已并入清单，故「改引擎不改 codeHash」的漏网口同时关闭。
 *
 * 用途边界（2026-09-17）：本值 = **账本记录值**（EvalGameRow.engine / S10 记录级漂移
 * 哨兵），**不是节点门判据**——节点门（rollout 与 eval）比的是 codeHash 本身，
 * /v1/ping 也不再有 engineEpoch 字段。
 */
export function engineEpochFromCodeHash(codeHash: string): string {
  return new Bun.CryptoHasher('sha256').update(codeHash).digest('hex').slice(0, 16)
}

export function computeEngineEpoch(manifestPath?: string): string {
  return engineEpochFromCodeHash(computeCodeHash(manifestPath))
}

/** 诊断报告（F4，plan/dist-codehash-stale-fix.md）：`sha8\tsize\trelPath` 按 relPath
 * 排序，末行 `codeHash=<full>`——与 common.distribution.code_hash_report() 同格式，双侧 diff
 * 直接看出多/少/改。 */
export function codeHashReport(manifestPath?: string): string {
  const entries = collectCodeHashEntries(manifestPath)
  const sorted = [...entries].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  )
  const lines = sorted.map(
    (e) =>
      `${new Bun.CryptoHasher('sha256').update(e.content).digest('hex').slice(0, 8)}\t${e.content.length}\t${e.relPath}`,
  )
  lines.push(`codeHash=${computeCodeHashFromFiles(sorted)}`)
  return lines.join('\n')
}

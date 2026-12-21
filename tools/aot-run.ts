#!/usr/bin/env bun
/**
 * aot-run.ts — 默认 AOT 执行器（Bun 1.5 `bun compile`）。
 *
 * 为什么默认走 AOT：CPU 密集仿真每次冷启动都要重新编译热点。实测本机 macOS：
 *   bench-sim 10,800 tick：热身 JIT 16.7ms → AOT 6.7–8.2ms；
 *   batch-sim 3 stages × 10 seeds：wall 3.35s → 2.41s，CPU 6.17s → 2.37s。
 * 缓存键 = Bun 版本 + 平台 + src/tools 全量文件 mtime/size + 三个根配置；
 * 任一变化即重编译，避免源码改了却跑旧二进制。产物固定落 tmp/aot/<name>，不进 git。
 *
 * 用法：bun tools/aot-run.ts <entry.ts> [args...]
 * 退出码与被测程序一致；编译失败以 2 退出。
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const OUT_DIR = join(ROOT, 'tmp', 'aot')

/** 递归收集目录下所有普通文件（跳过符号链接与消失中的文件）。 */
export function walk(dir: string, out: string[]): void {
  let entries: Dirent[] = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (e.isFile()) out.push(p)
  }
}

/** 源码指纹：同指纹 = 同二进制；Bun 升级后必须失效（AOT 产物与运行时版本绑定）。 */
export function fingerprint(): string {
  const h = createHash('sha256')
  h.update(Bun.version)
  h.update(process.platform)
  for (const rel of ['package.json', 'bunfig.toml', 'tsconfig.json']) {
    const p = join(ROOT, rel)
    if (existsSync(p)) h.update(rel).update(readFileSync(p))
  }
  const files: string[] = []
  for (const rel of ['src', 'tools']) walk(join(ROOT, rel), files)
  files.sort()
  for (const p of files) {
    try {
      const st = lstatSync(p)
      h.update(p.slice(ROOT.length)).update(String(st.mtimeMs)).update(String(st.size))
    } catch {
      // 扫描中有文件消失：下一轮指纹会变，届时重编译。
    }
  }
  return h.digest('hex').slice(0, 16)
}

async function main(): Promise<void> {
  const [entry, ...args] = process.argv.slice(2)
  if (!entry) {
    console.error('usage: bun tools/aot-run.ts <entry.ts> [args...]')
    process.exit(2)
  }
  const name = basename(entry).replace(/\.[^.]+$/, '')
  const outBase = join(OUT_DIR, name)
  const out = process.platform === 'win32' ? `${outBase}.exe` : outBase
  const keyPath = `${outBase}.key`
  const key = fingerprint()
  mkdirSync(OUT_DIR, { recursive: true })

  const cached = existsSync(out) && existsSync(keyPath) && readFileSync(keyPath, 'utf8') === key
  let exe = out
  if (!cached) {
    // 并行测试/多 worker 会同指纹并发编译同一入口：各编各的临时产物再原子换名，
    // 不直接写 `out`（Windows 上运行中的 exe 不可覆盖，会报 EPERM）。
    const ext = process.platform === 'win32' ? '.exe' : ''
    const tmpOut = `${outBase}.${process.pid}.${Date.now()}.tmp${ext}`
    const r = Bun.spawnSync({
      cmd: [process.execPath, 'compile', '--no-script', '--trim', entry, '--outfile', tmpOut],
      cwd: ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    })
    if (r.exitCode !== 0) {
      rmSync(tmpOut, { force: true })
      process.stderr.write(`${r.stdout.toString()}${r.stderr.toString()}`)
      process.exit(2)
    }
    const settled = existsSync(out) && existsSync(keyPath) && readFileSync(keyPath, 'utf8') === key
    if (settled) {
      rmSync(tmpOut, { force: true })
    } else {
      try {
        renameSync(tmpOut, out)
        writeFileSync(keyPath, key, 'utf8')
      } catch {
        // 目标 exe 正被其它并发进程执行/替换：本次直接跑临时产物，退出后清理。
        const reuse =
          existsSync(out) && existsSync(keyPath) && readFileSync(keyPath, 'utf8') === key
        if (reuse) {
          rmSync(tmpOut, { force: true })
        } else {
          exe = tmpOut
        }
      }
    }
  }

  const child = Bun.spawn([exe, ...args], {
    cwd: ROOT,
    stdio: ['inherit', 'inherit', 'inherit'],
    // 告知编译产物两件事（见 tools/lib/repo-root.ts / bun-runtime.ts）：
    // ① 真实仓库根——其 import.meta.dir 在只读虚拟盘上；
    // ② 真正的 bun 解释器——产物还要再拉子进程（serve worker / 探针 / bun build）。
    env: { ...process.env, BUN_AOT_REPO_ROOT: ROOT, BUN_EXEC_PATH: process.execPath },
    windowsHide: true,
  })
  const code = await child.exited
  if (exe !== out) rmSync(exe, { force: true })
  process.exit(code)
}

if (import.meta.main) await main()

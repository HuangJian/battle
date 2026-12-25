/**
 * AOT 缓存产物按需重编译的回归（2026-12-22）：
 * `rule-pool-debug rerun` 曾在 AOT 独立可执行模式下直接 spawn 旧 `eval-course-ckpt.exe`，
 * 改了 src/tools 后仍跑旧代码（翻转局净胜、满池倒退的假读数）。现在共享的
 * `aotBinaryFresh(root, name)` 必须在 spawn 前校验源码指纹。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aotBinaryFresh, fingerprint } from '../tools/lib/aot-default'

function fixture(): { root: string; source: string; key: string; bin: string } {
  const root = mkdtempSync(join(tmpdir(), 'aot-fresh-'))
  mkdirSync(join(root, 'tools'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'tmp', 'aot'), { recursive: true })
  writeFileSync(join(root, 'tools', 'aot-run.ts'), '// entry\n')
  writeFileSync(join(root, 'tools', 'helper.ts'), '// helper\n')
  const source = join(root, 'src', 'a.ts')
  writeFileSync(source, 'export const a = 1\n')
  writeFileSync(join(root, 'package.json'), '{}\n')
  writeFileSync(join(root, 'bunfig.toml'), 'preload = []\n')
  writeFileSync(join(root, 'tsconfig.json'), '{}')
  const base = join(root, 'tmp', 'aot', 'demo')
  const bin = process.platform === 'win32' ? `${base}.exe` : base
  const key = `${base}.key`
  writeFileSync(bin, 'binary')
  writeFileSync(key, fingerprint(root))
  return { root, source, key, bin }
}

describe('aotBinaryFresh：AOT 产物必须按当前源码指纹复用', () => {
  it('key 与当前指纹一致 ⇒ 可复用', () => {
    const { root } = fixture()
    try {
      expect(aotBinaryFresh(root, 'demo')).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('源码变更（size/mtime 变化）⇒ 旧产物失活，即使 .exe 还在', () => {
    const { root, source } = fixture()
    try {
      writeFileSync(source, 'export const a = 111111\n')
      expect(aotBinaryFresh(root, 'demo')).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('缺 key 或缺二进制 ⇒ 失活', () => {
    const withKey = fixture()
    try {
      rmSync(withKey.key, { force: true })
      expect(aotBinaryFresh(withKey.root, 'demo')).toBe(false)
    } finally {
      rmSync(withKey.root, { recursive: true, force: true })
    }
    const withBin = fixture()
    try {
      rmSync(withBin.bin, { force: true })
      expect(aotBinaryFresh(withBin.root, 'demo')).toBe(false)
    } finally {
      rmSync(withBin.root, { recursive: true, force: true })
    }
  })
})

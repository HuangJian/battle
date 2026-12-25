import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * exports.test.ts — W4-4：未引用导出 = 0（allowlist 明示）。
 *
 * 口径：src 下每个导出名必须在 src + test 的源码里至少再被引用一次（声明本身算 1 次）。
 * allowlist 只允许列出有明确理由的公共常量/类型；新增例外必须在这里写明原因。
 */
// 明确例外：StubSessionAdapter 是 sites/stub 的 W5 骨架公开形状（无运行时调用；不删旧 API）。
const ALLOWLIST = new Set<string>(['StubSessionAdapter'])

function tsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...tsFiles(p))
    else if (name.endsWith('.ts')) out.push(p)
  }
  return out
}

const SRC = join(import.meta.dir, '../src')
const TEST = join(import.meta.dir)
const srcFiles = tsFiles(SRC)
const testFiles = tsFiles(TEST)
const corpus = [...srcFiles, ...testFiles].map((p) => readFileSync(p, 'utf8')).join('\n')

function exportsOf(text: string): string[] {
  const names: string[] = []
  const decl =
    /^export\s+(?:async\s+)?(?:const|let|function|class|type|interface|enum)\s+([A-Za-z_]\w*)/gm
  for (const m of text.matchAll(decl)) names.push(m[1]!)
  const braces = /^export\s*\{([^}]+)\}/gm
  for (const m of text.matchAll(braces)) {
    for (const part of m[1]!.split(',')) {
      const name =
        part
          .trim()
          .split(/\s+as\s+/)
          .pop()
          ?.trim() ?? ''
      if (/^[A-Za-z_]\w*$/.test(name)) names.push(name)
    }
  }
  return names
}

describe('导出卫生：未引用导出 = 0', () => {
  it('src 的所有导出名都在 src/test 中至少被引用一次（或明示 allowlist）', () => {
    const unused: string[] = []
    for (const file of srcFiles) {
      const text = readFileSync(file, 'utf8')
      for (const name of new Set(exportsOf(text))) {
        if (ALLOWLIST.has(name)) continue
        const count = corpus.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0
        if (count < 2) unused.push(`${file.slice(SRC.length + 1)}:${name}`)
      }
    }
    expect(unused).toEqual([])
  })
})

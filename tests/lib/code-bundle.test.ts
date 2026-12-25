import { afterAll, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from '../../sampler/codehash-files'
import {
  CodeBundleError,
  type CodeBundleErrorCode,
  codeBundleDigest,
  collectIncludes,
  findDependencyCalls,
  scanEntryClosure,
  validateIncludePath,
} from '../../tools/lib/code-bundle'

const TMP = path.join(REPO_ROOT, 'tmp', 'pytest-tmp')
fs.mkdirSync(TMP, { recursive: true })
const dirs: string[] = []

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(TMP, `${prefix}-`))
  dirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content)
}

function expectCode(fn: () => unknown, code: CodeBundleErrorCode): void {
  try {
    fn()
    throw new Error('expected throw')
  } catch (e) {
    expect(e).toBeInstanceOf(CodeBundleError)
    expect((e as CodeBundleError).code).toBe(code)
  }
}

describe('findDependencyCalls', () => {
  it('字面量 import/require/new URL 收进闭包；注释和字符串不误报', () => {
    const calls = findDependencyCalls(`
      // import(variable) in a comment is not a dependency
      const s = "import(variable)"
      import('./lit')
      const p = require('./req')
      const u = new URL('./worker.ts', import.meta.url)
      obj.import('./not-a-dependency')
      obj.require('./also-not')
      void p; void u;
    `)
    expect(calls.literals).toEqual(['./lit', './req'])
    expect(calls.newUrlLiterals).toEqual(['./worker.ts'])
    expect(calls.dynamicImports).toEqual([])
    expect(calls.dynamicUrls).toEqual([])
  })

  it('变量 import/require/new URL 被单独识别（scanImports 不返回它们）', () => {
    const calls = findDependencyCalls(`
      const n = './x'
      import(n)
      require(n)
      new URL(n, import.meta.url)
    `)
    expect(calls.dynamicImports).toEqual(['import', 'require'])
    expect(calls.dynamicUrls.length).toBe(1)
  })
})

describe('scanEntryClosure', () => {
  it('递归静态 import/re-export/new URL，返回排序去重的仓库相对路径', () => {
    const root = tmpDir('closure')
    write(
      root,
      'entry.ts',
      `
      import { helper } from './helper'
      import './side.ts'
      export * from './reexport'
      const w = new URL('./worker.ts', import.meta.url)
      void helper; void w;
    `,
    )
    write(root, 'helper.ts', `export const helper = 1; import './nested/deep'`)
    write(root, 'side.ts', `export {}`)
    write(root, 'reexport.ts', `export const r = 1`)
    write(root, 'worker.ts', `export const w = 1`)
    write(root, 'nested/deep.ts', `export {}`)
    expect(scanEntryClosure('entry.ts', { repoRoot: root })).toEqual([
      'entry.ts',
      'helper.ts',
      'nested/deep.ts',
      'reexport.ts',
      'side.ts',
      'worker.ts',
    ])
  })

  it('动态 import/URL、裸包、无法解析的依赖都响亮失败', () => {
    const root = tmpDir('closure-bad')
    write(root, 'dyn.ts', `const p = './x'; import(p)`)
    expectCode(() => scanEntryClosure('dyn.ts', { repoRoot: root }), 'dynamic-import')

    write(root, 'dyn-url.ts', `const p = './x'; new URL(p, import.meta.url)`)
    expectCode(() => scanEntryClosure('dyn-url.ts', { repoRoot: root }), 'dynamic-url')

    write(root, 'bare.ts', `import 'zod'`)
    expectCode(() => scanEntryClosure('bare.ts', { repoRoot: root }), 'bare-package')

    write(root, 'missing.ts', `import './nope'`)
    expectCode(() => scanEntryClosure('missing.ts', { repoRoot: root }), 'cannot-resolve')
  })

  it('入口必须在仓库内且存在', () => {
    const root = tmpDir('closure-entry')
    expectCode(() => scanEntryClosure('missing.ts', { repoRoot: root }), 'entry-missing')
    expectCode(() => scanEntryClosure('../x.ts', { repoRoot: root }), 'outside-root')
  })
})

describe('include 校验与 bundle digest', () => {
  it('接受普通文件，拒绝穿越/绝对路径/目录', () => {
    const root = tmpDir('include')
    write(root, 'data/a.json', '{"a":1}')
    expect(validateIncludePath('data/a.json', root)).toBe('data/a.json')
    expectCode(() => validateIncludePath('../x', root), 'outside-root')
    expectCode(() => validateIncludePath('/abs', root), 'outside-root')
    expectCode(() => validateIncludePath('data', root), 'not-file')
  })

  it('拒绝 symlink（文件系统不支持创建 symlink 时跳过）', () => {
    const root = tmpDir('include-link')
    write(root, 'data/a.json', '{"a":1}')
    const link = path.join(root, 'link.json')
    try {
      fs.symlinkSync(path.join(root, 'data/a.json'), link)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      // WSL/UNC 等文件系统可能返回 EPERM/EACCES/ENOSYS；这是环境能力缺失，不是校验逻辑失败。
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOSYS') return
      throw e
    }
    expectCode(() => validateIncludePath('link.json', root), 'symlink')
  })

  it('collectIncludes 去重并保持排序；digest 与输入顺序无关', () => {
    const root = tmpDir('include-digest')
    write(root, 'a.txt', 'A')
    write(root, 'b.txt', 'B')
    const files = collectIncludes(['b.txt', 'a.txt', 'a.txt'], { repoRoot: root })
    expect(files.map((f) => f.path)).toEqual(['a.txt', 'b.txt'])
    expect(codeBundleDigest(files)).toBe(codeBundleDigest([...files].reverse()))
  })
})

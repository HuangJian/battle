import { afterAll, describe, expect, it } from 'bun:test'
import { gzipSync } from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
import {
  DevBundleError,
  DEV_BUNDLE_LIMITS,
  type DevBundleErrorCode,
  agentFileGuard,
  bundleDigest,
  parseDevBundle,
  planExtract,
  prunePlan,
  verifySnapshotCodeHash,
  type DevBundleEntry,
} from '../code-snapshot'
import { computeCodeHashAt, computeCodeHashFromFiles, REPO_ROOT } from '../codehash-files'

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

function sha256(content: Buffer): string {
  return new Bun.CryptoHasher('sha256').update(content).digest('hex')
}

function entry(p: string, content: string): DevBundleEntry {
  const buf = Buffer.from(content)
  return { path: p, sha256: sha256(buf), content: buf }
}

function rawBundle(
  entries: readonly DevBundleEntry[],
  codeHash = bundleDigest(entries),
  digest?: string,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      codeHash,
      ...(digest ? { digest } : {}),
      entries: entries.map((e) => ({
        p: e.path,
        sha256: e.sha256,
        d: e.content.toString('base64'),
      })),
    }),
  )
}

function expectCode(fn: () => unknown, code: DevBundleErrorCode): void {
  try {
    fn()
    throw new Error('expected throw')
  } catch (e) {
    expect(e).toBeInstanceOf(DevBundleError)
    expect((e as DevBundleError).code).toBe(code)
  }
}

describe('parseDevBundle', () => {
  it('解出条目并校验整体 digest；返回按 path 排序', () => {
    const b = parseDevBundle(rawBundle([entry('b.txt', 'B'), entry('a.txt', 'A')]))
    expect(b.entries.map((e) => e.path)).toEqual(['a.txt', 'b.txt'])
    expect(b.entries[0]!.content.toString()).toBe('A')
    expect(b.codeHash).toBe(bundleDigest([entry('a.txt', 'A'), entry('b.txt', 'B')]))
  })

  it('dev 快照可把 codeHash 与条目 digest 分开；显式 digest 仍逐字节校验', () => {
    const entries = [entry('sampler/codehash-files.txt', 'src/a.ts\n'), entry('src/a.ts', 'A')]
    const digest = bundleDigest(entries)
    const codeHash = computeCodeHashFromFiles([{ relPath: 'src/a.ts', content: Buffer.from('A') }])
    const b = parseDevBundle(rawBundle(entries, codeHash, digest))
    expect(b.codeHash).toBe(codeHash)
    expect(b.digest).toBe(digest)
    expectCode(
      () => parseDevBundle(rawBundle(entries, codeHash, 'f'.repeat(64))),
      'digest-mismatch',
    )
    expectCode(() => parseDevBundle(rawBundle(entries, codeHash, 'not-hex')), 'bundle-format')
  })

  it('自动识别 gzip，且同内容 digest 与顺序无关', () => {
    const entries = [entry('a.txt', 'A'), entry('b.txt', 'B')]
    const raw = rawBundle(entries)
    expect(parseDevBundle(gzipSync(raw)).codeHash).toBe(bundleDigest(entries))
    expect(bundleDigest([...entries].reverse())).toBe(bundleDigest(entries))
  })

  it('拒绝路径穿越/绝对路径/盘符/空段/重复条目', () => {
    for (const p of ['../x', '/abs', 'C:/x', 'a//b', 'a/./b', 'a\\b']) {
      const e = entry(p, 'x')
      expectCode(() => parseDevBundle(rawBundle([e])), 'bad-path')
    }
    const e = entry('a.txt', 'x')
    expectCode(() => parseDevBundle(rawBundle([e, e])), 'duplicate-entry')
    expectCode(() => parseDevBundle(rawBundle([entry('a\0b', 'x')])), 'bad-path')
    expectCode(() => parseDevBundle(rawBundle([entry(`${'a'.repeat(513)}.txt`, 'x')])), 'bad-path')
  })

  it('拒绝坏 base64 / 坏 sha / digest 不符 / 超限', () => {
    const e = entry('a.txt', 'x')
    const badSha = Buffer.from(
      JSON.stringify({
        v: 1,
        codeHash: bundleDigest([e]),
        entries: [{ p: 'a.txt', sha256: '0'.repeat(64), d: 'eA==' }],
      }),
    )
    expectCode(() => parseDevBundle(badSha), 'bad-digest')
    const badB64 = Buffer.from(
      JSON.stringify({
        v: 1,
        codeHash: bundleDigest([e]),
        entries: [{ p: 'a.txt', sha256: e.sha256, d: '!!!' }],
      }),
    )
    expectCode(() => parseDevBundle(badB64), 'bundle-format')
    expectCode(() => parseDevBundle(rawBundle([e], 'f'.repeat(64))), 'digest-mismatch')
    expectCode(
      () => parseDevBundle(rawBundle([entry('a.txt', 'x')]), { limits: { maxEntries: 0 } }),
      'too-many-entries',
    )
    expectCode(
      () => parseDevBundle(rawBundle([entry('a.txt', 'xx')]), { limits: { maxFileBytes: 1 } }),
      'file-too-large',
    )
    expectCode(
      () => parseDevBundle(Buffer.alloc(DEV_BUNDLE_LIMITS.maxCompressedBytes + 1)),
      'bundle-too-large',
    )
    // 解压后总量、单文件、条目数三道上限都要在落盘前拒绝（plan §5.3）。
    expectCode(
      () =>
        parseDevBundle(gzipSync(rawBundle([entry('a.txt', 'xx')])), {
          limits: { maxDecompressedBytes: 5 },
        }),
      'bundle-too-large',
    )
    expectCode(
      () =>
        parseDevBundle(rawBundle([entry('a.txt', 'xxxx'), entry('b.txt', 'yyyy')]), {
          limits: { maxDecompressedBytes: 5 },
        }),
      'bundle-too-large',
    )
  })
})

describe('planExtract / agentGuard / prune', () => {
  it('落点必须留在目标根内', () => {
    const planned = planExtract([entry('a/b.txt', 'x')], '/tmp/snap')
    expect(planned[0]!.absPath).toBe('/tmp/snap/a/b.txt')
    expectCode(
      () =>
        planExtract(
          [{ path: '../x', sha256: sha256(Buffer.from('x')), content: Buffer.from('x') }],
          '/tmp/snap',
        ),
      'bad-path',
    )
  })

  it('guard 只遍历 bootDigests；tests/scripts 额外条目忽略，未知 sampler 条目拒绝', () => {
    const a = entry('sampler/a.ts', 'A')
    const boot = new Map([[a.path, a.sha256]])
    expect(agentFileGuard(boot, [a, entry('sampler/tests/x.test.ts', 'T')]).ok).toBe(true)
    const bad = agentFileGuard(boot, [entry('sampler/a.ts', 'B')])
    expect(bad.ok).toBe(false)
    expect(bad.mismatched).toEqual(['sampler/a.ts'])
    const missing = agentFileGuard(boot, [])
    expect(missing.missing).toEqual(['sampler/a.ts'])
    const unknown = agentFileGuard(boot, [a, entry('sampler/evil.ts', 'E')])
    expect(unknown.unexpected).toEqual(['sampler/evil.ts'])
  })

  it('prune 保 active + 最近 KEEP，只返回 16-hex 目录', () => {
    const active = 'a'.repeat(16)
    const dirs = [
      { name: active, mtimeMs: 999 },
      { name: 'b'.repeat(16), mtimeMs: 100 },
      { name: 'c'.repeat(16), mtimeMs: 300 },
      { name: 'd'.repeat(16), mtimeMs: 200 },
      { name: '.tmp-x', mtimeMs: 999 },
      { name: 'not-a-hash', mtimeMs: 999 },
    ]
    expect(prunePlan(dirs, active, 1)).toEqual(['b'.repeat(16), 'd'.repeat(16)])
    expectCode(() => prunePlan(dirs, active, NaN), 'bundle-format')
  })
})

describe('verifySnapshotCodeHash', () => {
  it('在快照根上重算并与 header 对账；非法 manifest 先拒绝', () => {
    const root = tmpDir('snap')
    fs.mkdirSync(path.join(root, 'dir'), { recursive: true })
    fs.writeFileSync(path.join(root, 'a.txt'), 'A')
    fs.writeFileSync(path.join(root, 'dir', 'b.txt'), 'B')
    const manifest = path.join(root, 'sampler', 'codehash-files.txt')
    fs.mkdirSync(path.dirname(manifest), { recursive: true })
    fs.writeFileSync(manifest, '# test\na.txt\ndir/\n')
    const expected = computeCodeHashFromFiles([
      { relPath: 'a.txt', content: Buffer.from('A') },
      { relPath: 'dir/b.txt', content: Buffer.from('B') },
    ])
    expect(computeCodeHashAt(root, manifest)).toBe(expected)
    expect(verifySnapshotCodeHash(root, manifest, expected)).toBe(expected)
    expectCode(() => verifySnapshotCodeHash(root, manifest, 'f'.repeat(64)), 'digest-mismatch')

    fs.writeFileSync(manifest, '../evil\n')
    expectCode(() => verifySnapshotCodeHash(root, manifest, expected), 'bad-path')

    const outside = path.join(TMP, `outside-${path.basename(root)}.txt`)
    fs.writeFileSync(outside, 'a.txt\n')
    expectCode(() => verifySnapshotCodeHash(root, outside, expected), 'bad-path')
  })
})

describe('dev-json-v1 固定跨语言 fixture（plan §10.4）', () => {
  it('Python 打包的 gzip 经 TS parseDevBundle + computeCodeHashAt 与 Python compute_code_hash 一致', () => {
    // 固定 fixture，不依赖真仓：Python 侧 nn-training/tests/remote/test_dev_code_pack.py
    // 用 pack_dev_bundle 重打并逐字节对账 bundle.json.gz + expected.json；本侧验证解析与重算。
    const fixture = path.join(REPO_ROOT, 'tests', 'fixtures', 'dev-bundle')
    const expected = JSON.parse(fs.readFileSync(path.join(fixture, 'expected.json'), 'utf8')) as {
      codeHash: string
      digest: string
      files: number
      gzipSha256: string
    }
    const gz = fs.readFileSync(path.join(fixture, 'bundle.json.gz'))
    expect(sha256(gz)).toBe(expected.gzipSha256)
    const b = parseDevBundle(new Uint8Array(gz))
    expect(b.codeHash).toBe(expected.codeHash)
    expect(b.digest).toBe(expected.digest)
    expect(b.entries).toHaveLength(expected.files)
    // digest != codeHash：清单外的 sampler/tests/extra.test.ts 只影响条目 digest。
    expect(b.digest).not.toBe(b.codeHash)

    const root = tmpDir('dev-cross')
    for (const e of planExtract(b.entries, root)) {
      fs.mkdirSync(path.dirname(e.absPath), { recursive: true })
      fs.writeFileSync(e.absPath, e.content)
    }
    expect(computeCodeHashAt(root)).toBe(expected.codeHash)
    expect(
      verifySnapshotCodeHash(
        root,
        path.join(root, 'sampler', 'codehash-files.txt'),
        expected.codeHash,
      ),
    ).toBe(expected.codeHash)
  })
})

/**
 * native-parity.test.ts —— native features 内核 vs wasm 的**容差等价门**（评审 B2/B3）。
 *
 * 2026-11-16 起两侧**不再逐位**：native 用 `-ffp-contract=fast`（x64 加 `-mfma`）换
 * +8.4% 内核吞吐，FMA 把「一次乘法 + 一次加法各舍入」变成「一次舍入」⇒ 末位差 ~1e-7，
 * 实测 `bufA` 最大差 6e-5（该张量 max 152）。口径改为同 attestation 的
 * `ATTEST_TOLERANCE`（相对张量最大绝对值的 1e-5，两侧各留 ~20×/10^5 倍余量），
 * 逐位断言换成独立重实现的容差断言（阈值是契约，比较器在测试里自己写）。
 *
 * 为什么这个测试必须存在（rollout-eval-opt.plan.md §4 T0′）：
 *  原先「native 与 wasm 8/8 逐位一致」只存在于一个手工脚本里（硬编码 tmp/conv_cli.exe、
 *  脚本自己不构建），tmp 一清就再也验不了。2026-09-22 起两侧已是**同一份内核源码**
 *  （`src/nn/conv/conv.c`，native 与 wasm32 两个编译目标），但本门禁**仍然必要**：
 *  两侧唯一的差异量是目标条件常量 `CF_PW_PX`（wasm 8 / native 16），它只决定「哪些像素进
 *  同一条向量寄存器」，契约要求两侧输出**逐位相同**；哪天有人动了累加次序（或删了
 *  `-ffp-contract=off`），先红的就是这条。逐位一致性只靠机械对拍钉住，不靠"同序"的口头约定。
 *
 * 覆盖三件：
 *  ① 共享库（bun:ffi，生产路径）对 wasm：8 次随机输入，pooled 与 bufA **逐字节**相等；
 *  ② 参考 CLI（tmp/native/conv_features_cli.exe，独立进程）对 wasm：同一断言 —— T0 可复现；
 *  ③ attestation 守卫：库里核算是错的（注入 poison 库）⇒ 生产入口必须**回落 wasm** 且响亮。
 *
 * 缺编译器（>无 clang）时 ①② 优雅跳过并打一行说明——跳过是**响亮**的，不静默变绿。
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
process.chdir(ROOT)

/** 本文件的 scratch 目录：跑完即删；被 kill 时由 nn-clean-tmp.py 兜底。 */
const scratchDirs: string[] = []
afterAll(() => {
  for (const d of scratchDirs) fs.rmSync(d, { recursive: true, force: true })
})

const { runStudentConvWasm, runStudentFeatures } = await import('../src/nn/conv/conv.ts')
// 生产模型构建入口（缓存键前提那条用例要断言它的实例语义）
const { buildModelFromText } = await import('../src/nn/infer.ts')
const {
  ATTEST_TOLERANCE,
  featuresEngine,
  nativeLibCandidates,
  nativeStatus,
  resetNativeConvForTest,
  runStudentConvNative,
  setNativeConvEnabled,
} = await import('../src/nn/conv/conv_native_adapter.ts')
const { buildNative, nativeArtifactNames, nativeStaleReason, NATIVE_ABI } =
  await import('../sampler/native-build.ts')

const BOARD = 26
const SP = BOARD * BOARD
const H = 64
const D = 8
const IN_CH = 19

interface TestModel {
  in16: Float32Array
  stemW: Float32Array
  stemB: Float32Array
  dwW: Float32Array[]
  dwB: Float32Array[]
  pwW: Float32Array[]
  pwB: Float32Array[]
  pooled: Float32Array
  bufA: Float32Array
}

interface TestShape {
  inCh: number
  h: number
  d: number
}
const PROD_SHAPE: TestShape = { inCh: IN_CH, h: H, d: D }

function shapeOf(m: TestModel): TestShape {
  return { inCh: m.in16.length / SP, h: m.stemB.length, d: m.dwW.length }
}

/** 确定性伪随机（LCG）——不用 Math.random，失败可复现。 */
function makeRng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fill(rng: () => number, n: number, scale = 0.4): Float32Array {
  const a = new Float32Array(n)
  for (let i = 0; i < n; i++) a[i] = (rng() - 0.5) * scale
  return a
}

/** 一次性构造 shape 合法的假权重模型（对拍与数值无关；形状可换以覆盖运行期路径）。 */
function makeModel(seed = 20260921, s: TestShape = PROD_SHAPE): TestModel {
  const rng = makeRng(seed)
  return {
    in16: new Float32Array(s.inCh * SP),
    stemW: fill(rng, s.inCh * s.h * 9),
    stemB: fill(rng, s.h),
    dwW: Array.from({ length: s.d }, () => fill(rng, s.h * 25)),
    dwB: Array.from({ length: s.d }, () => fill(rng, s.h)),
    pwW: Array.from({ length: s.d }, () => fill(rng, s.h * s.h)),
    pwB: Array.from({ length: s.d }, () => fill(rng, s.h)),
    pooled: new Float32Array(s.h),
    bufA: new Float32Array(s.h * SP),
  }
}

function randInput(m: TestModel, rng: () => number): void {
  for (let i = 0; i < m.in16.length; i++) m.in16[i] = (rng() - 0.5) * 2
}

function bytesOf(a: Float32Array): Buffer {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength)
}

/**
 * 容差断言（独立重实现，不复用生产比较器）：`max|got−want| ≤ ATTEST_TOLERANCE × max(1, max|want|)`。
 * 返回实测最大差，供日志/失败信息用。
 */
function maxDiffWithinTolerance(got: Float32Array, want: Float32Array): number {
  let scale = 1
  for (let i = 0; i < want.length; i++) if (Math.abs(want[i]) > scale) scale = Math.abs(want[i])
  let maxDiff = 0
  for (let i = 0; i < got.length; i++) {
    const d = Math.abs(got[i] - want[i])
    if (d > maxDiff) maxDiff = d
  }
  expect(maxDiff).toBeLessThanOrEqual(ATTEST_TOLERANCE * scale)
  return maxDiff
}

/** 参考 CLI 的入参协议：magic u32 + shape i32[4] + in16 + wblob（顺序见 conv_cli.c）。 */
function packCliInput(m: TestModel): Buffer {
  const s = shapeOf(m)
  const parts: Float32Array[] = [m.in16, m.stemW, m.stemB, ...m.dwW, ...m.dwB, ...m.pwW, ...m.pwB]
  return Buffer.concat([
    Buffer.from(new Uint32Array([0x434f4e56]).buffer),
    Buffer.from(new Int32Array([BOARD, s.inCh, s.h, s.d]).buffer),
    ...parts.map((a) => bytesOf(a)),
  ])
}

const TRIALS = 8

const build = buildNative(ROOT, {})
const nativeOk = build.ok
if (!nativeOk) {
  console.warn(`[native-parity] native 未构建（${build.reason}）→ 对拍用例跳过（非静默变绿）`)
} else {
  console.log(
    `[native-parity] native 就绪：flags=${build.manifest!.flags.join(' ')} cc=${build.manifest!.ccVersion}`,
  )
}

describe('native 内核 vs wasm（容差）', () => {
  it.skipIf(!nativeOk)(`共享库 8 次随机输入 pooled+bufA 在容差内一致`, () => {
    resetNativeConvForTest()
    const m = makeModel()
    const rng = makeRng(7)
    let trials = 0
    let worst = 0
    for (let t = 0; t < TRIALS; t++) {
      randInput(m, rng)
      // 参考：wasm
      expect(runStudentConvWasm(m)).toBe(true)
      const wPooled = Float32Array.from(m.pooled)
      const wBufA = Float32Array.from(m.bufA)
      // 被测：native（生产入口；首次会先做 attestation）
      expect(runStudentConvNative(m, { runWasm: (x) => runStudentConvWasm(x) })).toBe(true)
      worst = Math.max(worst, maxDiffWithinTolerance(m.pooled, wPooled))
      worst = Math.max(worst, maxDiffWithinTolerance(m.bufA, wBufA))
      trials++
    }
    console.log(
      `[native-parity] 共享库 ${TRIALS} 次最大差 ${worst.toExponential(2)}（容差 ${ATTEST_TOLERANCE}）`,
    )
    expect(trials).toBe(TRIALS)
    expect(featuresEngine()).toBe('native')
    expect(nativeStatus().available).toBe(true)
  })

  it('基线变体（x64 无 -mfma 那份）也能过 attestation —— 老 CPU 的回落臂被实测过', () => {
    // 为什么单独一条：FMA 变体是首选路径，测试总是跑到它；而「≤Haswell 的机器」拿到的
    // 是基线产物，如果它只在老机器上被验证，等于把库的正确性赌在一台没人摸过的机器上。
    const rel = path.join(
      ROOT,
      'src',
      'nn',
      'conv',
      'prebuilt',
      `${process.platform}-${process.arch}`,
    )
    const lib = path.join(rel, nativeArtifactNames().lib)
    if (!fs.existsSync(lib)) {
      console.warn(
        `[native-parity] 仓里无 ${process.platform}-${process.arch} 基线 prebuilt → 跳过（非静默变绿）`,
      )
      return
    }
    const prev = process.env.NN_NATIVE_LIB
    process.env.NN_NATIVE_LIB = lib
    resetNativeConvForTest()
    try {
      const m = makeModel(20261116)
      randInput(m, makeRng(5))
      expect(runStudentConvWasm(m)).toBe(true)
      const wPooled = Float32Array.from(m.pooled)
      const wBufA = Float32Array.from(m.bufA)
      expect(runStudentConvNative(m, { runWasm: (x) => runStudentConvWasm(x) })).toBe(true)
      maxDiffWithinTolerance(m.pooled, wPooled)
      maxDiffWithinTolerance(m.bufA, wBufA)
      expect(nativeStatus().available).toBe(true)
      expect(nativeStatus().variant).toBe('baseline')
    } finally {
      if (prev === undefined) delete process.env.NN_NATIVE_LIB
      else process.env.NN_NATIVE_LIB = prev
      resetNativeConvForTest()
    }
  })

  it.skipIf(!nativeOk)('参考 CLI（独立进程）与 wasm 在容差内一致（T0 可复现）', () => {
    const exe = path.join(build.dir, nativeArtifactNames().exe)
    expect(fs.existsSync(exe)).toBe(true)
    const m = makeModel(4242)
    const rng = makeRng(11)
    for (let t = 0; t < 3; t++) {
      randInput(m, rng)
      expect(runStudentConvWasm(m)).toBe(true)
      const wPooled = Float32Array.from(m.pooled)
      const wBufA = Float32Array.from(m.bufA)
      const r = spawnSync(exe, { input: packCliInput(m), maxBuffer: 8 * 1024 * 1024 })
      expect(r.status).toBe(0)
      const out = r.stdout as Buffer
      expect(out.length).toBe((H + H * SP) * 4)
      const gotPooled = new Float32Array(out.buffer, out.byteOffset, H)
      const gotBufA = new Float32Array(out.buffer, out.byteOffset + H * 4, H * SP)
      maxDiffWithinTolerance(gotPooled, wPooled)
      maxDiffWithinTolerance(gotBufA, wBufA)
    }
  })

  it.skipIf(!nativeOk)('非生产形状（in_ch=5, h=15, d=2）也过同一套 native/wasm 容差门', () => {
    // h 不是 4 的倍数：同时覆盖 conv3 与 pw 的 oc 尾路径；形状全部运行期。
    resetNativeConvForTest()
    const m = makeModel(31337, { inCh: 5, h: 15, d: 2 })
    const rng = makeRng(13)
    for (let t = 0; t < 3; t++) {
      randInput(m, rng)
      expect(runStudentConvWasm(m)).toBe(true)
      const wPooled = Float32Array.from(m.pooled)
      const wBufA = Float32Array.from(m.bufA)
      expect(runStudentConvNative(m, { runWasm: (x) => runStudentConvWasm(x) })).toBe(true)
      maxDiffWithinTolerance(m.pooled, wPooled)
      maxDiffWithinTolerance(m.bufA, wBufA)
    }
    expect(featuresEngine()).toBe('native')
  })

  it('形状不自洽（pwB 被截断）时生产入口不启用任何加速后端', () => {
    resetNativeConvForTest()
    const m = makeModel()
    const bad = { ...m, pwB: m.pwB.slice(0, 1) }
    expect(runStudentConvNative(bad, { runWasm: (x) => runStudentConvWasm(x) })).toBe(false)
    expect(runStudentConvWasm(bad)).toBe(false)
  })
})

describe('native 选择链（T1′：native → wasm → TS）', () => {
  it('setNativeConvEnabled(false) ⇒ 生产入口回落 wasm（基准量纯 wasm 臂用的开关）', async () => {
    setNativeConvEnabled(false)
    try {
      const m = makeModel(1234)
      expect(await runStudentFeatures(m)).toBe(true)
      expect(featuresEngine()).toBe('wasm')
      expect(nativeStatus().available).toBe(false)
    } finally {
      setNativeConvEnabled(true)
      resetNativeConvForTest()
    }
  })

  it('入库 prebuilt 排在候选里、且优先于本机构建（分发物 = 生产路径）', () => {
    const rel = `${process.platform}-${process.arch}`
    const pb = path.join(ROOT, 'src', 'nn', 'conv', 'prebuilt', rel)
    if (!fs.existsSync(pb)) {
      console.warn(`[native-parity] 仓里无 ${rel} 的 prebuilt → 优先级断言跳过（非静默变绿）`)
      return
    }
    const c = nativeLibCandidates()
    const iPre = c.findIndex((p) => p.includes('native-prebuilt') || /prebuilt[\\/]/.test(p))
    const iLocal = c.findIndex((p) => p.includes(path.join('tmp', 'native')))
    expect(iPre).toBeGreaterThanOrEqual(0)
    expect(iLocal).toBeGreaterThan(iPre)
  })

  it('库路径候选：env 最优先，且覆盖 bundle 同级 / bundle 的 wasm 子目录 / cwd 的 tmp/native', () => {
    const prev = process.env.NN_NATIVE_LIB
    process.env.NN_NATIVE_LIB = 'X:/probe/conv_native.dll'
    try {
      const c = nativeLibCandidates()
      expect(c[0]).toBe('X:/probe/conv_native.dll')
      // cwd 的 tmp/native（源路径裸跑 / 一次性 spawn，cwd=仓根）
      expect(c.some((p) => p.includes(path.join('tmp', 'native')))).toBe(true)
      // 模块相对（源码 = src/nn/conv/prebuilt/<目标>/；bundle = 同相对路径的镜像副本）
      // 与 cwd（仓根）相对的同名副本
      expect(c.length).toBeGreaterThanOrEqual(4)
      expect(c.filter((p) => p.includes('conv_native')).length).toBeGreaterThanOrEqual(4)
    } finally {
      if (prev === undefined) delete process.env.NN_NATIVE_LIB
      else process.env.NN_NATIVE_LIB = prev
    }
  })
})

describe('eval 侧记账（T4：eval 与 rollout 同咽喉 + 可查）', () => {
  it('export-eval-game 的报告带 feat，且与 featuresEngine() 同口径（强制 TS 臂）', () => {
    // 用 NN_NATIVE=0/NN_WASM=0 在两个子进程里强制关掉加速后端 ⇒ 走 TS，
    // 验证「回落也要记账」这一半（形状运行期化后 h16/d2 本身已不再是回落理由）。
    const g = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'student-golden.json'), 'utf8'),
    ) as { h: number; d: number; params: Record<string, unknown> }
    const base = path.join(ROOT, 'tmp', 'pytest-tmp')
    fs.mkdirSync(base, { recursive: true })
    const work = fs.mkdtempSync(path.join(base, 'eval-acc-'))
    scratchDirs.push(work)
    const weights = path.join(work, 'weights.json')
    fs.writeFileSync(
      weights,
      JSON.stringify({ arch: { kind: 'student', h: g.h, d: g.d }, params: g.params }),
      { encoding: 'utf8' },
    )
    const out = path.join(work, 's0')
    const wver = 'e'.repeat(64)
    const r = spawnSync(
      process.execPath,
      [
        'tools/sim/export-eval-game.ts',
        '--weights',
        weights,
        '--stage',
        '0',
        '--seed',
        '1',
        '--max-ticks',
        '300',
        '--wver',
        wver,
        '--node-label',
        'test',
        '--out',
        out,
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
        env: { ...process.env, NN_NATIVE: '0', NN_WASM: '0' },
      },
    )
    expect(r.status).toBe(0)
    const report = JSON.parse(
      fs.readFileSync(path.join(out, '_eval_report.json'), 'utf8'),
    ) as Record<string, unknown>
    expect(report.wver).toBe(wver)
    expect(report.feat).toBe('ts')
    expect(report.outcome).toBeTruthy()
  })
})

describe('attestation 守卫（B2/B4）', () => {
  it.skipIf(!nativeOk)('核算是错的库 ⇒ 生产入口回落 wasm 并记录原因', async () => {
    // 故意编一个「输出全 0」的库：形状/ABI 都对，数值错 ⇒ 只有 attestation 能拦住它
    const dir = path.join(ROOT, 'tmp', 'native-poison')
    fs.mkdirSync(dir, { recursive: true })
    const src = path.join(dir, 'poison.c')
    fs.writeFileSync(
      src,
      '#include <string.h>\n' +
        'typedef struct { int board, in_ch, h, d; } cf_shape;\n' +
        '#if defined(_WIN32)\n#define EXPORT __declspec(dllexport)\n#else\n#define EXPORT\n#endif\n' +
        'EXPORT unsigned cf_abi(void) { return 3u; }\n' +
        'EXPORT int cf_student_features(const cf_shape* s, const float* w, const float* i, float* pooled, float* bufA, float* ws) {\n' +
        '  (void)w; (void)i; (void)ws;\n' +
        '  const int h = s ? s->h : 0;\n' +
        '  memset(pooled, 0, (size_t)h * sizeof(float));\n' +
        '  memset(bufA, 0, (size_t)h * 676 * sizeof(float));\n' +
        '  return 0;\n' +
        '}\n',
      { encoding: 'utf8' },
    )
    const outName = nativeArtifactNames().lib
    const out = path.join(dir, outName)
    const args =
      process.platform === 'darwin'
        ? ['-O3', '-dynamiclib', '-o', out, src]
        : ['-O3', '-shared', ...(process.platform === 'linux' ? ['-fPIC'] : []), '-o', out, src]
    const cc = spawnSync(build.manifest!.cc, args, { encoding: 'utf8', windowsHide: true })
    if (cc.status !== 0 || !fs.existsSync(out)) {
      console.warn(`[native-parity] poison 库编译失败 → 守卫用例跳过: ${cc.stderr?.slice(0, 200)}`)
      return
    }
    const prev = process.env.NN_NATIVE_LIB
    process.env.NN_NATIVE_LIB = out
    resetNativeConvForTest()
    try {
      const m = makeModel(99)
      randInput(m, makeRng(3))
      // 生产入口（native 优先）必须仍然成功——但只能由 wasm 完成
      expect(await runStudentFeatures(m)).toBe(true)
      expect(featuresEngine()).toBe('wasm')
      expect(nativeStatus().available).toBe(false)
      expect(nativeStatus().reason).toMatch(/attestation 失败/)
    } finally {
      if (prev === undefined) delete process.env.NN_NATIVE_LIB
      else process.env.NN_NATIVE_LIB = prev
      resetNativeConvForTest()
    }
  })

  it('指纹过期判定：源码 sha 不符 ⇒ 报「需重建」', () => {
    const dir = path.join(ROOT, 'tmp', 'native-stale-probe')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'native-build.json'),
      JSON.stringify({
        abi: NATIVE_ABI,
        cc: 'clang',
        ccVersion: 'probe',
        target: `${process.platform}-${process.arch}`,
        flags: [],
        sources: [{ path: 'src/nn/conv/conv.c', sha256: 'deadbeef' }],
        artifacts: {
          lib: { name: 'x', sha256: 'x', bytes: 1 },
          exe: { name: 'y', sha256: 'y', bytes: 1 },
        },
        builtAt: new Date().toISOString(),
      }),
      { encoding: 'utf8' },
    )
    const why = nativeStaleReason(ROOT, { outDir: 'tmp/native-stale-probe' })
    expect(why).toMatch(/源码已变/)
  })
})

/**
 * 权重 blob 缓存键的**前提**（2026-09-21 评审 ①）。
 *
 * native 侧 `ensureBlob` 用 `k.blobOwner === m.stemW`、wasm 侧用 `uploaded !== stemW` 判
 * 「要不要重传权重」——键是**引用身份**而不是内容。它安全的前提 = 权重视图不可变：每个
 * 模型实例由 `buildModelFromText` 一次性构建，全仓没有原地改权重的路径（导出器每局新建
 * 模型、权重文件按内容寻址 ⇒ 每局都是新数组）。
 *
 * 这条用例钉住那个前提本身：同一段权重文本两次构建 ⇒ **两个不同实例、内容相同**，且两次
 * 跑出的 features 逐字节相同（缓存重建是幂等的）。将来若有人给 `buildModelFromText` 加
 * 记忆化 / 复用 buffer，这里会红并给出该做什么（换缓存键或显式重建视图），而不是让 rollout
 * 静默继续用旧权重、attestation 也拦不住（它只在首用跑一次）。
 */
/** 旧 golden 的 stem 是 18ch（16 obs + 2 coord）；v7 内核要 19ch（17 obs + 2 coord）。
 *  这里只在测试内把 stem 加宽成同一布局（旧 16 列 | 0 | coord 后移），其余参数原样。 */
function widenStemToV7(entry: { shape: number[]; data: string }): {
  shape: number[]
  data: string
} {
  const [h, c, k1, k2] = entry.shape
  const raw = Buffer.from(entry.data, 'base64')
  const old = new Float32Array(h * c * k1 * k2)
  for (let i = 0; i < old.length; i++) old[i] = raw.readFloatLE(i * 4)
  const nc = c + 1
  const out = new Float32Array(h * nc * k1 * k2)
  const oldPlane = c * k1 * k2
  const newPlane = nc * k1 * k2
  for (let o = 0; o < h; o++) {
    // 旧 0..15（obs）原位；新第 16 列（v7 的 ch16）置 0；旧 16..17（coord）后移一列。
    for (let i = 0; i < (c - 2) * k1 * k2; i++) out[o * newPlane + i] = old[o * oldPlane + i]
    for (let i = (c - 2) * k1 * k2; i < (c - 1) * k1 * k2; i++) out[o * newPlane + i] = 0
    for (let i = (c - 1) * k1 * k2; i < oldPlane; i++)
      out[o * newPlane + (i + k1 * k2)] = old[o * oldPlane + i]
  }
  const enc = Buffer.alloc(out.length * 4)
  for (let i = 0; i < out.length; i++) enc.writeFloatLE(out[i], i * 4)
  return { shape: [h, nc, k1, k2], data: enc.toString('base64') }
}

describe('权重 blob 缓存键的前提：buildModelFromText 每次返回新实例', () => {
  const golden = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'student-golden-wasm.json'), 'utf8'),
  ) as { params: Record<string, { shape: number[]; data: string }> }
  const TEXT = JSON.stringify({
    arch: { kind: 'student', h: 64, d: 8 },
    params: {
      ...golden.params,
      'stem.weight': widenStemToV7(golden.params['stem.weight']),
    },
  })

  it('两次构建：引用不同、内容相同、features 逐字节相同', () => {
    const a = buildModelFromText(TEXT) as unknown as TestModel
    const b = buildModelFromText(TEXT) as unknown as TestModel
    // ① 引用不同 ⇒ native/wasm 两个缓存都会判「换实例」并重传
    expect(a.stemW).not.toBe(b.stemW)
    expect(a.dwW[0]).not.toBe(b.dwW[0])
    // ② 内容相同 ⇒ 重传幂等（是同一批权重，不是两份不同数据）
    expect(bytesOf(a.stemW).equals(bytesOf(b.stemW))).toBe(true)
    expect(bytesOf(a.dwW[0]).equals(bytesOf(b.dwW[0]))).toBe(true)
    // ③ 消费端：同一份确定性输入各跑一次，pooled/bufA 逐字节相同
    const rng = makeRng(11)
    for (let i = 0; i < a.in16.length; i++) {
      const v = (rng() - 0.5) * 2
      a.in16[i] = v
      b.in16[i] = v
    }
    expect(runStudentConvWasm(a)).toBe(true)
    expect(runStudentConvWasm(b)).toBe(true)
    expect(bytesOf(a.pooled).equals(bytesOf(b.pooled))).toBe(true)
    expect(bytesOf(a.bufA).equals(bytesOf(b.bufA))).toBe(true)
  })
})

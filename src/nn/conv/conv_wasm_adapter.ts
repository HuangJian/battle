/**
 * conv_wasm_adapter.ts —— StudentModel.features 的 wasm32 SIMD 后端（DECISIONS §311 提速①）。
 *
 * conv.wasm 由**与 native 同一份** `conv.c` 编译（clang --target=wasm32 -msimd128 -O3
 * -ffp-contract=off …，命令与 flags 见 native-prebuilt.ts::wasmBuildFlags 与
 * tools/agent/native-build.ts --wasm；产物入库在 prebuilt/wasm/conv.wasm）。
 *
 * 单源化（2026-09-22）之后两侧的差异只剩一个常量：`CF_PW_PX`（wasm 8 / 其余 16，
 * 只决定「哪些像素进同一条向量寄存器」，**不改变任何元素的累加次序**）。因此这里调用的是
 * native 侧同一个入口 `cf_student_features`：权重是**单 blob**，另有调用方工作区。
 *
 * 2026-12-06 起形状是运行期参数（`in_ch/h/d`；board 仍编译期 26）：本适配器从权重**反推**
 * 形状（conv-shape.ts::deriveConvShape），按形状计算线性内存布局，并把工作区放在同一块内存里。
 * 换网络宽度/深度/通道不再需要重编 wasm、不再 bump ABI。
 *
 * 两侧的契约是**容差等价，不是逐位**：逐张量
 * `max|native−wasm| ≤ ATTEST_TOLERANCE(=1e-5) × max(1, max|wasm|)`，由 tests/native-parity.test.ts
 * 钉死。原因在 native 侧的编译参数：`-ffp-contract=fast`（x64 加 `-mfma`）把「乘、加各舍入一次」
 * 并成「只舍入一次」⇒ 末位差 ~1 ulp。本文件的 `-ffp-contract=off` 是**必须保留的另一半**。
 *
 * 内存布局（单例；线性内存自 base 起，base = max(1MB, 模块初始内存)）：
 *     [wblob][in16][pooled][bufA][cfg 4×i32][ws]
 * 每 forward 拷 in16、读回 pooled + bufA；权重/工作区在形状不变时复用。
 * `bufA` 必须回拷（目标热图头唯一消费空间特征的历史事故见下）。
 */

import { readFileSync } from 'fs'
import {
  blobFloats,
  deriveConvShape,
  SP,
  shapeCfg,
  workspaceFloats,
  type ConvShape,
} from './conv-shape'

/** 生产入口需要的最小模型视图（与 native 侧同名接口同形）。 */
interface ConvModelView {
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

interface WasmRunner {
  /** 上传权重（实例/形状变化时）并跑 features → pooled 与 bufA 均已填。 */
  run(m: ConvModelView, s: ConvShape): boolean
}

interface Layout {
  key: string
  offBlob: number
  offIn: number
  offPooled: number
  offBufA: number
  offCfg: number
  offWs: number
}

let _runner: WasmRunner | null | undefined = undefined // undefined=未探测

function loadRunner(): WasmRunner | null {
  try {
    const bytes = readFileSync(new URL('./prebuilt/wasm/conv.wasm', import.meta.url))
    const mod = new WebAssembly.Module(bytes)
    const inst = new WebAssembly.Instance(mod)
    const mem = inst.exports.memory as WebAssembly.Memory | undefined
    if (!mem) {
      console.error('[conv-wasm] 模块未导出 memory（构建需带 -Wl,--export-memory）→ 回退 TS')
      return null
    }
    const abi = inst.exports['cf_abi'] as (() => number) | undefined
    const feats = inst.exports['cf_student_features'] as
      | ((
          cfg: number,
          wblob: number,
          in16: number,
          pooled: number,
          bufA: number,
          ws: number,
        ) => number)
      | undefined
    if (!feats) {
      console.error('[conv-wasm] 模块缺 cf_student_features 导出 → 回退 TS')
      return null
    }
    const got = abi?.()
    // 与 `native-prebuilt.ts::NATIVE_ABI` / `conv_native.h::CF_ABI` 同值；v3（形状运行期化）。
    const ABI = 3
    if (got !== ABI) {
      console.error(`[conv-wasm] ABI 不符（wasm ${String(got)} ≠ 期望 ${ABI}）→ 回退 TS`)
      return null
    }
    // base 必须在模块自己的静态区之后（当前内核已无 static scratch，但保留 1MB 下界是为了
    // 与旧产物/旧 JS 布局在数值上完全可比）。
    const base = Math.max(1 << 20, mem.buffer.byteLength)
    const f32At = (byteOff: number): Float32Array => new Float32Array(mem.buffer, byteOff)

    let layout: Layout | null = null
    // 上传缓存键 = stemW 的**引用身份**（与 native 侧 `k.blobOwner === m.stemW` 同族）：
    // 前提是权重视图不可变（`buildModelFromText` 一次性构建）。形状变化时 offset 变 ⇒
    // layout.key 进键，强制重传。
    let uploaded: unknown = null
    let uploadedKey = ''

    const ensureLayout = (s: ConvShape): Layout => {
      const key = `${s.inCh}/${s.h}/${s.d}`
      if (layout && layout.key === key) return layout
      const nBlob = blobFloats(s)
      const nIn = s.inCh * SP
      const nWs = workspaceFloats(s)
      const need = base + (nBlob + nIn + s.h + s.h * SP + 4 + nWs) * 4
      const grow = Math.ceil((need - mem.buffer.byteLength) / 65536)
      if (grow > 0) mem.grow(grow)
      const offBlob = base
      const offIn = offBlob + nBlob * 4
      const offPooled = offIn + nIn * 4
      const offBufA = offPooled + s.h * 4
      const offCfg = offBufA + s.h * SP * 4
      const offWs = offCfg + 16
      layout = { key, offBlob, offIn, offPooled, offBufA, offCfg, offWs }
      uploaded = null
      uploadedKey = ''
      return layout
    }

    const runner: WasmRunner = {
      run(m, s) {
        const L = ensureLayout(s)
        const memNow = mem.buffer.byteLength
        const check = (name: string, off: number, len: number): void => {
          if (off + len * 4 > memNow)
            throw new Error(`[conv-wasm] ${name} 越界: off=${off} len=${len} mem=${memNow}`)
        }
        if (uploaded !== m.stemW || uploadedKey !== L.key) {
          // 首次 / 换实例 / 换形状：按 blob 内的固定偏移逐区上传（无需先在 JS 侧拼大数组）
          let off = L.offBlob
          check('stemW', off, m.stemW.length)
          f32At(off).set(m.stemW)
          off += m.stemW.length * 4
          check('stemB', off, m.stemB.length)
          f32At(off).set(m.stemB)
          off += m.stemB.length * 4
          for (let i = 0; i < s.d; i++) {
            check(`dwW${i}`, off, m.dwW[i]!.length)
            f32At(off).set(m.dwW[i]!)
            off += m.dwW[i]!.length * 4
          }
          for (let i = 0; i < s.d; i++) {
            check(`dwB${i}`, off, m.dwB[i]!.length)
            f32At(off).set(m.dwB[i]!)
            off += m.dwB[i]!.length * 4
          }
          for (let i = 0; i < s.d; i++) {
            check(`pwW${i}`, off, m.pwW[i]!.length)
            f32At(off).set(m.pwW[i]!)
            off += m.pwW[i]!.length * 4
          }
          for (let i = 0; i < s.d; i++) {
            check(`pwB${i}`, off, m.pwB[i]!.length)
            f32At(off).set(m.pwB[i]!)
            off += m.pwB[i]!.length * 4
          }
          uploaded = m.stemW
          uploadedKey = L.key
        }
        check('in16', L.offIn, m.in16.length)
        f32At(L.offIn).set(m.in16)
        // cfg 每次写一遍（16B；内存 grow 会让旧视图失效，别缓存 Int32Array 视图）
        new Int32Array(mem.buffer, L.offCfg, 4).set(shapeCfg(s))
        check('pooled', L.offPooled, m.pooled.length)
        check('bufA', L.offBufA, m.bufA.length)
        const rc = feats(L.offCfg, L.offBlob, L.offIn, L.offPooled, L.offBufA, L.offWs)
        if (rc !== 0) throw new Error(`[conv-wasm] kernel rc=${rc}`)
        // 目标 pooled(h) / bufA(h*SP) 都限长，避免 set 抛 Range
        m.pooled.set(f32At(L.offPooled).subarray(0, m.pooled.length))
        // 缺这一行 ⇒ 目标热图在生产档退化为常量（历史事故：只回拷 pooled）。
        m.bufA.set(f32At(L.offBufA).subarray(0, m.bufA.length))
        return true
      },
    }
    return runner
  } catch (e) {
    console.error(
      `[conv-wasm] 加载失败，回退 TS 特征路径: ${e instanceof Error ? e.message : String(e)}`,
    )
    return null
  }
}

/** 返回单例 runner（形状在每次 run 时反推/校验）。 */
export function studentConvWasm(): WasmRunner | null {
  // 测试/基准开关：强制 TS 臂（子进程里也能用，见 tests/native-parity 的 feat='ts' 用例）。
  if (process.env.NN_WASM === '0') return null
  if (_runner === undefined) _runner = loadRunner()
  return _runner
}

/** bench/测试：强制关 wasm（null=已探测且禁用）或重置探测。生产路径不调用。 */
export function setStudentConvWasmEnabled(enabled: boolean): void {
  _runner = enabled ? undefined : null
}

/**
 * wasm 后端（**强制**走 wasm，不走 native）：对拍/基准的参考实现，也是 native 的
 * attestation 参照。生产路径请用 ./conv.ts 的 `runStudentFeatures`。
 * 返回 true = pooled+bufA 已填。
 */
export function runStudentConvWasm(model: unknown): boolean {
  const m = model as ConvModelView
  const s = deriveConvShape(m)
  if (!s) return false
  const r = studentConvWasm()
  if (!r) return false
  try {
    return r.run(m, s)
  } catch (e) {
    console.error(
      `[conv-wasm] run 异常: ${e instanceof Error ? e.message : String(e)}\n${e instanceof Error ? e.stack : ''}`,
    )
    return false // 运行时异常 → TS 原路径兜底
  }
}

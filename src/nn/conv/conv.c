/* conv.c —— 卷积内核的**唯一源码**，native 与 wasm32 两个目标共用（2026-09-22 单源化）。
 *
 * 单源的前提与代价（决策见 DECISIONS.md「conv 单源 + CF_PW_PX」条）：
 *   · 这里只有**纯 C**，没有 intrinsics：native（conv_native.h）与 wasm（conv_wasm.h）
 *     只是同一份算术的两个代码生成目标；唯一的差异量是目标条件常量 `CF_PW_PX`
 *     （wasm 8 / 其余 16，理由见 conv_native.h），它只决定「哪些像素进同一条向量寄存器」，
 *     **不改变任何元素的累加次序** ⇒ 两目标输出逐位相同（tests/native-parity.test.ts）。
 *   · 2026-09-08 起 wasm 侧曾手写 wasm_simd128 intrinsics（4oc×4px，DECISIONS §311）：
 *     当时纯 C 的 4px 形态在 wasm 后端会被 SROA 成标量（实测 0 条向量指令）。纯 C 加宽到
 *     8px 后 wasm32 出 56 条向量 FP（16px 会溢写），所以才不必再维护第二份实现。
 *
 * ## 形状（2026-12-06）
 *
 * `CF_BOARD`/`SP` 仍是编译期常量；`in_ch`/`h`/`d` 改成运行期参数（`cf_shape`）。
 * 于是换网络宽度/深度/输入通道只要换权重，不需要改本文件、bump ABI 或重出 prebuilt。
 * 为什么 board 不一起运行期化（实测 wasm 2.5×，根因是 pw 的常数 trip count）→
 * `docs/nn/conv-shape-runtime.md` 与 conv_native.h 头注。
 *
 * 静态 scratch 已移除：工作区由调用方传入（`ws`），一个进程可以安全地持有多个模型/形状。
 * 字节布局与总长度见 conv_native.h；调用方（TS 侧）按 conv-shape.ts::workspaceFloats 分配。
 *
 * ## 历史：四项循环重排（conv-optimize.plan.md §2；全部**逐位不变** ⇒ 不是 new era）
 *
 *   ① pad5 只清边框（原实现先 cf_zero(整张 30×30) 再覆盖内部 26×26 ⇒ 每通道白写 1576 float）
 *   ② conv3 stem 4oc 分组 + 权标量预取（9 个输入值被 4 个 oc 共用 ⇒ 每组只载一次输入）
 *   ③ conv5dw 权预取 kw[25]（原实现每像素从 wrow 重载 25 个权标量）
 *   ④ conv1x1_res 像素块 4 → CF_PW_PX（1×1 无 tap ⇒ 一个权广播可喂整个像素块）
 *
 * ## 2026-12-06 的第二轮（同样是逐位不变）
 *
 *   ⑤ conv3 的 oc 分组宽度改为 CF_CONV3_OC（wasm 8 / native 4，见 conv_native.h）：
 *     只有 wasm 有收益（conv3 单层 1.23–1.34×，整网 +~2%）；native 8 组在寄存器压力下无稳定收益。
 *   ⑥ pad5 不再整张铺 h 个通道（h=64 时 230 KB 写 + 回读），改为在 conv5dw 的通道循环里
 *     每通道铺一张 3.6 KB 单通道小图（工作区，不是栈：3.6 KB 栈帧会引入 `__chkstk`）；
 *     整网（单库单进程逐次取最小值的保守口径）native ≈+1% / wasm +2–6%。
 *
 * 同期**实测否决**（不要再试，每个都做过隔离基准）：把 bias 初写 / relu 尾扫融进 conv3 的
 * 像素循环（wasm −9.5%，分支破坏像素向量化，而两趟扫本来就只值 ~1%）；dw+pw 行融合
 * （去掉 bufB 往返，native 0.90× / wasm 0.59×：pw 本来就在 FMA 峰值，按 26 像素行切块
 * 只能出 16+8+2 的碎 tile）。
 *
 * 免 libc（freestanding）：本内核零外部符号（`-nostdlib` 的硬要求）。
 * padding 的零填与整行拷贝是内核唯一的两个 libc 用途，本地实现掉即可换来「零未定义符号」的产物。
 * 语义与 memset/memcpy 逐字节等价（float 按值赋值，无类型双关）。
 *
 * 构建：bun tools/agent/native-build.ts（本机库 + CLI）· --cross（9 目标 prebuilt）
 *       · --wasm（prebuilt/wasm/conv.wasm）。flags 钉死在 native-prebuilt.ts。
 */
#if defined(__wasm__) || defined(__wasm32__)
#include "conv_wasm.h"
#define CF_ENTRY_EXPORT CF_KERNEL_EXPORT
#define CF_ABI_ENTRY_EXPORT CF_ABI_EXPORT
#else
#include "conv_native.h"
#define CF_ENTRY_EXPORT CF_EXPORT
#define CF_ABI_ENTRY_EXPORT CF_EXPORT
#endif

typedef float f32;

/* 平铺形状的前提：board 是编译期常量（W3/W5/SP 都由此而来）；h 不再要求 4 的倍数
 * （conv3 / conv1x1_res 都有 oc 尾路径）。 */
#define W3 (CF_BOARD + 2) /* 28 */
#define W5 (CF_BOARD + 4) /* 30 */
_Static_assert(CF_PW_PX == 8 || CF_PW_PX == 16, "CF_PW_PX 只允许 8 / 16（见 conv_native.h）");

#if defined(_WIN32) && defined(CF_FREESTANDING)
/* clang-cl/MSVC x64：**任何**浮点使用都会让编译器引用 `_fltused`（CRT 靠它决定是否
 * 加载浮点支持）。免 CRT 的 DLL 必须自带这个符号，否则 lld-link 报
 * `undefined symbol: _fltused`（arm64 不需要——该引用是 x64 代码生成的产物）。 */
int _fltused = 0x9875;
#endif

static void cf_zero(f32* p, int n) {
  for (int i = 0; i < n; i++) p[i] = 0.f;
}

static void cf_copy(f32* __restrict dst, const f32* __restrict src, int n) {
  for (int i = 0; i < n; i++) dst[i] = src[i];
}

static void relu(f32* __restrict a, int n) {
  for (int i = 0; i < n; i++) a[i] = a[i] < 0 ? 0 : a[i];
}

static void pad3(const f32* __restrict in, int inCh, f32* __restrict p) {
  const int w = W3;
  for (int c = 0; c < inCh; c++) {
    const f32* src = in + c * CF_SP;
    f32* dst = p + c * w * w;
    cf_zero(dst, w * w);
    for (int r = 0; r < CF_BOARD; r++) cf_copy(dst + (r + 1) * w + 1, src + r * CF_BOARD, CF_BOARD);
  }
}

/* ① 只清边框：原实现先 cf_zero(整张 30×30) 再 cf_copy(内部 26×26) ⇒ 先把内部写一遍零、
 * 再立刻覆盖。每通道写 1576 float 而最小只需 900（8 个块合计 3.2 MB/forward）。
 * 只动「写哪些字节」，最终内容逐位相同（内部整行原样拷贝）。 */
/* pad5 **单通道**（2026-12-06）：原先一次性给 h 个通道铺 30×30（h=64 时 230 KB），
 * conv5dw 再从那张大图按通道读。改成在 dw 的通道循环里铺一张 3.6 KB 的小图（留在 L1）——
 * 写入的数据量与拷贝内容完全不变（同一套 cf_zero/cf_copy 调用），只是不再经过 L2 往返。 */
static void pad5_chan(const f32* __restrict src, f32* __restrict p) {
  const int w = W5;
  cf_zero(p, 2 * w);                      /* 上 2 行 */
  cf_zero(p + (2 + CF_BOARD) * w, 2 * w); /* 下 2 行 */
  for (int r = 0; r < CF_BOARD; r++) {
    f32* d = p + (r + 2) * w;
    d[0] = 0.f; /* 左右各 2 列 */
    d[1] = 0.f;
    d[w - 2] = 0.f;
    d[w - 1] = 0.f;
    cf_copy(d + 2, src + r * CF_BOARD, CF_BOARD);
  }
}

/* ② oc 分组 + 权标量预取（组宽 = CF_CONV3_OC，wasm 8 / native 4）：9 个输入值被一组 oc 共用 ⇒ 每组只载一次输入、
 * CF_CONV3_OC×9 个权标量进局部数组（wr）。收益小（−2.7~−4.4%）但代价是 arm64 上栈引用增多
 * （普查 18→102）⇒ 若 arm64 实机显示变慢，**只回退这一项**，其余三项保留。
 * 累加序不变：每个输出元素仍是 bias → ic 升序，9 个乘积的联结次序逐字保持。
 * 2026-12-06：outCh 运行期 ⇒ 补 h%4 != 0 的单 oc 尾路径（累加序相同）。 */
static void conv3(const f32* __restrict pad, const f32* __restrict w, const f32* __restrict b,
                  f32* __restrict out, int inCh, int outCh) {
  const int w3 = W3;
  for (int oc = 0; oc < outCh; oc++) {
    f32* o = out + oc * CF_SP;
    const f32 bias = b[oc];
    for (int p = 0; p < CF_SP; p++) o[p] = bias;
  }
  for (int ic = 0; ic < inCh; ic++) {
    const f32* src = pad + ic * w3 * w3;
    int oc0 = 0;
    for (; oc0 + CF_CONV3_OC <= outCh; oc0 += CF_CONV3_OC) {
      f32 wr[CF_CONV3_OC][9];
      for (int o = 0; o < CF_CONV3_OC; o++)
        for (int k = 0; k < 9; k++) wr[o][k] = w[((oc0 + o) * inCh + ic) * 9 + k];
      for (int oh = 0; oh < CF_BOARD; oh++) {
        const f32 *r0 = src + oh * w3, *r1 = r0 + w3, *r2 = r1 + w3;
        for (int ow = 0; ow < CF_BOARD; ow++) {
          const f32 x00 = r0[ow], x01 = r0[ow + 1], x02 = r0[ow + 2];
          const f32 x10 = r1[ow], x11 = r1[ow + 1], x12 = r1[ow + 2];
          const f32 x20 = r2[ow], x21 = r2[ow + 1], x22 = r2[ow + 2];
          for (int o = 0; o < CF_CONV3_OC; o++) {
            const f32* wrr = wr[o];
            f32 acc = 0.f;
            acc += wrr[0] * x00 + wrr[1] * x01 + wrr[2] * x02;
            acc += wrr[3] * x10 + wrr[4] * x11 + wrr[5] * x12;
            acc += wrr[6] * x20 + wrr[7] * x21 + wrr[8] * x22;
            out[(oc0 + o) * CF_SP + oh * CF_BOARD + ow] += acc; /* 累加序不变 */
          }
        }
      }
    }
    for (; oc0 < outCh; oc0++) { /* h%4 != 0 的余数：同累加序 */
      f32 wr[9];
      for (int k = 0; k < 9; k++) wr[k] = w[(oc0 * inCh + ic) * 9 + k];
      for (int oh = 0; oh < CF_BOARD; oh++) {
        const f32 *r0 = src + oh * w3, *r1 = r0 + w3, *r2 = r1 + w3;
        for (int ow = 0; ow < CF_BOARD; ow++) {
          f32 acc = 0.f;
          acc += wr[0] * r0[ow] + wr[1] * r0[ow + 1] + wr[2] * r0[ow + 2];
          acc += wr[3] * r1[ow] + wr[4] * r1[ow + 1] + wr[5] * r1[ow + 2];
          acc += wr[6] * r2[ow] + wr[7] * r2[ow + 1] + wr[8] * r2[ow + 2];
          out[oc0 * CF_SP + oh * CF_BOARD + ow] += acc;
        }
      }
    }
  }
  relu(out, outCh * CF_SP);
}

/* ③ 权预取 kw[25]：原实现每个像素都从 wrow 重载 25 个权标量；预取后载入次数下降，
 * 且各 ISA 方向一致（arm64 普查 mem 77→63、stack 21→8）。纯搬运，结果逐位不变。
 * 注："按输入行分块"（dw_rows2/rows4）与 kh 外提都是**实测负结果**，不要再试
 * （conv-optimize.plan.md §3.1：省的载入会被溢写/串行链吃回去）。
 *
 * 2026-12-06：入参从「已经铺好的 h 通道 pad5 大图」改成 26×26 的 bufA + 一块 `pad` 工作区，
 * 每通道现铺 30×30 再消费（见 ⑤⑥的说明）；像素内累加与权预取一字未动 ⇒ 逐位不变。 */
static void conv5dw(const f32* __restrict in, const f32* __restrict w, const f32* __restrict b,
                    f32* __restrict out, int h, f32* __restrict pad) {
  const int w5 = W5;
  for (int oc = 0; oc < h; oc++) {
    f32* o = out + oc * CF_SP;
    const f32 bias = b[oc];
    for (int p = 0; p < CF_SP; p++) o[p] = bias;
    /* 单通道 30×30 小图（3.6 KB）：放工作区而**不是栈** —— 栈上 3.6 KB 会触发
     * Windows x64 的 `__chkstk` 引用，破坏 freestanding 的零符号契约。 */
    pad5_chan(in + oc * CF_SP, pad);
    const f32* src = pad;
    const f32* wrow = w + oc * 25;
    f32 kw[25];
    for (int k = 0; k < 25; k++) kw[k] = wrow[k];
    for (int oh = 0; oh < CF_BOARD; oh++) {
      for (int ow = 0; ow < CF_BOARD; ow++) {
        f32 acc = 0.f;
        for (int kh = 0; kh < 5; kh++) {
          const f32* r = src + (oh + kh) * w5;
          const f32* kk = kw + kh * 5;
          acc += kk[0] * r[ow + 0] + kk[1] * r[ow + 1] + kk[2] * r[ow + 2] + kk[3] * r[ow + 3] +
                 kk[4] * r[ow + 4];
        }
        o[oh * CF_BOARD + ow] += acc;
      }
    }
  }
  relu(out, h * CF_SP);
}

/* ④ pointwise 1×1 + relu + residual，4oc × CF_PW_PX 寄存器分块。
 * 1×1 没有 tap ⇒ 一个权广播可喂整个像素块：块越宽，「权广播摊销到像素」的比例越高，
 * 从 load-port 受限推向 FP 受限（实测 4px→8px：+75% GMAC/s；8px→16px：再 +10~14%）。
 * 累加序与逐元素语义完全不变：bias 起、ic 升序、relu 后 + residual。
 * 余数：CF_SP=676 = 42×16+4 = 84×8+4 ⇒ 两档都有 4 像素尾巴，标量循环兜底。
 * 2026-12-06：h 运行期 ⇒ 补 h%4 != 0 的单 oc 尾路径（同累加序）。
 *
 * ⚠ 不要为了「board 运行期」把这里换成显式 vector_size tile：那会让 wasm 恢复 SIMD，
 * 但 native 退化 20%+（实测）。board 保持编译期时本实现已在两后端满速。 */
static void conv1x1_res(const f32* __restrict in, const f32* __restrict w, const f32* __restrict b,
                        f32* __restrict resid, int h) {
  int oc0 = 0;
  for (; oc0 + 4 <= h; oc0 += 4) {
    const f32 *w0 = w + (oc0 + 0) * h, *w1 = w + (oc0 + 1) * h;
    const f32 *w2 = w + (oc0 + 2) * h, *w3 = w + (oc0 + 3) * h;
    int p0 = 0;
    for (; p0 + CF_PW_PX <= CF_SP; p0 += CF_PW_PX) {
      f32 a0[CF_PW_PX], a1[CF_PW_PX], a2[CF_PW_PX], a3[CF_PW_PX];
      for (int k = 0; k < CF_PW_PX; k++) {
        a0[k] = b[oc0 + 0];
        a1[k] = b[oc0 + 1];
        a2[k] = b[oc0 + 2];
        a3[k] = b[oc0 + 3];
      }
      for (int ic = 0; ic < h; ic++) {
        const f32* v = in + ic * CF_SP + p0;
        const f32 s0 = w0[ic], s1 = w1[ic], s2 = w2[ic], s3 = w3[ic];
        for (int k = 0; k < CF_PW_PX; k++) {
          a0[k] += s0 * v[k];
          a1[k] += s1 * v[k];
          a2[k] += s2 * v[k];
          a3[k] += s3 * v[k];
        }
      }
      f32 *o0 = resid + (oc0 + 0) * CF_SP + p0, *o1 = resid + (oc0 + 1) * CF_SP + p0;
      f32 *o2 = resid + (oc0 + 2) * CF_SP + p0, *o3 = resid + (oc0 + 3) * CF_SP + p0;
      for (int k = 0; k < CF_PW_PX; k++) {
        const f32 x0 = a0[k], x1 = a1[k], x2 = a2[k], x3 = a3[k];
        o0[k] += x0 > 0 ? x0 : 0;
        o1[k] += x1 > 0 ? x1 : 0;
        o2[k] += x2 > 0 ? x2 : 0;
        o3[k] += x3 > 0 ? x3 : 0;
      }
    }
    for (; p0 < CF_SP; p0++) { /* 余数 4 像素（CF_SP 不是 CF_PW_PX 的倍数） */
      f32 a[4] = {b[oc0 + 0], b[oc0 + 1], b[oc0 + 2], b[oc0 + 3]};
      for (int ic = 0; ic < h; ic++) {
        const f32 v = in[ic * CF_SP + p0];
        a[0] += w0[ic] * v;
        a[1] += w1[ic] * v;
        a[2] += w2[ic] * v;
        a[3] += w3[ic] * v;
      }
      for (int o = 0; o < 4; o++) {
        f32* op = resid + (oc0 + o) * CF_SP + p0;
        *op += a[o] > 0 ? a[o] : 0;
      }
    }
  }
  for (; oc0 < h; oc0++) { /* h%4 != 0：逐通道，同累加序 */
    const f32* wr = w + oc0 * h;
    for (int p0 = 0; p0 < CF_SP; p0++) {
      f32 acc = b[oc0];
      for (int ic = 0; ic < h; ic++) acc += wr[ic] * in[ic * CF_SP + p0];
      f32* op = resid + oc0 * CF_SP + p0;
      *op += acc > 0 ? acc : 0;
    }
  }
}

CF_ABI_ENTRY_EXPORT unsigned cf_abi(void) { return (unsigned)CF_ABI; }

CF_ENTRY_EXPORT int cf_student_features(const cf_shape* s, const float* wblob, const float* in16,
                                        float* pooled, float* bufA, float* ws) {
  if (!s || !wblob || !in16 || !pooled || !bufA || !ws) return 1;
  if (s->board != CF_BOARD || s->in_ch <= 0 || s->h <= 0 || s->d < 0) return 2;
  const int in_ch = s->in_ch, h = s->h, d = s->d;

  const f32* stemW = wblob;
  const f32* stemB = stemW + in_ch * h * 9;
  const f32* dwW = stemB + h;
  const f32* dwB = dwW + d * h * 25;
  const f32* pwW = dwB + d * h;
  const f32* pwB = pwW + d * h * h;

  /* 工作区布局不变（调用方仍按 workspaceFloats 分配同一个上界 ⇒ 不改 TS 契约、
   * 不 bump ABI）：pad3 | pad5_chan（只用前 900 float）| bufB。 */
  f32* pad3_ = ws;
  f32* pad5_ = pad3_ + W3 * W3 * in_ch;
  f32* bufB = pad5_ + W5 * W5 * h;

  pad3(in16, in_ch, pad3_);
  conv3(pad3_, stemW, stemB, bufA, in_ch, h);
  for (int i = 0; i < d; i++) {
    conv5dw(bufA, dwW + i * h * 25, dwB + i * h, bufB, h, pad5_);
    conv1x1_res(bufB, pwW + i * h * h, pwB + i * h, bufA, h);
  }
  for (int c = 0; c < h; c++) {
    const f32* a = bufA + c * CF_SP;
    f32 sum = 0.f;
    for (int i = 0; i < CF_SP; i++) sum += a[i];
    pooled[c] = sum / (f32)CF_SP;
  }
  return 0;
}

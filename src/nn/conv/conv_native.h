/* conv_native.h —— 卷积内核的**共享契约**：CF_BOARD / CF_ABI / 形状结构 + 权重 blob 顺序。
 *
 * 本头是常量与 blob 布局的**唯一事实来源**，native 与 wasm 两个目标共用：
 *   · native：conv.c 的 native 分支 + 对拍 CLI（conv_cli.c）+ 生产共享库；
 *   · wasm32 ：conv_wasm.h（`#include` 本头后只补 wasm 的导出属性）。
 * 两侧的 blob 顺序与 JS 侧（conv_native_adapter.ts::ensureBlob）逐字段一致。
 *
 * ## 形状（2026-12-06 起）
 *
 * **board 是编译期常量，其余全部运行期参数**。理由与实测：
 *   · board = 观测网格（26×26），不是网络超参；换它要改 encoder，本来就不是“改网络”。
 *   · wasm 的 pw 内核依赖 SP = board² 的常数 trip count 才能把 4oc×8px tile 留在 v128
 *     寄存器里。board 运行期化 ⇒ pw 完全标量化 ⇒ wasm 2.5×（native 只 6–11%）。
 *   · in_ch/h/d 运行期实测 native 0.91–0.98×、wasm 1.01–1.03×（配对 A/B），即免费。
 * 详见 docs/nn/conv-shape-runtime.md。
 *
 * ## 累加顺序契约（native ↔ wasm 容差；tests/native-parity.test.ts）
 *
 *   pad3 → conv3(stem, 逐 ic 累加) → pad5 → D×(conv5dw → conv1x1_res 4oc×CF_PW_PX,
 *   bias 起按 ic 累加，relu 后加 residual) → GAP（每通道先求和再除 SP）。
 *
 * ## 工作区（2026-12-06 起由调用方传入）
 *
 * 内核不再有 static scratch。`ws` 必须至少 `pad3 + pad5 + bufB` 个 float：
 *   pad3 = (CF_BOARD+2)² × in_ch
 *   pad5 = (CF_BOARD+4)² × h
 *   bufB = h × CF_SP
 * 调用方（native adapter / wasm adapter / CLI）按 `conv-shape.ts` 的 workspaceFloats 分配一次，
 * 之后每次 forward 复用 ⇒ 零分配，且同一进程可以安全地持有多个模型/形状。
 */
#ifndef CONV_NATIVE_H
#define CONV_NATIVE_H

/** 棋盘边长（观测网格）。**编译期常量**：不是网络超参，见文件头。 */
#define CF_BOARD 26
#define CF_SP (CF_BOARD * CF_BOARD)

/**
 * 内核形状。`board` 必须 == CF_BOARD（不符返回 2，不静默算错）；
 * `in_ch` = 总输入通道（obs + 2 coord），`h` = 隐藏宽度，`d` = ConvMixer 块数。
 */
typedef struct {
  int board;
  int in_ch;
  int h;
  int d;
} cf_shape;

/** ABI 版本：内核签名/布局变更时必须 +1（JS 侧不符即拒用 native，回落 wasm）。
 *  v3（2026-12-06）：入口从 4 参变成 shape + 6 参，且工作区由调用方传入；
 *  in_ch/h/d 从编译期常量改为运行期 ⇒ 以后换网络宽度/深度/通道不再 bump ABI。 */
#define CF_ABI 3

/* pointwise 1×1 的像素平铺宽度（CF_PW_PX；2026-09-22 拍板，见 conv-optimize.plan.md §4.2）。
 *
 * **不要"简化"成单一常量**：
 *   · wasm 只有 16×v128 = 64 个 float 的寄存器容量 ⇒ 16px 需 20 个 v128
 *     ⇒ **溢写**（实测 locals 373→455）；
 *   · x64 AVX1（16 ymm / 128 float）与 arm64 NEON（32 q / 128 float）都装得下 16px。
 * 实测（单层 iso，AVX1）：4px = 17.5–19.2 GMAC/s · 8px = 31.8–33.0 · 16px = 35.1–37.4；
 * 纯 C 在 wasm32 上 8px 出 56 条向量 FP、16px 出 88 条，但 16px 在 wasm 上溢写。
 *
 * 为什么不破坏"单源"的实质：CF_PW_PX 只决定「哪些像素被放进同一条向量寄存器」，
 * **不改变任何元素的累加次序**（每元素仍是 bias → ic 升序 → relu → +residual）
 * ⇒ native(16px) 与 wasm(8px) 的输出逐位相同。
 *
 * 余数路径对两档都必须保留：CF_SP = 676，对 8 与 16 的余数**都是 4**。
 * 注：h 不需要是 4 的倍数 —— conv1x1_res 与 conv3 都有 oc 尾路径（2026-12-06）。 */
#if defined(__wasm__) || defined(__wasm32__)
#define CF_PW_PX 8
#else
#define CF_PW_PX 16
#endif

/* conv3 的 oc 分组宽度（2026-12-06）。
 *
 * 与 CF_PW_PX 同理：只决定「哪几个 oc 共用一次像素循环」，**不改变任何元素的累加次序**
 * （每个输出仍是 bias → ic 升序，9 个乘积的联结顺序逐字保持）。
 *   · wasm：8 组实测 1.23–1.34×（4 组时每个像素只有 4 条独立累加链，藏不住 FMA 延迟）；
 *   · native：8 组因寄存器压力只有 0.81–1.20×（噪声内）⇒ 保持 4。
 * ⇒ 两侧输出仍逐位相同（tests/native-parity 只关心容差，这里是更强的性质）。 */
#if defined(__wasm__) || defined(__wasm32__)
#define CF_CONV3_OC 8
#else
#define CF_CONV3_OC 4
#endif

/* 导出宏。wasm 目标不用 __declspec，导出名由 conv_wasm.h 指定。 */
#if defined(_WIN32)
#define CF_EXPORT __declspec(dllexport)
#else
#define CF_EXPORT __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

/** ABI 版本（JS 加载后先问一次）。 */
CF_EXPORT unsigned cf_abi(void);

/**
 * Student features 前向。形状来自 `s`（board 必须 == CF_BOARD）。
 *
 * wblob  权重，顺序（f32，连续；长度为运行期）：
 *        stemW[in_ch*h*9] stemB[h]
 *        dwW[d][h*25] dwB[d][h] pwW[d][h*h] pwB[d][h]
 * in16   输入 in_ch 通道（前 in_ch-2 = obs，后 2 = coords），长度 in_ch*CF_SP
 * pooled 输出 [h]
 * bufA   输出 [h*CF_SP]（GAP 前空间特征，目标热图头唯一消费）
 * ws     工作区（见文件头；长度 = pad3+pad5+bufB）
 * 返回 0 成功；1 参数为空；2 形状非法（board 不符 / 非正通道数）。
 */
CF_EXPORT int cf_student_features(const cf_shape* s, const float* wblob, const float* in16,
                                  float* pooled, float* bufA, float* ws);

#ifdef __cplusplus
}
#endif

#endif /* CONV_NATIVE_H */

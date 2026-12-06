/* conv_cli.c —— native features CLI（字节对拍 + 离线基准的参考可执行文件）。
 *
 * 算法**不在这里**：本文件只做 stdin/stdout 编解码，计算全部来自
 * `conv.c`（与生产共享库同源）。native 与 wasm 的**容差等价**（不是逐位 —— FMA 收缩让
 * 末位差 ~1 ulp）由 tests/native-parity.test.ts 用共享库断言；本 CLI 保留是因为它是最容易在任意
 * 机器上复现的独立参考（无需 JS/FFI）。
 *
 * 二进制协议（小端；2026-12-06 起带形状头）:
 *   magic  u32 = 0x434F4E56 ('CONV')
 *   shape  i32[4] = { board, in_ch, h, d }   // board 必须 == CF_BOARD
 *   in16   f32[in_ch*CF_SP]
 *   wblob  f32[in_ch*h*9 + h + d*h*25 + d*h + d*h*h + d*h]
 * 输出 stdout:
 *   pooled f32[h]
 *   bufA   f32[h*CF_SP]
 *
 * 构建: bun tools/agent/native-build.ts（钉死的 flags；禁 -march=native）
 */
#include <stdio.h>
#include <stdlib.h>

#include "conv_native.h"

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#define MAGIC 0x434F4E56u

static int read_all(void* p, size_t n) { return fread(p, 1, n, stdin) == n; }

int main(void) {
#ifdef _WIN32
  _setmode(_fileno(stdin), _O_BINARY);
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  unsigned magic = 0;
  if (!read_all(&magic, 4) || magic != MAGIC) {
    fprintf(stderr, "bad magic\n");
    return 2;
  }
  cf_shape s;
  if (!read_all(&s, sizeof s) || s.board != CF_BOARD || s.in_ch <= 0 || s.h <= 0 || s.d < 0) {
    fprintf(stderr, "bad shape\n");
    return 2;
  }
  const size_t n_in = (size_t)s.in_ch * CF_SP;
  const size_t n_blob = (size_t)s.in_ch * s.h * 9 + (size_t)s.h + (size_t)s.d * s.h * 25 +
                        (size_t)s.d * s.h + (size_t)s.d * s.h * s.h + (size_t)s.d * s.h;
  const size_t n_buf = (size_t)s.h * CF_SP;
  const size_t n_ws = (size_t)(CF_BOARD + 2) * (CF_BOARD + 2) * s.in_ch +
                      (size_t)(CF_BOARD + 4) * (CF_BOARD + 4) * s.h + n_buf;
  float* in16 = (float*)malloc(n_in * 4);
  float* wblob = (float*)malloc(n_blob * 4);
  float* pooled = (float*)malloc((size_t)s.h * 4);
  float* bufA = (float*)malloc(n_buf * 4);
  float* ws = (float*)malloc(n_ws * 4);
  if (!in16 || !wblob || !pooled || !bufA || !ws) {
    fprintf(stderr, "oom\n");
    return 4;
  }
  if (!read_all(in16, n_in * 4) || !read_all(wblob, n_blob * 4)) {
    fprintf(stderr, "short stdin\n");
    return 3;
  }
  if (cf_student_features(&s, wblob, in16, pooled, bufA, ws) != 0) {
    fprintf(stderr, "kernel failed\n");
    return 5;
  }
  fwrite(pooled, 4, (size_t)s.h, stdout);
  fwrite(bufA, 4, n_buf, stdout);
  fflush(stdout);
  return 0;
}

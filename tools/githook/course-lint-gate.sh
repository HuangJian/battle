#!/bin/sh
# course-lint-gate.sh — 课程配置配对门（P-A.3，2026-12-03）
#
# 为什么单独立家：规则（有 `eval_stages` 却没写 `eval_games_per_stage` ⇒ error）
# 只在**课程文件**上生效，而 nn-python-gate 的触发条件是 staged 的 `*.py` —— 只改
# 课程的提交会整跳 Python 门禁。本脚本把判据收在一处，两个调用方共用：
#   ① `tools/githook/pre-commit`：传 staged 清单 ⇒ 错误按文件归因（他人的课程
#      改动只告警不拦，与 ty/typecheck 块同一协作语义）；
#   ② `tools/githook/nn-python-gate.sh`：传 `-` ⇒ 全量模式，任一课程 error 即红。
#
# 用法：
#   sh tools/githook/course-lint-gate.sh <staged-list|-> [curricula-dir]
# 退出码：
#   0 = 通过（含「staged 无课程文件」）
#   1 = staged 课程有 error / 全量模式有 error
#   2 = 工具失败且无逐文件错误行（无法归因，保守拦截）
set -u
TOP=$(git rev-parse --show-toplevel) || exit 2
STAGED=${1:?usage: course-lint-gate.sh <staged-list|-> [curricula-dir]}
DIR=${2:-"$TOP/nn-training/curricula"}

if [ "$STAGED" = "-" ]; then
  CURRICULA_STAGED=""
else
  CURRICULA_STAGED=$(grep '^nn-training/curricula/.*\.jsonc$' "$STAGED" 2>/dev/null || true)
  if [ -z "$CURRICULA_STAGED" ]; then
    echo " ▸ course lint skipped（staged 无 nn-training/curricula/*.jsonc）"
    exit 0
  fi
  echo " ▸ course lint（staged 课程文件）"
fi

# nn-py-safe.sh 走 `exec python "$@"`（非 pytest 分支不做 Win32 路径转换）⇒ 参数
# 必须用**相对仓库根**的形态：Windows python 不认 `/d/...`，Linux/macOS 两者皆可。
cd "$TOP" || exit 2
case "$DIR" in
  "$TOP"/*) REL_DIR=${DIR#"$TOP"/} ;;
  *) REL_DIR=$DIR ;;
esac
if [ "$STAGED" = "-" ]; then
  echo " ▸ course lint（全量：$REL_DIR）"
fi

RC=0
OUT=$(bash tools/githook/nn-py-safe.sh nn-training/tools/course_lint.py --dir "$REL_DIR" 2>&1) || RC=$?
printf '%s\n' "$OUT" | grep -E '^(✗|──)' || true
if [ "$RC" -eq 0 ]; then
  exit 0
fi

BAD=$(printf '%s\n' "$OUT" | sed -n 's/^✗ \([^:]*\):.*/\1/p' | sort -u)
if [ -z "$BAD" ]; then
  echo "✗ course lint 失败且无逐文件错误行（无法归因，保守拦截）" >&2
  printf '%s\n' "$OUT" | tail -20 >&2
  exit 2
fi
if [ "$STAGED" = "-" ]; then
  echo "✗ course lint 红：$BAD" >&2
  exit 1
fi

HITS=""
for f in $BAD; do
  case "$CURRICULA_STAGED" in
    *"/$f"*) HITS="$HITS $f" ;;
  esac
done
if [ -n "$HITS" ]; then
  echo "✗ 课程配置错误落在 staged 文件（提交被拦）:$HITS" >&2
  exit 1
fi
echo "⚠ 课程错误全部落在未暂存课程文件（他人改动，本次不拦；请汇报对方）:$BAD"
exit 0

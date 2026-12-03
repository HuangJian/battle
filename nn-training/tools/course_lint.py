"""course_lint —— 课程文件的**模式能力体检**（plan/course-config-unification Phase 3）。

体检三件事，都只依赖 `biz/course_modes` 的账本（**与运行时同源**：`CourseConfig` 的加载期
校验用的是同一张 `MODE_FORBIDDEN`）：

1. **未知键** —— 不在 `COURSE_KEYS` 里的键（拼错、旧名字、写进别的 schema 的键）；
2. **该 mode 不读的键**（error） —— 写了也不会生效的那类静默陷阱；`ModeProfile.enabled`
   为 False 的 mode（goal）在这里也报 error（入口已冻结，开不了课）；
3. **死键**（warning） —— 无读者但保留字段的键（`workers` / `ent_coef` …），只点名不拦。

另报一条 info：`version < 6` 的存量扁平格式。**存量 v5 永远不拦** —— 课程文件字节 =
`course_fp`（语料血缘 / D14 去重键），批量重写会抖掉全部历史血缘。

退出码：有 error ⇒ 1，只有 warning/info ⇒ 0（与 `common.cli.run_main` 的约定一致）。

用法（仓库根或 nn-training 下都行 —— 入口自己把 nn-training 放回 sys.path）：

    cd nn-training && bash ../tools/githook/nn-py-safe.sh tools/course_lint.py --dir curricula
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

# 入口脚本自举（脚本模式下 sys.path[0] 是脚本目录，仓内模块要放回 nn-training 根）。
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from biz.course_modes import (
    COURSE_KEYS,
    DEAD_KEY_MESSAGES,
    MODE_PROFILES,
    MODES,
    capability_errors,
)
from common.cli import house_parser, run_main

#: 课程文件的当前规范版本（v5 = 扁平格式，v6 尚未落地；这里只用来出 info 行）。
CURRENT_VERSION = 6

#: BC 课程是**另一份 schema**（`worker/bc_config.BcCourseConfig`），不在本次体检范围。
BC_SUFFIX = ".bc.jsonc"


def lint_course(raw: dict) -> tuple[list[str], list[str]]:
    """一份课程 dict → `(errors, warnings)`（不含文件名前缀；调用方拼）。"""
    errors: list[str] = []
    warnings: list[str] = []
    mode = str(raw.get("mode") or "per-tick")
    if mode not in MODES:
        errors.extend(capability_errors(mode, ()))
        return errors, warnings
    if not MODE_PROFILES[mode].enabled:
        errors.append(
            f"mode={mode} 入口已冻结（无远端 PPO 实现，run_rl 启动即拒）"
            f"—— {MODE_PROFILES[mode].note}"
        )
    unknown = sorted(set(raw) - set(COURSE_KEYS))
    if unknown:
        errors.append(f"未知键 {unknown}（不在 biz/course_modes.COURSE_KEYS 账本里）")
    errors.extend(capability_errors(mode, raw, name=str(raw.get("name") or "<unnamed>")))
    # 有 eval_stages 却不写 eval_games_per_stage（P-A.3，2026-12-03）：`CourseConfig` 缺省 0
    # ⇒ 云机 A 层静默 disabled（2026-12-01 事故丢 4 个评估点；本机合名后 350→70）。
    # 显式写 0 是合法的「关闭」，不算漏；364/369 门课已显式写 ⇒ 惯例明确。
    if str(raw.get("eval_stages") or "") and "eval_games_per_stage" not in raw:
        errors.append(
            "有 eval_stages 但没写 eval_games_per_stage（缺省 0 ⇒ 云机 A 层静默关闭；"
            "要关闭请显式写 0）"
        )
    for key in sorted(set(raw) & set(DEAD_KEY_MESSAGES)):
        warnings.append(DEAD_KEY_MESSAGES[key])
    return errors, warnings


def main() -> int:
    ap = house_parser("课程文件的模式能力体检（未知键 / mode 不读的键 / 死键）")
    ap.add_argument("--dir", default="curricula", help="课程目录（缺省 curricula）")
    ap.add_argument("--json", action="store_true", help="输出 JSON（给控制台/脚本吃）")
    args = ap.parse_args()

    root = Path(args.dir)
    if not root.is_dir():
        print(f"✗ 目录不存在：{root}", file=sys.stderr)
        return 2
    files = sorted(p for p in root.glob("*.jsonc") if not p.name.endswith(BC_SUFFIX))

    from common.jsonc import load as load_jsonc

    n_err = n_warn = n_v5 = 0
    rows: list[dict] = []
    for p in files:
        raw = load_jsonc(str(p))
        errs, warns = lint_course(raw)
        version = int(raw.get("version") or 0)
        infos = [] if version >= CURRENT_VERSION else [f"v{version} 扁平格式（存量可接受）"]
        n_err += len(errs)
        n_warn += len(warns)
        n_v5 += 1 if infos else 0
        rows.append(
            {
                "file": p.name,
                "mode": raw.get("mode"),
                "errors": errs,
                "warnings": warns,
                "info": infos,
            }
        )
        if args.json:  # JSON 模式只吐一份结构化结果（给控制台/脚本吃），不混人读行
            continue
        for e in errs:
            print(f"✗ {p.name}: {e}")
        for w in warns:
            print(f"! {p.name}: {w}")

    if args.json:
        print(json.dumps({"rows": rows, "errors": n_err, "warnings": n_warn}, ensure_ascii=False))
    else:
        print(f"── {len(files)} 门课：{n_err} error / {n_warn} warning / {n_v5} 门存量 v5")
    return 1 if n_err else 0


if __name__ == "__main__":
    run_main(main)

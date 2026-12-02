"""biz/config_file —— **rl-config.json 的文件面**（S5 第十刀，2026-09-27）。

从 `biz/config.py` 整块搬出（**逐字节不动**）。这里是「本机那份永不入库的启动配置」
在代码里的唯一形状：

* `RL_CONFIG_ENV` —— 重定向环境变量名（`BCITY_RL_CONFIG`，源头 `common.distribution.RL_CONFIG_ENV`）；
* `rl_config_path()` —— 路径的**唯一**来源（env > `nn-training/rl-config.json`），实现委托
  `common.distribution.rl_config_path()`（一处实现、三处读取点共用）；
* `read_rl_config_file()` —— 读取 + 形状兜底（读不到 / 非 dict ⇒ 空 dict，等价「没配旋钮」）。

**为什么单独成家**：文件面（这份配置**在哪、怎么读**）与「课程解析面」（`curricula/*.jsonc`
查找与加载）、「类面」（课程模型的形状）互不引用——要改读取位置或兜底语义，只看这一个文件；
控制台/工具的读取点依旧走 `biz.config` 门面，名字不动。

依赖面 = stdlib（`json` / `pathlib` / `typing`）+ `common.distribution`。**不** import `rl.*` 其它模块。
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import common.distribution

#: 机器本地启动配置（**永不入库**：`nn-training/.gitignore` 里 ignore 了 `rl-config.json`，
#: 它承载机器侧事实——hub 端口/token/节点表/槽位/`courses.<课>` 旋钮，控制台会直接改写它）。
RL_CONFIG_ENV = common.distribution.RL_CONFIG_ENV


def rl_config_path() -> Path:
    """rl-config.json 的**唯一**路径来源（env `BCITY_RL_CONFIG` > `nn-training/rl-config.json`）。

    实现委托给 `common.distribution.rl_config_path()`（那里是路径常量的家：dist 层的 eval 脚本也用同一份
    路径）——**一处实现、三处读取点共用**。缘由（2026-09-22，用户指令「测试应该使用自己的
    fixtures」）：路径原本硬编码在多处，于是**任何读它的用例都隐式依赖本机那份未入库的配置**
    ——本机 `rl.stream=1` 就让「`course_args` ≡ `trainer/run_rl.py`」的解析对拍变红
    （`tests/trainer/test_serve_wiring.py` 实测）：绿不绿取决于**别人机器上文件的内容**。有缝之后
    用例自带 tmp 夹具，两侧读取点都走同一个 env，对拍才是真对拍。
    """
    return Path(common.distribution.rl_config_path())


#: 控制台「采样格式」全局开关的合法值（rl-config 的 `rl.corpus_fmt_mode`）。
#: 与 python `corpus_fmt` 同字面量域（`full` / `replay`），多一档 `auto` = 听课程自己声明。
CORPUS_FMT_MODES = ("auto", "full", "replay")

#: 控制台「epoch 倍数」全局开关的合法值（rl-config 的 `rl.epoch_mult_mode`）。
#: 与 TS `EPOCH_MULT_CHOICES`（`dashboard/src/core/types.ts`）逐字同源：加档必须同时改两处。
EPOCH_MULT_CHOICES: tuple[float, ...] = (
    0.5,
    0.8,
    1.0,
    1.5,
    2.0,
    2.5,
    3.0,
    4.0,
    5.0,
    6.0,
    7.0,
    8.0,
    9.0,
    10.0,
)


def epoch_mult_from_rl(rl: object) -> float | None:
    """`rl.epoch_mult_mode` → 全局倍数；`None` = auto（听 notebook / 本机 CFG）。

    收 rl 块而不是读文件：文件面归 `global_epoch_mult()`，判据本身可纯单测。
    白名单外的值（手改的 1.7 / 字符串脏值）⇒ `None`：这个键只由控制台的 select 写，
    猜一个不在挡位上的值会让人对着面板找不出「为什么没生效」。
    """
    raw = rl.get("epoch_mult_mode") if isinstance(rl, dict) else None
    try:
        val = float(str(raw))
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val):
        return None
    for choice in EPOCH_MULT_CHOICES:
        if abs(val - choice) < 1e-9:
            return choice
    return None


def global_epoch_mult() -> float | None:
    """控制台的**全局 epoch 倍数**（`rl.epoch_mult_mode`）；`None` = auto。

    语义与 `global_corpus_fmt()` 同形：轮边界重读一次小文件 ⇒ 训练途中改档、下一轮生效，
    不用重启训练栈/notebook cell。`auto` = 照 notebook 自己的 `CFG.epoch_mult`；非 auto 时
    训练侧把它写进每轮 PPO job 的 manifest（`epoch_mult`），worker 用它**压过**起服务时
    的 `--epoch-mult`。
    """
    rl = read_rl_config_file().get("rl")
    return epoch_mult_from_rl(rl)


def global_corpus_fmt() -> str:
    """控制台的**全局采样格式**（`rl.corpus_fmt_mode`）：`auto` / `full` / `replay`。

    为什么读文件而不是解析期快照（2026-11-20 用户：控制台首页「采样格式」三档 toggle）：
    网络好坏是会变的 —— `full` 体积大但 PPO worker 不用重建语料，`replay` 体积小但要烧转换
    CPU。轮边界每个 tick 重读一次（小文件，一次几十微秒）⇒ **训练途中切换，下一轮生效**。

    读不到 / 脏值 ⇒ `auto`：语料形态不是可以猜的东西（`full` 与 `replay` 的包不通用，
    混了就是 `take()` 失配），所以只认白名单里的三个值。
    """
    rl = read_rl_config_file().get("rl")
    raw = rl.get("corpus_fmt_mode") if isinstance(rl, dict) else ""
    val = str(raw or "").strip().lower()
    return val if val in CORPUS_FMT_MODES else "auto"


def read_rl_config_file() -> dict:
    """读 rl-config.json（读不到 / 不是 dict → 空 dict）。

    形状校验不是防御性装饰：读者按 `cfg.get("courses")` 取块，而一份顶层是数组/字符串的
    JSON（手改坏了）会让 `.get` 直接 AttributeError 落在**开课路径**上——一门课开不起来还
    看不出为什么。空 dict ⇒ 退化成「没配机器侧旋钮」，与文件不存在同一个结果。
    """
    try:
        data: Any = json.loads(rl_config_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}

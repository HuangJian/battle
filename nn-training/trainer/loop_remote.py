"""loop_remote —— **远端 PPO 腿的组合根**（2026-09-25 S4 第二十二刀收口）。

本文件在 2026-09-23 的 S4 第二步从 `trainer/loop_steps.py` 接走 13 个方法的远端 PPO 腿
（862 行连通分量）；第二十二刀再把这条**连通分量按判据同源切成四簇**，各自成模块：

| 簇 | 判据 | 模块 |
|---|---|---|
| `PushTransport`（协作对象） | 把一份 job 送到节点（提交 / 首发 / 取回） | `trainer/loop_remote_push.py` |
| `TrainingRemoteJob` | 一份远端 PPO job 的四步 + 组合入口 | `trainer/loop_remote_job.py` |
| `TrainingRemoteDrive` | 谁驱动这条腿（轮内 / 整轮） | `trainer/loop_remote_drive.py` |

真混入依赖是一条链（**调用者依赖被调用者**）：`Job ← Drive`。直推传输与失败策略自
P0-1 第八/七刀起分别改为 `PushTransport` / `RemoteFailPolicy` 协作对象，由 `TrainingLoop`
装配、Job / Drive 经组合根壳调用，不再进 MRO。本文件只剩组合根、**零方法**：
`class TrainingRemote(TrainingRemoteDrive)`。

`TrainingSteps` / `TrainingLoop` 的基类元组因此**一行不改**（`__mro__[1]` 仍是本模块的
`TrainingRemote`），两个「继承真混入」的测试宿主也不动——这正是把组合根留在
`trainer/loop_remote.py` 的理由：既有 `from trainer.loop_remote import TrainingRemote` 调用点零迁移。

⚠ DI seam 已随实现分散到四个新模块（每个模块的同名全局是**各自真实的注入点**）：
`trainer.loop_remote_push._push_submit` / `_push_wait_result` · `trainer.loop_remote_drive` 的
`common.distribution` / `_run_wait_sec` 等。patch 旧的 `trainer.loop_remote.*` 现在会变成**静默空操作**
——见 `tests/trainer/test_loop_remote_split.py`。
"""

from __future__ import annotations

from trainer.loop_remote_drive import TrainingRemoteDrive


class TrainingRemote(TrainingRemoteDrive):
    """远端 PPO 腿 mixin（组合根）：job 四步 ← 两个驱动入口；直推另经协作对象。

    被 `TrainingSteps` 继承（调用者依赖被调用者）；只有组合类 `TrainingLoop` 会被实例化。
    """

/** paths.ts — 路径常量（dashboard 全项目共享，路径事实唯一来源）。
 *
 *  本文件是 dashboard 内**唯一**允许用 `import.meta.dir` 上溯推导路径的地方；
 *  其余模块一律从这里 import 常量，绝不自算相对深度（目录搬迁时只有这里会错，
 *  且一错即 typecheck 之外的运行时路径立刻暴露）。
 */

import path from 'path'

/** dashboard/ 项目根（本文件位于 dashboard/src/core/，上溯两级）。 */
export const DASHBOARD_ROOT = path.resolve(import.meta.dir, '..', '..')
/** 仓库根（dashboard/ 的上一级）。 */
export const REPO_ROOT = path.resolve(DASHBOARD_ROOT, '..')
/** nn-training/（python 训练包根）。 */
export const NN_TRAINING = path.join(REPO_ROOT, 'nn-training')
/** rl-config.json（训练/节点单一配置事实来源）。 */
export const CONFIG_PATH = path.join(NN_TRAINING, 'rl-config.json')

/** rl-config 路径（单测以 BCITY_RL_CONFIG 重定向到临时文件——读线上配置做
 *  写回测试会污染工作配置，故这里**惰性**取值；默认行为零变化）。 */
export function configPath(): string {
  return process.env.BCITY_RL_CONFIG ?? CONFIG_PATH
}
/** 课程目录。 */
export const CURRICULA_DIR = path.join(NN_TRAINING, 'curricula')
/** 课程目录（单测以 BCITY_CURRICULA_DIR 重定向到临时目录——课程夹具不再依赖
 *  机器上真实存在的权重/课程文件（F-B6 教训）；默认行为零变化，故**惰性**取值）。 */
export function curriculaDir(): string {
  return process.env.BCITY_CURRICULA_DIR ?? CURRICULA_DIR
}
/** 运行日志/登记/临时文件根（仓库根 tmp/——2026-09-08 统一：全项目只使用 ./tmp，
 *  不再用 nn-training/tmp，消除双 tmp 混淆）。 */
export const LOG_DIR = path.join(REPO_ROOT, 'tmp')

/** 课程运行日志根（与 LOG_DIR 同；单测以 BCITY_TMP_LOGS_DIR 重定向到临时目录——课程
 *  发现/总览测试不再依赖机器上 tmp/ 的真实课程数据；默认行为零变化，故**惰性**取值）。 */
export function tmpLogsDir(): string {
  return process.env.BCITY_TMP_LOGS_DIR || LOG_DIR
}
/** 课程运行目录（`<tmpLogsDir>/<课>`）——权重 / 账本 / 任务包 / deliver / 开课标记都在它下面。
 *
 *  ★ 2026-10-19：本仓库有 **31 处** `path.join(REPO_ROOT, 'tmp', course)` 硬编码（bundles /
 *   eval-games / state-view / specs…）。它们**绕开** `tmpLogsDir()` 的 env 重定向 ⇒ 单测即使把
 *   `BCITY_TMP_LOGS_DIR` 指进临时目录，这些路径仍然读写真工作目录（实测：自动交接的用例把
 *   `__ahand-*__` 假课写进仓根 `tmp/`）。全部收敛到这一个函数，重定向才真正全覆盖。
 *   默认行为零变化（同 `tmpLogsDir()` 的惰性口径）。 */
export function tmpCourseDir(course: string): string {
  return path.join(tmpLogsDir(), course)
}
/** notebook 伴生脚本日志根（`tmp/notebook-logs/<site>/<session>.log`）。
 *
 *  走 `tmpLogsDir()`（同一套 `BCITY_TMP_LOGS_DIR` 重定向），单测另支持
 *  `BCITY_NOTEBOOK_LOGS_DIR` 直接指向临时目录：这些用例要造 8 MiB 轮转/7 天 prune，
 *  不能写进操作员真 `tmp/`。惰性取值，默认行为零变化。 */
export function notebookLogsDir(): string {
  return process.env.BCITY_NOTEBOOK_LOGS_DIR || path.join(tmpLogsDir(), 'notebook-logs')
}
/** 池历史（各训练流的 `dist-agent-meta.jsonl`）扫描根。
 *
 *  单测以 `BCITY_POOL_DIR` 重定向到临时目录——聚合要用**真目录树 + 真账本**才能验
 *  「贡献数取最近完成轮」（夹具写进仓根 tmp/ 会被真实训练流淹没，也会反过来污染
 *  别的用例对活跃流的判定）；默认行为零变化，故**惰性**取值。 */
export function tmpPoolDir(): string {
  return process.env.BCITY_POOL_DIR || LOG_DIR
}

/** 本模块的运行日志目录（tmp/training-start）。 */
export const START_LOG_DIR = path.join(LOG_DIR, 'training-start')
/** 监控页热加载元数据文件（变更检测哨兵，实义为最后实际变更时间戳）。 */
export const MONITOR_TOUCH = path.join(START_LOG_DIR, 'monitor-touch.json')

/** 组件错误登记表的**账本**（append-only JSONL；plan/component-error-registry §4.4）。
 *
 *  单测以 `BCITY_ERROR_LEDGER` 重定向到临时文件——**否则跑测试会把指纹写进操作员真账本**
 *  （污染读面，且「同 fp 只落一行」的用例会互相影响，测试顺序一变就飘）。默认行为零变化，
 *  故**惰性**取值：本文件里每一个会被用例碰的路径都是这个形状（`:38 tmpLogsDir` / `:61
 *  consoleLogPath` / `:78 loopControlPath` / `:97 gateHaltPath` …）。 */
export function errorLedgerPath(): string {
  return process.env.BCITY_ERROR_LEDGER ?? path.join(LOG_DIR, 'component-errors.jsonl')
}

/** 共享 trainer（serve）的心跳文件（`tmp/trainer-heartbeat.json`；plan/single-resident-trainer §2）。
 *
 *  写侧 = python 的写线程（`worker/trainer_heartbeat.py`，每 5s；env `NN_TRAINER_HEARTBEAT`）；
 *  读面 = 服务端 `trainer-heartbeat` 模块（判据在那，不在这里）。单测以
 *  `BCITY_TRAINER_HEARTBEAT` 重定向（**否则用例读到的是真 trainer 的心跳**），故**惰性**取值。 */
export function trainerHeartbeatPath(): string {
  return process.env.BCITY_TRAINER_HEARTBEAT ?? path.join(LOG_DIR, 'trainer-heartbeat.json')
}

/** 控制台**会话日志**（组件级决策：启/停/重启/判死/开课/停课…）。
 *
 *  与 `launch/cli.ts` 的 `initLog('train-cli')`（每次运行一个新文件）分工不同：控制台是
 *  **长驻进程**，操作员要的是一个固定路径能翻到全部决策——所以文件名稳定，每次启动往同一份
 *  里追加一行会话头（`=== console session <ISO> pid=N ===`），会话仍有边界。
 *  单测以 `BCITY_CONSOLE_LOG` 重定向到临时文件（否则跑测试会往仓根 tmp/ 写），故**惰性**取值。 */
export function consoleLogPath(): string {
  return process.env.BCITY_CONSOLE_LOG ?? path.join(START_LOG_DIR, 'console.log')
}

/** 控制台状态文件（trainer 模式 / 当前课程 / 云端停机记录）。
 *  单测以 BCITY_CONSOLE_STATE 重定向到临时目录——故这里**惰性**取值。 */
export function consoleStatePath(): string {
  return process.env.BCITY_CONSOLE_STATE ?? path.join(START_LOG_DIR, 'console-state.json')
}

/** 训练侧控制意图文件（`tmp/loop-control.json`）—— 控制台**写**、单进程 supervisor **读**。
 *
 *  它是「暂停/恢复某课」的唯一通道（用户 2026-09-18 定案：不为此在训练进程里再挂一个
 *  HTTP 服务）。两侧共享同一个工作区 ⇒ 一份意图文件最省，且 hub 挂了也能用。
 *  **python 侧默认路径必须与这里一致**：`nn-training/worker/loop_control.py::control_path()`
 *  （那边 `NN_LOOP_CONTROL` 可覆盖，本侧用 `BCITY_LOOP_CONTROL`；单测各自重定向）。
 *  故这里**惰性**取值。 */
export function loopControlPath(): string {
  return process.env.BCITY_LOOP_CONTROL ?? path.join(LOG_DIR, 'loop-control.json')
}

/** 训练进程的控制**回执**（`tmp/loop-control.applied.json`）—— 训练侧写、控制台读。
 *
 *  内容 = 「我（pid）此刻实际把哪几门课暂停着」。它存在的唯一理由：意图文件回答不了
 *  「生效了没」——进程可能没在跑，也可能还没轮到读文件。
 *  对应 `nn-training/worker/loop_control.py::applied_path()`（`NN_LOOP_CONTROL_APPLIED`）。 */
export function loopAppliedPath(): string {
  return process.env.BCITY_LOOP_APPLIED ?? path.join(LOG_DIR, 'loop-control.applied.json')
}

/** 训练侧门禁停机模式的**平台意图**（`tmp/gate-halt.json`）—— 控制台**写**、训练侧每轮判定**读**。
 *
 *  2026-10-01 起取代课程级三写面（每课 argv / `courses.<课>.gate_halt_mode` /
 *  `<traj>/gate-halt-mode.txt`）：它回答的是「有没有人在盯盘」，不是「这门课怎么跑」。
 *  契约与 python 侧 `nn-training/worker/gate_halt.py::intent_path()` **必须同路径**
 *  （那边 `NN_GATE_HALT` 可覆盖，本侧 `BCITY_GATE_HALT`；与 loop-control 同一对偶）。 */
export function gateHaltPath(): string {
  return process.env.BCITY_GATE_HALT ?? path.join(LOG_DIR, 'gate-halt.json')
}

/** 训练侧门禁停机模式的**回执**（`tmp/gate-halt.applied.json`）—— 训练进程写、控制台读。
 *
 *  逐课记「实际生效的 `effective_mode` + 来源」（意图文件回答不了「训练真读到了吗」）。
 *  对应 `nn-training/worker/gate_halt.py::applied_path()`（`NN_GATE_HALT_APPLIED`）。 */
export function gateHaltAppliedPath(): string {
  return process.env.BCITY_GATE_HALT_APPLIED ?? path.join(LOG_DIR, 'gate-halt.applied.json')
}

/** 课程**封存区**（仓根 `archive/courses/`——plan/course-archive.plan.md §3.1）。
 *
 *  每门封存课一个目录，内含 `archive-manifest.json`（控制台**只读它**：不扫盘、不递归、
 *  不解压）与 `ARCHIVE.md`。与既有忽略条目 `nn-training/archive` **不是**同一路径（那是历史条目）。
 *  单测以 `BCITY_ARCHIVE_DIR` 重定向；默认行为零变化，故**惰性**取值。 */
export function archiveCoursesDir(): string {
  return process.env.BCITY_ARCHIVE_DIR || path.join(REPO_ROOT, 'archive', 'courses')
}

/** 逐轮权重归档根（`nn-training/weights/`——与 python `biz/archive.py::WEIGHTS_BACKUP_DIR`
 *  同路径）。封存起点（G4-①）从这里解析归档件；单测以 `BCITY_WEIGHTS_ARCHIVE_DIR` 重定向，
 *  故**惰性**取值。 */
export function weightsArchiveDir(): string {
  return process.env.BCITY_WEIGHTS_ARCHIVE_DIR || path.join(NN_TRAINING, 'weights')
}

/** 控制台客户端 bundle 产物目录（server/build.ts 构建，.gitignore 排除）。 */
export const BUNDLE_DIR = path.join(DASHBOARD_ROOT, '.build')
/** EvalBoard 账本数据根（EVALBOARD_DATA 环境变量可覆盖；见 store.ts）。 */
export const EVALBOARD_DATA_DIR = path.join(DASHBOARD_ROOT, 'data', 'evalboard')

/** 课程指标备份库根（`dashboard/data/course-metrics/`——plan/course-metrics-persistence §3.1）。
 *
 *  只存四个课程读数文件（每课一个目录）+ 冷存包；**不是**训练数据源，训练侧永不读它。
 *  单测以 `BCITY_COURSE_METRICS` 重定向到临时目录（否则用例会写操作员真库），故**惰性**取值。 */
export function courseMetricsDir(): string {
  return process.env.BCITY_COURSE_METRICS || path.join(DASHBOARD_ROOT, 'data', 'course-metrics')
}

/** 临时脚本任务工作根（`<tmp>/_temp-jobs/`；2026-12-07 用户口径）。
 *
 *  hub 的 `remote-jobs/` + 账本 + 开课标记与本地 records 同住这里：删掉整个目录 =
 *  hub 课程与「临时任务」面板痕迹一起消失。`_` 前缀让 trainer 与正式课程发现跳过它。
 *  测试以 `BCITY_TMP_LOGS_DIR` 重定向（与 `tmpLogsDir` 同源），故**惰性**取值。 */
export function tempJobsRoot(): string {
  return path.join(tmpLogsDir(), '_temp-jobs')
}
/** EvalBoard 阶梯定义正本（入库副本，随代码走；工作副本在 EVALBOARD_DATA_DIR）。 */
export const LADDER_CANON_PATH = path.join(DASHBOARD_ROOT, 'src', 'evalboard', 'ladder.json')

export function fmtStamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

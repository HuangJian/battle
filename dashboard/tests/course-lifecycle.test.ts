/**
 * course-lifecycle.test.ts — 开课 / 停课：**进程与课程解耦后的独立入口**（2026-09-20 用户口径）。
 *
 *  用户口径原文：「服务进程启动不应与课程绑定。进程启动时不要自动开启课程训练，需要增加独立的
 *  入口开启/停止课程训练」。
 *
 *  改造前：`启动训练` 的第三步（起共享 trainer）**顺带**做课程准备（播权重 / 建账本 / 写课程旋钮 /
 *  置 hub 模式）。这条链在实测里断在最难看的一处（2026-09-20）：`setCourseMode` 在课程还不存在
 *  （hub 的课程表是**扫盘发现**，此刻 `tmp/<课>/remote-jobs` 还没建出来）时打过去，hub 回
 *  400 `需要合法 course（[]）与 mode(...)` ⇒ 控制台报「失败 x20-steady」。
 *
 *  本文件钉四件事：
 *   ① 开课**把发现事实写全**（账本 + `remote-jobs/` + 权重播种）——`remote-jobs/` 是关键的一半：
 *      hub 认课看它，不建它则置模式必然被拒（上面那条事故）；
 *   ② 开课写的是**课程级**旋钮（`courses.<课>.*`），离线档两把键成对、在线档撤掉离线标记，
 *      `run` 永不进全局 `rl.rollout_src`；
 *   ③ 停课是**非破坏**的：暂停意图 + 该课 hub 置 offline，账本/队列一个字不动（恢复走开课）；
 *   ④ 课程级选项**只在开课动作里**（启动链路拿到它们就 400——静默丢掉是一条假承诺）。
 *
 *  环境重定向：console-state / registry / rl-config / 课程 traj 根 / 控制意图文件全部指向临时
 *  目录——**不读也不写线上任何一份**。hub 用假 fetch（不起真进程；线上 8787 上真有一个 hub，
 *  不 stub 就会改到它）。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import os from 'os'
import path from 'path'

const DIR = mkdtempSync(path.join(os.tmpdir(), 'bcity-course-life-'))
process.env.BCITY_CONSOLE_STATE = path.join(DIR, 'console-state.json')
process.env.BCITY_REGISTRY_FILE = path.join(DIR, 'registry.json')
process.env.BCITY_RL_CONFIG = path.join(DIR, 'rl-config.json')
process.env.BCITY_TMP_LOGS_DIR = path.join(DIR, 'traj')
// 备份库也重定向：本套件要验「只有备份数据（tmp 已清）的课仍可开课」，不能读写真库。
process.env.BCITY_COURSE_METRICS = path.join(DIR, 'course-metrics')
process.env.BCITY_LOOP_CONTROL = path.join(DIR, 'loop-control.json')
process.env.BCITY_LOOP_APPLIED = path.join(DIR, 'loop-control.applied.json')
// 锁文件目录：开课的前置检查**会读它**（另一份按课 runner 在跑 ⇒ 拒开课），而
// `assertCourseExists` 又要求课程是真课程 ⇒ 不重定向就会往仓库 nn-training/ 写锁。
process.env.BCITY_LOCKS_DIR = path.join(DIR, 'locks')
// 离线开课会自动触发任务包导出（真起 run_rl 子进程）——本套件盯的是开课生命周期，
// 关掉这个副作用（导出正确性由 server-api-task-bundle 套件覆盖）。
process.env.BCITY_NO_AUTO_TASK_BUNDLE = '1'
// 同理关掉「离线开课自动补 it0 基线评估」（2026-09-24）：那是 evalA 真子进程（几百局游戏）。
// 它自己的 argv/三态由 eval-a-baseline 套件钉；本套件只保证**它不再被真起**。
process.env.BCITY_NO_AUTO_BASELINE_EVAL = '1'
mkdirSync(path.join(DIR, 'traj'), { recursive: true })
mkdirSync(path.join(DIR, 'locks'), { recursive: true })
writeFileSync(
  process.env.BCITY_RL_CONFIG,
  JSON.stringify(
    { version: 1, rl: { hub_port: 18787, agent_port: 8990, remote_token: 'tok' }, nodes: [] },
    null,
    2,
  ),
)

import {
  courseRunnerFacts,
  openCourse,
  prepareCourseForOpen,
  stopCourse,
} from '../src/server/actions/course-lifecycle'
import { COURSE_ENABLE_MARKER } from '../src/stack/courses'
import { tmpCourseDir } from '../src/core/paths'
import { routeAction } from '../src/server/api/route'
import { syncAll } from '../src/server/course-metrics/mirror'
import { pruneNoiseCourses } from '../src/stack/course-knobs'
import { readLoopControl, setCoursePaused } from '../src/server/actions/loop-control'
import * as actions from '../src/server/actions'
import { setOpenableProbe } from '../src/server/actions/course-lifecycle'
import type { OpenableProbe } from '../src/stack/course-open-check'

/** 开课前体检的桩：真实现会起 python 跑训练栈同一条校验链——本套件盯生命周期，
 *  不拉起训练栈（探测脚本本身由 `course-open-check.test.ts` 钉）。 */
const PROBE_OK: OpenableProbe = () => ({ ok: true, reason: '', weights: null })
const open = (course: string, opts?: actions.OpenCourseOpts) =>
  openCourse(course, opts, { probe: PROBE_OK })
// 全局默认也换成桩：`routeAction('openCourse', …)` 那条路径（备份课重开用例）不经过 `open`。
setOpenableProbe(PROBE_OK)

/** 真实存在的非 BC 课程（开课要过课程文件存在性检查）。 */
const COURSE = 'c5-gae'
/** 真实存在的 BC 课程（无权重播种那一步）。 */
const BC_COURSE = 'bc-c4'
const TRAJ = path.join(DIR, 'traj')

interface Call {
  url: string
  method: string
}
let calls: Call[] = []
/** 假 hub：`ok` = 200；`unknown` = 400「课程表里没这门课」；`throw` = 连不上。 */
let hub: 'ok' | 'unknown' | 'throw' = 'ok'
/** 前 N 次请求回「不认识的课程」（模拟 hub 还没扫到新建的 remote-jobs/）。 */
let unknownFirst = 0

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input as string)
  calls.push({ url, method: String(init?.method ?? 'GET') })
  if (hub === 'throw') throw new Error('ECONNREFUSED 127.0.0.1:18787')
  if (hub === 'unknown' || unknownFirst > 0) {
    if (unknownFirst > 0) unknownFirst -= 1
    return new Response(JSON.stringify({ error: '需要合法 course（[]）与 mode' }), { status: 400 })
  }
  return new Response(JSON.stringify({ course: COURSE, mode: 'online' }), { status: 200 })
}) as typeof fetch

beforeAll(() => {
  // 夹具：本课权重已存在（跳过播种分支，对真实 BC 产物零依赖）+ 一个坏课程名的目录
  mkdirSync(path.join(TRAJ, COURSE), { recursive: true })
  writeFileSync(path.join(TRAJ, COURSE, 'weights.json'), '{}')
})

afterAll(() => {
  try {
    rmSync(DIR, { recursive: true, force: true })
  } catch {
    /* noop */
  }
})

afterEach(() => {
  calls = []
  hub = 'ok'
  unknownFirst = 0
  actions.busy.clear()
  actions.busySince.clear()
  // 每例之间清干净：开课会写账本/意图/配置/开课标记
  rmSync(path.join(TRAJ, COURSE, 'remote-jobs'), { recursive: true, force: true })
  rmSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER), { force: true })
  rmSync(process.env.BCITY_LOOP_CONTROL!, { force: true }) // 意图文件：每例从「无意图」起（否则上一例的暂停会漏到下一例）
  rmSync(LOCKS, { recursive: true, force: true })
  mkdirSync(LOCKS, { recursive: true })
  writeFileSync(
    process.env.BCITY_RL_CONFIG!,
    JSON.stringify(
      { version: 1, rl: { hub_port: 18787, agent_port: 8990, remote_token: 'tok' }, nodes: [] },
      null,
      2,
    ),
  )
})

/** 锁目录（重定向到临时目录；见文件头 BCITY_LOCKS_DIR）。 */
const LOCKS = path.join(DIR, 'locks')

/** 写一个锁文件（内容形状与 python 侧一致：`pid|exe|ts`）。 */
function writeLock(kind: 'run_rl' | 'run_bc' | 'run_cluster', course: string, pid: number): void {
  const name = course ? `.${kind}.${course}.lock` : `.${kind}.lock`
  writeFileSync(path.join(LOCKS, name), `${pid}|C:\\python.exe|1789800000`, 'utf-8')
}

/** 读**临时** rl-config 里本课的课程级键（绝不碰线上那份）。 */
function courseKeys(course = COURSE): Record<string, unknown> {
  const cfg = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
    courses?: Record<string, Record<string, unknown>>
  }
  return cfg.courses?.[course] ?? {}
}

/** 往 rl-config 写本课的**旧形状**残留键（模拟历史开课弹窗留下的值）。
 *
 *  为什么走 Record 视图：这些键在类型表里已删 ⇒ 只有「文件里的残留值」这条路径还在。
 */
function seedCourseKnobs(keys: Record<string, unknown>, course = COURSE): void {
  const cfg = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
    courses?: Record<string, Record<string, unknown>>
  }
  // 展开 `undefined` 本就是 no-op（unicorn/no-useless-fallback-in-spread），故不写 `?? {}`。
  cfg.courses = { ...cfg.courses, [course]: { ...cfg.courses?.[course], ...keys } }
  writeFileSync(process.env.BCITY_RL_CONFIG!, JSON.stringify(cfg, null, 2))
}

// ────────────────────────── ① 开课：发现事实 ──────────────────────────

describe('openCourse：把「这门课存在且可被调度」写到盘上', () => {
  it('建账本 + `remote-jobs/`（hub 认课的锚点；不建它置模式必被拒）', async () => {
    const r = await open(COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(TRAJ, COURSE, 'training_log.jsonl'))).toBe(true)
    expect(existsSync(path.join(TRAJ, COURSE, 'remote-jobs'))).toBe(true)
    expect(r.detail!.join('\n')).toContain('remote-jobs')
  })

  it('★ 2026-10-14：回执带任务包那一行 —— 无包 ⇒ 说清「不预造」（★M4）', async () => {
    // plan/offline-segment-restart §3.3：开课顺手把**已被消化**的包换掉（否则云机被 hub 的
    // 「跑满」闸挡死，而重导是需求侧触发的 ⇒ 死锁）。无包时**不预造**，只如实回一行。
    // 本套件的两门课盘上都没有任务包（`tmp/<课>/task-<课>.zip`）⇒ 走的就是「不预造」这一支。
    expect(existsSync(path.join(tmpCourseDir(COURSE), `task-${COURSE}.zip`))).toBe(false)
    const r = await open(COURSE)
    const detail = r.detail!.join('\n')
    expect(detail).toContain('任务包：')
    expect(detail).toContain('不预造')
  })

  it('写**开课标记**（在训判据：有账本 ≠ 在训——历史课全都有账本）', async () => {
    // 用户 2026-09-20 报障：「启动 trainingloop 成功后，界面显示一堆课程正在训练」——
    // 根因就是「有账本 = 在训」；开课标记（训练侧 `enabled_courses` / hub `_course_dir_live`
    // 的同一个闸）是控制台按下的那一下。
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
    const r = await open(COURSE)
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(true)
    expect(r.detail!.join('\n')).toContain('开课标记')
  })

  it('幂等：账本/目录已存在时不重复建（重按开课 = 零副作用）', async () => {
    await open(COURSE)
    const again = await open(COURSE)
    expect(again.ok).toBe(true)
    expect(again.detail!.join('\n')).not.toContain('已建课程账本')
  })

  it('BC 课程不播种权重（无 warm-start；它自带 BC 语料那一路）', async () => {
    mkdirSync(path.join(TRAJ, BC_COURSE), { recursive: true })
    const r = await open(BC_COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(TRAJ, BC_COURSE, 'weights.json'))).toBe(false)
  })

  it('课程名不存在 ⇒ 可捕获的 ActionError（**不是** process.exit：控制台不能被一次误点杀掉）', async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(open('no-such-course-xyz')).rejects.toThrow(/不存在/)
  })

  it('空课程 ⇒ 拒绝（开课是按课程记的）', async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(open('')).rejects.toThrow(/需要课程/)
  })

  it('★ 2026-11-10：体检不通过 ⇒ 开课拒绝、零副作用（不等 PPO 起来才退出）', async () => {
    const marker = path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER)
    const ledger = path.join(TRAJ, COURSE, 'training_log.jsonl')
    const before = { marker: existsSync(marker), ledger: existsSync(ledger) }
    const r = await openCourse(
      COURSE,
      {},
      {
        probe: () => ({
          ok: false,
          reason: 'ValidationError: kickstart_init 未开缰绳',
          weights: {
            path: 'tmp/x/weights.json',
            ok: false,
            reason: 'ValueError: schema_major=6 ≠ 当前 7',
          },
        }),
      },
    )
    expect(r.ok).toBe(false)
    const detail = r.detail!.join('\n')
    // 两条原因都原文上屏（课程配置 + 权重 schema）
    expect(detail).toContain('kickstart_init')
    expect(detail).toContain('schema_major=6')
    expect(detail).toContain('未写任何东西')
    // 零副作用：开课标记与账本都没动
    expect(existsSync(marker)).toBe(before.marker)
    expect(existsSync(ledger)).toBe(before.ledger)
  })

  it('体检进程起不来（venv 缺）⇒ 响亮拒绝并点名原因', async () => {
    const r = await openCourse(
      COURSE,
      {},
      {
        probe: () => {
          throw new Error('找不到 python 解释器（nn-training/.venv 未就绪）')
        },
      },
    )
    expect(r.ok).toBe(false)
    expect(r.detail!.join('\n')).toContain('找不到 python 解释器')
  })
})

// ────────────────────────── ①b 开课：起点权重（封存档案播种） ──────────────────────────

describe('封存起点（G4-①）', () => {
  it('prepareCourseForOpen(seedPath) ⇒ 从该文件播种（不落 BC）', () => {
    const src = path.join(DIR, 'seed-weights.json')
    writeFileSync(src, '{"seed":1}')
    const r = prepareCourseForOpen('x-seedtest', src)
    const dst = path.join(TRAJ, 'x-seedtest', 'weights.json')
    expect(readFileSync(dst, 'utf8')).toBe('{"seed":1}')
    expect(r.notes.join('\n')).toContain('封存起点')
    rmSync(path.join(TRAJ, 'x-seedtest'), { recursive: true, force: true })
  })

  it('seedFrom 解析不到 ⇒ 开课前响亮拒绝、零副作用', async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(
      open(COURSE, { seedFrom: { sourceCourse: 'no-such-arch', it: 3 } }),
    ).rejects.toThrow(/起点不可用/)
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
  })
})

// ────────────────────────── ② 开课：课程级旋钮 ──────────────────────────

describe('openCourse：课程级旋钮只落 courses.<课>', () => {
  it('★M4：开课不写课程级旋钮（未选 rollout 位置 ⇒ 一个字不落）+ 不补 it0 基线', async () => {
    // ★M2 之前「离线开课」会落 `{rollout_src:'run', run_iters:-1}`；今天那个模式不存在了，
    //   未显式选 rollout 位置就什么都不写（缺省档不留痕由停课/prune 收）。
    const r = await open(COURSE)
    expect(courseKeys()).toEqual({})
    // ★ 全局键（所有课共用的默认面）一个字不动——rollout 位置是**这门课**的决定
    const cfg = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      rl: Record<string, unknown>
    }
    expect(cfg.rl.rollout_src).toBeUndefined()
    // ★M4：`shouldAutoBaseline` 那条替代产路（离线课在云端产不出 it0）随模式一起退役——
    //   开课不该起任何 evalA 子进程（互斥键没被占、回执里没有那行 note）。
    //   人工入口仍在：面板的 evalA 按钮（argv/形状由 eval-a-baseline 套件钉）。
    expect(r.detail!.join('\n')).not.toContain('it0 基线')
    expect(actions.busy.has('eval:A')).toBe(false)
  })

  it('rollout 位置：写课程级覆盖（不碰全局 rl.rollout_src）', async () => {
    await open(COURSE, { rolloutSrc: 'node' })
    expect(courseKeys().rollout_src).toBe('node')
    const cfg = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      rl: Record<string, unknown>
    }
    expect(cfg.rl.rollout_src).toBeUndefined()
  })

  it('★ 降级本机（T7）已删除（§3）：开课**不再**写该键，历史残留值被 prune 清掉', async () => {
    // 先说结论：单一 PPO 路径下没有「降级本机」档位（loop 没有计算能力）⇒
    // 旧开课弹窗写过的 `remote_degrade_after` 已无读者，开课时随 legacy 清理一并删掉。
    seedCourseKnobs({ remote_degrade_after: 3 })
    expect(courseKeys().remote_degrade_after).toBe(3)
    await open(COURSE)
    expect(courseKeys().remote_degrade_after).toBeUndefined()
  })

  it('★M2/M4：开课就地清退役键（`run_iters` + 残留的 `run`），清空则整条节点删', async () => {
    writeFileSync(
      process.env.BCITY_RL_CONFIG!,
      JSON.stringify(
        {
          version: 1,
          rl: { hub_port: 18787, agent_port: 8990, remote_token: 'tok' },
          nodes: [],
          courses: { [COURSE]: { rollout_src: 'run', run_iters: -1 } },
        },
        null,
        2,
      ),
    )
    await open(COURSE)
    // 两条退役键都清掉，而课程节点本身（只剩它）也整条删掉（空节点不留痕）
    const cfg = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      courses: Record<string, unknown>
    }
    expect(cfg.courses[COURSE]).toBeUndefined()
  })
})

// ────────────────────────── ③ 开课：**不碰 hub**（★M4：开课不再推模式） ──────────────────────────
//
// 历史（2026-09-20 事故）：开课第三步要打 `POST /admin/courses?course=&mode=`，而 hub 的课程表是
// **扫盘发现**的——`tmp/<课>/remote-jobs` 还没建出来时那条 POST 必被 400 拒（回执里刷一串「失败」）。
// ★M4 把这条腿整个删掉：开课只写本机侧事实（旋钮 + 发现事实 + 解暂停 + 开课标记），
// 「这门课归谁」由自主 worker 的 claim 在 hub 上建立（hold）。所以本组用例反过来钉**零 hub 调用**。

describe('openCourse：一个字都不打 hub（自动交接只由 hub → 控制台反向触发）', () => {
  it('开课全程零 hub 调用、零意图写入（旧形状会 POST /admin/courses 并落 courseModes）', async () => {
    const r = await open(COURSE)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([])
    expect(r.message).toContain('已开课')
    // 发现事实照旧写全（hub 侧靠它认课；hold 建立时也靠它取包）
    expect(existsSync(path.join(TRAJ, COURSE, 'remote-jobs'))).toBe(true)
    expect(existsSync(path.join(TRAJ, COURSE, 'training_log.jsonl'))).toBe(true)
  })

  it('hub 不可达 / 回 400 都不影响开课（本机侧事实与 hub 的认课是异步收敛的）', async () => {
    hub = 'throw'
    const down = await open(COURSE)
    expect(down.ok).toBe(true)
    hub = 'unknown'
    const unknown = await open(COURSE)
    expect(unknown.ok).toBe(true)
    expect(calls).toEqual([]) // 两种情形下都没碰 hub：失败无从谈起
  })

  it('回执说清「开课标记 = 在训闸」与新模型的分工（接管由云机 claim 建立）', async () => {
    const r = await open(COURSE)
    const text = r.detail!.join('\n')
    expect(text).toContain('开课标记')
    // 回执不再出现任何「hub 模式」字样（那是旧模型的词）
    expect(text).not.toContain('hub 该课模式')
    expect(r.message).toContain('调度课程表')
  })
})

// ────────────────────────── ④ 停课：非破坏 ──────────────────────────

describe('stopCourse：非破坏停课（暂停意图 + 删开课标记；★M4 不再推 hub）', () => {
  it('写暂停意图 + 删开课标记；账本一个字不动，也一个字不打 hub', async () => {
    writeFileSync(path.join(TRAJ, COURSE, 'training_log.jsonl'), '{"event":"iteration"}\n')
    const before = readFileSync(path.join(TRAJ, COURSE, 'training_log.jsonl'), 'utf-8')
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    expect(readLoopControl().paused).toContain(COURSE)
    // 删开课标记 = 训练侧/hub 下一拍就不再把这门课当在训（pill 随之从顶部消失）
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
    // ★M4：停课**不再推 hub**——那边没有模式可推（「归谁」是云机的 claim 建立的 hold）。
    expect(calls).toEqual([])
    // 账本/队列保留（用户口径：暂停 = 保留队列，不删）
    expect(readFileSync(path.join(TRAJ, COURSE, 'training_log.jsonl'), 'utf-8')).toBe(before)
    expect(r.detail!.join('\n')).toContain('队列与账本一个字不动')
    // ★ 2026-09-24（plan §2.2 F9）：停课**不是**「云机接手」——绝不把停课误译成写 run/run_iters
    //（那会让「停课」把本机采样也关掉，而停课的定义是非破坏：随时开课接着跑）。
    // ★ 2026-10-02（用户口径）：停课会**清残留**（`rollout_src='local'` 缺省档 + 空节点整条删）
    // ——只剃无信息量的键；run/run_iters 那对与 node/auto 是显式语义，一个字不动
    //（★M4 已把 `run` 从活域剔除，盘上残留的清理归 M6 一次性清扫）。
    expect(courseKeys(COURSE)).toEqual({})
  })

  it('★ 2026-10-02 用户口径：停课带走 `rollout_src="local"`（缺省档不留痕）；空节点整条删', async () => {
    seedCourseKnobs({ rollout_src: 'local' })
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    const raw = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      courses?: Record<string, unknown>
    }
    expect(raw.courses?.[COURSE]).toBeUndefined() // 不是 {}——剃空后节点整条删
    expect(r.detail!.join('\n')).toContain('rl-config 清理')
  })

  it('停课清理：本就空的 `{}` 节点也整条删（幻影行直接消失）', async () => {
    seedCourseKnobs({})
    await stopCourse(COURSE)
    const raw = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      courses?: Record<string, unknown>
    }
    expect(raw.courses?.[COURSE]).toBeUndefined()
  })

  it('停课清理只剃缺省档：node/auto/run 与共存的其它键原样保留', async () => {
    seedCourseKnobs({ rollout_src: 'node' })
    await stopCourse(COURSE)
    expect(courseKeys().rollout_src).toBe('node')
    seedCourseKnobs({ rollout_src: 'auto' })
    await stopCourse(COURSE)
    expect(courseKeys().rollout_src).toBe('auto')
    seedCourseKnobs({ rollout_src: 'run', run_iters: -1 })
    await stopCourse(COURSE)
    expect(courseKeys()).toMatchObject({ rollout_src: 'run', run_iters: -1 })
    // local + 别的键 ⇒ 只剃 local，节点保留
    seedCourseKnobs({ rollout_src: 'local', slot: 2 })
    await stopCourse(COURSE)
    expect('rollout_src' in courseKeys()).toBe(false)
    expect(courseKeys().slot).toBe(2)
  })

  it('可逆：停课 → 开课把暂停意图清掉（否则「开了课但不推进」）', async () => {
    await open(COURSE)
    await stopCourse(COURSE)
    expect(readLoopControl().paused).toContain(COURSE)
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
    await open(COURSE)
    expect(readLoopControl().paused).not.toContain(COURSE)
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(true)
  })

  it('★M4：hub 挂了也照常停课（本机侧一个字不打 hub，没什么可失败的）', async () => {
    hub = 'throw'
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    expect(readLoopControl().paused).toContain(COURSE)
    expect(calls).toEqual([])
    // 旧回执里那句「意图已记录 ……起 hub 时会按意图回灌」随回灌一起退役
    expect(r.detail!.join('\n')).not.toContain('意图已记录')
  })

  it('空课程 ⇒ 拒绝（停课是按课程记的）', async () => {
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(stopCourse('')).rejects.toThrow(/需要课程/)
  })
})

// ────────────────────────── ③″ 停课清锁（2026-11-07 用户口径） ──────────────────────────
//
// nn-training 下积了上百个 `.run_rl.<课>.lock`：共享 trainer 只在进程退出时放锁（被强杀就
// 永久残留），而停课原先只删开课标记 + 写暂停意图，不碰锁。用户口径：停课顺手清本课锁。
// 活锁按身份分流：共享 trainer 自己握的（正常持有 ⇒ 删，serve 跑课前有重取闸兜底）vs
// 别的活进程握的（不动，fail-closed）。进程级锁（run_cluster）不属于本课，一律不动。

describe('stopCourse：停课顺手清本课锁', () => {
  it('陈旧锁（持有者已死）⇒ 删锁 + 回执点名', async () => {
    writeLock('run_rl', COURSE, 999_999_999)
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(LOCKS, `.run_rl.${COURSE}.lock`))).toBe(false)
    expect(r.detail!.join('\n')).toContain('陈旧锁')
  })

  it('共享 trainer 正常持有（holder == cluster）⇒ 删锁；进程级锁不动', async () => {
    writeLock('run_rl', COURSE, process.pid)
    writeLock('run_cluster', '', process.pid)
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(LOCKS, `.run_rl.${COURSE}.lock`))).toBe(false)
    expect(existsSync(path.join(LOCKS, '.run_cluster.lock'))).toBe(true)
    expect(r.detail!.join('\n')).toContain('重新取锁')
  })

  it('别的活进程持有（holder ≠ cluster）⇒ 不动 + 点名（fail-closed）', async () => {
    writeLock('run_rl', COURSE, process.pid) // 无 cluster 锁 ⇒ 外来 runner
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(LOCKS, `.run_rl.${COURSE}.lock`))).toBe(true)
    expect(r.detail!.join('\n')).toContain('未动')
  })

  it('BC 课清 run_bc 锁；别课与进程级陈旧锁不受影响', async () => {
    writeLock('run_bc', BC_COURSE, 999_999_999)
    writeLock('run_rl', COURSE, 999_999_999)
    writeLock('run_cluster', '', 999_999_999)
    const r = await stopCourse(BC_COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(LOCKS, `.run_bc.${BC_COURSE}.lock`))).toBe(false)
    expect(existsSync(path.join(LOCKS, `.run_rl.${COURSE}.lock`))).toBe(true)
    expect(existsSync(path.join(LOCKS, '.run_cluster.lock'))).toBe(true)
  })

  it('残缺且刚创建（别人的写入窗口）⇒ 不动（fail-closed）；够旧的残缺锁 ⇒ 删', async () => {
    const lockPath = path.join(LOCKS, `.run_rl.${COURSE}.lock`)
    writeFileSync(lockPath, '', 'utf-8') // 空文件 = `O_CREAT|O_EXCL` 与写 PID 之间的窗口
    const fresh = await stopCourse(COURSE)
    expect(existsSync(lockPath)).toBe(true)
    expect(fresh.detail!.join('\n')).toContain('写入窗口')

    const past = new Date(Date.now() - 3_600_000)
    utimesSync(lockPath, past, past) // 够旧的残缺残留 = 崩溃残留，按陈旧锁清理
    const old = await stopCourse(COURSE)
    expect(existsSync(lockPath)).toBe(false)
    expect(old.detail!.join('\n')).toContain('陈旧锁')
  })

  it('无锁 ⇒ 回执无锁噪音', async () => {
    const r = await stopCourse(COURSE)
    expect(r.ok).toBe(true)
    expect(r.detail!.join('\n')).not.toContain('.lock')
  })
})

// ────────────────────────── ③′ 存量噪声一次性清理（2026-10-02 第二刀 P1） ──────────────────────────
//
// 停课清理只治「停」那一刻的课；存量盘上积着一批开课弹窗历史口径直写的纯 `rollout_src:'local'`
// 与早期空壳（`{}`）——它们描述的是缺省行为，留着只会让读面（和人）以为「这课配过什么」。

describe('pruneNoiseCourses：存量噪声清理（纯 local / 空壳 / 无读者旧键）', () => {
  it('剃纯 local + 空壳 + 无读者旧键；显式 node/auto/run 与其它键一个字不动；幂等', () => {
    const seeded = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      courses?: Record<string, Record<string, unknown>>
    }
    seeded.courses = {
      'noise-local': { rollout_src: 'local' },
      'noise-empty': {},
      'noise-legacy': { rollout_src: 'local', kickstart_burn: { mode: 'paired' } },
      'keep-run': { rollout_src: 'run', run_iters: -1 },
      'keep-node': { rollout_src: 'node', slot: 2 },
      'keep-mixed': { rollout_src: 'local', slot: 3 },
    }
    writeFileSync(process.env.BCITY_RL_CONFIG!, JSON.stringify(seeded, null, 2))

    const removed = pruneNoiseCourses()
    expect(removed.join('\n')).toContain('courses.noise-local')
    const cfg = JSON.parse(readFileSync(process.env.BCITY_RL_CONFIG!, 'utf-8')) as {
      courses?: Record<string, Record<string, unknown>>
    }
    // 纯噪声：整条删（legacy 剃完为空 ⇒ 同样整条删）
    expect(cfg.courses?.['noise-local']).toBeUndefined()
    expect(cfg.courses?.['noise-empty']).toBeUndefined()
    expect(cfg.courses?.['noise-legacy']).toBeUndefined()
    // 显式语义与其它键原样保留
    expect(cfg.courses?.['keep-run']).toEqual({ rollout_src: 'run', run_iters: -1 })
    expect(cfg.courses?.['keep-node']).toEqual({ rollout_src: 'node', slot: 2 })
    expect(cfg.courses?.['keep-mixed']).toEqual({ slot: 3 })
    // 幂等：再跑一次一字未动（返回空清单）
    expect(pruneNoiseCourses()).toEqual([])
  })
})

// ────────────────────────── ④ 开课前置检查：锁的身份 ──────────────────────────
//
// 2026-09-20 用户报障：「❌ x20-steady 未开课：run_rl 锁被 PID 18364 持有」——而 18364 就是
// 控制台自己起的**共享 trainer**（`trainer/run_rl_cluster.py --serve`）。它服务多课，每开一门就取该课
// 自己的 per-course 锁 ⇒ 旧判据「锁活着就拒」把**自己人**当成冲突，每次开课都被拒。
// 更糟的是检查排在写面**之后**：被拒的那一次照样写了旋钮 + **开课标记**（= 训练侧/hub 的
// 「在训」闸）⇒ 回执说「未开课」，盘上却已经是开课状态、而暂停意图还留着。

describe('开课前置检查：锁的身份（不是「活着就拒」）', () => {
  it('共享 trainer 握着本课的按课锁 ⇒ **开课成功**（它服务多课，这是正常持有）', async () => {
    writeLock('run_rl', COURSE, process.pid) // 本课锁持有人 ==
    writeLock('run_cluster', '', process.pid) // 共享 trainer 进程级锁持有人
    const r = await open(COURSE)
    expect(r.ok).toBe(true)
    expect(r.detail!.join('\n')).toContain('正常持有')
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(true)
    expect(readLoopControl().paused).not.toContain(COURSE)
  })

  it('另一份按课 runner（持有人 ≠ 共享 trainer）⇒ 拒开，且**零副作用**', async () => {
    writeLock('run_rl', COURSE, process.pid) // 按课的另一份 runner（活着的别的进程）
    // 没有共享 trainer 锁 ⇒ 两者不是同一个进程 ⇒ 真冲突
    const r = await open(COURSE)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('另一份按课 runner')
    expect(r.detail!.join('\n')).toContain('未写任何东西')
    // ★ 零副作用：没有开课标记 / 没有课程级旋钮 / 没有发现事实 / 没有 hub 动作
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
    expect(courseKeys(COURSE)).toEqual({})
    expect(existsSync(path.join(TRAJ, COURSE, 'remote-jobs'))).toBe(false)
    expect(readLoopControl().paused).not.toContain(COURSE)
    expect(calls).toEqual([]) // 连 hub 都没碰（置模式是写面的一步）
  })

  it('陈旧锁（持有人已死）不拦：照常开课', async () => {
    writeLock('run_rl', COURSE, 999_999_999)
    const r = await open(COURSE)
    expect(r.ok).toBe(true)
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(true)
  })

  it('courseRunnerFacts：三态判据（无锁 / 共享 trainer / 真冲突），BC 同规', () => {
    expect(courseRunnerFacts(COURSE, false)).toEqual({
      holder: null,
      cluster: null,
      conflict: null,
    })

    writeLock('run_rl', COURSE, process.pid)
    expect(courseRunnerFacts(COURSE, false)).toEqual({
      holder: process.pid,
      cluster: null,
      conflict: process.pid,
    })

    writeLock('run_cluster', '', process.pid)
    expect(courseRunnerFacts(COURSE, false).conflict).toBeNull()

    // BC 课同判据：锁名换 run_bc，比较的那把仍是共享 trainer 的进程级锁
    writeLock('run_bc', BC_COURSE, process.pid)
    expect(courseRunnerFacts(BC_COURSE, true)).toEqual({
      holder: process.pid,
      cluster: process.pid,
      conflict: null,
    })
    // 共享 trainer 不在 ⇒ 同一把 run_bc 锁立刻变成真冲突（锁名选错就漏拦）
    rmSync(path.join(LOCKS, '.run_cluster.lock'), { force: true })
    expect(courseRunnerFacts(BC_COURSE, true).conflict).toBe(process.pid)
    expect(courseRunnerFacts(BC_COURSE, false).conflict).toBeNull() // 查错了锁名（RL）⇒ 无锁
  })
})

// ────────────────────────── ⑤ 开课的写序：被拒 = **零副作用** ──────────────────────────
//
// 用户那次报障的完整形状值得钉死：旧代码把「会拒绝的检查」排在写面**之后** ⇒ 回执说「未开课」，
// 盘上却已写了旋钮 + **开课标记**（= 训练侧/hub 的「在训」闸），而暂停意图还留着。
// 于是三种口径并存：控制台说没开课、hub/云机说这课在训、调度器按暂停意图一拍不推。
// 现在：会拒的判据都在 ①（锁身份 + 意图文件健康），写面按「会抛的最前 / 开课标记最后」。

describe('开课的写序：被拒 = 零副作用', () => {
  it('暂停意图文件坏了 ⇒ 拒开课，且盘上一个字都没写（意图文件也不覆盖）', async () => {
    const controlFile = process.env.BCITY_LOOP_CONTROL!
    writeFileSync(controlFile, '{ 这不是 JSON')
    const r = await open(COURSE)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('控制文件有问题')
    expect(r.detail!.join('\n')).toContain('未写任何东西')
    // 保守契约：坏文件**不被覆盖**（可能有人在手改/另一份工具在写）
    expect(readFileSync(controlFile, 'utf-8')).toBe('{ 这不是 JSON')
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
    expect(courseKeys(COURSE)).toEqual({})
    expect(existsSync(path.join(TRAJ, COURSE, 'remote-jobs'))).toBe(false)
    expect(calls).toEqual([])
  })

  it('旋钮写不进去（saveConfig 抛）⇒ 零变化：不带开课标记、连暂停意图都没解', async () => {
    // 注入失败：把 rl-config 路径指到一个**目录**上 ⇒ loadConfig/saveConfig 必抛（EISDIR）。
    setCoursePaused(COURSE, true) // 先置成暂停态：这一态在失败后必须**原样保留**
    const real = process.env.BCITY_RL_CONFIG!
    process.env.BCITY_RL_CONFIG = DIR
    try {
      // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
      await expect(open(COURSE)).rejects.toThrow()
    } finally {
      process.env.BCITY_RL_CONFIG = real
    }
    expect(readLoopControl().paused).toContain(COURSE) // 会抛的一步在最前 ⇒ 意图没被解掉
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(false)
    expect(existsSync(path.join(TRAJ, COURSE, 'remote-jobs'))).toBe(false)
    expect(calls).toEqual([])
  })

  it('开课成功：回执里「暂停意图」写在开课标记之前（写序与盘上一致）', async () => {
    setCoursePaused(COURSE, true)
    const r = await open(COURSE)
    expect(r.ok).toBe(true)
    const lines = r.detail!
    expect(lines.findIndex((l) => l.startsWith('暂停意图'))).toBeLessThan(
      lines.findIndex((l) => l.includes(COURSE_ENABLE_MARKER)),
    )
    expect(readLoopControl().paused).not.toContain(COURSE)
    expect(existsSync(path.join(TRAJ, COURSE, COURSE_ENABLE_MARKER))).toBe(true)
  })

  it('开课回执带 §5.3 起点-基线对照行（C 例：起点贴基线却配缺省 kk=1）', async () => {
    // 事故里没人被告知的**就是这一行**：本腿恢复的权重已经在课程 bc 权重那一档，
    // 却要以 kk=1 满额锚复活（it1 kl=0.90 连烧 30 轮）。回执必须把它说出口。
    const prev = process.env.BCITY_CURRICULA_DIR
    const cur = path.join(DIR, 'curricula')
    const KK = 'kk-receipt-fixture'
    const PEER = 'kk-receipt-peer'
    mkdirSync(cur, { recursive: true })
    // 课程文件：ref 开、缺省初值（= C 事故那一档配置）+ 配对 V（§2.3 的口径）
    writeFileSync(
      path.join(cur, `${KK}.jsonc`),
      JSON.stringify(
        {
          name: KK,
          kickstart_ref: true,
          warmup_iters: 0,
          mode: 'per-tick',
          paired_rotate_seed: 20260921,
        },
        null,
        2,
      ),
    )
    // 配对对端：同一把 V（机器口径的「兄弟」）+ 账本末条 run_start = 同一把 V
    writeFileSync(
      path.join(cur, `${PEER}.jsonc`),
      JSON.stringify({ name: PEER, mode: 'per-tick', paired_rotate_seed: 20260921 }, null, 2),
    )
    mkdirSync(path.join(TRAJ, PEER), { recursive: true })
    writeFileSync(
      path.join(TRAJ, PEER, 'training_log.jsonl'),
      `${JSON.stringify({ event: 'run_start', iter: 0, rotateSeed: 20260921 })}\n`,
    )
    process.env.BCITY_CURRICULA_DIR = cur
    try {
      mkdirSync(path.join(TRAJ, KK), { recursive: true })
      writeFileSync(path.join(TRAJ, KK, 'weights.json'), '{}')
      writeFileSync(
        path.join(TRAJ, KK, 'eval_log.jsonl'),
        `${[
          JSON.stringify({ event: 'eval_summary', iter: 0, winRate: 0.355, games: 400 }),
          JSON.stringify({ event: 'eval_summary', iter: 57, winRate: 0.352, games: 400 }),
        ].join('\n')}\n`,
      )
      const r = await open(KK)
      expect(r.ok).toBe(true)
      const text = r.detail!.join('\n')
      expect(text).toContain('kk 初值 1（来源：缺省 1.0 ——')
      expect(text).toContain('起点-基线对照：起点 35.2%（账本末次评估 it57')
      expect(text).toContain('★ 起点与基线只差 0.3pp')
      // §2.5：配对核对行（声明 V + 对端读数）必须在开课回执里
      expect(text).toContain('配对 rotateSeed：V=20260921')
      expect(text).toContain(`${PEER} 账本 run_start.rotateSeed=20260921 ✓ 同 V`)
    } finally {
      if (prev === undefined) delete process.env.BCITY_CURRICULA_DIR
      else process.env.BCITY_CURRICULA_DIR = prev
    }
  })
})

// ────────────────── ⑥ 备份课（tmp 已清）重开：openCourse 不受「无活体」闸拦 ──────────────────
//
// 2026-10-20 用户报障：`❌ 无活体：y26-shotmix 只有备份数据（tmp 已无该课），不能执行 openCourse`。
// 根因：`COURSE_MUTATING_ACTIONS` 把 openCourse 也当成了「活体的消费者」，可它恰恰是**唯一
// 会建出活体工作区**的动作（账本 / remote-jobs / 开课标记）。于是 tmp 被清理过、只剩备份的
// 课被死锁：越需要开课，越被「没有活体」拒绝。plan/course-metrics-persistence 明确支持同名课
// 重开（读侧 live 优先，显示当次 run；旧数据留在备份库），所以闸不能拦开课本身。
describe('备份课重开：openCourse 是活体的**创造者**，不是消费者', () => {
  // 本课是**测试自造的夹具**：课程文件与 bc 种子都落在临时目录（BCITY_CURRICULA_DIR
  // 重定向），一个字不读仓库里的真课程/真权重。
  //
  // 2026-10-20 事故：本用例原用真课 `c5-margin`，而它的 bc 种子
  // `nn-training/weights/c4-margin/c4-margin.it140.…json` 被归档进 weights 压缩包 ⇒ 开课
  // 在 `seedWeightsFromBc` 处响亮失败（409）。「备份课重开」验的是生命周期闸，不该把
  // 仓库工作目录里某份权重的去留当依赖——夹具才是它该要的东西。
  const REOPEN_COURSE = 'reopen-fixture'
  const FIXTURE_SEED = path.join(DIR, 'fixture-seed-weights.json')
  const FIXTURE_SEED_BODY = '{"fixture":"reopen"}'

  it('tmp 已清、只有备份数据 ⇒ openCourse 仍成功，并把活体工作区建回来', async () => {
    const dir = path.join(TRAJ, REOPEN_COURSE)
    const lib = process.env.BCITY_COURSE_METRICS!
    const prev = process.env.BCITY_CURRICULA_DIR
    const cur = path.join(DIR, 'curricula')
    try {
      // 课程夹具：真课程文件（过 assertCourseExists）+ bc 指向临时种子（过权重播种）。
      mkdirSync(cur, { recursive: true })
      writeFileSync(FIXTURE_SEED, FIXTURE_SEED_BODY)
      writeFileSync(
        path.join(cur, `${REOPEN_COURSE}.jsonc`),
        JSON.stringify({ name: REOPEN_COURSE, bc: FIXTURE_SEED }, null, 2),
      )
      process.env.BCITY_CURRICULA_DIR = cur

      // 造一份「上一次 run」的备份：临时账本 → 转存 → 删掉 tmp（= tmp-clean 之后的状态）。
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path.join(dir, 'training_log.jsonl'),
        `${JSON.stringify({ event: 'iteration', iter: 1, winRate: 0.5 })}\n`,
      )
      syncAll({ course: REOPEN_COURSE, budgetBytes: 0 })
      rmSync(dir, { recursive: true, force: true })
      expect(existsSync(dir)).toBe(false)

      const resp = await routeAction('openCourse', { course: REOPEN_COURSE })
      expect(resp?.status).toBe(200)
      const body = (await resp!.json()) as { ok?: boolean; message?: string }
      expect(body.ok).toBe(true)
      // 关键事实：这次动作真的把活体建回来了（不是「先 restore 再开课」的两步仪式）。
      expect(existsSync(path.join(dir, 'training_log.jsonl'))).toBe(true)
      expect(existsSync(path.join(dir, 'remote-jobs'))).toBe(true)
      // 权重播种走的是**夹具**（盘上真 bc 产物在不在都不影响本用例）。
      expect(readFileSync(path.join(dir, 'weights.json'), 'utf-8')).toBe(FIXTURE_SEED_BODY)
    } finally {
      if (prev === undefined) delete process.env.BCITY_CURRICULA_DIR
      else process.env.BCITY_CURRICULA_DIR = prev
      rmSync(dir, { recursive: true, force: true })
      rmSync(lib, { recursive: true, force: true })
      rmSync(cur, { recursive: true, force: true })
      rmSync(FIXTURE_SEED, { force: true })
    }
  })
})

// ────────────────── ⑦ 备份课（tmp 已清）不阻塞进程启停：stop 不被「无活体」闸拦 ──────────────────
//
// 2026-10-20 用户报障：`❌ 无活体：y26-dmg 只有备份数据（tmp 已无该课），不能执行 stop`。
// 根因：`COURSE_MUTATING_ACTIONS` 把**组件级** `start`/`stop` 与**课程级** `stopCourse`
// 混为一谈。trainer/hub 是共享进程（一个进程服务所有课程），课程 tmp 在不在与它无关——
// 进程启停不得被课程数据状态阻塞（与 ⑥ 的 openCourse 是同一类「闸住了不该闸的」错误）。
describe('进程与课程正交：备份课不得阻塞组件启停', () => {
  const STOP_COURSE = 'c-stop-orphan'

  it('tmp 已清、只有备份数据 ⇒ stop trainingLoop 仍成功（不是 409）', async () => {
    const dir = path.join(TRAJ, STOP_COURSE)
    const lib = process.env.BCITY_COURSE_METRICS!
    try {
      // 先造一份备份再删 tmp —— 与 tmp-clean 之后留下的状态一致。
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        path.join(dir, 'training_log.jsonl'),
        `${JSON.stringify({ event: 'iteration', iter: 1, winRate: 0.5 })}\n`,
      )
      syncAll({ course: STOP_COURSE, budgetBytes: 0 })
      rmSync(dir, { recursive: true, force: true })
      expect(existsSync(dir)).toBe(false)

      const resp = await routeAction('stop', { course: STOP_COURSE, component: 'trainingLoop' })
      expect(resp?.status).toBe(200)
      const body = (await resp!.json()) as { ok?: boolean; message?: string }
      expect(body.ok).toBe(true)
      expect(body.message ?? '').not.toContain('无活体')
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(lib, { recursive: true, force: true })
    }
  })
})

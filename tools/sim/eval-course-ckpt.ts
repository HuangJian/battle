#!/usr/bin/env bun
/**
 * eval-course-ckpt.ts — greedy evaluation of NN-policy checkpoint(s) on a
 * curriculum course's custom stages (2000+), headless.
 *
 * 架构（2026-09-19 重构；用户裁定「不要在 TS 里重新实现一套节点通信和重试」）：
 *   * **本地与分布式都由 Python 引擎跑**：`nn-training/trainer/eval_course_once.py` →
 *     `trainer.batch_eval.BatchEvalRunner`。节点门 / ping / 退避重试 / 失败连击停用 /
 *     权重下发 / wver(409) / 本机份额 / 队列尾竞速，全部是训练栈里长期实战的
 *     那一份（`common.distribution.fetch_task`、`post_weights_parallel`、`trainer/dispatch_queue.py`）。
 *     TS 侧**不再**复制任何节点通信逻辑（旧实现探测/重试/rescan/停用/本机槽位
 *     各写一份，既漂移又漏护栏，已删除）。
 *   * 本文件只做四件事：解析参数 → 写 spec → 经 `nn-py-safe.sh` 调 Python →
 *     读回 JSONL 打汇总。逐局行由 Python 写（含 Phase-0 七列 + `node` 来源列）。
 *   * 本机份额：`--dist-local N` 透传为 `policy.evalLocalSlots` 的**内存**覆盖；
 *     缺省由配置决定（`policy.evalLocalSlots` → `rl.local_slots`）。
 *   * `--policy nn-goal` 是 TS 独有的目标层实验路径（GOAL_SOURCE/GOAL_BIAS 未进
 *     agent 协议），仍走本机 worker 分片，不做分布式。
 *
 * Usage:
 *   bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/ladder-c06.jsonc \
 *       --weights it30=tmp/weights/it30.json --games 800 --seed0 405000 \
 *       --out tmp/x20-settle/backtest-c06.jsonl
 *   bun tools/sim/eval-course-ckpt.ts --course p1-onset --policy god --games 100
 *   bun tools/sim/eval-course-ckpt.ts --course p1-onset --weights a.json --dist-local 0
 *   bun tools/sim/eval-course-ckpt.ts --course p1-onset --no-dist --weights a.json  # 纯本机（Python 本机槽）
 *   bun tools/sim/eval-course-ckpt.ts --course nn-training/levels/ladder-c06.jsonc \
 *       --weights a.json --policy nn-goal --goal-source god   # 本机 worker（无分布式）
 *   bun tools/sim/eval-course-ckpt.ts --course classic35 --policy rule --games 2100 \
 *       --jobs 8 --out tmp/rule-x60.jsonl                      # Rule AI：本机常驻池
 *   bun tools/sim/eval-course-ckpt.ts --course classic35 --policy god --local-pool \
 *       --games 2100 --jobs 8 --out tmp/god-x60.jsonl          # God AI：同一池口径对照
 *
 * Output: one JSON row per game (JSONL) to --out; human summary to stderr.
 * 运行目录（spec / Python 账本 eval_log.jsonl / 本机局 workdir）= `<out>.run/`。
 *
 * 执行方式：**默认 AOT**——由根目录 bunfig.toml 的顶层 preload 拦截后经文
 * `tools/aot-run.ts` 编译执行（缓存键含 src/tools 指纹，改码即重编）；
 * `NO_AOT=1` 可强制走 JIT（对比/调试用）。JIT 与 AOT 输出逐字节一致。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs'
import { dirname } from 'path'
import { spawnSync } from 'node:child_process'
import { splitRoundRobin, defaultWorkerCount, WorkerPool } from '../lib/worker-pool'
import { flag } from '../lib/cli'
import { consumesTargetMode, courseIntentTarget, evalSpecFingerprint } from './eval-spec'
import { computeCodeHash } from '../../sampler/codehash-files'
import { requestNodeUpgrades, resolveUpgradeBranch, upgradeLogLines } from '../lib/node-upgrade'
import { configLocalSlots, pickDistLocal, type LocalSlotsFromConfig } from '../lib/dist-node-gate'
import { repoRootFromModule } from '../lib/repo-root'
import type { EvalCourseRow, EvalCourseWorkerPayload, EvalJob } from './eval-course-ckpt-worker'
import type { OptionTelemetry } from '../../src/nn/hier-option-executor'

const REPO_ROOT_WORKER = new URL('./eval-course-ckpt-worker.ts', import.meta.url).href
const REPO_ROOT = repoRootFromModule(import.meta.dir, 2)

const CURRICULA_DIR = 'nn-training/curricula'
const DEFAULT_DIST_CFG = 'nn-training/rl-config.json'
/** 仓根（升级子进程 cwd 与 nn-py-safe.sh 的相对路径解析都用它）。 */
const PY_ENTRY = 'nn-training/trainer/eval_course_once.py'
const PY_SAFE = 'tools/githook/nn-py-safe.sh'

/**
 * 统一 eval 入口支持的 policy（与 `export-eval-game.ts::KNOWN_EVAL_POLICIES` 同源）。
 * 2026-11-29 用户裁定「删掉 m1-eval.ts，所有 eval 走本工具」：原先本工具只认
 * nn/god/nn-goal/hier-option，goal / goal-god / intent-exec 只能走 m1-eval ⇒
 * 那条路带 `--workers 8` 本机无界并发，实测把 Bun 撑到 37.7GB 触发整机 OOM。
 * 统一后 policy 白名单下沉到这一处，底层执行器只认这 7 个（fail-closed）。
 */
export const EVAL_POLICIES = [
  'nn',
  'nn-goal',
  'god',
  'goal',
  'goal-god',
  'intent-exec',
  'hier-option',
  // E1 天花板探针（2026-12-03 接回统一入口；原先只能走已删的 m1-eval）：
  // oracle 选意图 + 白名单委派，`--oracle-no-filter` 是同路径的「不委派」诊断臂。
  'intent-oracle',
  // Rule AI（2026-12-12）：规则目标层 + 执行器，整局面板同口径。与 nn-goal 一样是
  // TS 独有路径（未进 agent 协议），且**固定走本机常驻 bun worker 池**（见 main 的分支）。
  'rule',
] as const
export type EvalPolicy = (typeof EVAL_POLICIES)[number]
/** 无需权重文件的 policy（God 规则教师 / Rule AI / goal+God 导航的基线臂）。 */
export const NO_WEIGHT_POLICIES: ReadonlySet<string> = new Set(['god', 'rule'])

interface CourseJson {
  stages?: Array<Record<string, unknown> & { name?: string }>
  /** 训练侧 target 规则（`nearest`/`defense`）：显式键才作为 eval 的推导来源。 */
  intent_target?: string
  /** 关卡引用（`nn-training/levels/<name>.jsonc`）：stages/difficulty/player 由关卡文件注入。 */
  level?: string
  difficulty?: string
  max_ticks?: number
  player?: { lives?: number; level?: number }
}

/** 关卡文件路径（与 Python `biz.course_resolve.resolve_level` 同口径）。 */
function resolveLevelPath(nameOrPath: string): string {
  if (nameOrPath.endsWith('.jsonc') || nameOrPath.endsWith('.json')) return nameOrPath
  return `nn-training/levels/${nameOrPath}.jsonc`
}

/** 课程/关卡文件里的 stages（level 引用时读关卡文件；空 = 调用方响亮拒）。 */
export function courseStagesOf(course: CourseJson): CourseJson['stages'] {
  if (Array.isArray(course.stages) && course.stages.length > 0) return course.stages
  if (typeof course.level === 'string' && course.level.trim()) {
    const lv = parseCourseJsonc(readFileSync(resolveLevelPath(course.level), 'utf8')) as CourseJson
    if (Array.isArray(lv.stages) && lv.stages.length > 0) return lv.stages
  }
  return []
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

/** All --weights values (repeatable). */
function argAll(name: string): string[] {
  const out: string[] = []
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === `--${name}` && i + 1 < process.argv.length)
      out.push(process.argv[i + 1])
  }
  return out
}

/**
 * 解析一个 `--weights` 值：支持可选 `label=path` 形式（I4 晋级门 runner 用它对腿
 * 命名），缺省 label = 路径文件名（既有裸路径调用逐字不变）。label 侧不得含路径
 * 分隔符，避免把文件名里带 `=` 的裸路径误拆。
 */
export function parseWeightSpec(spec: string): { path: string; label: string } {
  const eq = spec.indexOf('=')
  if (eq > 0) {
    const label = spec.slice(0, eq)
    const p = spec.slice(eq + 1)
    if (p && !label.includes('/') && !label.includes('\\')) return { path: p, label }
  }
  return { path: spec, label: spec.split(/[\\/]/).pop() ?? spec }
}

/**
 * 去尾逗号（`,]` / `,}`，含跨行）：逐字符扫描，字符串内原样保留（转义感知）。
 * 背景：Python 侧 common/jsonc.py 容忍尾逗号，课程文件（c6-pickup 起）普遍带尾逗号
 * （bun fmt `trailingComma: all` 还会主动加）；本函数让 TS 侧与 Python 同口径，
 * 否则探针读课程文件直接崩（2026-09-12 实测）。只删 `]`/`}` 前的逗号，中部逗号不动。
 */
export function stripTrailingCommas(text: string): string {
  let out = ''
  let i = 0
  let inStr = false
  while (i < text.length) {
    const c = text[i]
    if (inStr) {
      out += c
      if (c === '\\') {
        out += text[i + 1] ?? ''
        i += 2
        continue
      }
      if (c === '"') inStr = false
      i++
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
      i++
      continue
    }
    if (c === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j] ?? '')) j++
      const n = text[j] ?? ''
      if (n === ']' || n === '}') {
        i++
        continue
      }
    }
    out += c
    i++
  }
  return out
}

/** 课程文件完整管线：去注释 → 去尾逗号 → JSON.parse 可直读。 */
export function parseCourseJsonc(text: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsonc(text)))
}

/** Strip // and block comments from JSONC, respecting strings (course files). */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  let inStr = false
  while (i < text.length) {
    const c = text[i]
    const n = text[i + 1]
    if (inStr) {
      out += c
      if (c === '\\') {
        out += text[i + 1] ?? ''
        i += 2
        continue
      }
      if (c === '"') inStr = false
      i++
      continue
    }
    if (c === '"') {
      inStr = true
      out += c
      i++
      continue
    }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

function resolveCourse(nameOrPath: string): string {
  if (nameOrPath.endsWith('.jsonc') || nameOrPath.endsWith('.json')) return nameOrPath
  return `${CURRICULA_DIR}/${nameOrPath}.jsonc`
}

function parseRangeInt(spec: string | undefined, fallback: number): number {
  if (spec === undefined) return fallback
  const n = parseInt(spec, 10)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** Python 入口的 spec（写盘交给 `trainer/eval_course_once.py --spec`，避免 argv 引号地狱）。 */
export interface CourseOnceSpec {
  course: string
  weights: Array<{ label: string; path: string }>
  games: number
  seed0: number
  policy: EvalPolicy
  iterId: string
  runDir: string
  out: string
  noNodes: boolean
  localSlots?: number
  distCfgPath?: string
  windowSec?: number
  /** R2 事件 rung：True ⇒ 本批走事件门（均匀 K ∪ threat-ONSET + Δt≥3）；缺席 = 老行为。 */
  decisionEvents?: boolean
  /** 决策周期 K（plan/k5-rhythm.plan.md）：缺席/10 = 老行为；K5 臂终判必须显式传 5
   *  （训练/评估同节奏——否则拿 10 拍 hold 评一个按 5 拍训练的 policy）。 */
  decisionK?: number
  /** Hybrid opening：True ⇒ 每局 eval 都套 OpeningController（部署口径）。缺席 = bare。 */
  openingConnect?: boolean
  /** intent 执行器 target 规则（2026-11-29）：仅 policy=hier-option；缺席/nearest = 旧行为。 */
  targetMode?: 'nearest' | 'defense'
  /** 解析后的 target 真值（含从课程推导）：只作日志/账本，不进 URL/argv。 */
  evalTargetMode?: 'nearest' | 'defense'
  /** 生效规格指纹（P-A，2026-12-03）：决定行为的旋钮的规范化字符串。 */
  evalSpec?: string
  /** option 承诺时长（2026-12-03，仅 option 线）：省略 = 执行器默认 30。 */
  replanTicks?: number
  /** E1 诊断臂（仅 policy=intent-oracle）：true ⇒ 不提交白名单（exec 跑全链）。 */
  oracleNoFilter?: boolean
  /** E1 固定意图诊断臂（仅 policy=intent-oracle）：'' = 用 oracle 选择。 */
  oracleFixedIntent?: string
  /** option 纯委托诊断臂（仅 policy=hier-option）：true ⇒ targetKind 恒 none。 */
  optionDelegate?: boolean
  /** option 条件强制槽诊断臂（仅 policy=hier-option）：`<when>:<slot>`。 */
  forceSlotWhen?: string
  /** option 条件强制意图诊断臂（仅 policy=hier-option）：`<when>:<INTENT>`。 */
  forceIntentWhen?: string
  /** `race-gated` 的累计受压门（P′-6.3）：>0 才写 spec（缺省 spec 逐字节不变）。 */
  pressureGate?: number
  /** `race-gated` 的预热窗口数（0 = 不预热）。 */
  pressureWarmup?: number
  /** 击杀轨迹诊断：每 500 拍记 killCount。 */
  killTrace?: boolean
  /** opening 全局臂：已连通的关也接管（缺省条件接管）。 */
  openingAll?: boolean
  /** opening 方案 C：只接管移动，开火由基座策略决定。 */
  openingMoveOnly?: boolean
  /** opening 方案 A：只在玩家连续 N 拍零位移时接管（0 = 关）。 */
  openingStuck?: number
}

export function buildSpec(o: {
  course: string
  weights: Array<{ label: string; path: string }>
  games: number
  seed0: number
  policy: EvalPolicy
  iterId: string
  runDir: string
  out: string
  noNodes: boolean
  localSlots?: number
  distCfgPath?: string
  windowSec?: number
  decisionEvents?: boolean
  decisionK?: number
  openingConnect?: boolean
  targetMode?: 'nearest' | 'defense'
  evalTargetMode?: 'nearest' | 'defense'
  replanTicks?: number
  oracleNoFilter?: boolean
  oracleFixedIntent?: string
  optionDelegate?: boolean
  forceSlotWhen?: string
  forceIntentWhen?: string
  pressureGate?: number
  pressureWarmup?: number
  killTrace?: boolean
  openingAll?: boolean
  openingMoveOnly?: boolean
  openingStuck?: number
}): CourseOnceSpec {
  const spec: CourseOnceSpec = {
    course: o.course,
    weights: o.weights,
    games: o.games,
    seed0: o.seed0,
    policy: o.policy,
    iterId: o.iterId,
    runDir: o.runDir,
    out: o.out,
    noNodes: o.noNodes,
  }
  if (o.localSlots !== undefined) spec.localSlots = o.localSlots
  if (o.distCfgPath) spec.distCfgPath = o.distCfgPath
  if (o.windowSec !== undefined) spec.windowSec = o.windowSec
  if (o.decisionEvents) spec.decisionEvents = true
  // 决策周期 K：仅非默认值写进 spec（缺席/10 = 老行为，spec 逐字节不变）。
  if (o.decisionK !== undefined && o.decisionK !== 10) spec.decisionK = o.decisionK
  if (o.openingConnect) spec.openingConnect = true
  // target 规则：只有 defense 写进 spec（nearest 是缺省旧行为，**线上** spec 逐字节不变）。
  if (o.targetMode === 'defense') spec.targetMode = 'defense'
  // 生效规格（2026-12-03）：`targetMode` 是线上旋钮；`evalTargetMode` 是解析后的真值
  // （显式 flag 或从课程 `intent_target` 推导），只进日志/账本，避免给缺省路径
  // 平白加 `:tmnearest` 任务键。
  const evalTargetMode: 'nearest' | 'defense' =
    o.evalTargetMode ?? (o.targetMode === 'defense' ? 'defense' : 'nearest')
  if (consumesTargetMode(o.policy)) spec.evalTargetMode = evalTargetMode
  spec.evalSpec = evalSpecFingerprint({
    policy: o.policy,
    targetMode: evalTargetMode,
    replanTicks: o.replanTicks,
    decisionEvents: o.decisionEvents,
    decisionK: o.decisionK,
    openingConnect: o.openingConnect,
    openingAll: o.openingAll,
    openingMoveOnly: o.openingMoveOnly,
    openingStuck: o.openingStuck,
    pressureGate: o.pressureGate,
    pressureWarmup: o.pressureWarmup,
    optionDelegate: o.optionDelegate,
    forceSlotWhen: o.forceSlotWhen,
    forceIntentWhen: o.forceIntentWhen,
    oracleNoFilter: o.oracleNoFilter,
    oracleFixedIntent: o.oracleFixedIntent,
    killTrace: o.killTrace,
  })
  // option 承诺时长：只有非默认值写进 spec（省略 = 执行器默认 30，spec 逐字节不变）。
  if (o.replanTicks !== undefined && o.replanTicks > 0) spec.replanTicks = o.replanTicks
  // E1 诊断臂：只有 true 写进 spec（缺省默认臂，spec 逐字节不变）。
  if (o.oracleNoFilter) spec.oracleNoFilter = true
  if (o.oracleFixedIntent) spec.oracleFixedIntent = o.oracleFixedIntent
  if (o.optionDelegate) spec.optionDelegate = true
  if (o.forceSlotWhen) spec.forceSlotWhen = o.forceSlotWhen
  if (o.forceIntentWhen) spec.forceIntentWhen = o.forceIntentWhen
  if (o.pressureGate !== undefined && o.pressureGate > 0) spec.pressureGate = o.pressureGate
  if (o.pressureWarmup !== undefined && o.pressureWarmup > 0) spec.pressureWarmup = o.pressureWarmup
  if (o.killTrace) spec.killTrace = true
  if (o.openingAll) spec.openingAll = true
  if (o.openingMoveOnly) spec.openingMoveOnly = true
  if (o.openingStuck !== undefined && o.openingStuck > 0) spec.openingStuck = o.openingStuck
  return spec
}

interface LabelAgg {
  label: string
  games: number
  wins: number
  cleared: number
  /** 单关训练场景下 `win`(stage_clear) 与 `cleared`(歼灭) 等价，统一算「过关」。
   *  敌人全灭后若场上还有道具，游戏进 BONUS TIME 窗口（≈600 tick）才 stage_clear，
   *  而 max_ticks 可能在窗口结束前截断 ⇒ outcome=max_ticks 但实际已歼灭。
   *  （2026-09-12 用户裁定：单关场景不区分二者；道具跨关累积的增益只在多关训练时才存在。） */
  passed: number
  outcomes: Record<string, number>
  kills: number
  enemyHits: number
  playerHits: number
  playerDamageTaken: number
  playerShots: number
  ticks: number
  /** metrics v8 危险暴露：累计 tick / 开局窗承伤（可选字段，远端旧行的 `0` 不计入
   *  `clean600` 分母——分母只数“字段存在”的局，不伪造缺失值）。 */
  dangerTicks: number
  threatTicks: number
  dmgFirst600: number
  /** metrics v9：命中方位（back/side/frontHitsExempt/far + geoFallback）与穿越税观测族
   *  （onLane 四列）的逐 label 求和；`onLaneHoldFireTicks` 是架枪直读（反证门）。 */
  backHits: number
  sideHits: number
  frontHitsExempt: number
  farHits: number
  geoFallback: number
  onLaneTicks: number
  onLaneExemptTicks: number
  onLaneMoveTicks: number
  onLaneHoldFireTicks: number
  /** metrics v10 差距四族 15 列的逐 label 求和（可选字段；旧行缺席按 0 计）。 */
  stopTicks: number
  fireHeldTicks: number
  idleTicks: number
  nearEnemy4Ticks: number
  damageBursts: number
  maxDamage120: number
  damageWhileLow: number
  encl1Ticks: number
  encl2Ticks: number
  encl3pTicks: number
  enclMax: number
  /** aim-dodge-levers 8 列的逐 label 求和（可选字段；旧行缺席按 0 计）。 */
  aimHits: number
  aimHitDistSum: number
  aimBricks: number
  aimIgnited: number
  aimMisses: number
  hurtWeight: number
  enclWeightTicks: number
  cornerWeightTicks: number
  /**
   * metrics v11（idx74–75）逐 label 求和。行侧字段是**可选**（mixed-version 窗口期旧行整键
   * 缺席），但本聚合对象是构造时就填零的必填字段。
   * `v11Known` = 有 v11 键的局数（均值分母，与 `dmg600Known` 同规：缺席整局不入分母，
   * 不把未知读成 0 去稀释均值 —— R15 / 同 `clean600%` 旧坑）。
   */
  nearSqSum: number
  postHitLaneTicks: number
  v11Known: number
  /** 有 `dmgFirst600` 字段的局数（clean600 的分母）。 */
  dmg600Known: number
  /** `dmgFirst600 === 0` 的局数（「前 600 tick 零承伤」，plan §1 T2）。 */
  clean600: number
  /** 可选均值列的 known 分母（P1-3：与 `v11KnownDelta` 同规——缺键整局不入分母）；
   *  `0` ⇒ 显示 `N/A`，绝不把「旧 bundle 没有这一列」读成 0.00。 */
  known: Record<string, number>
}

/**
 * 逐局可选均值列（v8–v10 + aim-dodge）：求和 + **known 计数**分母。
 *
 * 为什么不能除 `games`：mixed-version 窗口期旧 bundle 的行整键缺席，除局数会把
 * 「没有读数」稀释成 0.00（2026-11-08 评审 P1-3；同 `v11KnownDelta` 的 R15 口径）。
 * `v11` 两列**不在**本表：它们的见证键契约是 `v11KnownDelta` 的 `nearSqSum`。
 */
const KNOWN_MEAN_KEYS = [
  'dangerTicks',
  'threatTicks',
  'dmgFirst600',
  'backHits',
  'sideHits',
  'frontHitsExempt',
  'farHits',
  'geoFallback',
  'onLaneTicks',
  'onLaneExemptTicks',
  'onLaneMoveTicks',
  'onLaneHoldFireTicks',
  'stopTicks',
  'fireHeldTicks',
  'idleTicks',
  'nearEnemy4Ticks',
  'damageBursts',
  'maxDamage120',
  'damageWhileLow',
  'encl1Ticks',
  'encl2Ticks',
  'encl3pTicks',
  'enclMax',
  'aimHits',
  'aimHitDistSum',
  'aimBricks',
  'aimIgnited',
  'aimMisses',
  'hurtWeight',
  'enclWeightTicks',
  'cornerWeightTicks',
] as const

type MeanKey = (typeof KNOWN_MEAN_KEYS)[number]

/** 可选均值列的可判定均值：`0` 局有键 ⇒ `null`（显示 `N/A`），不把缺席读成 0。 */

function aggMeanSum(a: LabelAgg, k: MeanKey): number {
  switch (k) {
    case 'dangerTicks':
      return a.dangerTicks
    case 'threatTicks':
      return a.threatTicks
    case 'dmgFirst600':
      return a.dmgFirst600
    case 'backHits':
      return a.backHits
    case 'sideHits':
      return a.sideHits
    case 'frontHitsExempt':
      return a.frontHitsExempt
    case 'farHits':
      return a.farHits
    case 'geoFallback':
      return a.geoFallback
    case 'onLaneTicks':
      return a.onLaneTicks
    case 'onLaneExemptTicks':
      return a.onLaneExemptTicks
    case 'onLaneMoveTicks':
      return a.onLaneMoveTicks
    case 'onLaneHoldFireTicks':
      return a.onLaneHoldFireTicks
    case 'stopTicks':
      return a.stopTicks
    case 'fireHeldTicks':
      return a.fireHeldTicks
    case 'idleTicks':
      return a.idleTicks
    case 'nearEnemy4Ticks':
      return a.nearEnemy4Ticks
    case 'damageBursts':
      return a.damageBursts
    case 'maxDamage120':
      return a.maxDamage120
    case 'damageWhileLow':
      return a.damageWhileLow
    case 'encl1Ticks':
      return a.encl1Ticks
    case 'encl2Ticks':
      return a.encl2Ticks
    case 'encl3pTicks':
      return a.encl3pTicks
    case 'enclMax':
      return a.enclMax
    case 'aimHits':
      return a.aimHits
    case 'aimHitDistSum':
      return a.aimHitDistSum
    case 'aimBricks':
      return a.aimBricks
    case 'aimIgnited':
      return a.aimIgnited
    case 'aimMisses':
      return a.aimMisses
    case 'hurtWeight':
      return a.hurtWeight
    case 'enclWeightTicks':
      return a.enclWeightTicks
    case 'cornerWeightTicks':
      return a.cornerWeightTicks
  }
}

function addAggMean(a: LabelAgg, k: MeanKey, v: number): void {
  switch (k) {
    case 'dangerTicks':
      a.dangerTicks += v
      return
    case 'threatTicks':
      a.threatTicks += v
      return
    case 'dmgFirst600':
      a.dmgFirst600 += v
      return
    case 'backHits':
      a.backHits += v
      return
    case 'sideHits':
      a.sideHits += v
      return
    case 'frontHitsExempt':
      a.frontHitsExempt += v
      return
    case 'farHits':
      a.farHits += v
      return
    case 'geoFallback':
      a.geoFallback += v
      return
    case 'onLaneTicks':
      a.onLaneTicks += v
      return
    case 'onLaneExemptTicks':
      a.onLaneExemptTicks += v
      return
    case 'onLaneMoveTicks':
      a.onLaneMoveTicks += v
      return
    case 'onLaneHoldFireTicks':
      a.onLaneHoldFireTicks += v
      return
    case 'stopTicks':
      a.stopTicks += v
      return
    case 'fireHeldTicks':
      a.fireHeldTicks += v
      return
    case 'idleTicks':
      a.idleTicks += v
      return
    case 'nearEnemy4Ticks':
      a.nearEnemy4Ticks += v
      return
    case 'damageBursts':
      a.damageBursts += v
      return
    case 'maxDamage120':
      a.maxDamage120 += v
      return
    case 'damageWhileLow':
      a.damageWhileLow += v
      return
    case 'encl1Ticks':
      a.encl1Ticks += v
      return
    case 'encl2Ticks':
      a.encl2Ticks += v
      return
    case 'encl3pTicks':
      a.encl3pTicks += v
      return
    case 'enclMax':
      a.enclMax += v
      return
    case 'aimHits':
      a.aimHits += v
      return
    case 'aimHitDistSum':
      a.aimHitDistSum += v
      return
    case 'aimBricks':
      a.aimBricks += v
      return
    case 'aimIgnited':
      a.aimIgnited += v
      return
    case 'aimMisses':
      a.aimMisses += v
      return
    case 'hurtWeight':
      a.hurtWeight += v
      return
    case 'enclWeightTicks':
      a.enclWeightTicks += v
      return
    case 'cornerWeightTicks':
      a.cornerWeightTicks += v
      return
  }
}

export function meanKnown(sum: number, known: number): number | null {
  return known > 0 ? sum / known : null
}

function addKnownMeans(a: LabelAgg, r: EvalCourseRow): void {
  for (const k of KNOWN_MEAN_KEYS) {
    const v = r[k]
    if (typeof v === 'number' && Number.isFinite(v)) {
      addAggMean(a, k, v)
      a.known[k] = (a.known[k] ?? 0) + 1
    }
  }
}

/**
 * metrics v11（idx74–75）的 **known 计数契约**（plan §3.3.5 / R15）：
 * **以 `nearSqSum` 为见证键**——缺键整局不入分母（不把未知读成 0 去稀释均值，与
 * `dmg600Known` 同规，同 `clean600%` 旧坑）。两列是同一 shard 格式单位（一个导出器一次
 * 写全），故一个见证键就够；`postHitLaneTicks` 缺席（不该发生）按 0 计但已计 known。
 *
 * 抽成导出纯函数的唯一理由：让 mixed-version 分母成为**可测契约**（plan §3.5 新②）。
 */
export function v11KnownDelta(r: { nearSqSum?: number; postHitLaneTicks?: number }): {
  known: 0 | 1
  nearSqSum: number
  postHitLaneTicks: number
} {
  if (r.nearSqSum === undefined) return { known: 0, nearSqSum: 0, postHitLaneTicks: 0 }
  return { known: 1, nearSqSum: r.nearSqSum, postHitLaneTicks: r.postHitLaneTicks ?? 0 }
}

function summarize(
  rows: EvalCourseRow[],
  outPath: string | undefined,
  t0: number,
  /** 本批是否开了分布式（`--no-dist`/无配置 = false）。仅当开了却 0 远端参与才告警——
   *  显式本机跑不是降级，不该发 WARN。 */
  distEnabled = false,
): void {
  const agg = new Map<string, LabelAgg>()
  for (const r of rows) {
    let a = agg.get(r.label)
    if (!a) {
      a = {
        label: r.label,
        games: 0,
        wins: 0,
        cleared: 0,
        passed: 0,
        outcomes: {},
        kills: 0,
        enemyHits: 0,
        playerHits: 0,
        playerDamageTaken: 0,
        playerShots: 0,
        ticks: 0,
        dangerTicks: 0,
        threatTicks: 0,
        dmgFirst600: 0,
        backHits: 0,
        sideHits: 0,
        frontHitsExempt: 0,
        farHits: 0,
        geoFallback: 0,
        onLaneTicks: 0,
        onLaneExemptTicks: 0,
        onLaneMoveTicks: 0,
        onLaneHoldFireTicks: 0,
        stopTicks: 0,
        fireHeldTicks: 0,
        idleTicks: 0,
        nearEnemy4Ticks: 0,
        damageBursts: 0,
        maxDamage120: 0,
        damageWhileLow: 0,
        encl1Ticks: 0,
        encl2Ticks: 0,
        encl3pTicks: 0,
        enclMax: 0,
        aimHits: 0,
        aimHitDistSum: 0,
        aimBricks: 0,
        aimIgnited: 0,
        aimMisses: 0,
        hurtWeight: 0,
        enclWeightTicks: 0,
        cornerWeightTicks: 0,
        // metrics v11（idx74–75；known 计数：分母只数有键的局，R15）。
        nearSqSum: 0,
        postHitLaneTicks: 0,
        v11Known: 0,
        dmg600Known: 0,
        clean600: 0,
        known: {},
      }
      agg.set(r.label, a)
    }
    a.games++
    if (r.win) a.wins++
    if (r.cleared) a.cleared++
    if (r.win || r.cleared) a.passed++
    a.outcomes[r.outcome] = (a.outcomes[r.outcome] ?? 0) + 1
    a.kills += r.kills
    a.enemyHits += r.enemyHits
    a.playerHits += r.playerHits
    a.playerDamageTaken += r.playerDamageTaken
    a.playerShots += r.playerShots
    a.ticks += r.ticks
    // metrics v8–v10 + aim-dodge（可选字段）：求和 + known 分母（见 KNOWN_MEAN_KEYS）。
    addKnownMeans(a, r)
    // metrics v11（idx74–75）：**known 计数**（契约见 `v11KnownDelta`）。
    const v11 = v11KnownDelta(r)
    a.v11Known += v11.known
    a.nearSqSum += v11.nearSqSum
    a.postHitLaneTicks += v11.postHitLaneTicks
    if (r.dmgFirst600 !== undefined) {
      a.dmg600Known++
      if (r.dmgFirst600 === 0) a.clean600++
    }
  }
  const el = ((Date.now() - t0) / 1000).toFixed(1)
  process.stderr.write(
    `\n[eval-course-ckpt] ${rows.length} games in ${el}s (${(rows.length / Number(el) || 0).toFixed(1)} games/s)\n`,
  )
  process.stderr.write(
    `${'label'.padEnd(28)} pass   kills  hit(敌) beHit(玩家) dmg     shots  avgTicks  max_ticks gameover` +
      ` dmg600  thrTk  dngTk  clean600\n`,
  )
  for (const a of agg.values()) {
    // 可选均值列统一走 known 分母（缺键 ⇒ `N/A`）；主表里的 kills/hits 等是**求和**，不受影响。
    const f = (k: MeanKey, digits = 2): string => {
      const v = meanKnown(aggMeanSum(a, k), a.known[k] ?? 0)
      return v === null ? 'N/A' : v.toFixed(digits)
    }
    process.stderr.write(
      `${a.label.padEnd(28)} ${`${a.passed}/${a.games}`.padEnd(6)} ${String(a.kills).padEnd(6)} ` +
        `${String(a.enemyHits).padEnd(7)} ${String(a.playerHits).padEnd(10)} ` +
        `${String(a.playerDamageTaken).padEnd(7)} ${String(a.playerShots).padEnd(6)} ` +
        `${Math.round(a.ticks / Math.max(1, a.games))
          .toString()
          .padEnd(9)} ` +
        `${String(a.outcomes['max_ticks'] ?? 0).padEnd(9)} ${a.outcomes['gameover'] ?? 0} ` +
        // metrics v8 危险暴露（plan/x20-dodge-avoidance §3 探针表）：均值 + 开局干净局占比。
        `${f('dmgFirst600', 0).padEnd(7)} ${f('threatTicks', 0).padEnd(7)} ${f(
          'dangerTicks',
          0,
        ).padEnd(7)} ${`${a.clean600}/${a.dmg600Known}`}\n`,
    )
    // metrics v9（plan/geo-threat-instrumentation.plan.md §3）：命中方位 + 穿越税观测族。
    // 逐局均值（per = 局数）；far/geoFallback 是**监视列**（不定价），hold 是架枪直读。
    process.stderr.write(
      `${''.padEnd(28)}   ↳ v9 back ${f('backHits')} side ${f('sideHits')}` +
        ` fExempt ${f('frontHitsExempt')} far ${f('farHits')}` +
        ` geofb ${f('geoFallback')} | onLane ${f('onLaneTicks', 1)}` +
        ` exempt ${f('onLaneExemptTicks', 1)} move ${f('onLaneMoveTicks', 1)}` +
        ` holdFire ${f('onLaneHoldFireTicks')}\n`,
    )
    // metrics v10（plan/metrics-v10-gap-columns.plan.md §1）：差距四族逐局均值。
    // 输入级 3 列 + 距离 + 伤害成簇 3 列 + 被包围族 7 列；包围族带豁免对照组（净价先看差）。
    process.stderr.write(
      `${''.padEnd(28)}   ↳ v10 stop ${f('stopTicks', 1)} idle ${f('idleTicks', 1)}` +
        ` fireHeld ${f('fireHeldTicks', 1)} near4 ${f('nearEnemy4Ticks', 1)}` +
        ` bursts ${f('damageBursts')} max120 ${f('maxDamage120', 1)}` +
        ` dmgLow ${f('damageWhileLow', 1)} |` +
        ` encl ${f('encl1Ticks', 1)}/${f('encl2Ticks', 1)}/${f('encl3pTicks', 1)}` +
        ` max ${f('enclMax')}\n`,
    )
    // aim-dodge-levers（plan/aim-dodge-levers.plan.md §4）：开火结果族 + 承伤/暴露杠杆逐局均值。
    process.stderr.write(
      `${''.padEnd(28)}   ↳ ad  hits ${f('aimHits')} dist ${f('aimHitDistSum')}` +
        ` brick ${f('aimBricks')} ign ${f('aimIgnited')} miss ${f('aimMisses')}` +
        ` | hurt ${f('hurtWeight')} enclW ${f('enclWeightTicks', 1)}` +
        ` cornerW ${f('cornerWeightTicks', 1)}\n`,
    )
    // metrics v11（plan/metrics-v11-hotlane.plan.md §2）：热线族两列逐局均值。
    // 分母 = `v11Known`（有 v11 键的局），mixed-version 窗口期不会静默稀释（R15）。
    const nearSq = meanKnown(a.nearSqSum, a.v11Known)
    const hotLane = meanKnown(a.postHitLaneTicks, a.v11Known)
    process.stderr.write(
      `${''.padEnd(28)}   ↳ v11 nearSq ${nearSq === null ? 'N/A' : nearSq.toFixed(2)}` +
        ` hotLane ${hotLane === null ? 'N/A' : hotLane.toFixed(1)}` +
        ` (known ${a.v11Known}/${a.games})\n`,
    )
  }
  // 参与度账（provenance）：**谁跑的必须自证**。只打汇总表会让“熔断/满负荷静默降本地”
  // 看起来像分布式跑（2026-09-19 实测：x20-powered it0 探针 200 局全落本地，日志只有
  // 十几行 requeued）。行里的 `node` 列是同一份账的落盘形态，此处按工具口径再算一遍。
  const bySource: Record<string, number> = {}
  for (const r of rows) {
    const k = r.node ?? 'unknown'
    bySource[k] = (bySource[k] ?? 0) + 1
  }
  const remote = Object.entries(bySource)
    .filter(([k]) => k !== 'local')
    .reduce((s, [, v]) => s + v, 0)
  const localCount = bySource['local'] ?? 0
  const srcText =
    Object.entries(bySource)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ') || 'none'
  process.stderr.write(
    `[eval-course-ckpt] provenance: ${srcText}（共 ${rows.length} 局：远端 ${remote} / 本地 ${localCount}）\n`,
  )
  if (distEnabled && remote === 0 && rows.length > 0 && localCount > 0)
    process.stderr.write(
      `[eval-course-ckpt] ⚠ WARN 远端 0 参与 —— 本批全由本机跑（逐局口径不变，但墙钟慢约 10x）：` +
        `先 ping 各节点 / 确认集群未被训练作业占满\n`,
    )
  // option 线诊断（阶段 0 筛查的准入读数：IB/HOLD 窗口是否足够支撑 target 规则比较）。
  const tele = sumOptionTelemetry(rows)
  if (tele && tele.replans > 0) {
    process.stderr.write(
      `[eval-course-ckpt] option telemetry: replans=${tele.replans} threatened=${tele.threatened}` +
        ` slotWindows=[${tele.slotWindows.join(',')}]` +
        ` enemyTargetWindows=${tele.enemyTargetWindows} targetLost=${tele.targetLost}\n`,
    )
  }
  process.stderr.write(
    // `pass` = win ∪ cleared（单关场景二者等价，见 LabelAgg.passed 注释）；
    // win/cleared 的原始计数仍逐局落在 JSONL 里，需要细分时可离线重算。
    `[eval-course-ckpt] pass rate (= win ∪ cleared) per checkpoint above; ` +
      `full JSONL ${outPath ? `-> ${outPath}` : 'on stdout'}\n`,
  )
}

/** 逐局行读回（Python 已按 id 排序写好；此处只解析 + 打汇总）。 */
function readRows(outPath: string): EvalCourseRow[] {
  const text = readFileSync(outPath, 'utf8').trim()
  if (!text) return []
  return text.split('\n').map((l) => JSON.parse(l) as EvalCourseRow)
}

/** `--ids` / `--ids-file`：只跑指定 game id（保持原始 id→stage/seed 映射；翻转局调试用）。 */
function parseIdSet(): Set<number> | null {
  const parts: string[] = []
  const csv = arg('ids')
  if (csv !== undefined) parts.push(csv)
  const idsFile = arg('ids-file')
  if (idsFile) {
    if (!existsSync(idsFile)) {
      console.error(`[eval-course-ckpt] --ids-file 不存在: ${idsFile}`)
      process.exit(2)
    }
    parts.push(readFileSync(idsFile, 'utf8'))
  }
  if (parts.length === 0) return null
  const set = new Set<number>()
  for (const tok of parts.join(',').split(/[\s,]+/)) {
    if (!tok) continue
    const n = Number(tok)
    if (!Number.isInteger(n) || n < 0) {
      console.error(`[eval-course-ckpt] 非法 game id '${tok}'（必须是非负整数）`)
      process.exit(2)
    }
    set.add(n)
  }
  if (set.size === 0) {
    console.error('[eval-course-ckpt] --ids/--ids-file 为空')
    process.exit(2)
  }
  return set
}

/** `--reuse-jsonl`：读取已跑行，按 id 跳过重跑并合并进最终输出（全池复用翻转局结果）。 */
function loadReuseRows(
  path: string,
  games: number,
  seed0: number,
  stagesLen: number,
  expectedLabel: string,
): Map<number, EvalCourseRow> {
  if (!existsSync(path)) {
    console.error(`[eval-course-ckpt] --reuse-jsonl 不存在: ${path}`)
    process.exit(2)
  }
  // rule-pool-debug rerun 会写同路径 .meta.json 记录代码指纹；变了说明缓存过期，拒绝静默复用。
  const metaPath = `${path}.meta.json`
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { codeHash?: string }
      if (meta.codeHash && meta.codeHash !== computeCodeHash()) {
        console.error(
          `[eval-course-ckpt] --reuse-jsonl 已过期（codeHash 不匹配）：${path} — 请先重跑翻转局缓存`,
        )
        process.exit(1)
      }
    } catch (e) {
      if (e instanceof SyntaxError) {
        console.error(`[eval-course-ckpt] --reuse-jsonl 元数据损坏: ${metaPath}`)
        process.exit(2)
      }
      throw e
    }
  }
  const reused = new Map<number, EvalCourseRow>()
  for (const r of readRows(path)) {
    const id = r.id
    if (!Number.isInteger(id) || id < 0 || id >= games) {
      console.error(
        `[eval-course-ckpt] --reuse-jsonl 非法 id=${String(id)}（应在 0..${games - 1}）`,
      )
      process.exit(2)
    }
    if (reused.has(id)) {
      console.error(`[eval-course-ckpt] --reuse-jsonl 重复 id=${id}`)
      process.exit(2)
    }
    const expectStage = 2000 + (id % stagesLen)
    const expectSeed = seed0 + Math.floor(id / stagesLen)
    if (r.label !== expectedLabel) {
      console.error(
        `[eval-course-ckpt] --reuse-jsonl label 不匹配 id=${id}: ${r.label} != ${expectedLabel}`,
      )
      process.exit(2)
    }
    if (r.stageId !== expectStage || r.seed !== expectSeed) {
      console.error(
        `[eval-course-ckpt] --reuse-jsonl 映射不匹配 id=${id}: ` +
          `got stage=${r.stageId}/seed=${r.seed}, expect stage=${expectStage}/seed=${expectSeed}`,
      )
      process.exit(2)
    }
    reused.set(id, r)
  }
  return reused
}

/** option 线逐局诊断求和（缺 telemetry 的行跳过；无任何诊断 ⇒ null）。 */
export function sumOptionTelemetry(
  rows: Array<{ optionTelemetry?: OptionTelemetry }>,
): OptionTelemetry | null {
  let out: OptionTelemetry | null = null
  for (const r of rows) {
    const t = r.optionTelemetry
    if (!t) continue
    if (!out) {
      out = {
        replans: 0,
        threatened: 0,
        slotWindows: Array<number>(t.slotWindows.length).fill(0),
        enemyTargetWindows: 0,
        targetLost: 0,
        forceIntentWindows: 0,
      }
    }
    out.replans += t.replans
    out.threatened += t.threatened
    out.enemyTargetWindows += t.enemyTargetWindows
    out.targetLost += t.targetLost
    out.forceIntentWindows += t.forceIntentWindows
    for (let i = 0; i < out.slotWindows.length; i++) out.slotWindows[i] += t.slotWindows[i] ?? 0
  }
  return out
}

/**
 * `--upgrade-nodes`：扫描 stale 节点并下发 pull+restart。**探测与判 stale 都不在 TS 里**
 * ——`nn-training/tools/dist_upgrade_cli.py` 直接调训练循环的
 * `common.distribution.upgrade_stale_nodes`（ping → codeHash ≠ expected → request_upgrade_guarded），
 * TS 只拼 spec、读结果、打日志（升级要 pull+重启，本步会阻塞至多 ~3s/节点，属显式开关）。
 */
function maybeUpgradeNodes(cfgPath: string): void {
  const up = requestNodeUpgrades({
    repoRoot: REPO_ROOT,
    cfgPath,
    branch: resolveUpgradeBranch(REPO_ROOT),
    expectedHash: computeCodeHash(),
  })
  for (const l of upgradeLogLines('[eval-course-ckpt]', up)) process.stderr.write(`${l}\n`)
}

// ---------------- nn-goal：TS 独有的本机 worker 路径（无分布式） ----------------

function runWorkerOnce(
  w: Worker,
  payload: EvalCourseWorkerPayload,
): Promise<{ results: EvalCourseRow[]; error?: string }> {
  return new Promise((resolve, reject) => {
    const onMsg = (ev: MessageEvent): void => {
      w.removeEventListener('message', onMsg)
      w.removeEventListener('error', onErr)
      const d = ev.data as { results: EvalCourseRow[]; error?: string }
      resolve({ results: d.results ?? [], error: d.error })
    }
    const onErr = (err: unknown): void => {
      w.removeEventListener('message', onMsg)
      w.removeEventListener('error', onErr)
      reject(new Error((err as ErrorEvent)?.message ?? String(err)))
    }
    w.addEventListener('message', onMsg)
    w.addEventListener('error', onErr)
    w.postMessage(payload)
  })
}

/** nn-goal 本机分片：每个 (weight, 轮转片) 一个短命 worker，结果一次性回包。 */
async function runLocalWorkerChunks(
  weights: Array<{ path: string; label: string }>,
  games: number,
  seed0: number,
  stages: Array<{ name: string; json: string }>,
  env: { difficulty: string; maxTicks: number; lives: number; level: number },
  policy: string,
  workers: number,
): Promise<EvalCourseRow[]> {
  // env 在进程启动后不再变化：进函数时读一次（AOT 无法信任循环内的运行期 env 读取）。
  const goalSourceEnv = process.env.GOAL_SOURCE
  const goalBiasEnv = process.env.GOAL_BIAS
  const chunks: EvalCourseWorkerPayload[] = []
  for (let wi = 0; wi < weights.length; wi++) {
    const jobs: Array<{ id: number; stageLocal: number; seed: number }> = []
    for (let g = 0; g < games; g++) {
      jobs.push({
        id: wi * games + g,
        stageLocal: g % stages.length,
        seed: seed0 + Math.floor(g / stages.length),
      })
    }
    for (const slice of splitRoundRobin(jobs, workers)) {
      if (slice.length === 0) continue
      chunks.push({
        weightsPath: weights[wi].path,
        label: weights[wi].label,
        policy,
        goalSource: policy === 'nn-goal' ? (goalSourceEnv ?? 'god') : undefined,
        goalBias: policy === 'nn-goal' ? (goalBiasEnv ?? undefined) : undefined,
        difficulty: env.difficulty,
        maxTicks: env.maxTicks,
        lives: env.lives,
        level: env.level,
        stages,
        jobs: slice,
      })
    }
  }
  const settled = await Promise.all(
    chunks.map(async (payload) => {
      const w = new Worker(REPO_ROOT_WORKER)
      try {
        return await runWorkerOnce(w, payload)
      } finally {
        w.terminate()
      }
    }),
  )
  const errs = settled.filter((r) => r.error)
  if (errs.length > 0) {
    for (const e of errs) process.stderr.write(`[eval-course-ckpt] ${e.error}\n`)
    process.exit(1)
  }
  return settled.flatMap((r) => r.results).sort((a, b) => a.id - b.id)
}

// ---------------- rule / --local-pool：本机常驻 bun worker 池（无分布式） ----------------

/** 常驻池分片任务：payload + 分片 id（worker 原样回带，池按它重排）。 */
interface PoolChunk extends EvalCourseWorkerPayload {
  id: number
}

interface PoolChunkResult {
  id: number
  results: EvalCourseRow[]
  error?: string
}

interface PoolEnv {
  difficulty: string
  maxTicks: number
  lives: number
  level: number
}

/**
 * 本机**常驻** worker 池跑批（用户 2026-12-12：「8 并发，bun 进程池避免冷启动」）。
 *
 * 与 nn-goal 的 `runLocalWorkerChunks`（每片一个短命 worker）的区别只在进程生命周期：
 * Rule AI / God AI 的模块图不小，2100 局规模下逐局冷启动的占比被放大。这里 N 个 worker
 * 建一次、分片逐个领取（分片数 = workers × 4，让小片先跑完的 worker 立刻领下一片），
 * 结果按分片 id 经 `WorkerPool` 重排回 batch 顺序。
 *
 * game→(stage,seed) 映射与 Python `_stage_plan` / `runLocalWorkerChunks` 逐字相同：
 * `stageLocal = g % n`，`seed = seed0 + g // n`。
 */
async function runLocalPoolChunks(
  weights: Array<{ path: string; label: string }>,
  games: number,
  seed0: number,
  stages: Array<{ name: string; json: string }>,
  env: PoolEnv,
  policy: string,
  workers: number,
  opts: {
    onlyIds?: Set<number> | null
    reuseRows?: Map<number, EvalCourseRow> | null
    ruleGoalJson?: string
    ruleExecJson?: string
  } = {},
): Promise<EvalCourseRow[]> {
  const jobs: EvalJob[] = []
  const reused: EvalCourseRow[] = []
  for (let g = 0; g < games; g++) {
    if (opts.onlyIds && !opts.onlyIds.has(g)) continue
    const old = opts.reuseRows?.get(g)
    if (old) {
      reused.push(old)
      continue
    }
    jobs.push({
      id: g,
      stageLocal: g % stages.length,
      seed: seed0 + Math.floor(g / stages.length),
    })
  }
  const out: EvalCourseRow[] = [...reused]
  for (let wi = 0; wi < weights.length; wi++) {
    // 分片数 > worker 数：先跑完的 worker 立刻领下一片，避免最后一片拖尾。
    const sliceCount = Math.min(jobs.length, Math.max(workers, workers * 4))
    const slices = splitRoundRobin(jobs, sliceCount)
    const tasks: PoolChunk[] = []
    slices.forEach((slice, i) => {
      if (slice.length === 0) return
      tasks.push({
        id: i,
        weightsPath: weights[wi]!.path,
        label: weights[wi]!.label,
        policy,
        difficulty: env.difficulty,
        maxTicks: env.maxTicks,
        lives: env.lives,
        level: env.level,
        stages,
        jobs: slice,
        ...(opts.ruleGoalJson ? { ruleGoalJson: opts.ruleGoalJson } : {}),
        ...(opts.ruleExecJson ? { ruleExecJson: opts.ruleExecJson } : {}),
      })
    })
    if (tasks.length === 0) continue
    const pool = new WorkerPool<PoolChunk, PoolChunkResult>(
      () => new Worker(REPO_ROOT_WORKER),
      workers,
      'eval-course-worker',
    )
    let settled: PoolChunkResult[]
    try {
      settled = await pool.runBatch(tasks)
    } finally {
      pool.terminate()
    }
    for (const r of settled) {
      if (r.error) throw new Error(r.error)
      out.push(...r.results)
    }
  }
  return out.sort((a, b) => a.id - b.id)
}

async function main(): Promise<void> {
  const courseArg = arg('course')
  if (!courseArg) {
    console.error('[eval-course-ckpt] --course <name|path> required')
    process.exit(2)
  }
  const policy = arg('policy') ?? 'nn'
  if (!(EVAL_POLICIES as readonly string[]).includes(policy)) {
    console.error(`[eval-course-ckpt] unknown --policy '${policy}' (${EVAL_POLICIES.join('|')})`)
    process.exit(2)
  }
  // intent target 规则：显式 flag 优先；缺省从课程 `intent_target` 推导；两者都没有 ⇒ exit 2。
  // 2026-12-03 事故：`?? 'nearest'` 让 defense 训练的权重按 nearest 评（54.29 vs 75.43）；
  // 课程 JSONC 的 `intent_target` 只进训练侧，eval 侧必须自己把它接上，否则“写规则”是散文。
  const targetModeRaw = arg('target-mode')
  if (targetModeRaw !== undefined && targetModeRaw !== 'nearest' && targetModeRaw !== 'defense') {
    console.error(`[eval-course-ckpt] --target-mode 非法（${targetModeRaw}；只认 nearest|defense）`)
    process.exit(2)
  }
  const targetModeGiven = targetModeRaw !== undefined
  if (targetModeRaw === 'defense' && !consumesTargetMode(policy)) {
    console.error(
      '[eval-course-ckpt] --target-mode defense 只支持 option 线（hier-option[-residual]|option-low）',
    )
    process.exit(2)
  }
  // option 承诺时长（2026-12-03）：只服务 option 线；缺省 = 执行器默认 30（命令不变）。
  const replanTicksRaw = arg('replan-ticks')
  const replanTicks = replanTicksRaw === undefined ? 0 : parseInt(replanTicksRaw, 10)
  if (
    replanTicksRaw !== undefined &&
    (!Number.isFinite(replanTicks) || replanTicks < 1 || replanTicks > 3600)
  ) {
    console.error('[eval-course-ckpt] --replan-ticks 必须是 1..3600 的整数')
    process.exit(2)
  }
  if (replanTicks > 0 && policy !== 'hier-option') {
    console.error('[eval-course-ckpt] --replan-ticks 只支持 --policy hier-option')
    process.exit(2)
  }
  // P′-6.3 压力门（2026-12-03）：`race-gated` 的两只旋钮。缺省不写 spec ⇒ 命令逐字节不变。
  // ⚠ 这两个值必须一路追到子进程（spec.json → eval_local.eval_argv → export-eval-game），
  //   只在本层解析而不下发 = 静默跑缺省（2026-12-03 实测：四臂读数逐位相同才发现）。
  const pressureGateRaw = arg('pressure-gate')
  const pressureGate = pressureGateRaw === undefined ? undefined : Number(pressureGateRaw)
  if (
    pressureGateRaw !== undefined &&
    (!Number.isFinite(pressureGate) || (pressureGate as number) < 0 || (pressureGate as number) > 1)
  ) {
    console.error('[eval-course-ckpt] --pressure-gate 必须是 [0,1] 的实数')
    process.exit(2)
  }
  const pressureWarmupRaw = arg('pressure-warmup')
  const pressureWarmup = pressureWarmupRaw === undefined ? undefined : Number(pressureWarmupRaw)
  if (
    pressureWarmupRaw !== undefined &&
    (!Number.isInteger(pressureWarmup) || (pressureWarmup as number) < 0)
  ) {
    console.error('[eval-course-ckpt] --pressure-warmup 必须是非负整数')
    process.exit(2)
  }
  if (
    (pressureGateRaw !== undefined || pressureWarmupRaw !== undefined) &&
    policy !== 'hier-option'
  ) {
    console.error(
      '[eval-course-ckpt] --pressure-gate/--pressure-warmup 只支持 --policy hier-option',
    )
    process.exit(2)
  }
  // goal 层测试：nn-goal 的外部目标源（god|heuristic）+ 软偏置强度，透传 env/payload。
  if (policy === 'nn-goal') {
    const src = arg('goal-source') ?? 'god'
    if (src !== 'god' && src !== 'heuristic') {
      console.error(`[eval-course-ckpt] --goal-source must be 'god'|'heuristic'`)
      process.exit(2)
    }
    process.env.GOAL_SOURCE = src
    const bias = arg('goal-bias')
    if (bias !== undefined) {
      const b = Number(bias)
      if (!Number.isFinite(b) || b <= 0) {
        console.error(`[eval-course-ckpt] --goal-bias must be a positive number`)
        process.exit(2)
      }
      process.env.GOAL_BIAS = String(bias)
    }
  }
  const weightPaths = argAll('weights')
  // God AI 是规则系统、不需要权重；其余 policy 都要一份权重文件（NN 学生 /
  // intent 执行器 / goal 执行器 —— 各自的执行器从同一份 --weights 快照读）。
  if (!NO_WEIGHT_POLICIES.has(policy) && weightPaths.length === 0) {
    console.error(
      `[eval-course-ckpt] --weights <file> required for --policy ${policy} (repeatable)`,
    )
    process.exit(2)
  }
  const weights = NO_WEIGHT_POLICIES.has(policy)
    ? [{ path: '', label: policy }]
    : weightPaths.map(parseWeightSpec)
  const games = parseRangeInt(arg('games'), 100)
  const seed0 = parseRangeInt(arg('seed0'), 0)
  const outPath = arg('out')
  const coursePath = resolveCourse(courseArg)
  const course = parseCourseJsonc(readFileSync(coursePath, 'utf8')) as CourseJson
  // level 引用（classic35 等）：stages/difficulty/player 由关卡文件注入，与 Python
  // `load_course` 同一解析面（此前只认内联 stages，level 课程会被误拒）。
  const levelDoc =
    !Array.isArray(course.stages) && course.level
      ? (parseCourseJsonc(readFileSync(resolveLevelPath(course.level), 'utf8')) as CourseJson)
      : null
  const env = {
    difficulty: course.difficulty ?? levelDoc?.difficulty ?? 'hard',
    maxTicks: course.max_ticks ?? levelDoc?.max_ticks ?? 36000,
    lives: course.player?.lives ?? levelDoc?.player?.lives ?? 3,
    level: course.player?.level ?? levelDoc?.player?.level ?? 0,
  }
  const stages = courseStagesOf(course)
  if (!Array.isArray(stages) || stages.length === 0) {
    console.error(`[eval-course-ckpt] course has no custom stages: ${courseArg}`)
    process.exit(2)
  }
  // target 真值解析（fail-closed）：option 线只接受「显式 flag」或「课程显式键」。
  // 课程没写 `intent_target` 时**不许**落回 nearest —— 那正是本刀要防的静默错配。
  let targetMode: 'nearest' | 'defense' = targetModeRaw === 'defense' ? 'defense' : 'nearest'
  if (!targetModeGiven && consumesTargetMode(policy)) {
    const fromCourse = courseIntentTarget(course as unknown as Record<string, unknown>)
    if (!fromCourse) {
      console.error(
        `[eval-course-ckpt] --policy ${policy} 必须显式给 --target-mode <nearest|defense>` +
          `，或让课程声明 intent_target（${courseArg} 两者都没有）`,
      )
      process.exit(2)
    }
    targetMode = fromCourse
  }

  // dist 开关：默认「有 nodes 的 rl-config.json 即分布式」（与训练栈同源）；--no-dist 关。
  const noDist = flag('no-dist')
  // 决策周期 K（plan/k5-rhythm.plan.md）：缺席/10 = 老行为（spec 逐字节不变）；
  // K≠10 时写进 spec（Python 侧 args.decision_k → 派单/本机评估与训练同节奏）。
  // 值非法 = 响亮拒（绝不静默回退成 K=10——那正是本通道要防的评估错拍）。
  const decisionKArg = arg('decision-k')
  const decisionK = decisionKArg === undefined ? undefined : Number.parseInt(decisionKArg, 10)
  if (decisionK !== undefined && (!Number.isInteger(decisionK) || decisionK < 1)) {
    console.error(`[eval-course-ckpt] --decision-k 非法（${decisionKArg}；必须 ≥1 的整数）`)
    process.exit(2)
  }
  let distCfgPath = arg('dist-nodes') ?? ''
  if (!distCfgPath && !noDist) {
    try {
      if (
        existsSync(DEFAULT_DIST_CFG) &&
        readFileSync(DEFAULT_DIST_CFG, 'utf8').includes('"nodes"')
      )
        distCfgPath = DEFAULT_DIST_CFG
    } catch {
      /* 纯本机 */
    }
  }
  const distLocalRaw = arg('dist-local')
  const distLocalParsed = distLocalRaw === undefined ? NaN : parseInt(distLocalRaw, 10)
  if (distLocalRaw !== undefined && (!Number.isFinite(distLocalParsed) || distLocalParsed < 0)) {
    console.error('[eval-course-ckpt] --dist-local must be a non-negative integer')
    process.exit(2)
  }
  // 本机份额由共享纯函数解析（**不许自己另立一套**）：
  //   `--dist-local` > `policy.evalLocalSlots` > `rl.local_slots` > 物理核数，
  // 与 `m1-eval` 同源、与 DECISIONS §2026-09-19 追记二同序。旧实现让 Python 侧
  // 缺省 `evalLocalSlots`（=4），**整条配置链被静默跳过** ⇒ `rl.local_slots: 0`
  // （本机不参与）的机器口径被违反（用户 2026-09-19 实测报障，2026-09-19 复现）。
  const distLocalCfg: LocalSlotsFromConfig = distCfgPath
    ? configLocalSlots(distCfgPath)
    : { slots: null, source: '' }
  const { slots: distLocal, source: distLocalSource } = pickDistLocal(
    distLocalParsed,
    distLocalCfg,
    defaultWorkerCount(),
  )
  // ── Hybrid opening：2026-11-19 的两次误判，留档别踩 ──────────────────────
  // 曾以为"flag 在远端被无条件应用"，并对带 flag 的批次强制本机跑。**真因不是节点**：
  // `export-eval-game.ts` / `export-rl-rollout.ts` 的规则旗标是**模块级**变量，`main()` 只置
  // true 从不复位 ⇒ `--serve`/persist-pool 里一个进程服务多局时，某局带过 `--opening-connect`
  // 就让该 worker 之后所有局（含训练 rollout）恒"开"。已修（fcd8f3fb：进 main 先复位）。
  // ⇒ 远端节点**本来就好用**，集群可直接跑双臂；单局复现用 `--dist-local <核数>` 强制本机。
  /** 仅作 A/B 归因臂：`--opening-all` 让"已连通"的关也接管（缺省条件接管）。 */
  const iterId = arg('iter-id') ?? `evalcourse-${Date.now()}`
  const windowSec = parseRangeInt(arg('window-sec'), 86400)
  // 本机常驻池并发（--jobs，缺省 = 物理核 − 1；用户要求 8 并发时显式传 `--jobs 8`）。
  const poolJobs = Math.max(1, parseRangeInt(arg('jobs'), defaultWorkerCount()))
  const t0 = Date.now()

  // `--ids` / `--reuse-jsonl`：仅本机常驻池路径（rule / god --local-pool）且单权重。
  const onlyIds = parseIdSet()
  if (onlyIds) {
    if (weights.length !== 1) {
      console.error('[eval-course-ckpt] --ids/--ids-file 只支持单权重本机池')
      process.exit(2)
    }
    for (const id of onlyIds) {
      if (id >= games) {
        console.error(`[eval-course-ckpt] --ids 超出 --games 范围: id=${id} >= ${games}`)
        process.exit(2)
      }
    }
  }
  const reuseArg = arg('reuse-jsonl')
  let reuseRows: Map<number, EvalCourseRow> | null = null
  if (reuseArg) {
    if (weights.length !== 1) {
      console.error('[eval-course-ckpt] --reuse-jsonl 只支持单权重本机池')
      process.exit(2)
    }
    reuseRows = loadReuseRows(reuseArg, games, seed0, stages.length, weights[0]!.label)
  }

  // ---- rule：本机常驻 bun worker 池（Rule AI 未进 agent 协议；固定本机）----
  // `--local-pool` 让 god 也走同一条池（与 rule 同进程口径做 A/B，避免 Python 逐局冷启动）。
  if (policy === 'rule' || (policy === 'god' && flag('local-pool'))) {
    const stagePayloads = stages.map((s) => ({ name: s.name ?? 'custom', json: JSON.stringify(s) }))
    process.stderr.write(
      `[eval-course-ckpt] course=${coursePath} stages=${stages.length} games/weights=${games} ` +
        `policy=${policy} weights=${weights.length} local-pool jobs=${poolJobs} iterId=${iterId}` +
        (onlyIds ? ` onlyIds=${onlyIds.size}` : '') +
        (reuseRows ? ` reuse=${reuseRows.size} (${reuseArg})` : '') +
        `\n`,
    )
    const rows = await runLocalPoolChunks(
      weights,
      games,
      seed0,
      stagePayloads,
      {
        difficulty: env.difficulty,
        maxTicks: env.maxTicks,
        lives: env.lives,
        level: env.level,
      },
      policy,
      poolJobs,
      {
        onlyIds,
        reuseRows,
        ...(arg('rule-goal-json') ? { ruleGoalJson: arg('rule-goal-json')! } : {}),
        ...(arg('rule-exec-json') ? { ruleExecJson: arg('rule-exec-json')! } : {}),
      },
    )
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    } else {
      for (const r of rows) console.log(JSON.stringify(r))
    }
    summarize(rows, outPath, t0, false)
    return
  }

  // ---- nn-goal：本机 worker 路径（GOAL_* 未进 agent 协议，无法经 Python 引擎分发）----
  if (policy === 'nn-goal') {
    const stagePayloads = stages.map((s) => ({ name: s.name ?? 'custom', json: JSON.stringify(s) }))
    process.stderr.write(
      `[eval-course-ckpt] course=${coursePath} stages=${stages.length} games/weights=${games} ` +
        `policy=nn-goal weights=${weights.length} local-only iterId=${iterId}\n`,
    )
    const rows = await runLocalWorkerChunks(
      weights,
      games,
      seed0,
      stagePayloads,
      {
        difficulty: env.difficulty,
        maxTicks: env.maxTicks,
        lives: env.lives,
        level: env.level,
      },
      policy,
      defaultWorkerCount(),
    )
    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
    } else {
      for (const r of rows) console.log(JSON.stringify(r))
    }
    // nn-goal 强制本机（GOAL_* 未进 agent 协议）⇒ 不涉分派，provenance 不告警
    summarize(rows, outPath, t0, false)
    return
  }

  // ---- nn / god：Python 引擎（BatchEvalRunner：节点门/重试/停用/权重/本机份额一套）----
  if (flag('upgrade-nodes') && distCfgPath) maybeUpgradeNodes(distCfgPath)
  const runDir = `${outPath ?? `tmp/eval-course-${iterId}`}.run`
  const spec = buildSpec({
    course: coursePath,
    weights,
    games,
    seed0,
    policy: policy as EvalPolicy,
    iterId,
    runDir,
    out: outPath ?? `${runDir}/rows.jsonl`,
    noNodes: !distCfgPath,
    // ⚠ 这里**故意不给 localSlots**：给了它，BatchEvalRunner 会走「长驻池」复用本机进程，
    //   而池的任务口径会把  吃掉（实测：给 localSlots ⇒ 20 局里 13 局
    //   拿回的是开的结果；不给 ⇒ 与 --no-dist 逐局一致）。opening-connect 批次一律走一次性路径。
    localSlots: distLocal,
    distCfgPath: distCfgPath || undefined,
    windowSec,
    // R2 事件 rung：显式开关才走事件门（缺席 = 老行为；训练课程侧由课程 decision_events 字段驱动，
    // 手动 judge 由本 flag 驱动，两条腿语义一致）。
    decisionEvents: flag('decision-events') || undefined,
    // 决策周期 K：显式开关才写 spec（缺席/10 = 老行为；K5 臂终判必须传 5，见 spec 注释）。
    decisionK,
    // Hybrid opening：显式开关才开（bare 默认；hybrid 是部署口径）。
    openingConnect: flag('opening-connect') || undefined,
    targetMode,
    evalTargetMode: targetMode,
    replanTicks: replanTicks > 0 ? replanTicks : undefined,
    oracleNoFilter: flag('oracle-no-filter') || undefined,
    oracleFixedIntent: arg('oracle-fixed-intent') || undefined,
    optionDelegate: flag('option-delegate') || undefined,
    forceSlotWhen: arg('force-slot-when') || undefined,
    forceIntentWhen: arg('force-intent-when') || undefined,
    pressureGate,
    pressureWarmup,
    killTrace: flag('kill-trace') || undefined,
    openingAll: flag('opening-all') || undefined,
    openingMoveOnly: flag('opening-move-only') || undefined,
    openingStuck: arg('opening-stuck') ? parseInt(arg('opening-stuck')!, 10) : undefined,
  })
  process.stderr.write(
    `[eval-course-ckpt] 本机槽位 distLocal=${distLocal}（来源：${distLocalSource}）\n`,
  )
  mkdirSync(runDir, { recursive: true })
  const specPath = `${runDir}/spec.json`
  writeFileSync(specPath, JSON.stringify(spec, null, 1))
  process.stderr.write(
    `[eval-course-ckpt] course=${coursePath} stages=${stages.length} games/weights=${games} ` +
      `policy=${policy} weights=${weights.length} difficulty=${env.difficulty} ` +
      `max_ticks=${env.maxTicks} lives=${env.lives} ` +
      `level=${env.level} ` +
      (distCfgPath ? `dist=${distCfgPath}` : 'dist=local') +
      ` distLocal=${distLocal}` +
      // 决策周期 K：仅非默认值时打印（缺席/10 = 老日志逐字不变；可审计「这批是几拍评估」）。
      (decisionK !== undefined && decisionK !== 10 ? ` decisionK=${decisionK}` : '') +
      (consumesTargetMode(policy) ? ` evalTargetMode=${targetMode}` : '') +
      ` evalSpec=${spec.evalSpec}` +
      ` iterId=${iterId} runDir=${runDir}\n`,
  )

  // 走官方解释器包装（AGENTS §5：nn python 一律经 nn-py-safe.sh）
  const proc = spawnSync('bash', [PY_SAFE, PY_ENTRY, '--spec', specPath], {
    windowsHide: true,
    cwd: REPO_ROOT,
    stdio: ['ignore', 'inherit', 'inherit'],
    // 本工具是**逐任务语义**的（不同臂只差 flags）⇒ 禁用本机长驻池：
    // 池里的 worker 旗标在启动时固定，会把上一批的 `--opening-connect` 带到下一批
    // （实测：S2020 20 局里 17 局串味，只有 3 局走一次性路径才正确）。
    env: { ...process.env, EVAL_POOL_DISABLE: '1' },
  })
  if (proc.error) {
    console.error(`[eval-course-ckpt] python 调用失败: ${proc.error.message}`)
    process.exit(1)
  }
  if (!existsSync(spec.out)) {
    console.error(`[eval-course-ckpt] 未产出逐局行（${spec.out}）— python exit ${proc.status}`)
    process.exit(1)
  }
  const rows = readRows(spec.out)
  summarize(rows, outPath ?? spec.out, t0, Boolean(spec.distCfgPath))
  const expected = games * (NO_WEIGHT_POLICIES.has(policy) ? 1 : weights.length)
  if (rows.length !== expected) {
    console.error(
      `[eval-course-ckpt] incomplete rows ${rows.length}/${expected}（节点忙/不可达时属预期）— exit 1`,
    )
    process.exit(1)
  }
}

if (import.meta.main) await main()

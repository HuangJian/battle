/** courses.ts — 课程发现与单一事实源（?course= 只读覆盖、effectiveCourse、动作上下文）。 */
import { existsSync, readdirSync, statSync } from 'fs'
import path from 'path'
import { curriculaDir, tmpCourseDir, tmpLogsDir } from '../../core/paths'
import type { CourseFactView } from '../../web/view'
import { courseEnableMarkerPath } from '../../stack/courses'
import {
  coldCourses,
  hasHotMirror,
  isCourseName,
  libraryRoot,
  readArchiveIndex,
  readMirrorMeta,
} from '../course-metrics'
import { archivedCourseSet } from './archive'
import { type StartCtx, loadConsoleState } from '../actions'
import { PostBody, bodyStr } from './route'

/** 备份库课程（热 + 冷；惰性 import 会成环，所以用 course-metrics 的窄接口）。 */
function backupCourses(): string[] {
  const names = new Set<string>()
  try {
    for (const ent of readdirSync(libraryRoot(), { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      // 名字白名单（`*.run` / `_*` / 测试目录）——历史残留也要挡，不能等清库。
      if (!isCourseName(ent.name)) continue
      if (hasHotMirror(ent.name)) names.add(ent.name)
    }
    for (const course of coldCourses()) names.add(course)
  } catch {
    /* 库不存在 */
  }
  return [...names]
}

/** 备份课的「最后活动」用于课程排序（热 = meta.lastSourceActivity；冷 = 包 mtime）。 */
function backupCourseMtime(course: string): number {
  const hot = hasHotMirror(course) ? readMirrorMeta(course).lastSourceActivity : 0
  const cold = readArchiveIndex(course)?.mtimeMs ?? 0
  return Math.max(hot, cold)
}

// ────────────────── 视图课程参数校验（局域网只读防线 2：GET ?course= 只读覆盖） ──────────────────

/** 校验 GET 端点（/api/state /api/log/<key> /log/<key>）的 ?course= 参数：
 *  （★ 2026-09-26：`/api/pool` 已**移除** `?course=` —— 池视图是机器级事实，改看 `?days=` 窗口。）
 *  只放行真实存在的课程（tmp/<course> 目录或 curricula/<course>.jsonc）且形态限
 *  [A-Za-z0-9._-]——杜绝路径穿越（?course=../xxx）与任意路径读取。非法/空 → 返回 ''，
 *  视图静默回退操作员课程（服务端不报错；LAN 只是多看了一眼）。 */
export function sanitizeViewCourse(raw: string | null): string {
  if (!raw) return ''
  if (!/^[A-Za-z0-9._-]+$/.test(raw)) return ''
  // 与课程发现同一套名字白名单：`*.run` 的评估目录 / `_*` 杂项不是课程，不能借
  // `?course=` 绕过 select 的过滤（读面仍是 live⇒mirror⇒archive 三态）。
  if (!isCourseName(raw)) return ''
  try {
    if (existsSync(tmpCourseDir(raw))) return raw
    // 备份课（热/冷）也放行：tmp 被清后仍能在 select 与 ?course= 里打开（plan §3.3 R1）。
    if (hasHotMirror(raw) || readArchiveIndex(raw) !== null) return raw
    if (existsSync(path.join(curriculaDir(), `${raw}.jsonc`))) return raw
    if (existsSync(path.join(curriculaDir(), `${raw}.bc.jsonc`))) return raw
  } catch {
    /* 回退自动课程 */
  }
  return ''
}

// ────────────────────────── 课程发现 ──────────────────────────

/** 发现可监控课程：tmp/ 下含 training_log.jsonl 的目录（按日志 mtime 新→旧）+ curricula/*.jsonc 中尚未落盘的课程，**排除已封存课**。
 *
 *  窗口（max）默认取足量 500：课程目录随阶梯（+20）/经典（+35）/BC（*.bc.jsonc）持续
 *  增长，小窗口会把课程挤出课程 select——2026-09-14 回归：20 个 ladder-*（mtime 23:32）
 *  占满 12 窗口，bc-c4-v3（23:14）连 bc-c4/c6-chip 一并消失，无法在控制台开启 BC 训练。
 *
 *  ★ **已封存课必须显式排除**（plan/course-archive.plan.md §4 S3，2026-09-26 评审发现）：
 *  封存把 `tmp/<课>/` 移走，却**按 N4 保留 `curricula/<课>.jsonc`** ⇒ 下面那段「curricula
 *  里尚未落盘的课也收」的回填会把它重新捞回来，课程 select 与开课弹窗里于是仍然看得见
 *  一门已经封存的课（G2「不进活体视图」直接落空）。所以排除判据只能建在
 *  `archive-manifest.json` 的存在上，不能指望「tmp 没了它自然消失」。 */
export function discoverCourses(max = 500, archivedNames?: Set<string>): string[] {
  const out: Array<{ name: string; mtime: number }> = []
  const seen = new Set<string>()
  try {
    for (const ent of readdirSync(tmpLogsDir(), { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const lp = path.join(tmpLogsDir(), ent.name, 'training_log.jsonl')
      try {
        out.push({ name: ent.name, mtime: statSync(lp).mtimeMs })
        seen.add(ent.name)
      } catch {
        /* no log — not a course dir */
      }
    }
  } catch {
    // tmp 整个不在（新检出/被清理）**不是**「没有课程」：备份库还要照常发现，故不 return。
  }
  // 补充 curricula/ 中尚未跑过的课程（按 jsonc mtime 新→旧），使新 course 首次选择有 UI 路径
  try {
    for (const ent of readdirSync(curriculaDir(), {
      withFileTypes: true,
    })) {
      if (ent.isDirectory() || !ent.name.endsWith('.jsonc')) continue
      // BC 课程（<name>.bc.jsonc，2026-09-13）：课程键 = 去掉 .bc.jsonc 后缀
      const name = ent.name.endsWith('.bc.jsonc')
        ? ent.name.slice(0, -'.bc.jsonc'.length)
        : ent.name.replace(/\.jsonc$/, '')
      if (seen.has(name)) continue
      const cp = path.join(curriculaDir(), ent.name)
      out.push({ name, mtime: statSync(cp).mtimeMs })
    }
  } catch {
    /* no curricula dir — fall through */
  }
  // 已封存集合可由调用方传入（`/api/state` 已经为 `archived` 读面解析过一遍 manifest——
  // 不传就再解析一遍：13 门 ×~20 KB 可忽略，门数上百才是每 3 秒两次 `JSON.parse`）。
  const archived = archivedNames ?? archivedCourseSet()
  // 第三/四源：备份库热目录 + 冷存包（tmp 命中优先，按名去重——plan §3.3 R1）。
  // 课程名去掉 `.tar.gz` / `.<ts>.tar.gz`；旧世代不单列（读面只认当前包）。
  for (const name of backupCourses()) {
    if (seen.has(name) || archived.has(name)) continue
    seen.add(name)
    out.push({ name, mtime: backupCourseMtime(name) })
  }
  return (
    out
      // `_` 前缀目录**不是课程**（2026-12-07）：`tmp/_temp-jobs/` 是临时脚本任务的 hub
      // 工作根（有账本 + 开课标记才能被 hub 派发），只在「临时任务」面板出现；
      // 与 python `trainer/loop_plan.discover_courses` 同一条排除规则。
      .filter((c) => !archived.has(c.name) && !c.name.startsWith('_'))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, max)
      .map((c) => c.name)
  )
}

// ───────────────────── 逐课盘上事实（课程管理页 /courses） ─────────────────────

/** 课程文件的可能落点（`<课>.jsonc` / `<课>.bc.jsonc`；封存**不删**它——N4）。 */
function curriculaPathFor(course: string): string | null {
  for (const name of [`${course}.jsonc`, `${course}.bc.jsonc`]) {
    const p = path.join(curriculaDir(), name)
    if (existsSync(p)) return p
  }
  return null
}

/** 逐课盘上事实（`existsSync` + `statSync`，**不递归**）：活体 / 开课标记 / 课程文件 / 最后写入。
 *
 *  与 `discoverCourses` 同一份路径纪律（tmpLogsDir / curriculaDir 惰性取值，单测可重定向）。
 *  为什么要它：管理页要回答「这门课还有活体吗」「它多久没被写过了」——后者正是封存判断的
 *  输入（封存硬闸：目录新鲜 ⇒ 拒，不论有没有开课标记）；而体积得靠封存预演给。
 *  每课 2–3 次 syscall，几十门课 = 毫秒级，不进探测层缓存。 */
function courseFactFor(course: string): CourseFactView {
  const dir = path.join(tmpLogsDir(), course)
  let tmp = false
  let lastWriteMs: number | null = null
  try {
    lastWriteMs = statSync(dir).mtimeMs
    tmp = true
  } catch {
    /* 无活体工作区（仅课程文件 / 已封存） */
  }
  let enabled = false
  try {
    enabled = existsSync(courseEnableMarkerPath(course))
  } catch {
    /* 标记不可读 ⇒ 按未开课渲染（保守方向：不会把一门没开的课说成在训） */
  }
  return { course, tmp, enabled, declared: curriculaPathFor(course) !== null, lastWriteMs }
}

/** 逐课事实表（输入顺序 = 入参顺序，不重排：上屏顺序由视图层的行排序决定）。 */
export function courseFacts(courses: string[]): CourseFactView[] {
  return courses.map(courseFactFor)
}

// ───────────────────── 课程单一事实源（DECISIONS §351 bug 1） ─────────────────────

/** console-state 中课程字段的形态（loadConsoleState 的结构子集）。 */
export interface ConsoleCourseState {
  course: string
}

/** 生效课程：console-state 优先，空则回退最近活跃课程（与页面显示同源）。
 *  读路径不回写 console-state——保持「手动选择才持久化」语义。 */
export function effectiveCourse(state: ConsoleCourseState, discovered: string[]): string {
  return state.course || discovered[0] || ''
}

/** 动作上下文（routeAction 专用）：显式 body.course > effectiveCourse。
 *  保证「页面显示的课程 = 动作实际使用的课程」不变量。
 *
 *  ★ 2026-09-19：不再带 `trainerPpo`——启动训练不选模式（pull 由远端 worker 自己来领，
 *  push 由 rl-config 里登记的 push worker 节点决定）。 */
export function actionCtx(body: PostBody): StartCtx {
  const state = loadConsoleState()
  return {
    course: bodyStr(body, 'course') || effectiveCourse(state, discoverCourses()),
  }
}

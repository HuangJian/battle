/**
 * course-lint-gate.test.ts — 课程配置配对门的**接线**与归因（P-A.3，2026-12-03）。
 *
 * 规则本身（有 eval_stages 必须写 eval_games_per_stage）由 Python 侧的
 * `tests/biz/test_course_lint.py` 钉住；这里钉的是「谁会真的跑它」：
 *   ① pre-commit 在 staged 含 `nn-training/curricula/*.jsonc` 时调用同一脚本；
 *   ② `nn-python-gate.sh` 以全量模式调用它（`bun run pygate` 也覆盖）；
 *   ③ 归因：错误落在 staged 课程文件才拦，他人未暂存的课程只告警。
 * 没有 ③ 的话，多 agent 并行时任何人的坏课程都会拦住无关提交；没有 ①② 的话，
 * 规则会在纯课程提交上静默失效（python 门禁按 staged *.py 触发）。
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

const root = join(import.meta.dir, '..')
/** 门脚本与临时目录都按**仓库根相对的正斜杠路径**传：Git Bash 不认 Windows 反斜杠绝对路径。 */
const GATE_REL = 'tools/githook/course-lint-gate.sh'

/** 绝对路径 → 相对仓库根的 `/` 分隔路径；已是相对路径则只统一分隔符。 */
function rel(p: string): string {
  const abs = p.startsWith(root + sep) ? p.slice(root.length + 1) : p
  return abs.split(sep).join('/')
}

/**
 * 门脚本是 POSIX shell：优先 `sh`，Windows（本机常只有 Git Bash / WSL 的 `bash`）退回 `bash`。
 * 两者都没有时行为用例跳过——接线用例（读 pre-commit / pygate 文本）不受影响。
 */
const SHELL: string | null = (() => {
  for (const candidate of process.platform === 'win32' ? ['sh', 'bash'] : ['sh']) {
    try {
      const probe = Bun.spawnSync({
        cmd: [candidate, '-c', 'exit 0'],
        stdout: 'ignore',
        stderr: 'ignore',
      })
      if (probe.exitCode === 0) return candidate
    } catch {
      // 该 shell 不存在（Windows 上 `sh` 缺失会抛 ENOENT），试下一个。
    }
  }
  return null
})()

function runGate(staged: string, dir?: string) {
  return Bun.spawnSync({
    cmd: [SHELL ?? 'sh', GATE_REL, rel(staged), ...(dir ? [rel(dir)] : [])],
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

const text = (b: Uint8Array) => new TextDecoder().decode(b)

/** 门脚本经 nn-py-safe.sh 启动 Python；本机无 .venv（且未显式给 NN_PY）时行为用例跳过。 */
const HAS_NN_PY = existsSync(join(root, 'nn-training', '.venv')) || Boolean(process.env.NN_PY)

describe('course-lint gate 接线', () => {
  it('pre-commit 在课程文件 staged 时调用；pygate 以全量模式调用', () => {
    const hook = readFileSync(join(root, 'tools/githook/pre-commit'), 'utf8')
    expect(hook).toContain('course-lint-gate.sh')
    expect(hook).toContain('nn-training/curricula/.*\\.jsonc')
    expect(hook).toContain('SKIP_COURSE_LINT')

    const pygate = readFileSync(join(root, 'tools/githook/nn-python-gate.sh'), 'utf8')
    expect(pygate).toContain('course-lint-gate.sh')
    expect(pygate).toContain('has_skip course_lint')
  })
})

describe('course-lint gate 归因', () => {
  const base = join(root, 'tmp', `course-lint-gate-${process.pid}`)

  it.skipIf(!SHELL || !HAS_NN_PY)('staged 坏课程 ⇒ 拦；错误只在他人未暂存课程 ⇒ 放行并告警', () => {
    mkdirSync(base, { recursive: true })
    try {
      const dir = join(base, 'curricula')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'bad.jsonc'), '{"mode":"per-tick","eval_stages":"0-1"}\n')
      writeFileSync(
        join(dir, 'good.jsonc'),
        '{"mode":"per-tick","eval_stages":"0-1","eval_games_per_stage":0}\n',
      )
      const stagedBad = join(base, 'staged-bad.txt')
      writeFileSync(stagedBad, 'nn-training/curricula/bad.jsonc\n')
      const r1 = runGate(stagedBad, dir)
      expect(r1.exitCode).toBe(1)
      expect(text(r1.stderr)).toContain('bad.jsonc')

      const stagedGood = join(base, 'staged-good.txt')
      writeFileSync(stagedGood, 'nn-training/curricula/good.jsonc\n')
      const r2 = runGate(stagedGood, dir)
      expect(r2.exitCode).toBe(0)
      expect(text(r2.stdout) + text(r2.stderr)).toContain('未暂存')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it.skipIf(!SHELL || !HAS_NN_PY)(
    '全量模式（`-`）任一课程 error ⇒ 红；无 staged 课程 ⇒ 直接跳过',
    () => {
      mkdirSync(base, { recursive: true })
      try {
        const dir = join(base, 'curricula')
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'bad.jsonc'), '{"mode":"per-tick","eval_stages":"0-1"}\n')
        expect(runGate('-', dir).exitCode).toBe(1)

        const none = join(base, 'staged-none.txt')
        writeFileSync(none, 'nn-training/worker/eval_rows.py\n')
        const r = runGate(none, dir)
        expect(r.exitCode).toBe(0)
        expect(text(r.stdout)).toContain('skipped')
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    },
  )
})

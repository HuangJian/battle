/**
 * 统一 eval 入口的 policy 白名单契约（2026-11-29 删除 m1-eval.ts 后接替
 * `tests/m1-eval-dist.test.ts` 的 P′-0 fail-closed 部分）。
 *
 * m1-eval 独有的 dist 契约（buildDistSpec / rowToSimResult / DIST_POLICIES）
 * 随该文件一起退休：它们服务的是 TS 侧自写的节点派发，统一入口改由 Python
 * BatchEvalRunner 承担（已有 nn-training/tests/trainer/test_eval_m1*.py、
 * tests/worker/test_eval_ingest.py 覆盖逐局行契约）。
 *
 * 这里只钉一条：**未知 policy 必须 exit 2**，绝不静默落回 God / ScriptedInput
 * ——那正是 P′-0 要防的策略基线错路。白名单须与底层 export-eval-game 的
 * `KNOWN_EVAL_POLICIES`（tools/sim/export-eval-game.ts）逐项一致。
 */
import { describe, it, expect } from 'bun:test'
import { join } from 'node:path'
import { EVAL_POLICIES, NO_WEIGHT_POLICIES } from '../tools/sim/eval-course-ckpt'
import { assertSimPolicy } from '../tools/sim/simulation-runner'

const repoRoot = join(import.meta.dir, '..')
const runCli = (...args: string[]) =>
  Bun.spawnSync({
    cmd: [process.execPath, 'tools/sim/eval-course-ckpt.ts', ...args],
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })

describe('eval-course-ckpt 统一 policy 白名单', () => {
  it('覆盖全部 9 种（与 export-eval-game KNOWN_EVAL_POLICIES 同源）', () => {
    expect([...EVAL_POLICIES]).toEqual([
      'nn',
      'nn-goal',
      'god',
      'goal',
      'goal-god',
      'intent-exec',
      'hier-option',
      // 2026-12-03：E1 天花板探针接回统一入口（此前只能走已删的 m1-eval）。
      'intent-oracle',
      // 2026-12-12：Rule AI（规则目标层 + 执行器），TS 独有本机池路径。
      'rule',
    ])
    expect(EVAL_POLICIES).toContain('god')
    expect(EVAL_POLICIES).toContain('goal')
    expect(EVAL_POLICIES).toContain('intent-exec')
    expect(EVAL_POLICIES).toContain('hier-option')
    expect(EVAL_POLICIES).toContain('intent-oracle')
    expect(EVAL_POLICIES).toContain('rule')
  })

  it('只有 god / rule 不需要权重文件', () => {
    expect([...NO_WEIGHT_POLICIES]).toEqual(['god', 'rule'])
  })
})

describe('eval-course-ckpt P′-0 fail-closed', () => {
  it('未知 policy exit 2（绝不静默当 God 跑）', () => {
    expect(() => assertSimPolicy('bogus')).toThrow(/unknown policy/)
    const r = runCli('--policy', 'bogus', '--course', 'classic35', '--games', '1')
    expect(r.exitCode).toBe(2)
    expect(new TextDecoder().decode(r.stderr)).toContain('unknown --policy')
  })

  it('非 god policy 缺 --weights exit 2', () => {
    const r = runCli('--policy', 'intent-exec', '--course', 'classic35', '--games', '1')
    expect(r.exitCode).toBe(2)
    expect(new TextDecoder().decode(r.stderr)).toContain('--weights')
  })

  it('hier-option 缺 --target-mode 且课程无 intent_target ⇒ exit 2', () => {
    const r = runCli(
      '--policy',
      'hier-option',
      '--course',
      'nn-training/curricula/hier-option-3.jsonc',
      '--weights',
      'tmp/definitely-missing-weights.json',
      '--games',
      '1',
    )
    expect(r.exitCode).toBe(2)
    expect(new TextDecoder().decode(r.stderr)).toContain('--target-mode')
  })

  it('defense 只对 hier-option 开放', () => {
    const r = runCli(
      '--policy',
      'nn',
      '--course',
      'classic35',
      '--weights',
      'tmp/x.json',
      '--target-mode',
      'defense',
    )
    expect(r.exitCode).toBe(2)
    expect(new TextDecoder().decode(r.stderr)).toContain('defense')
  })
})

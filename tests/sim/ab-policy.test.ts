import { describe, expect, it } from 'bun:test'
import {
  AB_CLUSTER_THRESHOLD,
  AbPolicyError,
  type AbPolicyErrorCode,
  abScaleDecision,
  assertAbScale,
  assertResumeMeta,
  generateTasks,
  jobIdFor,
  resultKey,
  resumeSkipIds,
  validateTasks,
} from '../../tools/sim/ab-policy'

function expectCode(fn: () => unknown, code: AbPolicyErrorCode): void {
  try {
    fn()
    throw new Error('expected throw')
  } catch (e) {
    expect(e).toBeInstanceOf(AbPolicyError)
    expect((e as AbPolicyError).code).toBe(code)
  }
}

describe('assertAbScale', () => {
  it('≤100 允许本机；>100 无集群抛 ab-scale；>100 有集群也不本地兜底', () => {
    expect(assertAbScale({ total: 100, clusterAvailable: false }).localAllowed).toBe(true)
    expectCode(() => assertAbScale({ total: 101, clusterAvailable: false }), 'ab-scale')
    const withCluster = assertAbScale({ total: 101, clusterAvailable: true })
    expect(withCluster.clusterRequired).toBe(true)
    expect(withCluster.localAllowed).toBe(false)
    expect(
      abScaleDecision({ total: AB_CLUSTER_THRESHOLD + 1, clusterAvailable: true }).reason,
    ).toContain('必须集群')
    expectCode(() => assertAbScale({ total: -1, clusterAvailable: true }), 'ab-scale')
  })
})

describe('task generation / job identity', () => {
  it('默认 id=game=g、seed=seed0+g，params 复制', () => {
    const params = { arm: 'eta2' }
    const tasks = generateTasks(3, 100, params)
    expect(tasks.map((t) => [t.id, t.game, t.seed])).toEqual([
      [0, 0, 100],
      [1, 1, 101],
      [2, 2, 102],
    ])
    expect(tasks[0]!.params).toEqual({ arm: 'eta2' })
    params.arm = 'mutated'
    expect(tasks[0]!.params.arm).toBe('eta2')
  })

  it('重复 id 在启动前失败', () => {
    const tasks = generateTasks(2, 1)
    expectCode(() => validateTasks([...tasks, { ...tasks[0]! }]), 'ab-task')
  })

  it('jobId 稳定、tasks 顺序无关，params 变化会变', () => {
    const hash = 'a'.repeat(64)
    const a = generateTasks(2, 7, { arm: 'x' })
    const b = generateTasks(2, 7, { arm: 'x' }).reverse()
    expect(jobIdFor(hash, 'tmp/entry.ts', a)).toBe(jobIdFor(hash, 'tmp/entry.ts', b))
    expect(jobIdFor(hash, 'tmp/entry.ts', a, { arm: 'y' })).not.toBe(
      jobIdFor(hash, 'tmp/entry.ts', a),
    )
    expect(jobIdFor(hash, 'tmp/entry.ts', a)).toMatch(/^[0-9a-f]{16}-[0-9a-f]{16}$/)
  })
})

describe('resume / merge', () => {
  const expected = {
    jobId: 'job-1',
    bundleHash: 'b'.repeat(64),
    entry: 'tmp/entry.ts',
    params: { arm: 'x' },
  }

  it('meta 缺字段/任一身份不同都拒绝', () => {
    expectCode(() => assertResumeMeta(undefined, expected), 'ab-resume')
    expectCode(
      () => assertResumeMeta({ ...expected, bundleHash: 'c'.repeat(64) }, expected),
      'ab-resume',
    )
    expectCode(() => assertResumeMeta({ ...expected, params: { arm: 'y' } }, expected), 'ab-resume')
    expect(() => assertResumeMeta(expected, expected)).not.toThrow()
  })

  it('只跳过成功行；失败行重试；混 bundle 行拒绝', () => {
    const rows = [
      { id: 0, ok: true, bundleHash: expected.bundleHash },
      { id: 1, ok: false, bundleHash: expected.bundleHash },
      { id: 2, ok: true, bundleHash: expected.bundleHash },
      // 缺 ok 的旧行/坏行不能当成功跳过。
      { id: 3, bundleHash: expected.bundleHash },
    ]
    expect(resumeSkipIds(rows, expected)).toEqual([0, 2])
    expectCode(
      () => resumeSkipIds([{ id: 0, ok: true, bundleHash: 'c'.repeat(64) }], expected),
      'ab-resume',
    )
  })

  it('两个臂同 id 的合并键不撞', () => {
    expect(resultKey({ id: 0, jobId: 'arm-a' })).not.toBe(resultKey({ id: 0, jobId: 'arm-b' }))
  })
})

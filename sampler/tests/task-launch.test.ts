/**
 * 一次性 spawn 的引擎选择（dev 快照边界）：
 * node 预打包产物始终来自 REPO_ROOT；快照根只有 TS 源码，必须强制 bun 臂。
 * 否则 cwd 是快照、执行的却可能是旧 repo 产物（报新 codeHash、跑旧代码）。
 */
import { describe, expect, it } from 'bun:test'
import path from 'node:path'
import { launchPlanFor } from '../agent/task-run'
import type { LaunchPlan } from '../rollout-runner'

function fakeRunner(plan: LaunchPlan): {
  calls: number
  launch: (entryTs: string, args: string[]) => LaunchPlan
} {
  const out = {
    calls: 0,
    launch(_entryTs: string, _args: string[]): LaunchPlan {
      out.calls++
      return plan
    },
  }
  return out
}

describe('launchPlanFor', () => {
  it('repo 根沿用既有引擎选择', () => {
    const nodePlan: LaunchPlan = {
      cmd: '/node',
      argv: ['/bundle/export-rl-rollout.mjs', '--weights', 'w'],
      engine: 'node',
    }
    const runner = fakeRunner(nodePlan)
    const args = ['tools/sim/export-rl-rollout.ts', '--weights', 'w']
    expect(launchPlanFor(runner, args[0]!, args, '/repo', '/repo')).toBe(nodePlan)
    expect(runner.calls).toBe(1)
  })

  it('dev 快照强制 bun 源路径，且不碰 repo 的 node bundle', () => {
    const runner = fakeRunner({ cmd: '/node', argv: ['/bundle/x.mjs'], engine: 'node' })
    const args = ['tools/sim/export-rl-rollout.ts', '--weights', 'w']
    const plan = launchPlanFor(runner, args[0]!, args, '/work/code/abc', '/repo')
    expect(plan).toEqual({ cmd: process.execPath, argv: args, engine: 'bun' })
    expect(runner.calls).toBe(0)
  })

  it('只认整段路径，/repo2 不是 /repo', () => {
    const runner = fakeRunner({ cmd: '/node', argv: ['/bundle/x.mjs'], engine: 'node' })
    const args = ['tools/sim/export-rl-rollout.ts']
    expect(
      launchPlanFor(runner, args[0]!, args, path.join('/repo', '..', 'repo2'), '/repo'),
    ).toMatchObject({ engine: 'bun' })
    expect(runner.calls).toBe(0)
  })
})

import { describe, expect, it } from 'bun:test'
import { optionLowGateArgs } from '../../tools/agent/sampler-agent'

/**
 * P′-4c 集群 G3：节点腿 argv 的纯函数对拍。
 *
 * 两臂实现把 targetMode 硬编码为 defense，故本腿**不得**拼 --target-mode；
 * 这一组用来钉住「本机 full runner 与节点单行导出器同口径」。
 */
describe('optionLowGateArgs', () => {
  it('基础：stage/seed/两层权重/optionWver/alpha 全在，且不拼 target-mode', () => {
    const args = optionLowGateArgs({
      stage: 2007,
      seed: 2000000003,
      lowWeights: '/w/low.json',
      optionWeights: '/w/option.json',
      optionWver: 'f'.repeat(64),
    })
    expect(args).toEqual([
      '--stage',
      '2007',
      '--seed',
      '2000000003',
      '--low-weights',
      '/w/low.json',
      '--option-weights',
      '/w/option.json',
      '--option-wver',
      'f'.repeat(64),
      '--alpha',
      '0.5',
    ])
    expect(args).not.toContain('--target-mode')
    expect(args).not.toContain('--pack-memory')
  })

  it('课程自定义关：stageJson + 命数/星级覆盖只在实际有值时拼', () => {
    const args = optionLowGateArgs({
      stage: 2000,
      seed: 1,
      lowWeights: 'low',
      optionWeights: 'opt',
      optionWver: 'ow',
      stageJson: '{"name":"s"}',
      livesOverride: '5',
      playerLevel: '2',
    })
    expect(args).toContain('--stage-json')
    expect(args).toContain('{"name":"s"}')
    expect(args).toContain('--lives-override')
    expect(args).toContain('5')
    expect(args).toContain('--player-level')
    expect(args).toContain('2')
  })
})

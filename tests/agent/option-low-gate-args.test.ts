import { describe, expect, it } from 'bun:test'
import { optionLowGateArgs, optionLowGateFullArgs } from '../../tools/agent/sampler-agent'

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

  it('α 扫描：显式 alpha 进 argv（缺省仍是 0.5，旧命令逐字节不变）', () => {
    const at = (args: string[]): string => args[args.indexOf('--alpha') + 1]
    expect(
      at(
        optionLowGateArgs({
          stage: 2000,
          seed: 1,
          lowWeights: 'low',
          optionWeights: 'opt',
          optionWver: 'ow',
          alpha: 0.25,
        }),
      ),
    ).toBe('0.25')
    expect(
      at(
        optionLowGateArgs({
          stage: 2000,
          seed: 1,
          lowWeights: 'low',
          optionWeights: 'opt',
          optionWver: 'ow',
          alpha: 1,
        }),
      ),
    ).toBe('1')
    expect(
      at(
        optionLowGateArgs({
          stage: 2000,
          seed: 1,
          lowWeights: 'low',
          optionWeights: 'opt',
          optionWver: 'ow',
        }),
      ),
    ).toBe('0.5')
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

/**
 * 2026-12-01 评审回归：gate 分支曾漏拼公共尾（`--wver/--pack/...`），
 * 导致每个节点任务在导出器 `--wver and --option-wver required` 处 exit 2，
 * 集群 gate 永远静默回退本机。这里钉住**完整** argv，而不是只测专属段。
 */
describe('optionLowGateFullArgs', () => {
  it('专属段 + --out + 公共尾齐全（--pack/--wver 不得缺失）', () => {
    const args = optionLowGateFullArgs({
      stage: 2007,
      seed: 2000000003,
      maxTicks: 36000,
      difficulty: 'hard',
      wver: 'a'.repeat(64),
      lowWeights: '/w/low.json',
      optionWeights: '/w/option.json',
      optionWver: 'b'.repeat(64),
      nodeLabel: 'bun-123',
      outDir: '/tmp/game-1',
      packFile: '/tmp/game-1/_result.pack',
    })
    const at = (flag: string): string => {
      const i = args.indexOf(flag)
      expect(i).toBeGreaterThanOrEqual(0)
      return args[i + 1]
    }
    expect(at('--pack')).toBe('/tmp/game-1/_result.pack')
    expect(at('--wver')).toBe('a'.repeat(64))
    expect(at('--out')).toBe('/tmp/game-1')
    expect(at('--max-ticks')).toBe('36000')
    expect(at('--difficulty')).toBe('hard')
    expect(at('--node-label')).toBe('bun-123')
    expect(at('--option-wver')).toBe('b'.repeat(64))
    expect(args).not.toContain('--pack-memory')
    expect(args).not.toContain('--target-mode')
  })
})

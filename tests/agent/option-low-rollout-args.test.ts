import { describe, expect, it } from 'bun:test'
import { optionLowRolloutArgs } from '../../tools/agent/sampler-agent'

/**
 * P′-4c 集群 rollout：第二层权重的 argv 拼装（纯函数）。
 *
 * 失败面不是崩溃而是**静默换策略**：漏 `--option-weights` ⇒ 导出器拒绝启动（还好），
 * 漏 `--target-mode` ⇒ 节点跑 nearest、本机跑 defense（混语料）；漏 `--replan` ⇒
 * 两边决策周期不同（同样混语料）。所以逐项对拍，且钉住「不拼 --pack-memory」。
 */
describe('optionLowRolloutArgs（与 worker/cmd.py::_option_low_cmd 同形）', () => {
  it('defense + replan：四类 flag 全在', () => {
    expect(
      optionLowRolloutArgs({
        optionWeights: '/weights/option.json',
        optionWver: 'abc123',
        replan: 30,
        targetMode: 'defense',
      }),
    ).toEqual([
      '--option-weights',
      '/weights/option.json',
      '--option-wver',
      'abc123',
      '--replan',
      '30',
      '--target-mode',
      'defense',
    ])
  })

  it('nearest + replan=0：仍显式拼 --target-mode nearest（导出器 fail-closed）', () => {
    const args = optionLowRolloutArgs({
      optionWeights: '/weights/option.json',
      optionWver: '',
      replan: 0,
      targetMode: 'nearest',
    })
    expect(args).toEqual([
      '--option-weights',
      '/weights/option.json',
      '--target-mode',
      'nearest',
    ])
    expect(args).not.toContain('--pack-memory')
  })
})

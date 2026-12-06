import { describe, expect, it } from 'bun:test'
import { taskKeyOf, type TaskKeyParts } from '../agent/task-request'

/**
 * 决策门任务键后缀（plan/new-era-stop.plan.md §6 事件 rung + plan/k5-rhythm.plan.md K）：
 * 决策粒度变了 ⇒ 同一种子也是不同的局。仅激活时（`de='de1'` / `dk='<n>'`）进键尾，
 * 缺席 = 历史键逐字节不变（老缓存/老轮询/旧训练侧不受影响）。
 * 与三处同配方：提交端 mapper · 轮询端 mapper · Python `common.task_key` 透传。
 */
const parts = (over: Partial<TaskKeyParts> = {}): TaskKeyParts => ({
  iterId: 'it1',
  mode: 'rollout',
  kind: 'rollout',
  stage: 2000,
  seed: 7,
  sjHash: '',
  courseFp: '',
  de: '',
  dk: '',
  lm: '',
  sso: '',
  bbo: '',
  suf: '',
  slm: '',
  oc: '',
  cf: '',
  tm: '',
  ow: '',
  oa: '',
  rp: '',
  ...over,
})
const key = (over: Partial<TaskKeyParts> = {}): string => taskKeyOf(parts(over))

describe('taskKey option-low 第二层权重后缀（P′-4c 集群 rollout）', () => {
  it('缺席 = 老键逐字节不变；非空 = 尾缀 :ow<16>', () => {
    const base = key({ kind: 'option-low' })
    expect(key({ kind: 'option-low', ow: '' })).toBe(base)
    expect(key({ kind: 'option-low', ow: '0123456789abcdefXYZ' })).toBe(
      `${base}:ow0123456789abcdef`,
    )
  })

  it('与 targetMode 并存顺序 tm→ow；接受完整 sha 但只取前 16 位', () => {
    expect(
      key({
        kind: 'option-low',
        tm: 'defense',
        ow: 'abcdef0123456789ff',
      }),
    ).toBe('it1:rollout:option-low:2000:7:tmdefense:owabcdef0123456789')
  })
})

describe('taskKey 决策事件后缀（仅激活时进键）', () => {
  it('缺席 = 历史四形状逐字节不变', () => {
    expect(key()).toBe('it1:rollout:rollout:2000:7')
    expect(key({ sjHash: 'abcdef1234567890' })).toBe('it1:rollout:rollout:2000:7:abcdef1234567890')
    expect(key({ courseFp: 'c0ffee1234567890' })).toBe(
      'it1:rollout:rollout:2000:7:cc0ffee1234567890',
    )
  })

  it('激活 = 尾缀 :de1（四形状各加后缀，不与 sjHash/courseFp 语义纠缠）', () => {
    expect(key({ de: 'de1' })).toBe('it1:rollout:rollout:2000:7:de1')
    expect(
      key({
        mode: 'eval',
        kind: 'eval',
        stage: 2001,
        seed: 9,
        sjHash: 'abcdef1234567890',
        de: 'de1',
      }),
    ).toBe('it1:eval:eval:2001:9:abcdef1234567890:de1')
  })

  it('空串 de 与缺席等价（调用方传空串不漂移）', () => {
    expect(key({ de: '' })).toBe(key())
  })
})

describe('taskKey v6 BC 标签来源后缀（仅非空进键）', () => {
  it('空串 = 历史键不变；argmax/sampled 各自成键', () => {
    const base = key({ mode: 'bc-v6' })
    expect(key({ mode: 'bc-v6', lm: '' })).toBe(base)
    expect(key({ mode: 'bc-v6', lm: 'argmax' })).toBe(`${base}:lmargmax`)
    expect(key({ mode: 'bc-v6', lm: 'sampled' })).toBe(`${base}:lmsampled`)
  })

  it('与决策后缀并存时顺序为 de→k→lm', () => {
    expect(key({ mode: 'bc-v6', de: 'de1', dk: '5', lm: 'argmax' })).toBe(
      'it1:bc-v6:rollout:2000:7:de1:k5:lmargmax',
    )
  })
})

describe('taskKey greedy 分层采集后缀（2026-11-10，全节点）', () => {
  it('greedy 局与采样局不同键；缺席 = 老键逐字节不变', () => {
    const base = key()
    expect(key({ lm: 'greedy' })).toBe(`${base}:lmgreedy`)
    expect(key({ lm: '' })).toBe(base)
    expect(key({ lm: 'greedy' })).not.toBe(key({ lm: 'argmax' }))
  })
})

describe('taskKey 决策周期 K 后缀（仅非默认值进键）', () => {
  it('激活 = 尾缀 :k<N>；与 de1 并存顺序 de→k', () => {
    expect(key({ dk: '5' })).toBe('it1:rollout:rollout:2000:7:k5')
    expect(
      key({
        mode: 'eval',
        kind: 'eval',
        stage: 2001,
        seed: 9,
        sjHash: 'abcdef1234567890',
        de: 'de1',
        dk: '5',
      }),
    ).toBe('it1:eval:eval:2001:9:abcdef1234567890:de1:k5')
    expect(key({ courseFp: 'c0ffee1234567890', dk: '5' })).toBe(
      'it1:rollout:rollout:2000:7:cc0ffee1234567890:k5',
    )
  })

  it('空串 dk 与缺席等价（10 = 老键逐字节不变）', () => {
    expect(key({ dk: '' })).toBe(key())
    expect(key({ de: 'de1', dk: '' })).toBe(key({ de: 'de1' }))
  })
})

describe('taskKey 顶钢空枪门后缀（评估/部署专用，仅激活时进键）', () => {
  it('缺席 = 历史键逐字节不变；开启 = 尾缀 :skipSteelShots', () => {
    const base = key({ mode: 'eval' })
    expect(key({ mode: 'eval', sso: '' })).toBe(base)
    expect(key({ mode: 'eval', sso: '1' })).toBe(`${base}:skipSteelShots`)
  })

  it('与 de/k/lm 并存时顺序为 de→k→lm→skipSteelShots', () => {
    expect(key({ mode: 'eval', de: 'de1', dk: '5', lm: 'argmax', sso: '1' })).toBe(
      'it1:eval:rollout:2000:7:de1:k5:lmargmax:skipSteelShots',
    )
  })
})

describe('taskKey 拆砖免绕路后缀（评估/部署专用，仅激活时进键）', () => {
  it('缺席 = 历史键逐字节不变；开启 = 尾缀 :breakBricks', () => {
    const base = key({ mode: 'eval' })
    expect(key({ mode: 'eval', bbo: '' })).toBe(base)
    expect(key({ mode: 'eval', bbo: '1' })).toBe(`${base}:breakBricks`)
  })

  it('与顶钢门并存时顺序为 skipSteelShots→breakBricks', () => {
    expect(key({ mode: 'eval', sso: '1', bbo: '1' })).toBe(
      'it1:eval:rollout:2000:7:skipSteelShots:breakBricks',
    )
  })
})

describe('taskKey B8/B10 空枪门后缀（评估/部署专用，仅激活时进键）', () => {
  it('B8 缺席 = 历史键；开启 = 尾缀 :suppressUselessFire', () => {
    const base = key({ mode: 'eval' })
    expect(key({ mode: 'eval', suf: '' })).toBe(base)
    expect(key({ mode: 'eval', suf: '1' })).toBe(`${base}:suppressUselessFire`)
  })

  it('B10 缺席 = 历史键；开启 = 尾缀 :suppressLeadMissFire', () => {
    const base = key({ mode: 'eval' })
    expect(key({ mode: 'eval', slm: '' })).toBe(base)
    expect(key({ mode: 'eval', slm: '1' })).toBe(`${base}:suppressLeadMissFire`)
  })

  it('四个评估开关并存时顺序为 skipSteelShots→breakBricks→B8→B10', () => {
    expect(key({ mode: 'eval', sso: '1', bbo: '1', suf: '1', slm: '1' })).toBe(
      'it1:eval:rollout:2000:7:skipSteelShots:breakBricks:suppressUselessFire:suppressLeadMissFire',
    )
  })
})

describe('taskKey intent target 后缀（2026-11-29）', () => {
  it('nearest/缺席 = 历史键逐字节不变；defense = 尾缀 :tmdefense', () => {
    const base = key({ kind: 'intent' })
    expect(key({ kind: 'intent', tm: '' })).toBe(base)
    expect(key({ kind: 'intent', tm: 'defense' })).toBe(`${base}:tmdefense`)
  })
})

/**
 * α 扫描键后缀（2026-12-02）：同一 (stage, seed) 在不同 α 下 μ 不同 ⇒ 不同的局。
 * 不加这段的后果是节点 resultCache 把 α=0.25 的行当成 α=1.0 的行返回。
 */
describe('taskKey α 扫描后缀（仅非默认时进键）', () => {
  it('缺席 = 老键逐字节不变；非空 = 尾缀 :oa<α>（排在 ow 之后）', () => {
    const base = key({ mode: 'eval-gate', kind: 'eval' })
    expect(key({ mode: 'eval-gate', kind: 'eval', oa: '' })).toBe(base)
    expect(
      key({
        mode: 'eval-gate',
        kind: 'eval',
        tm: 'defense',
        ow: 'abcdef0123456789',
        oa: '0.25',
      }),
    ).toBe('it1:eval-gate:eval:2000:7:tmdefense:owabcdef0123456789:oa0.25')
  })
})

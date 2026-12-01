import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildModelFromText,
  buildOptionLowModelFromJson,
  buildOptionLowModelFromText,
} from '../../src/nn/infer'
import { OPTION_LOW_ACTION_DIM, OPTION_LOW_CONTEXT_DIM } from '../../src/nn/option-low'

/**
 * P′-4c P1：option-low 低层头的 TS/Py 前向一致性（golden 对拍）。
 *
 * golden 由 `nn-training/worker/models/option_low_net.py --golden` 生成
 * （h=16/d=2、policyExtra+v6、固定 seed；`low_head` 在 golden 里被确定性
 * 随机化——行为门的零初始化若原样导出，24 个 logits 恒 0，等于整条
 * [pf | context] 路径无断言）。
 *
 * 容差沿用 intent/goal golden 的 ≤1e-4（手写循环 vs 向量化内核的累加顺序差）。
 */
const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'fixtures', 'option-low-golden.json'), 'utf8'),
) as {
  h: number
  d: number
  policyExtra: boolean
  actionV6: boolean
  contextDim: number
  actionDim: number
  obs: number[]
  scalars: number[]
  extra: number[]
  context: number[]
  lowLogits: number[]
  valueLogits: number[]
  params: Record<string, unknown>
}

const ARCH = {
  kind: 'option-low',
  h: GOLDEN.h,
  d: GOLDEN.d,
  policyExtra: GOLDEN.policyExtra,
  optionLow: true,
  optionLowContextDim: GOLDEN.contextDim,
  optionLowActionDim: GOLDEN.actionDim,
}

function maxAbsDiff(a: number[], b: Float32Array): number {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]))
  return m
}

describe('OptionLowNet TS/Py forward consistency (P′-4c P1)', () => {
  const model = buildOptionLowModelFromText(
    JSON.stringify({ arch: ARCH, params: GOLDEN.params }),
  )
  const obs = new Uint8Array(GOLDEN.obs)
  const scalars = new Float32Array(GOLDEN.scalars)
  const extra = new Float32Array(GOLDEN.extra)
  const context = new Float32Array(GOLDEN.context)
  const forward = (ctx: Float32Array = context): void =>
    model.optionLowForward(obs, scalars, extra, ctx)

  it('arch 门：24 联合动作 / 16 context，kind=option-low', () => {
    expect(GOLDEN.contextDim).toBe(OPTION_LOW_CONTEXT_DIM)
    expect(GOLDEN.actionDim).toBe(OPTION_LOW_ACTION_DIM)
    expect(model.hasOptionLow).toBe(true)
    expect(model.optionLowContextDim).toBe(OPTION_LOW_CONTEXT_DIM)
    expect(model.optionLowActionDim).toBe(OPTION_LOW_ACTION_DIM)
    expect(model.optionLowLogits.length).toBe(OPTION_LOW_ACTION_DIM)
    expect(model.optionLowValue.length).toBe(1)
  })

  it('24 联合 logits 与 py golden ≤1e-4 一致', () => {
    forward()
    const diff = maxAbsDiff(GOLDEN.lowLogits, model.optionLowLogits)
    expect(diff).toBeLessThanOrEqual(1e-4)
  })

  it('context-conditioned value 与 py golden ≤1e-4 一致', () => {
    forward()
    const diff = maxAbsDiff(GOLDEN.valueLogits, model.optionLowValue)
    expect(diff).toBeLessThanOrEqual(1e-4)
  })

  it('context 被真实消费（换 option/exec 因素 ⇒ logits 变）', () => {
    forward()
    const base = [...model.optionLowLogits]
    const ctx2 = new Float32Array(OPTION_LOW_CONTEXT_DIM)
    ctx2[0] = 1 // option slot 0
    ctx2[OPTION_LOW_CONTEXT_DIM - 1] = 1 // fire=fire_before_turn 位
    forward(ctx2)
    let changed = false
    for (let i = 0; i < OPTION_LOW_ACTION_DIM; i++) {
      if (Math.abs(base[i] - model.optionLowLogits[i]) > 1e-6) changed = true
    }
    expect(changed).toBe(true)
  })

  it('context 长度不符 ⇒ 响亮拒绝（不静默截断/补零）', () => {
    expect(() => model.optionLowForward(obs, scalars, extra, new Float32Array(15))).toThrow()
  })

  it('非 option-low 权重走专用构建器 ⇒ 响亮拒绝', () => {
    type WeightsJsonArg = Parameters<typeof buildOptionLowModelFromJson>[0]
    const arch = { ...ARCH, kind: 'student' }
    expect(() =>
      buildOptionLowModelFromJson({
        arch,
        params: GOLDEN.params,
      } as unknown as WeightsJsonArg),
    ).toThrow()
  })

  it('通用 buildModelFromText 也识别 option-low（不落回 NNModel）', () => {
    const generic = buildModelFromText(JSON.stringify({ arch: ARCH, params: GOLDEN.params }))
    expect('optionLowForward' in generic).toBe(true)
  })
})

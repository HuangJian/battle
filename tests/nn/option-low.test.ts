/**
 * P′-4c option-conditioned 低层 head：动作/上下文/混合数学契约。
 *
 * 这些断言是训练侧 Python 镜像的对照锚：任何索引/混合公式漂移都先在这里红。
 */
import { describe, expect, it } from 'bun:test'
import {
  EXEC_PRIOR_EPS,
  OPTION_LOW_ACTION_DIM,
  OPTION_LOW_CONTEXT_DIM,
  OPTION_LOW_FINGERPRINT,
  decodeLowAction,
  encodeOptionLowContext,
  execPrior,
  executorActionIndex,
  headProbs,
  jointMaskFromHeads,
  lowActionIndex,
  mixtureLogp,
  mixtureProbs,
  mixtureRatio,
} from '../../src/nn/option-low'

function zeros(): Float32Array {
  return new Float32Array(OPTION_LOW_ACTION_DIM)
}

describe('P′-4c option-low contract', () => {
  it('24 动作索引 round-trip；越界响亮拒绝', () => {
    expect(OPTION_LOW_ACTION_DIM).toBe(24)
    for (let h = 0; h < 2; h++) {
      for (let m = 0; m < 4; m++) {
        for (let f = 0; f < 3; f++) {
          const a = decodeLowAction(lowActionIndex(h, m, f))
          expect(a).toEqual({ hold: h, move: m, fire: f })
        }
      }
    }
    expect(() => lowActionIndex(2, 0, 0)).toThrow()
    expect(() => decodeLowAction(24)).toThrow()
  })

  it('executor 动作编码 hold/move/fire 语义', () => {
    expect(executorActionIndex(null, false)).toBe(lowActionIndex(1, 0, 0))
    expect(executorActionIndex('left', false)).toBe(lowActionIndex(0, 2, 0))
    expect(executorActionIndex('up', true)).toBe(lowActionIndex(0, 0, 2))
    expect(executorActionIndex('up', true, true)).toBe(lowActionIndex(0, 0, 1))
    // G1：null-move 必须带真实朝向（hold=1 + 该朝向 = 不前进不转向）。
    expect(executorActionIndex(null, false, false, 'down')).toBe(lowActionIndex(1, 1, 0))
    expect(executorActionIndex(null, true, false, 'left')).toBe(lowActionIndex(1, 2, 2))
  })

  it('context(16) = option6 + age1 + exec9', () => {
    expect(OPTION_LOW_CONTEXT_DIM).toBe(16)
    const out = new Float32Array(OPTION_LOW_CONTEXT_DIM)
    const exec = executorActionIndex('right', true)
    encodeOptionLowContext(out, 3, 60, exec)
    expect(out[3]).toBe(1)
    expect(out[6]).toBeCloseTo(0.5, 6) // 60/120
    const h = decodeLowAction(exec)
    expect(out[7 + h.hold]).toBe(1)
    expect(out[9 + h.move]).toBe(1)
    expect(out[13 + h.fire]).toBe(1)
    let sum = 0
    for (const v of out) sum += v
    expect(sum).toBeCloseTo(4.5, 6) // option1 + age0.5 + hold1 + move1 + fire1
  })

  it('prior 是 ε-uniform + (1−ε) one-hot；零 logits 时 π_head=prior', () => {
    const exec = lowActionIndex(0, 1, 2)
    const prior = execPrior(exec)
    expect(prior.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
    expect(prior[exec]).toBeCloseTo(1 - EXEC_PRIOR_EPS + EXEC_PRIOR_EPS / 24, 6)
    const head = headProbs(zeros(), prior)
    for (let i = 0; i < 24; i++) expect(head[i]).toBeCloseTo(prior[i], 6)
    expect(head.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
  })

  it('μ=(1−α)onehot+α head：α=0 纯执行器、α=1 纯 head、总和恒 1', () => {
    const exec = lowActionIndex(1, 3, 0)
    const head = new Float32Array(24)
    for (let i = 0; i < 24; i++) head[i] = 1 / 24
    const mu0 = mixtureProbs(exec, head, 0)
    expect(mu0[exec]).toBe(1)
    expect(mu0.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
    const mu1 = mixtureProbs(exec, head, 1)
    expect(mu1[exec]).toBeCloseTo(1 / 24, 6)
    const mu = mixtureProbs(exec, head, 0.5)
    expect(mu[exec]).toBeCloseTo(0.5 + 0.5 / 24, 6)
    expect(mu.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
    expect(mu[exec]).toBeGreaterThanOrEqual(0.5)
  })

  it('logp / ratio 与 μ 精确对账', () => {
    const exec = lowActionIndex(0, 0, 2)
    const prior = execPrior(exec)
    const logits = new Float32Array(24)
    logits[lowActionIndex(1, 2, 0)] = 1.5
    const head = headProbs(logits, prior)
    const mu = mixtureProbs(exec, head, 0.4)
    for (let a = 0; a < 24; a++) {
      expect(mixtureLogp(exec, head, 0.4, a)).toBeCloseTo(Math.log(mu[a]), 6)
      expect(mixtureRatio(exec, head, mu[a], 0.4, a)).toBeCloseTo(1, 6)
    }
  })

  it('joint mask = hold ∩ move ∩ fire（9→24）', () => {
    const hold = [1, 1]
    const move = [1, 1, 1, 1]
    const fire = [1, 0, 1] // 只有 fire=1 被掩
    const mask = jointMaskFromHeads(hold, move, fire)
    expect(mask.length).toBe(24)
    expect(mask[lowActionIndex(0, 0, 1)]).toBe(0)
    expect(mask[lowActionIndex(1, 3, 2)]).toBe(1)
    const hold2 = [1, 0]
    const mask2 = jointMaskFromHeads(hold2, move, fire)
    expect(mask2[lowActionIndex(1, 0, 0)]).toBe(0)
    expect(mask2[lowActionIndex(0, 0, 0)]).toBe(1)
  })

  it('schema 指纹与 Python 同锚', () => {
    expect(OPTION_LOW_FINGERPRINT).toBe('4560eaa2')
  })
})

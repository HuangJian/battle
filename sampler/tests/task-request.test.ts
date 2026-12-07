import { describe, expect, it } from 'bun:test'
import {
  parseTaskQuery,
  taskKeyPartsOf,
  validateTaskRequestLate,
  type TaskRequest,
} from '../agent/task-request'

const BASE = 'iterId=it1&wver=abc123&stage=2000&seed=7&maxTicks=1000'

function parse(query: string): TaskRequest {
  const parsed = parseTaskQuery(new URLSearchParams(query))
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.request
}

function earlyError(query: string): string {
  const parsed = parseTaskQuery(new URLSearchParams(query))
  if (parsed.ok) throw new Error('expected parse failure')
  return parsed.error
}

describe('parseTaskQuery 默认值与旧 parseInt 语义', () => {
  it('缺省值逐字段保持旧 handler 口径', () => {
    const req = parse(BASE)
    expect(req).toMatchObject({
      iterId: 'it1',
      wver: 'abc123',
      stage: 2000,
      seed: 7,
      maxTicks: 1000,
      difficulty: 'hard',
      mode: 'rollout',
      kind: 'rollout',
      policy: 'nn',
      replan: 0,
      replanTicks: 0,
      heartbeat: 240,
      goalCoarse: false,
      dodge: '',
      labelMode: '',
      wins: '1',
      nearMiss: '3',
      course: '',
      stageJson: '',
      livesOverride: '',
      playerLevel: '',
      courseFp: '',
      decisionEvents: false,
      decisionK: 10,
      decisionKRaw: null,
      skipSteelOnlyShots: false,
      breakBricksOnPath: false,
      suppressUselessFire: false,
      suppressLeadMissFire: false,
      openingConnect: false,
      corpusFmt: 'full',
      corpusFmtRaw: null,
      targetMode: '',
      targetModeRaw: null,
      optionLayer: null,
      optionAlpha: 0.5,
      optionAlphaRaw: '',
    })
  })

  it('数值仍走 parseInt（12abc → 12、0120 → 120）；非法 heartbeat 仍保留 NaN', () => {
    const req = parse(
      `${BASE}&replan=12abc&replanTicks=0120&decisionK=05&heartbeat=garbage&optionAlpha=0.250`,
    )
    expect(req.replan).toBe(12)
    expect(req.replanTicks).toBe(120)
    expect(req.decisionK).toBe(5)
    expect(req.decisionKRaw).toBe('05')
    expect(Number.isNaN(req.heartbeat)).toBe(true)
    expect(req.optionAlpha).toBe(0.25)
    expect(req.optionAlphaRaw).toBe('0.250')
  })

  it('mode/kind/policy 保持 string：未知值不新增枚举 400（仍由旧 fallback 消费）', () => {
    const req = parse(`${BASE}&mode=weird&kind=weird&policy=weird`)
    expect(req.mode).toBe('weird')
    expect(req.kind).toBe('weird')
    expect(req.policy).toBe('weird')
  })

  it('stageJson 只算 hash，不在这里判合法性（late 负责）', () => {
    const req = parse(`${BASE}&stageJson=%7B%22version%22%3A1%7D`)
    expect(req.stageJson).toBe('{"version":1}')
    expect(taskKeyPartsOf(req).sjHash).toHaveLength(16)
    expect(validateTaskRequestLate(req)).toBeNull()
  })
})

describe('parseTaskQuery 前段 400（权重 409 之前）', () => {
  it('labelMode 非法', () => {
    expect(earlyError(`${BASE}&labelMode=bad`)).toBe('labelMode invalid: bad')
  })

  it('bc-v6 只收 argmax/sampled', () => {
    expect(earlyError(`${BASE}&mode=bc-v6&labelMode=greedy`)).toBe(
      'labelMode invalid for bc-v6: greedy',
    )
  })

  it('缺 iterId / wver / 非整数 stage/seed/maxTicks', () => {
    expect(earlyError(BASE.replace('iterId=it1&', ''))).toBe('missing/invalid query params')
    expect(earlyError(BASE.replace('wver=abc123&', ''))).toBe('missing/invalid query params')
    expect(earlyError(BASE.replace('stage=2000', 'stage=abc'))).toBe('missing/invalid query params')
    expect(earlyError(BASE.replace('seed=7', 'seed='))).toBe('missing/invalid query params')
    expect(earlyError(BASE.replace('maxTicks=1000', 'maxTicks=abc'))).toBe(
      'missing/invalid query params',
    )
  })

  it('replanTicks 越界', () => {
    expect(earlyError(`${BASE}&replanTicks=-1`)).toBe('replanTicks invalid: -1')
    expect(earlyError(`${BASE}&replanTicks=3601`)).toBe('replanTicks invalid: 3601')
  })

  it('eval-gate：α 非法 / kind 非 eval / 缺 optionWver / optionKind 非 option', () => {
    const gate = `${BASE}&mode=eval-gate&kind=eval&optionWver=ow`
    expect(earlyError(`${gate}&optionAlpha=1.1`)).toBe('optionAlpha invalid: 1.1')
    expect(earlyError(`${BASE}&mode=eval-gate&kind=rollout&optionWver=ow`)).toBe(
      'eval-gate requires kind=eval',
    )
    expect(earlyError(`${BASE}&mode=eval-gate&kind=eval`)).toBe('eval-gate requires optionWver')
    expect(earlyError(`${gate}&optionKind=low`)).toBe('eval-gate requires optionKind=option')
  })

  it('option-low：缺 optionWver / 空 optionKind', () => {
    expect(earlyError(`${BASE}&kind=option-low`)).toBe('rollout requires optionWver')
    expect(earlyError(`${BASE}&kind=option-low&optionWver=ow&optionKind=`)).toBe(
      'option-low requires optionKind',
    )
  })
})

describe('validateTaskRequestLate 后段 400（权重 409 之后）', () => {
  function lateError(query: string): string {
    const error = validateTaskRequestLate(parse(`${BASE}&${query}`))
    if (error === null) throw new Error('expected late failure')
    return error
  }

  it('decisionK 非法用原始字节报错', () => {
    expect(lateError('decisionK=abc')).toBe('decisionK invalid: abc')
    expect(lateError('decisionK=0')).toBe('decisionK invalid: 0')
  })

  it('targetMode 只收 defense，且只允许 intent/option-low/hier-option', () => {
    expect(lateError('targetMode=nearest')).toBe('targetMode invalid: nearest')
    expect(lateError('targetMode=defense')).toBe(
      'targetMode=defense 只支持 mode=rollout & kind=intent|option-low（或 mode=eval & policy=hier-option）',
    )
    expect(validateTaskRequestLate(parse(`${BASE}&kind=intent&targetMode=defense`))).toBeNull()
  })

  it('corpusFmt 非法值 / replay 不支持 eval/BC/goal', () => {
    expect(lateError('corpusFmt=xx')).toBe('corpusFmt invalid: xx')
    expect(lateError('mode=eval&corpusFmt=replay')).toBe(
      'corpusFmt=replay 只支持 RL rollout（eval/BC/goal 强制 full）',
    )
  })

  it('两个空枪门互斥', () => {
    expect(lateError('suppressUselessFire=1&suppressLeadMissFire=1')).toBe(
      'suppressUselessFire 与 suppressLeadMissFire 同机制，不得同时开启',
    )
  })

  it('stageJson 非法或超长', () => {
    expect(lateError('stageJson=%7Bbad')).toBe('stageJson invalid/oversized')
    expect(lateError(`stageJson=${'x'.repeat(16385)}`)).toBe('stageJson invalid/oversized')
  })

  it('合法 targetMode/corpusFmt/stageJson 通过', () => {
    expect(
      validateTaskRequestLate(
        parse(
          `${BASE}&kind=intent&targetMode=defense&corpusFmt=replay&stageJson=%7B%22a%22%3A1%7D`,
        ),
      ),
    ).toBeNull()
  })
})

/**
 * W2-1 对拍：旧 handler 的**前段校验**（权重 409 之前）独立重实现。
 *
 * 只复刻「通过/拒绝 + 文案」，不复用新 parser 的任何代码；URL 矩阵覆盖每个分支。
 * 旧实现已随 W4 删除，这里保留其判据作为契约 oracle（plan W2-1 的验证要求）。
 */
function oldEarlyVerdict(sp: URLSearchParams): { ok: true } | { ok: false; error: string } {
  const iterId = sp.get('iterId') ?? ''
  const wver = sp.get('wver') ?? ''
  const stage = parseInt(sp.get('stage') ?? '', 10)
  const seed = parseInt(sp.get('seed') ?? '', 10)
  const maxTicks = parseInt(sp.get('maxTicks') ?? '', 10)
  const mode = sp.get('mode') ?? 'rollout'
  const isEvalGate = mode === 'eval-gate'
  const labelMode = sp.get('labelMode') ?? (mode === 'bc-v6' ? 'argmax' : '')
  if (labelMode && !['argmax', 'sampled', 'greedy'].includes(labelMode))
    return { ok: false, error: `labelMode invalid: ${labelMode}` }
  if (mode === 'bc-v6' && labelMode !== 'argmax' && labelMode !== 'sampled')
    return { ok: false, error: `labelMode invalid for bc-v6: ${labelMode}` }
  if (
    !iterId ||
    !wver ||
    !Number.isInteger(stage) ||
    !Number.isInteger(seed) ||
    !Number.isInteger(maxTicks)
  )
    return { ok: false, error: 'missing/invalid query params' }

  const kind = sp.get('kind') ?? 'rollout'
  const replanTicks = parseInt(sp.get('replanTicks') ?? '0', 10)
  if (replanTicks < 0 || replanTicks > 3600)
    return { ok: false, error: `replanTicks invalid: ${replanTicks}` }
  const optionWver = sp.get('optionWver') ?? ''
  const optionKind = sp.get('optionKind') ?? 'option'
  const optionAlphaRaw = sp.get('optionAlpha')
  const optionAlpha = optionAlphaRaw === null ? 0.5 : Number(optionAlphaRaw)
  if (isEvalGate && !(Number.isFinite(optionAlpha) && optionAlpha >= 0 && optionAlpha <= 1))
    return { ok: false, error: `optionAlpha invalid: ${optionAlphaRaw}` }
  if (isEvalGate && kind !== 'eval') return { ok: false, error: 'eval-gate requires kind=eval' }
  if ((kind === 'option-low' || isEvalGate) && !optionWver)
    return { ok: false, error: `${mode} requires optionWver` }
  if (isEvalGate && optionKind !== 'option')
    return { ok: false, error: 'eval-gate requires optionKind=option' }
  if (kind === 'option-low' && !optionKind)
    return { ok: false, error: 'option-low requires optionKind' }
  return { ok: true }
}

describe('W2-1 对拍：旧 handler 前段校验 vs parseTaskQuery', () => {
  const cases = [
    BASE,
    '',
    `${BASE}&labelMode=nope`,
    `${BASE}&mode=bc-v6`,
    `${BASE}&mode=bc-v6&labelMode=greedy`,
    `${BASE}&stage=12abc`,
    `${BASE}&seed=`,
    `${BASE}&replanTicks=-1`,
    `${BASE}&replanTicks=3601`,
    `${BASE}&mode=eval-gate`,
    `${BASE}&mode=eval-gate&kind=eval&optionWver=ow&optionAlpha=1.5`,
    `${BASE}&mode=eval-gate&kind=eval&optionWver=ow&optionAlpha=0`,
    `${BASE}&mode=eval-gate&kind=eval&optionWver=ow&optionKind=other`,
    `${BASE}&kind=option-low`,
    `${BASE}&kind=option-low&optionWver=ow&optionKind=`,
    `${BASE}&kind=option-low&optionWver=ow&optionKind=option`,
  ]

  for (const query of cases) {
    it(`同判：${query || '<空>'}`, () => {
      const sp = new URLSearchParams(query)
      const old = oldEarlyVerdict(sp)
      const parsed = parseTaskQuery(sp)
      if (old.ok) {
        expect(parsed.ok).toBe(true)
      } else {
        expect(parsed.ok).toBe(false)
        if (!parsed.ok) expect(parsed.error).toBe(old.error)
      }
    })
  }
})

import { describe, expect, it } from 'bun:test'
import { taskKeyOf, type TaskKeyParts } from '../agent/task-request'

/**
 * 完整键串 golden（8 条）：taskKey 是提交端/轮询端/Python 三处共享的跨端契约。
 * 这里直接固化完整字节，任何顺序/分隔符/截断变化都必须同时改三处并说明。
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

describe('taskKey 完整键 golden', () => {
  it('1. 最小键：iter:mode:kind:stage:seed', () => {
    expect(taskKeyOf(parts())).toBe('it1:rollout:rollout:2000:7')
  })

  it('2. stageJson + courseFp：sjHash 全写、courseFp 截 16 并加 c 前缀', () => {
    expect(taskKeyOf(parts({ sjHash: 'abcdef1234567890', courseFp: '0123456789abcdefXYZ' }))).toBe(
      'it1:rollout:rollout:2000:7:abcdef1234567890:0123456789abcdef',
    )
  })

  it('3. 只有 courseFp：c<16> 紧贴 seed', () => {
    expect(taskKeyOf(parts({ courseFp: 'c0ffee1234567890extra' }))).toBe(
      'it1:rollout:rollout:2000:7:cc0ffee1234567890',
    )
  })

  it('4. 决策事件 + 决策周期 + BC 标签：de1→k5→lmargmax', () => {
    expect(taskKeyOf(parts({ mode: 'bc-v6', de: 'de1', dk: '5', lm: 'argmax' }))).toBe(
      'it1:bc-v6:rollout:2000:7:de1:k5:lmargmax',
    )
  })

  it('5. 四个评估开关：skipSteelShots→breakBricks→B8→B10', () => {
    expect(taskKeyOf(parts({ mode: 'eval', sso: '1', bbo: '1', suf: '1', slm: '1' }))).toBe(
      'it1:eval:rollout:2000:7:skipSteelShots:breakBricks:suppressUselessFire:suppressLeadMissFire',
    )
  })

  it('6. intent target：tmdefense 在评估开关之后', () => {
    expect(taskKeyOf(parts({ kind: 'intent', tm: 'defense' }))).toBe(
      'it1:rollout:intent:2000:7:tmdefense',
    )
  })

  it('7. option 第二层 + α + 承诺时长：ow 截 16 → oa 原字节 → rp', () => {
    expect(
      taskKeyOf(
        parts({
          kind: 'option-low',
          tm: 'defense',
          ow: 'abcdef0123456789ff',
          oa: '0.250',
          rp: '0120',
        }),
      ),
    ).toBe('it1:rollout:option-low:2000:7:tmdefense:owabcdef0123456789:oa0.250:rp0120')
  })

  it('8. 全后缀：顺序 de→k→lm→sso→bbo→suf→slm→oc→cfr→tm→ow→oa→rp', () => {
    expect(
      taskKeyOf(
        parts({
          mode: 'eval-gate',
          kind: 'eval',
          sjHash: 'abcdef1234567890',
          courseFp: 'c0ffee1234567890',
          de: 'de1',
          dk: '5',
          lm: 'greedy',
          sso: '1',
          bbo: '1',
          suf: '1',
          slm: '1',
          oc: '1',
          cf: 'replay',
          tm: 'defense',
          ow: 'abcdef0123456789ff',
          oa: '0.250',
          rp: '120',
        }),
      ),
    ).toBe(
      'it1:eval-gate:eval:2000:7:abcdef1234567890:c0ffee1234567890' +
        ':de1:k5:lmgreedy:skipSteelShots:breakBricks:suppressUselessFire' +
        ':suppressLeadMissFire:hybridOpen:cfr:tmdefense:owabcdef0123456789:oa0.250:rp120',
    )
  })
})

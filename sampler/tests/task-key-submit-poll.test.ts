import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { parseTaskQuery, pollTaskKeyParts, taskKeyOf, taskKeyPartsOf } from '../agent/task-request'

/**
 * 提交端（/v1/task）与轮询端（/v1/result）必须对同一任务算出同一个 key，
 * 否则异步任务永远 404。矩阵直接跑两个真实 mapper。
 *
 * 2026-12-07 修复：`replanTicks` 两端共用 `replanKey()`（parseInt 后 >0 才写 rp）。
 * 旧提交端已经写 `rp120`，所以轮询端规范化对旧缓存键是兼容的；`0120/0/abc` 不再分叉。
 */
function submitKey(query: string): string {
  const parsed = parseTaskQuery(new URLSearchParams(query))
  if (!parsed.ok) throw new Error(parsed.error)
  return taskKeyOf(taskKeyPartsOf(parsed.request))
}

function pollKey(query: string): string {
  return taskKeyOf(pollTaskKeyParts(new URLSearchParams(query)))
}

const BASE = 'iterId=it1&wver=abc123&stage=2000&seed=7&maxTicks=1000&mode=rollout&kind=rollout'

function same(extra: string): void {
  expect(submitKey(`${BASE}&${extra}`)).toBe(pollKey(`${BASE}&${extra}`))
}

describe('submit/poll taskKey 同键矩阵', () => {
  it('最小任务：两端同键', () => {
    expect(submitKey(BASE)).toBe('it1:rollout:rollout:2000:7')
    expect(pollKey(BASE)).toBe('it1:rollout:rollout:2000:7')
  })

  it('α=0.250：提交端用原始字节，两端同键（不规范化成 0.25）', () => {
    const q = `${BASE}&optionWver=abcdef0123456789ff&optionAlpha=0.250`
    expect(submitKey(q)).toBe('it1:rollout:rollout:2000:7:owabcdef0123456789:oa0.250')
    expect(pollKey(q)).toBe(submitKey(q))
  })

  it('α / replanTicks 空串：两端都无后缀', () => {
    same('optionAlpha=&replanTicks=')
  })

  it('replanTicks=120：两端都规范化成 rp120', () => {
    const q = `${BASE}&replanTicks=120`
    expect(submitKey(q)).toBe('it1:rollout:rollout:2000:7:rp120')
    expect(pollKey(q)).toBe(submitKey(q))
  })

  it('跨端兼容：replanTicks=0120 两端都规范化为 rp120（旧缓存键仍命中）', () => {
    const q = `${BASE}&replanTicks=0120`
    expect(submitKey(q)).toBe('it1:rollout:rollout:2000:7:rp120')
    expect(pollKey(q)).toBe('it1:rollout:rollout:2000:7:rp120')
    expect(submitKey(q)).toBe(pollKey(q))
  })

  it('跨端兼容：replanTicks=0 两端都无 rp 后缀（不再出现无法命中的 rp0）', () => {
    const q = `${BASE}&replanTicks=0`
    expect(submitKey(q)).toBe('it1:rollout:rollout:2000:7')
    expect(pollKey(q)).toBe('it1:rollout:rollout:2000:7')
    expect(submitKey(q)).toBe(pollKey(q))
  })

  it('跨端兼容：replanTicks=120.5 / abc 两端都按 parseInt + >0 规则', () => {
    const decimal = `${BASE}&replanTicks=120.5`
    expect(submitKey(decimal)).toBe('it1:rollout:rollout:2000:7:rp120')
    expect(pollKey(decimal)).toBe(submitKey(decimal))
    const nan = `${BASE}&replanTicks=abc`
    expect(submitKey(nan)).toBe('it1:rollout:rollout:2000:7')
    expect(pollKey(nan)).toBe(submitKey(nan))
  })

  it('decisionK=05：两端都规范化成 k5（与 replanTicks 的 parseInt 路径不同）', () => {
    const q = `${BASE}&decisionK=05`
    expect(submitKey(q)).toBe('it1:rollout:rollout:2000:7:k5')
    expect(pollKey(q)).toBe(submitKey(q))
  })

  it('stageJson：提交端算 hash、轮询端读 stageJsonHash，两端同键', () => {
    const stageJson = '{"version":1}'
    const hash = createHash('sha256').update(stageJson).digest('hex').slice(0, 16)
    const submit = `${BASE}&stageJson=${encodeURIComponent(stageJson)}`
    const poll = `${BASE}&stageJsonHash=${hash}`
    expect(submitKey(submit)).toBe(`it1:rollout:rollout:2000:7:${hash}`)
    expect(pollKey(poll)).toBe(submitKey(submit))
  })

  it('全部后缀并存：两端同键（顺序 de→k→lm→sso→bbo→suf→slm→oc→cfr→tm→ow→oa→rp）', () => {
    const stageJson = '{"version":1}'
    const hash = createHash('sha256').update(stageJson).digest('hex').slice(0, 16)
    const suffixes =
      `stageJson=${encodeURIComponent(stageJson)}&stageJsonHash=${hash}` +
      '&decisionEvents=1&decisionK=5&labelMode=argmax' +
      '&skipSteelOnlyShots=1&breakBricksOnPath=1' +
      '&suppressUselessFire=1&suppressLeadMissFire=1&openingConnect=1' +
      '&corpusFmt=replay&targetMode=defense&optionWver=abcdef0123456789ff' +
      '&optionAlpha=0.250&replanTicks=120'
    const q = `${BASE}&${suffixes}`
    const expected =
      `it1:rollout:rollout:2000:7:${hash}:de1:k5:lmargmax:skipSteelShots:breakBricks` +
      ':suppressUselessFire:suppressLeadMissFire:hybridOpen:cfr:tmdefense' +
      ':owabcdef0123456789:oa0.250:rp120'
    expect(submitKey(q)).toBe(expected)
    expect(pollKey(q)).toBe(expected)
  })
})

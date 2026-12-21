import { describe, expect, it } from 'bun:test'
import {
  defaultLabelDir,
  defaultReplaysPath,
  parseGameCount,
  replaySetTag,
  requestedGameCount,
} from '../../tools/sim/human-replay/last100-cmp-config'

describe('last100-cmp CLI config', () => {
  it('--games accepts any positive game count and clamps to the replay file', () => {
    expect(parseGameCount(['--games', '222'], 222)).toBe(222)
    expect(parseGameCount(['--games', '202'], 222)).toBe(202)
    expect(parseGameCount([], 222)).toBe(222) // 缺省 = 全文件
    expect(parseGameCount(['--games', '999'], 222)).toBe(222)
    expect(parseGameCount(['--games', '0'], 222)).toBe(1)
    expect(parseGameCount(['--games', 'nope'], 222)).toBe(222)
  })

  it('infers the replay file for --games without an explicit ndjson path', () => {
    expect(requestedGameCount(['--games', '222'])).toBe(222)
    expect(requestedGameCount([])).toBeUndefined()
    expect(defaultReplaysPath(222)).toBe('nn-demo/human-classic35-hard-x222.ndjson')
    expect(defaultReplaysPath(undefined)).toBe('nn-demo/human-classic35-hard-x202.ndjson')
  })

  it('infers the replay-set tag from the corpus filename', () => {
    expect(replaySetTag('nn-demo/human-classic35-hard-x222.ndjson')).toBe('x222')
    expect(replaySetTag('nn-demo/human-classic35-hard-x202.ndjson')).toBe('x202')
    expect(replaySetTag('tmp/custom.ndjson')).toBe('')
  })

  it('defaults the label directory to the inferred replay set', () => {
    expect(defaultLabelDir('nn-demo/human-classic35-hard-x222.ndjson', 222)).toBe(
      'tmp/human-goal-labels-x222',
    )
    expect(defaultLabelDir('nn-demo/human-classic35-hard-x202.ndjson', 202)).toBe(
      'tmp/human-goal-labels-x202',
    )
    expect(defaultLabelDir('tmp/custom.ndjson', 222)).toBe('tmp/human-goal-labels-x222')
  })
})

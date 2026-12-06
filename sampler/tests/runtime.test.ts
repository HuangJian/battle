import { describe, expect, it } from 'bun:test'
import { createResultCache } from '../agent/result-cache'
import { createAgentRuntime } from '../agent/runtime'

function cache() {
  return createResultCache({ maxBytes: 1024, maxItems: 2 })
}

describe('AgentRuntime 骨架', () => {
  it('可注入 startedAt/bootId，其余状态归零', () => {
    const rt = createAgentRuntime({ cache: cache(), startedAt: 1234, bootId: 'abcd1234' })
    expect(rt.startedAt).toBe(1234)
    expect(rt.bootId).toBe('abcd1234')
    expect(rt.activeServer).toBeNull()
    expect(rt.restartPending).toBe(false)
    expect(rt.pendingChildPid).toBeNull()
    expect(rt.updating).toBe(false)
    expect(rt.instanceGuard).toBe('fresh')
    expect(rt.authKey).toBeNull()
    expect(rt.runner).toBeNull()
    expect(rt.gamesDoneTotal).toBe(0)
    expect(rt.cancelledTotal).toBe(0)
    expect(rt.rejectedCount).toBe(0)
    expect(rt.lastError).toBe('')
    expect(rt.gameSeq).toBe(0)
    expect(rt.missLog).toEqual({ at: 0, suppressed: 0 })
  })

  it('缺省 bootId 是 8 hex；两次构造状态互不共享', () => {
    const a = createAgentRuntime({ cache: cache() })
    const b = createAgentRuntime({ cache: cache() })
    expect(a.bootId).toMatch(/^[0-9a-f]{8}$/)
    a.updating = true
    a.instanceGuard = 'handoff'
    a.authKey = 'secret'
    expect(b.updating).toBe(false)
    expect(b.instanceGuard).toBe('fresh')
    expect(b.authKey).toBeNull()
    a.missLog.suppressed = 2
    expect(b.missLog.suppressed).toBe(0)
  })
})

import { describe, expect, it } from 'bun:test'
import path from 'node:path'
import {
  AGENT_AUTH_PATH,
  BUNDLE_DIR,
  LEGACY_AGENT_AUTH_PATH,
  LOCK_PATH,
  WORK_DIR,
} from '../agent/paths'
import { LOCK_NAME } from '../single-instance'

describe('agent/paths 单一来源', () => {
  it('authKey 仍是 sampler/agent.auth，legacy 仍是 tools/agent/agent.auth', () => {
    expect(path.basename(AGENT_AUTH_PATH)).toBe('agent.auth')
    expect(path.basename(path.dirname(AGENT_AUTH_PATH))).toBe('sampler')
    expect(LEGACY_AGENT_AUTH_PATH.endsWith(path.join('tools', 'agent', 'agent.auth'))).toBe(true)
  })

  it('锁与 bundle 都住在 WORK_DIR 下', () => {
    expect(LOCK_PATH).toBe(path.join(WORK_DIR, LOCK_NAME))
    expect(BUNDLE_DIR).toBe(path.join(WORK_DIR, 'node-bundle'))
  })
})

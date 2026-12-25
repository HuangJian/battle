import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * source-invariants.test.ts — 仅存的少量源码文本守卫（全仓 ≤8 条，`scripts/audit-duplication.ts`
 * 负责计数）。每条都写明防的是哪个事故；能行为测的一律行为测。
 */
const SRC = join(import.meta.dir, '../../src/notebook-companion')
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8')
const HOST = read('app/roles/host.ts')
const SINGLE = read('app/roles/single.ts')
const stripComments = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
const SHARED = stripComments(
  [
    read('app/role/console.ts'),
    read('app/role/schedule.ts'),
    read('app/role/session.ts'),
    read('app/role/ports.ts'),
    read('app/role/hub-notify.ts'),
  ].join('\n'),
)
const BOOT = read('app/boot.ts')
const SHIP_LOOP = read('app/ship-loop.ts')
const LOG_SHIPPER = read('log-shipper.ts')
const OP_LOG = read('app/op-log.ts')

describe('源码不变量（≤8 条）', () => {
  it('两个角色都走 role/* 单份接线（事故：一侧接线漏升级，行为分叉）', () => {
    // 1/7 条：host 与 single 必须都 import role/console
    expect(
      HOST.includes("from '../role/console'") && SINGLE.includes("from '../role/console'"),
    ).toBe(true)
    // 2/7 条：host 与 single 必须都 import role/schedule
    expect(
      HOST.includes("from '../role/schedule'") && SINGLE.includes("from '../role/schedule'"),
    ).toBe(true)
    // 3/7 条：host 与 single 必须都 import role/session
    expect(
      HOST.includes("from '../role/session'") && SINGLE.includes("from '../role/session'"),
    ).toBe(true)
  })

  it('共享接线内不按角色分叉（事故：差异漏进共享模块，RolePorts 形同虚设）', () => {
    // 4/7 条
    expect(/\brole\s*[!=]==/.test(SHARED)).toBe(false)
  })

  it('boot.ts 不写 document.title、不直接起 timer（事故：状态进标题、卸载漏清 timer）', () => {
    // 5/7 条
    expect(BOOT.includes('document.title')).toBe(false)
    // 6/7 条
    expect(/set(Interval|Timeout)/.test(BOOT)).toBe(false)
  })

  it('搬运器不 import op-log（事故：操作日志污染搬运游标/epoch）', () => {
    // 7/7 条
    expect(
      !SHIP_LOOP.includes('op-log') &&
        !LOG_SHIPPER.includes('op-log') &&
        !OP_LOG.includes('log-shipper') &&
        !OP_LOG.includes('createShipState'),
    ).toBe(true)
  })
})

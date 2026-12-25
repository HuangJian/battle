import { describe, expect, it } from 'bun:test'
import { ConfigError, parseAgentArgs, usage, type AgentConfigDefaults } from '../agent/config'

const DEFAULTS: AgentConfigDefaults = {
  workers: 8,
  poolIdleMs: 1_800_000,
  poolFloor: 4,
  admissionWaitMs: 12_000,
  admissionQueueMax: 32,
}

const parse = (argv: readonly string[]) => parseAgentArgs(argv, DEFAULTS)

describe('agent/config：默认值与表驱动解析', () => {
  it('空 argv 返回全部缺省（workers 等来自调用方注入的默认值）', () => {
    expect(parse([])).toMatchObject({
      port: 8443,
      workers: 8,
      poolIdleMs: 1_800_000,
      poolFloor: 4,
      cacheMaxBytes: 2048 * 1024 * 1024,
      cacheMaxItems: 32,
      admissionWaitMs: 12_000,
      admissionQueueMax: 32,
      diskFloorOverride: null,
      diskWarnOverride: null,
      forceBun: false,
      persistEnabled: true,
      prewarmEnabled: true,
      allowJobs: false,
      devCode: false,
      takeover: false,
      help: false,
      unknown: [],
    })
  })

  it('所有无值开关只置位，不需要额外参数', () => {
    expect(
      parse([
        '--no-node',
        '--no-persist',
        '--no-prewarm',
        '--allow-jobs',
        '--dev-code',
        '--takeover',
      ]),
    ).toMatchObject({
      forceBun: true,
      persistEnabled: false,
      prewarmEnabled: false,
      allowJobs: true,
      devCode: true,
      takeover: true,
    })
  })

  it('未知 --flag 收进 unknown；位置参数（bun test 路径）静默忽略', () => {
    const cfg = parse(['--wat', '1', 'sampler/tests/config.test.ts', '--workers', '2'])
    expect(cfg.unknown).toEqual(['--wat'])
    expect(cfg.workers).toBe(2)
  })

  it('--help 优先：同行有坏值也返回 help（不再抛 ConfigError）', () => {
    const cfg = parse(['--workers', '--help'])
    expect(cfg.help).toBe(true)
    expect(cfg.unknown).toEqual([])
  })

  it('usage 覆盖全部 flag，且不再出现旧 tools/dist 路径', () => {
    const text = usage()
    for (const flag of [
      '--port',
      '--workers',
      '--cache-mb',
      '--max-cache-items',
      '--admission-wait-ms',
      '--admission-queue-max',
      '--pool-idle-ms',
      '--pool-floor',
      '--disk-floor-mb',
      '--disk-warn-mb',
      '--no-node',
      '--no-persist',
      '--no-prewarm',
      '--allow-jobs',
      '--dev-code',
      '--takeover',
      '--print-code-hash',
      '--print-code-hash-files',
      '--help',
    ])
      expect(text).toContain(flag)
    expect(text).toContain('sampler/sampler-agent.ts')
    expect(text).not.toContain('tools/dist')
  })
})

describe('agent/config：缺值与 NaN 一律 ConfigError', () => {
  const numericFlags = [
    '--port',
    '--workers',
    '--cache-mb',
    '--max-cache-items',
    '--admission-wait-ms',
    '--admission-queue-max',
    '--pool-idle-ms',
    '--pool-floor',
  ]

  for (const flag of numericFlags) {
    it(`${flag} 缺值`, () => {
      expect(() => parse([flag])).toThrow(ConfigError)
      expect(() => parse([flag])).toThrow(`${flag} 需要整数值`)
    })

    it(`${flag} 非整数`, () => {
      expect(() => parse([flag, 'abc'])).toThrow(ConfigError)
      expect(() => parse([flag, 'abc'])).toThrow(`${flag} 需要整数值，收到 abc`)
    })
  }

  it('--disk-floor-mb / --disk-warn-mb 的 NaN 留给磁盘段校验（既有文案）', () => {
    expect(Number.isNaN(parse(['--disk-floor-mb', 'abc']).diskFloorOverride)).toBe(true)
    expect(Number.isNaN(parse(['--disk-warn-mb', 'abc']).diskWarnOverride)).toBe(true)
  })
})

describe('agent/config：边界（保留旧 clamp，port 响亮失败）', () => {
  it('--workers / --cache-mb / --max-cache-items / --pool-floor 低于下界夹到 1', () => {
    expect(parse(['--workers', '0']).workers).toBe(1)
    expect(parse(['--workers', '-5']).workers).toBe(1)
    expect(parse(['--cache-mb', '0']).cacheMaxBytes).toBe(1024 * 1024)
    expect(parse(['--max-cache-items', '0']).cacheMaxItems).toBe(1)
    expect(parse(['--pool-floor', '0']).poolFloor).toBe(1)
  })

  it('--admission-* / --pool-idle-ms 低于 0 夹到 0', () => {
    expect(parse(['--admission-wait-ms', '-1']).admissionWaitMs).toBe(0)
    expect(parse(['--admission-queue-max', '-1']).admissionQueueMax).toBe(0)
    expect(parse(['--pool-idle-ms', '-1']).poolIdleMs).toBe(0)
  })

  it('port 只接受 1..65535', () => {
    expect(() => parse(['--port', '0'])).toThrow(ConfigError)
    expect(() => parse(['--port', '65536'])).toThrow(ConfigError)
    expect(parse(['--port', '65535']).port).toBe(65535)
  })

  it('cache-mb 按 MB 换算，磁盘覆盖原样保留整数', () => {
    expect(parse(['--cache-mb', '2']).cacheMaxBytes).toBe(2 * 1024 * 1024)
    expect(parse(['--disk-floor-mb', '1024']).diskFloorOverride).toBe(1024)
    expect(parse(['--disk-warn-mb', '4096']).diskWarnOverride).toBe(4096)
  })
})

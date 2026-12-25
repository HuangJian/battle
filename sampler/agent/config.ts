/**
 * agent/config.ts — sampler-agent 的 CLI 契约（纯函数、表驱动、fail-fast）。
 *
 * 为什么独立：CLI 解析是启动期唯一允许 `process.exit` 的地方；抽成纯函数后可以在单测里
 * 表驱动覆盖缺值/坏值/边界，不用 spawn 整个服务。bootstrap 只负责把 `ConfigError`
 * 打成 usage + exit(2)。
 *
 * 纪律（plan/sampler-engineering-refactor.plan.md W1）：
 *  - 缺值 / 非整数 → ConfigError；`--workers` / `--cache-mb` / `--max-cache-items` /
 *    `--pool-floor` 低于下界时保留旧行为「夹到 1」；其余数值下界为 0。
 *  - 位置参数（`bun test` 的测试文件路径）静默忽略；未知 `--flag` 收集后由 bootstrap 告警。
 *  - `--disk-floor-mb` / `--disk-warn-mb` 只解析、不在本模块做范围校验：生效值与
 *    `warn ≥ floor + 512` 的关系仍由 sampler-agent 的磁盘段校验（保持既有文案与退出码）。
 */

export interface AgentConfigDefaults {
  readonly workers: number
  readonly poolIdleMs: number
  readonly poolFloor: number
  readonly admissionWaitMs: number
  readonly admissionQueueMax: number
}

export interface AgentConfig {
  readonly port: number
  readonly workers: number
  readonly poolIdleMs: number
  readonly poolFloor: number
  readonly cacheMaxBytes: number
  readonly cacheMaxItems: number
  readonly admissionWaitMs: number
  readonly admissionQueueMax: number
  readonly diskFloorOverride: number | null
  readonly diskWarnOverride: number | null
  readonly forceBun: boolean
  readonly persistEnabled: boolean
  readonly prewarmEnabled: boolean
  /** ad-hoc 作业开关（默认关；开启 = 允许节点执行任意 bundle 入口代码）。 */
  readonly allowJobs: boolean
  /** dev 代码快照开关（默认关；开启 = `/v1/code` 可切换节点执行代码）。 */
  readonly devCode: boolean
  readonly jobMaxWorkers: number
  readonly jobIdleMs: number
  readonly takeover: boolean
  readonly help: boolean
  readonly printCodeHash: boolean
  readonly printCodeHashFiles: boolean
  readonly unknown: readonly string[]
}

import { DISK_FLOOR_MB, DISK_HYST_MB, DISK_WARN_MB } from './disk'

/** CLI + 磁盘生效阈值：启动后冻结，后续不再有可写配置。 */
export interface ResolvedAgentConfig extends AgentConfig {
  readonly diskFloorMb: number
  readonly diskWarnMb: number
}

/**
 * 把解析结果落成生效配置（纯函数，不 `process.exit`）。
 *
 * 磁盘阈值校验住这里（W3-5：启动时阈值校验留在 config）：地板可被 CLI 覆盖，
 * 但必须落在 [512, 65536]，且 warn ≥ floor + 回差；否则 bootstrap 打 usage + exit(2)。
 */
export function resolveAgentConfig(cli: AgentConfig): ResolvedAgentConfig {
  const diskFloorMb = cli.diskFloorOverride ?? DISK_FLOOR_MB
  const diskWarnMb = cli.diskWarnOverride ?? DISK_WARN_MB
  if (!(diskFloorMb >= 512 && diskFloorMb <= 65536))
    throw new ConfigError(`--disk-floor-mb 需在 [512, 65536]，收到 ${diskFloorMb}`)
  if (!(diskWarnMb >= diskFloorMb + DISK_HYST_MB))
    throw new ConfigError(
      `--disk-warn-mb (${diskWarnMb}) 必须 >= --disk-floor-mb (${diskFloorMb}) + ${DISK_HYST_MB}`,
    )
  return { ...cli, diskFloorMb, diskWarnMb }
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

type MutableConfig = { -readonly [K in keyof AgentConfig]: AgentConfig[K] }

interface NumericFlag {
  readonly flag: string
  readonly usage: string
  readonly min: number
  readonly max?: number
  /** 旧行为：低于 min 夹到 min（workers / cache / items / pool-floor），而不是报错。 */
  readonly clampMin?: boolean
  apply(config: MutableConfig, value: number): void
}

interface BooleanFlag {
  readonly flag: string
  readonly usage: string
  apply(config: MutableConfig): void
}

const MB = 1024 * 1024
const DISK_FLOOR_FLAG = '--disk-floor-mb'
const DISK_WARN_FLAG = '--disk-warn-mb'

const NUMERIC_FLAGS: readonly NumericFlag[] = [
  {
    flag: '--port',
    usage: '--port 8443',
    min: 1,
    max: 65535,
    apply: (c, n) => {
      c.port = n
    },
  },
  {
    flag: '--workers',
    usage: '--workers N',
    min: 1,
    clampMin: true,
    apply: (c, n) => {
      c.workers = n
    },
  },
  {
    flag: '--cache-mb',
    usage: '--cache-mb 2048',
    min: 1,
    clampMin: true,
    apply: (c, n) => {
      c.cacheMaxBytes = n * MB
    },
  },
  {
    flag: '--max-cache-items',
    usage: '--max-cache-items 32',
    min: 1,
    clampMin: true,
    apply: (c, n) => {
      c.cacheMaxItems = n
    },
  },
  {
    flag: '--admission-wait-ms',
    usage: '--admission-wait-ms 12000',
    min: 0,
    clampMin: true,
    apply: (c, n) => {
      c.admissionWaitMs = n
    },
  },
  {
    flag: '--admission-queue-max',
    usage: '--admission-queue-max 32',
    min: 0,
    clampMin: true,
    apply: (c, n) => {
      c.admissionQueueMax = n
    },
  },
  {
    flag: '--pool-idle-ms',
    usage: '--pool-idle-ms 1800000',
    min: 0,
    clampMin: true,
    apply: (c, n) => {
      c.poolIdleMs = n
    },
  },
  {
    flag: '--pool-floor',
    usage: '--pool-floor 4',
    min: 1,
    clampMin: true,
    apply: (c, n) => {
      c.poolFloor = n
    },
  },
  {
    flag: '--job-max-workers',
    usage: '--job-max-workers 4',
    min: 1,
    clampMin: true,
    apply: (c, n) => {
      c.jobMaxWorkers = n
    },
  },
  {
    flag: '--job-idle-ms',
    usage: '--job-idle-ms 1800000',
    min: 0,
    clampMin: true,
    apply: (c, n) => {
      c.jobIdleMs = n
    },
  },
]

const BOOLEAN_FLAGS: readonly BooleanFlag[] = [
  {
    flag: '--no-node',
    usage: '--no-node',
    apply: (c) => {
      c.forceBun = true
    },
  },
  {
    flag: '--no-persist',
    usage: '--no-persist',
    apply: (c) => {
      c.persistEnabled = false
    },
  },
  {
    flag: '--no-prewarm',
    usage: '--no-prewarm',
    apply: (c) => {
      c.prewarmEnabled = false
    },
  },
  {
    flag: '--allow-jobs',
    usage: '--allow-jobs',
    apply: (c) => {
      c.allowJobs = true
    },
  },
  {
    flag: '--dev-code',
    usage: '--dev-code',
    apply: (c) => {
      c.devCode = true
    },
  },
  {
    flag: '--takeover',
    usage: '--takeover',
    apply: (c) => {
      c.takeover = true
    },
  },
  {
    flag: '--print-code-hash',
    usage: '--print-code-hash',
    apply: (c) => {
      c.printCodeHash = true
    },
  },
  {
    flag: '--print-code-hash-files',
    usage: '--print-code-hash-files',
    apply: (c) => {
      c.printCodeHashFiles = true
    },
  },
  {
    flag: '--help',
    usage: '--help',
    apply: (c) => {
      c.help = true
    },
  },
]

function defaultsConfig(defaults: AgentConfigDefaults): MutableConfig {
  return {
    port: 8443,
    workers: defaults.workers,
    poolIdleMs: defaults.poolIdleMs,
    poolFloor: defaults.poolFloor,
    cacheMaxBytes: 2048 * MB,
    cacheMaxItems: 32,
    admissionWaitMs: defaults.admissionWaitMs,
    admissionQueueMax: defaults.admissionQueueMax,
    diskFloorOverride: null,
    diskWarnOverride: null,
    forceBun: false,
    persistEnabled: true,
    prewarmEnabled: true,
    allowJobs: false,
    devCode: false,
    jobMaxWorkers: defaults.workers,
    jobIdleMs: 30 * 60_000,
    takeover: false,
    help: false,
    printCodeHash: false,
    printCodeHashFiles: false,
    unknown: [],
  }
}

function parseInteger(flag: string, raw: string | undefined): number {
  if (raw === undefined) throw new ConfigError(`${flag} 需要整数值`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value)) throw new ConfigError(`${flag} 需要整数值，收到 ${raw}`)
  return value
}

function freezeConfig(config: MutableConfig, unknown: readonly string[]): AgentConfig {
  return Object.freeze({ ...config, unknown: Object.freeze([...unknown]) })
}

/**
 * 解析 argv（不含 `process.execPath` / 脚本路径）。
 *
 * `--help` 优先级最高：它只生成 usage，不因同行的坏参数而失败（`--help --workers` 也应能看帮助）。
 */
export function parseAgentArgs(
  argv: readonly string[],
  defaults: AgentConfigDefaults,
): AgentConfig {
  const config = defaultsConfig(defaults)
  const unknown: string[] = []

  if (argv.includes('--help')) {
    config.help = true
    return freezeConfig(config, unknown)
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]

    // 磁盘覆盖只搬值，范围/关系校验留在 effective 阈值段（既有错误文案与退出码不变）。
    if (arg === DISK_FLOOR_FLAG || arg === DISK_WARN_FLAG) {
      const raw = argv[++i]
      const value = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
      if (arg === DISK_FLOOR_FLAG) config.diskFloorOverride = value
      else config.diskWarnOverride = value
      continue
    }

    const numeric = NUMERIC_FLAGS.find((f) => f.flag === arg)
    if (numeric) {
      let value = parseInteger(arg, argv[++i])
      if (value < numeric.min) {
        if (numeric.clampMin) value = numeric.min
        else throw new ConfigError(`${arg} 需 ≥ ${numeric.min}，收到 ${value}`)
      }
      if (numeric.max !== undefined && value > numeric.max)
        throw new ConfigError(`${arg} 需 ≤ ${numeric.max}，收到 ${value}`)
      numeric.apply(config, value)
      continue
    }

    const boolean = BOOLEAN_FLAGS.find((f) => f.flag === arg)
    if (boolean) {
      boolean.apply(config)
      continue
    }

    // 位置参数是 `bun test` 传进来的测试文件路径；只有 `-` 开头的才当未知 flag。
    if (arg.startsWith('-')) unknown.push(arg)
  }

  return freezeConfig(config, unknown)
}

/**
 * `process.argv` 的**唯一读取点**（DoD：生产模块不直接读全局 argv；脚本走 `scriptArgs`）。
 *
 * `script` 是入口脚本路径（`/v1/restart` 用它重新拉起自己）；`args` 是用户参数。
 */
export function processArgv(): { script: string; args: string[] } {
  return { script: process.argv[1] ?? '', args: process.argv.slice(2) }
}

/** 脚本 CLI 参数（诊断/基准/运维脚本共用；`process.argv` 的第二个读取点也收在这里）。 */
export function scriptArgs(): string[] {
  return process.argv.slice(2)
}

export function usage(): string {
  const flags = [
    ...NUMERIC_FLAGS.map((f) => `[${f.usage}]`),
    `[${DISK_FLOOR_FLAG} 2048]`,
    `[${DISK_WARN_FLAG} 4096]`,
    ...BOOLEAN_FLAGS.map((f) => `[${f.usage}]`),
  ].join(' ')
  return (
    `usage: bun sampler/sampler-agent.ts ${flags}\n` +
    '       --workers defaults to physical cores; idle reap: idle ≥ --pool-idle-ms down to min(--pool-floor, --workers) (0 = off)\n' +
    '       --disk-floor-mb/--disk-warn-mb override the frozen 2048/4096 thresholds (warn ≥ floor+512)\n' +
    '       --allow-jobs enables ad-hoc bundles (remote code execution: trusted hosts only)\n' +
    '       --dev-code enables /v1/code snapshots (remote code execution: trusted hosts only)'
  )
}

/**
 * job-safety.ts — `--allow-jobs` / `--dev-code` 启动前安全检查（纯逻辑，便于测试）。
 *
 * `--allow-jobs` 让节点执行任意仓内 JS：job 代码能读 `sampler/agent.auth`、环境变量、
 * 权重与仓库文件。代码层只能做**提示性预检**（运行用户、仓库可写性、环境变量里的
 * secret 名），真正的隔离靠 runbook（专用低权限用户/容器 + 仓库只读 + 干净环境）。
 * 返回值只含变量名，绝不把值写进日志。
 */
export interface JobSafetyInput {
  allowJobs: boolean
  devCode: boolean
  /** `process.getuid?.()`；Windows 无该 API ⇒ null。 */
  uid: number | null
  /** 当前用户可以写仓库根（job 能改仓库代码/agent 本体）。 */
  repoWritable: boolean
  env: Readonly<Record<string, string | undefined>>
}

export interface JobSafetyReport {
  enabled: boolean
  warnings: string[]
}

const SECRET_ENV_RE = /(token|secret|password|passwd|passphrase|credential|api[_-]?key|auth)/i

export function checkJobSafety(input: JobSafetyInput): JobSafetyReport {
  const enabled = input.allowJobs || input.devCode
  if (!enabled) return { enabled: false, warnings: [] }
  const warnings: string[] = []
  if (input.uid === 0) {
    warnings.push('running as root; use a dedicated low-privilege user or container')
  }
  if (input.repoWritable) {
    warnings.push('repo root is writable; mount the repository read-only for job execution')
  }
  const secretNames = Object.keys(input.env)
    .filter((key) => SECRET_ENV_RE.test(key) && Boolean(input.env[key]))
    .sort()
  if (secretNames.length > 0) {
    warnings.push(
      `secret-like env vars present (${secretNames.join(', ')}); scrub the job environment`,
    )
  }
  return { enabled, warnings }
}

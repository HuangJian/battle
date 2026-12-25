import { describe, expect, it } from 'bun:test'
import { checkJobSafety } from '../agent/job-safety'

describe('job safety 启动前预检', () => {
  it('未开启 --allow-jobs / --dev-code 不检查、无告警', () => {
    expect(
      checkJobSafety({
        allowJobs: false,
        devCode: false,
        uid: 0,
        repoWritable: true,
        env: { API_TOKEN: 'super-secret' },
      }),
    ).toEqual({ enabled: false, warnings: [] })
  })

  it('安全环境：非 root、仓库只读、无 secret 环境 ⇒ 无告警', () => {
    const report = checkJobSafety({
      allowJobs: true,
      devCode: false,
      uid: 1000,
      repoWritable: false,
      env: { PATH: '/usr/bin', HOME: '/home/sampler' },
    })
    expect(report).toEqual({ enabled: true, warnings: [] })
  })

  it('root / 仓库可写 / secret 环境变量都点名，且不泄露变量值', () => {
    const report = checkJobSafety({
      allowJobs: true,
      devCode: true,
      uid: 0,
      repoWritable: true,
      env: { GITHUB_TOKEN: 'ghp_do_not_print', NORMAL: 'ok', API_KEY: 'key_xx', EMPTY_SECRET: '' },
    })
    expect(report.enabled).toBe(true)
    expect(report.warnings).toHaveLength(3)
    expect(report.warnings.some((w) => w.includes('root'))).toBe(true)
    expect(report.warnings.some((w) => w.includes('read-only'))).toBe(true)
    expect(report.warnings.some((w) => w.includes('API_KEY') && w.includes('GITHUB_TOKEN'))).toBe(
      true,
    )
    expect(report.warnings.join('\n')).not.toContain('ghp_do_not_print')
    expect(report.warnings.join('\n')).not.toContain('key_xx')
    expect(report.warnings.join('\n')).not.toContain('EMPTY_SECRET')
  })
})

import { describe, expect, it } from 'bun:test'
import { buildGateManifest } from '../../tools/sim/export-option-low-gate'

describe('export-option-low-gate', () => {
  it('manifest 带 Python 侧校验所需的全部字段', () => {
    const m = buildGateManifest({
      stage: 2007,
      seed: 2000000003,
      wver: 'a'.repeat(64),
      optionWver: 'b'.repeat(64),
      difficulty: 'hard',
      maxTicks: 36000,
      alpha: 0.5,
      stageName: 'stage-7',
      nodeLabel: 'node-1',
      elapsedSec: 1.2,
    })
    expect(m.mode).toBe('eval-gate')
    expect(m.stage).toBe(2007)
    expect(m.seed).toBe(2000000003)
    expect(m.wver).toBe('a'.repeat(64))
    expect(m.option_wver).toBe('b'.repeat(64))
    expect(m.corpus_fmt).toBe('full')
    expect(m.collector).toBe('option-low-gate')
    expect(m.elapsed_sec).toBe(1.2)
  })

  it('未知 flag 响亮退出（不静默忽略）', () => {
    const p = Bun.spawnSync({
      cmd: [process.execPath, 'tools/sim/export-option-low-gate.ts', '--bogus', 'x'],
      stderr: 'pipe',
      stdout: 'pipe',
    })
    expect(p.exitCode).toBe(2)
    expect(p.stderr.toString()).toContain('unknown flag')
  })

  // α 扫描（2026-12-02）：节点侧曾把 α 钉死 0.5（「G3 cluster gate only supports」），
  // 与 trainer 侧新增的 `optionLowAlphaSupport` 能力位重复且方向相反 —— 后者是
  // 「旧 agent 不认 α ⇒ 拒派」，前者是「新请求带 α ⇒ 你也不许跑」，12 格扫描被卡死。
  // 定义域校验保留（与本机 `eval-option-low-gate.ts` 同口径）。
  const required = [
    '--stage',
    '2000',
    '--seed',
    '1',
    '--low-weights',
    'x.json',
    '--option-weights',
    'y.json',
    '--wver',
    'a'.repeat(64),
    '--option-wver',
    'b'.repeat(64),
    '--out',
    'tmp/never-written',
  ]

  it('--alpha 越界响亮退出', () => {
    const p = Bun.spawnSync({
      cmd: [process.execPath, 'tools/sim/export-option-low-gate.ts', ...required, '--alpha', '1.5'],
      stderr: 'pipe',
      stdout: 'pipe',
    })
    expect(p.exitCode).toBe(2)
    expect(p.stderr.toString()).toContain('--alpha 必须在 [0,1]')
  })

  it('--alpha 0.25 不再被「only supports 0.5」挡下（旧闸已移除）', () => {
    // 这一局会在后面因缺 --stage-json 之类失败，本用例只守「0.5 专断」不回归。
    const p = Bun.spawnSync({
      cmd: [
        process.execPath,
        'tools/sim/export-option-low-gate.ts',
        ...required,
        '--alpha',
        '0.25',
      ],
      stderr: 'pipe',
      stdout: 'pipe',
    })
    expect(p.stderr.toString()).not.toContain('only supports')
  })
})

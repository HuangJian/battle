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
})

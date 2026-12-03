/**
 * option 承诺时长（`--replan-ticks`）端到端机制门（2026-12-03）。
 *
 * 为什么是端到端而不是读源码：`replanEvery` 从「argv → runEvalOne → 构造点 →
 * HierOptionExecutor」有 4 跳，任何一跳漏传都不报错，只是**静默跑 30 拍**。
 * 唯一的可执行判据是：同一 (stage, seed) 下，报告里的 `optionTelemetry.replans`
 * 随承诺时长反比变化，且报告自报 `replanTicks`。
 *
 * 同 seed 的确定性：world.rng 由 seed 派生，executor 的 God RNG 与承诺长度无关
 * ⇒ 两局只在「多久重选一次」上分离。
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WEIGHTS = 'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json'
const HAS_WEIGHTS = existsSync(WEIGHTS)

function runOnce(replanTicks: number, ticks: number): Record<string, unknown> {
  const out = mkdtempSync(join(tmpdir(), 'replan-ticks-'))
  try {
    const args = [
      'bun',
      'tools/sim/export-eval-game.ts',
      '--out',
      out,
      '--policy',
      'hier-option',
      '--intent-weights',
      WEIGHTS,
      // 2026-12-03 fail-closed：option 线必须显式声明 target 规则（本门只测承诺时长，固定 nearest）。
      '--target-mode',
      'nearest',
      '--weights',
      WEIGHTS,
      '--stage',
      '9',
      '--seed',
      '1',
      '--max-ticks',
      String(ticks),
      '--difficulty',
      'hard',
      '--lives-override',
      '3',
      '--player-level',
      '0',
    ]
    if (replanTicks > 0) args.push('--replan-ticks', String(replanTicks))
    const proc = Bun.spawnSync(args, { stdout: 'pipe', stderr: 'pipe' })
    if (proc.exitCode !== 0) {
      throw new Error(
        `export-eval-game exit ${proc.exitCode}: ${proc.stderr.toString().slice(-400)}`,
      )
    }
    return JSON.parse(readFileSync(join(out, '_eval_report.json'), 'utf8')) as Record<
      string,
      unknown
    >
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

describe('option 承诺时长透传', () => {
  it.skipIf(!HAS_WEIGHTS)('replans 随承诺时长反比变化，且报告自报 replanTicks', () => {
    const ticks = 300
    const fast = runOnce(6, ticks)
    const slow = runOnce(120, ticks)

    // 不同承诺 ⇒ 不同重选密度。只断言**相对**关系：绝对次数还受决定调用时序
    // （同帧 thought 短路）影响，不是契约；契约是「6 拍承诺显著比 120 拍密」。
    const fastReplans = (fast.optionTelemetry as { replans: number } | undefined)?.replans ?? 0
    const slowReplans = (slow.optionTelemetry as { replans: number } | undefined)?.replans ?? 0
    expect(fastReplans).toBeGreaterThan(slowReplans * 4)
    expect(slowReplans).toBeGreaterThan(0)

    // 读数必须能反查是几拍承诺（否则跨档数字混在一起无法解读）。
    expect(fast.replanTicks).toBe(6)
    expect(slow.replanTicks).toBe(120)
  })

  it.skipIf(!HAS_WEIGHTS)('缺省不写 replanTicks（承诺时长不进报告）', () => {
    const rep = runOnce(0, 120)
    expect('replanTicks' in rep).toBe(false)
  })
})

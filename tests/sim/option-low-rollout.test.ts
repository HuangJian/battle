import { beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STAGES } from '../../src/config/stages'
import {
  OPTION_LOW_ACTION_DIM,
  OPTION_LOW_CONTEXT_DIM,
  OPTION_LOW_CTX,
  decodeLowAction,
} from '../../src/nn/option-low'
import {
  runOne,
  writeOptionLowShard,
  OPTION_LOW_SHARD_FILES,
} from '../../tools/sim/export-option-low-rollout'

/**
 * P′-4c P2：per-tick option-low 采集器单局 smoke。
 *
 * 上层用生产 option 策略（hier-option-def it408，intentDim=6，与
 * hier-option-residual-executor.test.ts 同一份）；低层用 h=16/d=2 的 golden 权重
 * （固定、小、足够验证管线；策略质量不在本测试范围）。
 */

const OPTION_WEIGHTS =
  'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json'
// 生产权重是训练产物（未入库）：没有它就整组跳过，与 hier-option-residual-executor 同规。
const HAS_OPTION_WEIGHTS = existsSync(OPTION_WEIGHTS)
const OPTION_TEXT = HAS_OPTION_WEIGHTS ? readFileSync(OPTION_WEIGHTS, 'utf8') : ''
const LOW_GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'fixtures', 'option-low-golden.json'), 'utf8'),
) as { h: number; d: number; params: Record<string, unknown> }
const LOW_WEIGHTS = JSON.stringify({
  arch: { kind: 'option-low', h: LOW_GOLDEN.h, d: LOW_GOLDEN.d, policyExtra: true },
  params: LOW_GOLDEN.params,
})

const MAX_TICKS = 60

function run(alpha: number) {
  return runOne(
    0,
    STAGES[0],
    0,
    'classic',
    MAX_TICKS,
    OPTION_TEXT,
    LOW_WEIGHTS,
    30,
    alpha,
    false,
    'defense',
  )
}

describe.skipIf(!HAS_OPTION_WEIGHTS)('P′-4c option-low per-tick rollout (P2 smoke)', () => {
  let res: ReturnType<typeof run>
  beforeAll(() => {
    res = run(0.5)
  })

  it('每 tick 一行；终局 done=1；metrics = N+1 行', () => {
    expect(res.shard.n).toBeGreaterThan(0)
    expect(res.shard.n).toBe(res.ticks)
    expect(res.shard.steps.length).toBe(res.shard.n)
    expect(res.shard.metrics.length).toBe(res.shard.n + 1)
    expect(res.shard.steps[res.shard.n - 1].done).toBe(1)
  })

  it('动作/context/mask 全部在契约域内', () => {
    for (let i = 0; i < res.shard.n; i++) {
      const s = res.shard.steps[i]
      expect(s.aExec).toBeGreaterThanOrEqual(0)
      expect(s.aExec).toBeLessThan(OPTION_LOW_ACTION_DIM)
      expect(s.aLow).toBeGreaterThanOrEqual(0)
      expect(s.aLow).toBeLessThan(OPTION_LOW_ACTION_DIM)
      expect(s.ctx.length).toBe(OPTION_LOW_CONTEXT_DIM)
      expect(s.mask.length).toBe(OPTION_LOW_ACTION_DIM)
      expect(s.muOld).toBeGreaterThan(0)
      expect(s.muOld).toBeLessThanOrEqual(1)
      expect(s.lpHead).toBeLessThanOrEqual(0)
      expect(Number.isFinite(s.value)).toBe(true)
      // context 的 exec one-hot 必须与 a_exec 的三因素一致。
      const a = decodeLowAction(s.aExec)
      expect(s.ctx[OPTION_LOW_CTX.hold + a.hold]).toBe(1)
      expect(s.ctx[OPTION_LOW_CTX.move + a.move]).toBe(1)
      expect(s.ctx[OPTION_LOW_CTX.fire + a.fire]).toBe(1)
      // option one-hot：最多一个 1（未承诺时全 0）。
      let ones = 0
      for (let j = 0; j < 6; j++) ones += s.ctx[OPTION_LOW_CTX.option + j]
      expect(ones).toBeLessThanOrEqual(1)
    }
    const slotSum = res.slotTickCounts.reduce((a, b) => a + b, 0)
    expect(slotSum).toBe(res.shard.n)
  })

  it('α=0 ⇒ a_low 恒等于 a_exec（G1 执行器同路）', () => {
    const r = run(0)
    for (let i = 0; i < r.shard.n; i++) {
      expect(r.shard.steps[i].aLow).toBe(r.shard.steps[i].aExec)
    }
  })

  it('同 seed 双跑逐字节一致（采样/执行器确定性）', () => {
    const a = run(0.5)
    const b = run(0.5)
    expect(a.shard.n).toBe(b.shard.n)
    for (let i = 0; i < a.shard.n; i++) {
      expect(a.shard.steps[i].aExec).toBe(b.shard.steps[i].aExec)
      expect(a.shard.steps[i].aLow).toBe(b.shard.steps[i].aLow)
      expect(a.shard.steps[i].muOld).toBe(b.shard.steps[i].muOld)
      expect(a.shard.steps[i].lpHead).toBe(b.shard.steps[i].lpHead)
    }
  })

  it('落盘 13 个文件 + manifest（npy 尺寸与行数一致）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'option-low-rollout-'))
    try {
      const manifest = { collector: 'OPTION-LOW-RL', nSamples: res.shard.n }
      writeOptionLowShard(dir, res.shard, manifest)
      for (const f of OPTION_LOW_SHARD_FILES) {
        expect(existsSync(join(dir, f))).toBe(true)
      }
      const obsSize = readFileSync(join(dir, 'obs.npy')).length
      expect(obsSize).toBeGreaterThan(res.shard.n * 17 * 26 * 26)
      const mf = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
        nSamples: number
      }
      expect(mf.nSamples).toBe(res.shard.n)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

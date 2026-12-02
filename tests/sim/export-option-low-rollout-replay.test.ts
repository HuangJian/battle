/**
 * export-option-low-rollout `--corpus-fmt=replay` + replay-to-shard 的 P2 契约测试：
 *
 *   ① replay 档不产 obs/scalars/extra（worker 从 replay 重建），只产 10 张标签 +
 *      replay 两成员；标签字节与 full 档逐字节相同（replay 只改传输形态，不改语料语义）。
 *   ② replay → obs/scalars/extra 重建与 full 路径逐字节相同（identity 主判）。
 *   ③ replay_meta / manifest 自洽（corpus_fmt=replay、mode=option-low、k=1、obsHash）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { writeNpyFile } from '../../src/nn/npy'

const OPTION_WEIGHTS =
  'nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json'
// 生产权重是训练产物（未入库）：没有它就整组跳过，与 option-low-rollout.test.ts 同规。
const HAS_OPTION_WEIGHTS = existsSync(OPTION_WEIGHTS)
const MAX_TICKS = '120'
const SHARD = 'rl_s0_seed0'
/** replay 档仍必须落的 10 张标签（`option_ctx` 回放不可恢复，必须当标签带）。 */
const LABELS = [
  'option_ctx.npy',
  'a_exec.npy',
  'a_low.npy',
  'mu_old.npy',
  'lp_head_old.npy',
  'value.npy',
  'metrics.npy',
  'done.npy',
  'dt.npy',
  'mask.npy',
] as const

let root = ''
let lowWeightsPath = ''
let fullShard = ''
let replayShard = ''

function runCollect(outDir: string, extra: string[]): void {
  const p = Bun.spawnSync(
    [
      'bun',
      'tools/sim/export-option-low-rollout.ts',
      '--option-weights',
      OPTION_WEIGHTS,
      '--weights',
      lowWeightsPath,
      '--out',
      outDir,
      '--stages',
      '0',
      '--seeds',
      '0',
      '--max-ticks',
      MAX_TICKS,
      '--difficulty',
      'classic',
      '--alpha',
      '0.5',
      '--target-mode',
      'defense',
      ...extra,
    ],
    { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
  )
  if (p.exitCode !== 0) {
    throw new Error(`collect exit ${p.exitCode}: ${p.stderr.toString().slice(-800)}`)
  }
}

function runConvert(shardDir: string, outDir: string): ReturnType<typeof Bun.spawnSync> {
  return Bun.spawnSync(
    ['bun', 'tools/sim/replay-to-shard.ts', '--shard-dir', shardDir, '--out', outDir],
    { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
  )
}

function sameBytes(a: string, b: string): boolean {
  return readFileSync(a).equals(readFileSync(b))
}

beforeAll(() => {
  if (!HAS_OPTION_WEIGHTS) return
  root = mkdtempSync(join(tmpdir(), 'option-low-replay-'))
  // 低层权重夹具现造（golden 固定参数，小且确定；策略质量不在本测试范围）。
  const golden = JSON.parse(
    readFileSync(join(import.meta.dir, '..', 'fixtures', 'option-low-golden.json'), 'utf8'),
  ) as { h: number; d: number; params: Record<string, unknown> }
  lowWeightsPath = join(root, 'low-weights.json')
  writeFileSync(
    lowWeightsPath,
    JSON.stringify({
      arch: { kind: 'option-low', h: golden.h, d: golden.d, policyExtra: true },
      params: golden.params,
    }),
  )
  runCollect(join(root, 'full'), [])
  runCollect(join(root, 'replay'), ['--corpus-fmt', 'replay'])
  fullShard = join(root, 'full', SHARD)
  replayShard = join(root, 'replay', SHARD)
}, 120_000)

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!HAS_OPTION_WEIGHTS)('export-option-low-rollout: --corpus-fmt=replay', () => {
  it('replay 不产 obs/scalars/extra，只产 replay + 10 张标签', () => {
    const full = new Set(readdirSync(fullShard))
    const replay = new Set(readdirSync(replayShard))
    expect(full.has('obs.npy')).toBe(true)
    expect(full.has('replay.json')).toBe(false)

    expect(replay.has('obs.npy')).toBe(false)
    expect(replay.has('scalars.npy')).toBe(false)
    expect(replay.has('extra.npy')).toBe(false)
    expect(replay.has('replay.json')).toBe(true)
    expect(replay.has('replay_meta.json')).toBe(true)
    for (const name of LABELS) {
      expect(replay.has(name)).toBe(true)
      expect(sameBytes(join(fullShard, name), join(replayShard, name))).toBe(true)
    }
  })

  it('replay_meta 与 manifest 自洽', () => {
    const meta = JSON.parse(readFileSync(join(replayShard, 'replay_meta.json'), 'utf8')) as {
      corpus_fmt: string
      mode: string
      k: number
      ticks: number
      nSamples: number
      decisionTicks: number
      obsHash: string
      bytes: number
    }
    expect(meta.corpus_fmt).toBe('replay')
    expect(meta.mode).toBe('option-low')
    // 低层 head 每 tick 决策 ⇒ 均匀 k=1（不需 decisionTicksList）。
    expect(meta.k).toBe(1)
    expect(meta.nSamples).toBe(meta.decisionTicks)
    expect(meta.nSamples).toBe(meta.ticks)
    expect(meta.obsHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(meta.bytes).toBeGreaterThan(0)

    const manifest = JSON.parse(readFileSync(join(replayShard, 'manifest.json'), 'utf8')) as {
      corpus_fmt: string
      collector: string
    }
    expect(manifest.corpus_fmt).toBe('replay')
    expect(manifest.collector).toBe('OPTION-LOW-RL')
  })

  it('replay → obs/scalars/extra 与 full 逐字节相同（identity 主判）', () => {
    const out = join(root, 'converted')
    const p = runConvert(replayShard, out)
    if (p.exitCode !== 0) throw new Error(p.stderr?.toString().slice(-800) ?? 'convert failed')
    for (const name of ['obs.npy', 'scalars.npy', 'extra.npy']) {
      expect(existsSync(join(out, name))).toBe(true)
      expect(sameBytes(join(fullShard, name), join(out, name))).toBe(true)
    }
  }, 60_000)

  it('wire-diet 的 reward.npy 替代 metrics.npy 也能重建（P1 合法形态）', () => {
    // 现场 2026-12-01：payload_slim P1 把 metrics.npy 换成 reward.npy+reward_meta.json，
    // 转换器只认 metrics.npy ⇒ 70/70 shard 全炸。训练核早就认 reward-only。
    const rewardOnly = join(root, 'reward-only')
    mkdirSync(rewardOnly, { recursive: true })
    const d = join(rewardOnly, SHARD)
    cpSync(replayShard, d, { recursive: true })
    rmSync(join(d, 'metrics.npy'))
    const meta = JSON.parse(readFileSync(join(d, 'replay_meta.json'), 'utf8')) as {
      nSamples: number
    }
    writeNpyFile(join(d, 'reward.npy'), new Float32Array(meta.nSamples), [meta.nSamples], 'f4')
    writeFileSync(join(d, 'reward_meta.json'), JSON.stringify({ reward_version: 1, it: 2 }))

    const out = join(root, 'converted-reward-only')
    const p = runConvert(d, out)
    if (p.exitCode !== 0) throw new Error(p.stderr?.toString().slice(-800) ?? 'convert failed')
    for (const name of ['obs.npy', 'scalars.npy', 'extra.npy']) {
      expect(existsSync(join(out, name))).toBe(true)
      expect(sameBytes(join(fullShard, name), join(out, name))).toBe(true)
    }
  }, 60_000)
})

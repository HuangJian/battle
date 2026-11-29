/**
 * export-intent-rollout `--corpus-fmt replay` + replay-to-shard 的 P0 契约测试
 * （plan/intent-replay-corpus.plan.md P0 / C1）：
 *
 *   ① replay 臂**不产** obs/scalars，只产 8 个小字段 + `replay.json`/`replay_meta.json`；
 *      8 个小字段与 full 臂**逐字节相同**（两臂同一份导出器，采样 RNG 不得因录制而偏移）。
 *   ② 转换器重建出的 obs/scalars 与 full 臂**逐字节相同**（零容差主判）。
 *      这条同时钉住 D7：编码点必须落在 `Simulation.tick()` 内部的 `updatePlayerTank()` 之前
 *      （`world.frame++`/计时器递减/刷怪都已经发生），放在 tick 之前会整列错位一帧。
 *   ③ intent shard 上转换器**不产** `extra.npy`（intent 清单里没有它；多出来会被
 *      `validate_result` 判成清单外文件）。
 *   ④ `decisionTicksList` 严格递增（`thought` 门保证每帧至多一次 `decide()`）。
 *
 * 吃 `tests/fixtures/intent-golden.json`（8 维 legacy intent 线，h16/d2）：与训练产物解耦，
 * 干净 clone 上也跑得起来（`nn-training/weights/**` 是 gitignore）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { intentShardFiles, runOne, writeIntentShard } from '../../tools/sim/export-intent-rollout'
import { convertReplayShard } from '../../tools/sim/replay-to-shard'
import { STAGES } from '../../src/config/stages'

const SEED = 4242
const MAX_TICKS = 900

const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dir, '..', 'fixtures', 'intent-golden.json'), 'utf8'),
) as { h: number; d: number; params: Record<string, unknown> }
const WEIGHTS = JSON.stringify({
  arch: { kind: 'intent', h: GOLDEN.h, d: GOLDEN.d },
  params: GOLDEN.params,
})

const SMALL_FIELDS = [
  'inject.npy',
  'a_intent.npy',
  'lp_intent.npy',
  'value.npy',
  'reward.npy',
  'done.npy',
  'mask.npy',
  'dt.npy',
] as const

let root = ''
let fullDir = ''
let replayDir = ''
let actDim = 0

/** 一局的 manifest（`writeIntentShard` 只落盘；转换器只读 `collector` 判语料线）。 */
function manifest(fmt: 'full' | 'replay', n: number): Record<string, unknown> {
  return {
    schemaMajor: 7,
    collector: 'INTENT-RL',
    policy: 'intent-rl',
    stage: 0,
    seed: SEED,
    corpus_fmt: fmt,
    ticks: MAX_TICKS,
    nSamples: n,
  }
}

/** 跑一局并按形态落 shard；返回该局的**动作维**（8 = legacy intent / 6 = option 线）。 */
function run(fmt: 'full' | 'replay', dir: string): number {
  const r = runOne(0, STAGES[0], SEED, 'hard', MAX_TICKS, WEIGHTS, 30, false, 'nearest', fmt)
  writeIntentShard(dir, r.shard, manifest(fmt, r.shard.n), r.actDim, fmt, r.replay)
  return r.actDim
}

function sameBytes(a: string, b: string): boolean {
  return readFileSync(a).equals(readFileSync(b))
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'intent-replay-'))
  fullDir = join(root, 'full', 'rl_s0_seed1')
  replayDir = join(root, 'replay', 'rl_s0_seed1')
  mkdirSync(fullDir, { recursive: true })
  mkdirSync(replayDir, { recursive: true })
  actDim = run('full', fullDir)
  run('replay', replayDir)
}, 120_000)

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('export-intent-rollout: --corpus-fmt=replay + 转换器（P0/C1）', () => {
  it('成员集：full 有 obs/scalars，replay 没有但带 replay 两成员', () => {
    expect(intentShardFiles('full')).toContain('obs.npy')
    expect(intentShardFiles('replay')).not.toContain('obs.npy')
    expect(intentShardFiles('replay')).not.toContain('scalars.npy')
    expect([...intentShardFiles('replay')]).toEqual([
      ...SMALL_FIELDS,
      'replay.json',
      'replay_meta.json',
    ])
    expect(existsSync(join(fullDir, 'obs.npy'))).toBe(true)
    expect(existsSync(join(replayDir, 'obs.npy'))).toBe(false)
    expect(existsSync(join(replayDir, 'scalars.npy'))).toBe(false)
    expect(existsSync(join(replayDir, 'replay.json'))).toBe(true)
    expect(existsSync(join(replayDir, 'replay_meta.json'))).toBe(true)
  })

  it('小字段逐字节相同（录制不得让采样 RNG/世界轨迹偏移）', () => {
    for (const name of SMALL_FIELDS) {
      expect({ name, ident: sameBytes(join(fullDir, name), join(replayDir, name)) }).toEqual({
        name,
        ident: true,
      })
    }
  })

  it('decisionTicksList 严格递增且长度 = nSamples', () => {
    const meta = JSON.parse(readFileSync(join(replayDir, 'replay_meta.json'), 'utf8')) as {
      mode: string
      nSamples: number
      decisionTicks: number
      decisionTicksList: number[]
    }
    expect(meta.mode).toBe('intent')
    expect(meta.decisionTicksList.length).toBe(meta.nSamples)
    expect(meta.decisionTicks).toBe(meta.nSamples)
    for (let i = 1; i < meta.decisionTicksList.length; i++) {
      expect(meta.decisionTicksList[i]).toBeGreaterThan(meta.decisionTicksList[i - 1])
    }
  })

  it('重建的 obs/scalars 与 full 臂逐字节相同（C1 主判）', () => {
    const r = convertReplayShard({ shardDir: replayDir })
    expect(r.nSamples).toBeGreaterThan(0)
    expect(sameBytes(join(fullDir, 'obs.npy'), join(replayDir, 'obs.npy'))).toBe(true)
    expect(sameBytes(join(fullDir, 'scalars.npy'), join(replayDir, 'scalars.npy'))).toBe(true)
  })

  it('不产 extra.npy（intent 清单里没有它）', () => {
    expect(existsSync(join(replayDir, 'extra.npy'))).toBe(false)
    expect(actDim).toBe(8) // golden = legacy intent 档；动作宽同时决定 inject 宽
  })
})

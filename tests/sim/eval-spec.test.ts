/**
 * eval-spec.test.ts — 评估「生效规格」指纹与 target-mode fail-closed（P-A，2026-12-03）。
 *
 * 事故背景：2026-12-03 一整天 700 局按 nearest 评 defense 训练的权重
 * （54.29% vs 真值 75.43%）。两个契约：
 *   ① `evalSpecFingerprint` 必须把「决定行为」的旋钮规范化，且 nearest **显式**入指纹；
 *   ② option 线缺 `--target-mode` 必须 exit 2，不许静默落回缺省。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  consumesTargetMode,
  courseIntentTarget,
  evalSpecFingerprint,
} from '../../tools/sim/eval-spec'
import { parseCourseJsonc } from '../../tools/sim/eval-course-ckpt'

const repoRoot = join(import.meta.dir, '..', '..')
const run = (...args: string[]) =>
  Bun.spawnSync({
    cmd: [process.execPath, ...args],
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })

describe('evalSpecFingerprint', () => {
  it('nearest 也显式入指纹（区分「选择」与「缺省」）', () => {
    expect(evalSpecFingerprint({ policy: 'hier-option' })).toBe('policy=hier-option;tm=nearest')
    expect(evalSpecFingerprint({ policy: 'hier-option', targetMode: 'defense' })).toBe(
      'policy=hier-option;tm=defense',
    )
  })

  it('非 option 线不写 tm（该旋钮无语义）', () => {
    expect(evalSpecFingerprint({ policy: 'nn', targetMode: 'defense' })).toBe('policy=nn')
    expect(consumesTargetMode('hier-option')).toBe(true)
    expect(consumesTargetMode('hier-option-residual')).toBe(true)
    expect(consumesTargetMode('option-low')).toBe(true)
    expect(consumesTargetMode('intent-oracle')).toBe(false)
  })

  it('固定顺序 + 只列非缺省 + 浮点规范化（0.30 与 0.3 同指纹）', () => {
    const a = evalSpecFingerprint({
      policy: 'hier-option',
      targetMode: 'nearest',
      replanTicks: 240,
      pressureGate: 0.3,
      pressureWarmup: 40,
      optionDelegate: true,
      killTrace: true,
    })
    const b = evalSpecFingerprint({
      killTrace: true,
      optionDelegate: true,
      pressureWarmup: 40,
      pressureGate: 0.30000000000000004,
      replanTicks: 240,
      targetMode: 'nearest',
      policy: 'hier-option',
    })
    expect(a).toBe(b)
    expect(a).toBe('policy=hier-option;tm=nearest;replan=240;pg=0.3;pw=40;delegate=1;kt=1')
    // 默认值不进指纹（决策周期 10 / replan 0 / pressure 0）。
    expect(evalSpecFingerprint({ policy: 'hier-option', decisionK: 10 })).toBe(
      'policy=hier-option;tm=nearest',
    )
  })
})

describe('courseIntentTarget（只认显式键）', () => {
  it('缺键 = undefined（不伪造缺省 nearest）', () => {
    expect(courseIntentTarget({})).toBeUndefined()
    expect(courseIntentTarget(null)).toBeUndefined()
    expect(courseIntentTarget({ intent_target: 'bogus' })).toBeUndefined()
  })

  it('实物锚：hier-option-def 声明 defense，hier-option-3 没有该键', () => {
    const def = parseCourseJsonc(
      readFileSync('nn-training/curricula/hier-option-def.jsonc', 'utf8'),
    )
    expect(courseIntentTarget(def)).toBe('defense')
    const legacy = parseCourseJsonc(
      readFileSync('nn-training/curricula/hier-option-3.jsonc', 'utf8'),
    )
    expect(courseIntentTarget(legacy)).toBeUndefined()
  })
})

describe('fail-closed：option 线必须显式 target-mode', () => {
  it('eval-course-ckpt：课程无 intent_target 且无 flag ⇒ exit 2', () => {
    const r = run(
      'tools/sim/eval-course-ckpt.ts',
      '--policy',
      'hier-option',
      '--course',
      'nn-training/curricula/hier-option-3.jsonc',
      '--weights',
      'tmp/definitely-missing-weights.json',
      '--games',
      '1',
    )
    expect(r.exitCode).toBe(2)
    expect(new TextDecoder().decode(r.stderr)).toContain('--target-mode')
  })

  it('export-eval-game：hier-option 缺 flag ⇒ exit 2（在跑局之前）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-spec-'))
    try {
      const w = join(dir, 'w.json')
      writeFileSync(w, '{}')
      const r = run(
        'tools/sim/export-eval-game.ts',
        '--weights',
        w,
        '--intent-weights',
        w,
        '--policy',
        'hier-option',
        '--stage',
        '0',
        '--seed',
        '1',
        '--out',
        join(dir, 'out'),
      )
      expect(r.exitCode).toBe(2)
      expect(new TextDecoder().decode(r.stderr)).toContain('--target-mode')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

#!/usr/bin/env bun
/**
 * export-option-low-gate.ts — G3 单行节点导出器：跑同一 (stage, seed) 的两臂，
 * 写 `gate_row.json`，可选组 BCV2 结果容器。
 *
 * 设计（plan/option-low-gate-cluster.plan.md v2）：
 *   · 一任务 = 一对两臂，配对关系不跨节点；
 *   · 统计/判定在 trainer 侧用原始逐局读数重算，本导出器只回两臂；
 *   · 两臂同 wasm 后端、同 seed、同 targetMode=defense（与共享 arm 实现一致）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StageJson } from '../../src/nn/config-stage'
import { courseStagesOf, parseCourseJsonc } from './eval-course-ckpt'
import { buildPack, serviceElapsedSec } from './pack-container'
import { runGateRow, type GateRow } from './option-low-gate-arms'
import { runServe } from './serve-loop'

interface LevelJson {
  stages?: StageJson[]
  difficulty?: string
  max_ticks?: number
  player?: { lives?: number; level?: number }
}

const VALUE_FLAGS = new Set([
  'stage',
  'seed',
  'low-weights',
  'option-weights',
  'alpha',
  'stage-json',
  'level',
  'difficulty',
  'max-ticks',
  'lives-override',
  'player-level',
  'wver',
  'option-wver',
  'node-label',
  'out',
  'pack',
  'service-started-at-ms',
])

/** 用法/配置错误：CLI 顶层退 2；池化时由 serve-any 捕获成 __SERVE_ERR__，worker 不死。 */
class GateUsageError extends Error {}

function fail(msg: string): never {
  throw new GateUsageError(`[gate-ol exporter] ${msg}`)
}

function arg(argv: readonly string[], name: string, fallback = ''): string {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
}

function validateArgv(argv: readonly string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) fail(`unexpected positional argument: ${a}`)
    const name = a.slice(2)
    if (!VALUE_FLAGS.has(name)) fail(`unknown flag: ${a}`)
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) fail(`${a} requires a value`)
    i++
  }
}

/** 纯函数：结果 manifest（单测直接对拍；Python 侧按这些字段校验）。 */
export function buildGateManifest(input: {
  stage: number
  seed: number
  wver: string
  optionWver: string
  difficulty: string
  maxTicks: number
  alpha: number
  stageName: string
  nodeLabel: string
  elapsedSec: number
}): Record<string, unknown> {
  return {
    mode: 'eval-gate',
    gate: 'G3-option-low',
    stage: input.stage,
    seed: input.seed,
    stage_name: input.stageName,
    wver: input.wver,
    option_wver: input.optionWver,
    difficulty: input.difficulty,
    max_ticks: input.maxTicks,
    alpha: input.alpha,
    corpus_fmt: 'full',
    collector: 'option-low-gate',
    node_label: input.nodeLabel,
    elapsed_sec: input.elapsedSec,
  }
}

/** 池化入口：argv 不含脚本路径（`serve-any` 传入的参数原样）；坏参数抛错，不杀 worker。 */
export function main(argv = process.argv.slice(2)): void {
  validateArgv(argv)
  const stage = parseInt(arg(argv, 'stage'), 10)
  const seed = parseInt(arg(argv, 'seed'), 10)
  if (!Number.isInteger(stage) || stage < 2000) fail(`--stage invalid: ${arg(argv, 'stage')}`)
  if (!Number.isInteger(seed)) fail(`--seed invalid: ${arg(argv, 'seed')}`)
  const lowWeightsPath = arg(argv, 'low-weights')
  const optionWeightsPath = arg(argv, 'option-weights')
  const wver = arg(argv, 'wver')
  const optionWver = arg(argv, 'option-wver')
  const outDir = arg(argv, 'out')
  if (!lowWeightsPath) fail('--low-weights required')
  if (!optionWeightsPath) fail('--option-weights required')
  if (!wver || !optionWver) fail('--wver and --option-wver required')
  if (!outDir) fail('--out required')
  // α 是真实旋钮（2026-12-02 α 扫描）：只校验定义域，不再钉死 0.5。
  // 「节点会不会把 0.5 硬编码进 argv」由 trainer 侧的能力位 `optionLowAlphaSupport`
  // 兜底（worker/option_low_gate.py::_capable_nodes fail-closed 拒派），不在这一层拦：
  // 这一层拦不住的事（旧 agent 根本不传 `--alpha`）照样发生，只会把新 agent 挡在门外。
  const alpha = Number(arg(argv, 'alpha', '0.5'))
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    fail(`--alpha 必须在 [0,1]，收到 ${arg(argv, 'alpha')}`)
  }

  const levelPath = arg(argv, 'level')
  const level = levelPath ? (parseCourseJsonc(readFileSync(levelPath, 'utf8')) as LevelJson) : null
  const stageJsonRaw = arg(argv, 'stage-json')
  let stageObj: StageJson | null = null
  if (stageJsonRaw) {
    try {
      stageObj = JSON.parse(stageJsonRaw) as StageJson
    } catch {
      fail('--stage-json is not valid JSON')
    }
  } else if (level) {
    const stages = courseStagesOf(level as unknown as Parameters<typeof courseStagesOf>[0])
    stageObj = (stages?.[stage - 2000] ?? null) as StageJson | null
    if (!stageObj) fail(`stage ${stage} not found in ${levelPath}`)
  } else {
    fail('--stage-json or --level required')
  }

  const difficulty = arg(argv, 'difficulty', level?.difficulty ?? 'hard')
  const maxTicks = parseInt(arg(argv, 'max-ticks', String(level?.max_ticks ?? 36000)), 10)
  const livesRaw = arg(argv, 'lives-override')
  const levelRaw = arg(argv, 'player-level')
  const lives = livesRaw ? parseInt(livesRaw, 10) : (level?.player?.lives ?? null)
  const playerLevel = levelRaw ? parseInt(levelRaw, 10) : (level?.player?.level ?? null)
  if (livesRaw && !Number.isInteger(lives)) fail(`--lives-override invalid: ${livesRaw}`)
  if (levelRaw && !Number.isInteger(playerLevel)) fail(`--player-level invalid: ${levelRaw}`)

  const stageName = stageObj.name ?? String(stage)
  const nodeLabel = arg(argv, 'node-label')
  const t0 = Date.now()
  const row: GateRow = runGateRow({
    id: 0,
    stageLocal: stage - 2000,
    stage: stageObj as StageJson,
    stageName,
    seed,
    difficulty,
    maxTicks,
    lives,
    level: playerLevel,
    optionWeightsPath,
    lowWeightsPath,
    alpha,
    forceV6: false,
    holdNull: false,
  })

  mkdirSync(outDir, { recursive: true })
  const rowJson = JSON.stringify(row)
  writeFileSync(join(outDir, 'gate_row.json'), rowJson)
  const manifest = buildGateManifest({
    stage,
    seed,
    wver,
    optionWver,
    difficulty,
    maxTicks,
    alpha,
    stageName,
    nodeLabel,
    elapsedSec: serviceElapsedSec(t0, argv),
  })
  const packPath = arg(argv, 'pack')
  if (packPath) {
    writeFileSync(
      packPath,
      buildPack(manifest, [{ name: 'gate_row.json', data: Buffer.from(rowJson, 'utf8') }]),
    )
  }
  console.log(
    `[gate-ol exporter] s${stage} seed${seed} exec=${row.exec.outcome} low=${row.low.outcome} ` +
      `pack=${packPath || '-'}`,
  )
}

if (import.meta.main) {
  if (process.argv.includes('--serve')) runServe(main)
  else
    try {
      main()
    } catch (e) {
      console.error(e instanceof Error ? e.message : e)
      process.exit(e instanceof GateUsageError ? 2 : 1)
    }
}

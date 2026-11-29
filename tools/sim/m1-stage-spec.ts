/**
 * m1-stage-spec.ts — `m1-eval --stages` 的语料选择（plan/intent-course-full-metrics §2.3）。
 *
 * 两种语义：
 *   · 旧（默认）：1-based **内置关位置**（`all` / `1-5` / `7`）——合法输入逐字节不变；
 *   · 新：**stage id 列表**（全部 ≥ CUSTOM_STAGE_BASE=2000，如 `2000-2034`），必须配
 *     `--stage-json-file`（JSON 数组，第 i 项 ↔ id `2000+i`）。id 与 per-tick A 层
 *     （`worker/eval_track.a_eval_seed_list` 的固定池）同编号 ⇒ 读数逐点配对可比。
 * 混用（`0-2001`）抛错：静默按某一种解释跑就是在评错关。
 *
 * 纯函数（解码器可注入）⇒ `tests/m1-eval-stage-ids.test.ts` 不碰真关卡表。
 */
import { STAGES } from '../../src/config/stages'
import type { StageData } from '../../src/types'
import { CUSTOM_STAGE_BASE, decodeStageGrid, type StageJson } from '../../src/nn/config-stage'

export interface StageSelection {
  stages: StageData[]
  stageNames: string[]
  /** id 语义下 = 关 id；旧语义 null（= 数组位置，历史行为）。 */
  ids: number[] | null
  /** id → stageJson 串（旧语义空 Map；分派 spec 的 unit 要用）。 */
  stageJsonById: Map<number, string>
}

export class StageSpecError extends Error {}

export function parseStageRange(spec: string): number[] {
  if (spec.includes('-')) {
    const [a, b] = spec.split('-').map(Number)
    if (!Number.isInteger(a) || !Number.isInteger(b) || b < a) {
      throw new StageSpecError(`--stages ${spec} 不是合法区间（要 a-b，a ≤ b）`)
    }
    return Array.from({ length: b - a + 1 }, (_, i) => a + i)
  }
  const n = Number(spec)
  if (!Number.isInteger(n)) throw new StageSpecError(`--stages ${spec} 不是整数`)
  return [n]
}

export function selectStages(
  spec: string,
  stageJsonArr: unknown[] | null,
  decode: (raw: string | StageJson, stageId: number) => StageData = decodeStageGrid,
): StageSelection {
  const ids = spec === 'all' ? null : parseStageRange(spec)
  const idMode = ids !== null && ids.every((v) => v >= CUSTOM_STAGE_BASE)
  if (ids !== null && !idMode && ids.some((v) => v >= CUSTOM_STAGE_BASE)) {
    throw new StageSpecError(
      `--stages ${spec} 混用了内置关位置与自定义关 id（≥${CUSTOM_STAGE_BASE}）——两种语义不能混`,
    )
  }
  if (idMode) {
    if (!stageJsonArr) {
      throw new StageSpecError(`--stages ${spec} 是自定义关 id，必须配 --stage-json-file`)
    }
    const stageJsonById = new Map<number, string>()
    const stageIds = ids as number[]
    const stages = stageIds.map((id) => {
      const entry = stageJsonArr[id - CUSTOM_STAGE_BASE]
      if (entry === undefined) {
        throw new StageSpecError(`--stage-json-file 缺 id=${id}（第 ${id - CUSTOM_STAGE_BASE} 项）`)
      }
      stageJsonById.set(id, JSON.stringify(entry))
      return decode(entry as StageJson, id)
    })
    return {
      stages,
      stageNames: stages.map((s, i) => s.name || `stage${stageIds[i]}`),
      ids,
      stageJsonById,
    }
  }
  const empty = new Map<number, string>()
  if (spec === 'all') {
    return {
      stages: [...STAGES],
      stageNames: STAGES.map((s) => s.name),
      ids: null,
      stageJsonById: empty,
    }
  }
  let stages: StageData[]
  if (spec.includes('-')) {
    // 端点必须从 spec 重新取：`ids` 是展开后的列表，[a,b] 会拿到第 2 个 id
    const [a, b] = spec.split('-').map(Number)
    stages = STAGES.slice(a - 1, b)
  } else {
    const idx = (ids as number[])[0] - 1
    const one = STAGES[idx]
    if (!one) throw new StageSpecError(`--stages ${spec} 越界（内置关只有 1..${STAGES.length}）`)
    stages = [one]
  }
  return { stages, stageNames: stages.map((s) => s.name), ids: null, stageJsonById: empty }
}

/**
 * m1-eval --stages 的两种语义（plan/intent-course-full-metrics §2.3）。
 *
 * 旧：1-based 内置关位置（`all` / `1-5` / `7`）；新：自定义关 id（≥2000，配
 * `--stage-json-file`）。混用必须响亮失败——静默按某一种解释跑就是在评错关。
 */
import { describe, expect, test } from 'bun:test'
import type { StageData } from '../src/types'
import { CUSTOM_STAGE_BASE } from '../src/nn/config-stage'
import { StageSpecError, parseStageRange, selectStages } from '../tools/sim/m1-stage-spec'

const decode = (raw: unknown, id: number) =>
  ({ name: (raw as { name: string }).name, id }) as unknown as StageData

const json35 = () => Array.from({ length: 35 }, (_, i) => ({ name: `s${CUSTOM_STAGE_BASE + i}` }))

describe('selectStages — 旧语义（内置关位置）', () => {
  test('all = 全部内置关，ids=null', () => {
    const sel = selectStages('all', null)
    expect(sel.ids).toBeNull()
    expect(sel.stages.length).toBeGreaterThanOrEqual(35)
    expect(sel.stageJsonById.size).toBe(0)
  })

  test('区间与单关按 1-based 位置取', () => {
    const r = selectStages('1-3', null)
    expect(r.stages).toHaveLength(3)
    expect(r.ids).toBeNull()
    const one = selectStages('7', null)
    expect(one.stages).toHaveLength(1)
  })
})

describe('selectStages — 新语义（自定义关 id）', () => {
  test('2000-2034 = 35 关，按 id 身份 + stageJson 原样串', () => {
    const arr = json35()
    const sel = selectStages(`${CUSTOM_STAGE_BASE}-${CUSTOM_STAGE_BASE + 34}`, arr, decode)
    expect(sel.ids).toEqual(Array.from({ length: 35 }, (_, i) => CUSTOM_STAGE_BASE + i))
    expect(sel.stageJsonById.size).toBe(35)
    expect(sel.stageJsonById.get(CUSTOM_STAGE_BASE)).toBe(JSON.stringify(arr[0]))
    expect(sel.stageNames[0]).toBe(`s${CUSTOM_STAGE_BASE}`)
  })

  test('单关 id 也走 id 语义', () => {
    const sel = selectStages('2003', json35(), decode)
    expect(sel.ids).toEqual([2003])
    expect(sel.stages).toHaveLength(1)
  })

  test('混用内置位置与 id ⇒ 抛错', () => {
    expect(() => selectStages('1-2001', json35(), decode)).toThrow(StageSpecError)
  })

  test('id 语义缺 --stage-json-file ⇒ 抛错', () => {
    expect(() => selectStages('2000-2034', null, decode)).toThrow(StageSpecError)
  })

  test('stageJson 数组缺项 ⇒ 抛错（不静默跑错关）', () => {
    expect(() => selectStages('2000-2035', json35(), decode)).toThrow(StageSpecError)
  })
})

describe('parseStageRange', () => {
  test('区间与单值', () => {
    expect(parseStageRange('2-4')).toEqual([2, 3, 4])
    expect(parseStageRange('9')).toEqual([9])
  })

  test('倒序/非整数 ⇒ 抛错', () => {
    expect(() => parseStageRange('5-1')).toThrow(StageSpecError)
    expect(() => parseStageRange('abc')).toThrow(StageSpecError)
  })
})

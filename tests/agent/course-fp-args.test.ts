import { describe, expect, it } from 'bun:test'
import { courseFpArgs } from '../../tools/agent/sampler-agent'

/**
 * D14 语料血缘：`course_fp` 必须进 shard manifest，否则发布端 `iter_shard_dirs`
 * 把整轮 shard 判成异血缘、payload 为空、课程 abort。
 *
 * 2026-11-28 hier-option-3 现场：intent 分支刻意跳过了 `--course-fp`（注释还以为
 * intent exporter 不认），35/35 局全部被 D14 剔除。intent exporter 早已解析该 flag
 * （`export-intent-rollout.ts` 的 `--course-fp`）。
 */
describe('courseFpArgs（D14 血缘参数）', () => {
  it('per-tick / intent / BC 都传', () => {
    expect(courseFpArgs('abc123', false)).toEqual(['--course-fp', 'abc123'])
  })

  it('goal exporter 不认该参数 ⇒ 不传', () => {
    expect(courseFpArgs('abc123', true)).toEqual([])
  })

  it('无课程血缘 ⇒ 不传', () => {
    expect(courseFpArgs('', false)).toEqual([])
  })
})

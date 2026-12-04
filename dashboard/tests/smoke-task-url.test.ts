/** smoke-task-url.test.ts ↔ `dashboard/src/stack/smoke.ts::smokeTaskUrl`。
 *
 *  2026-12-04 现场：控制台「self-node 冒烟」一局都跑不起来 —— 任务 URL 没带 `livesOverride`，
 *  导出器 `resolveLivesFlag('')` 直接抛（`--lives-override` 已定为必填、无默认值）。
 *  训练侧由课程 `player.lives` 透传，冒烟走同一份 `/v1/task` 协议，必须自己带上。
 */
import { describe, expect, it } from 'bun:test'
import { smokeTaskUrl } from '../src/stack/smoke'

describe('smokeTaskUrl — 冒烟任务 URL', () => {
  it('带上必填的 livesOverride（缺它导出器 exit 1）', () => {
    const url = smokeTaskUrl('http://127.0.0.1:8443', 'abc123', 3)
    expect(url).toContain('livesOverride=3')
    expect(url).not.toContain('livesOverride=&')
    expect(url).not.toMatch(/livesOverride=$/)
  })

  it('非法 / 零 / 负命回落到 1（导出器要求 N≥1）', () => {
    for (const lives of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(smokeTaskUrl('http://x', 'w', lives)).toContain('livesOverride=1')
    }
  })

  it('小数向下取整，其余参数与旧口径逐字一致', () => {
    const url = smokeTaskUrl('http://x', 'w', 2.9)
    expect(url).toContain('livesOverride=2')
    for (const part of [
      'iterId=smoke-it0',
      'wver=w',
      'stage=0',
      'seed=42',
      'maxTicks=1200',
      'difficulty=hard',
    ]) {
      expect(url).toContain(part)
    }
  })
})

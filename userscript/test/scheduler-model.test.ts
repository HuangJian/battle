import { describe, expect, it } from 'bun:test'
import {
  countdownLabel,
  eventOpName,
  historyText,
  sanitizeTask,
  taskBelongsTo,
  type SchedulerTask,
} from '../src/notebook-companion/app/scheduler/model'

/**
 * scheduler-model.test.ts — W4-1 纯模型表驱动用例（不经过 Runtime / 存储 / DOM）。
 */
describe('scheduler/model 纯函数', () => {
  it('sanitizeTask：坏形状丢弃；合法形状补默认值', () => {
    expect(sanitizeTask(null)).toBeNull()
    expect(sanitizeTask({ id: '', nextAt: 1, action: 'run-all' })).toBeNull()
    expect(sanitizeTask({ id: 't', nextAt: Number.NaN, action: 'run-all' })).toBeNull()
    expect(sanitizeTask({ id: 't', nextAt: 1, action: 'bogus' })).toBeNull()
    const ok = sanitizeTask({
      id: 't1',
      nextAt: 123,
      action: 'run-all',
      notebookKey: 'a/b',
      target: { uuid: 'u1', index: 2, junk: true },
    })
    expect(ok).toEqual({
      id: 't1',
      nextAt: 123,
      action: 'run-all',
      notebookKey: 'a/b',
      sessionAtCreate: '',
      target: { uuid: 'u1', index: 2 },
      enabled: true,
      createdAt: 0,
    })
  })

  it('countdownLabel：>10 分钟回退、窗口内 M:SS、到点「即将运行」', () => {
    const cases: Array<[number, string]> = [
      [0, '即将运行'],
      [-5_000, '即将运行'],
      [61_000, '还有 1:01'],
      [600_000, '还有 10:00'],
      [600_001, '已定时'],
    ]
    for (const [left, want] of cases) expect(countdownLabel(1000 + left, 1000, '已定时')).toBe(want)
  })

  it('taskBelongsTo：运行类看 notebook；停止/中断看本页会话', () => {
    const ident = { notebookKey: 'a/b', session: 'sess-pg' }
    const base: SchedulerTask = {
      id: 't',
      nextAt: 1,
      action: 'run-cell',
      notebookKey: 'a/b',
      sessionAtCreate: 'other',
      enabled: true,
      createdAt: 0,
    }
    expect(taskBelongsTo(base, ident)).toBe(true)
    expect(taskBelongsTo({ ...base, action: 'run-all', notebookKey: 'x/y' }, ident)).toBe(false)
    expect(taskBelongsTo({ ...base, action: 'stop-session' }, ident)).toBe(false)
    expect(taskBelongsTo({ ...base, action: 'interrupt', sessionAtCreate: 'sess-pg' }, ident)).toBe(
      true,
    )
  })

  it('historyText / eventOpName：停会话细节与事件名', () => {
    expect(historyText('stop-session', { ok: true, detail: '删掉运行时文件' })).toBe(
      '停会话 · 关运行时（运行时文件已删除）',
    )
    expect(historyText('stop-session', { ok: false })).toBe('停会话')
    expect(historyText('run-cell', { ok: true })).toBe('运行 cell')
    expect(eventOpName({ kind: 'add', task: { id: 't' } as SchedulerTask })).toBe('schedule:add')
    expect(eventOpName({ kind: 'run', task: { id: 't' } as SchedulerTask, ok: true })).toBe(
      'schedule:run:ok',
    )
  })
})

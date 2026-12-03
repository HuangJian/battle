/**
 * `makeForceIntent` 的条件语义（P′-6.2 / P′-6.3）。
 *
 * 这两条臂的结论全押在「什么时候触发」上，所以触发条件是**可测的纯函数**，
 * 不靠 700 局读数反推：
 *   · `race@lead`        = `dE − dP ≤ lead`（与 God `baseRaceGap` 同一量）
 *   · `race-gated@lead`  = 上式 **且** 本局累计受压 `pressure ≥ gate`
 *
 * §214 的判据链：`race*` 全档口径与 `threatened` 全局开都 ≈0，但按 `pressure` 分层后
 * 效应翻符号（<30% 局负、≥30% 局正，DiD z 2.7~3.05）⇒ 门必须挂在 `pressure` 上，
 * 不能挂在瞬时 `threatened` 上。下面把这条钉死。
 */
import { describe, expect, it } from 'bun:test'
import { makeForceIntent } from '../tools/sim/export-eval-game'

const ctx = (over: Partial<Parameters<ReturnType<typeof makeForceIntent>>[0]>) => ({
  tick: 0,
  threatened: false,
  ringIntruders: 0,
  raceGap: Number.POSITIVE_INFINITY,
  pressure: 0,
  // 缺省给足预热窗口数，让下面各例只测门本身（预热单独一例）。
  pressureWindows: 999,
  ...over,
})

describe('makeForceIntent 条件语义', () => {
  it('race@4：gap 4 触发、gap 5 不触发（边界含等号）', () => {
    const f = makeForceIntent('INTERCEPT', 'race', 4)
    expect(f(ctx({ raceGap: 4 }))).toBe('INTERCEPT')
    expect(f(ctx({ raceGap: 5 }))).toBeUndefined()
    expect(f(ctx({ raceGap: Number.POSITIVE_INFINITY }))).toBeUndefined()
  })

  it('race-gated@4：gap 命中但 pressure 未过门 ⇒ 不触发（这是本臂的全部意义）', () => {
    const f = makeForceIntent('INTERCEPT', 'race-gated', 4, 0.3)
    expect(f(ctx({ raceGap: 2, pressure: 0.29 }))).toBeUndefined()
    expect(f(ctx({ raceGap: 2, pressure: 0.3 }))).toBe('INTERCEPT')
  })

  it('race-gated：gap 未命中时 pressure 再高也不触发（两道门是 AND，不是 OR）', () => {
    const f = makeForceIntent('INTERCEPT', 'race-gated', 4, 0.3)
    expect(f(ctx({ raceGap: 9, pressure: 0.95 }))).toBeUndefined()
  })

  it('pressure 门可调：gate 0.5 时 0.3 不再触发', () => {
    const f = makeForceIntent('INTERCEPT', 'race-gated', 8, 0.5)
    expect(f(ctx({ raceGap: 1, pressure: 0.3 }))).toBeUndefined()
    expect(f(ctx({ raceGap: 1, pressure: 0.6 }))).toBe('INTERCEPT')
  })

  it('预热：窗口数不足时即便 pressure 过门也不触发（局首累计量无统计意义）', () => {
    const f = makeForceIntent('INTERCEPT', 'race-gated', 6, 0.3, 40)
    expect(f(ctx({ raceGap: 1, pressure: 0.9, pressureWindows: 39 }))).toBeUndefined()
    expect(f(ctx({ raceGap: 1, pressure: 0.9, pressureWindows: 40 }))).toBe('INTERCEPT')
  })

  it('threatened / ring 仍与瞬时量绑定（对照：这两支不含 pressure）', () => {
    const th = makeForceIntent('INTERCEPT', 'threatened')
    expect(th(ctx({ threatened: true, pressure: 0 }))).toBe('INTERCEPT')
    expect(th(ctx({ threatened: false, pressure: 1 }))).toBeUndefined()
    const rg = makeForceIntent('INTERCEPT', 'ring')
    expect(rg(ctx({ ringIntruders: 1, pressure: 0 }))).toBe('INTERCEPT')
    expect(rg(ctx({ ringIntruders: 0, pressure: 1 }))).toBeUndefined()
  })
})

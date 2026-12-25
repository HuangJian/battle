/** panel/events.ts — 面板按钮点击与选项控件接线（行为原样搬运）。 */
import type { PanelAction, PanelHandlers, PanelOptions, PanelScheduleInput } from './index'

export interface BusyState {
  busy: boolean
}

export interface PanelFormRefs {
  autoEnabled: HTMLInputElement
  autoMinutes: HTMLInputElement
  ppoEnabled: HTMLInputElement
  idleEnabled: HTMLInputElement
  schedAt: HTMLInputElement
  schedAction: HTMLSelectElement
  schedAckWrap: HTMLElement
  schedAck: HTMLInputElement
  schedAdd: HTMLElement
}

type SetStatus = (text: string, tone?: 'ok' | 'warn' | 'error') => void

export function bindActionButtons(
  shadow: ShadowRoot,
  handlers: PanelHandlers,
  setStatus: SetStatus,
  setButtonsDisabled: (disabled: boolean) => void,
  state: BusyState,
): void {
  shadow.addEventListener('click', (e) => {
    if (state.busy) return
    const target = e.target as unknown as Element | null
    if (!target || typeof target.closest !== 'function') return
    const btn = target.closest('[data-act]') as HTMLElement | null
    if (!btn || btn.hasAttribute('disabled')) return
    const act = btn.getAttribute('data-act') as PanelAction | null
    const fn = act ? handlers[act] : undefined
    if (!fn) {
      setStatus(`未接线：${act ?? '?'}`, 'warn')
      return
    }
    state.busy = true
    setButtonsDisabled(true)
    let ret: void | Promise<unknown>
    try {
      ret = fn() // 同步调用：按钮点击的副作用当拍发生（返回 Promise 时才等）
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error')
      state.busy = false
      setButtonsDisabled(false)
      return
    }
    void Promise.resolve(ret)
      .catch((err: unknown) => setStatus(err instanceof Error ? err.message : String(err), 'error'))
      .finally(() => {
        state.busy = false
        setButtonsDisabled(false)
      })
  })
}

export function bindOptionControls(
  refs: PanelFormRefs,
  options: PanelOptions,
  setStatus: SetStatus,
): void {
  const {
    autoEnabled,
    autoMinutes,
    ppoEnabled,
    idleEnabled,
    schedAt,
    schedAction,
    schedAckWrap,
    schedAck,
    schedAdd,
  } = refs

  function applyAutoSave(): void {
    const enabled = autoEnabled.checked
    autoMinutes.disabled = !enabled
    const minutes = Math.min(1440, Math.max(1, Math.round(Number(autoMinutes.value) || 30)))
    autoMinutes.value = String(minutes)
    const value = { enabled, intervalMin: minutes }
    const ret = options.onAutoSaveChange?.(value)
    if (ret === undefined) {
      setStatus('自动保存未接线', 'warn')
      return
    }
    void Promise.resolve(ret)
      .then((err) => {
        if (typeof err === 'string' && err) setStatus(err, 'error')
        else setStatus(enabled ? `自动保存：每 ${minutes} 分钟` : '自动保存已关闭', 'ok')
      })
      .catch((e: unknown) => setStatus(e instanceof Error ? e.message : String(e), 'error'))
  }
  autoEnabled.addEventListener('change', applyAutoSave)
  autoMinutes.addEventListener('change', applyAutoSave)

  function applyStopPpo(): void {
    const enabled = ppoEnabled.checked
    const ret = options.onStopPpoChange?.(enabled)
    if (ret === undefined) {
      setStatus('离线接管未接线', 'warn')
      return
    }
    void Promise.resolve(ret)
      .then((err) => {
        if (typeof err === 'string' && err) setStatus(err, 'error')
        else
          setStatus(
            enabled ? '已开启：训练开始后上报停止其它 ppo worker' : '已关闭：训练开始只上报',
            'ok',
          )
      })
      .catch((e: unknown) => setStatus(e instanceof Error ? e.message : String(e), 'error'))
  }
  ppoEnabled.addEventListener('change', applyStopPpo)

  function applyIdleStop(): void {
    const enabled = idleEnabled.checked
    const ret = options.onIdleStopChange?.(enabled)
    if (ret === undefined) {
      setStatus('空闲停会话未接线', 'warn')
      return
    }
    void Promise.resolve(ret)
      .then((err) => {
        if (typeof err === 'string' && err) setStatus(err, 'error')
        else
          setStatus(
            enabled
              ? '已开启：hub 不可达 / 队列静默 10 分钟 ⇒ 倒计时后停会话'
              : '已关闭：空闲停会话',
            'ok',
          )
      })
      .catch((e: unknown) => setStatus(e instanceof Error ? e.message : String(e), 'error'))
  }
  idleEnabled.addEventListener('change', applyIdleStop)

  schedAction.addEventListener('change', () => {
    schedAckWrap.hidden = schedAction.value !== 'stop-session'
  })
  schedAdd.addEventListener('click', () => {
    const input: PanelScheduleInput = {
      at: schedAt.value,
      action: schedAction.value,
    }
    if (input.action === 'stop-session' && !schedAck.checked) {
      setStatus('先勾选「我确认到点会停止会话」', 'error')
      return
    }
    const ret = options.onScheduleAdd?.(input)
    if (ret === undefined) {
      setStatus('定时未接线', 'warn')
      return
    }
    void Promise.resolve(ret)
      .then((err) => {
        if (typeof err === 'string' && err) setStatus(err, 'error')
        else setStatus(`已添加定时：${input.at}`, 'ok')
      })
      .catch((e: unknown) => setStatus(e instanceof Error ? e.message : String(e), 'error'))
  })
}

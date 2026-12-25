import { afterEach, describe, expect, it } from 'bun:test'
import { loadDom, type DomHandle } from '../happydom'
import type { Runtime } from '../src/runtime'
import {
  mountPanel,
  PANEL_Z_INDEX,
  parsePanelPosition,
  readPanelPosition,
  type PanelPosition,
} from '../src/notebook-companion/ui/panel'

const opened: DomHandle[] = []
function dom(): DomHandle {
  const w = loadDom('<html><body></body></html>')
  opened.push(w)
  return w
}
afterEach(() => {
  for (const w of opened.splice(0)) w.close()
})

const docOf = (w: DomHandle): Document => w.document as unknown as Document

/** happy-dom 有 PointerEvent 就用它，没有就退回 MouseEvent（拖拽只读坐标/按键/pointerId）。 */
function pointer(w: DomHandle, type: string, init: Record<string, unknown>): Event {
  const Ctor = (w as unknown as { PointerEvent?: new (t: string, i: unknown) => Event })
    .PointerEvent
  if (Ctor) return new Ctor(type, init)
  // happy-dom 的 MouseEventInit 与 DOM 类型不同名（view 不容 null）⇒ 逐字段定义，不硬转类型。
  const ev = new w.MouseEvent(type)
  for (const [key, value] of Object.entries(init)) {
    Object.defineProperty(ev, key, { value, configurable: true })
  }
  return ev as unknown as Event
}

describe('面板：按钮 → handler，状态/忙态可见', () => {
  it('每个 data-act 都接到同名 handler；未知 action 不静默', async () => {
    const w = dom()
    const calls: string[] = []
    const panel = mountPanel(docOf(w), {
      saveAndClear: () => {
        calls.push('saveAndClear')
      },
      scrollTop: () => {
        calls.push('scrollTop')
      },
    })
    const shadow = panel.host.shadowRoot!
    for (const act of ['saveAndClear', 'scrollTop']) {
      ;(shadow.querySelector(`[data-act="${act}"]`) as HTMLElement).click()
      await new Promise((r) => setTimeout(r, 0))
    }
    expect(calls).toEqual(['saveAndClear', 'scrollTop'])
    panel.destroy()
    expect(w.document.querySelector('#bnc-panel-host')).toBeNull()
  })

  it('浮窗 z-index 用 32 位上限（压过页面原生弹窗），最小化小方块同值', () => {
    const panel = mountPanel(docOf(dom()), {})
    const css = panel.host.shadowRoot!.querySelector('style')!.textContent ?? ''
    expect(PANEL_Z_INDEX).toBe(2147483647)
    expect(css.match(new RegExp(`z-index: ${PANEL_Z_INDEX}`, 'g'))).toHaveLength(2)
    expect(css).not.toContain('z-index: 2147483646')
    panel.destroy()
  })

  it('setSession：面板上能看见本页写哪份日志（多开页签时靠它认页面）', () => {
    const w = dom()
    const panel = mountPanel(docOf(w), {})
    const sess = panel.host.shadowRoot!.querySelector('[data-sess]') as HTMLElement
    expect(sess.textContent).toBe('') // 未连上 frame 之前不编名字
    panel.setSession('notebook:kaggle-a-b-edit-ab12cd')
    expect(sess.textContent).toBe('日志 notebook:kaggle-a-b-edit-ab12cd')
    expect(sess.title).toBe('notebook:kaggle-a-b-edit-ab12cd')
    panel.destroy()
  })

  it('setHubSync：hub_url 同步结果上屏（成功/未改/失败原因）', () => {
    const panel = mountPanel(docOf(dom()), {})
    const el = panel.host.shadowRoot!.querySelector('[data-hub]') as HTMLElement
    expect(el.textContent).toBe('')
    panel.setHubSync('hub_url 已更新 → https://hub.test', 'ok')
    expect(el.textContent).toContain('已更新')
    expect(el.getAttribute('data-tone')).toBe('ok')
    panel.setHubSync('hub_url 未同步：dashboard 未起', 'error')
    expect(el.textContent).toContain('未同步')
    expect(el.getAttribute('data-tone')).toBe('error')
    panel.destroy()
  })

  it('setSchedule：行上屏；勾选/删除回调带 id', () => {
    const w = dom()
    const removed: string[] = []
    const toggled: Array<[string, boolean]> = []
    const panel = mountPanel(
      docOf(w),
      {},
      {
        onScheduleRemove: (id) => removed.push(id),
        onScheduleToggle: (id, enabled) => toggled.push([id, enabled]),
      },
    )
    const shadow = panel.host.shadowRoot!
    panel.setSchedule([])
    expect(shadow.querySelector('.slist')!.textContent).toContain('没有定时任务')
    panel.setSchedule([
      { id: 't1', text: '09:00 每天 · 运行全部', next: '今天 09:00', enabled: true },
    ])
    const item = shadow.querySelector('.sitem')!
    expect(item.textContent).toContain('09:00 每天 · 运行全部')
    expect(item.textContent).toContain('今天 09:00')
    const cb = item.querySelector('input') as HTMLInputElement
    cb.checked = false
    cb.dispatchEvent(new w.Event('change') as unknown as Event)
    expect(toggled).toEqual([['t1', false]])
    ;(item.querySelector('button') as HTMLButtonElement).click()
    expect(removed).toEqual(['t1'])
    panel.destroy()
  })

  it('setHistory：执行历史上屏（成功/失败+原因），清空后隐藏', () => {
    const panel = mountPanel(docOf(dom()), {})
    const shadow = panel.host.shadowRoot!
    const hist = shadow.querySelector('[data-hist]') as HTMLElement
    expect(hist.hidden).toBe(true)
    panel.setHistory([
      { at: '22:45:03', text: '运行全部', ok: true },
      { at: '22:46:10', text: '停会话', ok: false, reason: '找不到 Stop session 按钮' },
    ])
    expect(hist.hidden).toBe(false)
    expect(hist.textContent).toContain('执行历史')
    expect(hist.textContent).toContain('22:45:03')
    expect(hist.textContent).toContain('运行全部 ✓')
    expect(hist.textContent).toContain('停会话 ✗')
    expect(hist.textContent).toContain('找不到 Stop session 按钮')
    expect(hist.querySelector('.hitem[data-ok="0"]')).not.toBeNull()
    panel.setHistory([])
    expect(hist.hidden).toBe(true)
    expect(hist.textContent).toBe('')
    panel.destroy()
  })

  it('countdown：0 秒立即放行；点「取消」⇒ false', async () => {
    const w = dom()
    const panel = mountPanel(docOf(w), {})
    const shadow = panel.host.shadowRoot!
    expect(await panel.countdown('x', 0)).toBe(true)
    const pending = panel.countdown('即将停会话', 30)
    ;(shadow.querySelector('[data-ask-cancel]') as HTMLButtonElement).click()
    expect(await pending).toBe(false)
    panel.destroy()
  })

  it('添加定时：stop-session 未勾确认 ⇒ 红字不回调；勾了才回调', () => {
    const w = dom()
    const calls: Array<{ at: string; action: string }> = []
    const panel = mountPanel(
      docOf(w),
      {},
      {
        onScheduleAdd: (input) => {
          calls.push(input)
          return null
        },
      },
    )
    const shadow = panel.host.shadowRoot!
    const action = shadow.querySelector('[data-sched="action"]') as HTMLSelectElement
    action.value = 'stop-session'
    action.dispatchEvent(new w.Event('change') as unknown as Event)
    ;(shadow.querySelector('[data-sched="add"]') as HTMLButtonElement).click()
    expect(calls).toEqual([])
    expect(shadow.querySelector('.status')!.textContent).toContain('勾选')
    ;(shadow.querySelector('[data-sched="ack"]') as HTMLInputElement).checked = true
    ;(shadow.querySelector('[data-sched="add"]') as HTMLButtonElement).click()
    expect(calls).toEqual([{ at: '09:00', action: 'stop-session' }])
    panel.destroy()
  })

  it('自动保存：开关/周期回传；关闭时分钟框禁用', async () => {
    const w = dom()
    const calls: Array<{ enabled: boolean; intervalMin: number }> = []
    const panel = mountPanel(
      docOf(w),
      {},
      {
        autoSave: { enabled: true, intervalMin: 30 },
        onAutoSaveChange: (value) => {
          calls.push(value)
          return null
        },
      },
    )
    const shadow = panel.host.shadowRoot!
    const enabled = shadow.querySelector('[data-auto="enabled"]') as HTMLInputElement
    const minutes = shadow.querySelector('[data-auto="minutes"]') as HTMLInputElement
    expect(enabled.checked).toBe(true)
    expect(minutes.value).toBe('30')

    minutes.value = '15'
    minutes.dispatchEvent(new w.Event('change') as unknown as Event)
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ enabled: true, intervalMin: 15 }])
    expect(shadow.querySelector('.status')!.textContent).toContain('15 分钟')

    enabled.checked = false
    enabled.dispatchEvent(new w.Event('change') as unknown as Event)
    await new Promise((r) => setTimeout(r, 0))
    expect(calls.at(-1)).toEqual({ enabled: false, intervalMin: 15 })
    expect(minutes.disabled).toBe(true)
    expect(shadow.querySelector('.status')!.textContent).toContain('已关闭')
    panel.destroy()
  })

  it('离线接管：默认隐藏/关闭；显示后勾选回传本页开关', async () => {
    const w = dom()
    const calls: boolean[] = []
    const panel = mountPanel(
      docOf(w),
      {},
      {
        stopPpo: false,
        onStopPpoChange: (enabled) => {
          calls.push(enabled)
          return null
        },
      },
    )
    const shadow = panel.host.shadowRoot!
    const group = shadow.querySelector('[data-ppo-group]') as HTMLElement
    const box = shadow.querySelector('[data-ppo="enabled"]') as HTMLInputElement
    expect(group.hidden).toBe(true)
    expect(box.checked).toBe(false)
    panel.setStopPpoVisible(true)
    expect(group.hidden).toBe(false)
    box.checked = true
    box.dispatchEvent(new w.Event('change') as unknown as Event)
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([true])
    expect(shadow.querySelector('.status')!.textContent).toContain('已开启')
    panel.destroy()
  })

  it('忙态禁用全部按钮，handler 完成后恢复；异常写红字', async () => {
    const w = dom()
    let release: () => void = () => {}
    const panel = mountPanel(docOf(w), {
      flush: () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
      jumpConfig: () => {
        throw new Error('boom')
      },
    })
    const shadow = panel.host.shadowRoot!
    const flush = shadow.querySelector('[data-act="flush"]') as HTMLElement
    flush.click()
    expect(flush.hasAttribute('disabled')).toBe(true)
    release()
    await new Promise((r) => setTimeout(r, 0))
    expect(flush.hasAttribute('disabled')).toBe(false)

    ;(shadow.querySelector('[data-act="jumpConfig"]') as HTMLElement).click()
    await new Promise((r) => setTimeout(r, 0))
    expect(shadow.querySelector('.status')!.textContent).toContain('boom')
    expect(shadow.querySelector('.status')!.getAttribute('data-tone')).toBe('error')
    panel.destroy()
  })

  it('标题栏拖拽：改 left/top、夹在视口内、松手后不再跟手', () => {
    const w = dom()
    const panel = mountPanel(docOf(w), {})
    const shadow = panel.host.shadowRoot!
    const bnc = shadow.querySelector('.bnc') as HTMLElement
    const handle = shadow.querySelector('[data-drag]') as HTMLElement
    const doc = docOf(w) as unknown as EventTarget

    handle.dispatchEvent(
      pointer(w, 'pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 400,
        clientY: 300,
        pointerId: 1,
      }),
    )
    // 锚点从 right/bottom 换成 left/top，视觉位置不变
    expect(bnc.style.right).toBe('auto')
    expect(bnc.style.bottom).toBe('auto')
    expect(bnc.getAttribute('data-dragging')).toBe('1')

    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: 500, clientY: 400, pointerId: 1 }))
    expect(bnc.style.left).toBe('100px')
    expect(bnc.style.top).toBe('100px')

    // 拖出视口 ⇒ 夹到边距（happy-dom 无布局，宽高按 0 算 ⇒ 上限 = 视口 - 6）
    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: 5000, clientY: 5000, pointerId: 1 }))
    expect(bnc.style.left).toBe('1018px')
    expect(bnc.style.top).toBe('762px')
    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: -5000, clientY: -5000, pointerId: 1 }))
    expect(bnc.style.left).toBe('6px')
    expect(bnc.style.top).toBe('6px')

    // 别的指针不干扰
    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: 300, clientY: 200, pointerId: 2 }))
    expect(bnc.style.left).toBe('6px')

    doc.dispatchEvent(pointer(w, 'pointerup', { pointerId: 1 }))
    expect(bnc.hasAttribute('data-dragging')).toBe(false)
    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: 300, clientY: 200, pointerId: 1 }))
    expect(bnc.style.left).toBe('6px')

    panel.destroy()
  })

  it('按钮按功能分区：首组无组名 / 折叠 / 跳转（顶 · 底 · CFG）/ 自动 + 定时', () => {
    const panel = mountPanel(docOf(dom()), {})
    const shadow = panel.host.shadowRoot!
    const labels = [...shadow.querySelectorAll('.glabel')].map((el) => el.textContent)
    // 首组（保存/打开日志）不再有「日志」组标题；时区标签随时区变，只钉「有这一组」
    expect(labels.slice(0, 3)).toEqual(['折叠', '跳转', '自动'])
    expect(labels[3]).toContain('定时（一次性')
    const groups = [...shadow.querySelectorAll('.group')]
    expect(groups.map((g) => g.querySelectorAll('button').length)).toEqual([3, 4, 3, 0, 1, 0])
    expect(groups[0]!.querySelector('.glabel')).toBeNull()
    const jump = [...groups[2]!.querySelectorAll('[data-act]')].map((el) =>
      el.getAttribute('data-act'),
    )
    expect(jump).toEqual(['scrollTop', 'scrollBottom', 'jumpConfig'])
    expect(shadow.querySelectorAll('[data-act]').length).toBe(10)
    expect(shadow.querySelector('[data-act="stopSession"]')).toBeNull()
    panel.destroy()
  })

  it('setStatus 写文本与 tone（ok/warn/error）', () => {
    const panel = mountPanel(docOf(dom()), {})
    panel.setStatus('已连接', 'ok')
    const status = panel.host.shadowRoot!.querySelector('.status') as HTMLElement
    expect(status.textContent).toBe('已连接')
    expect(status.getAttribute('data-tone')).toBe('ok')
    panel.setBusy(true)
    expect(
      (panel.host.shadowRoot!.querySelector('[data-act="flush"]') as HTMLElement).hasAttribute(
        'disabled',
      ),
    ).toBe(true)
    panel.destroy()
  })
})

describe('面板位置持久化（GM 存储）', () => {
  it('parsePanelPosition：合法坐标才收，坏值一律 null', () => {
    expect(parsePanelPosition({ left: 12, top: 34 })).toEqual({ left: 12, top: 34 })
    const bad: unknown[] = [
      null,
      undefined,
      'x',
      [],
      { left: 1 },
      { left: '1', top: 2 },
      { left: Number.NaN, top: 0 },
      { left: 0, top: Number.POSITIVE_INFINITY },
    ]
    for (const raw of bad) expect(parsePanelPosition(raw)).toBeNull()
  })

  it('readPanelPosition：读 GM 存储；没有 / 坏值 ⇒ null', () => {
    const stored = { getValue: () => ({ left: 7, top: 9 }) } as unknown as Runtime
    expect(readPanelPosition(stored)).toEqual({ left: 7, top: 9 })
    const empty = {
      getValue: (_key: string, fallback: unknown) => fallback,
    } as unknown as Runtime
    expect(readPanelPosition(empty)).toBeNull()
  })

  it('挂载时恢复上次位置；超出视口 ⇒ 夹回可见区', () => {
    const w = dom()
    const panel = mountPanel(docOf(w), {}, { position: { left: 200, top: 150 } })
    const bnc = panel.host.shadowRoot!.querySelector('.bnc') as HTMLElement
    expect(bnc.style.left).toBe('200px')
    expect(bnc.style.top).toBe('150px')
    expect(bnc.style.right).toBe('auto')
    expect(bnc.style.bottom).toBe('auto')
    panel.destroy()

    const panel2 = mountPanel(docOf(dom()), {}, { position: { left: 99_999, top: -50 } })
    const bnc2 = panel2.host.shadowRoot!.querySelector('.bnc') as HTMLElement
    expect(bnc2.style.left).toBe('1018px')
    expect(bnc2.style.top).toBe('6px')
    panel2.destroy()
  })

  it('拖拽结束才写回夹取后的坐标；只点标题栏不写', () => {
    const w = dom()
    const saved: PanelPosition[] = []
    const panel = mountPanel(
      docOf(w),
      {},
      { position: { left: 200, top: 150 }, onMove: (p) => saved.push(p) },
    )
    const shadow = panel.host.shadowRoot!
    const handle = shadow.querySelector('[data-drag]') as HTMLElement
    const doc = docOf(w) as unknown as EventTarget

    // 点一下标题栏（没移动）→ 不写存储
    handle.dispatchEvent(
      pointer(w, 'pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 300,
        clientY: 250,
        pointerId: 1,
      }),
    )
    doc.dispatchEvent(pointer(w, 'pointerup', { pointerId: 1 }))
    expect(saved).toEqual([])

    handle.dispatchEvent(
      pointer(w, 'pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 300,
        clientY: 250,
        pointerId: 1,
      }),
    )
    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: 350, clientY: 300, pointerId: 1 }))
    doc.dispatchEvent(pointer(w, 'pointerup', { pointerId: 1 }))
    expect(saved).toEqual([{ left: 250, top: 200 }])
    panel.destroy()
  })
})

describe('面板最小化：收起成小方块（可拖拽 · 点一下还原）', () => {
  const miniOf = (panel: ReturnType<typeof mountPanel>): HTMLElement =>
    panel.host.shadowRoot!.querySelector('[data-mini]') as HTMLElement
  const boxOf = (panel: ReturnType<typeof mountPanel>): HTMLElement =>
    panel.host.shadowRoot!.querySelector('.bnc') as HTMLElement
  const minBtnOf = (panel: ReturnType<typeof mountPanel>): HTMLElement =>
    panel.host.shadowRoot!.querySelector('[data-min]') as HTMLElement

  it('最小化 ⇒ 面板收起 + 小方块出现在面板原位；标题栏按钮不触发拖拽', () => {
    const w = dom()
    const panel = mountPanel(docOf(w), {}, { position: { left: 200, top: 150 } })
    const bnc = boxOf(panel)
    const mini = miniOf(panel)
    const minBtn = minBtnOf(panel)

    expect(mini.hidden).toBe(true)
    minBtn.dispatchEvent(
      pointer(w, 'pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 300,
        clientY: 250,
        pointerId: 1,
      }),
    )
    expect(bnc.hasAttribute('data-dragging')).toBe(false) // 按按钮 = 按按钮，不是拖面板
    minBtn.click()

    expect(bnc.hidden).toBe(true)
    expect(mini.hidden).toBe(false)
    expect(mini.style.left).toBe('200px')
    expect(mini.style.top).toBe('150px')
    expect(mini.getAttribute('role')).toBe('button')
    expect(mini.getAttribute('tabindex')).toBe('0')
    panel.destroy()
  })

  it('小方块可拖拽：拖完只记位置不还原；点一下才还原到小方块那儿', () => {
    const w = dom()
    const saved: PanelPosition[] = []
    const panel = mountPanel(
      docOf(w),
      {},
      { position: { left: 200, top: 150 }, onMove: (p) => saved.push(p) },
    )
    const bnc = boxOf(panel)
    const mini = miniOf(panel)
    const doc = docOf(w) as unknown as EventTarget
    minBtnOf(panel).click()

    mini.dispatchEvent(
      pointer(w, 'pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 210,
        clientY: 160,
        pointerId: 3,
      }),
    )
    expect(mini.getAttribute('data-dragging')).toBe('1')
    doc.dispatchEvent(pointer(w, 'pointermove', { clientX: 260, clientY: 210, pointerId: 3 }))
    expect(mini.style.left).toBe('250px')
    expect(mini.style.top).toBe('200px')
    doc.dispatchEvent(pointer(w, 'pointerup', { pointerId: 3 }))
    expect(mini.hasAttribute('data-dragging')).toBe(false)
    expect(bnc.hidden).toBe(true) // 拖拽不等于点一下
    expect(saved).toEqual([]) // 拖小方块不写面板位置（还原那拍才写）

    mini.click() // 拖拽后浏览器补的 click 当「不是点一下」吃掉
    expect(bnc.hidden).toBe(true)
    mini.click() // 真·点一下 ⇒ 还原
    expect(mini.hidden).toBe(true)
    expect(bnc.hidden).toBe(false)
    expect(bnc.style.left).toBe('250px')
    expect(bnc.style.top).toBe('200px')
    expect(saved).toEqual([{ left: 250, top: 200 }])
    panel.destroy()
  })

  it('键盘 Enter/空格 也能还原；倒计时开始会先把面板放出来（取消键看得见）', async () => {
    const w = dom()
    const panel = mountPanel(docOf(w), {})
    const bnc = boxOf(panel)
    const mini = miniOf(panel)

    /** happy-dom 的事件类型与 lib.dom 不同名（测试边界一次强转，与文件头同一个理由）。 */
    const key = (k: string): Event =>
      new w.KeyboardEvent('keydown', { key: k, bubbles: true }) as unknown as Event

    minBtnOf(panel).click()
    mini.dispatchEvent(key('Enter'))
    expect(bnc.hidden).toBe(false)

    minBtnOf(panel).click()
    mini.dispatchEvent(key(' '))
    expect(bnc.hidden).toBe(false)

    minBtnOf(panel).click()
    const p = panel.countdown('准备保存', 0)
    expect(bnc.hidden).toBe(false)
    // eslint-disable-next-line @typescript-eslint/await-thenable -- Bun async matcher is thenable at runtime
    await expect(p).resolves.toBe(true)
    panel.destroy()
  })
})

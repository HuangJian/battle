/**
 * frame.ts — Kaggle notebook 帧角色（iframe 内部）：搬运 + 离线看门狗 + 桥。
 *
 * 只搬不拆（plan W2-3）：与原 `boot.ts` 的 `startFrame` 逐行等价；计时器与监听经 `lifecycle`。
 */
import type { Runtime } from '../../../runtime'
import { applyPageAutoSave, autoSaveKeyFor, type BncConfig } from '../../config'
import type { FrameAdapter } from '../../sites/types'
import { KaggleFrameAdapter, KaggleSessionAdapter } from '../../sites/kaggle'
import { createFrameBridge, type BridgeWindow } from '../bridge'
import { cellsExecuting, runFrameCommand } from '../commands'
import { createOfflineWatch } from '../offline-watch'
import { HUB_SYNC_INTERVAL_MS, startHubUrlSync } from '../hub-sync'
import { createShipLoop } from '../ship-loop'
import { createLifecycle } from '../lifecycle'
import { pageTag, writerTag } from '../identity'

/** frame 侧：监听自己的 window，所有回发都走 `window.parent`。 */
function frameBridgeWindow(win: Window): BridgeWindow {
  return {
    parent: win.parent,
    addEventListener: (_type, fn) =>
      win.addEventListener('message', (e: MessageEvent) => {
        fn({ data: e.data, origin: e.origin, source: e.source, self: win, parent: win.parent })
      }),
    postMessage: (_target, msg, origin) => (win.parent as Window).postMessage(msg, origin),
  }
}

export function startFrame(
  doc: Document,
  win: Window,
  href: string,
  config: BncConfig,
  runtime: Runtime,
  log: (msg: string) => void,
): () => void {
  const lc = createLifecycle(win)
  const adapter: FrameAdapter = new KaggleFrameAdapter(doc)
  const session = new KaggleSessionAdapter(doc, href)
  const page = pageTag(win)
  applyPageAutoSave(runtime, page, config)
  const loop = createShipLoop({
    doc,
    href,
    referrer: doc.referrer,
    config,
    runtime,
    adapter,
    pageTag: page,
    writer: writerTag(win, 'frame'),
    onError: (message) => log(`ship: ${message}`),
  })

  // 先别 start：等 host 在 attach 里送进 notebook 身份再搬运，否则首拍会写进
  // kaggle-unknown-edit 的日志（改名后那份日志还缺开头）。兜底 3s 让单独打开的 frame 照常跑。
  let started = false
  const startLoop = (): void => {
    if (started) return
    started = true
    loop.start()
  }
  lc.after(3000, startLoop)

  const openLog = (): void => {
    win.open(
      `${config.dashboardBase}/log/${encodeURIComponent(`notebook:${loop.session}`)}`,
      '_blank',
      'noopener',
    )
  }
  const openConfig = (): void => {
    runtime.setClipboard(JSON.stringify(config, null, 2))
    log(`配置已复制到剪贴板（自动保存按页存 ${autoSaveKeyFor(page)}；其余在 bnc:config）`)
  }

  /** attach 后强制补报一次执行态：host 会先撤掉 🔥，不能等 5 拍心跳。 */
  let forceCellReport = false
  const bridge = createFrameBridge(frameBridgeWindow(win), {
    handle: (name, args) =>
      runFrameCommand(
        { loop, adapter, session, openLog, openConfig, configMarkers: config.configMarkers },
        name,
        args,
      ),
    isReady: () => adapter.ready,
    session: () => loop.session,
    onAttach: (m) => {
      if (m.sessionBase) loop.setSessionBase(m.sessionBase)
      if (m.autoSave) loop.setAutoSave(m.autoSave.enabled, m.autoSave.intervalSec)
      startLoop()
      forceCellReport = true
      log(`bridge attach（nonce=${m.nonce ?? '∅'}）`)
    },
    onError: (reason) => log(`bridge: ${reason}`),
  })

  // 离线训练页（battle.offline.ipynb）：训练 cell 从排队转真正执行时，经桥上报一次。
  // 只读监控：不点运行、不停会话；host 负责落 `/api/notebookOp`。
  const offline = config.enabled
    ? createOfflineWatch({
        snapshot: () => ({
          cells: adapter.cells(),
          sourceText: (cell) => adapter.sourceText(cell),
          executing: (cell) => adapter.cellExecuting(cell),
          outputText: (cell) => adapter.outputText(cell),
          kernelStatus: adapter.kernelStatus(),
        }),
      })
    : null
  let offlineNoted = false
  // 诊断只发一次：目标在跑但判据没成立时，把「卡在哪一格」（exec / kernel / output 长度）
  // 写进 op 日志。2026-11-11 的现场就是缺这一行——两天里只有「没上报」，看不出为什么。
  let offlineDiagSent = false
  if (offline !== null)
    lc.every(1000, () => {
      const start = offline.poll()
      const hit = offline.detected()
      const diag = offline.diag()
      if (diag.execPolls === 0) offlineDiagSent = false
      if (hit && !offlineNoted) {
        offlineNoted = true
        bridge.note('offline:detected', {
          value: `cell=${hit.index} id=${hit.id} kernel=${diag.kernel} outLen=${diag.outLen}`,
        })
      }
      if (start) {
        bridge.note('offline:cell-start', {
          value: `cell=${start.cell.index} id=${start.cell.id} waited=${start.waitedMs}ms evidence=${start.evidence} kernel=${diag.kernel} outLen=${diag.outLen}`,
        })
        return
      }
      // 连续 5 拍执行中却没上报 ⇒ 打一行读数（一次执行周期只一行）。
      if (!offlineDiagSent && diag.execPolls >= 5) {
        offlineDiagSent = true
        bridge.note('offline:watch-diag', {
          value:
            `cell=${hit ? hit.index : '-'} execPolls=${diag.execPolls} kernel=${diag.kernel} ` +
            `outLen=${diag.outLen} others=${diag.others} waited=${diag.waitedMs}ms phase=${diag.phase}`,
        })
      }
    })

  // 有 code cell 在执行 ⇒ 外层标签页 favicon 换 🔥（帧自己的图标不进标签栏，只有 host 能改）。
  // 只在变化时发，另每 5 拍补一条心跳：host 的桥短暂出错时会清掉状态，不能等到 cell 停掉才恢复。
  let lastCellsBusy: boolean | null = null
  let cellTicks = 0
  lc.every(1000, () => {
    cellTicks += 1
    // 还没有 attach（单独打开帧）时没有回报对象；别把心跳堆进 pendingNotes。
    if (!bridge.nonce) return
    const busy = cellsExecuting(adapter)
    if (!forceCellReport && busy === lastCellsBusy && cellTicks % 5 !== 0) return
    forceCellReport = false
    lastCellsBusy = busy
    bridge.note('status:cells', { value: busy ? '1' : '0' })
  })

  // 页首同步 CFG['hub_url']：hub 的 cloudflared 隧道换了 URL，notebook 里的配置跟着换。
  // 页面开着时隧道也可能被 hub 重启换掉 ⇒ 周期复查（值没变就一次写都不发）。
  // 结果经 bridge 送到外层面板（成功 / 未改 / 失败原因都要看得见，不能只进 console）。
  const hubSync = config.enabled
    ? startHubUrlSync({
        runtime,
        dashboardBase: config.dashboardBase,
        adapter,
        markers: config.configMarkers,
        intervalMs: HUB_SYNC_INTERVAL_MS,
        log: (msg) => log(`hub: ${msg}`),
        onResult: (r) => {
          bridge.note(
            'hub:sync',
            r.ok ? { ok: true, value: r.detail ?? 'ok' } : { ok: false, reason: r.reason },
          )
        },
      })
    : null

  // 自动清空的「近 10s 有交互」闸：捕获阶段，不改页面行为。
  const touch = (): void => loop.lastInteractionAt(Date.now())
  for (const ev of ['keydown', 'pointerdown', 'wheel', 'scroll'] as const) {
    lc.listen(win, ev, touch, { capture: true, passive: true })
  }

  runtime.registerMenuCommand('Notebook: 保存并清空', () => {
    void loop.saveAndClear().then((r) => {
      log(r.ok ? `已保存并清空（${r.bytes}B）` : `未清空：${r.reason ?? '保存未完成'}`)
    })
  })
  runtime.registerMenuCommand('Notebook: 打开日志', openLog)
  runtime.registerMenuCommand('Notebook: 复制配置', openConfig)
  log(
    `frame 启动（session=notebook:${loop.session} notebook=${adapter.ready ? 'yes' : 'waiting'}）`,
  )

  return () => {
    lc.dispose()
    hubSync?.cancel()
    loop.stop()
    bridge.destroy()
  }
}

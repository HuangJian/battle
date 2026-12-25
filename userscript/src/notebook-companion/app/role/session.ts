/**
 * session.ts — 单份会话接线（plan W2-1）：下行命令轮询 / 空闲停会话 / 每秒拍 / 可见性拍。
 *
 * 两角色共用同一份；全部差异经 `RolePorts`（markState / offlineDetected / stopSession /
 * tickExtra）。计时器与监听统一走 `lifecycle`。
 */
import {
  createIdleStop,
  fetchHubQueueFacts,
  IDLE_CONFIRM_SEC,
  IDLE_POLL_MS,
  type IdleStopDue,
} from '../idle-stop'
import { createStopCmdPoller } from '../stop-cmd'
import { loadIdleStop } from '../../config'
import type { Lifecycle } from '../lifecycle'
import type { RoleConsole } from './console'
import type { RolePorts } from './ports'

export function wireSession(ports: RolePorts, ctx: RoleConsole, lc: Lifecycle): void {
  const { config, runtime, doc } = ports

  // 下行命令（`stopOthers`）：别的页开始离线训练时，dashboard 让我们停会话。
  // 与 op 日志同一条通道（GET /api/notebookCmds → stopSession → ack 落 op）；伴生脚本关掉就不取。
  ctx.stopCmd = config.enabled
    ? createStopCmdPoller({
        runtime,
        dashboardBase: config.dashboardBase,
        site: ports.site,
        session: () => ports.opSession(),
        stop: () => ports.stopSession(),
        onEvent: ctx.op,
      })
    : null
  ctx.stopCmd?.start()

  // 空闲停会话（选项在面板，开关全局）：hub 不可达 / 队列静默 ⇒ 倒计时（可取消）⇒ stopSession。
  // 判据只看 dashboard 的 /api/hubQueue：页面不碰 hub 地址与 token（与 hub_url 同步同一条纪律）。
  const onIdleDue = async (due: IdleStopDue): Promise<void> => {
    const text =
      due.kind === 'unreachable' ? `hub 不可达（${due.detail}）` : `没有待训练任务（${due.detail}）`
    ctx.op('idleStop:due', text)
    await ctx.ops.flush() // 先把证据排空：会话停掉之后这份日志可能没人再搬
    ctx.panel.setStatus(`空闲停会话：${text}`, 'warn')
    // 后台页弹不出倒计时 ⇒ 按开关的预授权执行（与调度器 confirm 同一口径），证据行已落。
    const proceed =
      doc.hidden || !ctx.panel
        ? true
        : await ctx.panel.countdown(`即将停会话：${text}`, IDLE_CONFIRM_SEC)
    if (!proceed) {
      ctx.op('idleStop:cancel', text)
      ctx.idleStop?.reset() // 取消后重新计窗（不然这次判决之后再也不喊）
      ctx.panel.setStatus('已取消：空闲停会话', 'ok')
      return
    }
    const r = await ports.stopSession()
    ctx.op(
      'idleStop:stop',
      `${r.ok ? 'ok' : 'fail'} ${text}${r.ok ? '' : `：${r.reason ?? '未知'}`}`,
    )
    ctx.panel.setStatus(
      r.ok ? '空闲停会话已执行（hub 上没活了）' : `空闲停会话失败：${r.reason ?? '未知'}`,
      r.ok ? 'ok' : 'error',
    )
  }
  const idleStop = config.enabled
    ? createIdleStop({
        enabled: () => loadIdleStop(runtime, false),
        // 离线训练页（battle.offline.ipynb）：整课在本机跑时 hub 队列静默，得把 live hold 算成活。
        autonomous: () => ports.offlineDetected(),
        facts: () => fetchHubQueueFacts({ runtime, dashboardBase: config.dashboardBase }),
        onEvent: ctx.op,
        onDue: (due) => void onIdleDue(due),
      })
    : null
  ctx.idleStop = idleStop
  if (idleStop) lc.every(IDLE_POLL_MS, () => void idleStop.poll())

  // 倒计时只上 cell 徽标：每秒把「运行 cell」的剩余时间刷进帧内（不占面板）；
  // 同一拍刷 favicon 的定时/执行态，并每 5s 读一次会话状态
  // （限额关机 / 平台闲时关机不会经过我们的停会话路径，只能看页面自己的状态）。
  let sessionPollTick = 0
  lc.every(1000, () => {
    ctx.syncMarks()
    ports.tickExtra(ctx.favicon)
    ctx.favicon.setScheduled(ctx.hasScheduledTasks())
    ctx.favicon.refresh()
    sessionPollTick += 1
    if (sessionPollTick % 5 === 0) ctx.favicon.observeSession(ports.markState())
  })
  const onVisibility = (): void => {
    void ctx.sched?.tick()
    ports.tickExtra(ctx.favicon)
    // 切回这一页时立刻对一次状态，不等下一个 5s 拍。
    ctx.favicon.observeSession(ports.markState())
  }
  lc.listen(doc, 'visibilitychange', onVisibility)
}

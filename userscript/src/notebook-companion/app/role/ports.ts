/**
 * ports.ts — `RolePorts`：host / single 两个角色的**唯一差异截面**（plan §3.1）。
 *
 * 共享接线（console / schedule / session）只通过这个对象取差异；新增一个「两角色都有」的
 * 特性只改共享模块。差异必须做成端口字段（编译器强制两侧都实现），共享模块里禁止 `role ===`。
 */
import type { Runtime } from '../../../runtime'
import type { BncConfig } from '../../config'
import type { SiteId } from '../../sites/types'
import type { SessionState } from '../../ui/favicon'
import type { Panel } from '../../ui/panel'
import type { FaviconReporter } from '../../ui/favicon'
import type { HubSyncView } from '../hub-sync'
import type { SchedulerTask } from '../scheduler'

/** 定时徽标（下发到帧内 / 本页 DOM 的同一形状）。 */
export interface ScheduleMark {
  id?: string
  label?: string
  uuid?: string
  index?: number
  action?: string
}

/** 命令回执（桥的 result / 本地 runFrameCommand 的同形归一）。 */
export interface PortReply {
  ok: boolean
  value?: unknown
  reason?: string
  retry?: boolean
}

/** 停会话结果（host 外层 Stop / single stopSession 命令的同形归一）。 */
export interface StopResult {
  ok: boolean
  reason?: string
  detail?: string
  retry?: boolean
}

export interface RolePorts {
  readonly role: 'host' | 'single'
  readonly site: SiteId
  readonly doc: Document
  readonly win: Window
  readonly runtime: Runtime
  readonly config: BncConfig
  /** 本页页签标签（日志/任务表分桶键）。 */
  readonly page: string
  /** 写者身份（服务端租约 fencing token）。 */
  readonly writer: string
  /** 有 `[bnc]` 前缀的控制台日志。 */
  log(msg: string): void
  /** 日志键（含 `notebook:` 前缀；host: frameSession 覆盖，single: loop.session）。 */
  logKey(): string
  /** op 日志/下行轮询用的会话键（host: frameSession 未定前回退外层会话；single: loop.session）。 */
  opSession(): string
  /** 调度器/面板的归属口径（host 的 session 在 frame 握手前为空串，fail closed）。 */
  identity(): { notebookKey: string; session: string; page: string }
  /** 启动 op 的 detail 文案（两角色口径不同，各自给）。 */
  bootDetail(): string
  /** 打开 dashboard 日志页（含角色各自的 `log:open` op 证据）。 */
  openLog(): void
  /** 面板按钮 / 捕获目标命令（host: 桥；single: 本地 runFrameCommand）。 */
  sendCommand(name: string, args?: unknown): Promise<PortReply>
  /** 调度器到点执行非 stop-session 动作（host: 未连上时 retry；single: 本地命令）。 */
  runScheduled(task: SchedulerTask): Promise<StopResult>
  /** 停止会话（host: flush + 外层 Stop；single: stopSession 命令）。成功者自己 markStopped。 */
  stopSession(): Promise<StopResult>
  /** 定时徽标下发（host: ready 时经桥；single: 本页适配器）。 */
  setMarks(marks: ScheduleMark[]): void
  /** 会话告警读数（Kaggle 的 Starting 不当停止）。 */
  markState(): SessionState
  /** 离线训练页探测结果（idle-stop 的 autonomous）。 */
  offlineDetected(): boolean
  /** hub 同步结果上屏（host: op + 面板；single: op 文本用原始 detail/reason）。 */
  reportHubSync(view: HubSyncView, opDetail?: string): void
  /** 面板改自动保存后下发到执行侧（host: 先 setAutoSave 再桥命令；single: 本地命令）。 */
  applyAutoSave(enabled: boolean, intervalSec: number): Promise<PortReply>
  /** 自动保存下发失败时的面板文案（host 「当前帧未连上」/ single 「当前页未生效」）。 */
  autoSaveFailureMessage(reason?: string): string
  /** 面板挂载后的角色特有初始化（初始状态文案 / 魔搭提示 / stopPpo 可见性）。 */
  afterPanel(panel: Panel): void
  /** 每秒额外一拍（host 钉 notebook 名；single 读本页 cell 执行态）。 */
  tickExtra(favicon: FaviconReporter): void
}

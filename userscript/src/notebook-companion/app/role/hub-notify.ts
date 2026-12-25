/**
 * hub-notify.ts — hub_url 同步结果 → op + 面板（两角色同一份视图口径）。
 *
 * host 的结果来自 frame 的 `hub:sync` 桥 note；single 的结果来自本页 `startHubUrlSync` 回调。
 * 视图文案统一走 `describeHubSync`；op 文本保持各自历史口径（host 记视图全文，single 记原始
 * detail/reason）。文件名避开现有 `app/hub-sync.ts` 的 fetch 助手。
 */
import { describeHubSync, type HubSyncView } from '../hub-sync'
import type { BridgeMessage } from '../bridge'
import type { CmdResult } from '../../sites/types'
import type { RolePorts } from './ports'

export function hubViewFromNote(m: Pick<BridgeMessage, 'ok' | 'value' | 'reason'>): HubSyncView {
  return describeHubSync({
    ok: m.ok === true,
    ...(typeof m.value === 'string' ? { detail: m.value } : {}),
    ...(m.reason ? { reason: m.reason } : {}),
  })
}

export function reportHubNote(
  ports: Pick<RolePorts, 'reportHubSync'>,
  m: Pick<BridgeMessage, 'ok' | 'value' | 'reason'>,
): void {
  ports.reportHubSync(hubViewFromNote(m))
}

export function reportHubResult(ports: Pick<RolePorts, 'reportHubSync'>, r: CmdResult): void {
  ports.reportHubSync(describeHubSync(r), r.ok ? (r.detail ?? 'ok') : (r.reason ?? ''))
}

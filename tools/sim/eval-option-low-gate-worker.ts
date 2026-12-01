/**
 * eval-option-low-gate-worker.ts — G3 门的 worker 入口：
 * 两臂实现已抽到 `option-low-gate-arms.ts`（节点单行导出器共用）。
 */
import type { GateTask } from './option-low-gate-arms'
import { runGateRow } from './option-low-gate-arms'

export type { ArmReadout, GateRow, GateTask } from './option-low-gate-arms'

self.onmessage = (ev: MessageEvent<GateTask>): void => {
  try {
    self.postMessage(runGateRow(ev.data))
  } catch (e) {
    const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)
    self.postMessage({ id: ev.data.id, error: msg })
  }
}

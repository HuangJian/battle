/** last-shoot-cmp-worker.ts — 一局一条消息（`last-shoot-cmp.ts` 的 worker）。 */
import { runCmp, type CmpRow, type CmpTask } from './last-shoot-cmp-run'

self.onmessage = (event: MessageEvent<CmpTask>) => {
  const task = event.data
  let row: CmpRow | null = null
  try {
    row = runCmp(task)
  } catch (err) {
    console.error('last-shoot-cmp worker error', task.game, err)
    row = null
  }
  ;(self as unknown as Worker).postMessage({ id: task.id, row })
}

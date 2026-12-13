/** last100-cmp-worker.ts — 一局一条消息（`last100-cmp.ts` 的 worker）。 */
import { runLast100, type Last100Row, type Last100Task } from './last100-cmp-run'

self.onmessage = (event: MessageEvent<Last100Task>) => {
  const task = event.data
  let row: Last100Row | null = null
  try {
    row = runLast100(task)
  } catch (err) {
    console.error('last100-cmp worker error', task.game, err)
    row = null
  }
  ;(self as unknown as Worker).postMessage({ id: task.id, row })
}

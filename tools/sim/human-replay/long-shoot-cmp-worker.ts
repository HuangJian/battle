/** long-shoot-cmp-worker.ts —— 一个长 SHOOT 段一条消息。 */
import { runLongShoot, type LongShootRow, type LongShootTask } from './long-shoot-cmp-run'

self.onmessage = (event: MessageEvent<LongShootTask>) => {
  const task = event.data
  let row: LongShootRow | null = null
  try {
    row = runLongShoot(task)
  } catch (err) {
    console.error('long-shoot-cmp worker error', task.game, task.segIndex, err)
    row = null
  }
  ;(self as unknown as Worker).postMessage({ id: task.id, row })
}

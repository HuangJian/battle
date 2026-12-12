/**
 * human-goal-game-worker.ts — `human-goal-game.ts` 的常驻 worker（一局一条消息）。
 */
import { runHumanGoalTask, type HumanGoalRow, type HumanGoalTask } from './human-goal-game-run'

self.onmessage = (event: MessageEvent<HumanGoalTask>) => {
  const task = event.data
  try {
    const row: HumanGoalRow = runHumanGoalTask(task)
    ;(self as unknown as Worker).postMessage(row)
  } catch (e) {
    const row: HumanGoalRow = {
      id: task.id,
      game: task.game,
      stage: -1,
      win: false,
      baseDead: false,
      dead: false,
      endState: `error: ${e instanceof Error ? e.message : String(e)}`,
      ticks: 0,
      kills: 0,
      playerDeaths: 0,
      injects: 0,
      unmappable: 0,
      goalTypes: {},
      trace: [],
    }
    ;(self as unknown as Worker).postMessage(row)
  }
}

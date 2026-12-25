/**
 * auto-goal-game-worker.ts — `WorkerPool` 的单局 worker（常驻，避免逐局冷启动）。
 *
 * 每个消息 = 一局（录像整行 + 规则选项）；结果只回轻量读数（`GameRow`），
 * 跨线程不搬 World / 轨迹。纯函数 ⇒ 并行与串行同口径。
 */
import { runGameTask, type GameRow, type GameTask } from './auto-goal-game-run'

self.onmessage = (event: MessageEvent<GameTask>) => {
  const task = event.data
  try {
    const row: GameRow = runGameTask(task)
    ;(self as unknown as Worker).postMessage(row)
  } catch (e) {
    const row: GameRow = {
      id: task.id,
      game: task.game,
      stage: -1,
      win: false,
      baseDead: false,
      dead: false,
      endState: `error: ${e instanceof Error ? e.message : String(e)}`,
      playerDeaths: 0,
      humanDeaths: 0,
      shootTicks: 0,
      shootIdle: 0,
      ticks: 0,
      kills: 0,
      shots: 0,
      carves: 0,
      firstKill: -1,
      injects: 0,
      defInj: 0,
      openGoal: '-',
      baseHp: 0,
      humanWin: false,
      humanBaseDead: false,
      humanTicks: 0,
      firstBaseHit: -1,
      lossTick: -1,
      lossPlayerD: -1,
      lossNear: -1,
      lossDefAge: -1,
      trace: [],
    }
    ;(self as unknown as Worker).postMessage(row)
  }
}

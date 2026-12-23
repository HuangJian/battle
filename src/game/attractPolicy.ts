import type { GameState } from '../types'

// ================================================================
// 后台演示（attract mode）—— 纯策略
//
// 「初始菜单停留 20s 无操作 → 后台按当前设置跑 督战×2 演示；有操作即暂停；
//  再停 20s 继续；通关推进下一关、失败重打本关；页面离开（切 tab / 切应用）
//  暂停，回来继续」这条产品规则的决策点：
//
//   ① attractIdleAction —— 空闲计时器到点时该做什么（启动 / 恢复 / 不动）；
//   ② attractTerminalAction —— 终局边沿做什么（通关 advance / 失败 retry）；
//   ③ nextAttractStage —— 演示关卡游标如何前进（末关绕回菜单选关）。
//
// 与 probe/lifecycle.ts 同构：决策是纯函数，钉在单测里；计时器、事件监听、
// World/Simulation 生命周期都在 AttractController（DOM 绑定，无法无头实例化）。
// 这样「不进 recovery」「不碰菜单选关」「不被 Modal 抢前台」都是断言而不是口头的。
// ================================================================

/** 无操作多少毫秒后启动 / 恢复后台演示。 */
export const ATTRACT_IDLE_MS = 20_000

/** 后台演示的生命周期（AttractController 持有；不是 World 状态）。 */
export type AttractMode =
  /** 未启用（真实游戏 / 结算 / 回放 / 探针等前台流程）。 */
  | 'off'
  /** 演示正在跑（world.state='playing'，前排菜单覆盖）。 */
  | 'running'
  /** 演示被用户操作暂停（world.state='menu'，实体保留）。 */
  | 'paused'

/** attractIdleAction 的输入快照：全部来自 Game 的公开字段，无 I/O。 */
export interface AttractEnv {
  mode: AttractMode
  state: GameState
  /** 页面已离开（切 tab / 切应用 / 窗口失焦）。离开期间不做任何自动动作。 */
  hidden: boolean
  snapshotBrowserOpen: boolean
  replayBrowserOpen: boolean
  controlsOpen: boolean
  playbackActive: boolean
  probeActive: boolean
}

/**
 * 空闲计时器到点时的动作。
 *
 *  - 'start'  —— 仅在初始菜单（state==='menu'）且没有任何前台 Modal / 回放 /
 *    探针时启动演示。真实游戏与结算态一律不动。
 *  - 'resume' —— 演示曾被用户操作暂停（mode==='paused'）⇒ 继续原局（不重开）。
 *  - 'none'   —— 其余一律不动；页面离开或前台被占用时也不启动 / 不恢复，
 *    避免在用户看不到的后台偷偷跑。
 */
export function attractIdleAction(env: AttractEnv): 'start' | 'resume' | 'none' {
  if (env.hidden) return 'none'
  if (
    env.snapshotBrowserOpen ||
    env.replayBrowserOpen ||
    env.controlsOpen ||
    env.playbackActive ||
    env.probeActive
  ) {
    return 'none'
  }
  if (env.mode === 'paused') return 'resume'
  if (env.mode !== 'off') return 'none'
  if (env.state !== 'menu') return 'none'
  return 'start'
}

/**
 * 后台演示的终局动作（只在状态边沿触发一次；持续停在终局态返回 null，与
 * probeTerminalAction 的 enteredGameOver 口径一致）。
 *
 *  - 'advance' —— 通关（进入 'stageclear'）：进入下一关，演示继续向前推进；
 *  - 'retry'   —— 失败（进入 'gameover'）：重打当前演示关（演示关卡游标不动）。
 *
 * 都由调用方立刻开新的一局，不进 MISSION FAILED 恢复流、不落回放。
 */
export function attractTerminalAction(
  state: GameState,
  prevState: GameState,
): 'advance' | 'retry' | null {
  if (state === 'stageclear' && prevState !== 'stageclear') return 'advance'
  if (state === 'gameover' && prevState !== 'gameover') return 'retry'
  return null
}

/**
 * 演示关卡游标的下一步。
 *
 * 过关推进到 `current + 1`；打通最后一关（next 越界）则绕回「菜单选关」
 * `home` —— 菜单选择本身永不被演示改写，它只是新一轮演示的起点。
 */
export function nextAttractStage(current: number, totalStages: number, home: number): number {
  const next = current + 1
  return next < totalStages ? next : home
}

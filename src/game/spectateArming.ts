import { RuleAIInput } from '../ai/RuleAIInput'
import type { World } from './World'
import type { Simulation } from './Simulation'
import type { AutoFireInput } from './AutoFireInput'

// ================================================================
// ensureDualSpectate —— 督战双玩家装配（纯决策）
//
// 从 Game.ensureDualSpectate 抽出：它决定「什么时候创建哪个 Rule AI、什么时候
// 补 P2、pending 开关怎么放」，是后台演示（attract）第一拍是否真的由 AI 开车
// 的关键接线。Game 只是它的一个调用方（另见 Control Center 的 enableSpectate，
// 那条路径带 toast，不在本函数职责内）。
//
// 抽出来的理由与 probe/lifecycle.ts 相同：调用点（Game/AttractController）是
// DOM 绑定的，无法无头实例化；把决策放进纯函数才能用真实 World + Simulation
// 钉住「startGame 清标志后必须重新立起」这类时序坑。
// ================================================================

/** Game 侧可变的输入接线面（Game 的 ruleInput / ruleInput2 / autoFireInput 字段）。 */
export interface SpectateInputs {
  ruleInput: RuleAIInput | null
  ruleInput2: RuleAIInput | null
  autoFireInput: AutoFireInput | null
}

export interface EnsureDualSpectateContext {
  world: World
  simulation: Simulation
  inputs: SpectateInputs
  /** 音频层的 P2 归属标记（只写 player2Id 这一个字段）。 */
  audio: { player2Id: number | null }
  /** 宿主回调：需要时把 P2 生成出来（Game 用 World.enablePlayer2）。 */
  enablePlayer2(): void
  /** 宿主回调：把 liveInput / liveInput2 指回 simulation。 */
  wire(): void
}

/**
 * 幂等地确保 督战双玩家 已就位（不弹 toast）。可在 `startGame` 前后各调一次：
 * World.startGame 会把即时 spectate 标志清回 false，之后再调一次即可恢复；
 * pending 开关仍由 Simulation 在第一拍重放，双保险。
 */
export function ensureDualSpectate(ctx: EnsureDualSpectateContext): void {
  const w = ctx.world
  ctx.simulation.requestSpectateToggle(true)
  ctx.simulation.requestSpectateDualToggle(true)

  if (!w.spectate) {
    w.spectate = true
    // Rule AI drives player1（缺省解析器 `w.player`）。
    ctx.inputs.ruleInput = new RuleAIInput(w)
    ctx.inputs.ruleInput.reset()
    ctx.inputs.autoFireInput = null
  }

  if (!w.spectateDual) {
    w.spectateDual = true
    if (!w.player2) ctx.enablePlayer2()
    if (!ctx.inputs.ruleInput2) {
      ctx.inputs.ruleInput2 = new RuleAIInput(w, undefined, (world) => world.player2)
      ctx.inputs.ruleInput2.reset()
    }
    ctx.audio.player2Id = w.player2?.id ?? null
  } else if (!ctx.inputs.ruleInput2 && w.player2) {
    ctx.inputs.ruleInput2 = new RuleAIInput(w, undefined, (world) => world.player2)
    ctx.inputs.ruleInput2.reset()
    ctx.audio.player2Id = w.player2.id
  }

  ctx.wire()
}

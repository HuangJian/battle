/**
 * policy-v6-input.ts — 把 v6 动作（hold 2 / move4 4 / fire3 3）适配成引擎 `InputLike`。
 *
 * 用途：P2 的 **C9 BC-only 扁手臂**（`tools/sim/goal-floor.ts --policy-flat`）——模型直接吐动作，
 * 不经过 goal 层；也便于在单测里直接验证动作语义。
 *
 * 语义（与 `action-space-v6.ts` / `policy-input.ts` 同源）：
 *   · `hold=0` 前进、`hold=1` 只转向不前进（`isHolding()`）；
 *   · `fire=0` 不开火、`fire=1` 转向**前**开火、`fire=2` 转向**后**开火。
 */
import type { InputLike } from '../game/Input'
import type { Direction } from '../constants'
import { MOVE4_DECODE } from './action-space-v6'

export interface V6Action {
  move: number // 0..3 = up/down/left/right
  fire: number // 0 = 不开火，1 = 转向前，2 = 转向后
  hold: number // 0 = 前进，1 = 只转向
}

export class PolicyV6Input implements InputLike {
  private dir: Direction | null = null
  private fire = false
  private holding = false
  private fireBefore = false

  apply(a: V6Action): void {
    this.dir = MOVE4_DECODE[a.move] ?? null
    this.holding = a.hold === 1
    this.fireBefore = a.fire === 1
    this.fire = a.fire !== 0
  }

  getMoveDirection(): Direction | null {
    return this.dir
  }
  isFiring(): boolean {
    return this.fire
  }
  isHolding(): boolean {
    return this.holding
  }
  isFireBeforeTurn(): boolean {
    return this.fireBefore
  }
  usesHoldFire3(): boolean {
    return true
  }
  wasItemPressed(): boolean {
    return false
  }
  endFrame(): void {}
  reset(): void {
    this.dir = null
    this.fire = false
    this.holding = false
    this.fireBefore = false
  }
}

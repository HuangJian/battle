/**
 * hit-meter.ts — G4 受击计量（plan/executor-first-curriculum §2-G4）。
 *
 * `Tank.hitCount` 是渲染装饰（`SimulationCombat.ts` 里 `Math.min(..., 4)`），真实伤害走
 * 事件 `player_hit`（死亡 + 星盾消耗）/ `player_damage{damage}`（非致命扣血）。面板侧订阅
 * 这两个事件、跨复活累计，并同时累计「存活拍」，主判用
 * **`hitsPer1kAliveTicks`**（每千存活拍受击率）——避免「死得早 ⇒ 受击少」的倒挂。
 *
 * 调用顺序固定：`meterAliveTick(world, m)`（tick 前，用当前存活状态）→ `sim.tick()` →
 * `consumeHitEvents(world, m)`（消费本 tick 事件）。`world.consumeEvents()` 是一次性队列，
 * 面板里谁先消费谁拿到事件；不要在两处重复消费。
 */
import type { World } from '../../src/game/World'

export interface HitMeter {
  /** `player_hit` 事件数（死亡 + 星盾消耗）。 */
  hitsTaken: number
  /** `player_damage` 的 damage 累计（非致命扣血）。 */
  damageTaken: number
  /** 玩家存活且有实体的拍数（重生动画期不计）。 */
  aliveTicks: number
}

export function createHitMeter(): HitMeter {
  return { hitsTaken: 0, damageTaken: 0, aliveTicks: 0 }
}

/** 每 tick **在 sim.tick() 之前**调：用当前世界状态判这一拍算不算存活拍。 */
export function meterAliveTick(world: World, m: HitMeter): void {
  const p = world.player
  if (p && p.alive && (p.spawnTimer ?? 0) <= 0) m.aliveTicks += 1
}

/** 每 tick **在 sim.tick() 之后**调：消费并累计本拍受击事件。 */
export function consumeHitEvents(world: World, m: HitMeter): void {
  const events = world.consumeEvents()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.type === 'player_hit') m.hitsTaken += 1
    else if (e.type === 'player_damage') m.damageTaken += e.damage
  }
}

/** 每千存活拍受击率（主判口径）；没有存活拍 ⇒ 0。 */
export function hitsPer1kAliveTicks(m: HitMeter): number {
  return m.aliveTicks > 0 ? (m.hitsTaken * 1000) / m.aliveTicks : 0
}

/** 合并多个分片/局的计数（池化口径，不是比值的均值）。 */
export function mergeHitMeters(meters: readonly HitMeter[]): HitMeter {
  const out = createHitMeter()
  for (const m of meters) {
    out.hitsTaken += m.hitsTaken
    out.damageTaken += m.damageTaken
    out.aliveTicks += m.aliveTicks
  }
  return out
}

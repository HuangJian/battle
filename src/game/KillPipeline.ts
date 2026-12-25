import { CELL, GRID, POPUP_DURATION_MS } from '../constants'
import { killScore } from '../config/score'
import { genId } from './ids'
import type { World } from './World'
import type { Tank } from '../types'

// ================================================================
// KillPipeline — account one enemy death
// ================================================================

/** How a kill should be credited. All fields optional; defaults inlined. */
export interface KillCreditOptions {
  /**
   * Credit score2 (the co-op God ally's pool) instead of score. Used for
   * God-AI-driven P2 kills. Default false.
   */
  toScore2?: boolean
  /**
   * Decrement `enemiesRemaining`. Extra (balance-spawn) tanks sit outside the
   * per-stage count and pass false. Default true.
   */
  countsTowardStage?: boolean
  /**
   * Count as a player kill for the stage duel tally + HUD icon strip.
   * Bomb / mine item kills pass false — they are area effects, not shot
   * kills. Default true.
   */
  countsForDuel?: boolean
  /**
   * Award score for this kill at all. Bomb / mine area-effect kills pass
   * false (they neither show score nor feed the per-player tally). Stage
   * accounting (killCount / enemiesRemaining) still happens. Default true.
   */
  awardScore?: boolean
}

/**
 * Account one enemy death: roll its score, credit the killer's pool, bump
 * counters, and float the score popup.
 *
 * Does NOT flip `alive`, spawn explosions, push events, or roll item drops —
 * those stay at the call sites, which own their differing semantics.
 *
 * @returns the scored points (`gained`), for callers that need them.
 */
export function recordEnemyKill(w: World, victim: Tank, opts: KillCreditOptions = {}): number {
  const awardScore = opts.awardScore !== false
  // Always compute the point value: the drop-milestone mirror below must see
  // every point the pre-rule economy counted, even when hidden from the pool.
  const gained = killScore(
    w.difficultyKey,
    victim.aiState?.level,
    w.stageIndex,
    w.rules,
    victim.kind,
  )

  if (awardScore) {
    if (opts.toScore2) w.score2 += gained
    else w.addPlayerScore(gained)
  } else if (!opts.toScore2) {
    // Hidden from the visible pool, but still part of the historical drop
    // economy that `dropOnScoreMilestone` reads.
    w.addMilestoneScore(gained)
  }

  if (opts.countsForDuel !== false) {
    if (opts.toScore2) {
      w.killCountP2++
      w.stageKillsP2.push(victim.kind)
    } else {
      w.killCountP1++
      w.stageKillsP1.push(victim.kind)
    }
  }

  w.killCount++
  if (opts.countsTowardStage !== false) w.enemiesRemaining--

  if (awardScore) {
    w.addPopup({
      id: genId(),
      x: victim.x,
      y: victim.y,
      text: String(gained),
      timer: POPUP_DURATION_MS,
    })
  } else {
    // Determinism parity (freeze §272): scoreless kills used to raise a "+N"
    // popup, consuming one entity id. Popups are presentation-only, but the
    // AI tie-breaks on entity ids — keep the allocator sequence identical.
    genId()
  }
  return gained
}

/**
 * Destroy every brick wall inside the square window of cells touched by a
 * circle at pixel center (cx,cy) with pixel radius radiusPx. Shared verbatim
 * by mine detonation and sacrifice AoE (plan §2.1 — byte-identical loops).
 */
export function destroyBrickAoE(w: World, cx: number, cy: number, radiusPx: number): void {
  const c0 = Math.max(0, Math.floor((cx - radiusPx) / CELL))
  const c1 = Math.min(GRID - 1, Math.floor((cx + radiusPx) / CELL))
  const r0 = Math.max(0, Math.floor((cy - radiusPx) / CELL))
  const r1 = Math.min(GRID - 1, Math.floor((cy + radiusPx) / CELL))
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (w.tileMap.get(c, r) === 'brick') {
        w.tileMap.destroy(c, r)
      }
    }
  }
}

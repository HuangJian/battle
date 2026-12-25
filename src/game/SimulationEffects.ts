// ================================================================
// EffectsSystem — extracted from the former SimulationEffects.ts mixin
// (plan/refactor.agy.md §1.1 mixin→composition). Behavior is byte-
// identical: bodies moved verbatim; `this.world` became `this.d.world`
// and cross-system calls go through the shared SimulationSystems
// registry wired once in Simulation's constructor.
// ================================================================
import {
  CELL,
  TANK,
  BULLET,
  FIELD,
  TICK_MS,
  RESPAWN_SHIELD_MS,
  POWERUP_PICKUP_WINDOW_MS,
  POWERUP_PICKUP_END_DELAY_MS,
  STAGE_CLEAR_DELAY_MS,
  GAME_OVER_TIMER_MS,
  SMALL_EXPLOSION_MS,
  BIG_EXPLOSION_MS,
} from '../constants'
import { stageClearScore, STAGE_KILL_DUEL_BONUS } from '../config/score'
import { genId } from './World'
import type { Tank } from '../types'
import type { World } from './World'
import type { SimulationSystems } from './systems'

/**
 * True when every enemy in the list is either an "extra" (balance spawn,
 * §31 Phase 2 — outside the per-stage count) or already dead. Used by
 * `checkConditions` to decide stage clear. Indexed loop avoids allocating a
 * `.every()` closure every tick the stage-clear gate is evaluated (AGENTS §14.1).
 */
export function allNonExtraEnemiesDead(tanks: Tank[]): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]
    if (!t.isExtra && t.alive) return false
  }
  return true
}

/**
 * 全灭（歼灭率口径，§295 方案 §2.1「全歼率」的判定）：敌人队列已空 **且** 场上无存活的
 * 非 extra 敌人。与「是否 stage_clear」**不是一回事**：
 * `checkStageClear` 还要求**地上没有存活道具**，否则进入 BONUS TIME 窗口
 * （`POWERUP_PICKUP_WINDOW_MS ≈ 600 tick`）才判通关；若 max-ticks 在窗口结束前截断，
 * outcome 会记为 `max_ticks` 而实际敌人已全灭 —— 那类局应算歼灭成功。
 */
export function allEnemiesCleared(w: World): boolean {
  return w.enemiesRemaining <= 0 && allNonExtraEnemiesDead(w.tanks)
}

/**
 * the Explosion System, the popups ticker, and the
 * Win/Lose Conditions (base destroyed, per-player death, life sharing, stage
 * clear with the bonus-collection window) plus the stage transitions.
 */

export class EffectsSystem {
  constructor(private d: SimulationSystems) {}
  // ================================================================
  // Explosion System
  // ================================================================

  createExplosion(x: number, y: number, kind: 'small' | 'big'): void {
    const w = this.d.world
    const size = kind === 'big' ? TANK : BULLET * 2
    const maxTimer = kind === 'big' ? BIG_EXPLOSION_MS : SMALL_EXPLOSION_MS
    w.addExplosion({
      id: genId(),
      x,
      y,
      size,
      timer: maxTimer,
      maxTimer,
      kind,
    })
    w.pushEvent({ type: 'explosion', x, y, kind })
  }

  updateExplosions(): void {
    const w = this.d.world
    // Indexed loop — `for...of` allocates an iterator every tick even when
    // explosions is empty (AGENTS §14.1). Mark _needsCleanup when any timer
    // reaches 0 so removeDeadEntities reclaims the slot (perf §67 — most ticks
    // have no explosions expiring, so this is a precise signal rather than
    // always-on).
    const exps = w.explosions
    const step = TICK_MS
    for (let i = 0; i < exps.length; i++) {
      const t = exps[i].timer - step
      exps[i].timer = t
      if (t <= 0) w._needsCleanup = true
    }
  }

  updatePopups(): void {
    const w = this.d.world
    const popups = w.popups
    const step = TICK_MS
    for (let i = 0; i < popups.length; i++) {
      const t = popups[i].timer - step
      popups[i].timer = t
      if (t <= 0) w._needsCleanup = true
    }
  }

  // ================================================================
  // Win/Lose Conditions
  // ================================================================

  checkConditions(): void {
    const w = this.d.world

    // Base destroyed = game over
    if (w.tileMap.isBaseDestroyed()) {
      w.state = 'gameover'
      w.gameOverTimer = GAME_OVER_TIMER_MS
      // Lie-Back-Win Q4 + 督战: coop/spectate runs never save high scores.
      // 后台演示（attract）也不保存：它不再是靠 w.spectate 隐形，而是走输入覆盖。
      if (!w.coop && !w.spectate && !w.ui.attract) w.saveHighScore()
      this.createExplosion(FIELD / 2, FIELD - CELL * 2, 'big')
      return
    }

    this.handlePlayerDeaths(w)
    if (this.resolveDefeat(w)) return
    this.checkStageClear(w)
  }

  /**
   * --- Per-player death handling (Lie-Back-Win-Mode §3.2) ---
   * Process each player independently (sacrifice AoE, frenzy cancel, life
   * decrement, respawn), then let {@link resolveDefeat} decide life-sharing
   * and game over.
   */
  private handlePlayerDeaths(w: World): void {
    // 督战双玩家 (spectateDual) is a second, machine-controlled player with
    // its own lives — exactly like Lie-Back-Win coop. Gate P2 death handling
    // on EITHER flag, not just `coop`, or dual mode silently drops P2's lives
    // (dies once, never respawns, never counts toward game over).
    const p1Dead = w.player && !w.player.alive
    const p2Dead = (w.coop || w.spectateDual) && w.player2 && !w.player2.alive

    if (p1Dead) {
      this.d.enemies.triggerSacrificeAoE(w.player!)
      // Cancel frenzy for this player (per-tank frenzy, §7.1 Q9)
      w.player!.frenzyTimer = 0
      w.player!.frenzyShotsLeft = 0
      w.lives--
      if (w.lives > 0) {
        w.playerLevel = w.difficulty.playerStartLevel
        w.spawnPlayer()
        w.player!.shieldTimer = RESPAWN_SHIELD_MS
      }
    }

    if (p2Dead) {
      this.d.enemies.triggerSacrificeAoE(w.player2!)
      w.player2!.frenzyTimer = 0
      w.player2!.frenzyShotsLeft = 0
      w.lives2--
      if (w.lives2 > 0) {
        w.playerLevel2 = w.difficulty.playerStartLevel
        w.spawnPlayer2()
        w.player2!.shieldTimer = RESPAWN_SHIELD_MS
      }
    }
  }

  /**
   * --- Life sharing (§3.2) + game-over resolution ---
   * If one player is out and the other has > 2 lives, a life is shared.
   * Applies to BOTH coop and 督战双玩家 (spectateDual): in either, a second
   * player with its own lives exists, and game over requires both to be out.
   * Returns true when the world entered 'gameover' this tick.
   */
  private resolveDefeat(w: World): boolean {
    if (w.coop || w.spectateDual) {
      // Player out, God has lives to share
      if (w.lives <= 0 && !w.player?.alive && w.lives2 > 2) {
        w.lives2--
        w.lives = 1
        w.playerLevel = w.difficulty.playerStartLevel
        w.spawnPlayer()
        w.player!.shieldTimer = RESPAWN_SHIELD_MS
      }
      // God out, player has lives to share
      if (w.lives2 <= 0 && !w.player2?.alive && w.lives > 2) {
        w.lives--
        w.lives2 = 1
        w.playerLevel2 = w.difficulty.playerStartLevel
        w.spawnPlayer2()
        w.player2!.shieldTimer = RESPAWN_SHIELD_MS
      }
      // Game over: both players dead and cannot share
      // Lie-Back-Win-Mode Q4: coop games never save high scores.
      const bothDead = w.lives <= 0 && !w.player?.alive && w.lives2 <= 0 && !w.player2?.alive
      if (bothDead) {
        w.state = 'gameover'
        w.gameOverTimer = GAME_OVER_TIMER_MS
        return true
      }
    } else {
      // Single-player game over (original logic)
      if (w.lives <= 0) {
        w.state = 'gameover'
        w.gameOverTimer = GAME_OVER_TIMER_MS
        // Lie-Back-Win Q4 + 督战: coop/spectate runs never save high scores.
        // 后台演示（attract）也不保存：它不再是靠 w.spectate 隐形，而是走输入覆盖。
        if (!w.coop && !w.spectate && !w.ui.attract) w.saveHighScore()
        return true
      }
    }
    return false
  }

  /**
   * Stage-clear duel bonus: with a second player in the fight, the higher
   * per-stage kill count earns STAGE_KILL_DUEL_BONUS in its OWN pool.
   * Ties earn nothing; solo play has no duel and no bonus.
   */
  private awardKillDuelBonus(w: World): void {
    if (!w.coop && !w.spectateDual) return
    if (w.killCountP1 === w.killCountP2) return
    const winner: 1 | 2 = w.killCountP1 > w.killCountP2 ? 1 : 2
    // Do NOT credit the pool yet: the medal animation runs for 5s and the
    // host settles the bonus via `world.settleDuelBonus()` when it finishes,
    // so the score visibly counts up at that moment.
    w.pendingDuelBonus = { winner, amount: STAGE_KILL_DUEL_BONUS }
    w.pushEvent({ type: 'duel_bonus', winner, amount: STAGE_KILL_DUEL_BONUS })
  }

  /**
   * Stage clear — all (non-extra) enemies defeated. Accompanying "balance"
   * enemies (isExtra) are outside the per-stage count and must NOT block
   * stage clear (§31 Phase 2). Opens the bonus-collection window when
   * power-ups remain on the field.
   */
  private checkStageClear(w: World): void {
    if (w.enemiesRemaining <= 0 && allNonExtraEnemiesDead(w.tanks)) {
      const hasAlivePowerUp = w.powerUps.some((p) => p.alive)

      if (!hasAlivePowerUp) {
        // Nothing left to collect → end the stage.
        // If we were collecting bonuses, the "1s after pickup" rule applies;
        // otherwise this is the normal immediate clear.
        w.state = 'stageclear'
        w.stageClearTimer = w.pickupWindowEntered
          ? POWERUP_PICKUP_END_DELAY_MS
          : STAGE_CLEAR_DELAY_MS
        w.pickupWindowTimer = 0
        w.pickupWindowEntered = false
        w.addPlayerScore(stageClearScore(w.stageIndex, w.rules))
        this.awardKillDuelBonus(w)
        w.pushEvent({ type: 'stage_clear', stage: w.stageIndex })
        return
      }

      // Power-ups remain on the field.
      if (!w.pickupWindowEntered) {
        // Begin the bonus-collection window (once). Stay in 'playing' so the
        // player can still move and pick items up.
        w.pickupWindowEntered = true
        w.pickupWindowTimer = POWERUP_PICKUP_WINDOW_MS
        w.addPopup({
          id: genId(),
          x: FIELD / 2 - TANK / 2,
          y: FIELD / 2 - TANK,
          text: 'BONUS TIME!',
          timer: 1800, // bonus-window banner outlives kill popups on purpose
        })
        return
      }

      // Window already running: if it has elapsed, end the stage (timeout).
      if (w.pickupWindowTimer <= 0) {
        w.state = 'stageclear'
        w.stageClearTimer = POWERUP_PICKUP_END_DELAY_MS
        w.pickupWindowEntered = false
        w.addPlayerScore(stageClearScore(w.stageIndex, w.rules))
        this.awardKillDuelBonus(w)
        w.pushEvent({ type: 'stage_clear', stage: w.stageIndex })
        return
      }
      // Window active with items still unclaimed → keep playing.
    }
  }

  // ================================================================
  // Stage Transition
  // ================================================================

  updateStageClear(): void {
    const w = this.d.world
    w.stageClearTimer -= TICK_MS
    if (w.stageClearTimer <= 0) {
      w.loadStage(w.stageIndex + 1)
    }
    this.updateExplosions()
    this.updatePopups()
  }

  updateGameOver(): void {
    const w = this.d.world
    w.gameOverTimer -= TICK_MS
  }
}

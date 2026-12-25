import { describe, it, expect } from 'bun:test'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { recordEnemyKill } from '../src/game/KillPipeline'
import { killerIsP2 } from '../src/game/killCredit'
import { STAGE_KILL_DUEL_BONUS, stageClearScore } from '../src/config/score'
import { seedWorld, clearArena, placeEnemy } from './helpers'
import type { InputLike } from '../src/game/Input'

/**
 * Per-player scoring (user spec): P1 / P2 battle scores are independent,
 * per-stage kill counts feed a clear-time duel bonus (+1000 to the higher
 * count's own pool), and the bonus is snapshotted so rewind/replay stay
 * deterministic.
 */

class IdleInput implements InputLike {
  getMoveDirection(): null {
    return null
  }
  isFiring(): boolean {
    return false
  }
  wasItemPressed(): boolean {
    return false
  }
  endFrame(): void {}
  reset(): void {}
}

/** Force the stage-clear condition without playing through 20 spawns. */
function forceStageClear(w: World): void {
  w.enemiesRemaining = 0
  w.tanks.length = 0
  w.powerUps.length = 0
  w.spawnQueue.length = 0
  w.pendingDrops.length = 0
  w.enemiesSpawned = w.enemiesTotal
}

describe('per-player kill accounting', () => {
  it('credits score and per-stage kills to the owning player', () => {
    const w = seedWorld()
    w.startGame('classic', 'modern', 0)
    clearArena(w)
    const e1 = placeEnemy(w, 5, 5)
    const e2 = placeEnemy(w, 6, 6)

    const s1 = w.score
    const s2 = w.score2
    recordEnemyKill(w, e1)
    recordEnemyKill(w, e2, { toScore2: true })

    expect(w.score).toBeGreaterThan(s1)
    expect(w.score2).toBeGreaterThan(s2)
    expect(w.killCountP1).toBe(1)
    expect(w.killCountP2).toBe(1)
    expect(w.killCount).toBe(2)
    expect(w.stageKillsP1).toEqual(['basic'])
    expect(w.stageKillsP2).toEqual(['basic'])
  })

  it('bomb / mine area-effect kills: no score, no player credit', () => {
    const w = seedWorld()
    w.startGame('classic', 'modern', 0)
    clearArena(w)
    const victim = placeEnemy(w, 7, 7)
    const scoreBefore = w.score

    recordEnemyKill(w, victim, { countsForDuel: false, awardScore: false })

    // Stage accounting still happens...
    expect(w.killCount).toBe(1)
    expect(w.enemiesRemaining).toBeLessThan(w.enemiesTotal)
    // ...but the kill scores nothing and is nobody's duel credit / icon entry.
    expect(w.score).toBe(scoreBefore)
    expect(w.score2).toBe(0)
    expect(w.killCountP1).toBe(0)
    expect(w.stageKillsP1).toEqual([])
  })
})

describe('kill credit routing (P1 vs P2)', () => {
  function worldWithP2(coop: boolean, dual: boolean): World {
    const w = seedWorld()
    w.startGame('classic', 'modern', 0)
    clearArena(w)
    w.coop = coop
    w.spectateDual = dual
    w.spawnPlayer2()
    return w
  }

  it('co-op: a P2-owned kill routes to score2', () => {
    const w = worldWithP2(true, false)
    expect(killerIsP2(w, w.player2!.id)).toBe(true)
  })

  it('dual supervise: a P2-owned kill still routes to score2 (regression)', () => {
    // The old check gated on `coop` only, so in 督战双人 every God-driven P2
    // kill was silently credited to P1's pool.
    const w = worldWithP2(false, true)
    expect(killerIsP2(w, w.player2!.id)).toBe(true)
  })

  it('no P2 / a P1-owned kill stays on P1', () => {
    const w = seedWorld()
    w.startGame('classic', 'modern', 0)
    expect(killerIsP2(w, w.player!.id)).toBe(false)
    const withP2 = worldWithP2(true, false)
    expect(killerIsP2(withP2, withP2.player!.id)).toBe(false)
  })
})

describe('stage-clear duel bonus', () => {
  function runStage(kills1: number, kills2: number, coop: boolean) {
    const w = seedWorld()
    w.startGame('classic', 'modern', 0)
    if (coop) {
      w.coop = true
      w.lives2 = 3
    }
    w.killCountP1 = kills1
    w.killCountP2 = kills2
    clearArena(w)
    forceStageClear(w)
    const base1 = w.score
    const base2 = w.score2
    const sim = new Simulation(w, new IdleInput())
    sim.tick()
    const events = w.consumeEvents()
    const pending = w.pendingDuelBonus ? { ...w.pendingDuelBonus } : null
    // Bonus is NOT credited yet — it waits for the medal animation.
    const before = { g1: w.score - base1, g2: w.score2 - base2 }
    w.settleDuelBonus()
    const after = { g1: w.score - base1, g2: w.score2 - base2 }
    return {
      state: w.state,
      pending,
      before,
      after,
      expectedClear: stageClearScore(w.stageIndex, w.rules),
      duelBonuses: events.filter((e) => e.type === 'duel_bonus'),
    }
  }

  it('higher P1 kill count: bonus lands in score (P1 pool)', () => {
    const r = runStage(4, 1, true)
    expect(r.state).toBe('stageclear')
    expect(r.pending).toEqual({ winner: 1, amount: STAGE_KILL_DUEL_BONUS })
    // Not credited before the medal finishes...
    expect(r.before.g1).toBe(r.expectedClear)
    expect(r.after.g1).toBe(r.expectedClear + STAGE_KILL_DUEL_BONUS)
    expect(r.after.g2).toBe(0)
    expect(r.duelBonuses).toEqual([
      { type: 'duel_bonus', winner: 1, amount: STAGE_KILL_DUEL_BONUS },
    ])
  })

  it('higher P2 kill count: bonus lands in score2 (P2 pool)', () => {
    const r = runStage(1, 4, true)
    expect(r.state).toBe('stageclear')
    expect(r.pending).toEqual({ winner: 2, amount: STAGE_KILL_DUEL_BONUS })
    expect(r.before.g2).toBe(0)
    expect(r.before.g1).toBe(r.expectedClear)
    expect(r.after.g2).toBe(STAGE_KILL_DUEL_BONUS)
    expect(r.duelBonuses).toEqual([
      { type: 'duel_bonus', winner: 2, amount: STAGE_KILL_DUEL_BONUS },
    ])
  })

  it('tie: nobody receives the bonus', () => {
    const r = runStage(2, 2, true)
    expect(r.pending).toBeNull()
    expect(r.after.g1).toBe(r.expectedClear)
    expect(r.after.g2).toBe(0)
    expect(r.duelBonuses).toEqual([])
  })

  it('solo play has no duel, so no bonus', () => {
    const r = runStage(5, 0, false)
    expect(r.pending).toBeNull()
    expect(r.after.g1).toBe(r.expectedClear)
    expect(r.after.g2).toBe(0)
    expect(r.duelBonuses).toEqual([])
  })
})

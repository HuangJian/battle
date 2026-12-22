// ================================================================
// EnemiesSystem — extracted from the former SimulationEnemies.ts mixin
// (plan/refactor.agy.md §1.1 mixin→composition). Behavior is byte-
// identical: bodies moved verbatim; `this.world` became `this.d.world`
// and cross-system calls go through the shared SimulationSystems
// registry wired once in Simulation's constructor.
// ================================================================
import { CELL, TANK, GRID, Direction } from '../constants'
import { SACRIFICE_BASE_RADIUS_CELLS } from '../config/powerups'
import { recordEnemyKill, destroyBrickAoE } from './KillPipeline'
import { aabb } from '../utils/helpers'
import { RuleAIInput } from '../ai/RuleAIInput'
import { scanAhead } from '../ai/perception'
import type { Tank, TankKind } from '../types'
import type { SimulationSystems } from './systems'

/** 天降神兵 guard lifespan: 2 minutes at 60 ticks/s (§31 Phase 2). */
const GUARD_LIFESPAN_FRAMES = 120 * 60
/** Guard kinds are randomly chosen; all use normal enemy combat stats. */
const GUARD_KINDS: TankKind[] = ['basic', 'fast', 'power', 'armor']
/** Accompanying "balance" enemies use a lighter pool. */
const EXTRA_ENEMY_KINDS: TankKind[] = ['basic', 'fast', 'power']
/**
 * Decoy engagement range (new-powerups-plan §4.4, user req): an enemy within
 * this many cells of a live decoy turns to face it and fires whenever the shot
 * is clear. The decoy is a stationary lure, so this is the whole point — pull
 * enemy fire off the real players.
 */
const DECOY_ENGAGE_CELLS = 4

/**
 * the allied guard system (天降神兵, §31 Phase 2),
 * the 同归于尽 sacrifice AoE, and the enemy AI layer (Tactical Intelligence
 * Framework + command-authority recompute).
 *
 */

export class EnemiesSystem {
  constructor(private d: SimulationSystems) {}
  // ================================================================
  // Guard System (天降神兵, §31 Phase 2)
  // ================================================================

  /**
   * Activate 天降神兵 (DECISIONS.md §31 Phase 2): summon a base guard ally and
   * (for balance) accompanying "balance" enemies that are outside the per-stage
   * 20-enemy cap. When no guards are currently active, 1 accompanying enemy is
   * spawned; once 1+ guards are active, each new summon adds 2 (one already
   * alive + the one being summoned counts as "active" only after this check,
   * so the FIRST guard → 1, subsequent → 2).
   */
  activateGuard(p: Tank): void {
    const w = this.d.world

    let activeGuards = 0
    for (const a of w.allies) {
      if (a.alive && a.spawnTimer <= 0) activeGuards++
    }
    const extraCount = activeGuards === 0 ? 1 : 2

    // Stock consumption (own pool, then partner share) happens in the caller.
    this.spawnGuard(p)
    for (let i = 0; i < extraCount; i++) this.spawnAccompanyingEnemy(p)
  }

  /** Spawn one allied guard of a random type beside the base. */
  private spawnGuard(p: Tank): void {
    const w = this.d.world
    const kind = GUARD_KINDS[Math.floor(w.rng.next() * GUARD_KINDS.length)]
    const base = w.tileMap.getBasePos()
    // Spawn on the side of the base OPPOSITE the player (spec): if the player is
    // left of the base, spawn right; otherwise left.
    let side: 'left' | 'right' = 'right'
    if (base) {
      const baseCx = base.x + CELL
      const playerCx = p.x + p.w / 2
      side = playerCx < baseCx ? 'right' : 'left'
    }
    const pos = this.baseSideSpawnCell(side)
    const tank = w.createTank(kind, pos.x, pos.y, 'up')
    // Promotion to third faction (§31 Phase 2).
    tank.allegiance = 'ally'
    tank.isPlayer = false
    tank.spawnTimer = 1000
    if (tank.aiState) {
      // Commander-grade brain so the guard fights competently; pinned to a
      // base-defence posture. It is NEVER considered for enemy command
      // authority (recomputeActiveCommander only scans world.tanks).
      tank.aiState.level = 'commander'
      tank.aiState.isCommander = true
      tank.aiState.strategicGoal = 'defendBase'
      tank.aiState.tacticalGoal = 'defendBase'
      const bx = base ? base.x + CELL : pos.x
      const by = base ? base.y + CELL : pos.y
      tank.aiState.targetX = bx
      tank.aiState.targetY = by
    }
    // 2-minute lifespan (absolute frame).
    tank.guardExpireFrame = w.frame + GUARD_LIFESPAN_FRAMES
    w.allies.push(tank)
  }

  /**
   * Find a clear spawn cell beside the base, preferring the requested side.
   * Scans the requested side column first (rows hugging the base, then
   * upward), then the opposite column, and finally the nearest free
   * cell-aligned 2×2 spot to the base. Only ever returns a terrain- and
   * tank-free cell — never a fallback position on top of the base wall
   * (which used to wedge the freshly summoned guard in place).
   */
  private baseSideSpawnCell(side: 'left' | 'right'): { x: number; y: number } {
    const w = this.d.world
    const base = w.tileMap.getBasePos()
    const fallback = { x: CELL * 8, y: CELL * 24 }
    if (!base) return fallback
    const baseCol = Math.floor(base.x / CELL)
    const baseRow = Math.floor(base.y / CELL)
    // One cell to the right of the 2×2 base (col baseCol+2) or one to the left
    // (col baseCol-1). Requested side wins; the opposite side is next.
    const cols = side === 'right' ? [baseCol + 2, baseCol - 1] : [baseCol - 1, baseCol + 2]
    for (const col of cols) {
      for (let r = baseRow - 2; r <= baseRow + 1; r++) {
        if (this.isFreeSpawnCell(col * CELL, r * CELL)) return { x: col * CELL, y: r * CELL }
      }
      // Column fully walled beside the base: walk straight up away from it.
      for (let r = baseRow - 3; r >= 0; r--) {
        if (this.isFreeSpawnCell(col * CELL, r * CELL)) return { x: col * CELL, y: r * CELL }
      }
    }
    // Both side columns are unusable: nearest free cell-aligned spot to the
    // base centre, preferring the requested side of the field.
    const bcx = baseCol * CELL
    const bcy = baseRow * CELL
    let best: { x: number; y: number } | null = null
    let bestScore = Infinity
    for (let col = 0; col < GRID - 1; col++) {
      for (let row = 0; row < GRID - 1; row++) {
        const x = col * CELL
        const y = row * CELL
        if (!this.isFreeSpawnCell(x, y)) continue
        const dx = x - bcx
        const dy = y - bcy
        const wrongSide = side === 'right' ? x < bcx : x > bcx + CELL
        const score = dx * dx + dy * dy + (wrongSide ? 1e6 : 0)
        if (score < bestScore) {
          bestScore = score
          best = { x, y }
        }
      }
    }
    return best ?? fallback
  }

  /** Is a tank-sized rect at (x, y) in bounds, free of blocking terrain and other tanks? */
  private isFreeSpawnCell(x: number, y: number): boolean {
    const w = this.d.world
    if (!w.isInBounds(x, y, TANK, TANK)) return false
    if (w.rectHitsTerrain(x, y, TANK, TANK)) return false
    for (const t of w.allTanks) {
      if (t.alive && aabb(x, y, TANK, TANK, t.x, t.y, t.w, t.h)) return false
    }
    return true
  }

  /**
   * Spawn one accompanying "balance" enemy (outside the per-stage 20-cap). Uses
   * the normal enemy spawn points and AI; flagged isExtra so it never counts
   * toward enemiesRemaining / stage clear, but still scores when killed.
   */
  private spawnAccompanyingEnemy(_p: Tank): void {
    const w = this.d.world
    const pt = this.findClearEnemySpawnPoint()
    if (!pt) return // all spawn points blocked — skip (never force a jam)
    const kind = EXTRA_ENEMY_KINDS[Math.floor(w.rng.next() * EXTRA_ENEMY_KINDS.length)]
    const tank = w.createTank(kind, pt.x, pt.y, 'down')
    tank.isExtra = true
    tank.bonus = false
    // Note: does NOT increment enemiesSpawned / enemiesRemaining — deliberately
    // outside the per-stage progression (§31 Phase 2).
    w.tanks.push(tank)
  }

  /** Pick the first clear enemy spawn point (rotation starts at spawnPointIndex). */
  private findClearEnemySpawnPoint(): { x: number; y: number } | null {
    const w = this.d.world
    const spawnPoints = w.enemySpawnPoints
    const n = spawnPoints.length
    for (let i = 0; i < n; i++) {
      const idx = (w.spawnPointIndex + i) % n
      const pt = spawnPoints[idx]
      if (w.rectHitsTerrain(pt.x, pt.y, TANK, TANK)) continue
      let can = true
      for (const t of w.allTanks) {
        if (t.alive && aabb(pt.x, pt.y, TANK, TANK, t.x, t.y, t.w, t.h)) {
          can = false
          break
        }
      }
      if (can) return pt
    }
    return null
  }

  /**
   * Allied guard AI (天降神兵, §31 Phase 2). Each guard is driven by its own
   * Rule AI brain (`RuleAIInput`) — 目标层每 12 拍重算、执行器按 canonical 槽序
   * 执行 —— 所以它会守家（DEFEND/HUNT）、远距站定狙击（SHOOT）、躲弹绕行，
   * 并且像玩家一样避开己方坦克（`core/grid.ts::allyBlockingStep`）。
   * ally-faction bullets only ever strike enemies（3-way friendly fire, §31）。
   *
   * 为什么不再是 God AI：Rule AI 在 2100 局硬难度评测里已大幅领先 God AI
   * （用户口径），游戏内代驾统一走更强的那套。守卫的「不让堵玩家」由执行器
   * 的 allyBlockingStep / applySnappedGate / applyZeroProgressEscape 负责
   * （g62 修复），不再需要 God 专属的 scanAhead 避让覆盖。
   *
   * Determinism: Rule AI 零 RNG —— 决策是 World 状态的纯函数，逐帧可复现。
   * brains 按守卫 id 存，并 resolve 当前坦克对象，因此 restoreWorld（替换守卫
   * 对象但保留 id）后同一个大脑继续生效。
   */
  updateGuards(): void {
    const w = this.d.world
    const allies = w.allies

    // No guards at all — drop any stale brains (post-rewind / stage reset).
    if (allies.length === 0) {
      if (this.guardAIById.size > 0) this.guardAIById.clear()
      return
    }

    // Prune brains whose guard is gone (expired / destroyed).
    if (this.guardAIById.size > 0) {
      const ids = this.guardAIById.keys()
      let it = ids.next()
      while (!it.done) {
        const id = it.value
        let found = false
        for (let ai2 = 0; ai2 < allies.length; ai2++) {
          const a = allies[ai2]
          if (a.id === id && a.alive) {
            found = true
            break
          }
        }
        if (!found) this.guardAIById.delete(id)
        it = ids.next()
      }
    }

    for (let ai = 0; ai < allies.length; ai++) {
      const g = allies[ai]
      if (!g.alive) continue
      if (g.spawnTimer > 0) continue // still spawning — no intent yet

      // Lifespan expiry → retire the guard (no score, no drops).
      if (g.guardExpireFrame !== undefined && w.frame >= g.guardExpireFrame) {
        g.alive = false
        w._needsCleanup = true
        this.d.effects.createExplosion(g.x + g.w / 2, g.y + g.h / 2, 'big')
        continue
      }

      // Decoys (诱饵) are stationary lures: they never move and never fire,
      // and they must not block anyone's path (不卡位置). Skip the AI drive
      // entirely — just keep them drawn/aimed-up and let the lifespan timer
      // retire them. Enemy fire is drawn to them via updateDecoyEngagement.
      if (g.isDecoy) {
        g.moving = false
        g.dir = 'up'
        continue
      }

      // Get-or-create this guard's Rule AI brain.
      const brain = this.guardAIFor(g)

      // Autonomous Rule AI drive (same contract as updatePlayerTank).
      const dir = brain.getMoveDirection()
      if (dir !== null) {
        g.dir = dir
        g.moving = true
      } else {
        g.moving = false
      }
      if (brain.isFiring()) this.d.combat.tryFire(g)
      brain.endFrame()
    }
  }

  /** Per-guard Rule AI brains, keyed by guard tank id. Pruned in updateGuards
   *  when the guard dies/expires (a stale brain is harmless — its controlledTank
   *  resolves null and the executor idles — but pruning keeps memory bounded). */
  guardAIById = new Map<number, RuleAIInput>()

  /** Get (or create) the Rule AI brain for one guard. */
  private guardAIFor(g: Tank): RuleAIInput {
    let brain = this.guardAIById.get(g.id)
    if (brain) return brain
    const id = g.id
    brain = new RuleAIInput(this.d.world, undefined, (w) => {
      // Resolve the CURRENT tank by id so snapshot restore (which replaces
      // the guard object but preserves its id) keeps the same brain alive.
      const all = w.allies
      for (let i = 0; i < all.length; i++) {
        if (all[i].id === id) return all[i]
      }
      return null
    })
    brain.reset()
    this.guardAIById.set(id, brain)
    return brain
  }

  /**
   * 同归于尽 (DECISIONS.md §31): when the player loses a life, release ALL
   * accumulated sacrifice items at once. Blast radius = 5 + (stock−1) cells,
   * destroying every enemy and every brick wall within it. Enemies killed by
   * the blast use the normal kill accounting (score / killCount /
   * enemiesRemaining), so they count exactly like a regular kill.
   */
  triggerSacrificeAoE(player: Tank): void {
    const w = this.d.world
    const isP2 = player === w.player2
    let stock = w.superStock('sacrifice', isP2)
    if (stock <= 0) {
      // Own pool empty: borrow one shared unit from the partner (>3 rule).
      if (!w.consumeSuperItem('sacrifice', isP2)) return
      stock = 1
    }
    const radiusCells = SACRIFICE_BASE_RADIUS_CELLS + (stock - 1)
    const radiusPx = radiusCells * CELL
    const cx = player.x + player.w / 2
    const cy = player.y + player.h / 2

    // Destroy enemies within radius (normal kill accounting). Allies are
    // friendly — the blast only consumes hostile tanks (§31 Phase 2).
    for (const t of w.tanks) {
      if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
      const tx = t.x + t.w / 2
      const ty = t.y + t.h / 2
      if (Math.hypot(tx - cx, ty - cy) <= radiusPx) {
        t.alive = false
        w._needsCleanup = true
        this.d.effects.createExplosion(t.x + t.w / 2, t.y + t.h / 2, 'big')
        // Route the blast's kills to the sacrificing player's own pool.
        recordEnemyKill(w, t, { toScore2: player === w.player2 })
        w.pushEvent({ type: 'tank_destroyed', tank: t, by: 'player' })
      }
    }

    // Destroy brick walls within radius (16×16 cells).
    destroyBrickAoE(w, cx, cy, radiusPx)

    this.d.effects.createExplosion(cx, cy, 'big')
    w.setSuperStock('sacrifice', isP2, 0)
  }

  // ================================================================
  // Enemy AI System
  // ================================================================

  updateEnemyAI(): void {
    // Recompute command authority ONCE per tick, before the AI layer runs
    // (plan §4). The One-Author invariant: Simulation owns World writes;
    // the AI layer only reads `world.activeCommanderId`.
    this.recomputeActiveCommander()
    // Delegate all enemy decision-making to the Tactical Intelligence
    // Framework. It reads the World (Perception) and writes tank intent
    // (direction / firing) back — never hidden state, never Math.random().
    this.d.ai.update(this.d.world, (tank) => this.d.combat.tryFire(tank))
    // Decoy engagement override (new-powerups-plan §4.4, user req): when an
    // enemy is within DECOY_ENGAGE_CELLS of a live decoy, it PRIORITIZES the
    // decoy — turns to face it and fires whenever the shot is clear. Runs
    // after the tactical AI so it can override the aim for close decoys.
    this.updateDecoyEngagement()
    // Stamp 「这一拍炮口朝东/西」 after every aim source has run, so the Rule-AI
    // c5 rule (`bottomRowLaneThreat`) can treat a bottom-row enemy that pointed
    // along the row recently as a base threat. Called here, before movement;
    // `updateGuards` may aim again, but the 100-frame window absorbs that.
    const tanks = this.d.world.tanks
    const frame = this.d.world.frame
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (t.alive && t.dir === 'left') t.lastHorizFrame = frame
      else if (t.alive && t.dir === 'right') t.lastHorizFrame = frame
    }
  }

  /**
   * Decoy engagement (new-powerups-plan §4.4, user req): when an enemy comes
   * within {@link DECOY_ENGAGE_CELLS} of a live decoy, it turns to face the
   * decoy and fires the instant the shot is clear. Deterministic (no RNG);
   * `tryFire`'s cooldown prevents a double shot with the tactical AI's own
   * fire this tick. No-op when no decoy is present, so single-player (and any
   * run without a decoy) is byte-identical to before.
   */
  private updateDecoyEngagement(): void {
    const w = this.d.world
    const allies = w.allies
    // Quick reject when no live, vulnerable decoy exists.
    let hasDecoy = false
    for (let a = 0; a < allies.length; a++) {
      const d = allies[a]
      if (d.alive && d.isDecoy && d.spawnTimer <= 0) {
        hasDecoy = true
        break
      }
    }
    if (!hasDecoy) return

    const range = DECOY_ENGAGE_CELLS * CELL
    const tanks = w.tanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]
      if (!t.alive || t.spawnTimer > 0 || !t.aiState) continue
      if (t.allegiance !== 'enemy') continue

      // Nearest live decoy within range.
      const tcx = t.x + t.w / 2
      const tcy = t.y + t.h / 2
      let bd = Infinity
      let best: Tank | null = null
      for (let a = 0; a < allies.length; a++) {
        const d = allies[a]
        if (!d.alive || !d.isDecoy || d.spawnTimer > 0) continue
        const dd = Math.hypot(d.x + d.w / 2 - tcx, d.y + d.h / 2 - tcy)
        if (dd <= range && dd < bd) {
          bd = dd
          best = d
        }
      }
      if (!best) continue

      const dx = best.x + best.w / 2 - tcx
      const dy = best.y + best.h / 2 - tcy
      const horiz: Direction = dx >= 0 ? 'right' : 'left'
      const vert: Direction = dy >= 0 ? 'down' : 'up'
      // Prefer the dominant axis; fall back to the cross axis when the decoy
      // is nearly aligned on it (so a slightly-offset lure is still engaged).
      let chosen: Direction | null = null
      if (Math.abs(dx) >= Math.abs(dy)) {
        if (scanAhead(w, t, horiz, CELL * 6) === 'decoy') chosen = horiz
        else if (Math.abs(dy) <= CELL * 0.75 && scanAhead(w, t, vert, CELL * 6) === 'decoy')
          chosen = vert
      } else {
        if (scanAhead(w, t, vert, CELL * 6) === 'decoy') chosen = vert
        else if (Math.abs(dx) <= CELL * 0.75 && scanAhead(w, t, horiz, CELL * 6) === 'decoy')
          chosen = horiz
      }
      if (chosen) {
        t.dir = chosen
        this.d.combat.tryFire(t) // cooldown-gated; never double-fires
      } else {
        // Not yet aligned for a clear shot — still turn toward the decoy so
        // the next ticks line up the shot (and the enemy is drawn in).
        t.dir = Math.abs(dx) >= Math.abs(dy) ? horiz : vert
      }
    }
  }

  /**
   * Derive command authority for this tick (plan §4 [D2][D3]).
   * Active Commander = the alive commander-tier tank with the highest
   * `spawnSeq` (most-recently born); null when none is alive. On a
   * change, the new active tank's `commanderTimer` is overwritten to
   * 1000 ms — its 1s office delay measured from taking office (not
   * from spawn). Succession is automatic: when the active dies, the
   * previously-born survivor is now the argmax and regains command.
   */
  private recomputeActiveCommander(): void {
    const w = this.d.world
    let bestId: number | null = null
    let bestSeq = -Infinity
    const tanks = w.tanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]
      if (!t.alive || t.spawnTimer > 0 || !t.aiState) continue
      if (t.aiState.level === 'commander') {
        if (t.aiState.spawnSeq > bestSeq) {
          bestSeq = t.aiState.spawnSeq
          bestId = t.id
        }
      }
    }
    const prev = w.activeCommanderId
    w.activeCommanderId = bestId
    if (bestId !== null && bestId !== prev) {
      // Linear scan — only on commander change (rare). Avoids allocating a
      // `.find()` closure every tick (AGENTS §14.1).
      for (let i = 0; i < tanks.length; i++) {
        if (tanks[i].id === bestId) {
          const active = tanks[i]
          if (active.aiState) active.aiState.commanderTimer = 1000
          break
        }
      }
    }
  }
}

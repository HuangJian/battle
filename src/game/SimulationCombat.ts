// ================================================================
// CombatSystem — extracted from the former SimulationCombat.ts mixin
// (plan/refactor.agy.md §1.1 mixin→composition). Behavior is byte-
// identical: bodies moved verbatim; `this.world` became `this.d.world`
// and cross-system calls go through the shared SimulationSystems
// registry wired once in Simulation's constructor.
// ================================================================
import {
  CELL,
  BULLET,
  FIELD,
  GRID,
  DIR_VECTORS,
  DIR_DX,
  DIR_DY,
  ICE_ACCEL_TRACTION,
  ICE_DECEL_TRACTION,
  STAR_SHIELD_GRACE_MS,
  TICK_MS,
  TURN_SENTINEL_MS,
  BASE_POS,
} from '../constants'
import { resolveProfile, profileToStats, PLAYER_PROGRESSION } from '../config/combat'
import { rollSpeedJitter, spawnBulletSpeedPxPerTick } from '../config/speed'
import { hasStarPerk } from '../config/rules'
import { nextFireIntervalMs } from '../config/fire-rate'
import { recordEnemyKill } from './KillPipeline'
import { killerIsP2 } from './killCredit'
import { genId } from './World'
import { snap, aabb } from '../utils/helpers'
import type { Bullet, Tank, TerrainType } from '../types'
import type { World } from './World'
import type { SimulationSystems } from './systems'

/**
 * Return whether a cell belongs to the permanent in-grid base protection
 * ring. This mirrors baseRingPositions() without allocating in the bullet
 * hot path. The bottom edge is outside the field, so only the top, left, and
 * right edges are valid protection cells.
 */
function isBaseProtectionCell(col: number, row: number): boolean {
  const bc = BASE_POS.col
  const br = BASE_POS.row
  if (row === br - 1 && col >= bc - 1 && col <= bc + 2) return true
  if (col === bc - 1 && (row === br || row === br + 1)) return true
  return col === bc + 2 && (row === br || row === br + 1)
}

/**
 * the Movement System (velocity / ice-momentum / tank
 * collision), the Fire System (tryFire), and the Bullet System (travel,
 * terrain/tank/bullet collisions, base damage, star shield).
 *
 */

// (perf 2026-11-16, REJECTED) tankHitsTank 的前置「占格戳」粗筛（每 tick 标记坦克 2×3 格、
// 位掩码区分 self）实测把 175-shard 语料的 tickHash 链跑崩：粗筛说「没别的坦克」时仍有
// 真实重叠被漏掉（典型原因：同一格被两辆坦克跨格覆盖时的边界），所以回退到精确坐标扫描。
// 教训同类于 World 位图：**能用像素重叠判定的地方，别用格级近似去否定**。

export class CombatSystem {
  constructor(private d: SimulationSystems) {}
  // ================================================================
  // Movement System
  // ================================================================

  updateMovement(): void {
    const w = this.d.world
    // Cache allTanks once — tankHitsTank calls the getter per moving tank.
    // The buffer is stable during movement (no tanks added/removed).
    const allTanks = w.allTanks
    // Cache grid + FIELD for inlined isTankOnIce + isInBounds (perf §64):
    // - isTankOnIce(tank) does tileMap.get(c,r)==='ice' — direct grid[r][c]
    //   access skips one method dispatch per tank per tick.
    // - isInBounds(...) is a 4-compare boolean; inlined as `newX < 0 || ...`.
    // - canTankTraverseWater(tank) is `!!(boatTimer && boatTimer > 0)`.
    // tank.w/h are TANK=32 by invariant (World.createTank); using the literal
    // skips 2 property accesses per call site. The bounds check in
    // updateMovement guarantees tank.x ∈ [0, FIELD-TANK] ⇒ the inlined
    // isTankOnIce cell coords (floor((tank.x+16)/CELL)) are always in [0, GRID-1].
    const grid = w.tileMap.grid
    for (let ti = 0; ti < allTanks.length; ti++) {
      const tank = allTanks[ti]
      if (!tank.alive || tank.spawnTimer > 0) continue
      // A non-moving tank with residual ice velocity must still be simulated
      // so it keeps gliding to a stop; only a fully-stopped, idle tank is skipped.
      if (!tank.moving && tank.vx === 0 && tank.vy === 0) continue

      this.applyTurnCooldown(tank, w)

      // Enemy freeze — a frozen tank can't act, so bleed off any momentum and skip.
      // §184: only freeze ENEMY tanks, not allied guards (allegiance === 'ally').
      // The old `!tank.isPlayer` check froze guards too, making them useless
      // during the freeze window.
      if (tank.allegiance === 'enemy' && w.freezeTimer > 0) {
        tank.vx = 0
        tank.vy = 0
        continue
      }

      const axis = this.integrateVelocity(tank, grid)

      // No actual motion this tick (both velocities rounded to 0) → done.
      if (tank.vx === 0 && tank.vy === 0) continue

      // Snap the perpendicular (off-axis) coordinate to the grid so the tank
      // stays aligned to a row/column while sliding along the other axis.
      if (axis === 'x') tank.y = snap(tank.y, CELL)
      else tank.x = snap(tank.x, CELL)

      this.attemptMove(tank, w, axis, allTanks)
    }
  }

  /**
   * §86c: Turn cooldown — enforce minimum turn period. After a tank turns
   * (dir changes), it must wait turnCooldownMs before turning again. This
   * blocks per-tick direction oscillation at the source (the simulation
   * refuses to turn faster than this), making the God AI's
   * dodgeOscillationCounterFire unnecessary in practice.
   */
  applyTurnCooldown(tank: Tank, w: World): boolean {
    const turnCd = w.rules?.turnCooldownMs ?? 0
    if (turnCd <= 0 || tank.dir === tank.prevMoveDir) return true
    const now = w.frame * TICK_MS
    if (now - (tank.lastTurnMs ?? TURN_SENTINEL_MS) < turnCd) {
      // Cooldown active — the requested turn is deferred. Revert to
      // the previous movement direction AND halt: at turnCooldownMs
      // ≥160ms the tank would otherwise keep drifting along the old
      // axis for ~10 ticks, overshooting maze corners / walking into
      // walls / failing dodges (§95 per-seed tick-diff finding: the
      // 160ms A/B's flip-to-lose seeds — S10 s1, S12 s6, S26 s1 — all
      // diverge exactly at a deferred turn). Clearing `moving` makes
      // the velocity integrate to 0 (instant stop on normal ground;
      // on ice the residual velocity eases toward 0 via
      // ICE_DECEL_TRACTION, preserving the glide).
      tank.dir = tank.prevMoveDir ?? tank.dir
      tank.moving = false
      return false
    }
    // Cooldown expired — accept the turn
    tank.prevMoveDir = tank.dir
    tank.lastTurnMs = now
    return true
  }

  /**
   * Velocity / ice-momentum integration + axis-lock. Desired velocity comes
   * from the tank's movement intent (dir when moving). Returns the dominant
   * movement axis so the caller can snap the perpendicular coordinate.
   */
  private integrateVelocity(tank: Tank, grid: TerrainType[][]): 'x' | 'y' {
    // Inline DIR_VECTORS[tank.dir] with flat DIR_DX/DIR_DY arrays — avoids
    // a string-keyed Record lookup per tank per tick (perf §64).
    const di = tank.dir === 'up' ? 0 : tank.dir === 'down' ? 1 : tank.dir === 'left' ? 2 : 3
    const dirDx = DIR_DX[di]
    const dirDy = DIR_DY[di]
    const wantX = tank.moving ? dirDx * tank.speed : 0
    const wantY = tank.moving ? dirDy * tank.speed : 0

    // Inline isTankOnIce: tank center cell, direct grid access.
    // Equivalent to `w.tileMap.get(ic, ir) === 'ice'` for in-bounds tanks
    // (which all tanks are — see invariant above).
    const ic = Math.floor((tank.x + 16) / CELL)
    const ir = Math.floor((tank.y + 16) / CELL)
    const onIce = grid[ir][ic] === 'ice'
    if (onIce) {
      // Low traction: ease velocity toward the desired value. Accelerating
      // (target non-zero) uses ICE_ACCEL_TRACTION; decelerating (target zero
      // — input released, or the axis being abandoned on a perpendicular
      // turn) uses ICE_DECEL_TRACTION so the tank coasts. That glide is the
      // "slippery" ice feel.
      const tx = wantX === 0 ? ICE_DECEL_TRACTION : ICE_ACCEL_TRACTION
      const ty = wantY === 0 ? ICE_DECEL_TRACTION : ICE_ACCEL_TRACTION
      tank.vx += (wantX - tank.vx) * tx
      tank.vy += (wantY - tank.vy) * ty
      // Kill sub-pixel jitter once a decelerating axis has all but stopped.
      if (wantX === 0 && Math.abs(tank.vx) < 0.02) tank.vx = 0
      if (wantY === 0 && Math.abs(tank.vy) < 0.02) tank.vy = 0
    } else {
      // Normal ground: instant traction = crisp, current control (unchanged).
      tank.vx = wantX
      tank.vy = wantY
    }

    // ---- Axis-lock: keep movement strictly one axis at a time so the
    // off-axis coordinate stays grid-aligned (the collision system assumes
    // axis-aligned tanks; a tank is exactly one 2×2 block wide). The
    // dominant (larger |velocity|) axis wins; the other is zeroed. During a
    // perpendicular turn on ice the OLD axis keeps gliding until it decays
    // below the new one — i.e. you can't instantly change direction on ice.
    const axis: 'x' | 'y' = Math.abs(tank.vx) >= Math.abs(tank.vy) ? 'x' : 'y'
    if (axis === 'x') tank.vy = 0
    else tank.vx = 0
    return axis
  }

  /** Try to move one tick along the locked axis; stop at walls/tanks. */
  private attemptMove(tank: Tank, w: World, axis: 'x' | 'y', allTanks: Tank[]): void {
    // Try to move along the (single) velocity axis.
    const newX = tank.x + tank.vx
    const newY = tank.y + tank.vy

    // Inline isInBounds(newX, newY, TANK, TANK): TANK=32, FIELD=GRID*CELL.
    // `!isInBounds(...)` ⟺ `newX < 0 || newY < 0 || newX + 32 > FIELD || newY + 32 > FIELD`.
    if (newX < 0 || newY < 0 || newX + 32 > FIELD || newY + 32 > FIELD) {
      if (axis === 'x') {
        tank.x = tank.vx < 0 ? 0 : FIELD - 32
        tank.vx = 0
      } else {
        tank.y = tank.vy < 0 ? 0 : FIELD - 32
        tank.vy = 0
      }
      if (tank.aiState) tank.aiState.thinkTimer = 0
      return
    }

    // Inline canTankTraverseWater: `!!(tank.boatTimer && tank.boatTimer > 0)`.
    const canTraverseWater = !!(tank.boatTimer && tank.boatTimer > 0)
    if (w.rectHitsTerrain(newX, newY, 32, 32, canTraverseWater)) {
      // Snap to the cell boundary on the travel axis and stop there.
      if (axis === 'x') {
        tank.x = snap(tank.x, CELL)
        tank.vx = 0
      } else {
        tank.y = snap(tank.y, CELL)
        tank.vy = 0
      }
      if (tank.aiState) tank.aiState.thinkTimer = 0
      return
    }

    // Check tank-tank collision
    if (this.tankHitsTank(tank, newX, newY, allTanks)) {
      if (axis === 'x') tank.vx = 0
      else tank.vy = 0
      if (tank.aiState) tank.aiState.thinkTimer = 0
      return
    }

    // Move is valid
    tank.x = newX
    tank.y = newY
  }

  private tankHitsTank(self: Tank, newX: number, newY: number, allTanks: Tank[]): boolean {
    for (let i = 0; i < allTanks.length; i++) {
      const other = allTanks[i]
      if (other === self || !other.alive) continue
      // Decoys (诱饵) never block movement (不卡位置) — they are stationary
      // lures that players and enemies pass freely through. Enemy bullets
      // still strike them (bulletHitsTank), so they remain valid targets.
      if (other.isDecoy) continue
      // NOTE: spawning tanks (spawnTimer > 0) DO block movement. Previously
      // they were skipped here, which let a moving tank drive *into* a tank
      // that was still in its spawn animation. The two would overlap, and once
      // the spawn timer expired they were jammed at the corner/edge with zero
      // free directions — multiple enemies permanently stuck at the spawn point.
      // Spawn safety is still guaranteed: updateSpawning() refuses to create a
      // tank on top of any existing tank (including spawning ones), so the only
      // overlap path was movement, now closed. (Bullets still pass through
      // spawning tanks — they are invulnerable — via the separate check in
      // bulletHitsTank.)
      // 内联 aabb 的否定式（同一比较、零函数调用）：绝大多数候选坦克在第一项
      // 就比较失败，直接跳过，不再进函数体。
      if (
        newX >= other.x + other.w ||
        newX + self.w <= other.x ||
        newY >= other.y + other.h ||
        newY + self.h <= other.y
      ) {
        continue
      }
      return true
    }
    return false
  }

  // ================================================================
  // Fire System
  // ================================================================

  tryFire(tank: Tank): void {
    const w = this.d.world
    const now = w.frame * TICK_MS

    // EMP silencer: when empTimer > 0, ENEMY tanks cannot fire. Friendly
    // 天降神兵 guards must keep firing — they are allies, not hostiles, so the
    // player's own EMP must not neutralize them (new-powerups-plan §4.2).
    if (tank.allegiance === 'enemy' && w.empTimer > 0) return

    // Decoys never fire — they are fake tanks whose only job is to draw enemy
    // fire, never to shoot back (new-powerups-plan §4.4).
    if (tank.isDecoy) return

    const isPlayerTank = tank.isPlayer === true
    if (isPlayerTank) w.fireAttempts += 1
    if (!this.passesFireGate(tank, now)) {
      if (isPlayerTank) {
        const w2 = w
        if (w2.rules.fireModel === 'cooldown' && now - tank.lastFire < tank.nextFireInterval) {
          w2.fireBlockedCooldown += 1
        } else {
          w2.fireBlockedCap += 1
        }
      }
      return
    }

    // A1 (plan/nn-capability-upgrade.plan.md §3-A1): a shot always leaves along
    // the tank's *committed* facing. Adjudicate the pending turn BEFORE deriving
    // the bullet direction, so a turn rejected by the cooldown reverts `dir`
    // first and the bullet flies along the old facing — never sideways.
    // Idempotent: `applyTurnCooldown` early-returns when dir === prevMoveDir, so
    // step ⑦'s second call becomes a no-op and movement is unchanged.
    const turnAccepted = this.applyTurnCooldown(tank, w)
    // P′-4c P4（2026-12-01）：**玩家侧**在转身被冷却拒绝时不再开这一枪。
    // 旧行为会把子弹打向旧朝向（A1 的 committed facing），白耗开火冷却；700 局
    // 配对实测 +6.6pp（docs/nn/experiments.md §183）。敌人保持旧行为——抑制敌方
    // 侧射会改变任务侧难度，属于另一项平衡决定。
    if (!turnAccepted && tank.isPlayer) {
      w.fireBlockedTurn += 1
      return
    }

    const v = DIR_VECTORS[tank.dir]

    // Bullet starts at the center of the tank's front edge
    const bx = tank.x + tank.w / 2 - BULLET / 2 + v.dx * (tank.w / 2)
    const by = tank.y + tank.h / 2 - BULLET / 2 + v.dy * (tank.h / 2)

    const bullet: Bullet = {
      id: genId(),
      x: bx,
      y: by,
      w: BULLET,
      h: BULLET,
      dir: tank.dir,
      alive: true,
      ownerId: tank.id,
      ownerKind: tank.kind,
      isPlayer: tank.isPlayer ?? false,
      allegiance: tank.allegiance,
      // Per-bullet speed jitter: actual = base × random(0.95, 1.05). The jitter
      // seeds off the World's monotonic `bulletSeq` (not the module-level
      // genId, not the AI's world-RNG), so it is reproducible across runs and
      // snapshot-safe while NEVER perturbing enemy AI decisions (see
      // config/speed.ts). The base (tank.bulletSpeed) comes from the per-kind
      // table there.
      speed: spawnBulletSpeedPxPerTick(
        tank.kind,
        tank.level ?? 0,
        w.bulletSeq++,
        w.frame,
        w.rules.bulletSpeedCps,
        w.rules.playerBulletSpeedPerStarCps,
      ),
      power: tank.bulletPower,
      damage: tank.damage,
    }

    w.addBullet(bullet)
    tank.lastFire = now
    if (isPlayerTank) w.fireDone += 1
    // Freeze the NEXT shot's interval now: base interval × per-fire jitter
    // random(0.95, 1.05), seeded deterministically from (tank fire-count,
    // world frame) so it is reproducible from World state (snapshot/Replay-safe)
    // and — critically — does NOT depend on the global `genId` counter, which
    // is NOT reset between Worlds. Using the per-World fire-count keeps firing
    // timing identical across separate runs (determinism invariant, AGENTS §2.3)
    // and never draws from `world.rng` (which would perturb the AI's stream).
    tank.fireCount += 1
    tank.nextFireInterval = nextFireIntervalMs(tank.kind, tank.level ?? 0, tank.fireCount, w.frame)
    w.pushEvent({ type: 'bullet_fired', bullet })
  }

  /**
   * Fire-rate limiter — two mutually-exclusive models (config/rules.ts,
   * plan/classic-faithful-feel.md Phase 2):
   *
   *  - 'cooldown' (modern relax/hard/chaos): a fixed per-type TIME gate.
   *    `nextFireInterval` is frozen at the previous shot from the fire-rate
   *    standard (config/fire-rate.ts: base interval × deterministic per-fire
   *    jitter). Rate is independent of whether the previous bullet is still
   *    in flight — purely a time cadence.
   *
   *  - 'bulletCap' (classic FC-1985): fire rate is governed ONLY by the
   *    on-screen bullet cap. The player may fire again the instant the
   *    previous shell resolves (strikes terrain/a tank or leaves the field)
   *    — there is NO separate time cooldown. This is the faithful FC feel:
   *    holding fire yields a steady cadence paced by bullet *travel*, not by
   *    an artificial timer. A prior draft layered `baseFireIntervalMs()` on
   *    top of the cap; that produced a spurious ~1.2 s wait after every shot
   *    and is removed (user-reported bug, 2026-07-28).
   */
  private passesFireGate(tank: Tank, now: number): boolean {
    const w = this.d.world
    if (w.rules.fireModel === 'cooldown') {
      if (now - tank.lastFire < tank.nextFireInterval) return false
    }

    // On-screen bullet cap (classic 'bulletCap' model, plan Phase 2). Count the
    // tank's own live bullets; block the shot once the cap is reached. The
    // cap is `maxBullets[kind]`, plus +1 for the player at/above
    // `playerDoubleShotLevel` (2★ → double-shot, FC-style). A canceled bullet
    // frees its slot on the next frame (no twin-spawn — issue #12).
    if (w.rules.fireModel === 'bulletCap') {
      // Minimum cooldown between shots: prevents instant refire when a bullet
      // resolves at close range. Without this floor, a bullet that hits a tank
      // 1 cell away resolves in 1 frame and the player fires again immediately
      // — machine-gun feel. 300ms ≈ 18 frames at 60fps is responsive but
      // prevents the exploit. (Data: rules.bulletCapMinCooldownMs.)
      if (
        w.rules.bulletCapMinCooldownMs > 0 &&
        now - tank.lastFire < w.rules.bulletCapMinCooldownMs
      ) {
        return false
      }
      const cap =
        (w.rules.maxBullets[tank.kind] ?? 1) +
        (tank.kind === 'player' && (tank.level ?? 0) >= w.rules.playerDoubleShotLevel ? 1 : 0)
      let inFlight = 0
      const liveBullets = w.bullets
      for (let bi = 0; bi < liveBullets.length; bi++) {
        const b = liveBullets[bi]
        if (b.alive && b.ownerId === tank.id) inFlight++
      }
      if (inFlight >= cap) return false
    }
    return true
  }

  // ================================================================
  // Bullet System
  // ================================================================

  updateBullets(): void {
    const w = this.d.world
    // Cache allTanks once — bulletHitsTank calls the getter per bullet.
    // The buffer is stable during bullet updates (tanks may be flagged dead
    // but are not removed from the array until removeDeadEntities).
    const allTanks = w.allTanks
    // Indexed loop — `for...of` allocates an iterator per tick (AGENTS §14.1).
    const bullets = w.bullets
    for (let bi = 0; bi < bullets.length; bi++) {
      const bullet = bullets[bi]
      if (!bullet.alive) continue

      // Move
      const v = DIR_VECTORS[bullet.dir]
      bullet.x += v.dx * bullet.speed
      bullet.y += v.dy * bullet.speed

      // Out of bounds
      if (bullet.x < 0 || bullet.x > FIELD || bullet.y < 0 || bullet.y > FIELD) {
        bullet.alive = false
        w._needsCleanup = true
        this.d.effects.createExplosion(bullet.x, bullet.y, 'small')
        continue
      }

      // Check terrain collision
      if (this.bulletHitsTerrain(bullet)) {
        bullet.alive = false
        w._needsCleanup = true
        continue
      }

      // Check tank collision
      if (this.bulletHitsTank(bullet, allTanks)) {
        bullet.alive = false
        w._needsCleanup = true
        continue
      }

      // Check bullet-bullet collision
      if (this.bulletHitsBullet(bullet)) {
        bullet.alive = false
        w._needsCleanup = true
        continue
      }
    }
  }

  private bulletHitsTerrain(bullet: Bullet): boolean {
    const w = this.d.world
    const c0 = Math.floor(bullet.x / CELL)
    const r0 = Math.floor(bullet.y / CELL)
    const c1 = Math.floor((bullet.x + bullet.w - 1) / CELL)
    const r1 = Math.floor((bullet.y + bullet.h - 1) / CELL)

    // Cache grid for inlined tileMap.get (perf §66): bulletHitsTerrain is
    // called per bullet per tick; each w.tileMap.get(c,r) is a method dispatch
    // + bounds check. Inline as grid[r][c] with the same OOB→'steel' fallback
    // that TileMap.get uses (bullets at the trailing edge can reach c1/r1 = GRID).
    const grid = w.tileMap.grid

    // A bullet can overlap the last protection brick and the base in the same
    // tick. The normal scan intentionally preserves the existing multi-brick
    // break-through behavior used by dense maze stages, but the permanent
    // base ring must be a real barrier: destroy the ring cell and stop before
    // the bullet can damage the base behind it. This also prevents a player
    // bullet from self-destroying the base through its protection wall.
    if (w.tileMap.hasBase()) {
      const v = DIR_VECTORS[bullet.dir]
      const rowStep = v.dy < 0 ? -1 : 1
      const colStep = v.dx < 0 ? -1 : 1
      const rowStart = v.dy < 0 ? r1 : r0
      const rowEnd = v.dy < 0 ? r0 : r1
      const colStart = v.dx < 0 ? c1 : c0
      const colEnd = v.dx < 0 ? c0 : c1
      for (let r = rowStart; v.dy < 0 ? r >= rowEnd : r <= rowEnd; r += rowStep) {
        const row = r >= 0 && r < GRID ? grid[r] : null
        for (let c = colStart; v.dx < 0 ? c >= colEnd : c <= colEnd; c += colStep) {
          if (!isBaseProtectionCell(c, r)) continue
          // Inline tileMap.get with OOB→'steel' (matches TileMap.get bounds).
          const type = row && c >= 0 && c < GRID ? row[c] : 'steel'
          if (type === 'brick') {
            w.tileMap.destroy(c, r)
            w.pushEvent({
              type: 'terrain_destroyed',
              col: c,
              row: r,
              by: bullet.ownerKind,
              bulletId: bullet.id,
            })
            this.d.effects.createExplosion(c * CELL + CELL / 2, r * CELL + CELL / 2, 'small')
            return true
          }
          if (type === 'steel') {
            if (bullet.power >= 2) {
              w.tileMap.destroy(c, r)
              w.pushEvent({
                type: 'terrain_destroyed',
                col: c,
                row: r,
                by: bullet.ownerKind,
                bulletId: bullet.id,
              })
              this.d.effects.createExplosion(c * CELL + CELL / 2, r * CELL + CELL / 2, 'small')
            } else {
              this.d.effects.createExplosion(c * CELL + CELL / 2, r * CELL + CELL / 2, 'small')
            }
            return true
          }
        }
      }
    }

    let hit = false
    for (let r = r0; r <= r1; r++) {
      const row = r >= 0 && r < GRID ? grid[r] : null
      for (let c = c0; c <= c1; c++) {
        // Inline tileMap.get with OOB→'steel' (matches TileMap.get bounds).
        const type = row && c >= 0 && c < GRID ? row[c] : 'steel'
        if (type === 'empty') continue

        if (type === 'base') {
          // Player AND enemy bullets damage the base via the same firepower
          // formula (classic still instakills). Allied guard bullets DEFEND the
          // base and must never damage it (§31 Phase 2) — but they still stop
          // on it.
          if (bullet.allegiance !== 'ally') this.damageBase(bullet)
          return true
        } else if (type === 'brick') {
          w.tileMap.destroy(c, r)
          w.pushEvent({
            type: 'terrain_destroyed',
            col: c,
            row: r,
            by: bullet.ownerKind,
            bulletId: bullet.id,
          })
          hit = true
          this.d.effects.createExplosion(c * CELL + CELL / 2, r * CELL + CELL / 2, 'small')
        } else if (type === 'steel') {
          if (bullet.power >= 2) {
            w.tileMap.destroy(c, r)
            w.pushEvent({
              type: 'terrain_destroyed',
              col: c,
              row: r,
              by: bullet.ownerKind,
              bulletId: bullet.id,
            })
            this.d.effects.createExplosion(c * CELL + CELL / 2, r * CELL + CELL / 2, 'small')
          } else {
            // Ricochet effect on steel — small spark explosion even when not destroyed
            this.d.effects.createExplosion(c * CELL + CELL / 2, r * CELL + CELL / 2, 'small')
          }
          hit = true // Bullet stops regardless
        }
      }
    }
    return hit
  }

  /**
   * Resolve a bullet's shooter into a single `firepower` number (0..100), which
   * is all the base-damage routine needs. The player's firepower scales with
   * its current star level; enemy tiers do NOT change firepower (level 0).
   */
  private bulletFirePower(bullet: Bullet): number {
    const w = this.d.world
    return bullet.ownerKind === 'player'
      ? resolveProfile('player', w.playerLevel).firepower
      : resolveProfile(bullet.ownerKind, 0).firepower
  }

  /**
   * Apply one bullet's damage to the base (eagle). The bullet is retained as
   * the input so the terminal event can identify the actual shooter. Damage
   * is still resolved only from the shooter's firepower, preserving the
   * single-pool base rule.
   *
   * Only when baseHp reaches 0 are all base cells cleared and the
   * `base_destroyed` event emitted; otherwise the base stays up but its damage
   * overlay is refreshed for the renderer.
   */
  private damageBase(bullet: Bullet): void {
    const w = this.d.world
    const dmg = this.bulletFirePower(bullet)
    const bp = w.tileMap.getBasePos()
    if (bp) {
      this.d.effects.createExplosion(bp.x + CELL, bp.y + CELL, 'small')
    }
    if (dmg >= w.baseHp) {
      w.baseHp = 0
      w.tileMap.destroyAllBaseCells()
      w.pushEvent({ type: 'base_destroyed', by: bullet.ownerKind })
    } else {
      w.baseHp -= dmg
      w.tileMap.markBaseDamaged()
    }
  }

  bulletHitsTank(bullet: Bullet, allTanks: Tank[]): boolean {
    for (let i = 0; i < allTanks.length; i++) {
      const tank = allTanks[i]
      if (!tank.alive || tank.id === bullet.ownerId) continue
      if (tank.spawnTimer > 0) continue // spawning = invulnerable

      // 3-way friendly-fire (DECISIONS.md §31 Phase 2): a bullet hits a tank
      // only when exactly one of them is on the enemy side. The player+ally
      // team has no friendly fire among/between itself; enemy bullets also
      // strike allied guards.
      const bulletEnemy = bullet.allegiance === 'enemy'
      const tankEnemy = tank.allegiance === 'enemy'
      if (bulletEnemy === tankEnemy) continue

      if (!aabb(bullet.x, bullet.y, bullet.w, bullet.h, tank.x, tank.y, tank.w, tank.h)) continue

      // Shield check
      if (tank.shieldTimer && tank.shieldTimer > 0) {
        // Bullet bounces off shield — just destroy bullet
        this.d.effects.createExplosion(bullet.x, bullet.y, 'small')
        return true
      }

      // Damage tank — cosmetic / HP effect ONLY. A non-lethal hit must NEVER
      // change a tank's identity or combat capability (issue #2): we do not
      // swap `kind`, mutate `profile`, or alter any derived stat (speed,
      // bulletSpeed, fireCooldown, bulletPower). The tank keeps its type and
      // appearance; only `hp` drops (by the bullet's per-shot `damage`) and a
      // damage *decoration* (hitCount) rises so the renderer can layer on
      // type-preserving scorch/crack decals. This is the canonical
      // firepower/HP model: hits-to-kill = ceil(target.maxHp / bullet.damage).
      this.recordPlayerHit(tank, bullet)
      tank.hp -= bullet.damage
      tank.hitCount = Math.min((tank.hitCount ?? 0) + 1, 4)
      this.d.effects.createExplosion(bullet.x, bullet.y, 'small')

      // 非致命扣血事件（player_damage，§2.4 F2）：仅当命中后 hp > 0 且 isPlayer 时推。
      // 致死命（hp ≤ 0）与星盾消耗（shield 分支）不推——致死已由 player_hit 覆盖，
      // 星盾 HP 回满净失血=0。口径 = bullet.damage（非致命时 = 实际失血）。
      if (tank.hp > 0 && tank.isPlayer) {
        this.d.world.pushEvent({
          type: 'player_damage',
          damage: bullet.damage,
          bulletId: bullet.id,
          bulletOwnerId: bullet.ownerId,
        })
      }
      // 玩家子弹命中敌方（含致死命中，命中即有意义）。
      // 击杀那一枪同时推 enemy_hit（+wHit 命中）与 tank_destroyed（+wKill 击杀）——
      // 叠加是有意义的记账，非 double counting。
      if (bullet.isPlayer && tank.allegiance === 'enemy') {
        this.d.world.pushEvent({
          type: 'enemy_hit',
          damage: bullet.damage,
          // 目标 kind：只读观测字段（Phase 0 逐敌种画像），不回流 gameplay。
          targetKind: tank.kind,
          // 受害车 id + 命中时刻几何快照（metrics v9 方位计数，只读观测）：
          // ⚠ 必须在**此处**取快照——本 tick 末尾 killTank + removeDeadEntities
          // 会把这个 tank 压实出数组，导出器晚一步回查就落空了（致死命中尤甚）。
          targetId: tank.id,
          targetDir: tank.dir,
          targetX: tank.x,
          targetY: tank.y,
          // 命中弹 id：导出器用 bullet_fired 事件反推开火时刻 shooter 格。
          bulletId: bullet.id,
        })
        // obs v3 sN4 / reward stuckTicks（dsf A4 同源）：本 tick 玩家命中敌车——
        // stuck 判定在 updatePlaying 末尾消费此标记后清零（不与导出器抢事件流）。
        this.d.world.playerHitEnemyThisTick = true
      }

      if (tank.hp <= 0) {
        // FC "star shield" (plan: 三星 player 被击中 → 掉落回两星状态, DECISIONS
        // §111: 2026-08-04 从 classic-only 扩展到所有难度). A max-level player does
        // NOT die from a would-be-lethal hit: the shield is spent and the tank
        // drops back to 2★, keeping its life. 0..2★ players die on a lethal hit
        // (classic 一击毙命; pool-model players still burn their whole HP buffer).
        if (tank.isPlayer && (tank.level ?? 0) >= PLAYER_PROGRESSION.maximumLevel) {
          this.spendStarShield(tank, bullet)
          return true
        }
        this.killTank(bullet, tank)
      } else if (tank.kind === 'armor') {
        // Armor tank flash
        tank.flashTimer = 200
      }
      return true
    }
    return false
  }

  /**
   * Finalize a lethal hit on a non-shielded tank: flag it dead, spawn the
   * big explosion, and route the per-allegiance consequences — player/guard
   * destruction events, or enemy kill credit + item-drop scheduling.
   */
  private killTank(bullet: Bullet, tank: Tank): void {
    const w = this.d.world
    tank.alive = false
    w._needsCleanup = true
    this.d.effects.createExplosion(tank.x + tank.w / 2, tank.y + tank.h / 2, 'big')

    if (tank.isPlayer) {
      w.pushEvent({ type: 'tank_destroyed', tank, by: 'enemy', byId: bullet.ownerId })
      w.pushEvent({ type: 'player_hit', bulletId: bullet.id, bulletOwnerId: bullet.ownerId })
    } else if (tank.allegiance === 'ally') {
      // Allied guard destroyed — no score, no kill credit, no drops. The
      // guard simply stops fighting (§31 Phase 2).
      w.pushEvent({ type: 'tank_destroyed', tank, by: 'enemy', byId: bullet.ownerId })
    } else {
      // Lie-Back-Win-Mode Q1: route kill score to the shooter's pool.
      // Co-op AND dual supervise both have a P2 whose kills feed score2.
      const isGodKill = killerIsP2(w, bullet.ownerId)
      // Accompanying "balance" enemies (isExtra) are outside the per-stage
      // 20-enemy count, so they never decrement enemiesRemaining / block
      // stage clear — but they still count as a normal kill for score
      // (§31 Phase 2).
      const gained = recordEnemyKill(w, tank, {
        toScore2: isGodKill,
        countsTowardStage: !tank.isExtra,
      })
      w.pushEvent({ type: 'tank_destroyed', tank, by: 'player', byId: bullet.ownerId })

      // --- Item drop rules (item-drop v1, DECISIONS.md §30) ---
      if (!tank.isExtra) this.scheduleItemDrops(tank, gained)
    }
  }

  /**
   * Roll this kill's guaranteed power-up drops (item-drop v1, DECISIONS.md §30):
   * 1) Bonus enemies (level-design flagged) drop a power-up on death.
   * 2) Elite (commander-tier) enemies always drop a power-up on death.
   * 3) Every 10th enemy killed drops a power-up (kill-cadence reward).
   * 4) Score milestone: every SCORE_DROP_INTERVAL (5000) points accumulated
   *    drops a power-up. A single large score gain can cross several
   *    milestones at once and thus drop several.
   *
   * A drop triggered by the FINAL enemy of a non-final stage is deferred
   * (buffered on world.pendingDrops) so the stage-clear transition doesn't
   * wipe it; it is released on the first enemy kill of the next stage — which
   * may therefore drop several power-ups at once. Extra (balance) enemies are
   * excluded upstream — they don't progress drops.
   */
  private scheduleItemDrops(tank: Tank, gained: number): void {
    const w = this.d.world
    this.d.powerUps.flushPendingDrops() // release drops deferred from a prior stage
    const r = w.rules
    // Collect this kill's guaranteed drops, each anchored on the slain
    // enemy's tile. The rule set depends on the active GameplayRules.
    const drops: { x: number; y: number }[] = []
    if (r.dropSchedule === 'fixed') {
      // FC: the power-up carrier enemies (marked `bonus` at spawn from
      // `fixedDropKillIndices`) drop when destroyed — faithful to the
      // 1985 game where the flashing red enemy IS the drop, regardless
      // of kill order. No kill-counter logic leaks in here.
      if (tank.bonus) {
        drops.push({ x: tank.x, y: tank.y })
      }
    } else {
      const isElite = tank.aiState?.isCommander === true
      const isTenthKill = r.dropOnEveryNKills > 0 && w.killCount % r.dropOnEveryNKills === 0
      if (
        tank.bonus ||
        (r.dropOnEliteKill && isElite) ||
        (r.dropOnEveryNKills > 0 && isTenthKill)
      ) {
        drops.push({ x: tank.x, y: tank.y })
      }
      // Score milestone: every `dropOnScoreMilestone` points crossed in
      // this single kill can drop several power-ups at once. Uses the
      // milestone mirror so hidden (unscored) area-effect kills keep the
      // historical drop economy identical.
      if (r.dropOnScoreMilestone > 0) {
        const beforeScore = w.dropMilestoneScore - gained
        const milestones =
          Math.floor(w.dropMilestoneScore / r.dropOnScoreMilestone) -
          Math.floor(beforeScore / r.dropOnScoreMilestone)
        for (let i = 0; i < milestones; i++) drops.push({ x: tank.x, y: tank.y })
      }
    }

    if (drops.length > 0) {
      const isFinalEnemy = w.enemiesRemaining <= 0
      const hasNextStage = w.stageIndex + 1 < w.totalStages
      if (isFinalEnemy && hasNextStage) {
        for (const d of drops) w.pendingDrops.push(this.d.powerUps.buildDrop(d)) // defer
      } else {
        for (const d of drops) this.d.powerUps.spawnPowerUp(d) // drop immediately
      }
    }
  }

  /**
   * FC "star shield" (plan: 三星 player 被击中 → 掉落回两星状态; all difficulties
   * since DECISIONS §111, 2026-08-04).
   *
   * Called from `bulletHitsTank` when a max-level player would otherwise take
   * a lethal hit. The top star is spent: the tank reverts to the next-lower
   * star level (2★), its stats are re-derived from the new profile, HP is
   * restored to full, and a brief `STAR_SHIELD_GRACE_MS` invulnerability is
   * granted so a coincident bullet in the same volley cannot instantly
   * re-kill the now-2★ tank. The player does NOT lose a life. Both the live
   * `tank.level` and `world.playerLevel` are kept in sync (the canonical
   * source for base-damage derivation).
   *
   * Demotion semantics: always `maximumLevel - 1` (2★) — i.e. below the
   * shield threshold — NOT "current level − 1". In classic (level cap 3)
   * that is exactly "lose one star". In pool modes (levels accumulate
   * unboundedly) a 4★+ player therefore loses more than one star in a single
   * spend, but the shield can NEVER chain (a demoted player is below the
   * threshold), preserving the classic single-spend privilege.
   *
   * `bullet`（2026-10-01 aim-dodge-levers）：星盾消耗也是一次「被击中」，
   * `player_hit.bulletId` 需要携带者归因（`hurtWeight` 结算）——旧签名拿不到弹，
   * 星盾承伤会静默漏记（仅此一处调用点）。
   */
  private spendStarShield(tank: Tank, bullet: Bullet): void {
    const w = this.d.world
    // B2：星盾消耗是「挨打」（HP 回满 ⇒ 净伤害 0），但观测必须看得见这次命中；
    // 护盾 bounce（本函数之外）不记录（plan §4-B2 Bf2-3）。
    this.recordPlayerHit(tank, bullet)
    const newLevel = PLAYER_PROGRESSION.maximumLevel - 1 // 3★ → 2★
    tank.level = newLevel
    w.playerLevel = newLevel
    const stats = profileToStats(resolveProfile('player', newLevel), 'player', newLevel, w.rules)
    tank.speed = stats.speed * (w.rules.speedJitter ? rollSpeedJitter(w.rng) : 1)
    tank.bulletSpeed = stats.bulletSpeed
    tank.bulletPower = stats.bulletPower
    tank.fireCooldown = stats.fireCooldown
    tank.maxHp = stats.maxHp
    tank.hp = stats.maxHp
    tank.profile = resolveProfile('player', newLevel)
    // Functional star ladder (classic): perks are cumulative (a 2★ tank keeps
    // the fast bullet earned at 1★), so query across every level ≤ current.
    if (w.rules.starModel === 'functional') {
      if (hasStarPerk(w.rules, newLevel, 'fastBullet')) {
        tank.bulletSpeed = stats.bulletSpeed * w.rules.fastBulletMult
      }
      if (hasStarPerk(w.rules, newLevel, 'steelPierce')) {
        tank.bulletPower = 2
      }
    }
    // Brief grace: the shield was just spent, so a same-volley bullet can't
    // immediately re-kill the demoted 2★ player.
    tank.shieldTimer = STAR_SHIELD_GRACE_MS
    w.pushEvent({ type: 'player_hit', bulletId: bullet.id, bulletOwnerId: bullet.ownerId })
  }

  /**
   * B2 `lastHit*` 写入（只读观测，不改玩法）。
   *
   * 方向口径 = **弹的飞行方向**（弹朝左飞 ⇒ 攻击者在玩家右侧）；不在此处取反，
   * 取反会让「翻符号」类改动无处可查（plan §4-B2 Bf2-2）。
   * 同拍多来源：`lastHitFrame` 变化时重置 max=0，只有更大的 `bullet.damage` 才覆盖方向
   * ⇒ 「最大伤害发」赢，而不是最后一发赢（Bf6）。
   */
  private recordPlayerHit(tank: Tank, bullet: Bullet): void {
    if (!tank.isPlayer) return
    const w = this.d.world
    if (w.frame !== tank.lastHitFrame) {
      tank.lastHitFrame = w.frame
      tank.lastHitDamage = 0
      tank.lastHitDir = bullet.dir
    }
    if (bullet.damage > (tank.lastHitDamage ?? 0)) {
      tank.lastHitDir = bullet.dir
      tank.lastHitDamage = bullet.damage
    }
  }

  private bulletHitsBullet(bullet: Bullet): boolean {
    const w = this.d.world
    const bullets = w.bullets
    for (let i = 0; i < bullets.length; i++) {
      const other = bullets[i]
      if (other === bullet || !other.alive) continue
      // Bullets cancel only across opposing sides (player/ally vs enemy).
      const bulletEnemy = bullet.allegiance === 'enemy'
      const otherEnemy = other.allegiance === 'enemy'
      if (bulletEnemy === otherEnemy) continue
      if (aabb(bullet.x, bullet.y, bullet.w, bullet.h, other.x, other.y, other.w, other.h)) {
        // additive 只读观测（aim-dodge-levers `aimIgnited` 归因口）；不进 gameplay。
        w.pushEvent({ type: 'bullet_cancelled', aId: bullet.id, bId: other.id })
        other.alive = false
        w._needsCleanup = true
        this.d.effects.createExplosion((bullet.x + other.x) / 2, (bullet.y + other.y) / 2, 'small')
        return true
      }
    }
    return false
  }
}

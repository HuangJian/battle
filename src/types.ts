import type { Direction } from './constants'
import type { AIState } from './ai/types'

// ============================================================
// Core Types
// ============================================================

export type GameState =
  'menu' | 'playing' | 'paused' | 'stageclear' | 'gameover' | 'victory' | 'recovery'

export type TerrainType = 'empty' | 'brick' | 'steel' | 'water' | 'forest' | 'ice' | 'base'

export type TankKind = 'player' | 'basic' | 'fast' | 'power' | 'armor'

export type PowerUpType =
  | 'star'
  | 'bomb'
  | 'shield'
  | 'freeze'
  | 'tank'
  | 'fence'
  | 'boat'
  // --- Super power-ups (强力道具, DECISIONS.md §31) ---
  // Picked up into an inventory (accumulated), not applied instantly.
  | 'guard' // 天降神兵 — summon a base guard (Phase 2: spawn + ally AI + faction)
  | 'frenzy' // 狂暴宣泄 — active F6 barrage (Phase 1)
  | 'sacrifice' // 同归于尽 — passive AoE on losing a life (Phase 1)
  | 'rewind' // 时光宝盒 — active F7 rewind to recent snapshot (new-powerups-plan §4.3)
  // --- Normal power-ups (new-powerups-plan §4) ---
  | 'repair' // 维修 — restore player HP to max (§4.1)
  | 'emp' // 电磁静默 — silence enemy fire (§4.2)
  | 'decoy' // 诱饵 — spawn a fake player that draws enemy fire (§4.4)
  | 'mine' // 地雷 — place a mine at player position (§4.5)

/**
 * Mine entity — a stationary explosive placed by the player.
 * Lives on World.mines[] and is cloned/restored by WorldSerializer.
 * armTimer > 0 means the mine is still arming (no detonation yet).
 */
export interface Mine {
  id: number
  x: number
  y: number
  w: number
  h: number
  /** Arming delay (ms). Mine does not detonate while armTimer > 0.
   *  Set to MINE_ARM_MS on creation; decremented in updatePlaying. */
  armTimer: number
  alive: boolean
}

export interface Vec2 {
  x: number
  y: number
}

// ============================================================
// Entities
// ============================================================

export interface Entity {
  id: number
  x: number
  y: number
  w: number
  h: number
  dir: Direction
  alive: boolean
}

/**
 * Combat Capability System — the six universal dimensions every tank owns.
 *
 * Each value is an abstract 0..100 score (50 = baseline). Concrete gameplay
 * numbers (speed, HP, cooldown, …) are *derived* from these via
 * `profileToStats` in `config/combat.ts` — the engine never hardcodes per-tank
 * stats, so a new tank type is just a profile (data), not a code branch.
 */
export interface CombatProfile {
  /** Projectile destructive power → bullet damage / wall & armor damage. */
  firepower: number
  /** Bullet travel speed → hit probability / reaction difficulty. */
  projectileSpeed: number
  /** Shooting effectiveness → fire cadence & fire-control (ties to AI). */
  fireControl: number
  /** Overall movement capability → speed / maneuverability. */
  mobility: number
  /** Tank durability → maximum HP. */
  armor: number
  /** Reserved extension attribute (shield / regen / stealth / …), v1.0 unused. */
  special: number
}

/** One of the six capability dimensions. */
export type CombatDimension = keyof CombatProfile

/** Concrete gameplay stats derived from a CombatProfile. */
export interface TankStats {
  speed: number
  bulletSpeed: number
  /** 1 = normal bullet, 2 = can destroy steel (player-only, level-gated). */
  bulletPower: number
  /** Maximum HP ("HP 值"). Derived from `armor` via HP_SCALE. */
  maxHp: number
  /** Per-shot damage ("火力强度值"). Derived from `firepower` via DAMAGE_SCALE. */
  damage: number
  /** True only for the player at/above STEEL_PIERCE_PLAYER_LEVEL. */
  canPierceSteel: boolean
  fireCooldown: number
}

export interface Tank extends Entity {
  kind: TankKind
  speed: number
  hp: number
  maxHp: number
  /** Damage dealt per bullet (derived from firepower, kept for terrain/legacy refs). */
  bulletPower: number
  /** Per-shot damage dealt to tanks ("火力强度值"). */
  damage: number
  /** Bullet travel speed (derived from projectileSpeed). */
  bulletSpeed: number
  /** Base (no-jitter) fire interval in ms, derived from the fire-rate standard. */
  fireCooldown: number
  /**
   * The *actual* cooldown (ms) the tank must wait before its NEXT shot. It is
   * the base interval (`fireCooldown`) multiplied by a per-fire jitter in
   * random(0.95, 1.05), frozen at fire time (see `nextFireIntervalMs` in
   * config/fire-rate.ts). Stored on the tank — not recomputed per tick — so the
   * jitter stays deterministic/snapshot-safe and the gate is stable.
   */
  nextFireInterval: number
  /**
   * Monotonic count of shots this tank has fired (per-World, reset at spawn).
   * Used as the deterministic seed for the per-fire jitter so the jitter does
   * NOT depend on the global `genId` counter (which is NOT reset between
   * Worlds) — keeping firing timing reproducible across runs / snapshots.
   */
  fireCount: number
  lastFire: number
  moving: boolean
  /**
   * Per-tick velocity (px/tick) for the ice momentum / slide model.
   * Movement stays strictly axis-locked (only one of vx/vy is ever non-zero
   * at a time — see Simulation.updateMovement), so the off-axis coordinate
   * always stays grid-aligned and the whole collision system is unaffected.
   * On normal ground velocity snaps instantly to the desired value; on ice it
   * eases toward it (acceleration) and keeps gliding after input is released
   * (low deceleration) — that glide is what makes ice feel slippery.
   */
  vx: number
  vy: number
  spawnTimer: number // >0 means still spawning (invulnerable, not active)
  // Player-specific
  level?: number
  shieldTimer?: number
  boatTimer?: number // amphibious boat power-up timer
  isPlayer?: boolean
  // Combat Capability System — every tank owns a profile (immutable config).
  profile: CombatProfile
  // Enemy-specific
  flashTimer?: number // armor tank flashing
  hitCount?: number // number of non-lethal hits taken (drives hit-state overlay)
  aiState?: AIState
  bonus?: boolean // drops a power-up when destroyed
  // --- Faction (third-faction ally, DECISIONS.md §31 Phase 2) ---
  /** Combat allegiance. Drives bullet friendly-fire rules and AI targeting.
   *  `player` + `ally` are on the same team (no friendly fire between them);
   *  `enemy` is hostile to both. `isPlayer` is derived (= allegiance==='player'). */
  allegiance: 'player' | 'enemy' | 'ally'
  /** True for the balance "accompanying enemy" spawned by 天降神兵. Excluded
   *  from the per-stage 20-enemy cap (MAX_ENEMIES_ALIVE) and from
   *  `enemiesRemaining` (stage-clear count); still counts killCount/score. */
  isExtra?: boolean
  /** Absolute world.frame at which an allied guard auto-expires (2-min
   *  lifespan). Undefined for non-guard tanks. */
  guardExpireFrame?: number
  /** True for a Decoy tank (诱饵). Decoys move toward enemies but never fire.
   *  Lives on the World via allies[].isDecoy for snapshot safety. */
  isDecoy?: boolean
  /** Absolute `world.frame` when this enemy's gun last pointed east/west.
   *  Input of the Rule-AI bottom-row threat rule c5 (`bottomRowLaneThreat`):
   *  a bottom-row enemy that pointed along the row in the last
   *  `BOTTOM_ROW_RECENT_TICKS` ticks still counts as a base threat after it
   *  turns away. Written by SimulationEnemies only (One-Author); a plain
   *  number, so it is snapshot-safe via the generic tank clone. */
  lastHorizFrame?: number

  // --- Per-tank frenzy state (Lie-Back-Win-Mode Q9: God unaffected by human frenzy) ---
  /** Active 狂暴宣泄 barrage ms remaining (0 = inactive). Only used by human player tanks. */
  frenzyTimer?: number
  /** Shells left to fire this barrage. */
  frenzyShotsLeft?: number
  /** Locked firing direction during the barrage. */
  frenzyDir?: Direction
  /** Ms between frenzy shells (= player fire interval / 5). */
  frenzyInterval?: number
  /** Ms timestamp of the last frenzy shell. */
  frenzyLastFire?: number

  // --- §86c: Turn cooldown (minimum turn period) ---
  /** The direction used for movement in the previous tick. Used by
   *  `updateMovement` to detect direction changes and enforce the minimum
   *  turn period (`turnCooldownMs` in rules). When the input/AI sets
   *  `tank.dir` to a new direction, `updateMovement` checks if enough time
   *  has passed since the last turn. If not, it reverts to `prevMoveDir`. */
  prevMoveDir?: Direction
  /** Absolute time (ms, derived from `world.frame * 1000/60`) of the last
   *  accepted direction change. NOT a frame number — it is wall-clock ms.
   *  Initialized to -9999 so the first turn is always allowed. */
  lastTurnMs?: number

  // --- B2 (plan/nn-capability-upgrade.plan.md §4-B2)：上一拍请求的动作 ---
  /** 上一拍输入**请求**的方向（不是被冷却/地形接受的朝向）。`null` = 无输入。
   *  由 `SimulationPlayer` 在应用输入的那一拍写入（在线/回放/BC 同源，§2.2）。 */
  lastActionDir?: Direction | null
  /** 上一拍请求是否为 turn-only（v6 hold 头）。旧输入恒 false。 */
  lastActionHold?: boolean
  /** 上一拍请求的开火语义：0 不射 / 1 先打再转 / 2 先转再打（旧输入 firing=true ⇒ 2）。 */
  lastActionFire?: 0 | 1 | 2

  // --- B2：最近一次「玩家承伤」的方向与时间（只读观测，进快照） ---
  /** 攻击源方向 = **弹的飞行方向**（弹朝左飞 ⇒ 攻击者在玩家右侧）。
   *  撞车类来源取 `(player − otherTank)` 的主轴方向（与弹同向口径）。
   *  护盾 bounce（不扣 HP、不耗星）不写。 */
  lastHitDir?: Direction
  /** 写入 `lastHitDir` 的 `world.frame`（同拍多来源取伤害最大者）。 */
  lastHitFrame?: number
  /** 同拍已记录的最大单发伤害（`lastHitFrame` 变化时重置 0）。 */
  lastHitDamage?: number
}

/**
 * (§2.6) Enemy-brain types live in `src/ai/types.ts`; re-exported here for
 * compatibility. `AIState` is imported above for `Tank.aiState`.
 */
export type { IntelligenceLevel, GoalType, CommanderDirective, AIState } from './ai/types'

export interface Bullet extends Entity {
  ownerId: number
  ownerKind: TankKind
  isPlayer: boolean
  /** Combat allegiance of the firing tank (mirrors Tank.allegiance). Drives
   *  the 3-way friendly-fire rule in Simulation.bulletHitsTank. */
  allegiance: 'player' | 'enemy' | 'ally'
  speed: number
  power: number // 1 = normal, 2 = destroys steel
  /** Per-shot damage dealt to tanks. */
  damage: number
}

export interface PowerUp {
  id: number
  type: PowerUpType
  x: number
  y: number
  w: number
  h: number
  alive: boolean
  blinkTimer: number
  /** Time since spawn (ms). Used for despawn timeout and countdown display. */
  lifeTimer: number
}

export interface Explosion {
  id: number
  x: number
  y: number
  size: number // radius
  timer: number
  maxTimer: number
  kind: 'small' | 'big'
}

export interface ScorePopup {
  id: number
  x: number
  y: number
  text: string
  timer: number
}

// ============================================================
// Tile Map
// ============================================================

export interface TileData {
  type: TerrainType
  /** For brick/steel: which sub-blocks are intact (4 quadrants) */
  quadrants: boolean[] // [TL, TR, BL, BR] — true = intact
}

// ============================================================
// Game Events
// ============================================================

export type GameEvent =
  | {
      type: 'tank_destroyed'
      tank: Tank
      by: 'player' | 'enemy'
      /** The tank id that fired the killing bullet (additive death-attribution
       *  metadata; undefined for non-bullet kills). Read-only observation —
       *  never feeds back into gameplay. Consumed by tools/sim forensics
       *  (killer-kind attribution). */
      byId?: number
    }
  | { type: 'bullet_fired'; bullet: Bullet }
  | {
      type: 'powerup_collected'
      powerUp: PowerUpType
      by: 'player'
      /** 被吃掉的道具 id（additive 只读观测，2026-12-14）。工具靠它区分「窗口内掉落的道具」
       *  与「接管时已在场的库存」——两者混在一个计数里会让拾取/掉落比失去同口径。 */
      id?: number
    }
  | { type: 'base_destroyed'; by: TankKind }
  | { type: 'stage_clear'; stage: number }
  /** Stage-clear duel bonus awarded: the winner's PlayerHud plays a 3s medal
   *  animation. Pure presentation signal (never feeds gameplay). */
  | { type: 'duel_bonus'; winner: 1 | 2; amount: number }
  /** 玩家被击中（致死命中，或 3★ 星盾消耗——两者都由本事件记一笔）。
   *  `bulletId` = additive 只读观测（携带者弹 id，2026-10-01 aim-dodge-levers
   *  `hurtWeight` 归因键）；非弹源（炸弹/地雷）不填。
   *  `bulletOwnerId` = 同上族 additive 只读观测（metrics v11 `postHitLaneTicks` 开窗键）：
   *  开火坦克 id **直抄**，不靠 registry 反查（state-init 交棒时已在飞的弹查不到 shooter）。 */
  | { type: 'player_hit'; bulletId?: number; bulletOwnerId?: number }
  /** 玩家被击伤（非致死；致死已由 `player_hit` 覆盖）。`bulletId`/`bulletOwnerId` 同 `player_hit`。 */
  | { type: 'player_damage'; damage: number; bulletId?: number; bulletOwnerId?: number }
  | {
      type: 'enemy_hit'
      damage: number
      /** 被命中敌车的 kind（additive **只读观测**字段，2026-09-15 Phase 0 逐敌种画像：
       *  分敌种命中/击杀 + 首命中目标 + killer-kind 归因）。与 `tank_destroyed.byId`
       *  同构：只被 tools/sim 取证消费，**永不回流 World gameplay**。 */
      targetKind: TankKind
      /** 受害车 id（additive 只读观测，2026-09-29 metrics v9 方位计数）。
       *  ⚠ **不要**在消费侧按 id 回查几何：致死命中在同一次 `sim.tick()` 内就被
       *  `removeDeadEntities` 压实出 `world.allTanks` ⇒ 回查落空（且非致死时也已是
       *  拍末态）。受害几何一律读下面的快照字段。 */
      targetId: number
      /** 受害车**命中时刻**快照（朝向 + 左上角坐标，与 `Tank` 同构）。
       *  为什么快照而不是回查：push 点在 `bulletHitsTank` 命中行，此处 `tank` 仍是
       *  命中那一拍的真值；同 tick 末 `killTank` + `removeDeadEntities` 之后对象就
       *  没了。三种几何（方位计数 / 目标格 / 朝向）都只认这一份快照。 */
      targetDir: Direction
      targetX: number
      targetY: number
      /** 命中弹的 id（additive 只读观测）：遥测侧以 `bullet_fired.bullet.id` 为同键，
       *  反查 shooter 的**开火时刻**中心格（弹在后续 tick 里已位移，命中时刻的弹坐标
       *  不能代推开火点）。查不到 ⇒ 该次命中记 `geoFallback`（见导出器）。 */
      bulletId: number
    }
  | { type: 'explosion'; x: number; y: number; kind: 'small' | 'big' }
  | {
      type: 'terrain_destroyed'
      col: number
      row: number
      by: TankKind
      /** 拆除弹 id（additive **只读观测**，2026-10-01 aim-dodge-levers
       *  `aimBricks` 归因）。⚠ 同一颗弹同一 tick 可推**多条**（`bulletHitsTerrain`
       *  的 2×2 扫射不 break）⇒ 消费侧必须**按弹去重**（settle-once）；
       *  多条事件都带同一 bulletId。非弹源不填。 */
      bulletId?: number
    }
  | {
      type: 'bullet_cancelled'
      /** 参与对消的两颗弹 id（顺序 = 处理顺序：a = 当前被处理的弹，b = 对侧弹）。
       *  additive 只读观测（2026-10-01 aim-dodge-levers：`aimIgnited` 的唯一归因口；
       *  替代旧几何近似）。 */
      aId: number
      bId: number
    }

// ============================================================
// Config Types
// ============================================================
//
// (§2.6) The config-layer data contracts moved to `src/config/types.ts`;
// re-exported here for compatibility.

export type { DifficultyConfig, StageData, ThemeColors, ThemeDefinition } from './config/types'

// ============================================================
// Settings
// ============================================================

/**
 * 游戏画质档位（三档）。单一来源的字符串联合类型 —— 规格表在
 * `src/config/quality.ts`，设置持久化在 `src/game/settings.ts`。
 *
 * - `hd`         高清：渲染 DPR 拉到设备物理比（上限 3），SVG 精灵按 Retina
 *                 密度预光栅化，保留全部装饰渲染，帧率不封顶。
 * - `balanced`   均衡：原「非性能模式」，DPR 上限 2，保留全部装饰渲染。
 * - `performance` 性能：原「性能模式」，DPR 锁 1 + pixelated 放大 + 渲染帧率
 *                 封顶，跳过纯装饰渲染（暗角/坦克投影）。
 */
export type QualityMode = 'hd' | 'balanced' | 'performance'

export interface GameSettings {
  volume: number
  difficulty: string
  theme: string
  screenScale: number
  /** 画质档位（高清 / 均衡 / 性能）。默认均衡。
   *  旧的布尔 `performanceMode` 会在 loadSettings 里迁移过来。 */
  quality: QualityMode
  keys: KeyBindings
}

export interface KeyBindings {
  up: string
  down: string
  left: string
  right: string
  fire: string
  pause: string
  /**
   * Reset-to-menu shortcut. Bound to a *modifier* combo (e.g. 'Alt+KeyR')
   * rather than a bare key so it can't be hit by accident mid-play. The Input
   * layer matches the full modifier+code spec, so a plain 'R' no longer fires.
   */
  reset: string
  /**
   * Manual-save (snapshot) shortcut. Bound to a *modifier* combo
   * ('Alt+KeyS' by default) so it can't be hit by accident and stays clear
   * of browser-reserved combos. It is also distinct from the bare 'KeyS' used
   * for menu navigation (the Input layer matches the full modifier+code spec).
   * See `reset` above for the rationale. (Snapshot Management Framework §3.)
   */
  snapshot: string
  /**
   * Theme-cycle shortcut. Also a modifier combo ('Alt+KeyT') — see `reset`
   * above for why non-combat shortcuts use modifiers. Free of browser-reserved
   * combos (unlike Ctrl+R / Ctrl+T, which collide with reload / new-tab).
   */
  theme: string
  /** Active super-item: summon base guard (天降神兵). Default F5. */
  guard: string
  /** Active super-item: frenzy barrage (狂暴宣泄). Default F6. */
  frenzy: string
  /** Active super-item: rewind to recent snapshot (时光宝盒). Default F7. */
  rewind: string
  /**
   * Fullscreen toggle shortcut. Bound to a modifier combo ('Alt+KeyF')
   * to avoid browser conflicts (Alt+F opens browser menus in some browsers).
   * See `reset` above for why non-combat shortcuts use modifiers.
   */
  fullscreen: string
}

// ============================================================
// Presentation Layer Types
// ============================================================
//
// (§2.6) The presentation-only types moved to `src/presentation/types.ts`;
// re-exported here for compatibility. The config-layer contracts moved to
// `src/config/types.ts` and are re-exported in the Config Types section above.

export type { VisualComponent, Particle, EmitterConfig, CameraState } from './presentation/types'

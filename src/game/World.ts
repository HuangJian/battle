import type {
  Tank,
  Bullet,
  PowerUp,
  PowerUpType,
  Mine,
  Explosion,
  ScorePopup,
  GameEvent,
  GameState,
  TankKind,
  DifficultyConfig,
  ThemeColors,
  StageData,
} from '../types'
import type { Direction } from '../constants'
import { TileMap } from './TileMap'
import { RNG } from '../utils/RNG'
import { findNearestFreeCell } from './GridQuery'
import { loadHighScore as loadPersistedHighScore, persistHighScore } from './settings'
import { computePlayer2SpawnCol, aabb } from '../utils/helpers'
import { STAGES, localizedStageName } from '../config/stages'
import { DIFFICULTIES } from '../config/difficulty'
import { THEMES, DEFAULT_THEME } from '../config/theme'
import { RULES, DEFAULT_RULES } from '../config/rules'
import type { GameplayRules } from '../config/rules'
import { COMMANDER_FLOOR } from '../ai/config'
import { BASE_MAX_HP, CLASSIC_BASE_MAX_HP } from '../config/base'
import { restoreWorld } from '../snapshot/WorldSerializer'
import type { WorldSnapshot } from '../snapshot/types'
import { EventBus } from './EventBus'
import { createUIState, type UIState } from './UIState'
import { createTank } from './TankFactory'
import {
  GRID,
  CELL,
  TANK,
  ENEMIES_PER_STAGE,
  START_LIVES,
  PLAYER_SPAWN,
  DEFAULT_P2_SPAWN,
  ENEMY_SPAWNS,
  RESPAWN_SHIELD_MS,
} from '../constants'

// Entity ids live in ./ids (process-global allocator + cross-process reserve).
// Re-exported here because every existing caller imports `genId` from World.
export { genId } from './ids'

/** Spawn queue entry */
export interface SpawnEntry {
  kind: TankKind
  bonus: boolean
  spawnIndex: number
}

/** Super power-ups that live in a per-player inventory (DECISIONS.md §31). */
export type SuperItemKind = 'guard' | 'frenzy' | 'sacrifice' | 'rewind'

/**
 * World — the complete runtime game state.
 * No hidden state outside this object.
 * Only Simulation may modify the World.
 */
export class World {
  // Terrain
  tileMap: TileMap

  // Entities
  player: Tank | null
  player2: Tank | null = null // Lie-Back-Win-Mode: Rule AI controlled second player
  tanks: Tank[] // enemy tanks
  allies: Tank[] // 天降神兵 allied guard tanks (third faction, DECISIONS.md §31 Phase 2)
  bullets: Bullet[]
  powerUps: PowerUp[]
  explosions: Explosion[]
  popups: ScorePopup[]
  /**
   * Power-up drops deferred because they were triggered by the FINAL enemy of
   * a stage (dropping them would have them wiped by the stage-clear
   * transition). Released on the first enemy kill of the following stage
   * (item-drop v1, DECISIONS.md §30). Stores the already-resolved type +
   * position so the buffered drop stays deterministic and snapshot-safe.
   */
  pendingDrops: { type: PowerUpType; x: number; y: number }[]

  // Stage info
  stageIndex: number
  spawnQueue: SpawnEntry[]
  enemiesSpawned: number
  enemiesRemaining: number
  /**
   * Total enemies for this stage (plan/God-AI-Curriculum §3 Gap A).
   * Defaults to `ENEMIES_PER_STAGE`; overridden by `StageData.enemyCount`.
   * Snapshotted so RecoverySystem restores the correct count.
   */
  enemiesTotal: number
  /**
   * Pixel-coordinate enemy spawn points for this stage (plan §3.5 影响 1).
   * Cached from `StageData.enemySpawns` at `loadStageData`; defaults to the
   * module-level `ENEMY_SPAWN_POINTS` derived from `ENEMY_SPAWNS`.
   */
  enemySpawnPoints: { x: number; y: number }[]
  /**
   * Player spawn point in sub-block coords for this stage (plan §3.5 影响 1).
   * Cached from `StageData.playerSpawn`; defaults to `PLAYER_SPAWN`.
   */
  playerSpawnPoint: { col: number; row: number }
  /**
   * Round-robin cursor over the enemy spawn points. Lives on the World (not
   * the Simulation) because it affects gameplay — a rewound World must
   * reproduce the exact same spawn positions (AGENTS §2.2, §2.3).
   */
  spawnPointIndex: number

  // Game state
  state: GameState
  score: number
  score2: number // Lie-Back-Win-Mode: Rule AI score (Q1: separate scoring)
  /**
   * Parallel P1 score read ONLY by the `dropOnScoreMilestone` drop rule.
   * Mirrors every point that historically landed in `score` — including
   * bomb / mine area-effect points that are hidden from the visible pool —
   * so the drop economy (and deterministic trajectories) stay frozen.
   */
  dropMilestoneScore: number
  lives: number
  lives2: number // Lie-Back-Win-Mode: Rule AI lives
  playerLevel: number
  playerLevel2: number // Lie-Back-Win-Mode: Rule AI star level
  highScore: number
  /** Enemies destroyed by the player this run (snapshot metadata). */
  killCount: number
  /**
   * Per-player stage kill counts (P1 / P2). Reset on every stage load and
   * compared at stage clear: the higher count earns the duel bonus
   * (`STAGE_KILL_DUEL_BONUS`) in its own score pool. Snapshot-safe.
   */
  killCountP1: number
  killCountP2: number
  /**
   * Stage-clear duel bonus waiting for its medal animation before landing in
   * the winner's pool. Set at stage clear, consumed by `settleDuelBonus()`
   * when the HUD medal finishes. Snapshot-safe.
   */
  pendingDuelBonus: { winner: 1 | 2; amount: number } | null

  /**
   * Kinds of the enemies each player killed THIS stage, in kill order.
   * Drives the per-panel icon strip; bomb / mine kills are excluded.
   * Snapshot-safe.
   */
  stageKillsP1: TankKind[]
  stageKillsP2: TankKind[]
  /** Total gameplay time this run (ms) — advanced only while playing. */
  playTimeMs: number

  // Timers
  freezeTimer: number // enemy freeze countdown (ms)
  stageClearTimer: number // transition timer
  gameOverTimer: number
  spawnTimer: number // delay between spawns
  /** Post-victory bonus collection window (ms) — counts down while the player
   *  grabs any power-ups left after the last enemy is destroyed. 0 = inactive. */
  pickupWindowTimer: number
  /** True once the bonus window has begun for the current stage (so it only
   *  starts once, even though checkConditions runs every frame). */
  pickupWindowEntered: boolean

  // Config
  difficulty: DifficultyConfig
  theme: ThemeColors
  themeKey: string
  difficultyKey: string
  /** Active gameplay-rules profile (MANIFEST §2.2: lives on the World, never a
   *  module global). Set in `startGame` from `RULES[difficultyKey]`. Survives
   *  snapshot rewind because `restoreWorld` never touches it (plan §1). */
  rules: GameplayRules
  /**
   * Menu & recovery-overlay UI navigation state (§1.3 Phase A). Grouped so
   * gameplay state and menu navigation state stay visibly separated; written
   * by Game-layer controllers, read by presentation. Never serialized.
   */
  ui: UIState
  rng: RNG
  /** RNG seed of the current run — `Date.now()` at construction, re-rolled by
   *  `rerollSeed()` whenever the UI starts a fresh run (menu NEW GAME /
   *  recovery Restart Without Loading). Surfaces as the replay filename seed. */
  seed: number

  // Events (consumed by renderer/audio/stats) — double-buffered bus (§1.3
  // Phase E); pushEvent/consumeEvents below are the World's stable façade.
  // Field-initialized so it exists before any constructor-body call
  // (previewStage clears it).
  events: EventBus = new EventBus()

  // Cached allTanks view keyed by an entity-version counter + array identity/lengths/last ids.
  // 正式写入口（push / removeDeadEntities）递增 _entityVersion；测试直接改写同长度数组时
  // 由长度与末元素 id 兜底检测，避免假命中。
  _entityVersion = 0
  private _allTanksView: {
    cache: Tank[]
    player: Tank | null
    player2: Tank | null
    tanks: Tank[]
    allies: Tank[]
    version: number
    tanksLen: number
    alliesLen: number
    tankHead: Tank | null
    tankTail: Tank | null
    allyHead: Tank | null
    allyTail: Tank | null
  } | null = null

  /**
   * (perf §67) Dirty flag for `removeDeadEntities`. Set to true whenever any
   * entity becomes dead (alive=false) or an explosion/popup timer reaches 0.
   * When false at the start of `removeDeadEntities`, the entire 6-array
   * compaction pass is skipped — most ticks have no deaths, so this saves
   * ~30-60 property probes per tick across tanks/allies/bullets/powerUps/
   * explosions/popups. Reset to false at the end of the compaction. Initially
   * true so the first tick after construction/load always processes.
   */
  _needsCleanup = true

  /**
   * (perf §68 Round 9) Dirty flag for `updateMines`. Set to true whenever a
   * mine is added (placeMine) or an armed mine is removed (detonation /
   * compaction). When false, `updateMines` skips the entire mines scan,
   * including the per-mine arm-timer decrement and the per-mine × per-tank
   * AABB collision check. classic mode rarely uses mines, so this saves the
   * per-tick loop overhead on the vast majority of ticks. The flag is
   * intentionally kept TRUE while any mine is arming (armTimer > 0): even
   * though arming doesn't need a collision check yet, the armTimer must keep
   * decrementing, so we keep the loop running. Only when ALL mines have
   * either detonated or been removed (mines.length === 0) does the flag
   * go false. Initially false (no mines at stage start).
   */
  _hasActiveMines = false

  // Animation frame counter
  frame: number

  /**
   * Monotonic per-world counter incremented each time a bullet is fired. It is
   * the deterministic seed for per-bullet speed jitter (see config/speed.ts
   * `bulletSpeedJitter`) so cosmetic variation never depends on the
   * module-level `genId()` counter (which is NOT reset between Worlds and would
   * break cross-run determinism) nor on the AI's world-RNG stream. Snapshotted
   * by WorldSerializer so recovery restores a consistent jitter sequence.
   */
  bulletSeq: number

  // --- 开火口径诊断（2026-12-10）：只在引擎内部计数，不进快照 ---
  /** 玩家想过开火的拍数（`tryFire` 被调用）。 */
  fireAttempts = 0
  /** 其中被冷却挡掉的。 */
  fireBlockedCooldown = 0
  /** 其中因为「本拍换向被拒」被取消的（玩家专属）。 */
  fireBlockedTurn = 0
  /** 其中被弹数上限挡掉的。 */
  fireBlockedCap = 0
  /** 真正打出子弹的。 */
  fireDone = 0

  /**
   * Per-World monotonic birth-order counter. Incremented in createTank for
   * every enemy tank; the value is stamped onto `aiState.spawnSeq`. Command
   * authority is `argmax(spawnSeq)` over alive commander-tier tanks, so this
   * must be a *per-World* counter (NOT genId(), which is not reset between
   * Worlds). Monotonic — not reset per stage (plan §7). Snapshotted.
   */
  spawnSeqCounter: number

  /**
   * The tank currently holding command authority (highest-spawnSeq alive
   * commander-tier tank), or null when none is alive. Recomputed once per
   * tick by Simulation (before ai.update) — the AI layer only reads it.
   */
  activeCommanderId: number | null

  /**
   * Per-stage remaining Commander *spawn attempts* (the floor guarantee,
   * plan §5.1 [D9]). Decremented on every Commander roll (incl.
   * cap-downgraded ones) so the floor is always satisfiable. Initialized
   * from the difficulty floor in `loadStage`.
   */
  commanderQuotaRemaining: number

  /**
   * Monotonic counter incremented on every active-Commander broadcast.
   * Each directive carries this seq; receiving tanks re-roll compliance only
   * when it changes (plan §2.2 [D7]). Snapshotted.
   */
  directiveSeqCounter: number

  // Base (eagle) hit points (2026-07-27): ONE fixed HP (BASE_MAX_HP) on every
  // difficulty; damage per bullet equals the shooter's firepower value.
  baseHp: number
  baseMaxHp: number

  // --- Lie-Back-Win-Mode: cooperative mode state ---
  /** Whether cooperative mode is active (Rule AI as P2). */
  coop: boolean
  /** 督战 (supervise) mode: Rule AI fights as PLAYER1, no human input at all. */
  spectate: boolean
  /** 督战双玩家模式: both P1 and P2 controlled by Rule AI, no human input. */
  spectateDual: boolean
  /** P2 spawn point in sub-block coords (经典位 col 16, row 24). */
  player2SpawnPoint: { col: number; row: number }

  // --- Super power-up inventory & frenzy state (DECISIONS.md §31) ---
  // Accumulated counts from picking up super power-ups (强力道具).
  guardStock: number // 天降神兵 — Phase 2 summons a base guard
  frenzyStock: number // 狂暴宣泄 — active F6 barrage
  sacrificeStock: number // 同归于尽 — passive AoE on losing a life
  // Active 狂暴宣泄 barrage runtime. Snapshot-safe so a rewind mid-barrage
  // (and the enemy-kill that may trigger it) is faithful.
  // 栅栏道具 (fence): the frame at which the temporary steel ring around the
  // base reverts to brick. undefined = no active fence. Snapshot-safe.
  fenceExpireFrame?: number
  /**
   * §2026-11-18-fence-ownership 栅栏归属：本道具**自己铺下**的环格（`row * GRID + col`）。
   *
   * `updateFence` 到期时只回滚这个集合，绝不回滚「环上所有 steel」——否则
   * 环本来就是永久钢的关卡（`classic35-safe-base`）会被拾一次 fence 就永久
   * 降级成砖，基地此后可被普通敌弹打穿（`reports/safe-base-fence-ring-20261118.md`：
   * it230@3 命 700 局里 15.6% 的局中招，环破局基地被毁 52.3%，全池胜率被吃掉 8.1pp）。
   *
   * **不入 tickHash**：它是「谁铺的」这一创作侧元数据，任何分歧都会在到期那一拍
   * 体现为地形网格分歧（地形已在 hash 内），加进来只会让全部历史 hash 失效而无检测增益。
   * 快照字段（rewind 到 fence 生效中途必须回滚同一批格）。
   */
  fenceCells: number[] = []
  /**
   * 旧快照兼容（只在 `restoreWorld` 里派生，不入快照）：老存档没有 `fenceCells`，
   * 只能用老语义（到期回滚环上所有 steel）。见 `WorldSerializer.restoreWorld`。
   */
  fenceRevertAll = false

  // --- obs v3 sN4 / reward stuckTicks（dsf A4 同源，判定 = stuck-detect.ts）---
  /** 连续停滞 tick 数：中心 cell 不变且本 tick 未命中敌车 ⇒ +1，否则清零。
   *  由 Simulation.updatePlaying 末尾固定调用点维护（§2.1 唯一写者）；快照字段。 */
  stuckTicks = 0
  /** 上一 tick 的玩家中心 cell——stuck 判定的跨 tick 输入；快照字段。 */
  prevStuckCell: { col: number; row: number } | null = null
  /** 本 tick 玩家命中敌车标记：SimulationCombat push `enemy_hit` 时置位，
   *  updatePlaying 末尾 stuck 判定消费后清零。intra-tick 瞬态——快照边界恒 false，
   *  不入快照（stuckTicks/prevStuckCell 才是跨 tick 状态）。 */
  playerHitEnemyThisTick = false

  // --- New power-ups (new-powerups-plan.md) ---
  /** EMP timer: when > 0, all enemy tanks are silenced (can move but not fire). */
  empTimer: number
  /** Rewind stock: number of 时光宝盒 items in inventory. */
  rewindStock: number
  /**
   * P2's OWN super-item inventory (Lie-Back-Win / dual supervise). The four
   * `*Stock` fields above are P1's. Each player uses their own first; a
   * partner holding MORE than 3 may share one unit with an empty partner.
   */
  guardStock2: number
  frenzyStock2: number
  sacrificeStock2: number
  rewindStock2: number
  /** Signal flag: set by Simulation.activateRewind, consumed by Game.ts to
   *  trigger RecoveryController.beginManualRewind(). Cleared by Game.ts.
   *  Lives on the World (no hidden state outside it — AGENTS §2.2). */
  rewindPending: boolean
  /** Active mines placed by the player. Snapshot-safe. */
  mines: Mine[]

  // (Recovery overlay UI cursor/countdown/fade live in `ui` — §1.3 Phase A.)

  constructor() {
    this.tileMap = new TileMap()
    this.player = null
    this.tanks = []
    this.allies = []
    this.bullets = []
    this.powerUps = []
    this.explosions = []
    this.popups = []
    this.pendingDrops = []
    this.stageIndex = 0
    this.spawnQueue = []
    this.enemiesSpawned = 0
    this.enemiesRemaining = 0
    this.enemiesTotal = ENEMIES_PER_STAGE
    this.enemySpawnPoints = ENEMY_SPAWNS.map((s) => ({ x: s.col * CELL, y: s.row * CELL }))
    this.playerSpawnPoint = { ...PLAYER_SPAWN }
    this.spawnPointIndex = 0
    this.state = 'menu'
    this.score = 0
    this.score2 = 0
    this.dropMilestoneScore = 0
    this.lives = START_LIVES
    this.lives2 = 0
    this.playerLevel = 0
    this.playerLevel2 = 0
    this.killCount = 0
    this.killCountP1 = 0
    this.killCountP2 = 0
    this.stageKillsP1 = []
    this.stageKillsP2 = []
    this.pendingDuelBonus = null
    this.playTimeMs = 0
    this.highScore = this.loadHighScore()
    this.freezeTimer = 0
    this.stageClearTimer = 0
    this.gameOverTimer = 0
    this.spawnTimer = 0
    this.pickupWindowTimer = 0
    this.pickupWindowEntered = false
    this.difficulty = DIFFICULTIES['classic']
    this.difficultyKey = 'classic'
    // Before startGame() is called there is no real game; use the modern
    // DEFAULT_RULES so a pre-game World (and the menu preview) behaves like
    // every modern difficulty. startGame() re-derives `rules` from the chosen
    // difficulty — including the faithful classic profile.
    this.rules = DEFAULT_RULES
    this.theme = THEMES[DEFAULT_THEME]
    this.themeKey = DEFAULT_THEME
    this.ui = createUIState()
    // Show the selected stage's layout behind the start menu from the outset.
    this.previewStage(this.ui.selectedStage)
    this.seed = Date.now()
    this.rng = new RNG(this.seed)
    this.frame = 0
    this.bulletSeq = 0
    this.spawnSeqCounter = 0
    this.activeCommanderId = null
    this.commanderQuotaRemaining = 0
    this.directiveSeqCounter = 0
    this.baseHp = 1
    this.baseMaxHp = 1
    this.coop = false
    this.spectate = false
    this.spectateDual = false
    this.player2SpawnPoint = { ...DEFAULT_P2_SPAWN }
    // Super power-up inventory & frenzy (DECISIONS.md §31)
    this.guardStock = 0
    this.frenzyStock = 0
    this.sacrificeStock = 0
    this.fenceExpireFrame = undefined
    this.fenceCells = []
    this.fenceRevertAll = false
    this.empTimer = 0
    this.rewindStock = 0
    // P2's own super inventory starts empty too.
    this.guardStock2 = 0
    this.frenzyStock2 = 0
    this.sacrificeStock2 = 0
    this.rewindStock2 = 0
    this.rewindPending = false
    this.mines = []
  }

  // ---- Lifecycle ----

  /**
   * Menu-time difficulty selection (menu rows, dropdowns, saved-settings
   * bootstrap). Single write path for `difficultyKey`/`difficulty` outside an
   * actual game start — previously hand-rolled at five sites (One-Author, §1.4).
   */
  selectDifficulty(key: string): void {
    this.difficultyKey = key
    this.difficulty = DIFFICULTIES[key] ?? DIFFICULTIES['classic']
  }

  /** Menu-time theme selection — single write path for `themeKey`/`theme`. */
  selectTheme(key: string): void {
    this.themeKey = key
    this.theme = THEMES[key] ?? THEMES[DEFAULT_THEME]
  }

  /**
   * Tear the current game down and return to the start menu: clears all
   * entities and mode flags, resets recovery overlay state, zeroes P2 score.
   * The single sanctioned lifecycle transition back to 'menu' — Game's
   * resetToMenu() handles only its own presentation/input concerns around
   * this call. (Mirrors startGame/loadStage: lifecycle transitions are World
   * methods; per-tick gameplay mutation stays Simulation-only.)
   */
  resetToMenu(): void {
    this.state = 'menu'
    this.player = null
    this.tanks = []
    this.bullets = []
    this.powerUps = []
    this.explosions = []
    this.popups = []
    this.spawnQueue = []
    this.ui.recoveryCountdown = 0
    this.ui.recoveryFading = false
    // Lie-Back-Win-Mode: clean up coop state on return to menu.
    this.coop = false
    this.disablePlayer2()
    this.score2 = 0
    // 督战 (supervise) mode: clean up spectate state too.
    this.spectate = false
    this.spectateDual = false
    // 后台演示（attract）让位：真实游戏 / 菜单流程接管前台。
    this.ui.attract = false
  }

  /**
   * Roll a fresh seed and restart the RNG stream from it. The UI's run-start
   * paths (menu NEW GAME, recovery Restart Without Loading) call this before
   * `startGame()` so every run gets its own random stream instead of
   * inheriting the page-load seed for the whole session.
   *
   * Deliberately NOT part of `startGame()`: headless harnesses seed
   * `world.rng` themselves before `startGame` and must stay reproducible.
   * `now` is injectable for deterministic tests (SnapshotManager /
   * ReplayManager precedence); mixing the previous seed keeps back-to-back
   * rolls in the same millisecond distinct.
   */
  rerollSeed(now: number = Date.now()): void {
    this.seed = (now ^ Math.imul(this.seed | 0, 0x9e3779b1)) >>> 0
    this.rng.reseed(this.seed)
  }

  startGame(difficultyKey: string, themeKey: string, startStage = 0): void {
    this.difficultyKey = difficultyKey
    this.rules = RULES[difficultyKey] ?? DEFAULT_RULES
    this.themeKey = themeKey
    this.difficulty = DIFFICULTIES[difficultyKey] ?? DIFFICULTIES['classic']
    this.theme = THEMES[themeKey] ?? THEMES[DEFAULT_THEME]
    this.score = 0
    this.score2 = 0
    this.dropMilestoneScore = 0
    this.lives = this.difficulty.startLives
    this.lives2 = 0
    this.playerLevel = this.difficulty.playerStartLevel
    // Symmetry with playerLevel: P2 (Rule AI / 督战双玩家) must start at the SAME
    // star level as P1, otherwise it spawns with no star aura while P1 shows
    // playerStartLevel stars. Mid-game enable paths (Simulation coop /
    // spectateDual toggles) already set playerLevel2 = playerStartLevel before
    // spawning P2, so this just makes the initial run-start consistent with them.
    this.playerLevel2 = this.difficulty.playerStartLevel
    this.killCount = 0
    // Per-stage duel counters are reset in loadStageData (called below).
    this.playTimeMs = 0
    this.coop = false
    this.spectate = false
    this.spectateDual = false
    // Fresh run: clear any deferred drops left over from a previous game
    // (e.g. a buffered drop from the final stage of a won run).
    this.pendingDrops = []
    // Fresh run: reset super power-up inventory & frenzy state (§31).
    this.guardStock = 0
    this.frenzyStock = 0
    this.sacrificeStock = 0
    // P2's own inventory too.
    this.guardStock2 = 0
    this.frenzyStock2 = 0
    this.sacrificeStock2 = 0
    this.rewindStock2 = 0
    this.loadStage(startStage)
  }

  loadStage(index: number): void {
    const stage = STAGES[index]
    if (!stage) {
      this.state = 'victory'
      this.pushEvent({ type: 'stage_clear', stage: this.stageIndex })
      return
    }
    this.loadStageData(stage, index)
  }

  /**
   * Load an arbitrary `StageData` into the World (plan/Automated-Level-Design
   * §3.5 / Phase 0.3). This is the entry point for headless simulation of
   * generated or custom stages — it accepts any `StageData` (not just one from
   * the `STAGES` config array) and performs the exact same setup as
   * `loadStage(index)`: terrain load, entity reset, spawn-queue build, player
   * spawn, and state transition to `'playing'`.
   *
   * The `index` parameter defaults to 0 and is used only for scoring formulas
   * (`killScore` / `stageClearScore` scale with stage index). Generated stages
   * use index 0 so their scoring matches stage 1 — the simulation runner cares
   * about pass/fail, not score magnitude.
   */
  loadStageData(stage: StageData, index = 0): void {
    this.tileMap.loadStage(stage)
    this.tanks = []
    this.allies = []
    this.bullets = []
    this.powerUps = []
    this.explosions = []
    this.popups = []

    this.stageIndex = index
    this.enemiesSpawned = 0
    // Edge guard: if a snapshot restore landed mid-animation, the pending
    // bonus' medal is gone — pay it out now instead of dropping it.
    this.settleDuelBonus()
    // Per-stage duel counters: fresh comparison for the new stage.
    this.killCountP1 = 0
    this.killCountP2 = 0
    this.stageKillsP1 = []
    this.stageKillsP2 = []
    // Gap A (plan/God-AI-Curriculum §3): respect per-stage enemy count.
    this.enemiesTotal = stage.enemyCount ?? ENEMIES_PER_STAGE
    this.enemiesRemaining = this.enemiesTotal
    // 影响 1 (plan §3.5): respect per-stage spawn-point overrides.
    this.enemySpawnPoints =
      stage.enemySpawns && stage.enemySpawns.length > 0
        ? stage.enemySpawns.map((s) => ({ x: s.col * CELL, y: s.row * CELL }))
        : ENEMY_SPAWNS.map((s) => ({ x: s.col * CELL, y: s.row * CELL }))
    this.playerSpawnPoint = stage.playerSpawn ?? PLAYER_SPAWN
    this.spawnPointIndex = 0
    // Commander floor quota for this stage (plan §5.1 [D9]). Relax 1 /
    // Hard 2 / Chaos 4 / Classic 0. Decremented per Commander roll in
    // Simulation.updateSpawning; never reset per stage beyond this point.
    this.commanderQuotaRemaining = COMMANDER_FLOOR[this.difficultyKey] ?? 0
    // Base (eagle) HP resets to full for the (re)loaded stage. Classic is
    // the authentic one-shot (HP 1); every other difficulty uses BASE_MAX_HP
    // (one fixed pool, hit by raw firepower).
    this.baseMaxHp = this.difficultyKey === 'classic' ? CLASSIC_BASE_MAX_HP : BASE_MAX_HP
    this.baseHp = this.baseMaxHp
    this.freezeTimer = 0
    this.stageClearTimer = 0
    this.gameOverTimer = 0
    this.spawnTimer = 0
    this.pickupWindowTimer = 0
    this.pickupWindowEntered = false
    this.fenceExpireFrame = undefined // fence is stage-scoped; never carries across stages
    this.fenceCells = [] // §2026-11-18-fence-ownership: ownership is stage-scoped too
    this.fenceRevertAll = false

    // Build spawn queue. The tier roll is intentionally NOT performed here:
    // it happens at spawn time in `Simulation.updateSpawning` so the RNG cost
    // is paid per-spawn (and is skipped entirely on difficulties whose
    // distribution is a single tier, e.g. 100%-none classic) instead of
    // consuming 20 RNG calls up front and shifting the whole downstream stream
    // (DECISIONS.md).
    this.spawnQueue = []
    const enemies = stage.enemies
    const r = this.rules
    const total = this.enemiesTotal
    for (let i = 0; i < total; i++) {
      const kind = enemies[i % enemies.length]
      // The bonus carrier flag is DATA, not a hardcoded cadence (MANIFEST §2.4).
      //  - classic (`fixed`): carriers are the stage's power-up enemies from
      //    `fixedDropKillIndices` (1-based spawn index) — the red-box enemies
      //    that drop when destroyed (faithful 1985 FC).
      //  - modern: every `bonusEnemyEveryNSpawns`-th spawned enemy is a carrier
      //    (the old `i % 4 === 3` cadence, now config-driven).
      const isCarrier =
        r.dropSchedule === 'fixed'
          ? r.fixedDropKillIndices.includes(i + 1)
          : r.bonusEnemyEveryNSpawns > 0 && (i + 1) % r.bonusEnemyEveryNSpawns === 0
      this.spawnQueue.push({
        kind,
        bonus: isCarrier,
        spawnIndex: i,
      })
    }

    // A player who is out of lives stays out across stage transitions.
    // `tanks` was just cleared above, so drop stale tank references first —
    // otherwise a dead player would still be observed as an alive tank.
    this.player = null
    this.player2 = null
    if (this.lives > 0) this.spawnPlayer()
    // Lie-Back-Win-Mode §3.8: recompute P2 spawn point from new stage's
    // playerSpawn and respawn player2 if coop (or dual supervise) is active
    // AND it still has lives left.
    if ((this.coop || this.spectateDual) && this.lives2 > 0) {
      const p1Col = this.playerSpawnPoint.col
      this.player2SpawnPoint = { col: computePlayer2SpawnCol(p1Col), row: 24 }
      this.spawnPlayer2()
    }
    this.state = 'playing'
  }

  /**
   * Load a stage's terrain into the tileMap for the start-screen preview.
   * Unlike loadStage, this does NOT spawn entities or change game state — it
   * only swaps the static layout so the battle field behind the menu shows the
   * selected stage's starting formation (and updates when the selection moves).
   * Any entities left behind by a snapshot preview are cleared so the field
   * shows only the selected stage's terrain (no stray tanks / bullets).
   */
  previewStage(index: number): void {
    const stage = STAGES[index]
    if (!stage) return
    this.tileMap.loadStage(stage)
    // Preview shows an intact base behind the menu (no damage overlay).
    this.baseMaxHp = this.difficultyKey === 'classic' ? CLASSIC_BASE_MAX_HP : BASE_MAX_HP
    this.baseHp = this.baseMaxHp
    this.player = null
    this.player2 = null
    this.tanks = []
    this.allies = []
    this.bullets = []
    this.powerUps = []
    this.explosions = []
    this.popups = []
    this.pendingDrops = []
    this.events.clear()
    this.stageIndex = index
    this.fenceExpireFrame = undefined
    this.fenceCells = []
    this.fenceRevertAll = false
  }

  /**
   * Load a saved snapshot into the world for the start-screen RESUME preview
   * only. The full battlefield (terrain + tanks + bullets + power-ups) is
   * restored so the canvas behind the menu renders exactly where the player
   * left off — but `state` is kept as 'menu' so no gameplay runs. Differs from
   * recover.beginLoad(), which also fades and counts down into 'playing'.
   */
  previewSnapshot(snap: WorldSnapshot): void {
    restoreWorld(this, snap)
    this.state = 'menu'
  }

  spawnPlayer(): void {
    // 影响 1 (plan §3.5): respect per-stage player spawn override.
    const col = this.playerSpawnPoint.col
    const row = this.playerSpawnPoint.row
    // Never birth the player on top of an enemy/teammate — an overlapping spawn
    // jams BOTH units (neither can drive off the shared footprint). If the spawn
    // cell is occupied, relocate unconditionally to the nearest free cell.
    const cell = this.findFreeSpawnCell(col * CELL, row * CELL)
    this.player = this.createTank('player', cell.x, cell.y, 'up')
    this.player.level = this.playerLevel
    this.player.shieldTimer = RESPAWN_SHIELD_MS
    this.player.isPlayer = true
  }

  /**
   * Spawn player2 (Rule AI tank) at the P2 spawn point.
   * Lie-Back-Win-Mode §3.8: symmetric to spawnPlayer.
   */
  spawnPlayer2(): void {
    const col = this.player2SpawnPoint.col
    const row = this.player2SpawnPoint.row
    // Symmetric spawn-collision guard to spawnPlayer() — see its note.
    const cell = this.findFreeSpawnCell(col * CELL, row * CELL)
    // playerSlot = 2 → createTank derives stats from PLAYER2's own star level
    // (playerLevel2), not P1's. The `level` field is set here for symmetry with
    // spawnPlayer; createTank already used playerLevel2 for maxHp/hp/speed/etc.
    this.player2 = this.createTank('player', cell.x, cell.y, 'up', 2)
    this.player2.level = this.playerLevel2
    this.player2.shieldTimer = RESPAWN_SHIELD_MS
    this.player2.isPlayer = true
  }

  /**
   * Bring Player 2 online (Lie-Back-Win coop / 督战双玩家): roll its lives and
   * star level from the current difficulty, mirror the spawn point across the
   * field center, and spawn its tank. The single setup path for P2 — previously
   * copy-pasted at four toggle sites (plan/refactor.agy.md §2.2).
   *
   * @param opts.respawnShield Grant the spawn shield (RESPAWN_SHIELD_MS).
   *   Mid-game entries (sim tick deferral) grant it; menu-time entries (paused,
   *   no ticks firing) historically did not — preserved exactly.
   */
  enablePlayer2(opts: { respawnShield?: boolean } = {}): void {
    const d = this.difficulty
    this.lives2 = d?.startLives ?? 3
    this.playerLevel2 = d?.playerStartLevel ?? 0
    const p1Col = this.playerSpawnPoint?.col ?? 8
    this.player2SpawnPoint = { col: computePlayer2SpawnCol(p1Col), row: 24 }
    this.spawnPlayer2()
    if (opts.respawnShield) this.player2!.shieldTimer = RESPAWN_SHIELD_MS
  }

  /**
   * Take Player 2 offline: clear its tank, lives, and star level. Score is
   * deliberately untouched (per-run score survives a coop exit mid-stage;
   * only resetToMenu wipes it). Single teardown path for P2 — previously
   * copy-pasted at seven sites (plan/refactor.agy.md §2.2).
   */
  disablePlayer2(): void {
    this.player2 = null
    this.lives2 = 0
    this.playerLevel2 = 0
  }

  /**
   * Build a tank entity. Construction lives in TankFactory (§1.3 Phase B);
   * this delegate keeps the historical `world.createTank(...)` call sites
   * (Simulation systems, tests, tools) stable.
   *
   * @param playerSlot Which player tank is being created (1 = P1, 2 = P2/Rule AI).
   */
  // ---- Per-player super-item inventory (DECISIONS.md §31) ----

  /** A player's OWN stock of a super item (`player2=false` → P1). */
  superStock(kind: SuperItemKind, player2 = false): number {
    if (kind === 'guard') return player2 ? this.guardStock2 : this.guardStock
    if (kind === 'frenzy') return player2 ? this.frenzyStock2 : this.frenzyStock
    if (kind === 'sacrifice') return player2 ? this.sacrificeStock2 : this.sacrificeStock
    return player2 ? this.rewindStock2 : this.rewindStock
  }

  /** Adjust a player's stock by `delta` (pickup = +1, use = -1). */
  addSuperStock(kind: SuperItemKind, player2: boolean, delta: number): void {
    if (kind === 'guard') {
      if (player2) this.guardStock2 += delta
      else this.guardStock += delta
    } else if (kind === 'frenzy') {
      if (player2) this.frenzyStock2 += delta
      else this.frenzyStock += delta
    } else if (kind === 'sacrifice') {
      if (player2) this.sacrificeStock2 += delta
      else this.sacrificeStock += delta
    } else {
      if (player2) this.rewindStock2 += delta
      else this.rewindStock += delta
    }
  }

  /** Overwrite a player's stock (sacrifice consumes its whole pool). */
  setSuperStock(kind: SuperItemKind, player2: boolean, value: number): void {
    this.addSuperStock(kind, player2, value - this.superStock(kind, player2))
  }

  /**
   * Consume one super item for `player2`: their OWN stock first. When they
   * have none, a partner holding MORE THAN 3 shares exactly one unit (the
   * partner keeps at least 3), so an empty player can still use the item.
   * Returns whether a unit was consumed.
   */
  consumeSuperItem(kind: SuperItemKind, player2 = false): boolean {
    if (this.superStock(kind, player2) > 0) {
      this.addSuperStock(kind, player2, -1)
      return true
    }
    if (this.superStock(kind, !player2) > 3) {
      this.addSuperStock(kind, !player2, -1)
      return true
    }
    return false
  }

  /** Credit P1's visible pool AND the drop-milestone mirror. */
  addPlayerScore(points: number): void {
    this.score += points
    this.dropMilestoneScore += points
  }

  /** Credit the hidden drop-milestone mirror (area-effect kills etc.). */
  addMilestoneScore(points: number): void {
    this.dropMilestoneScore += points
  }

  /**
   * Land a pending duel bonus into the winner's pool. Called by the host once
   * the HUD medal animation has finished, so the score visibly counts up at
   * that moment rather than before it.
   */
  settleDuelBonus(): void {
    const p = this.pendingDuelBonus
    if (!p) return
    this.pendingDuelBonus = null
    if (p.winner === 1) this.addPlayerScore(p.amount)
    else this.score2 += p.amount
  }

  createTank(kind: TankKind, x: number, y: number, dir: Direction, playerSlot = 1): Tank {
    return createTank(this, kind, x, y, dir, playerSlot)
  }

  // ---- Entity Management ----

  addBullet(bullet: Bullet): void {
    this.bullets.push(bullet)
  }

  removeBullet(id: number): void {
    // In-place swap-and-pop (bullet order is irrelevant) — avoids allocating a
    // fresh array on every removal.
    const arr = this.bullets
    for (let i = 0; i < arr.length; i++) {
      if (arr[i].id === id) {
        const last = arr.length - 1
        arr[i] = arr[last]
        arr.pop()
        return
      }
    }
  }

  addExplosion(exp: Explosion): void {
    this.explosions.push(exp)
  }

  addPowerUp(pu: PowerUp): void {
    this.powerUps.push(pu)
  }

  addPopup(popup: ScorePopup): void {
    this.popups.push(popup)
  }

  removeDeadEntities(): void {
    // (perf §67) Fast path: skip the 6-array compaction entirely on ticks
    // where no entity died. The _needsCleanup flag is set by Simulation
    // whenever an entity becomes dead (alive=false) or an explosion/popup
    // timer crosses 0. Most ticks have zero deaths, so this saves ~30-60
    // property probes per tick. Behavior is byte-identical: dead entities
    // are still removed in the same tick they died (the flag is set BEFORE
    // this call, which happens at the end of updatePlaying).
    if (!this._needsCleanup) return
    this._needsCleanup = false

    // In-place compaction (swap-and-pop) — avoids creating new arrays every
    // tick. Inlined per-array (perf): the generic `compact<T>(arr, predicate)`
    // version paid a per-element callback-call overhead V8 could not inline
    // (6 arrays × varying element types ⇒ polymorphic call site). Inlining the
    // property check directly lets V8 keep it monomorphic and branch-free.
    // Behavior is identical: keep elements matching the predicate, preserve
    // relative order, truncate the tail.
    let w: number
    const tanks = this.tanks
    const tanksBefore = tanks.length
    w = 0
    for (let r = 0; r < tanksBefore; r++) {
      if (tanks[r].alive) tanks[w++] = tanks[r]
    }
    tanks.length = w

    const allies = this.allies
    const alliesBefore = allies.length
    w = 0
    for (let r = 0; r < alliesBefore; r++) {
      if (allies[r].alive) allies[w++] = allies[r]
    }
    allies.length = w

    const bullets = this.bullets
    w = 0
    for (let r = 0; r < bullets.length; r++) {
      if (bullets[r].alive) bullets[w++] = bullets[r]
    }
    bullets.length = w

    const powerUps = this.powerUps
    w = 0
    for (let r = 0; r < powerUps.length; r++) {
      if (powerUps[r].alive) powerUps[w++] = powerUps[r]
    }
    powerUps.length = w

    const explosions = this.explosions
    w = 0
    for (let r = 0; r < explosions.length; r++) {
      if (explosions[r].timer > 0) explosions[w++] = explosions[r]
    }
    explosions.length = w

    const popups = this.popups
    w = 0
    for (let r = 0; r < popups.length; r++) {
      if (popups[r].timer > 0) popups[w++] = popups[r]
    }
    popups.length = w

    // allTanks 派生缓存只关心 tank/allies 组成变化：爆炸/弹丸/道具清理不 bump。
    if (tanks.length !== tanksBefore || allies.length !== alliesBefore) this._entityVersion++
  }

  // ---- Queries ----

  get allTanks(): Tank[] {
    // Order: player, player2, allied guards, then enemy tanks.
    const p = this.player
    const p2 = this.player2
    const allies = this.allies
    const tanks = this.tanks
    const tanksLen = tanks.length
    const alliesLen = allies.length
    const tankHead = tanksLen > 0 ? tanks[0]! : null
    const tankTail = tanksLen > 0 ? tanks[tanksLen - 1]! : null
    const allyHead = alliesLen > 0 ? allies[0]! : null
    const allyTail = alliesLen > 0 ? allies[alliesLen - 1]! : null
    const view = this._allTanksView
    if (
      view !== null &&
      view.player === p &&
      view.player2 === p2 &&
      view.tanks === tanks &&
      view.allies === allies &&
      view.version === this._entityVersion &&
      view.tanksLen === tanksLen &&
      view.alliesLen === alliesLen &&
      view.tankHead === tankHead &&
      view.tankTail === tankTail &&
      view.allyHead === allyHead &&
      view.allyTail === allyTail
    ) {
      return view.cache
    }
    const buf: Tank[] = []
    if (p) buf.push(p)
    if (p2) buf.push(p2)
    for (let a = 0; a < alliesLen; a++) buf.push(allies[a]!)
    for (let t = 0; t < tanksLen; t++) buf.push(tanks[t]!)
    this._allTanksView = {
      cache: buf,
      player: p,
      player2: p2,
      tanks,
      allies,
      version: this._entityVersion,
      tanksLen,
      alliesLen,
      tankHead,
      tankTail,
      allyHead,
      allyTail,
    }
    return buf
  }

  /** 快照回档后实体对象被重建（可能复用 id），必须丢弃 allTanks 派生缓存。 */
  invalidateAllTanksView(): void {
    this._allTanksView = null
  }

  get enemyCount(): number {
    let count = 0
    const tanks = this.tanks
    for (let i = 0; i < tanks.length; i++) {
      // Accompanying "balance" enemies (isExtra) are outside the per-stage
      // 20-enemy cap (DECISIONS.md §31 Phase 2).
      if (tanks[i].spawnTimer <= 0 && !tanks[i].isExtra) count++
    }
    return count
  }

  get totalEnemiesLeft(): number {
    return this.enemiesRemaining
  }

  get currentStageName(): string {
    // Localized at read time so the stage-clear / status-line name follows
    // the active language without storing locale on the World.
    return localizedStageName(this.stageIndex)
  }

  get totalStages(): number {
    return STAGES.length
  }

  // ---- Events ----

  pushEvent(event: GameEvent): void {
    this.events.push(event)
  }

  consumeEvents(): GameEvent[] {
    return this.events.consume()
  }

  // ---- Persistence ----
  // (§1.3 Phase C: the localStorage I/O lives in settings.ts; the World only
  // owns the `highScore` field because it is serialized gameplay state.)

  private loadHighScore(): number {
    return loadPersistedHighScore()
  }

  saveHighScore(): void {
    if (this.score > this.highScore) {
      this.highScore = this.score
      persistHighScore(this.highScore)
    }
  }

  // ---- Grid helpers ----

  isCellBlocked(col: number, row: number): boolean {
    return TileMap.blocksTank(this.tileMap.get(col, row))
  }

  /** Check if a rectangle (in pixels) collides with blocking terrain */
  rectHitsTerrain(x: number, y: number, w: number, h: number, ignoreWater = false): boolean {
    // Inlined `tileMap.get` + `TileMap.blocksTank` — this is the #2 hot-path
    // function (~11% self-time in classic/stage32 profiling). Caching `grid`
    // to a local + caching the row in the outer loop removes two property
    // accesses and two method calls per cell. Out-of-bounds cells are treated
    // as 'steel' (blocking) to match `TileMap.get`'s bounds behavior; this
    // preserves the original semantics exactly (verified by determinism
    // signature + 644 tests).
    //
    // (perf §64): bounds check hoisted out of the loop — `r` and `c` only
    // increment, so checking `r0 < 0 || r1 >= GRID || c0 < 0 || c1 >= GRID`
    // once up front is equivalent to per-iteration checks but skips the
    // inner bounds branches (4-9 cells × 2 branches per call).
    const grid = this.tileMap.grid
    const c0 = Math.floor(x / CELL)
    const r0 = Math.floor(y / CELL)
    const c1 = Math.floor((x + w - 1) / CELL)
    const r1 = Math.floor((y + h - 1) / CELL)
    if (r0 < 0 || r1 >= GRID || c0 < 0 || c1 >= GRID) return true
    //
    // (perf §124, REJECTED) Reordering the compares to test 'empty' first
    // measured +4.5% wall (2499ms → 2610ms, 3 runs) on classic/35 stages.
    // Terrain strings are interned, so each `===` is a pointer compare that
    // V8 folds into a tight compare chain; inserting an extra branch to
    // short-circuit the common case costs more than the compares it saves.
    // Do not "optimize" this ordering again.
    //
    // (perf 2026-11-16, REJECTED) 把逐格比较换成本位图（按 `revision` 失效）实测快 1.5%，
    // 但测试/工具会直接写 `world.tileMap.grid[r][c]` 而不 bump revision ⇒ 陈旧位图，
    // 44 个 God-AI 用例红。**只要 `grid` 还能被直接改写，就不要给本函数加缓存。**
    for (let r = r0; r <= r1; r++) {
      const row = grid[r]
      for (let c = c0; c <= c1; c++) {
        const type = row[c]
        if (type === 'water') {
          if (!ignoreWater) return true
          continue
        }
        if (type === 'brick' || type === 'steel' || type === 'base') return true
      }
    }
    return false
  }

  /** Check if a tank can move through water (has boat power-up) */
  canTankTraverseWater(tank: { boatTimer?: number }): boolean {
    return !!(tank.boatTimer && tank.boatTimer > 0)
  }

  /** Check if a rect is fully inside the playfield */
  isInBounds(x: number, y: number, w: number, h: number): boolean {
    return x >= 0 && y >= 0 && x + w <= GRID * CELL && y + h <= GRID * CELL
  }

  /**
   * Resolve a free cell to birth a tank near (x, y).
   *
   * A combat unit must NEVER be born on top of terrain or another tank —
   * overlapping spawns jam BOTH units (neither can drive off the shared
   * footprint), which is the "互相卡住" deadlock. So when the requested cell is
   * occupied we UNCONDITIONALLY relocate to the nearest free 32-aligned cell.
   *
   * - If the exact requested cell is already free it is returned unchanged, so
   *   existing spawn paths that hand-pick a verified-free cell see no behaviour
   *   change (enemy / ally / decoy / guard spawners keep working as before).
   * - Otherwise we scan the 32-aligned grid and return the nearest free cell.
   * - Deterministic: fixed scan order, NO RNG draw ⇒ identical world state on
   *   replay. If the field is somehow entirely full we best-effort return the
   *   requested (clamped) cell rather than throwing.
   */
  findFreeSpawnCell(x: number, y: number): { x: number; y: number } {
    // Scan skeleton shared with findFreeDropCell via GridQuery (§2.3);
    // spawns require terrain-clear AND no tank overlap.
    return findNearestFreeCell(x, y, (gx, gy) => this.isSpawnCellFree(gx, gy))
  }

  /** A 32×32 footprint at (x, y) is spawnable iff it clears terrain AND every live tank. */
  private isSpawnCellFree(x: number, y: number): boolean {
    if (this.rectHitsTerrain(x, y, TANK, TANK)) return false
    const tanks = this.allTanks
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]
      if (t.alive && aabb(x, y, TANK, TANK, t.x, t.y, t.w, t.h)) return false
    }
    return true
  }

  /**
   * True when the tank's footprint center sits over `ice` terrain. Drives the
   * ice-momentum model in Simulation.updateMovement (low traction ⇒ slide).
   * Uses the tank center so a tank is "on ice" exactly when its body is over
   * the slippery tile. Pure function of World state — no RNG, deterministic.
   */
  isTankOnIce(tank: { x: number; y: number; w: number; h: number }): boolean {
    const cx = tank.x + tank.w / 2
    const cy = tank.y + tank.h / 2
    const c = Math.floor(cx / CELL)
    const r = Math.floor(cy / CELL)
    return this.tileMap.get(c, r) === 'ice'
  }
}

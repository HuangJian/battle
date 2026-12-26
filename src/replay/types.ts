import type { Direction } from '../constants'
import type { WorldSnapshot } from '../snapshot/types'

// ================================================================
// Replay System — shared types
// (plan/replay.md §3, §4, §10)
// ================================================================

/**
 * Replay result type. Four-state enum matching .replay filename status.
 * - 'clear' — stage completed successfully
 * - 'base' — base destroyed
 * - 'died' — lives exhausted
 * - 'timeout' — max ticks reached (sim-only; browser games never timeout)
 *
 * Legacy 'victory' | 'defeat' values from IndexedDB are migrated on load
 * (plan/God-AI-Replay-Visualization §3.1).
 */
export type ReplayType = 'clear' | 'base' | 'died' | 'timeout'

/**
 * 仿真的终局四态。与 Python 侧 `biz/reward_library.py::OUTCOMES` **同一个集合**
 * （训练侧 `terminal` 公式必须列全四项，缺 `base_destroyed` = 弃基地零罚）。
 *
 * 注意这里**没有** `'gameover'`：`'gameover'` 是 `world.state` 的取值，不是 outcome。
 * 2026-11-16 事故：两个导出器把 `outcome === 'gameover'` 当判定条件，该分支永不命中
 * ⇒ 所有 `lives_exhausted` 局被写成 `status='timeout'`（replay 语料转换器据此断言，
 * 直接抛 `final status died != recorded timeout`，长局语料全军覆没）。
 */
export type SimOutcome = 'stage_clear' | 'base_destroyed' | 'lives_exhausted' | 'timeout'

/**
 * `SimOutcome` → `ReplayType` 的**唯一**映射（导出器与校验器共用，禁止各处重写 if 链）。
 *
 * `lives_exhausted → 'died'`、`base_destroyed → 'base'` 两条与 `replay-to-shard.ts::statusOf`
 * 对 `world.state === 'gameover'` 的摆动判定（`isBaseDestroyed() ? 'base' : 'died'`）一一对应。
 * 未知值一律落 `'timeout'`（`ReplayType` 只有四态，不能抛）。
 */
export function replayTypeFromOutcome(outcome: string): ReplayType {
  if (outcome === 'stage_clear') return 'clear'
  if (outcome === 'base_destroyed') return 'base'
  if (outcome === 'lives_exhausted') return 'died'
  return 'timeout'
}

/** Replays are addressed by UUID. */
export type ReplayID = string

/**
 * One tick of player input, captured every simulation tick (60/sec).
 * Packed to 1 byte for storage.
 */
export interface InputFrame {
  /** Movement direction, or null when idle. */
  direction: Direction | null
  /** Fire key held this tick. */
  firing: boolean
  /** Guard (天降神兵) pressed this tick. */
  guard: boolean
  /** Frenzy (狂暴宣泄) pressed this tick. */
  frenzy: boolean
  /**
   * NN-only (v3): turn toward `direction` without advancing. Optional so
   * legacy/human frames default to false. Only recorded when the input
   * source exposes `isHolding()`.
   */
  hold?: boolean
  /**
   * NN-only (v3): fire along the pre-turn facing, then apply the turn.
   * Optional for the same backward-compatibility reason as `hold`.
   */
  fireBeforeTurn?: boolean
}

/**
 * Descriptive gameplay information recorded with every replay
 * (denormalized for browsing, no World load needed).
 */
export interface ReplayMetadata {
  stage: number
  stageName: string
  difficulty: string
  lives: number
  playerLevel: number
  score: number
  killCount: number
  enemiesTotal: number // total enemies spawned this stage
  playTimeMs: number
  /** Lie-Back-Win-Mode: whether this replay used cooperative mode. */
  coop?: boolean
  /** 督战 (supervise) mode: whether Rule AI played as player1 (no human input). */
  spectate?: boolean
  /** 督战双玩家: whether both P1 and P2 were controlled by Rule AI. */
  spectateDual?: boolean
  /**
   * genId() counter value when recording STARTED — the id the run's first
   * spawn would have minted. Entity ids come from a process-global sequence
   * that keeps drifting across games in one browser session, so replaying a
   * recording in a fresh session re-mints every spawn under different ids
   * (observed: live #2146/#2113 vs fresh replay #47/#14 on the same game).
   * Playback re-bases its allocator to this value and thereby reproduces the
   * recorded session's exact entity ids. Absent in legacy .replay files —
   * playback then keeps its snapshot-max behaviour (no regression).
   */
  idCounterAtStart?: number
}

/**
 * The Replay object — a starting WorldSnapshot + a stream of player inputs.
 */
export interface Replay {
  /** UUID — stable identity across sessions. */
  id: ReplayID
  type: ReplayType
  /** Wall-clock creation time (epoch ms). */
  createdAt: number
  gameVersion: string
  /** Packed-frame format version (for future format changes). */
  schemaVersion: number

  /** RNG seed of the run (surfaces in the .replay filename / round-trips).
   *  Browser recordings use the World's Date.now() seed; sim recordings carry
   *  the --seed value. 0 only when genuinely unknown. */
  seed: number

  /** The starting WorldSnapshot (stage-start or loaded-save). */
  initialSnapshot: WorldSnapshot

  /** Packed input frames (Uint8Array), prefixed with schema version byte. */
  frames: Uint8Array

  /** Lie-Back-Win-Mode: packed Rule AI input frames (v2 only). Null for v1 replays. */
  frames2: Uint8Array | null

  /** Number of ticks in the recording. */
  totalTicks: number

  /** Duration in ms (totalTicks × TICK_MS). */
  durationMs: number

  /** Metadata (denormalized for browsing). */
  metadata: ReplayMetadata

  /** Canvas preview (JPEG data-URL) captured right after the replay was
   *  saved — the frame that was on screen at the victory/defeat moment.
   *  Null until the deferred capture runs (or in headless contexts). */
  thumbnail: string | null

  isFavorite: boolean
  favoriteAt: number | null // epoch ms when favorited

  /** Runtime-only flag: imported .replay files are transient (Q3). */
  transient?: boolean

  /**
   * Desync-locator chain (plan/Replay-TickHash-Chain.md): one world hash per
   * hashInterval ticks, sampled after the corresponding sim.tick(). The
   * verifier compares its own hashes against this list to localize any
   * divergence to a tick window. Absent in legacy files (verified as
   * `hashVerified === null`).
   */
  tickHashes?: string[]
  /** Ticks between hash checkpoints — written so readers never misalign
   *  checkpoints if REPLAY_HASH_INTERVAL ever changes. Defaults to the
   *  verifier's own REPLAY_HASH_INTERVAL when absent. */
  hashInterval?: number
}

/** Filter for browsing/searching replays. */
export interface ReplayFilter {
  type?: ReplayType
  favorite?: boolean
  stage?: number
}

/**
 * Async persistence backend for replays.
 * Mirrors SnapshotStorageBackend — same pattern, separate IndexedDB database.
 */
export interface ReplayStorageBackend {
  save(replay: Replay): Promise<void>
  delete(id: ReplayID): Promise<void>
  loadAll(): Promise<Replay[]>
}

import type { InputLike } from '../game/Input'
import type { Simulation } from '../game/Simulation'
import type { World } from '../game/World'
import { TICK_MS } from '../constants'
import { restoreWorld, cloneWorld, maxIdInSnapshot } from '../snapshot/WorldSerializer'
import { peekNextId, resetIdCounter, withFrozenIdCounterForDiagnostics } from '../game/ids'
import type { WorldSnapshot } from '../snapshot/types'
import type { Replay } from './types'
import { ReplayInput } from './ReplayInput'
import type { PlaybackSpeed } from './playbackSpeed'

export type { PlaybackSpeed } from './playbackSpeed'

// ================================================================
// PlaybackController — replay playback lifecycle
// (plan/replay.md §6.2)
//
// Operates on the EXISTING Game.world and Game.simulation — it does
// NOT create a second World or Simulation. It mirrors RecoveryController's
// pattern: restore the world from a snapshot, then drive the simulation
// by swapping the active input.
// ================================================================

/** Speed multiplier options. */

/**
 * Max sim ticks per render frame. Must cover the fastest speed at 60 FPS
 * (×4 → 4 ticks/frame) with headroom for frame-rate dips; anything beyond
 * is dropped by the accumulator clamp below instead of spiraling.
 */
const MAX_STEPS_PER_FRAME = 8

/** Capture a keyframe every N simulation ticks. */
const KEYFRAME_INTERVAL = 60 // 1 second at 60fps

/**
 * Record a world snapshot every N ticks while playback runs. Backward
 * frame-stepping restores the nearest snapshot at or before the target and
 * fast-forwards from there, so rewind stays O(2s) instead of replaying the
 * entire recording from frame 0. Bounded to keep memory flat on long runs.
 */
const CHECKPOINT_INTERVAL = 120 // 2 seconds at 60fps
const MAX_CHECKPOINTS = 1200 // ~40 minutes at 60fps

export type PlaybackPhase = 'playing' | 'paused' | 'ended'

export class PlaybackController {
  private _replay: Replay
  private simulation: Simulation | null = null
  private input: ReplayInput | null = null
  private speed: PlaybackSpeed = 1
  private accumulator: number = 0
  private phase: PlaybackPhase = 'playing'

  /** Pre-computed thumbnail keyframes: frame → ImageData. */
  private _keyframes: Map<number, ImageData> = new Map()
  private _keyframeInterval = KEYFRAME_INTERVAL

  /**
   * Recent canonical world snapshots (frame → state) for cheap rewind.
   * `idCounter` is the genId value at capture time — rewinding pins the
   * allocator back to it so the catch-up re-mints the same spawn ids as the
   * original timeline (pure playback, no accumulation across scrubs).
   */
  private _checkpoints: Array<{ frame: number; snap: WorldSnapshot; idCounter: number }> = []

  /**
   * Id baseline this viewing restarts from: the recording's
   * `metadata.idCounterAtStart`, or (legacy files without it) just above the
   * initial snapshot's highest live id — a deterministic floor, never the
   * session's drifted counter.
   */
  private _pureBase = 0

  constructor(replay: Replay) {
    this._replay = replay
  }

  /**
   * Restore a snapshot for REPLAY purposes while keeping the viewing session's
   * visual theme.
   *
   * Theme is presentation-only (see probe/setup.ts ③ 「presentation-only
   * theme」): a .replay's snapshot merely DESCRIBES the recording environment,
   * and the tool chain stamps every exported replay with DEFAULT_THEME
   * ('modern'). Letting the snapshot's themeKey through made opening — or
   * scrubbing with the progress bar / ← frame-step, which internally restore
   * checkpoints and the initial snapshot — visibly reset the viewer's chosen
   * theme back to Modern Retro (user report 2026-12-26).
   *
   * Difficulty intentionally still comes from the snapshot: it drives rules,
   * scoring and therefore determinism, so it must stay hash-faithful.
   */
  private restoreKeepingViewTheme(world: World, snap: WorldSnapshot): void {
    const themeKey = world.themeKey
    const theme = world.theme
    restoreWorld(world, snap)
    world.themeKey = themeKey
    world.theme = theme
  }

  /**
   * Start playback. Operates on Game's own world and simulation.
   *
   * 1. Restore world from replay.initialSnapshot (via restoreWorld)
   * 2. Create ReplayInput from replay.frames
   * 3. Swap simulation.input to replayInput
   * 4. world.state = 'playing' (NOT a new state — the sim gates on this)
   */
  start(world: World, simulation: Simulation): void {
    this.simulation = simulation
    // 纯净播放（pure playback）：本次观看的 id 序列只由这份 .replay 决定，
    // 与本会话之前的漂移完全无关。基线 = 录制起点计数器（新文件）；旧文件
    // 没存该字段，则退化为「初始快照水位 + 1」——仍是确定性的，不会随会话
    // 累积。resetIdCounter 只允许用在这种全隔离场景（见其注释）。
    const floor = maxIdInSnapshot(this._replay.initialSnapshot) + 1
    const metaBase = this._replay.metadata?.idCounterAtStart
    this._pureBase =
      typeof metaBase === 'number' && metaBase > 0 ? Math.max(metaBase, floor) : floor
    this.restoreKeepingViewTheme(world, this._replay.initialSnapshot)
    resetIdCounter(this._pureBase)
    this.input = new ReplayInput(this._replay.frames)
    simulation.input = this.input // swap input source
    // Lie-Back-Win-Mode: wire replay input2 for coop replays.
    simulation.input2 = this.input.input2 ?? null
    world.state = 'playing'
    this.phase = 'playing'
    this.accumulator = 0
    // Frame-0 rewind anchor: everything is reachable from the first snapshot.
    this._checkpoints = [{ frame: 0, snap: cloneWorld(world), idCounter: this._pureBase }]
  }

  /**
   * Pre-compute thumbnail keyframes for instant hover preview.
   * Replays the entire simulation once, capturing the canvas at regular
   * intervals. Should be called after start() and before any hover.
   *
   * @param world   The game world (will be temporarily modified and restored)
   * @param simulation The simulation engine
   * @param renderFn   Renders the world to the main canvas (for capture)
   * @param captureFn  Captures a 160×160 ImageData from the canvas
   * @param onProgress Called with (current, total) during build for progress UI
   */
  buildKeyframes(
    world: World,
    simulation: Simulation,
    renderFn: (w: World) => void,
    captureFn: () => ImageData,
    onProgress?: (current: number, total: number) => void,
  ): void {
    this._keyframes.clear()
    if (!this.input) return

    const totalFrames = this.input.totalFrames
    // Adaptive interval: for very long replays, space keyframes further apart
    // to keep memory bounded (~300 keyframes max).
    this._keyframeInterval = Math.max(KEYFRAME_INTERVAL, Math.floor(totalFrames / 300))

    // Save current playback state
    const savedPhase = this.phase
    const savedAccum = this.accumulator
    const currentFrame = Math.floor(this.input.progress * totalFrames)

    // The whole pass below RE-SIMULATES the run purely to derive thumbnail
    // pixels; every entity it allocates is discarded afterwards. Freeze the
    // id allocator around it so this derived-data pass cannot push genId past
    // the recording baseline — otherwise even straight-through playback would
    // mint different tank/power-up ids than the recorded session (defeating
    // ReplayMetadata.idCounterAtStart before the user ever scrubs).
    // Safe per withFrozenIdCounterForDiagnostics' contract: the only caller
    // invokes this at progress 0 (GameReplay.startPlayback), so the tail
    // restore loop mints nothing and no live entity outlives the freeze with
    // an id above the entry value.
    withFrozenIdCounterForDiagnostics(() => {
      // Restore world from initial snapshot
      this.restoreKeepingViewTheme(world, this._replay.initialSnapshot)
      const buildInput = new ReplayInput(this._replay.frames)
      simulation.input = buildInput
      // Lie-Back-Win-Mode: wire replay input2 for coop replays.
      simulation.input2 = buildInput.input2 ?? null

      // Replay the entire simulation and capture keyframes
      let lastCapturedFrame = -this._keyframeInterval // force frame 0 capture
      for (let frame = 0; frame < totalFrames; frame++) {
        simulation.tick()
        buildInput.advance()
        // #78: silent catch-up — drain events so the keyframe pass never leaves
        // an audio/presentation backlog for the render loop to fire at once.
        world.consumeEvents()

        if (frame - lastCapturedFrame >= this._keyframeInterval || frame === totalFrames - 1) {
          // Render and capture
          renderFn(world)
          this._keyframes.set(frame, captureFn())
          lastCapturedFrame = frame
          onProgress?.(frame, totalFrames)
        }
      }

      // Restore to current playback position
      this.restoreKeepingViewTheme(world, this._replay.initialSnapshot)
      const restoredInput = new ReplayInput(this._replay.frames)
      this.input = restoredInput
      simulation.input = restoredInput
      // Lie-Back-Win-Mode: restore input2 for coop replays.
      simulation.input2 = restoredInput.input2 ?? null
      // Replay frames 0..currentFrame-1 (advance each tick) so the world matches
      // the cursor — same contract as seekTo()/update().
      for (let i = 0; i < currentFrame; i++) {
        simulation.tick()
        restoredInput.advance()
        // #78: drain so the restored position has no pending audio backlog.
        world.consumeEvents()
      }
    })
    this.phase = savedPhase
    this.accumulator = savedAccum
  }

  /**
   * Get a pre-computed thumbnail for the given progress (0..1).
   * Returns the nearest keyframe's ImageData, or null if no keyframes exist.
   */
  getThumbnailAt(progress: number): ImageData | null {
    if (this._keyframes.size === 0 || !this.input) return null
    const targetFrame = Math.floor(progress * this.input.totalFrames)

    // Find the nearest keyframe ≤ targetFrame
    let bestFrame = 0
    for (const frame of this._keyframes.keys()) {
      if (frame <= targetFrame) {
        bestFrame = frame
      } else {
        break // keys are inserted in order
      }
    }
    return this._keyframes.get(bestFrame) ?? null
  }

  /** Number of pre-computed keyframes. */
  get keyframeCount(): number {
    return this._keyframes.size
  }

  /** Clear keyframes (e.g. on exit). */
  clearKeyframes(): void {
    this._keyframes.clear()
  }

  /**
   * Per-frame update: runs multiple sim ticks based on speed.
   * Game.loop() calls this INSTEAD of its own while-loop when
   * this.playback is set.
   */
  update(dt: number): void {
    if (this.phase === 'paused' || this.phase === 'ended') return
    if (!this.simulation || !this.input) return

    // Defensive: world.state may have been corrupted to 'paused' by an
    // external handler. The visibilitychange listener in main.ts calls
    // simulation.togglePause() when the tab is hidden — it checks
    // world.state === 'playing' but (before the fix) not whether a replay
    // is active. This flips world.state to 'paused', and simulation.tick()
    // becomes a silent no-op (it only dispatches on 'playing' /
    // 'stageclear' / 'gameover'). The input cursor still advances, so the
    // progress bar moves while the world is frozen (画面不动). Restore the
    // invariant so ticks dispatch correctly.
    if (this.simulation.world.state === 'paused') {
      this.simulation.world.state = 'playing'
    }

    this.accumulator += dt * this.speed
    let steps = 0
    while (this.accumulator >= TICK_MS && !this.input.isFinished && steps < MAX_STEPS_PER_FRAME) {
      this.simulation.tick()
      this.input.advance() // one frame per tick
      this.accumulator -= TICK_MS
      steps++
      this._recordCheckpoint(this.simulation.world)
    }
    // Anti-spiral clamp: dt is capped at 100 ms upstream, but ×4 speed can
    // deposit up to 400 ms per frame while the step cap only drains
    // MAX_STEPS_PER_FRAME × TICK_MS. Without the clamp the accumulator grows
    // without bound after a hitch and playback fast-forwards forever.
    if (this.accumulator > TICK_MS) this.accumulator = TICK_MS
    if (this.input.isFinished) {
      this.phase = 'ended'
    }
  }

  togglePause(): void {
    if (this.phase === 'ended') return
    this.phase = this.phase === 'paused' ? 'playing' : 'paused'
  }

  setSpeed(speed: PlaybackSpeed): void {
    this.speed = speed
  }

  /**
   * Record a rewind checkpoint when the cursor sits on an interval boundary.
   * Snapshots are taken only along the canonical replay timeline (update and
   * the catch-up loops below), so any of them restores to the exact frame it
   * was captured at.
   */
  private _recordCheckpoint(world: World): void {
    const frame = this.input?.frame ?? 0
    if (frame % CHECKPOINT_INTERVAL !== 0) return
    this._checkpoints.push({ frame, snap: cloneWorld(world), idCounter: peekNextId() })
    // Bound memory: drop the oldest checkpoints first. Frame-0 is re-pushed
    // by start(), so there is always at least one restore anchor.
    if (this._checkpoints.length > MAX_CHECKPOINTS) this._checkpoints.shift()
  }

  /** Nearest checkpoint at or before `frame`, or null when none qualifies. */
  private _checkpointAtOrBefore(
    frame: number,
  ): { frame: number; snap: WorldSnapshot; idCounter: number } | null {
    for (let i = this._checkpoints.length - 1; i >= 0; i--) {
      const cp = this._checkpoints[i]
      if (cp.frame <= frame) return cp
    }
    return null
  }

  /**
   * Restore the world to an exact frame index. Uses the nearest checkpoint at
   * or before the target and fast-forwards from there (one advance() + event
   * drain per tick, same contract as update/seekTo).
   */
  private _restoreToFrame(world: World, simulation: Simulation, targetFrame: number): void {
    const cp = this._checkpointAtOrBefore(targetFrame)
    const snap = cp ? cp.snap : this._replay.initialSnapshot
    this.restoreKeepingViewTheme(world, snap)
    // 回退到检查点后把计数器钉回该帧当时的值：随后的快进按原始顺序重新
    // 铸出同样的实体 id，scrub 不再累积偏移（自我收敛）。下限保护：绝不
    // 低于刚恢复快照里的最大存活 id + 1。
    const floor = maxIdInSnapshot(snap) + 1
    resetIdCounter(Math.max(cp ? cp.idCounter : this._pureBase, floor))
    this.input = new ReplayInput(this._replay.frames)
    this.input.seekTo(cp ? cp.frame : 0)
    simulation.input = this.input
    // Lie-Back-Win-Mode: wire replay input2 for coop replays.
    simulation.input2 = this.input.input2 ?? null
    for (let i = cp ? cp.frame : 0; i < targetFrame; i++) {
      simulation.tick()
      this.input.advance()
      // DECISIONS #78: drain events every catch-up tick (no audio burst).
      world.consumeEvents()
      this._recordCheckpoint(world)
    }
  }

  /**
   * Seek to a specific progress (0..1). Restores the world from the initial
   * snapshot, then fast-forwards to the target frame. Pauses after seek.
   */
  seekTo(world: World, simulation: Simulation, progress: number): void {
    if (!this.input) return
    const targetFrame = Math.floor(progress * this.input.totalFrames)
    this._restoreToFrame(world, simulation, targetFrame)
    // Pause after seek
    this.phase = 'paused'
    this.accumulator = 0
  }

  /**
   * Step the paused playback cursor by `ticks` (negative = backwards).
   * Used by the replay transport's ← / → frame-stepping.
   *
   * Forward steps advance in place; backward steps restore the initial
   * snapshot and fast-forward to the target frame — the same contract as
   * seekTo(), including one `advance()` per tick and a per-tick event drain
   * so no audio backlog accumulates. Ends paused (or `ended` when the last
   * frame is reached, matching update()).
   *
   * The `ended` phase parks on the last frame: a BACKWARD step revives the
   * transport (phase → paused) so ← can scrub away from the end overlay,
   * mirroring what seekTo() already does. Forward steps clamp to that final
   * frame and stay a no-op.
   */
  stepTicks(world: World, simulation: Simulation, ticks: number): void {
    if (!this.input || ticks === 0) return
    if (this.phase === 'ended') {
      if (ticks >= 0) return
      this.phase = 'paused'
    } else if (this.phase !== 'paused') {
      return
    }
    const totalFrames = this.input.totalFrames
    // Use the exact cursor, not `progress * total` — the latter can land a
    // hair below an integer (cursor/total is not exact in floating point),
    // which would make a ±15 step silently become ±14.
    const currentFrame = this.input.frame
    const targetFrame = Math.max(0, Math.min(totalFrames, currentFrame + ticks))
    if (targetFrame === currentFrame) return

    if (targetFrame > currentFrame) {
      for (let i = currentFrame; i < targetFrame; i++) {
        simulation.tick()
        this.input.advance()
        world.consumeEvents()
        this._recordCheckpoint(world)
      }
      if (this.input.isFinished) {
        this.phase = 'ended'
      }
    } else {
      // Rewind: restore the nearest checkpoint and fast-forward to the target.
      this._restoreToFrame(world, simulation, targetFrame)
    }
    this.accumulator = 0
  }

  /**
   * Exit playback. Restores the live inputs and cleans up.
   * Game calls this to stop playback.
   *
   * The caller passes BOTH live inputs because only it knows the current
   * wiring: in Lie-Back-Win-Mode the human input is decorated by AutoFireInput
   * and player 2 is driven by RuleAIInput. Defaulting `realInput2` to null and
   * telling the caller to "re-wire if coop is active" was a trap — no caller
   * ever did, so exiting a replay mid-coop silently dropped both the auto-fire
   * decoration and the AI partner (DECISIONS #76).
   *
   * @param realInput  The live player-1 input, already decorated if applicable.
   * @param realInput2 The live player-2 input, or null when coop is off.
   */
  exit(simulation: Simulation, realInput: InputLike, realInput2: InputLike | null = null): void {
    simulation.input = realInput
    simulation.input2 = realInput2
    this.phase = 'ended'
  }

  get isActive(): boolean {
    return this.phase === 'playing' || this.phase === 'paused'
  }

  get isPaused(): boolean {
    return this.phase === 'paused'
  }

  get isEnded(): boolean {
    return this.phase === 'ended'
  }

  get currentSpeed(): PlaybackSpeed {
    return this.speed
  }

  /** Access the underlying replay data. */
  get replay(): Replay {
    return this._replay
  }

  /** Progress through the replay (0..1). */
  get progress(): number {
    return this.input?.progress ?? 1
  }

  /** Exact playback cursor (tick index) for frame-accurate UI readouts. */
  get frame(): number {
    return this.input?.frame ?? 0
  }

  /** Whether all frames have been consumed. */
  get isFinished(): boolean {
    return this.input?.isFinished ?? true
  }
}

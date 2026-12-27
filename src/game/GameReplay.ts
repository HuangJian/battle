// ================================================================
// ReplayController — extracted from the former GameReplay.ts mixin
// (plan/refactor.agy.md §1.1 mixin→composition). Bodies moved verbatim:
// `this.<slice-own>` stayed, everything else goes through the Game
// orchestrator back-reference (`this.g`). Cross-slice entry points are
// delegated on Game itself.
// ================================================================
import { PlaybackController } from '../replay/PlaybackController'
import type { PlaybackSpeed } from '../replay/PlaybackController'
import { cycleReplaySpeed } from '../replay/playbackSpeed'
import { ReplayInput } from '../replay/ReplayInput'
import type { Replay, ReplayType } from '../replay/types'
import { GAME_VERSION } from '../snapshot/config'
import {
  serializeReplayFile,
  parseReplayFile,
  buildReplayFilename,
  isReplayFilename,
} from '../replay/file'
import { REPLAY_HASH_INTERVAL } from '../replay/config'
import { cloneWorld, restoreWorld } from '../snapshot/WorldSerializer'
import { withFrozenIdCounterForDiagnostics } from './ids'
import { STAGES, localizedStageName } from '../config/stages'
import { isReplayBrowserBlocked } from './uiFlowGates'
import { t } from '../i18n'
import { RuleAIInput } from '../ai/RuleAIInput'
import { AutoFireInput } from './AutoFireInput'
import type { Game } from './Game'

/** ← / → frame-step size (in ticks) while a replay is paused. */
const REPLAY_STEP_TICKS = 15
/** Hold-to-repeat timing for the frame step (ms). */
const REPLAY_STEP_REPEAT_DELAY = 350
const REPLAY_STEP_REPEAT_INTERVAL = 120

export class ReplayController {
  constructor(private g: Game) {}

  /** Held-arrow repeat state (direction -1/+1, or 0 when not holding). */
  private _stepHoldDir = 0
  private _stepHoldNextAt = 0
  /** The tick pill was surfaced by the Tab debug overlay (so Tab-off may hide it). */
  private _tabRevealedPill = false

  // ---- Replay System (plan/replay.md) ----

  /**
   * Finalize the current recording and save as a replay.
   * Called on stage clear (victory) or game over (defeat).
   */
  finalizeRecording(type: ReplayType): void {
    const result = this.g.recorder.finalize()
    if (!result) return // empty recording

    const w = this.g.world
    const metadata = {
      stage: w.stageIndex,
      stageName: STAGES[w.stageIndex]?.name ?? '?',
      difficulty: w.difficultyKey,
      lives: w.lives,
      playerLevel: w.playerLevel,
      score: w.score,
      killCount: w.killCount,
      enemiesTotal: w.enemiesSpawned,
      playTimeMs: w.playTimeMs,
      coop: w.coop,
      spectate: w.spectate,
      spectateDual: w.spectateDual,
      // Cross-session entity-id continuity — playback re-bases genId to this
      // so a replayed run shows the same tank/power-up ids as the live session
      // (see ReplayMetadata.idCounterAtStart).
      idCounterAtStart: result.idCounterAtStart,
    }
    const replay = this.g.replays.create(
      type,
      result.snapshot,
      result.frames,
      result.tickCount,
      metadata,
      w.seed,
      result.frames2,
      result.tickHashes,
      REPLAY_HASH_INTERVAL,
    )
    this.g.replays.enqueueThumbnail(replay.id)
  }

  /**
   * Start replay playback. Operates on Game's own world and simulation.
   * Returns false (with a toast) when the replay's frame format is not
   * playable by this build (plan/replay.md §17.2).
   */
  startPlayback(replay: Replay): boolean {
    if (!this.g.replays.canPlay(replay)) {
      this.g.presentation.ui.notify(t('toast.replayUnsupported'), 'warn')
      return false
    }
    if (replay.gameVersion !== GAME_VERSION) {
      // Different simulation build — playable, but determinism is not
      // guaranteed. Warn instead of silently desyncing.
      this.g.presentation.ui.notify(
        t('toast.replayVersionMismatch', { version: replay.gameVersion }),
        'warn',
      )
    }
    this.preparePlayback(replay)
    this.bindReplayUi(replay)
    // Pre-compute thumbnail keyframes for instant hover preview
    this.buildThumbnailKeyframes()
    return true
  }

  /**
   * Atomically replace the live game with the replay's recorded world and
   * re-arm the frame loop. Presentation is rebuilt from scratch (AGENTS §2.5).
   */
  private preparePlayback(replay: Replay): void {
    // Exit any existing playback first
    this.stopPlayback()
    // Discard any in-progress recording
    this.g.recorder.reset()
    this.g.recovery.reset()
    this.g.presentation.ui.snapshotBrowser.close()
    this.g.presentation.ui.replayBrowser.close()
    this.g.playback = new PlaybackController(replay)
    this.g.playback.start(this.g.world, this.g.simulation)
    // Lie-Back-Win-Mode: attenuate God (player2) shots in coop replays.
    // playback.start() restored the world from the replay snapshot, so
    // world.player2.id is now the replay's God tank id.
    this.g.audio.player2Id = this.g.world.player2?.id ?? null
    // Replay playback is a sound-producing action, but unlike live gameplay
    // its entry points (clicking Play / Replay-Again in the browser) never
    // go through the menu handlers that call audio.init()/resume(). If the
    // AudioContext was auto-suspended (idle, backgrounded tab, or the user's
    // first interaction was just opening the replay browser) we'd get no sound
    // — intermittently. Resume it here, inside the user gesture that started
    // playback, so audio is always live. (Matches every other interactive
    // entry point in the file.)
    this.g.audio.init()
    this.g.audio.resume()
    // Presentation is disposable (AGENTS §2.5): the world was atomically
    // replaced — rebuild all visual state (particles, camera, animations).
    this.g.presentation.reset()
    this.g.presentation.markNeedsRender()
    this.g.prevWorldState = this.g.world.state
    this.g.prevStageIndex = this.g.world.stageIndex
    this.g.accumulator = 0
    this.g.lastTime = performance.now()
    this.g.scheduleFrame()
  }

  /** Wire HUD badge, canvas input, and the video-player controller callbacks. */
  private bindReplayUi(replay: Replay): void {
    // Per-replay transport state: drop the previous session's tick pill and
    // any held-arrow repeat.
    this._stepHoldDir = 0
    this.g.presentation.ui.replayController.hideTickPill()
    // Show persistent REPLAY badge in HUD + video player controller
    this.g.presentation.ui.setReplayMode(true, false, replay.metadata.difficulty)
    this.g.presentation.ui.setReplaySpeed(this.g.playback!.currentSpeed)
    this.g.presentation.ui.notify(t('toast.replayEscExit'))
    // Wire canvas click/mousemove for playback interaction
    this.g.presentation.ui.canvas.addEventListener('click', this.onReplayCanvasClick)
    this.g.presentation.ui.canvas.addEventListener('mousemove', this.onReplayCanvasMouseMove)
    // Wire the video player controller callbacks
    this.g.presentation.ui.replayController.init({
      onPlayPause: () => {
        if (!this.g.playback) return
        this.g.playback.togglePause()
        this.g.presentation.ui.setReplayMode(
          true,
          this.g.playback.isPaused,
          this.g.playback.replay?.metadata.difficulty,
        )
      },
      onSeek: (progress: number) => {
        if (!this.g.playback) return
        this.g.playback.seekTo(this.g.world, this.g.simulation, progress)
        this.g.presentation.ui.setReplayMode(
          true,
          true,
          this.g.playback.replay?.metadata.difficulty,
        )
        this.g.presentation.markNeedsRender()
      },
      onSpeedChange: (speed: number) => {
        this.setPlaybackSpeed(speed as PlaybackSpeed)
      },
      onExit: () => {
        this.stopPlayback()
        this.g.resetToMenu()
      },
      onReplayAgain: () => {
        // Replay the same replay from the beginning
        if (!this.g.playback) return
        const replay = this.g.playback.replay
        this.stopPlayback()
        if (replay) this.startPlayback(replay)
      },
      onBackToMenu: () => {
        this.stopPlayback()
        this.g.resetToMenu()
      },
      onExport: () => {
        this.exportReplay(this.g.playback?.replay)
      },
      onTickCopy: (text, ok) => {
        // Tick pill click → clipboard. Toast confirms the digits (or warns).
        this.g.presentation.ui.notify(
          ok ? t('toast.tickCopied', { tick: text }) : t('toast.tickCopyFailed'),
          ok ? 'info' : 'warn',
        )
      },
      onProgressHover: (progress: number) => {
        // Instant thumbnail from pre-computed keyframes — no simulation replay
        if (!this.g.playback || this.g.playback.isEnded) return
        const thumbData = this.g.playback.getThumbnailAt(progress)
        if (thumbData) {
          const thumbCanvas = this.g.presentation.ui.replayController.getThumbnailCanvas()
          const ctx = thumbCanvas.getContext('2d')
          if (ctx) {
            ctx.putImageData(thumbData, 0, 0)
          }
        }
      },
      onHoverStart: () => {
        /* no-op: keyframes are pre-computed at playback start */
      },
      onProgressHoverEnd: () => {
        /* no-op: keyframes are pre-computed at playback start */
      },
    })
    // Surface the Take Over entry on the HUD (consistent with 督战 / spectate)
    // instead of the old button inside the replay controller bar.
    this.g.presentation.ui.onReplayTakeover = () => this.takeOverFromReplay()
  }

  /**
   * Build thumbnail keyframes for the current replay by replaying the
   * simulation once and capturing the canvas at regular intervals.
   * Runs synchronously — the brief freeze is acceptable for instant hover.
   */
  buildThumbnailKeyframes(): void {
    if (!this.g.playback) return
    this.g.playback.buildKeyframes(
      this.g.world,
      this.g.simulation,
      (w) => {
        if (this.g.presentation.shouldRender(w)) {
          this.g.presentation.render(w, 0)
        }
      },
      () => {
        // Capture 160×160 thumbnail from the main canvas
        const canvas = this.g.presentation.ui.canvas
        const tmpCanvas = document.createElement('canvas')
        tmpCanvas.width = 160
        tmpCanvas.height = 160
        const ctx = tmpCanvas.getContext('2d')!
        ctx.drawImage(canvas, 0, 0, 160, 160)
        return ctx.getImageData(0, 0, 160, 160)
      },
    )
  }

  /**
   * Render an imported replay's final frame to a thumbnail data URL so it
   * shows a battlefield preview in the Replay Browser (native recordings
   * already capture one at game-over). Drives the LIVE simulation to the end
   * on a throwaway input, captures the canvas, then restores the live world
   * exactly (cloneWorld/restoreWorld clear transient events and re-derive the
   * difficulty/theme profile). The intermediate canvas paint is never shown
   * because all of this runs inside one task and we re-render the restored
   * world before returning.
   */
  renderImportedReplayThumbnail(replay: Replay): string | null {
    if (!replay.frames || replay.frames.length === 0) return null
    // Save the live world + input + state so we can hand the stage back.
    const savedSnap = cloneWorld(this.g.world)
    const savedInput = this.g.simulation.input
    const savedInput2 = this.g.simulation.input2
    const savedState = this.g.world.state

    let thumb: string | null = null
    try {
      // Derived-data pass: every entity allocated below is discarded when the
      // live world is handed back. Freeze the id allocator so rendering a
      // thumbnail cannot push genId forward for the rest of the session.
      withFrozenIdCounterForDiagnostics(() => {
        // Restore the replay's starting world and swap to its recorded input.
        restoreWorld(this.g.world, replay.initialSnapshot)
        const input = new ReplayInput(replay.frames)
        this.g.simulation.input = input
        // Lie-Back-Win-Mode: wire replay input2 for coop replays.
        this.g.simulation.input2 = input.input2 ?? null
        this.g.world.state = 'playing'
        // Fast-forward to the final frame (no rendering during the loop).
        while (!input.isFinished) {
          this.g.simulation.tick()
          input.advance()
        }
        // Paint the final frame and capture it as a thumbnail data URL.
        this.g.presentation.render(this.g.world, 0)
        thumb = this.g.presentation.captureThumbnail()
      })
    } catch (err) {
      console.warn('[replay] thumbnail render failed:', err)
    } finally {
      // Hand the stage back to the live game, exactly as we found it.
      restoreWorld(this.g.world, savedSnap)
      this.g.simulation.input = savedInput
      this.g.simulation.input2 = savedInput2
      this.g.world.state = savedState
      // Repaint the restored world so the canvas never holds the replay frame.
      this.g.presentation.render(this.g.world, 0)
    }
    return thumb
  }

  /**
   * Stop playback, restore real Input, clean up.
   */
  stopPlayback(): void {
    if (!this.g.playback) return
    // Leaving the replay: drop the transport extras (tick pill, held repeat).
    this._stepHoldDir = 0
    this.g.presentation.ui.replayController.hideTickPill()
    // Hand back the LIVE inputs, decoration included — see wireLiveInputs().
    this.g.playback.exit(this.g.simulation, this.g.liveInput, this.g.liveInput2)
    this.g.playback = null
    // Clear replay-sourced audio attenuation (no God tank outside playback).
    this.g.audio.player2Id = null
    // 督战: a spectate replay's snapshot carries spectate=true even if the
    // LIVE session was never spectating (opened from the browser). Re-arm the
    // Rule AI so the restored world stays AI-driven — otherwise the keyboard
    // would silently take over player1 while the SPECTATE badge still shows.
    this.g.rearmSpectateAI()
    // Hide the persistent REPLAY badge from the HUD
    this.g.presentation.ui.setReplayMode(false)
    // Drop the replay-paused label debug overlay (and its Tab-revealed tick
    // pill) — never leak either into live play / thumbnails.
    this.g.presentation.renderer.debugLabelsVisible = false
    this._tabRevealedPill = false
    // Drop the HUD Take Over callback — replay mode is over.
    this.g.presentation.ui.onReplayTakeover = null
    // Remove canvas listeners
    this.g.presentation.ui.canvas.removeEventListener('click', this.onReplayCanvasClick)
    this.g.presentation.ui.canvas.removeEventListener('mousemove', this.onReplayCanvasMouseMove)
    this.g.accumulator = 0
    this.g.lastTime = performance.now()
  }

  /**
   * §190: Take over player1 from a paused replay — switch from replay mode
   * to live play. The world stays at the current replay frame; the human
   * keyboard takes over player1. If the replay was a coop replay, the God
   * AI is re-armed for player2. If it was a spectate replay, spectate mode
   * is disabled so the human controls P1.
   */
  takeOverFromReplay(): void {
    if (!this.g.playback || !this.g.playback.isPaused) return
    // Save coop / dual-spectate state before we modify spectate flags.
    const wasCoop = this.g.world.coop
    const wasDual = this.g.world.spectateDual
    // Disable spectate if active — the human controls P1 now, not the Rule AI.
    if (this.g.world.spectate) {
      this.g.world.spectate = false
      this.g.world.spectateDual = false
      this.g.ruleInput = null
      this.g.ruleInput2 = null
      this.g.autoFireInput = null
      this.g.audio.player2Id = null
      this.g.presentation.ui.controlCenter.setSpectateState('off')
    }
    // Stop playback — swaps replay inputs back to live inputs.
    // rearmSpectateAI() inside stopPlayback is a no-op since spectate is false.
    this.stopPlayback()
    // Replay was coop OR dual-spectate: the human takes over P1 and player2
    // keeps fighting as a live Rule AI partner (躺赢 / coop mode). For a coop
    // replay `coop` is already true; for a dual-spectate replay we flip it on
    // so the recorded P2 becomes a live Rule AI instead of a frozen tank.
    if ((wasCoop || wasDual) && this.g.world.player2) {
      // §4.1: routed through the Simulation entry point.
      this.g.simulation.applyTakeover(true)
      this.g.ruleInput = new RuleAIInput(this.g.world, undefined, (world) => world.player2)
      this.g.ruleInput.reset()
      this.g.autoFireInput = new AutoFireInput(this.g.input)
      this.g.audio.player2Id = this.g.world.player2.id
      this.g.presentation.ui.controlCenter.setCoopState(true)
    }
    this.g.wireLiveInputs()
    // Ensure the world is in playing state.
    this.g.world.state = 'playing'
    // Reset presentation state for live play.
    this.g.presentation.reset()
    this.g.presentation.markNeedsRender()
    // Re-arm the loop.
    this.g.accumulator = 0
    this.g.lastTime = performance.now()
    this.g.prevWorldState = this.g.world.state
    this.g.scheduleFrame()
    // Start a fresh recording from this point.
    this.g.recorder.startNew(this.g.world)
    this.g.presentation.ui.notify(t('toast.takeoverSuccess'), 'info')
  }

  /**
   * The replay consumed all frames — stop playback but stay on the last frame.
   * The controller stays visible so the user can scrub back or exit manually.
   * We keep the rAF loop alive by NOT entering idle mode (playback acts as
   * a sentinel), so the canvas keeps rendering the final frame.
   */
  finishPlayback(): void {
    if (!this.g.playback) return
    const replay = this.g.playback.replay
    // Exit the playback controller but keep it as a sentinel so scheduleFrame()
    // keeps the rAF loop alive (the world may be in a LOW_POWER state like
    // 'gameover' which would otherwise stop the loop).
    this.g.playback.exit(this.g.simulation, this.g.liveInput, this.g.liveInput2)
    // 督战: same re-arm contract as stopPlayback — the ended replay's world
    // may carry spectate=true without a live Rule AI.
    this.g.rearmSpectateAI()
    // Hide the REPLAY badge but keep the controller visible (persistent mode)
    this.g.presentation.ui.setReplayMode(false)
    // Populate end overlay with replay metadata
    if (replay) {
      const m = replay.metadata
      const stageLabel = t('replay.endStage', {
        n: m.stage + 1,
        name: localizedStageName(m.stage),
      })
      const resultLabel =
        replay.type === 'clear' ? t('replay.result.victory') : t('replay.result.defeat')
      const durationSec = Math.floor(replay.durationMs / 1000)
      const durMin = Math.floor(durationSec / 60)
      const durSec = durationSec % 60
      const durationStr = `${durMin}:${String(durSec).padStart(2, '0')}`
      const detailParts = [
        resultLabel,
        `${t('replay.detail.score')}: ${String(m.score).padStart(6, '0')}`,
        durationStr,
        `${t('replay.detail.kills')}: ${m.killCount}/${m.enemiesTotal}`,
      ]
      this.g.presentation.ui.replayController.setEndMetadata({
        title: stageLabel,
        details: detailParts.join('  ·  '),
        result: replay.type as 'clear' | 'base' | 'died',
      })
    }
    this.g.presentation.ui.replayController.showPersistent()
    this.g.presentation.markNeedsRender()
    this.g.presentation.ui.notify(t('toast.replayFinished'))
    // DO NOT null out this.g.playback — it acts as a sentinel to keep the loop alive.
    // The loop will continue to render the final frame without ticking.
  }

  /**
   * Dedicated handler for playback keyboard (ESC, pause, speed).
   * Replaces handleStateInput() during playback so live-game shortcuts
   * (Alt+S, Alt+R, KeyP) don't fire on the replay world.
   */
  handlePlaybackInput(): void {
    if (!this.g.playback) return
    if (this.g.input.wasPressed('Escape')) {
      this.stopPlayback()
      this.g.resetToMenu()
      return
    }
    // Space — 暂停 / 继续（视频播放器惯例；Esc 已在上方 return，不会互串）。
    // 结束帧上按空格视为「从头再看一遍」：seekTo(0) 顺带经 _restoreToFrame
    // 把 id 计数器重新钉回该回放的纯净基线，然后恢复播放。
    if (this.g.input.wasPressed('Space')) {
      const pb = this.g.playback
      if (pb.isEnded) {
        pb.seekTo(this.g.world, this.g.simulation, 0)
        if (pb.isPaused) pb.togglePause()
      } else {
        pb.togglePause()
      }
      this.g.presentation.ui.setReplayMode(true, pb.isPaused, pb.replay?.metadata.difficulty)
      this.g.presentation.markNeedsRender()
    }
    // Debug overlay: Tab toggles every live tank's / power-up's id + grid
    // cell on the canvas, and surfaces the transport tick pill alongside.
    // Only while PAUSED — it annotates a frozen frame (the same frame the user
    // then scrubs with ← / →). Toggling forces a repaint because no World
    // field changes when the flag flips (on-demand render gate). The pill is
    // only auto-hidden again if Tab itself revealed it; a pill pinned earlier
    // by ← / → stepping stays (that pin is permanent for the session).
    if (this.g.playback.isPaused && this.g.input.wasPressed('Tab')) {
      const renderer = this.g.presentation.renderer
      renderer.debugLabelsVisible = !renderer.debugLabelsVisible
      const rc = this.g.presentation.ui.replayController
      if (renderer.debugLabelsVisible) {
        rc.showTickPill()
        this._tabRevealedPill = true
      } else if (this._tabRevealedPill) {
        rc.hideTickPill()
        this._tabRevealedPill = false
      }
      this.g.presentation.markNeedsRender()
    }
    // Frame-stepping: ← / → nudge ±15 ticks per press while paused; holding a
    // direction keeps nudging (continuous rewind / fast-forward). The ENDED
    // state accepts ← too — it revives the transport and dismisses the end
    // overlay (see stepReplay), matching the progress-bar scrub-back.
    if (this.g.playback.isPaused || this.g.playback.isEnded) {
      const leftEdge = this.g.input.wasPressed('ArrowLeft')
      const rightEdge = this.g.input.wasPressed('ArrowRight')
      const dir = leftEdge && !rightEdge ? -1 : rightEdge && !leftEdge ? 1 : 0
      const now = performance.now()
      if (dir !== 0) {
        // Fresh press (or direction change): step immediately, then schedule
        // the held-repeat after a short delay.
        this.stepReplay(dir)
        this._stepHoldDir = dir
        this._stepHoldNextAt = now + REPLAY_STEP_REPEAT_DELAY
      } else if (this._stepHoldDir !== 0) {
        const held =
          this._stepHoldDir < 0
            ? this.g.input.isDown('ArrowLeft')
            : this.g.input.isDown('ArrowRight')
        if (!held) {
          this._stepHoldDir = 0
        } else if (now >= this._stepHoldNextAt) {
          this.stepReplay(this._stepHoldDir)
          this._stepHoldNextAt = now + REPLAY_STEP_REPEAT_INTERVAL
        }
      }
    } else {
      this._stepHoldDir = 0
    }
    // Playback speed: ↑ faster / ↓ slower, stepped along the shared ladder.
    if (!this.g.playback.isEnded) {
      const speedDir = this.g.input.wasPressed('ArrowUp')
        ? 1
        : this.g.input.wasPressed('ArrowDown')
          ? -1
          : 0
      if (speedDir !== 0) {
        this.setPlaybackSpeed(cycleReplaySpeed(this.g.playback.currentSpeed, speedDir))
      }
    }
    // Theme cycle — Alt+T (configurable). Pauses the replay and advances to
    // the next theme. (Replay playback is presentation-only, so switching the
    // visual theme never disturbs the replay's determinism.)
    if (this.g.input.isThemePressed()) {
      this.g.themeCycle()
    }
  }

  /**
   * Nudge the paused replay cursor by `dir * REPLAY_STEP_TICKS` ticks.
   * Also pins the tick-readout pill on first use (per replay session).
   *
   * The ENDED state is included so ← scrubs away from the end overlay: the
   * backward step revives the transport and setReplayMode() below hides the
   * overlay — exactly what a progress-bar seek already does. Forward steps
   * at the last frame move nothing and are dropped before any UI churn.
   */
  private stepReplay(dir: number): void {
    const pb = this.g.playback
    if (!pb || (!pb.isPaused && !pb.isEnded)) return
    const before = pb.frame
    pb.stepTicks(this.g.world, this.g.simulation, dir * REPLAY_STEP_TICKS)
    if (pb.frame === before) return
    this.g.presentation.ui.replayController.showTickPill()
    // Stepping can consume the last frame → the loop runs finishPlayback()
    // and shows the end overlay; don't fight it here.
    if (!pb.isEnded) {
      this.g.presentation.ui.setReplayMode(true, true, pb.replay?.metadata.difficulty)
    }
    this.g.presentation.markNeedsRender()
  }

  /** Canvas click during replay → toggle play/pause and show controller. */
  onReplayCanvasClick = (): void => {
    if (!this.g.playback) return
    this.g.playback.togglePause()
    this.g.presentation.ui.setReplayMode(
      true,
      this.g.playback.isPaused,
      this.g.playback.replay?.metadata.difficulty,
    )
  }

  /** Canvas mousemove during replay → show controller and reset auto-hide. */
  onReplayCanvasMouseMove = (): void => {
    if (!this.g.playback || this.g.playback.isEnded) return
    this.g.presentation.ui.replayController.show()
    this.g.presentation.ui.setReplayMode(
      true,
      this.g.playback.isPaused,
      this.g.playback.replay?.metadata.difficulty,
    )
  }

  setPlaybackSpeed(speed: PlaybackSpeed): void {
    if (!this.g.playback || this.g.playback.currentSpeed === speed) return
    this.g.playback.setSpeed(speed)
    this.g.presentation.ui.setReplaySpeed(speed)
  }

  /** Wire the Replay Browser + Control Center replay entry. */
  wireReplayUI(): void {
    const ui = this.g.presentation.ui

    this.wireWindowReplayDrop()

    // Tab toggles the tank-label debug overlay while a replay is paused, and
    // Space toggles play/pause — both must never trigger browser defaults
    // (focus navigation / page scroll) or steal keyboard focus mid-session.
    // Capture phase + preventDefault only — propagation continues, so Input
    // still records the press into `justPressed` and the polled handlers see
    // it. (Space is normally owned via the fire binding; claiming it outright
    // also covers sessions where fire was rebound away.)
    window.addEventListener(
      'keydown',
      (e) => {
        if ((e.code === 'Tab' || e.code === 'Space') && this.g.playback) e.preventDefault()
      },
      true,
    )

    ui.replayBrowser.init({
      getReplays: () => this.g.replays.getAll(),
      onPlay: (id) => {
        const replay = this.g.replays.get(id)
        if (replay) this.startPlayback(replay)
      },
      onDelete: (id) => {
        this.g.replays.delete(id)
        ui.notify(t('toast.replayDeleted'))
      },
      onDeleteMany: (ids) => {
        if (ids.length === 0) return
        for (const id of ids) this.g.replays.delete(id)
        ui.notify(t('toast.replayDeletedMany', { n: ids.length }))
      },
      onToggleFavorite: (id) => {
        const replay = this.g.replays.get(id)
        if (!replay) return false
        const wasFavorite = replay.isFavorite
        const nowFavorite = this.g.replays.toggleFavorite(id)
        if (!wasFavorite && !nowFavorite) {
          ui.notify(t('toast.favoritesFull'), 'warn')
        }
        return nowFavorite
      },
      onClose: () => {
        // Regular screen sync resumes automatically (mirrors SnapshotBrowser).
      },
      getStorageBytes: () => Promise.resolve(this.g.replays.estimateBytes()),
      onImport: (replay) => {
        this.g.replays.addReplay(replay)
        // Imported replays carry no captured thumbnail (the browser only
        // snapshots native recordings at game-over). Render the replay's
        // final frame so the Replay Browser shows a battlefield preview.
        if (!replay.thumbnail) {
          const thumb = this.renderImportedReplayThumbnail(replay)
          if (thumb) {
            replay.thumbnail = thumb
            this.g.replays.persist(replay)
          }
        }
        ui.notify(
          t('toast.replayImported', {
            stage: replay.metadata.stage + 1,
            name: replay.metadata.stageName,
          }),
        )
      },
      onExport: (id) => {
        this.exportReplay(this.g.replays.get(id))
      },
      onExportAll: () => {
        this.exportAllReplays()
      },
    })
  }

  /**
   * Serialize a replay into the .replay file format and trigger a browser
   * download. Shared by the Replay Browser (gallery) and the in-playback
   * ReplayController export button.
   */
  exportReplay(replay: Replay | null | undefined): void {
    const ui = this.g.presentation.ui
    if (!replay) {
      ui.notify(t('toast.noReplayExport'), 'warn')
      return
    }
    const envelope = serializeReplayFile({
      source: 'browser',
      seed: replay.seed,
      initialSnapshot: replay.initialSnapshot,
      frames: replay.frames,
      totalTicks: replay.totalTicks,
      metadata: replay.metadata,
      tickHashes: replay.tickHashes,
      hashInterval: replay.hashInterval,
    })
    const filename = buildReplayFilename({
      difficulty: replay.metadata.difficulty,
      stageIndex: replay.metadata.stage,
      status: replay.type,
      lives: replay.metadata.lives,
      totalTicks: replay.totalTicks,
      seed: replay.seed,
    })
    const blob = new Blob([envelope], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    // Deferred revoke: Safari aborts large downloads if the object URL is
    // revoked synchronously after the click.
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    ui.notify(t('toast.replayExported', { filename }))
  }

  /**
   * Export every stored replay as ONE NDJSON download (one serialized
   * .replay envelope per line). Bulk path for demonstration-corpus
   * collection: N individual downloads would need N click-throughs.
   */
  exportAllReplays(): void {
    const ui = this.g.presentation.ui
    const replays = this.g.replays.getAll()
    if (replays.length === 0) {
      ui.notify(t('toast.noReplayExport'), 'warn')
      return
    }
    const lines = replays.map((replay) =>
      serializeReplayFile({
        source: 'browser',
        seed: replay.seed,
        initialSnapshot: replay.initialSnapshot,
        frames: replay.frames,
        totalTicks: replay.totalTicks,
        metadata: replay.metadata,
        tickHashes: replay.tickHashes,
        hashInterval: replay.hashInterval,
      }),
    )
    const date = new Date().toISOString().slice(0, 10)
    const filename = `bc-replays-all-${date}-${replays.length}.ndjson`
    const blob = new Blob([lines.join('\n')], { type: 'application/x-ndjson' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    // Deferred revoke (same reason as exportReplay — Safari large downloads).
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    ui.notify(t('toast.replaysExportedAll', { count: replays.length, filename }))
  }

  /** Open a local .replay file for playback (not imported to database). */
  openLocalReplay(): void {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.replay'
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (!file) return
      void this.playLocalReplayFile(file)
    })
    input.click()
  }

  /**
   * Window-level drag & drop: dropping a .replay file anywhere on the game
   * window plays it immediately (no need to open the Replay Browser first).
   *
   * The Replay Browser panel owns drops aimed at itself — that path imports
   * the file into the library — so this handler stands down while it is open.
   * `dragover`/`drop` are always default-prevented, otherwise the browser
   * navigates away to the dropped file instead.
   */
  private wireWindowReplayDrop(): void {
    const ui = this.g.presentation.ui

    const overlay = document.createElement('div')
    overlay.className = 'replay-drop-overlay'
    const card = document.createElement('div')
    card.className = 'replay-drop-card'
    overlay.appendChild(card)
    document.body.appendChild(overlay)

    const hasFiles = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') ?? false
    const hide = (): void => overlay.classList.remove('active')
    const show = (): void => {
      card.textContent = t('browser.replay.dropPlayHint')
      overlay.classList.add('active')
    }

    // dragenter/dragleave fire for every child element, so a boolean flag
    // would flicker. Count entries and only hide when the counter reaches 0.
    let depth = 0
    document.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth++
      if (!ui.replayBrowser.isOpen()) show()
    })
    document.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return
      // Always block the browser's default "navigate to the dropped file".
      e.preventDefault()
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = ui.replayBrowser.isOpen() ? 'none' : 'copy'
      }
    })
    document.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) hide()
    })
    document.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      hide()
      // The Replay Browser imports drops that land on its own panel.
      if (ui.replayBrowser.isOpen()) return
      const file = this.pickReplayFile(e.dataTransfer?.files)
      if (!file) {
        ui.notify(t('toast.replayDropInvalid'), 'warn')
        return
      }
      void this.playLocalReplayFile(file)
    })
    // Dragging out of the window never delivers the final dragleave.
    window.addEventListener('blur', () => {
      depth = 0
      hide()
    })
  }

  /** First .replay file in a drag payload / picker selection, or null. */
  private pickReplayFile(files: FileList | null | undefined): File | null {
    if (!files) return null
    for (const file of files) {
      if (isReplayFilename(file.name)) return file
    }
    return null
  }

  /** Parse and play a local .replay file (shared by picker and drag-drop). */
  private async playLocalReplayFile(file: File): Promise<void> {
    try {
      const text = await file.text()
      const result = parseReplayFile(text)
      if ('error' in result) {
        this.g.presentation.ui.notify(t('toast.replayParseError', { error: result.error }), 'warn')
        return
      }
      this.startPlayback(result.replay)
    } catch (err) {
      this.g.presentation.ui.notify(t('toast.replayReadError'), 'warn')
      console.warn('[replay] local load error:', err)
    }
  }

  /** Open the Replay Browser (Control Center button). */
  openReplayBrowser(): void {
    // The browser is never blocked by the current screen — it layers over any
    // static state (menu / paused / MISSION FAILED recovery / gameover) as a
    // fixed z-index-30 modal, and a live game is paused below first. This
    // guard is a regression pin: it once early-returned on 'recovery'.
    if (isReplayBrowserBlocked(this.g.world.state)) return
    // A replay is playing/paused/ended → leave it and return to the menu
    // before showing the browser. Mirrors the Escape-during-playback path
    // (stopPlayback + resetToMenu). This is required: clearing this.g.playback
    // without resetting would let the LIVE simulation take over from the
    // replay's world state with the real input the very next frame.
    // resetToMenu() also closes any open modal and stops playback internally.
    if (this.g.playback) {
      this.g.resetToMenu()
    } else if (this.g.world.state === 'playing') {
      // Live game → pause first so the world doesn't run behind the modal.
      this.g.simulation.togglePause()
      this.g.snapshots.create('pause', this.g.world)
    }
    // Allowed on the MISSION FAILED (recovery) screen too: the browser is a
    // z-index-30 fixed modal and its onClose is a no-op there, so it layers
    // cleanly over the recovery menu and returns to it when closed.
    this.g.presentation.ui.replayBrowser.open()
  }
}

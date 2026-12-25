import { World } from './World'
import { Simulation } from './Simulation'
import { Input } from './Input'
import type { InputLike } from './Input'
import { SnapshotManager } from '../snapshot/SnapshotManager'
import { createDefaultStorage } from '../snapshot/storage'
import { RecoveryController } from '../snapshot/RecoveryController'
import { PresentationLayer } from '../presentation/PresentationLayer'
import { AudioManager } from '../audio/AudioManager'
import { DIFFICULTY_KEYS } from '../config/difficulty'
import { THEME_KEYS } from '../config/theme'
import { QUALITY_SPECS } from '../config/quality'
import type { GameSettings, QualityMode } from '../types'
import type { GameSnapshot } from '../snapshot/types'
import { InputRecorder } from '../replay/InputRecorder'
import { ReplayManager } from '../replay/ReplayManager'
import type { PlaybackController, PlaybackSpeed } from '../replay/PlaybackController'
import { RuleAIInput } from '../ai/RuleAIInput'
import { AutoFireInput } from './AutoFireInput'
import { canToggleCoop, canToggleSpectate } from './uiFlowGates'
import { cycleBattleSpeed } from './battleSpeed'
import { defaultMenuCursor } from './UIState'
import type { BattleSpeed } from './battleSpeed'
import { createReplayStorage } from '../replay/storage'
import { t } from '../i18n'
import { loadSettings, persistSettings } from './settings'
import type { ReplayType } from '../replay/types'
import { LoopController } from './GameLoop'
import { MenuController } from './GameMenu'
import { SnapshotController } from './GameSnapshot'
import { ReplayController } from './GameReplay'
import { AttractController } from './AttractController'
import { ensureDualSpectate as armDualSpectate } from './spectateArming'
import { ProbeController, ProbeBootError } from './ProbeController'
import { ProbeVerdictError, type ProbeBand } from '../probe/verdict'
import { ProbeManifestError, parseProbeManifestText } from '../probe/manifest'
import {
  PROBE_INDEX_PATH,
  courseNameRule,
  parseProbeCourseIndexText,
  probeManifestPath,
  type ProbeCourseIndex,
} from '../probe/index'
import { requestedProbeCourse } from '../probe/query'
import type { ProbeCourseLinks } from '../presentation/ui/ControlCenter'

/** 用户前台战斗模式快照（督战 / 躺赢）；后台演示让位时原样恢复。 */
export interface UserBattleModes {
  spectate: boolean
  dual: boolean
  coop: boolean
}

/**
 * Game — top-level orchestrator. Owns the game loop, wires all systems.
 *
 * Composition, not inheritance (plan/refactor.agy.md §1.1): the former
 * four-mixin chain + 27 throwing stubs became explicit controllers wired
 * through back-references to this orchestrator:
 *
 * - {@link LoopController}     — vsync rAF loop driver + event handlers.
 * - {@link MenuController}     — menu/pause input + theme/menu actions.
 * - {@link SnapshotController} — snapshot framework wiring + recovery flow.
 * - {@link ReplayController}   — replay record/playback/browser/export.
 *
 * Controllers read/write orchestrator state via `this.g`; cross-slice entry
 * points are real delegators below instead of type-checker appeasing stubs.
 */
export class Game {
  world: World
  input: Input
  simulation: Simulation
  presentation: PresentationLayer
  audio: AudioManager
  snapshots: SnapshotManager
  recovery: RecoveryController
  replays: ReplayManager
  recorder: InputRecorder
  /**
   * Human-opening probe (human-opening-probe.plan) — run lifecycle + session
   * pack. Inert (isActive === false) unless the page was opened with
   * `?probe=<course>&game=<n>`.
   */
  probe: ProbeController
  /** Presence flag — NOT a world state. When non-null, playback is active. */
  playback: PlaybackController | null = null

  lastTime = 0
  accumulator = 0
  running = false
  rafId = 0
  prevStageIndex = -1
  /** Previous world state, used to detect the transition into `playing`. */
  prevWorldState: World['state'] = 'menu'
  /** Timestamp of the last canvas repaint (for the render-FPS throttle). */
  _lastRenderTime = 0
  /** Render FPS cap (0 = uncapped). Driven by Performance Mode. */
  renderFpsCap = 0
  /**
   * Live battle-speed multiplier (督战 Alt+</> shortcuts). Presentation/loop
   * concern only — it scales the accumulator's ms deposition, never the
   * fixed-timestep ticks themselves, so determinism is untouched (AGENTS §2.3).
   */
  battleSpeed: BattleSpeed = 1
  /** True while the tab is hidden (loop paused by visibilitychange). */
  _hidden = false
  /**
   * Tracks whether we were in fullscreen on the previous frame so we can
   * suppress the Esc-triggered pause when the browser exits fullscreen
   * (plan §5.2: Esc double-trigger).
   */
  _wasFullscreen = false
  prevRecoveryPhase = 'idle'
  prevCountdown = 0
  /** The last manually-saved snapshot, if any — offered as the default RESUME on the start screen. */
  resumeSnapshot: GameSnapshot | null = null

  // ---- Lie-Back-Win-Mode (coop) ----
  /** Rule AI 输入 for player2 — created on demand when coop is toggled. */
  ruleInput: RuleAIInput | null = null
  /** 督战双玩家: second Rule AI input for player1 in dual spectate mode. */
  ruleInput2: RuleAIInput | null = null
  /** Auto-fire wrapper around the human input — re-armed each stage. */
  autoFireInput: AutoFireInput | null = null

  /**
   * The player-1 input the LIVE simulation must consume right now.
   * In Lie-Back-Win-Mode the raw keyboard is decorated by AutoFireInput, and
   * that decorated object — not `this.input` — is what the sim ticks on and
   * what the recorder taps (DECISIONS #75).
   */
  get liveInput(): InputLike {
    // 督战 (supervise) mode: Rule AI drives player1; the human keyboard is
    // disconnected entirely — nobody is at the controls.
    if (this.world.spectate && this.ruleInput) return this.ruleInput
    return this.autoFireInput ?? this.input
  }

  /** The player-2 input the LIVE simulation must consume — null unless coop. */
  get liveInput2(): InputLike | null {
    // 督战双玩家 (dual spectate): Rule AI also drives player2.
    if (this.world.spectateDual && this.ruleInput2) return this.ruleInput2
    // Spectate is strictly single-player (Rule AI as P1) — never a second tank.
    if (this.world.spectate) return null
    return this.ruleInput
  }

  /**
   * Point the simulation back at the live inputs. Single source of truth for
   * the wiring, so no exit path can restore only half of it (DECISIONS #76).
   * Call AFTER `ruleInput` / `autoFireInput` have been set to their new values.
   */
  wireLiveInputs(): void {
    this.simulation.input = this.liveInput
    this.simulation.input2 = this.liveInput2
  }

  /** Rolling FPS (updated once per second) — cheap regression signal. */
  fps = 0
  /**
   * Smoothed per-frame FPS (EMA, updated every loop frame) — drives the live
   * FPS badge at the canvas top-right. Unlike {@link fps} this does not wait a
   * full second, so the readout tracks mode switches / hiccups immediately.
   */
  displayFps = 0
  /** Raw (uncapped) wall-clock ms between the last two rAF ticks. */
  rawFrameDt = 0
  _frameCount = 0
  _fpsLastTime = 0
  _slowSeconds = 0

  settings: GameSettings
  difficultyIndex = 1 // classic
  themeIndex = 0

  // ---- Subsystem controllers (§1.1 composition) ----
  private readonly loopCtl: LoopController
  private readonly menuCtl: MenuController
  private readonly snapCtl: SnapshotController
  private readonly replayCtl: ReplayController
  /** 后台演示（attract mode）：菜单空闲 20s 自动开 督战×2 局，详见类头。 */
  readonly attract: AttractController

  constructor(root: HTMLElement) {
    // Controllers take a back-reference; their bodies never run during
    // construction, so partially-initialized `g` is safe here.
    this.loopCtl = new LoopController(this)
    this.menuCtl = new MenuController(this)
    this.snapCtl = new SnapshotController(this)
    this.replayCtl = new ReplayController(this)
    this.attract = new AttractController(this)
    this.settings = loadSettings()
    this.world = new World()
    this.input = new Input(this.settings.keys)
    this.simulation = new Simulation(this.world, this.input)
    this.presentation = new PresentationLayer(root, this.settings.quality)
    // Wire the live key-bindings object + persistence into the controls panel.
    this.presentation.ui.initControls(this.settings.keys, () => this.saveSettings())

    // Wire mouse-click handlers for the start screen (same World-mutating
    // paths as the keyboard menu input).
    this.presentation.ui.initMenuActions({
      selectDifficulty: (key) => this.menuSelectDifficulty(key),
      selectTheme: (key) => this.menuSelectTheme(key),
      selectLanguage: (code) => this.menuSelectLanguage(code),
      cycleStage: (dir) => this.menuCycleStage(dir),
      selectStage: (index) => this.menuSelectStage(index),
      start: () => this.menuStart(),
      resume: () => this.menuResume(),
      openControls: () => {
        if (this.world.state === 'menu') {
          this.presentation.ui.openControls()
        }
      },
    })
    // §190: Wire the spectate takeover button — the user clicks "Take Over"
    // while paused in spectate mode to take control of player1.
    this.presentation.ui.onSpectateTakeover = () => this.takeOverFromSpectate()
    // HUD "P Resume" keychip — mouse equivalent of the keyboard pause toggle.
    this.presentation.ui.onResumeClick = () => this.resumeFromPause()
    // End-screen key-cap hints (Alt+R / Enter) — same action as the keys,
    // guarded to the two states where those hints are shown.
    this.presentation.ui.onEndScreenConfirm = () => {
      if (this.world.state === 'gameover' || this.world.state === 'victory') {
        this.resetToMenu()
        // 结算界面是 0-loop 事件驱动：改完状态必须手动重绘一次静态界面，
        // 否则面板还停在 VICTORY / GAME OVER（键盘路径由 onStaticKey 兜底）。
        this.refreshStaticScreen()
      }
    }
    // MISSION FAILED recovery rows are clickable — same confirm path as Enter.
    this.presentation.ui.onRecoveryOptionSelect = (i) => this.snapCtl.selectRecoveryOption(i)
    // Duel bonus settles only once its medal animation has finished.
    this.presentation.ui.onDuelBonusSettled = () => this.world.settleDuelBonus()

    // Reflect the persisted quality tier in the UI (DPR is already applied via
    // the PresentationLayer constructor; here we set the render-FPS cap and the
    // Control Center selector state).
    this.renderFpsCap = QUALITY_SPECS[this.settings.quality].renderFpsCap
    this.presentation.ui.controlCenter.setQualityState(this.settings.quality)

    this.audio = new AudioManager()

    // Snapshot Management Framework (plan/Snapshot-Management-Framework.md)
    this.snapshots = new SnapshotManager({ backend: createDefaultStorage() })
    this.recovery = new RecoveryController(this.snapshots)
    this.wireSnapshotUI()

    // Replay System (plan/replay.md)
    this.replays = new ReplayManager({ backend: createReplayStorage() })
    this.recorder = new InputRecorder()
    this.wireReplayUI()
    this.probe = new ProbeController({ world: this.world, recorder: this.recorder })
    this.wireProbeUI()

    this.audio.setVolume(this.settings.volume)
    this.wireAudioUnlock()

    // Apply saved settings
    const savedDiffIdx = DIFFICULTY_KEYS.indexOf(this.settings.difficulty)
    if (savedDiffIdx >= 0) this.difficultyIndex = savedDiffIdx
    const savedThemeIdx = THEME_KEYS.indexOf(this.settings.theme)
    if (savedThemeIdx >= 0) this.themeIndex = savedThemeIdx

    this.world.selectDifficulty(DIFFICULTY_KEYS[this.difficultyIndex])
    this.world.selectTheme(THEME_KEYS[this.themeIndex])
  }

  /**
   * Unlock Web Audio on any user gesture, not just a menu one.
   *
   * An `AudioContext` may only be created inside a user gesture (autoplay
   * policy), which is why the menu handlers call `audio.init()`. Wiring the
   * unlock ONLY to the menu left every menu-less entry point mute for the
   * whole session: a probe run booted straight from `?probe=<course>` never
   * visits the menu, so the player's keypresses gave the page activation but
   * nothing ever created the context. `init()` is idempotent and `resume()`
   * no-ops on a running context, so the listeners stay armed: a context the
   * browser suspended in the background comes back on the next keypress too.
   */
  private wireAudioUnlock(): void {
    const unlock = (): void => {
      this.audio.init()
      this.audio.resume()
    }
    document.addEventListener('keydown', unlock)
    document.addEventListener('pointerdown', unlock)
  }

  // ---- Lie-Back-Win-Mode: coop toggle ----

  /**
   * Toggle coop mode on/off. Available from both menu and paused states.
   * When enabled: spawns Rule AI as player2 with initial difficulty stats.
   * When disabled: removes Rule AI (no life donation per Q5).
   */
  requestCoopToggle(): void {
    const w = this.world
    // 演示占用前台时，用户点「躺赢」改的是他自己的配置（userModes），不碰驻留世界。
    if (this.attract.isActive) {
      this.attract.handleCoopToggle()
      return
    }
    // Available from the menu, a paused game, and the MISSION FAILED (recovery)
    // screen so co-op can be armed before retrying. (A live 'playing' game and
    // terminal 'gameover'/'victory' states intentionally fall through to no-op.)
    if (!canToggleCoop(w.state)) return

    if (w.coop) {
      // Disable coop: World mutation deferred to Simulation (One-Author).
      this.simulation.requestCoopToggle(false)
      // Apply immediately since we are paused/menu (no tick will fire).
      w.coop = false
      w.disablePlayer2()
      // Wire AI inputs
      this.ruleInput = null
      this.autoFireInput = null
      this.wireLiveInputs()
      this.presentation.ui.notify(t('toast.coopOff'), 'info')
    } else {
      // Enable coop: World mutation deferred to Simulation (One-Author).
      this.simulation.requestCoopToggle(true)
      // 督战 (Rule AI as P1) and co-op (Rule AI as P2) are mutually exclusive —
      // enabling co-op turns supervise off so the two never fight over input.
      if (w.spectate) {
        this.simulation.requestSpectateToggle(false)
        w.spectate = false
        w.spectateDual = false
        this.ruleInput2 = null
        this.presentation.ui.controlCenter.setSpectateState('off')
      }
      // Apply immediately since we are paused/menu (no tick will fire).
      // §4.1: routed through the Simulation entry point.
      this.simulation.applyTakeover(true)
      w.enablePlayer2()
      // Wire AI inputs（Rule AI 驾驶 P2）
      this.ruleInput = new RuleAIInput(w, undefined, (world) => world.player2)
      this.ruleInput.reset()
      this.autoFireInput = new AutoFireInput(this.input)
      this.wireLiveInputs()
      this.presentation.ui.notify(t('toast.coopOn'), 'info')
      this.audio.player2Id = w.player2?.id ?? null
    }
    this.presentation.ui.controlCenter.setCoopState(w.coop)
    this.presentation.updateUI(w)
    this.presentation.markNeedsRender()
    // 正常路径下世界就是用户配置的载体：同步到 attract 的独立配置存放处。
    this.attract.recordUserModesFromWorld()
  }

  // ---- 督战 (supervise) mode: Rule AI fights as player1, no human input ----

  /** Derive the current 督战 UI mode from world state. */
  private spectateMode(): 'off' | 'single' | 'dual' {
    if (!this.world.spectate) return 'off'
    return this.world.spectateDual ? 'dual' : 'single'
  }

  /**
   * Cycle 督战 (supervise) mode through OFF → 单玩家 (x1) → 双玩家 (x2) → OFF.
   * A single Control-Center button drives all three states; the world gate
   * (menu / paused / recovery) is enforced by the underlying toggle.
   */
  cycleSpectate(): void {
    // 演示占用前台时，用户点「督战」改的是他自己的配置（userModes），
    // 不碰驻留的演示世界（两局互不写入）。
    if (this.attract.isActive) {
      this.attract.handleSpectateCycle()
      return
    }
    const w = this.world
    if (!canToggleSpectate(w.state)) return
    if (!w.spectate) {
      this.requestSpectateToggle(false) // OFF → x1
    } else if (!w.spectateDual) {
      this.requestSpectateToggle(true) // x1 → x2
    } else {
      this.requestSpectateToggle(true) // x2 → OFF (dual already matches the request)
    }
  }

  /**
   * Toggle supervise mode. When `dual` is true both P1 and P2 are driven by
   * Rule AI (督战双玩家). Supports in-place single↔dual switching (P1 Rule AI
   * stays alive) and turns OFF when the requested mode already matches.
   */
  requestSpectateToggle(dual = false): void {
    if (this.attract.isActive) {
      this.attract.handleSpectateCycle()
      return
    }
    const w = this.world
    if (!canToggleSpectate(w.state)) return

    if (w.spectate) {
      if (dual === w.spectateDual) {
        this.disableSpectate()
      } else {
        // Switch single <-> dual in place (P1 Rule AI stays alive).
        this.simulation.requestSpectateToggle(true)
        this.simulation.requestSpectateDualToggle(dual)
        w.spectateDual = dual
        if (dual) {
          this.enableSpectateDual()
          this.presentation.ui.notify(t('toast.spectateDualOn'), 'info')
        } else {
          this.disableSpectateDual()
          this.presentation.ui.notify(t('toast.spectateOn'), 'info')
        }
      }
    } else {
      this.enableSpectate(dual)
    }

    // Re-wire the live inputs after every spectate transition. The in-place
    // single↔dual switch above creates/disables `ruleInput2` but does NOT call
    // wireLiveInputs() on its own (unlike enableSpectate/disableSpectate).
    // Without this, simulation.input2 stays null in 督战双玩家 and player2 is
    // never driven — it sits idle live AND the InputRecorder captures an all-idle
    // P2 stream, so the replay desyncs. Idempotent for the other branches.
    this.wireLiveInputs()

    this.presentation.ui.controlCenter.setSpectateState(this.spectateMode())
    this.presentation.updateUI(w)
    this.presentation.markNeedsRender()
    // 正常路径下世界就是用户配置的载体：同步到 attract 的独立配置存放处。
    this.attract.recordUserModesFromWorld()
  }

  /** Enable supervise (Rule AI as P1). Sets `spectateDual` per `dual`. */
  private enableSpectate(dual: boolean): void {
    const w = this.world
    this.simulation.requestSpectateToggle(true)
    this.simulation.requestSpectateDualToggle(dual)
    // 督战 and co-op are mutually exclusive — exit co-op first.
    if (w.coop) {
      this.simulation.requestCoopToggle(false)
      w.coop = false
      w.disablePlayer2()
      this.presentation.ui.controlCenter.setCoopState(false)
    }
    // Apply immediately since we are paused/menu (no tick will fire).
    w.spectate = true
    // Rule AI drives player1 (default controlledTank = `w => w.player`).
    this.ruleInput = new RuleAIInput(w)
    this.ruleInput.reset()
    this.autoFireInput = null
    if (dual) {
      w.spectateDual = true
      this.enableSpectateDual()
    } else {
      w.spectateDual = false
      this.ruleInput2 = null
      this.audio.player2Id = null
    }
    this.wireLiveInputs()
    this.presentation.ui.notify(t(dual ? 'toast.spectateDualOn' : 'toast.spectateOn'), 'info')
  }

  /** Spawn player2 + create the second Rule AI (督战双玩家). Safe to call when
   *  player2 / ruleInput2 already exist (idempotent). */
  private enableSpectateDual(): void {
    const w = this.world
    if (!w.player2) {
      w.enablePlayer2()
    }
    if (!this.ruleInput2) {
      this.ruleInput2 = new RuleAIInput(w, undefined, (world) => world.player2)
      this.ruleInput2.reset()
    }
    this.audio.player2Id = w.player2?.id ?? null
  }

  /** Tear down the second Rule AI (dual→single or OFF). P1 Rule AI is untouched. */
  private disableSpectateDual(): void {
    const w = this.world
    w.spectateDual = false
    w.disablePlayer2()
    this.ruleInput2 = null
    this.audio.player2Id = null
  }

  private disableSpectate(): void {
    const w = this.world
    this.simulation.requestSpectateToggle(false)
    this.simulation.requestSpectateDualToggle(false)
    // Apply immediately since we are paused/menu (no tick will fire).
    w.spectate = false
    const wasDual = w.spectateDual
    w.spectateDual = false
    // Clean up dual spectate player2
    if (wasDual) {
      w.disablePlayer2()
    }
    // Wire AI inputs
    this.ruleInput = null
    this.ruleInput2 = null
    this.autoFireInput = null
    this.wireLiveInputs()
    this.audio.player2Id = null
    this.presentation.ui.notify(t('toast.spectateOff'), 'info')
  }

  /**
   * §190: Take over player1 from spectate mode while paused. Disables
   * spectate, wires the human keyboard as player1 input, and unpauses.
   * The Rule AI is cleaned up; if it was dual spectate, player2 is removed.
   */
  takeOverFromSpectate(): void {
    const w = this.world
    if (!w.spectate) return
    if (w.state !== 'paused') return
    const wasDual = w.spectateDual

    // Disable spectate — human controls P1 now.
    this.simulation.requestSpectateToggle(false)
    this.simulation.requestSpectateDualToggle(false)
    w.spectate = false
    w.spectateDual = false

    // Capture the dual-spectate P2 Rule AI before tearing it down — it becomes
    // the 躺赢 (coop) partner when taking over from 2x督战.
    const p2Ai = wasDual ? this.ruleInput2 : null
    this.ruleInput = null
    this.ruleInput2 = null
    this.autoFireInput = null

    if (wasDual && p2Ai && w.player2) {
      // 2x督战 → 躺赢模式 (coop): human drives P1, the Rule AI keeps driving P2.
      // Keep the already-spawned player2 (lives2 / playerLevel2 survive).
      // Setting `coop = true` also stops the deferred spectate-off apply
      // (Simulation's deferred-switch guard) from stripping player2 on the
      // next tick. §4.1: routed through the Simulation entry point.
      this.simulation.applyTakeover(true)
      this.ruleInput = p2Ai // coop partner is `ruleInput`, bound to player2
      this.autoFireInput = new AutoFireInput(this.input)
      this.presentation.ui.controlCenter.setCoopState(true)
      this.presentation.ui.notify(t('toast.coopOn'), 'info')
    }

    this.wireLiveInputs()
    this.audio.player2Id = w.player2?.id ?? null
    this.presentation.ui.controlCenter.setSpectateState('off')
    // Unpause the game.
    this.simulation.togglePause()
    this.presentation.ui.showScreen('playing')
    this.presentation.ui.notify(t('toast.takeoverSuccess'), 'info')
    this.presentation.markNeedsRender()
    this.scheduleFrame()
  }

  /**
   * Mouse path for the HUD "P Resume" keychip. Mirrors the keyboard handling
   * in MenuController.handleBattleInput: replay playback resumes through the
   * PlaybackController, everything else through the Simulation, and a parked
   * probe run stays parked exactly like the keyboard path. The final
   * refreshStaticScreen() matters: paused states are 0-loop idle, so without
   * re-arming the driver the state would flip but no frame would ever run.
   */
  resumeFromPause(): void {
    if (this.playback) {
      this.playback.togglePause()
      this.refreshStaticScreen()
      return
    }
    const w = this.world
    if (w.state !== 'paused' || this.probe.runEnded) return
    this.simulation.togglePause()
    this.audio.playPause()
    this.refreshStaticScreen()
  }

  // ---- Battle speed (Alt+> faster / Alt+< slower) ----

  /** Step the live battle speed one notch up (+1) or down (−1). */
  adjustBattleSpeed(dir: 1 | -1): void {
    const next = cycleBattleSpeed(this.battleSpeed, dir)
    if (next === this.battleSpeed) return
    this.battleSpeed = next
    this.presentation.ui.setBattleSpeed(next)
    this.presentation.ui.notify(t('toast.battleSpeed', { speed: next }), 'info')
  }

  /**
   * Re-arm the 督战 Rule AI after a replay whose snapshot carried spectate=true
   * but whose live session was never spectating (opened from the Replay
   * Browser). Without this the keyboard would silently take over player1 while
   * the SPECTATE badge still shows. No-op when spectate is off or already armed.
   */
  rearmSpectateAI(): void {
    const w = this.world
    if (!w.spectate || this.ruleInput || !w.player) return
    this.ruleInput = new RuleAIInput(w)
    this.ruleInput.reset()
    this.autoFireInput = null
    // 督战双玩家: re-arm second Rule AI for player2
    if (w.spectateDual && w.player2 && !this.ruleInput2) {
      this.ruleInput2 = new RuleAIInput(w, undefined, (world) => world.player2)
      this.ruleInput2.reset()
      this.audio.player2Id = w.player2.id
    } else {
      this.audio.player2Id = null
    }
    this.wireLiveInputs()
    this.presentation.ui.controlCenter.setSpectateState(this.spectateMode())
  }

  /**
   * Attract/demo 专用：幂等地确保 督战双玩家 已就位（不弹 toast）。与
   * {@link enableSpectate} 同口径，但允许在 `startGame` 前后各调一次 ——
   * World.startGame 会把即时 spectate 标志清回 false，第二遍在 startGame
   * 之后再立起来；pending 开关仍由 Simulation 在第一拍重放，双保险。
   * 决策本体在 {@link ./spectateArming.ts} 的纯函数里（可无头单测）。
   *
   * 演示期间世界就是 X2（刷怪上限 / P2 重生等系统按 spectateDual 走）；
   * 用户的前台设置由 AttractController 快照并在暂停/让位时经
   * {@link applyUserModes} 原样恢复，二者不混淆。
   */
  ensureDualSpectate(): void {
    armDualSpectate({
      world: this.world,
      simulation: this.simulation,
      inputs: this,
      audio: this.audio,
      enablePlayer2: () => this.world.enablePlayer2(),
      wire: () => this.wireLiveInputs(),
    })
  }

  /**
   * 把世界的战斗模式恢复成用户自己的设置（attract 暂停 / 让位时用）：重建
   * AI 输入与 pending，保证用户之后的菜单操作 / 开局与演示出现前完全一致。
   */
  applyUserModes(m: UserBattleModes): void {
    const w = this.world
    w.spectate = m.spectate
    w.spectateDual = m.dual
    w.coop = m.coop

    this.ruleInput = null
    this.ruleInput2 = null
    this.autoFireInput = null
    this.audio.player2Id = null
    this.simulation.clearPendingCoopToggle()
    this.simulation.clearPendingSpectateToggle()
    // 演示双人在「用户是单人督战 / OFF」时留下的 P2 不属于用户布局。
    if (!m.dual && !m.coop && w.player2) w.disablePlayer2()

    if (m.coop) {
      // 躺赢：人类开 P1，Rule AI 开 P2（与 requestCoopToggle 同口径）。
      this.simulation.applyTakeover(true)
      w.enablePlayer2()
      this.ruleInput = new RuleAIInput(w, undefined, (world) => world.player2)
      this.ruleInput.reset()
      this.autoFireInput = new AutoFireInput(this.input)
    } else if (m.spectate) {
      this.ruleInput = new RuleAIInput(w)
      this.ruleInput.reset()
      if (m.dual) this.enableSpectateDual()
    }
    // pending 让 startGame 之后第一拍仍按用户模式生效（与菜单手动开启同机制）。
    this.simulation.requestSpectateToggle(m.spectate)
    this.simulation.requestSpectateDualToggle(m.spectate && m.dual)
    this.wireLiveInputs()
  }

  resetToMenu(): void {
    // 回到开始菜单：退出后台演示并重新计时（用户再停留 20s 会看到新演示）。
    this.attract.enterMenu()
    this.world.resetToMenu()
    // 回到真实菜单：用户配置也以世界为准（reset 后全关），与 CC 显示一致。
    this.attract.recordUserModesFromWorld()
    this.ruleInput = null
    this.ruleInput2 = null
    this.autoFireInput = null
    this.simulation.clearPendingCoopToggle()
    this.simulation.clearPendingSpectateToggle()
    this.wireLiveInputs()
    this.audio.player2Id = null
    this.presentation.ui.controlCenter.setCoopState(false)
    this.presentation.ui.controlCenter.setSpectateState('off')
    // 督战 battle speed is a per-session viewing aid — return to ×1 on menu so
    // a fresh run never starts fast by accident.
    this.battleSpeed = 1
    this.presentation.ui.setBattleSpeed(1)
    this.recovery.reset()
    this.stopPlayback()
    this.recorder.reset()
    this.presentation.ui.snapshotBrowser.close()
    this.presentation.ui.replayBrowser.close()
    this.prevStageIndex = -1
    // Re-open the menu on its default row (NEW GAME) and render the matching
    // battlefield.
    this.world.ui.menuCursor = defaultMenuCursor(!!this.resumeSnapshot)
    this.applyMenuPreview()
    this.presentation.reset()
    this.audio.playMenuSelect()
  }

  // ---- Settings ----

  saveSettings(): void {
    this.settings.difficulty = this.world.difficultyKey
    this.settings.theme = this.world.themeKey
    persistSettings(this.settings)
  }

  setVolume(v: number): void {
    this.settings.volume = v
    this.audio.setVolume(v)
    this.saveSettings()
  }

  // ------------------------------------------------------------------
  // Cross-slice entry points — one-line delegators replacing the former
  // throwing stubs. Each routes to the owning subsystem controller.
  // ------------------------------------------------------------------

  // LoopController
  async start(): Promise<void> {
    return this.loopCtl.start()
  }

  stop(): void {
    this.attract.detach()
    this.loopCtl.stop()
  }

  requestFrame(): void {
    this.loopCtl.requestFrame()
  }

  scheduleFrame(): void {
    this.loopCtl.scheduleFrame()
  }

  refreshStaticScreen(): void {
    this.loopCtl.refreshStaticScreen()
  }

  // MenuController
  handleStateInput(): void {
    this.menuCtl.handleStateInput()
  }

  menuSelectDifficulty(key: string): void {
    this.menuCtl.menuSelectDifficulty(key)
  }

  menuSelectTheme(key: string): void {
    this.menuCtl.menuSelectTheme(key)
  }

  menuSelectLanguage(code: string): void {
    this.menuCtl.menuSelectLanguage(code)
  }

  menuCycleStage(dir: -1 | 1): void {
    this.menuCtl.menuCycleStage(dir)
  }

  menuSelectStage(index: number): void {
    this.menuCtl.menuSelectStage(index)
  }

  menuStart(): void {
    this.menuCtl.menuStart()
  }

  menuResume(): void {
    this.menuCtl.menuResume()
  }

  themePause(): void {
    this.menuCtl.themePause()
  }

  themeCycle(): void {
    this.menuCtl.themeCycle()
  }

  selectThemeByKey(key: string): void {
    this.menuCtl.selectThemeByKey(key)
  }

  setQualityMode(mode: QualityMode): void {
    this.menuCtl.setQualityMode(mode)
  }

  applyMenuPreview(): void {
    this.menuCtl.applyMenuPreview()
  }

  // SnapshotController
  wireSnapshotUI(): void {
    this.snapCtl.wireSnapshotUI()
  }

  manualSnapshot(): void {
    this.snapCtl.manualSnapshot()
  }

  startRecovery(): void {
    this.snapCtl.startRecovery()
  }

  handleRecoveryInput(): void {
    this.snapCtl.handleRecoveryInput()
  }

  // ReplayController
  finalizeRecording(type: ReplayType): void {
    this.replayCtl.finalizeRecording(type)
  }

  finishPlayback(): void {
    this.replayCtl.finishPlayback()
  }

  handlePlaybackInput(): void {
    this.replayCtl.handlePlaybackInput()
  }

  stopPlayback(): void {
    this.replayCtl.stopPlayback()
  }

  setPlaybackSpeed(speed: PlaybackSpeed): void {
    this.replayCtl.setPlaybackSpeed(speed)
  }

  wireReplayUI(): void {
    this.replayCtl.wireReplayUI()
  }

  openLocalReplay(): void {
    // 回放是前台流程：演示让位（不然后台会顶着回放继续跑）。
    this.attract.stopForRealGame()
    this.replayCtl.openLocalReplay()
  }

  openReplayBrowser(): void {
    this.attract.stopForRealGame()
    this.replayCtl.openReplayBrowser()
  }

  // ------------------------------------------------------------------
  // Human-opening probe (human-opening-probe.plan v7 §T2–§T4)
  // ------------------------------------------------------------------

  /**
   * Which manifest to fetch is decided by the query's course name
   * (`probeManifestPath`), one file per course — no course is hardcoded here.
   */

  /** Wire the session bar to the Game-layer probe controller. */
  wireProbeUI(): void {
    const ui = this.presentation.ui
    this.probe.onChange((snap) => ui.probeBar.update(snap))
    ui.probeBar.init({
      onVerdict: (band, reason) => this.submitProbeVerdict(band, reason),
      onNavigate: (delta) => this.navigateProbe(delta),
      onRetry: () => this.retryProbe(),
      onEndSession: () => this.endProbeSession(),
      onExit: () => this.exitProbe(),
    })
    ui.probeBar.hide()
  }

  /**
   * Boot a probe run from the launch query (`main.ts`, after `start()`).
   * Returns whether a run actually started; an invalid query is refused loudly
   * (illegal/unknown course / game out of range / unparseable manifest) instead
   * of half-starting.
   */
  async startProbeFromQuery(search: URLSearchParams): Promise<boolean> {
    // 探针是前台流程：演示让位，避免后台局在探针跑完后从背后冒出来。
    this.attract.stopForRealGame()
    const course = requestedProbeCourse(search)
    if (course === null) return false
    const path = probeManifestPath(course)
    if (path === null) {
      // Refused before any fetch: the course name IS the URL segment, so an
      // unvalidated name would turn the query into an arbitrary-path fetch.
      const msg = `probe course 名不合法：${JSON.stringify(course)}（${courseNameRule()}）`
      console.warn(`[probe] ${msg}`)
      this.presentation.ui.notify(msg, 'warn')
      return false
    }
    let text: string
    try {
      text = await this.fetchProbeManifestText(path)
    } catch (err) {
      console.warn(`[probe] manifest 加载失败: ${String(err)}`)
      this.presentation.ui.notify(`probe manifest 加载失败: ${String(err)}`, 'warn')
      return false
    }
    try {
      const booted = this.probe.bootFromText(search, text)
      if (!booted) return false
    } catch (err) {
      if (err instanceof ProbeBootError || err instanceof ProbeManifestError) {
        console.warn(`[probe] ${err.message}`)
        this.presentation.ui.notify(err.message, 'warn')
        return false
      }
      throw err
    }
    this.afterProbeRunChange()
    return true
  }

  /**
   * DEVELOPER → Probe Launcher: read the course index, load every course's
   * manifest, and hand the per-course game links to the Control Center
   * (display + navigation only — no probe state crosses that boundary).
   *
   * Manifests are PARSED here and never installed into the probe controller:
   * the launcher only displays, and a boot-time install of some other course's
   * manifest would leave leftovers in the controller. A course whose manifest
   * is missing/unparseable is reported and skipped, so one broken course cannot
   * hide the rest from the launcher.
   */
  async openProbeLauncher(): Promise<void> {
    const ui = this.presentation.ui
    try {
      const index = await this.fetchProbeIndex()
      const courses: ProbeCourseLinks[] = []
      for (const course of index.courses) {
        const path = probeManifestPath(course)
        if (path === null) continue // the index parser already refuses these
        try {
          const manifest = parseProbeManifestText(await this.fetchProbeManifestText(path))
          courses.push({
            course,
            games: manifest.games.map((g) => ({
              game: g.game,
              stage: g.stage,
              seed: g.seed,
              tag: g.tag,
            })),
          })
        } catch (err) {
          ui.notify(`probe 课程 ${course} 清单不可用: ${String(err)}`, 'warn')
        }
      }
      if (courses.length === 0) throw new Error('课程表里没有可用的课程')
      ui.controlCenter.setProbeCourses(courses)
    } catch (err) {
      ui.controlCenter.clearProbeLinks()
      ui.notify(`probe manifest 加载失败: ${String(err)}`, 'warn')
    }
  }

  /**
   * Re-arm the loop + presentation after a probe run (re)starts.
   *
   * `prevStageIndex` is set to the CURRENT index so the stage-change detector
   * stays quiet: probe runs always load index 0, and the detector would
   * otherwise fire after tick 1, call `recorder.startNew()` (wiping frame 1 and
   * re-snapshotting a post-tick world) and file a bogus 'stage-start' snapshot.
   */
  afterProbeRunChange(): void {
    this.prevStageIndex = this.world.stageIndex
    this.prevWorldState = this.world.state
    this.accumulator = 0
    this.lastTime = performance.now()
    this.input.reset()
    this.presentation.reset()
    this.presentation.updateUI(this.world)
    this.presentation.markNeedsRender()
    this.scheduleFrame()
  }

  /** Leave probe mode: clear the session surface and return to the menu. */
  exitProbe(): void {
    this.probe.exit()
    this.resetToMenu()
    this.refreshStaticScreen()
  }

  private submitProbeVerdict(band: ProbeBand, reason: string): void {
    const bar = this.presentation.ui.probeBar
    try {
      this.probe.submitVerdict(band, reason)
      bar.setMessage('')
    } catch (err) {
      // The protocol's single refusal: unsolvable without a reason (§4 rule 6).
      bar.setMessage(err instanceof Error ? err.message : String(err))
    }
  }

  private navigateProbe(delta: -1 | 1): void {
    this.probe.navigate(delta)
    this.afterProbeRunChange()
  }

  private retryProbe(): void {
    this.probe.retry()
    this.afterProbeRunChange()
  }

  private endProbeSession(): void {
    const ui = this.presentation.ui
    try {
      this.downloadProbePack(this.probe.buildPack())
      this.exitProbe()
    } catch (err) {
      ui.probeBar.setMessage(err instanceof ProbeVerdictError ? err.message : String(err))
    }
  }

  private downloadProbePack(pack: { filename: string; bytes: Uint8Array }): void {
    // `BlobPart` wants an ArrayBuffer-backed view; the ZIP writer returns an
    // exact-length Uint8Array, so handing over its own buffer is safe.
    const bytes = pack.bytes.buffer.slice(
      pack.bytes.byteOffset,
      pack.bytes.byteOffset + pack.bytes.byteLength,
    ) as ArrayBuffer
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }))
    const a = document.createElement('a')
    a.href = url
    a.download = pack.filename
    a.click()
    // Deferred revoke (Safari aborts large downloads on a synchronous revoke).
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  private async fetchProbeIndex(): Promise<ProbeCourseIndex> {
    const res = await fetch(PROBE_INDEX_PATH)
    if (!res.ok) throw new Error(`HTTP ${res.status} ${PROBE_INDEX_PATH}`)
    return parseProbeCourseIndexText(await res.text())
  }

  /** Fetch one course's manifest by its served path (see `probeManifestPath`). */
  private async fetchProbeManifestText(path: string): Promise<string> {
    const res = await fetch(path)
    if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`)
    return await res.text()
  }
}

import type { World } from '../../game/World'
import { RECOVERY_OPTION_COUNT } from '../../snapshot/RecoveryController'
import { t } from '../../i18n'

/** Clickable key-hint actions on the overlay screens. */
export type OverlayScreenAction = 'resume' | 'confirm'

/**
 * OverlayManager — the game-state overlay screens: PAUSED, GAME OVER,
 * STAGE CLEAR, VICTORY, and the MISSION FAILED recovery menu with its
 * countdown/fade sub-states (plan/refactor.agy.md §2.4). Extracted
 * verbatim from UIManager (§256 slice pattern).
 *
 * Screen activation (`showScreen`) stays on UIManager — it also owns the
 * overlay visibility, HUD bar visibility and footer hints that switch in
 * lockstep — but every overlay's DOM lives here.
 */
export class OverlayManager {
  readonly pauseScreen: HTMLElement
  readonly gameOverScreen: HTMLElement
  readonly stageClearScreen: HTMLElement
  readonly victoryScreen: HTMLElement
  readonly recoveryScreen: HTMLElement

  /** Nameable screen map for UIManager.showScreen(). */
  get screens(): Record<string, HTMLElement> {
    return {
      paused: this.pauseScreen,
      gameover: this.gameOverScreen,
      stageclear: this.stageClearScreen,
      victory: this.victoryScreen,
      recovery: this.recoveryScreen,
    }
  }

  private recoveryOptions: HTMLElement[] = []
  /** Per-option availability, set by Game while the recovery menu is open. */
  private recoveryAvailability: boolean[] = []

  /**
   * Mouse handler for the key-cap hint buttons (`data-overlay-action`).
   * Wired by UIManager → Game: `resume` mirrors P, `confirm` mirrors
   * Alt+R / Enter on the end screens.
   */
  onScreenAction: ((action: OverlayScreenAction) => void) | null = null

  /**
   * Mouse handler for recovery menu rows (`[data-recovery-option]`).
   * Wired by UIManager → Game: the index routes through the same confirm path
   * as keyboard Enter, so clicking a row selects AND activates it.
   */
  onRecoveryOptionClick: ((index: number) => void) | null = null

  private stageClearName: HTMLElement | null = null
  private victoryScoreEl: HTMLElement | null = null
  /** Optional "· 2P: N" segment, shown only when a second player is active. */
  private victoryScoreExtra: HTMLElement | null = null
  private victoryScore2El: HTMLElement | null = null
  private countdownNum: HTMLElement | null = null

  // Change guards — only write while actually on the screen AND when changed
  private lastStageClear = ''
  private lastVictory = ''
  private lastVictoryExtra = ''

  constructor(private readonly createElement: (tag: string, className: string) => HTMLElement) {
    this.pauseScreen = this.createPauseScreen()
    this.gameOverScreen = this.createGameOverScreen()
    this.stageClearScreen = this.createStageClearScreen()
    this.victoryScreen = this.createVictoryScreen()
    this.recoveryScreen = this.createRecoveryScreen()
    this.cacheElements()
    // Key-cap hint buttons mirror their keyboard shortcuts — clickable so the
    // end/pause screens are fully mouse-driven (see .key-btn in main.css).
    for (const screen of [this.pauseScreen, this.gameOverScreen, this.victoryScreen]) {
      this.bindScreenActions(screen)
    }
  }

  /** Wire every key-cap hint button in `screen` to {@link onScreenAction}. */
  private bindScreenActions(screen: HTMLElement): void {
    screen.querySelectorAll<HTMLButtonElement>('[data-overlay-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.onScreenAction?.(btn.dataset.overlayAction as OverlayScreenAction)
      })
    })
  }

  private createPauseScreen(): HTMLElement {
    const screen = this.createElement('div', 'ui-screen ui-paused')
    screen.innerHTML = `
      <div class="ui-panel">
        <h2 class="ui-title" data-i18n="pause.title">PAUSED</h2>
        <p class="ui-hint ui-hint-keys">
          <button type="button" class="key-btn" data-overlay-action="resume"><kbd>P</kbd></button>
          <span data-i18n="pause.hint.action">Resume</span>
        </p>
      </div>
    `
    return screen
  }

  private createGameOverScreen(): HTMLElement {
    const screen = this.createElement('div', 'ui-screen ui-gameover')
    screen.innerHTML = `
      <div class="ui-panel">
        <h2 class="ui-title ui-danger" data-i18n="gameover.title">GAME OVER</h2>
        <p class="ui-hint ui-hint-keys">
          <button type="button" class="key-btn" data-overlay-action="confirm"><kbd>Alt+R</kbd></button>
          <span class="key-sep" data-i18n="hint.or">or</span>
          <button type="button" class="key-btn" data-overlay-action="confirm"><kbd>Enter</kbd></button>
          <span data-i18n="gameover.hint.action">Return to menu</span>
        </p>
      </div>
    `
    return screen
  }

  private createStageClearScreen(): HTMLElement {
    const screen = this.createElement('div', 'ui-screen ui-stageclear')
    screen.innerHTML = `
      <div class="ui-panel">
        <h2 class="ui-title ui-success" data-i18n="stageclear.title">STAGE CLEAR</h2>
        <p class="ui-stage-name" data-stage="name">Stage 1 Complete</p>
      </div>
    `
    return screen
  }

  private createVictoryScreen(): HTMLElement {
    const screen = this.createElement('div', 'ui-screen ui-victory')
    screen.innerHTML = `
      <div class="ui-panel">
        <h2 class="ui-title ui-success" data-i18n="victory.title">VICTORY!</h2>
        <p class="ui-score-display">
          <span data-i18n="victory.score">1P</span>: <span data-victory="score">0</span><span
            class="ui-score-extra"
            data-victory="extra"
            hidden
          > · <span data-i18n="victory.score2">2P</span>: <span data-victory="score2">0</span></span>
        </p>
        <p class="ui-hint ui-hint-keys">
          <button type="button" class="key-btn" data-overlay-action="confirm"><kbd>Alt+R</kbd></button>
          <span class="key-sep" data-i18n="hint.or">or</span>
          <button type="button" class="key-btn" data-overlay-action="confirm"><kbd>Enter</kbd></button>
          <span data-i18n="victory.hint.action">Play again</span>
        </p>
      </div>
    `
    return screen
  }

  private createRecoveryScreen(): HTMLElement {
    const screen = this.createElement('div', 'ui-screen ui-recovery')
    // Four options, in RECOVERY_OPTIONS order (plan §11):
    // loadLatest · replayStage · chooseSnapshot · restartStage
    screen.innerHTML = `
      <div class="recovery-menu" data-recovery="menu">
        <h2 class="recovery-title ui-danger" data-i18n="recovery.title">SO CLOSE!</h2>
        <div class="recovery-options">
          <div class="recovery-option" data-recovery-option="0">
            <span class="recovery-option-icon">⏪</span>
            <div class="recovery-option-text">
              <span class="recovery-option-label" data-i18n="recovery.option.loadLatest.label">Turn Back Time</span>
              <span class="recovery-option-desc" data-i18n="recovery.option.loadLatest.desc">Jump back to your latest save</span>
            </div>
          </div>
          <div class="recovery-option" data-recovery-option="1">
            <span class="recovery-option-icon">↻</span>
            <div class="recovery-option-text">
              <span class="recovery-option-label" data-i18n="recovery.option.replay.label">Retry This Stage</span>
              <span class="recovery-option-desc" data-i18n="recovery.option.replay.desc">Load the save from the start of this stage</span>
            </div>
          </div>
          <div class="recovery-option" data-recovery-option="2">
            <span class="recovery-option-icon">🗂</span>
            <div class="recovery-option-text">
              <span class="recovery-option-label" data-i18n="recovery.option.choose.label">Load a Save…</span>
              <span class="recovery-option-desc" data-i18n="recovery.option.choose.desc">Browse your saves</span>
            </div>
          </div>
          <div class="recovery-option" data-recovery-option="3">
            <span class="recovery-option-icon">⚑</span>
            <div class="recovery-option-text">
              <span class="recovery-option-label" data-i18n="recovery.option.restart.label">Start Over</span>
              <span class="recovery-option-desc" data-i18n="recovery.option.restart.desc">Accept the loss and go again</span>
            </div>
          </div>
        </div>
        <div class="recovery-controls">
          <span class="recovery-control"><kbd>↑</kbd><kbd>↓</kbd><span data-i18n="recovery.controls.select">Select</span></span>
          <span class="recovery-control"><kbd>Enter</kbd><span data-i18n="recovery.controls.confirm">Confirm</span></span>
          <span class="recovery-control"><kbd>Alt+R</kbd><span data-i18n="recovery.controls.menu">Menu</span></span>
        </div>
      </div>
      <div class="recovery-countdown" data-recovery="countdown">
        <span class="countdown-number" data-recovery="countdown-number">3</span>
        <span class="countdown-label" data-i18n="recovery.countdown">READY</span>
      </div>
    `

    // Cache option elements + wire mouse activation (click = Enter on that row).
    const opts = screen.querySelectorAll('[data-recovery-option]')
    opts.forEach((el, i) => {
      this.recoveryOptions.push(el as HTMLElement)
      el.addEventListener('click', () => this.onRecoveryOptionClick?.(i))
    })

    return screen
  }

  private cacheElements(): void {
    this.stageClearName = this.stageClearScreen.querySelector('[data-stage="name"]')
    this.victoryScoreEl = this.victoryScreen.querySelector('[data-victory="score"]')
    this.victoryScoreExtra = this.victoryScreen.querySelector('[data-victory="extra"]')
    this.victoryScore2El = this.victoryScreen.querySelector('[data-victory="score2"]')
    this.countdownNum = this.recoveryScreen.querySelector('[data-recovery="countdown-number"]')
  }

  /** Reset recovery sub-state classes when leaving the recovery flow. */
  clearRecoverySubState(): void {
    this.recoveryScreen.classList.remove('fading', 'countdown')
  }

  /**
   * Publish per-option availability for the recovery menu. Called by Game
   * when entering the recovery flow (Game asks the RecoveryController —
   * the UI layer itself never inspects snapshots).
   */
  setRecoveryAvailability(availability: boolean[]): void {
    this.recoveryAvailability = availability.slice(0, RECOVERY_OPTION_COUNT)
  }

  /** Per-frame overlay text sync (stage-clear / victory / recovery states). */
  syncWorld(world: World): void {
    // Stage clear — only write while actually on the stage-clear screen, and
    // only when the text changed. Previously this rebuilt a template-literal
    // string and wrote a hidden element's textContent EVERY frame during play.
    if (world.state === 'stageclear' && this.stageClearName) {
      const txt = t('stageclear.name', { n: world.stageIndex + 1, name: world.currentStageName })
      if (txt !== this.lastStageClear) {
        this.stageClearName.textContent = txt
        this.lastStageClear = txt
      }
    }

    // Victory — same guard (only on the victory screen, only on change).
    // P1 is the headline score; when a second player (co-op / 督战) is active,
    // its own pool is shown too so neither panel can be mistaken for the other.
    if (world.state === 'victory' && this.victoryScoreEl) {
      const v = String(world.score)
      if (v !== this.lastVictory) {
        this.victoryScoreEl.textContent = v
        this.lastVictory = v
      }
      const p2Active = world.coop || world.spectateDual
      const sig = `${p2Active ? '1' : '0'}:${world.score2}`
      if (sig !== this.lastVictoryExtra) {
        if (this.victoryScoreExtra) this.victoryScoreExtra.hidden = !p2Active
        if (this.victoryScore2El) this.victoryScore2El.textContent = String(world.score2)
        this.lastVictoryExtra = sig
      }
    }

    // Recovery screen
    if (world.state === 'recovery') {
      this.updateRecovery(world)
    }
  }

  /** Update recovery overlay from world state */
  private updateRecovery(world: World): void {
    if (world.state !== 'recovery') return

    // Toggle fading / countdown classes
    this.recoveryScreen.classList.toggle('fading', world.ui.recoveryFading)

    const isCountdown = world.ui.recoveryCountdown > 0
    this.recoveryScreen.classList.toggle('countdown', isCountdown)

    // Show countdown number
    if (isCountdown) {
      if (this.countdownNum) {
        this.countdownNum.textContent = String(world.ui.recoveryCountdown)
      }
      return
    }

    // Update option selection and availability
    for (let i = 0; i < this.recoveryOptions.length; i++) {
      const opt = this.recoveryOptions[i]
      opt.classList.toggle('selected', i === world.ui.recoveryCursor)
      // Availability comes from the RecoveryController (via Game) — a
      // disabled option is greyed out but still selectable (soft-denied
      // on confirm), matching the classic menu feel.
      const available = this.recoveryAvailability[i] ?? true
      opt.classList.toggle('disabled', !available)
    }
  }
}

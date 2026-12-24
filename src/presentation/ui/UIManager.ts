import type { World } from '../../game/World'
import type { ThemeColors, KeyBindings } from '../../types'
import { localizeRoot } from '../../i18n'
import { i18n, t } from '../../i18n'

import { SnapshotBrowser } from './SnapshotBrowser'
import { ReplayBrowser } from './ReplayBrowser'
import { ControlCenter } from './ControlCenter'
import { PerfOverlay } from './PerfOverlay'
import { ReplayController } from './ReplayController'
import { ProbeBar } from './ProbeBar'
import { HudView } from './HudView'
import { PlayerHud } from './PlayerHud'
import { MenuScreen, type MenuActions } from './MenuScreen'
import { ControlsPanel } from './ControlsPanel'
import { OverlayManager } from './OverlayManager'

export type { MenuActions } from './MenuScreen'

/**
 * UIManager — orchestrates all HTML/CSS UI overlay elements (§2.4).
 * The per-concern work lives in four composed sub-controllers:
 *
 * - {@link HudView}       — HUD bar + per-frame world sync
 * - {@link MenuScreen}    — start menu rendering & interaction
 * - {@link ControlsPanel} — key-binding modal
 * - {@link OverlayManager}— pause / game over / stage clear / victory / recovery
 *
 * plus the already-extracted SnapshotBrowser / ReplayBrowser / ControlCenter /
 * PerfOverlay / ReplayController components. What remains here is assembly,
 * the shared frame orchestration (`update` → sync slices → `showScreen`),
 * theme CSS-variable propagation, i18n re-localization bridging, and toasts.
 * Never modifies the World.
 */
export class UIManager {
  private root: HTMLElement
  canvas: HTMLCanvasElement
  private overlay: HTMLElement
  private footer: HTMLElement

  // ---- Composed UI slices ----
  private hud: HudView
  /** Player-specific side panels flanking the playfield (P1 left / P2 right). */
  readonly playerHud: PlayerHud
  private menu: MenuScreen
  private controls: ControlsPanel
  private overlays: OverlayManager

  readonly replayController: ReplayController
  readonly snapshotBrowser: SnapshotBrowser
  readonly replayBrowser: ReplayBrowser
  readonly controlCenter: ControlCenter
  readonly perfOverlay: PerfOverlay
  /** Human-opening probe session bar (hidden unless a probe run is active). */
  readonly probeBar: ProbeBar

  /** Callback for the Take Over button (set by Game). */
  onSpectateTakeover: (() => void) | null = null
  /** Callback for the Take Over button while a replay is active (set by GameReplay). */
  onReplayTakeover: (() => void) | null = null
  /** Callback for the HUD "P Resume" keychip (set by Game). */
  onResumeClick: (() => void) | null = null
  /**
   * Mouse handler for the end-screen key-cap hints (Alt+R / Enter → confirm).
   * Set by Game; routed from OverlayManager.onScreenAction.
   */
  onEndScreenConfirm: (() => void) | null = null
  /**
   * Mouse handler for the MISSION FAILED recovery menu rows (index into
   * RECOVERY_OPTIONS). Set by Game; routed from OverlayManager clicks.
   */
  onRecoveryOptionSelect: ((index: number) => void) | null = null
  /** Callback when the duel-bonus medal finishes and the bonus should settle. */
  onDuelBonusSettled: ((winner: 1 | 2, amount: number) => void) | null = null

  private toastEl: HTMLElement
  private toastTimer = 0
  /** Live FPS readout pinned to the canvas top-right (HTML overlay — the canvas
   *  itself stays playfield-only, AGENTS §3). */
  private fpsBadge: HTMLElement
  private lastFpsText = ''
  /** Framed canvas row (the playfield) inside the stage frame. */
  private playRow: HTMLElement
  /**
   * Stage frame: HUD bar + canvas row in one positioned box. The player side
   * panels anchor to it (absolute, `top: 0`), so their tops stay flush with the
   * HUD's top edge no matter how tall the bar grows (pause chip, speed badge,
   * font metrics) — no measured pixel offset that can go stale.
   */
  private stageFrame: HTMLElement

  private lastThemeKey = ''

  // Start as a sentinel so the first showScreen('menu') in the constructor
  // actually applies (the guard bails when screen === currentScreen). If this
  // were pre-set to 'menu', the initial menu would never receive the
  // 'active'/'visible' classes and would render invisible on first load.
  private currentScreen = ''

  constructor(root: HTMLElement) {
    this.root = root
    this.root.className = 'game-wrapper'

    // Game container (canvas + overlay)
    const gameContainer = document.createElement('div')
    gameContainer.className = 'game-container'

    // Canvas (created by UIManager, managed by PresentationLayer)
    this.canvas = document.createElement('canvas')
    this.canvas.className = 'game-canvas'
    // Make the canvas focusable so the game can programmatically reclaim
    // keyboard focus (e.g. after a stage transition or when returning from a
    // browser overlay) instead of requiring a manual click. See Game.refocusGame.
    this.canvas.tabIndex = 0
    gameContainer.appendChild(this.canvas)

    // FPS badge — absolutely positioned over the canvas' top-right corner.
    this.fpsBadge = document.createElement('div')
    this.fpsBadge.className = 'fps-badge'
    this.fpsBadge.textContent = '– FPS'
    gameContainer.appendChild(this.fpsBadge)

    // Player panels flank the playfield (P1 left / P2 right). Both stay laid
    // out even when hidden so the canvas size is stable. They are anchored to
    // the stage frame (assembled below), not to this row.
    this.playerHud = new PlayerHud()
    // The medal animation reports completion back to the host (Game), which
    // settles the pending duel bonus into the winner's score pool.
    this.playerHud.onDuelBonusSettled = (winner, amount) =>
      this.onDuelBonusSettled?.(winner, amount)
    this.playRow = document.createElement('div')
    this.playRow.className = 'play-row'
    this.playRow.appendChild(gameContainer)

    // Overlay (covers canvas)
    this.overlay = this.createElement('div', 'ui-overlay')

    // HUD bar (above canvas) — Take Over routes to replay or spectate
    // depending on which mode is active at click time.
    this.hud = new HudView(
      this.createElement.bind(this),
      () => {
        if (this.replayController.isActive) {
          this.onReplayTakeover?.()
        } else {
          this.onSpectateTakeover?.()
        }
      },
      () => this.onResumeClick?.(),
    )

    // Menu screen (start screen)
    this.menu = new MenuScreen(this.createElement.bind(this), () => this.openControls())

    // Game-state overlay screens
    this.overlays = new OverlayManager(this.createElement.bind(this))
    // Key-cap hints on pause / game-over / victory: click mirrors the shortcut.
    this.overlays.onScreenAction = (action) => {
      if (action === 'resume') this.onResumeClick?.()
      else this.onEndScreenConfirm?.()
    }
    // Recovery menu rows are clickable too — same path as keyboard Enter.
    this.overlays.onRecoveryOptionClick = (i) => this.onRecoveryOptionSelect?.(i)

    this.overlay.appendChild(this.menu.el)
    this.overlay.appendChild(this.overlays.pauseScreen)
    this.overlay.appendChild(this.overlays.gameOverScreen)
    this.overlay.appendChild(this.overlays.stageClearScreen)
    this.overlay.appendChild(this.overlays.victoryScreen)
    this.overlay.appendChild(this.overlays.recoveryScreen)

    // Controls / key-bindings modal
    this.controls = new ControlsPanel(this.createElement.bind(this))
    this.controls.onSuperLabelsChanged = () => this.updateSuperKeyLabels()
    this.overlay.appendChild(this.controls.el)

    // Snapshot Browser (plan §12) — full-overlay modal screen
    this.snapshotBrowser = new SnapshotBrowser()
    this.overlay.appendChild(this.snapshotBrowser.screen)

    // Replay Browser (plan/replay.md) — full-overlay modal screen
    this.replayBrowser = new ReplayBrowser()
    this.overlay.appendChild(this.replayBrowser.screen)

    // Control Center sidebar (plan §13)
    this.controlCenter = new ControlCenter()
    this.root.appendChild(this.controlCenter.el)

    // Toast notifications (manual save confirmation / capacity warnings)
    this.toastEl = this.createElement('div', 'ui-toast')
    this.root.appendChild(this.toastEl)

    // Footer
    this.footer = this.createElement('div', 'footer')
    this.footer.innerHTML = `
      <span class="footer-hint"><kbd>P</kbd><span data-i18n="footer.pause">Pause</span></span>
      <span class="footer-sep">·</span>
      <span class="footer-hint"><kbd>Alt+R</kbd><span data-i18n="footer.reset">Reset</span></span>
      <span class="footer-sep">·</span>
      <span class="footer-hint"><kbd>Alt+S</kbd><span data-i18n="footer.save">Save</span></span>
      <span class="footer-sep">·</span>
      <span class="footer-hint"><kbd>Alt+&lt;</kbd><kbd>Alt+&gt;</kbd><span data-i18n="footer.speed">Speed</span></span>
    `

    // Probe session bar (human-opening-probe.plan) — hidden until a probe run
    // is active. HTML/CSS only: the canvas stays playfield-only (AGENTS §2.5).
    this.probeBar = new ProbeBar()
    this.root.appendChild(this.probeBar.el)

    // Performance Observatory (Alt+D) — fixed-position dev overlay (read-only).
    this.perfOverlay = new PerfOverlay()
    this.perfOverlay.onCopied = () => this.notify(t('toast.perfCopied'), 'info')
    this.root.appendChild(this.perfOverlay.el)

    // Assemble — the stage frame keeps the HUD bar and the canvas row in one
    // shrink-wrapped box; the side panels hang off its outer edges (absolute,
    // see `.hud-side` in main.css) so their presence never shifts the canvas.
    gameContainer.appendChild(this.overlay)
    this.stageFrame = document.createElement('div')
    this.stageFrame.className = 'stage-frame'
    this.stageFrame.appendChild(this.hud.el)
    this.stageFrame.appendChild(this.playRow)
    this.stageFrame.appendChild(this.playerHud.leftEl)
    this.stageFrame.appendChild(this.playerHud.rightEl)
    this.root.appendChild(this.stageFrame)
    this.root.appendChild(this.footer)

    // Replay Controller (video player style)
    this.replayController = new ReplayController()
    this.replayController.hide()
    this.root.appendChild(this.replayController.el)

    // Cache menu DOM elements (avoid querySelectorAll every frame)
    this.menu.cacheElements()

    this.showScreen('menu')

    // Re-localize the entire UI (including the persisted choice) on boot and
    // whenever the language changes at runtime.
    i18n.subscribe(() => this.refreshText())
    this.refreshText()
  }

  private createElement(tag: string, className: string): HTMLElement {
    const el = document.createElement(tag)
    el.className = className
    return el
  }

  /**
   * Register the menu action callbacks (mouse support). Called once from
   * Game so clicks on the start screen route through the same World-mutating
   * code paths as keyboard input. UIManager itself stays read-only.
   */
  initMenuActions(actions: MenuActions): void {
    this.menu.initMenuActions(actions)
  }

  /**
   * Tell the menu about the last manually-saved snapshot (called once after
   * boot hydration) so the RESUME row can be offered.
   */
  setResumeTarget(target: { stage: number; stageName: string; score: number } | null): void {
    this.menu.setResumeTarget(target)
  }

  /**
   * Re-localize every static string in the UI. Called once at boot and again
   * whenever the active locale changes (subscribed via `i18n.subscribe`).
   * Elements declare keys with `data-i18n`; labels built from live data are
   * refreshed explicitly by their owning slice.
   */
  refreshText(): void {
    // Localize everything under the app root, plus any overlays the
    // ReplayController appends directly to <body> (the end-of-replay card).
    localizeRoot(document.body)
    this.menu.refreshLocalized()
    // HUD stage name is built from live data (not data-i18n), so re-localize it
    // explicitly — otherwise a language switch on a static screen leaves it in
    // the previous locale until the next world sync.
    this.hud.refreshLocalized()
    // Super-item key labels (name + current binding) follow the locale.
    this.updateSuperKeyLabels()
  }

  /** Re-render the super-item key labels (bindings + locale changed). */
  private updateSuperKeyLabels(): void {
    this.playerHud.updateSuperKeyLabels(this.controls.currentBindings)
  }

  /** Apply theme colors as CSS variables — only when theme key changes */
  applyThemeIfChanged(colors: ThemeColors, themeKey: string): void {
    if (themeKey === this.lastThemeKey) return
    this.lastThemeKey = themeKey
    this.applyTheme(colors, themeKey)
  }

  /** Apply theme colors as CSS variables */
  private applyTheme(colors: ThemeColors, themeKey?: string): void {
    const root = document.documentElement
    // Toggle body classes for theme-specific CSS overrides (e.g. .ui-menu
    // text colours on dark overlay for themes whose tokens are tuned for a
    // light field — currently Modern Retro and Glacial).
    for (const key of ['modern', 'glacial']) {
      document.body.classList.toggle(`theme-${key}`, themeKey === key)
    }
    const vars: Record<string, string> = {
      '--theme-bg': colors.bgGradient
        ? `linear-gradient(180deg, ${colors.bgGradient[0]}, ${colors.bgGradient[1]})`
        : colors.bg,
      '--theme-panel-bg': colors.panelBg,
      '--theme-panel-border': colors.panelBorder,
      '--theme-panel-shadow': colors.panelShadow,
      '--theme-text-primary': colors.textPrimary,
      '--theme-text-secondary': colors.textSecondary,
      '--theme-text-muted': colors.textMuted,
      '--theme-accent-primary': colors.accentPrimary,
      '--theme-accent-secondary': colors.accentSecondary,
      '--theme-button-bg': colors.buttonBg,
      '--theme-button-hover': colors.buttonHover,
      '--theme-button-active': colors.buttonActive,
      '--theme-overlay-bg': colors.overlayBg,
      '--theme-danger': colors.danger,
      '--theme-success': colors.success,
      '--theme-hud-accent': colors.hudAccent,
    }
    for (const [key, value] of Object.entries(vars)) {
      root.style.setProperty(key, value)
    }
  }

  /** Show a specific screen, hide others */
  showScreen(screen: string): void {
    if (screen === this.currentScreen) return
    this.currentScreen = screen

    const screens: Record<string, HTMLElement> = {
      menu: this.menu.el,
      ...this.overlays.screens,
    }

    for (const [name, el] of Object.entries(screens)) {
      if (name === screen) {
        el.classList.add('active')
      } else {
        el.classList.remove('active')
      }
    }

    // Close stage dropdown when leaving menu
    if (screen !== 'menu') {
      this.menu.closeStageDropdown()
    }

    // Show/hide HUD + player side panels based on state (both hide together).
    // Only the start menu hides them: 通关/失败/暂停界面保留完整 HUD 与
    // 两侧 player面板，玩家能对照最终比分与残机。
    const chromeVisible = screen !== 'menu'
    this.hud.setVisible(chromeVisible)
    this.playerHud.setVisible(chromeVisible)

    // Pause indicator (HUD .paused badge + Take Over button) is toggled in
    // update() so it also covers replay pause, where world.state stays
    // 'playing' and the pause is owned by the ReplayController.

    // Footer hints (P Pause · Alt+R Reset · Alt+S Save) — only during gameplay,
    // not on menu / victory / recovery screens.
    this.footer.classList.toggle(
      'visible',
      screen === 'playing' ||
        screen === 'paused' ||
        screen === 'gameover' ||
        screen === 'stageclear',
    )

    // Reset recovery screen sub-state when leaving recovery
    if (screen !== 'recovery') {
      this.overlays.clearRecoverySubState()
    }

    // Show/hide overlay
    if (screen === 'playing') {
      this.overlay.classList.remove('visible')
    } else {
      this.overlay.classList.add('visible')
    }
  }

  /** Update HUD and menu display from world state */
  update(world: World, stageIndexOverride?: number): void {
    // Control Center sidebar — always live (change-guarded internally).
    this.controlCenter.update(world, stageIndexOverride)

    // FPS badge visibility: show while the battle is actually running (or a
    // replay is driving ticks). Static screens hide it — they run a deliberate
    // low-power / 0-loop cadence, so a frozen number would be misleading.
    // 后台演示同样隐藏：前排是菜单，读数不该浮在菜单外。
    const fpsVisible =
      !world.ui.attract &&
      (world.state === 'playing' ||
        world.state === 'stageclear' ||
        world.state === 'recovery' ||
        this.replayController.isActive)
    this.fpsBadge.classList.toggle('visible', fpsVisible)

    // Title decorations: follow the active theme, and run the little P1/P2
    // duel only while the start menu owns the foreground (background demo not
    // started / paused). A real game disarms it on its first UI update.
    this.menu.syncTheme(world.themeKey)
    this.menu.setDuelActive(world.state === 'menu')

    // While the controls panel is open it owns the overlay (manually
    // toggled), so skip the per-frame screen sync that would otherwise
    // re-activate the menu behind it.
    if (this.controls.isOpen()) return

    // Same for the Snapshot Browser — it owns the overlay while open.
    if (this.snapshotBrowser.isOpen()) return

    // HUD bar + player side panels (change-guarded internally).
    this.hud.syncWorld(world, stageIndexOverride)
    this.playerHud.syncWorld(world)

    // Menu state — only update when in menu
    if (world.state === 'menu') {
      this.menu.syncWorld(world)
    }

    // Stage clear / victory / recovery overlay text (each guarded internally).
    this.overlays.syncWorld(world)

    // During replay playback (and after it ends) the world can reach a
    // terminal state (gameover / victory / stageclear) by replaying the
    // original run. We must NOT surface the normal GAME OVER / VICTORY
    // popups — the replay's own centered end overlay is the canonical
    // end-of-replay UI. Keep the battlefield visible behind it.
    let screen = world.state
    if (
      this.replayController.isActive &&
      (screen === 'gameover' || screen === 'victory' || screen === 'stageclear')
    ) {
      screen = 'playing'
    }
    // 后台演示（attract mode）：前排永远是开始菜单 —— HUD / player 面板由
    // showScreen 的 chromeVisible 分支隐藏，画布上的演示在菜单背后垫场。
    if (world.ui.attract) screen = 'menu'
    // A FINISHED probe run parks the world in 'paused' (ProbeController
    // .finishRun) — a lifecycle parking spot, not a user pause. Keep the
    // battlefield visible and never surface the PAUSED overlay/badge: the
    // session bar owns the end-of-run UI, and a mid-run pause still shows
    // normally (the run only parks once its outcome is recorded).
    if (this.probeBar.isParked) screen = 'playing'
    this.showScreen(screen)

    // Take Over entry point lives on the HUD for BOTH 督战 (spectate) and
    // replay, so the two modes share one consistent control. A spectate pause
    // flips world.state to 'paused'; a replay pause is owned by the
    // ReplayController (world.state stays 'playing'), so check both.
    const replayPaused = this.replayController.isActive && this.replayController.isPaused
    this.hud.setPauseState(
      screen === 'paused' || replayPaused,
      (world.spectate && screen === 'paused') || replayPaused,
    )
  }

  /** Show or hide the persistent REPLAY indicator in the HUD center area. */
  setReplayMode(isReplay: boolean, isPaused = false, difficulty?: string): void {
    this.hud.setReplayBadge(isReplay, difficulty)
    if (isReplay) {
      this.replayController.show()
      this.replayController.setPaused(isPaused)
    } else {
      this.replayController.hide()
    }
  }

  /** Update the replay progress bar (0 → 1). */
  setReplayProgress(progress: number): void {
    this.replayController.updateProgress(progress)
  }

  /** Update the replay time display. */
  setReplayTime(currentMs: number, totalMs: number): void {
    this.replayController.updateTime(currentMs, totalMs)
  }

  /** Update the replay speed display. */
  setReplaySpeed(speed: number): void {
    this.replayController.setSpeed(speed)
  }

  /** Show the live battle-speed chip (hidden at ×1). */
  setBattleSpeed(speed: number): void {
    this.hud.setBattleSpeed(speed)
  }

  /** Play the stage-clear duel-bonus medal flight on the winner's score row. */
  showDuelBonus(winner: 1 | 2, amount: number): void {
    this.playerHud.showDuelBonus(winner, amount, this.canvas)
  }

  /** Update the live FPS readout (canvas top-right badge). Change-guarded. */
  setFps(fps: number): void {
    const text = fps > 0 ? `${Math.round(fps)} FPS` : '– FPS'
    if (text === this.lastFpsText) return
    this.lastFpsText = text
    this.fpsBadge.textContent = text
  }

  /** Toggle the developer Performance Observatory overlay (Alt+D hotkey / Control
   *  Center button). Keeps the Control Center's DEVELOPER button in sync. */
  togglePerfOverlay(): void {
    this.perfOverlay.toggle()
    this.controlCenter.setPerfState(this.perfOverlay.active)
  }

  // ---- Toast notifications ----

  /** Show a transient toast (manual save confirmations, capacity warnings). */
  notify(message: string, kind: 'info' | 'warn' = 'info'): void {
    this.toastEl.textContent = message
    this.toastEl.className = `ui-toast visible ui-toast-${kind}`
    window.clearTimeout(this.toastTimer)
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible')
    }, 2600)
  }

  /** Get the footer element */
  getFooter(): HTMLElement {
    return this.footer
  }

  // ---- Controls / Key Bindings Panel (delegates) ----

  /**
   * Wire the live key-bindings object (the same reference the Input system
   * reads) and a persistence callback. Called once from Game after the
   * PresentationLayer is constructed.
   */
  initControls(bindings: KeyBindings, onChanged: () => void): void {
    this.controls.initControls(bindings, onChanged)
  }

  /** Whether the controls panel is currently open (a UI-modal, not a world state). */
  isControlsOpen(): boolean {
    return this.controls.isOpen()
  }

  /** Expose layout elements so PresentationLayer can measure reserved vertical
   *  space when sizing the canvas. Read-only access only. */
  get hudBarEl(): HTMLElement {
    return this.hud.el
  }
  /** Left player panel (P1) — PresentationLayer reserves its width. */
  get sideLeftEl(): HTMLElement {
    return this.playerHud.leftEl
  }
  /** Right player panel (P2) — PresentationLayer reserves its width. */
  get sideRightEl(): HTMLElement {
    return this.playerHud.rightEl
  }
  get footerEl(): HTMLElement {
    return this.footer
  }

  /** Open the controls panel (modal overlay — see ControlsPanel.open). */
  openControls(): void {
    this.controls.open()
  }

  /** Close the controls panel (see ControlsPanel.close). */
  closeControls(): void {
    this.controls.close()
  }

  /**
   * Publish per-option availability for the recovery menu. Called by Game
   * when entering the recovery flow (Game asks the RecoveryController —
   * UIManager itself never inspects snapshots).
   */
  setRecoveryAvailability(availability: boolean[]): void {
    this.overlays.setRecoveryAvailability(availability)
  }
}

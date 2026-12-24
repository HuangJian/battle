import type { World } from '../../game/World'
import type { QualityMode } from '../../types'
import { THEME_DEFINITIONS } from '../../config/theme'
import { localizedStageName } from '../../config/stages'
import { QUALITY_MODES } from '../../config/quality'
import { i18n, t, localizeRoot } from '../../i18n'
import { probeGameHref } from '../../probe/query'

// ================================================================
// Control Center (plan §13)
//
// The left sidebar is the unified access point for meta-game modules:
//
//   Control Center
//   ├── Gameplay           (key bindings · wingman · autopilot · run info)
//   ├── Display            (language · theme · quality · fullscreen)
//   ├── Snapshot Manager   (manual save · snapshot browser · counts)
//   ├── Replays            (open local replay · replay browser · counts)
//   └── Developer          (debug overlay)
//
// Read-only on the World; every action is a callback into Game.
// ================================================================

/**
 * One course's worth of probe launcher links. The probe serves one course per
 * manifest (`?probe=<course>`), so the launcher renders them grouped — with
 * several courses the bare game numbers would be ambiguous.
 */
export interface ProbeCourseLinks {
  course: string
  games: readonly { game: number; stage: number; seed: number; tag: string }[]
}

export interface ControlCenterCallbacks {
  onManualSave: () => void
  onOpenBrowser: () => void
  /** Open the Replay Browser. */
  onOpenReplays: () => void
  /** Open a local .replay file (not imported to database). */
  onOpenLocalReplay?: () => void
  onOpenControls: () => void
  /** Pause the game/replay so the theme dropdown can be shown (idempotent). */
  onThemePause: () => void
  /** Cycle to the next theme (Alt+T): pauses then advances (idempotent pause). */
  onThemeCycle: () => void
  /** Switch to a specific theme by config key (dropdown pick): pauses then sets. */
  onSelectTheme: (key: string) => void
  /** Toggle the developer Performance Observatory overlay (Alt+D). */
  onTogglePerf: () => void
  /** Toggle fullscreen mode (Alt+F). */
  onToggleFullscreen: () => void
  /** Switch quality tier: 高清 / 均衡 / 性能. */
  onSelectQuality: (mode: QualityMode) => void
  /** Current quality tier (drives the selector highlight). */
  getQuality: () => QualityMode
  /** Toggle Lie-Back-Win-Mode (coop with God AI). */
  onToggleCoop: () => void
  /** Cycle 督战 (supervise) mode: OFF → 单玩家 (x1) → 双玩家 (x2) → OFF. */
  onCycleSpectate: () => void
  /**
   * Fill the DEVELOPER probe launcher with the served courses' game links. The
   * Control Center stays display+navigation only: it renders what it is given
   * (`setProbeCourses`) and never fetches or owns probe state.
   */
  onOpenProbeLauncher?: () => void
  /** Snapshot counts for the status line. */
  getCounts: () => { total: number; manual: number; manualLimit: number }
  /** Replay counts for the status line. */
  getReplayCounts: () => { total: number; favorites: number }
  /** Check if the game is currently playing (for auto-pause). */
  isPlaying: () => boolean
  /** Pause the game. */
  onPause: () => void
}

export class ControlCenter {
  readonly el: HTMLElement
  private callbacks: ControlCenterCallbacks | null = null
  private countLine: HTMLElement
  private replayCountLine: HTMLElement
  private gameplayInfo: HTMLElement
  private collapsed = false
  /** Save button — disabled when not in a gameplay state. */
  private saveBtnEl: HTMLButtonElement | null = null
  private perfBtn: HTMLButtonElement | null = null
  private perfState: HTMLElement | null = null
  private fullscreenBtn: HTMLButtonElement | null = null
  private fullscreenState: HTMLElement | null = null
  /** 画质下拉（高清 / 均衡 / 性能），与主题下拉共用控件样式。 */
  private qualityBtnEl: HTMLButtonElement | null = null
  private qualityNameEl: HTMLElement | null = null
  private qualityDropdownEl: HTMLElement | null = null
  private qualityOptionEls: HTMLElement[] = []
  private qualityDropdownOpen = false
  private coopBtn: HTMLButtonElement | null = null
  private coopState: HTMLElement | null = null
  private spectateBtn: HTMLButtonElement | null = null
  private spectateState: HTMLElement | null = null
  private langNameEl: HTMLElement | null = null

  // DISPLAY selectors — theme & quality share the same button+dropdown style
  private themeBtnEl: HTMLButtonElement | null = null
  private themeNameEl: HTMLElement | null = null
  private themeDropdownEl: HTMLElement | null = null
  private themeOptionEls: HTMLElement[] = []
  private themeDropdownOpen = false
  /** key → display name, for the live label. */
  private themeNames = new Map<string, string>()
  private lastThemeName = ''
  /** Active theme key — lets the button label follow a language switch. */
  private lastThemeKey = ''

  // Cached last-written values (avoid per-frame DOM churn)
  private lastCounts = ''
  private lastReplayCounts = ''
  private lastGameplay = ''
  private lastQuality: QualityMode | '' = ''

  constructor() {
    this.el = document.createElement('aside')
    this.el.className = 'control-center'
    this.el.innerHTML = `
      <div class="cc-header">
        <span class="cc-title" data-i18n="cc.title">CONTROL CENTER</span>
        <button class="cc-collapse" data-cc="collapse" type="button" title="Collapse" data-i18n-attr="title:cc.titleCollapse">◀</button>
      </div>
      <div class="cc-body" data-cc="body">
        <section class="cc-section">
          <h3 class="cc-section-title" data-i18n="cc.section.gameplay">GAMEPLAY</h3>
          <button class="cc-btn" data-cc="controls" type="button">
            <span data-i18n="cc.keyBindings">Key Bindings</span><span class="cc-btn-arrow">›</span>
          </button>
          <button class="cc-btn" data-cc="coop" type="button" aria-pressed="false" title="Toggle Wingman Mode (Rule AI as Player 2)" data-i18n-attr="title:cc.titleCoop">
            <span data-i18n="cc.lieBackWin">Wingman</span>
            <span class="cc-perf-meta"><span class="cc-perf-state" data-cc="coop-state">OFF</span></span>
          </button>
          <button class="cc-btn" data-cc="spectate" type="button" aria-pressed="false" title="Cycle Autopilot (Rule AI as Player 1)" data-i18n-attr="title:cc.titleSpectate">
            <span data-i18n="cc.spectate">Autopilot</span>
            <span class="cc-perf-meta"><span class="cc-perf-state" data-cc="spectate-state">OFF</span></span>
          </button>
          <div class="cc-info" data-cc="gameplay">—</div>
        </section>
        <section class="cc-section">
          <h3 class="cc-section-title" data-i18n="cc.section.display">DISPLAY</h3>
          <button class="cc-btn" data-cc="language" type="button" title="Switch language" data-i18n-attr="title:cc.titleLanguage">
            <span class="cc-select-label"><span class="cc-select-value"><span data-i18n="cc.language">Language</span>: <span data-cc="lang-name">—</span></span></span>
          </button>
          <div class="cc-select" data-cc-select="theme">
            <button class="cc-btn cc-select-btn" data-cc="theme" type="button" aria-haspopup="listbox" aria-expanded="false" title="Switch theme (Alt+T) — click to pick" data-i18n-attr="title:cc.titleTheme">
              <span class="cc-select-label"><span class="cc-select-value"><span data-i18n="cc.theme">Theme</span>: <span data-cc="theme-name">—</span></span></span>
              <kbd>Alt+T</kbd>
            </button>
            <div class="cc-select-dropdown" data-cc="theme-dropdown" hidden></div>
          </div>
          <div class="cc-select" data-cc-select="quality">
            <button class="cc-btn cc-select-btn" data-cc="quality" type="button" aria-haspopup="listbox" aria-expanded="false" title="Switch quality: HD (Retina) / Balanced / Performance" data-i18n-attr="title:cc.titleQuality">
              <span class="cc-select-label"><span class="cc-select-value"><span data-i18n="cc.quality">Quality</span>: <span data-cc="quality-name">—</span></span></span>
              <span class="cc-select-caret">▾</span>
            </button>
            <div class="cc-select-dropdown" data-cc="quality-dropdown" hidden></div>
          </div>
          <button class="cc-btn" data-cc="fullscreen" type="button" aria-pressed="false" title="Toggle fullscreen mode (Alt+F)" data-i18n-attr="title:cc.titleFullscreen">
            <span data-i18n="cc.fullscreen">Fullscreen</span>
            <span class="cc-perf-meta"><span class="cc-perf-state" data-cc="fullscreen-state">OFF</span><kbd>Alt+F</kbd></span>
          </button>
        </section>
        <section class="cc-section">
          <h3 class="cc-section-title" data-i18n="cc.section.snapshots">SNAPSHOT MANAGER</h3>
          <button class="cc-btn" data-cc="save" type="button">
            <span data-i18n="cc.save">Save Snapshot Now</span><kbd>Alt+S</kbd>
          </button>
          <button class="cc-btn" data-cc="browser" type="button">
            <span data-i18n="cc.snapshotBrowser">Snapshot Browser</span><span class="cc-btn-arrow">›</span>
          </button>
          <div class="cc-info" data-cc="counts" data-i18n="cc.noSnapshots">No snapshots</div>
        </section>
        <section class="cc-section">
          <h3 class="cc-section-title" data-i18n="cc.section.replays">REPLAYS</h3>
          <button class="cc-btn" data-cc="local-replay" type="button">
            <span data-i18n="cc.openLocalReplay">Open Local Replay</span>
            <svg class="cc-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
              <path d="M3 19l3-9h15l-3 9z"/>
            </svg>
          </button>
          <button class="cc-btn" data-cc="replays" type="button">
            <span data-i18n="cc.replayBrowser">Replay Browser</span><span class="cc-btn-arrow">›</span>
          </button>
          <div class="cc-info" data-cc="replay-counts" data-i18n="cc.noReplays">No replays</div>
        </section>
        <section class="cc-section">
          <h3 class="cc-section-title" data-i18n="cc.section.developer">DEVELOPER</h3>
          <button class="cc-btn" data-cc="perf" type="button" aria-pressed="false" title="Toggle the Performance Observatory debug HUD" data-i18n-attr="title:cc.titleDebug">
            <span data-i18n="cc.debugOverlay">Debug Overlay</span>
            <span class="cc-perf-meta"><span class="cc-perf-state" data-cc="perf-state">OFF</span><kbd>Alt+D</kbd></span>
          </button>
          <button class="cc-btn" data-cc="probe" type="button" title="Human-opening probe" data-i18n-attr="title:cc.titleProbe">
            <span data-i18n="cc.probeLauncher">Probe Launcher</span>
          </button>
          <div class="cc-probe-links" data-cc="probe-links" hidden></div>
        </section>
      </div>
    `

    this.countLine = this.el.querySelector('[data-cc="counts"]')!
    this.replayCountLine = this.el.querySelector('[data-cc="replay-counts"]')!
    this.gameplayInfo = this.el.querySelector('[data-cc="gameplay"]')!
    this.langNameEl = this.el.querySelector('[data-cc="lang-name"]')

    const wire = (sel: string, fn: () => void, autoPause = false) => {
      const btn = this.el.querySelector(sel) as HTMLButtonElement
      btn.addEventListener('click', () => {
        // Blur so Space/Enter can't re-trigger the button during gameplay.
        btn.blur()
        // Auto-pause when clicking CC buttons during active gameplay.
        if (autoPause && this.callbacks?.isPlaying()) {
          this.callbacks.onPause()
        }
        fn()
      })
    }
    this.saveBtnEl = this.el.querySelector('[data-cc="save"]') as HTMLButtonElement
    wire('[data-cc="save"]', () => this.callbacks?.onManualSave())
    wire('[data-cc="browser"]', () => this.callbacks?.onOpenBrowser(), true)
    wire('[data-cc="replays"]', () => this.callbacks?.onOpenReplays(), true)
    wire('[data-cc="local-replay"]', () => this.callbacks?.onOpenLocalReplay?.(), true)
    wire('[data-cc="controls"]', () => this.callbacks?.onOpenControls(), true)
    wire('[data-cc="language"]', () => {
      i18n.cycleLocale()
      this.updateLangName()
    })
    wire('[data-cc="perf"]', () => this.callbacks?.onTogglePerf())
    wire('[data-cc="probe"]', () => this.callbacks?.onOpenProbeLauncher?.())
    wire('[data-cc="fullscreen"]', () => this.callbacks?.onToggleFullscreen())
    wire('[data-cc="coop"]', () => this.callbacks?.onToggleCoop())
    wire('[data-cc="spectate"]', () => this.callbacks?.onCycleSpectate())

    this.perfBtn = this.el.querySelector('[data-cc="perf"]') as HTMLButtonElement
    this.perfState = this.el.querySelector('[data-cc="perf-state"]')
    this.fullscreenBtn = this.el.querySelector('[data-cc="fullscreen"]') as HTMLButtonElement
    this.fullscreenState = this.el.querySelector('[data-cc="fullscreen-state"]')
    this.coopBtn = this.el.querySelector('[data-cc="coop"]') as HTMLButtonElement
    this.coopState = this.el.querySelector('[data-cc="coop-state"]')
    this.spectateBtn = this.el.querySelector('[data-cc="spectate"]') as HTMLButtonElement
    this.spectateState = this.el.querySelector('[data-cc="spectate-state"]')

    // DISPLAY selectors — theme & quality share the same dropdown control.
    this.themeBtnEl = this.el.querySelector('[data-cc="theme"]') as HTMLButtonElement
    this.themeNameEl = this.el.querySelector('[data-cc="theme-name"]')
    this.themeDropdownEl = this.el.querySelector('[data-cc="theme-dropdown"]')
    for (const def of THEME_DEFINITIONS) {
      this.themeNames.set(def.key, def.name)
      const opt = document.createElement('div')
      opt.className = 'cc-select-option'
      opt.dataset.themeKey = def.key
      opt.setAttribute('role', 'option')
      // Two-tone swatch (accent + field colour) — Modern Retro's amber and
      // Dusk's amber accents are nearly identical on their own.
      opt.innerHTML = `<span class="cc-select-swatch" style="background:linear-gradient(135deg, ${def.colors.accentPrimary} 50%, ${def.colors.bg} 50%)"></span><span class="cc-select-option-name" data-i18n="theme.${def.key}">${t(`theme.${def.key}`)}</span>`
      opt.addEventListener('click', (e) => {
        e.stopPropagation()
        this.callbacks?.onSelectTheme(def.key)
        this.closeSelectDropdown('theme')
      })
      this.themeDropdownEl?.appendChild(opt)
      this.themeOptionEls.push(opt)
    }
    this.themeBtnEl?.addEventListener('click', () => {
      this.themeBtnEl?.blur()
      // Pause the game/replay on open (no-op if already paused / in menu).
      if (!this.themeDropdownOpen) this.callbacks?.onThemePause()
      this.toggleSelectDropdown('theme')
    })

    this.qualityBtnEl = this.el.querySelector('[data-cc="quality"]') as HTMLButtonElement
    this.qualityNameEl = this.el.querySelector('[data-cc="quality-name"]')
    this.qualityDropdownEl = this.el.querySelector('[data-cc="quality-dropdown"]')
    for (const mode of QUALITY_MODES) {
      const opt = document.createElement('div')
      opt.className = 'cc-select-option'
      opt.dataset.qualityMode = mode
      opt.setAttribute('role', 'option')
      opt.innerHTML = `<span class="cc-select-option-name" data-i18n="cc.quality.${mode}">${t(`cc.quality.${mode}`)}</span>`
      opt.addEventListener('click', (e) => {
        e.stopPropagation()
        this.callbacks?.onSelectQuality(mode)
        this.closeSelectDropdown('quality')
      })
      this.qualityDropdownEl?.appendChild(opt)
      this.qualityOptionEls.push(opt)
    }
    this.qualityBtnEl?.addEventListener('click', () => {
      this.qualityBtnEl?.blur()
      this.toggleSelectDropdown('quality')
    })

    // Close any open selector when clicking anywhere outside it.
    document.addEventListener('click', (e) => {
      if (!this.themeDropdownOpen && !this.qualityDropdownOpen) return
      const target = e.target as Node
      const inTheme = this.themeBtnEl?.contains(target) || this.themeDropdownEl?.contains(target)
      const inQuality =
        this.qualityBtnEl?.contains(target) || this.qualityDropdownEl?.contains(target)
      if (!inTheme && !inQuality) this.closeAllDropdowns()
    })

    // Language switch — keep the DISPLAY button label in sync with the active
    // locale, including changes made elsewhere (menu LANGUAGE row / hotkey).
    i18n.subscribe(() => {
      this.updateLangName()
      this.refreshSelectorNames()
    })
    this.updateLangName()

    const collapseBtn = this.el.querySelector('[data-cc="collapse"]') as HTMLButtonElement
    collapseBtn.addEventListener('click', () => {
      collapseBtn.blur()
      this.collapsed = !this.collapsed
      this.el.classList.toggle('collapsed', this.collapsed)
      collapseBtn.textContent = this.collapsed ? '▶' : '◀'
    })

    // Localize this panel's static strings (incl. the data-i18n-attr tooltips)
    // at construction, so they're correct even before UIManager.refreshText().
    localizeRoot(this.el)
  }

  init(callbacks: ControlCenterCallbacks): void {
    this.callbacks = callbacks
  }

  /** Reflect the active locale name on the DISPLAY language button. */
  private updateLangName(): void {
    if (this.langNameEl) this.langNameEl.textContent = i18n.name(i18n.locale)
  }

  /**
   * Re-render the selector BUTTON labels after a language switch. The option
   * rows carry data-i18n and are covered by UIManager.refreshText; these two
   * live labels do not, so they follow the locale explicitly.
   */
  private refreshSelectorNames(): void {
    if (this.themeNameEl && this.lastThemeKey) {
      const name = t(`theme.${this.lastThemeKey}`)
      this.themeNameEl.textContent = name || this.lastThemeKey
      this.lastThemeName = this.themeNameEl.textContent
    }
    const quality = this.callbacks?.getQuality()
    if (this.qualityNameEl && quality) {
      this.qualityNameEl.textContent = t(`cc.quality.${quality}`)
    }
  }

  /**
   * The one toggle-reflection body shared by all five set*State setters
   * (§2.5): button gets `selected` + aria-pressed, label element gets the
   * text and the `on` class.
   */
  private setToggleState(
    btn: HTMLButtonElement | null,
    state: HTMLElement | null,
    label: string,
    on: boolean,
  ): void {
    if (btn) {
      btn.classList.toggle('selected', on)
      btn.setAttribute('aria-pressed', String(on))
    }
    if (state) {
      state.textContent = label
      state.classList.toggle('on', on)
    }
  }

  /** Reflect the Performance Observatory overlay's on/off state in the
   *  DEVELOPER panel button (highlighted + ON/OFF label). Keeps the Control
   *  Center in sync whether the overlay was toggled here or via the Alt+D key. */
  setPerfState(on: boolean): void {
    this.setToggleState(this.perfBtn, this.perfState, on ? 'ON' : 'OFF', on)
  }

  /** Reflect fullscreen state in the DISPLAY panel button. */
  setFullscreenState(on: boolean): void {
    this.setToggleState(this.fullscreenBtn, this.fullscreenState, on ? 'ON' : 'OFF', on)
  }

  /** Reflect the active quality tier (高清 / 均衡 / 性能) in the dropdown. */
  setQualityState(mode: QualityMode): void {
    for (const opt of this.qualityOptionEls) {
      const on = opt.dataset.qualityMode === mode
      opt.classList.toggle('selected', on)
      opt.setAttribute('aria-selected', String(on))
    }
    const name = t(`cc.quality.${mode}`)
    if (this.qualityNameEl) this.qualityNameEl.textContent = name
    this.lastQuality = mode
  }

  /** Reflect coop (Lie-Back-Win) state in the GAMEPLAY panel button. */
  setCoopState(on: boolean): void {
    this.setToggleState(this.coopBtn, this.coopState, on ? 'ON' : 'OFF', on)
  }

  /** Reflect 督战 (supervise) state in the GAMEPLAY panel button.
   *  `mode` is one of 'off' (督战 OFF), 'single' (督战 x1 ON), 'dual' (督战 x2 ON). */
  setSpectateState(mode: 'off' | 'single' | 'dual'): void {
    const on = mode !== 'off'
    this.setToggleState(
      this.spectateBtn,
      this.spectateState,
      mode === 'dual' ? 'x2' : mode === 'single' ? 'x1' : 'OFF',
      on,
    )
  }

  /**
   * Render the probe launcher's game links (display + navigation only).
   * `<a href>` navigation is deliberate: a probe run is a fresh page load, so
   * the boot query path (`main.ts` → `ProbeController.bootFromText`) is the one
   * entry point, shared with hand-typed URLs.
   */
  setProbeCourses(courses: readonly ProbeCourseLinks[]): void {
    const box = this.el.querySelector('[data-cc="probe-links"]') as HTMLElement | null
    if (!box) return
    box.innerHTML = ''
    for (const { course, games } of courses) {
      const head = document.createElement('div')
      head.className = 'cc-probe-course'
      head.textContent = `${course}（${games.length} 局）`
      box.appendChild(head)
      for (const g of games) {
        const a = document.createElement('a')
        a.className = 'cc-btn cc-probe-link'
        a.href = probeGameHref(course, g.game)
        a.textContent = `#${g.game}  S${g.stage}  ${g.seed}  ${g.tag}`
        box.appendChild(a)
      }
    }
    box.hidden = false
  }

  /** Hide the probe launcher links (manifest unavailable). */
  clearProbeLinks(): void {
    const box = this.el.querySelector('[data-cc="probe-links"]') as HTMLElement | null
    if (!box) return
    box.innerHTML = ''
    box.hidden = true
  }

  /**
   * Toggle a DISPLAY dropdown open/closed (and the button's aria state).
   * Opening one closes the other, so at most one list is ever on screen.
   */
  private toggleSelectDropdown(kind: 'theme' | 'quality'): void {
    if (kind === 'theme') {
      const open = !this.themeDropdownOpen
      this.themeDropdownOpen = open
      this.themeDropdownEl?.classList.toggle('open', open)
      this.themeDropdownEl?.toggleAttribute('hidden', !open)
      this.themeBtnEl?.setAttribute('aria-expanded', String(open))
      if (open) this.closeSelectDropdown('quality')
    } else {
      const open = !this.qualityDropdownOpen
      this.qualityDropdownOpen = open
      this.qualityDropdownEl?.classList.toggle('open', open)
      this.qualityDropdownEl?.toggleAttribute('hidden', !open)
      this.qualityBtnEl?.setAttribute('aria-expanded', String(open))
      if (open) this.closeSelectDropdown('theme')
    }
  }

  /** Close one dropdown (after a selection or an outside click). */
  private closeSelectDropdown(kind: 'theme' | 'quality'): void {
    if (kind === 'theme' && this.themeDropdownOpen) {
      this.themeDropdownOpen = false
      this.themeDropdownEl?.classList.remove('open')
      this.themeDropdownEl?.setAttribute('hidden', '')
      this.themeBtnEl?.setAttribute('aria-expanded', 'false')
    }
    if (kind === 'quality' && this.qualityDropdownOpen) {
      this.qualityDropdownOpen = false
      this.qualityDropdownEl?.classList.remove('open')
      this.qualityDropdownEl?.setAttribute('hidden', '')
      this.qualityBtnEl?.setAttribute('aria-expanded', 'false')
    }
  }

  private closeAllDropdowns(): void {
    this.closeSelectDropdown('theme')
    this.closeSelectDropdown('quality')
  }

  /**
   * Refresh status lines from the World (cheap, change-guarded).
   * Also auto-pauses the game when any CC button is clicked during play,
   * and disables the Save button when not in a gameplay state.
   */
  update(world: World, stageIndexOverride?: number): void {
    if (!this.callbacks) return

    // Enable / disable the save button based on game state.
    const inPlay = world.state === 'playing' || world.state === 'paused'
    if (this.saveBtnEl) {
      this.saveBtnEl.disabled = !inPlay
    }

    const c = this.callbacks.getCounts()
    const countsText =
      c.total === 0
        ? t('cc.noSnapshots')
        : t('cc.counts.fmt', { total: c.total, manual: c.manual, limit: c.manualLimit })
    if (countsText !== this.lastCounts) {
      this.lastCounts = countsText
      this.countLine.textContent = countsText
    }

    const rc = this.callbacks.getReplayCounts()
    const replayText =
      rc.total === 0
        ? t('cc.noReplays')
        : rc.favorites > 0
          ? t('cc.replays.fmtFav', { total: rc.total, fav: rc.favorites })
          : t('cc.replays.fmt', { total: rc.total })
    if (replayText !== this.lastReplayCounts) {
      this.lastReplayCounts = replayText
      this.replayCountLine.textContent = replayText
    }

    const diffName = t(`difficulty.${world.difficultyKey}`) || world.difficulty.name
    const inRun = world.state !== 'menu' && world.state !== 'victory'
    const stageIndex = stageIndexOverride ?? world.stageIndex
    const gameplayText = inRun
      ? t('cc.gameplay.inRun', {
          difficulty: diffName,
          n: String(stageIndex + 1).padStart(2, '0'),
          name: localizedStageName(stageIndex),
        })
      : t('cc.gameplay.menu', {
          difficulty: diffName,
          theme: t(`theme.${world.themeKey}`) || world.themeKey,
        })
    if (gameplayText !== this.lastGameplay) {
      this.lastGameplay = gameplayText
      this.gameplayInfo.textContent = gameplayText
    }

    // Quality tier selector highlight — follows the live setting (changed from
    // this panel, the boot restore, or anywhere else).
    const quality = this.callbacks.getQuality()
    if (quality !== this.lastQuality) {
      this.setQualityState(quality)
    }

    // Theme switcher label + dropdown highlight — only when the theme changes.
    this.lastThemeKey = world.themeKey
    const themeName =
      t(`theme.${world.themeKey}`) || this.themeNames.get(world.themeKey) || world.themeKey
    if (themeName !== this.lastThemeName) {
      this.lastThemeName = themeName
      if (this.themeNameEl) this.themeNameEl.textContent = themeName
      for (const opt of this.themeOptionEls) {
        opt.classList.toggle('selected', opt.dataset.themeKey === world.themeKey)
      }
    }
  }
}

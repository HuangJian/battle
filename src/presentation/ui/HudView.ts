import { TICK_MS } from '../../constants'
import type { World, SpawnEntry } from '../../game/World'
import { localizedStageName } from '../../config/stages'
import { SPRITE_URLS } from '../../assets/sprites'

/**
 * HudView — the global in-game HUD bar and its per-frame sync logic
 * (plan/refactor.agy.md §2.4). Owns every `[data-hud]` element that describes
 * the RUN rather than a player: hi-score, stage (+ localized name), remaining
 * enemies, freeze/fence countdowns, speed / replay / spectate badges, pause &
 * Take Over.
 *
 * Player-specific data (scores, lives, star level, inventories, shields) now
 * lives in the flanking panels owned by `PlayerHud`, so the top bar only
 * carries shared game state.
 *
 * DOM writes are change-guarded (`last*` mirrors) so a 60 FPS sync only
 * touches the DOM when a displayed value actually changed.
 */
export class HudView {
  readonly el: HTMLElement

  // Cached HUD elements
  private stageEl: HTMLElement
  /** Localized stage name shown under the stage number in the HUD center. */
  private stageNameEl: HTMLElement
  private enemiesEl: HTMLElement
  private hiScoreEl: HTMLElement
  private replayBadge: HTMLElement
  private replayDifficultyEl: HTMLElement
  /** 督战 (supervise) HUD badge — visible while God AI fights as player1. */
  private spectateBadge: HTMLElement
  /** Take Over button — visible when paused in spectate mode. */
  private takeoverBtn: HTMLElement
  /** 督战 battle-speed chip (×1.5 / ×2 / ×4) — hidden at ×1. */
  private speedChip: HTMLElement
  private speedValueEl: HTMLElement
  private buffFreeze: HTMLElement
  private buffFreezeTime: HTMLElement
  private buffFence: HTMLElement
  private buffFenceTime: HTMLElement
  private buffEmp: HTMLElement
  private buffEmpTime: HTMLElement

  // Last HUD values (avoid unnecessary textContent writes)
  private lastHiScore = -1
  private lastStage = -1
  /** Last written localized stage name, so a language switch re-renders it. */
  private lastStageName = ''
  /** Change-guard signature of the unspawned enemy queue (length + first kinds). */
  private lastEnemySig = ''
  // Buff countdowns: remaining whole seconds last written (-1 = chip hidden).
  private lastFreezeSec = -1
  private lastFenceSec = -1
  private lastEmpSec = -1
  private lastSpectate = false
  private lastBattleSpeed = 1

  /**
   * @param createElement shared element factory (owned by UIManager)
   * @param onTakeoverClick click handler for the Take Over button — the host
   *   routes it to the replay or spectate callback depending on active mode.
   * @param onResumeClick click handler for the "P Resume" control — mirrors
   *   the keyboard pause toggle for mouse users.
   */
  constructor(
    createElement: (tag: string, className: string) => HTMLElement,
    onTakeoverClick: () => void,
    onResumeClick: () => void,
  ) {
    this.el = createElement('div', 'hud-bar')
    this.el.innerHTML = `
      <div class="hud-group hud-left">
        <div class="hud-item">
          <span class="hud-label" data-i18n="hud.hi">HI</span>
          <span class="hud-value hud-hi" data-hud="hiscore">000000</span>
        </div>
      </div>
      <div class="hud-group hud-center">
        <div class="hud-item hud-replay" data-hud="replay" hidden>
          <span class="hud-label" data-i18n="hud.replayMode">REPLAY MODE</span>
          <span class="hud-replay-difficulty" data-hud="replay-difficulty"></span>
        </div>
        <div class="hud-item hud-spectate" data-hud="spectate" hidden>
          <span class="hud-spectate-dot"></span>
          <span class="hud-label" data-i18n="hud.spectate">AUTOPILOT</span>
        </div>
        <div class="hud-item hud-speed" data-hud="speed" hidden>
          <span class="hud-label" data-i18n="hud.speed">SPEED</span>
          <span class="hud-value hud-speed-value" data-hud="speed-value">×1</span>
        </div>
        <div class="hud-item hud-stage">
          <div class="hud-stage-head">
            <span class="hud-value" data-hud="stage">01</span>
          </div>
          <span class="hud-stage-name" data-hud="stage-name"></span>
        </div>
        <div class="hud-buffs" data-hud="buffs">
          <div class="buff-chip buff-freeze" data-buff="freeze" hidden>
            <span class="buff-icon">❄</span>
            <span class="buff-time" data-buff-time="freeze">0</span>
          </div>
          <div class="buff-chip buff-fence" data-buff="fence" hidden>
            <span class="buff-icon">🔧</span>
            <span class="buff-time" data-buff-time="fence">0</span>
          </div>
          <div class="buff-chip buff-emp" data-buff="emp" hidden>
            <span class="buff-icon">🔇</span>
            <span class="buff-time" data-buff-time="emp">0</span>
          </div>
        </div>
        <div class="hud-pause" data-hud="pause">
          <span class="hud-pause-title"><span class="hud-pause-dot"></span><span data-i18n="pause.title">PAUSED</span></span>
          <button class="hud-resume-btn" data-hud="resume" type="button"><kbd>P</kbd><span data-i18n="hud.resume">Resume</span></button>
        </div>
        <!-- Take Over lives OUTSIDE the pause pill (own accent button) so the
             pill stays a compact "paused + resume" status chip. -->
        <button class="hud-takeover-btn" data-hud="takeover" type="button" hidden data-i18n="hud.takeover">🎮 Take Over</button>
      </div>
      <div class="hud-group hud-right">
        <div class="hud-item hud-enemy">
          <span class="hud-label" data-i18n="hud.enemy">ENEMY</span>
          <span class="hud-enemy-icons" data-hud="enemies"></span>
        </div>
      </div>
    `

    // Cache elements (same selectors as the original UIManager constructor)
    const q = (sel: string) => this.el.querySelector(sel) as HTMLElement
    this.stageEl = q('[data-hud="stage"]')
    this.stageNameEl = q('[data-hud="stage-name"]')
    this.enemiesEl = q('[data-hud="enemies"]')
    this.hiScoreEl = q('[data-hud="hiscore"]')
    this.replayBadge = q('[data-hud="replay"]')
    this.replayDifficultyEl = q('[data-hud="replay-difficulty"]')
    this.spectateBadge = q('[data-hud="spectate"]')
    this.takeoverBtn = q('[data-hud="takeover"]')
    this.speedChip = q('[data-hud="speed"]')
    this.speedValueEl = q('[data-hud="speed-value"]')
    this.buffFreeze = q('[data-buff="freeze"]')
    this.buffFreezeTime = q('[data-buff-time="freeze"]')
    this.buffFence = q('[data-buff="fence"]')
    this.buffFenceTime = q('[data-buff-time="fence"]')
    this.buffEmp = q('[data-buff="emp"]')
    this.buffEmpTime = q('[data-buff-time="emp"]')

    // Take Over entry point — the host decides replay vs spectate routing.
    this.takeoverBtn.addEventListener('click', onTakeoverClick)
    // Mouse path for the "P Resume" keychip (mirrors the keyboard toggle).
    q('[data-hud="resume"]').addEventListener('click', onResumeClick)
  }

  /** Show/hide the whole HUD bar (menu & victory hide it). */
  setVisible(visible: boolean): void {
    this.el.classList.toggle('visible', visible)
  }

  /**
   * Re-render the localized stage name immediately after a language switch.
   * `syncWorld` would pick the new locale up on its next call, but the HUD is
   * not always in the per-frame update path (static / replay-parked screens),
   * so UIManager.refreshText calls this directly on every locale change.
   */
  refreshLocalized(): void {
    const name = localizedStageName(Math.max(0, this.lastStage))
    this.stageNameEl.textContent = name
    this.lastStageName = name
  }

  /** Show or hide the persistent REPLAY indicator in the HUD center area. */
  setReplayBadge(isReplay: boolean, difficulty?: string): void {
    this.replayBadge.hidden = !isReplay
    this.replayDifficultyEl.textContent = isReplay ? (difficulty ?? '') : ''
  }

  /** Show the live battle-speed chip (hidden at ×1). */
  setBattleSpeed(speed: number): void {
    if (speed === this.lastBattleSpeed) return
    this.lastBattleSpeed = speed
    this.speedChip.hidden = speed === 1
    this.speedValueEl.textContent = `×${speed}`
  }

  /** Toggle the `.paused` badge + Take Over button visibility (per-frame). */
  setPauseState(paused: boolean, takeoverVisible: boolean): void {
    this.el.classList.toggle('paused', paused)
    this.takeoverBtn.hidden = !takeoverVisible
  }

  /**
   * Per-frame HUD sync from world state. Change-guarded throughout — this is
   * the GLOBAL bar only; per-player values are synced by `PlayerHud`.
   */
  syncWorld(world: World, stageIndexOverride?: number): void {
    if (world.highScore !== this.lastHiScore) {
      this.hiScoreEl.textContent = String(world.highScore).padStart(6, '0')
      this.lastHiScore = world.highScore
    }
    // Replay playback: display metadata.stage while world.stageIndex keeps the
    // recorded scoring caliber (course exports run with loadIndex 0).
    const stageIndex = stageIndexOverride ?? world.stageIndex
    const prevStage = this.lastStage
    this.lastStage = stageIndex
    if (stageIndex !== prevStage) {
      this.stageEl.textContent = String(stageIndex + 1).padStart(2, '0')
      this.lastStageName = '' // force the name to re-render for the new stage
    }
    // Stage name (localized) — re-render when the stage changes OR when the
    // active language changed (the number guard above leaves same-stage
    // language switches untouched, so check the name string too).
    const stageName = localizedStageName(stageIndex)
    if (stageName !== this.lastStageName) {
      this.stageNameEl.textContent = stageName
      this.lastStageName = stageName
    }
    // Unspawned enemies, in spawn order (see renderEnemyQueue).
    this.renderEnemyQueue(world.spawnQueue)
    // 督战 (supervise) badge — synced from the World so toggle, stage restore,
    // and startGame resets all converge on the same source of truth.
    if (world.spectate !== this.lastSpectate) {
      this.lastSpectate = world.spectate
      this.spectateBadge.hidden = !world.spectate
    }

    // Global timed buffs (freeze / fence) — countdown shown outside the field.
    this.updateBuffs(world)
  }

  /**
   * Show the next unspawned enemies as icons, in spawn order: at most three
   * tank icons, then any remainder beyond three as `+N`.
   */
  private renderEnemyQueue(queue: readonly SpawnEntry[]): void {
    const n = queue.length
    const shown = Math.min(3, n)
    let sig = String(n)
    for (let i = 0; i < shown; i++) sig += `:${queue[i].kind}`
    if (sig === this.lastEnemySig) return
    this.lastEnemySig = sig

    this.enemiesEl.textContent = ''
    for (let i = 0; i < shown; i++) {
      const img = document.createElement('img')
      img.className = 'hud-enemy-icon'
      img.src = SPRITE_URLS[`tank.${queue[i].kind}`]
      img.alt = ''
      img.draggable = false
      this.enemiesEl.appendChild(img)
    }
    if (n > 3) {
      const more = document.createElement('span')
      more.className = 'hud-enemy-more'
      more.textContent = `+${n - 3}`
      this.enemiesEl.appendChild(more)
    }
  }

  /**
   * Update the global timed-buff countdown chips in the HUD: FREEZE
   * (freeze/clock pickup), FENCE (steel ring) and EMP (enemy-fire silence).
   * SHIELD is player-specific and lives in the P1 side panel with the rest of
   * the player data.
   *
   * DOM writes are keyed on the remaining WHOLE second so the text only
   * changes ~once per second, and a chip's `hidden` attribute flips only on
   * the transition to/from 0 — no per-frame DOM churn.
   */
  private updateBuffs(world: World): void {
    this.updateBuffChip(this.buffFreeze, this.buffFreezeTime, world.freezeTimer, 'freeze')

    // Fence countdown: fenceExpireFrame is absolute; convert to ms remaining.
    const fenceMs =
      world.fenceExpireFrame !== undefined && world.fenceExpireFrame > world.frame
        ? (world.fenceExpireFrame - world.frame) * TICK_MS
        : 0
    this.updateBuffChip(this.buffFence, this.buffFenceTime, fenceMs, 'fence')

    // EMP countdown: empTimer is already a ms-remaining value like freezeTimer.
    this.updateBuffChip(this.buffEmp, this.buffEmpTime, world.empTimer, 'emp')
  }

  /** Reflect a single buff's remaining time into its chip; hide it at 0. */
  private updateBuffChip(
    chip: HTMLElement,
    timeEl: HTMLElement,
    ms: number,
    which: 'freeze' | 'fence' | 'emp',
  ): void {
    const sec = ms > 0 ? Math.ceil(ms / 1000) : 0
    const last =
      which === 'freeze'
        ? this.lastFreezeSec
        : which === 'fence'
          ? this.lastFenceSec
          : this.lastEmpSec
    if (sec === last) return
    if (which === 'freeze') this.lastFreezeSec = sec
    else if (which === 'fence') this.lastFenceSec = sec
    else this.lastEmpSec = sec

    if (sec > 0) {
      timeEl.textContent = String(sec)
      chip.hidden = false
    } else {
      chip.hidden = true
    }
  }
}

/** Render a bare `KeyboardEvent.code` (no modifiers) into a short label. */
export function formatKeyCode(code: string): string {
  if (code.startsWith('Arrow')) {
    return (
      ({ ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' } as Record<string, string>)[
        code
      ] ?? code
    )
  }
  if (code === 'Space') return 'SPACE'
  if (code === 'Escape') return 'ESC'
  if (code === 'Enter') return 'ENTER'
  if (code.startsWith('Key')) return code.slice(3)
  if (code.startsWith('Digit')) return code.slice(5)
  if (code.startsWith('Numpad')) return 'NP' + code.slice(6)
  return code
}

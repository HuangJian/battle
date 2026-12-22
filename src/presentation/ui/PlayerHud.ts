import type { World } from '../../game/World'
import type { KeyBindings } from '../../types'
import { parseBinding } from '../../game/Input'
import { t } from '../../i18n'
import { SPRITE_URLS } from '../../assets/sprites'
import { formatKeyCode } from './HudView'

// ================================================================
// PlayerHud — the two side panels flanking the playfield.
//
// P1 (human) stats live left of the canvas, P2 (co-op God ally / dual
// supervise) stats live right. Global game state (stage, enemy count,
// freeze/fence timers, high score, speed, mode badges) stays in the top
// HUD bar so both players' data no longer competes for room there.
//
// Layout contract (top-aligned, symmetric):
//   title → SCORE → LIVES → STAR → [P1 super inventory] → [player buffs]
// The buff block is LAST: it can appear/disappear freely without moving
// any stat above it, and every panel shares the same rows in the same
// order so 1UP and 2UP align.
//
// Panels are laid out permanently (visibility toggles, never
// display:none) so the canvas size is stable across menu ↔ gameplay and
// no reflow is needed when a mode appears/disappears.
//
// DOM writes are change-guarded like HudView: a 60 FPS sync only touches
// textContent / hidden when a value actually changed.
// ================================================================

/** Timed per-player buffs shown in the panel (global freeze/fence stay in the HUD). */
type BuffKind = 'shield' | 'boat' | 'frenzy'

interface BuffNodes {
  chip: HTMLElement
  time: HTMLElement
}

/** Super power-ups owned by P1 (the God ally has no inventory). */
type SuperKey = 'guard' | 'frenzy' | 'sacrifice' | 'rewind'

const BUFF_ICON: Record<BuffKind, string> = {
  shield: SPRITE_URLS['item.shield'],
  boat: SPRITE_URLS['item.boat'],
  frenzy: SPRITE_URLS['item.frenzy'],
}

/**
 * Render an icon count: 1–3 copies as repeated icons, more as `icon×N`.
 * Returns '' for 0 so callers can substitute their own placeholder.
 */
function iconCount(icon: string, n: number): string {
  if (n <= 0) return ''
  if (n <= 3) return icon.repeat(n)
  return `${icon}×${n}`
}

/** Spare lives in stock — excludes the life currently on the battlefield. */
function stockLives(total: number, tank: unknown): number {
  return Math.max(0, total - (tank != null ? 1 : 0))
}

export class PlayerHud {
  readonly leftEl: HTMLElement
  readonly rightEl: HTMLElement

  // ---- P1 elements ----
  private p1ScoreEl: HTMLElement
  private p1LivesEl: HTMLElement
  private p1StarEl: HTMLElement
  private supersEl: HTMLElement
  /** Stock value label (shows `×N` when the count exceeds 3). */
  private superValues: Record<SuperKey, HTMLElement>
  /** Stock icon strip — 1–3 icons, or one icon when the count exceeds 3. */
  private superIcons: Record<SuperKey, HTMLElement>
  private superItems: HTMLElement[]
  readonly guardLabel: HTMLElement | null
  readonly frenzyLabel: HTMLElement | null
  readonly rewindLabel: HTMLElement | null

  // ---- P2 elements ----
  private p2ScoreEl: HTMLElement
  private p2LivesEl: HTMLElement
  private p2StarEl: HTMLElement

  /** Buff chips per panel (`<which>-p1` / `<which>-p2`). */
  private p1Buffs: Record<BuffKind, BuffNodes>
  private p2Buffs: Record<BuffKind, BuffNodes>

  // ---- last values (avoid redundant DOM writes) ----
  private lastP1Score = -1
  private lastP1Lives = -1
  private lastP1Star = -1
  private lastGuard = -1
  private lastFrenzy = -1
  private lastSacrifice = -1
  private lastRewind = -1
  private lastSupersHidden = false
  private lastP2Active = false
  private lastP2Score = -1
  private lastP2Lives = -1
  private lastP2Star = -1
  /** Last written whole-second value per buff chip id ('' = never written). */
  private lastBuffSec: Record<string, number> = {}

  // Score animation state (moved verbatim from the old HUD left group).
  private animatedScore = 0
  private displayScore = 0

  constructor() {
    const superRow = (key: SuperKey) => `
      <div class="hud-item hud-super">
        <span class="hud-label" data-hud-super-label="${key}"></span>
        <span class="hud-side-count">
          <span class="hud-side-icons" data-player-icons="${key}"></span>
          <span class="hud-value" data-player="${key}"></span>
        </span>
      </div>`

    const buffRow = (kind: BuffKind, panel: 'p1' | 'p2') => {
      const id = `${kind}-${panel}`
      return `
      <div class="buff-chip buff-${kind}" data-buff="${id}" hidden>
        <img class="buff-icon-img" src="${BUFF_ICON[kind]}" alt="" draggable="false" />
        <span class="buff-time" data-buff-time="${id}">0</span>
      </div>`
    }

    this.leftEl = document.createElement('section')
    this.leftEl.className = 'hud-side hud-side-left'
    this.leftEl.innerHTML = `
      <h3 class="hud-side-title" data-i18n="hud.player1">1UP</h3>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.score">SCORE</span>
        <span class="hud-value" data-player="score">000000</span>
      </div>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.lives">LIVES</span>
        <span class="hud-value hud-lives" data-player="lives">—</span>
      </div>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.star">STAR</span>
        <span class="hud-value hud-star" data-player="star">--</span>
      </div>
      <div class="hud-side-supers" data-player="supers">
        ${superRow('guard')}
        ${superRow('frenzy')}
        <div class="hud-item hud-super">
          <span class="hud-label" data-i18n="hud.sacrifice">同归</span>
          <span class="hud-side-count">
            <span class="hud-side-icons" data-player-icons="sacrifice"></span>
            <span class="hud-value" data-player="sacrifice"></span>
          </span>
        </div>
        ${superRow('rewind')}
      </div>
      <div class="hud-side-buffs" data-player="buffs">
        ${buffRow('shield', 'p1')}
        ${buffRow('boat', 'p1')}
        ${buffRow('frenzy', 'p1')}
      </div>
    `

    this.rightEl = document.createElement('section')
    this.rightEl.className = 'hud-side hud-side-right is-empty'
    this.rightEl.innerHTML = `
      <h3 class="hud-side-title" data-i18n="hud.player2">2UP</h3>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.god">GOD</span>
        <span class="hud-value" data-player="score2">—</span>
      </div>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.lives">LIVES</span>
        <span class="hud-value hud-lives" data-player="lives2">—</span>
      </div>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.star">STAR</span>
        <span class="hud-value hud-star" data-player="star2">—</span>
      </div>
      <div class="hud-side-buffs" data-player="buffs2">
        ${buffRow('shield', 'p2')}
        ${buffRow('boat', 'p2')}
        ${buffRow('frenzy', 'p2')}
      </div>
    `

    const ql = (sel: string) => this.leftEl.querySelector(sel) as HTMLElement
    const qr = (sel: string) => this.rightEl.querySelector(sel) as HTMLElement
    this.p1ScoreEl = ql('[data-player="score"]')
    this.p1LivesEl = ql('[data-player="lives"]')
    this.p1StarEl = ql('[data-player="star"]')
    this.supersEl = ql('[data-player="supers"]')
    this.superValues = {
      guard: ql('[data-player="guard"]'),
      frenzy: ql('[data-player="frenzy"]'),
      sacrifice: ql('[data-player="sacrifice"]'),
      rewind: ql('[data-player="rewind"]'),
    }
    this.superIcons = {
      guard: ql('[data-player-icons="guard"]'),
      frenzy: ql('[data-player-icons="frenzy"]'),
      sacrifice: ql('[data-player-icons="sacrifice"]'),
      rewind: ql('[data-player-icons="rewind"]'),
    }
    this.superItems = Array.from(this.leftEl.querySelectorAll('.hud-super'))
    this.guardLabel = this.leftEl.querySelector('[data-hud-super-label="guard"]')
    this.frenzyLabel = this.leftEl.querySelector('[data-hud-super-label="frenzy"]')
    this.rewindLabel = this.leftEl.querySelector('[data-hud-super-label="rewind"]')

    this.p2ScoreEl = qr('[data-player="score2"]')
    this.p2LivesEl = qr('[data-player="lives2"]')
    this.p2StarEl = qr('[data-player="star2"]')

    const buffMap = (root: HTMLElement, panel: 'p1' | 'p2') => {
      const out = {} as Record<BuffKind, BuffNodes>
      for (const kind of ['shield', 'boat', 'frenzy'] as BuffKind[]) {
        out[kind] = {
          chip: root.querySelector(`[data-buff="${kind}-${panel}"]`) as HTMLElement,
          time: root.querySelector(`[data-buff-time="${kind}-${panel}"]`) as HTMLElement,
        }
      }
      return out
    }
    this.p1Buffs = buffMap(this.leftEl, 'p1')
    this.p2Buffs = buffMap(this.rightEl, 'p2')
  }

  /** Show/hide both panels (layout is preserved via visibility, like the HUD). */
  setVisible(visible: boolean): void {
    this.leftEl.classList.toggle('visible', visible)
    this.rightEl.classList.toggle('visible', visible)
  }

  /** Re-render the super-item key labels from current bindings + locale. */
  updateSuperKeyLabels(bindings: KeyBindings): void {
    const pairs: Array<[HTMLElement | null, keyof KeyBindings, string]> = [
      [this.guardLabel, 'guard', t('hud.guard')],
      [this.frenzyLabel, 'frenzy', t('hud.frenzy')],
      [this.rewindLabel, 'rewind', t('hud.rewind')],
    ]
    for (const [el, action, name] of pairs) {
      if (el) el.textContent = `${name}<${formatKeyCode(parseBinding(bindings[action]).code)}>`
    }
  }

  /** Per-frame sync from world state (change-guarded). */
  syncWorld(world: World): void {
    // Animate score (moved verbatim from the old HUD left group).
    this.animatedScore = world.score
    if (this.displayScore !== this.animatedScore) {
      const diff = this.animatedScore - this.displayScore
      this.displayScore += Math.sign(diff) * Math.max(1, Math.abs(diff) * 0.15)
      if (Math.abs(this.animatedScore - this.displayScore) < 1) {
        this.displayScore = this.animatedScore
      }
    }
    const scoreVal = Math.round(this.displayScore)
    if (scoreVal !== this.lastP1Score) {
      this.p1ScoreEl.textContent = String(scoreVal).padStart(6, '0')
      this.lastP1Score = scoreVal
    }

    // Lives = spare stock (the life currently fighting is not counted).
    const p1Lives = stockLives(world.lives, world.player)
    if (p1Lives !== this.lastP1Lives) {
      this.p1LivesEl.textContent = iconCount('♥', p1Lives) || '0'
      this.lastP1Lives = p1Lives
    }

    const p1Stars = Math.max(0, world.playerLevel)
    if (p1Stars !== this.lastP1Star) {
      this.p1StarEl.textContent = iconCount('★', p1Stars) || '--'
      this.lastP1Star = p1Stars
    }

    // Super power-up inventory counters (DECISIONS.md §31). Hidden in
    // classic mode (no 强力道具), same rule as before.
    const hideSuper = world.rules.superDropChance === 0
    if (hideSuper !== this.lastSupersHidden) {
      this.lastSupersHidden = hideSuper
      this.supersEl.hidden = hideSuper
      for (const el of this.superItems) el.hidden = hideSuper
    }
    if (!hideSuper) {
      if (world.guardStock !== this.lastGuard) {
        this.lastGuard = world.guardStock
        this.setSuperCount('guard', world.guardStock)
      }
      if (world.frenzyStock !== this.lastFrenzy) {
        this.lastFrenzy = world.frenzyStock
        this.setSuperCount('frenzy', world.frenzyStock)
      }
      if (world.sacrificeStock !== this.lastSacrifice) {
        this.lastSacrifice = world.sacrificeStock
        this.setSuperCount('sacrifice', world.sacrificeStock)
      }
      if (world.rewindStock !== this.lastRewind) {
        this.lastRewind = world.rewindStock
        this.setSuperCount('rewind', world.rewindStock)
      }
    }

    // ---- P2 panel ----
    const p2Active = world.coop || world.spectateDual
    if (p2Active !== this.lastP2Active) {
      this.lastP2Active = p2Active
      this.rightEl.classList.toggle('is-empty', !p2Active)
      if (!p2Active) {
        // Don't leave the previous co-op run's numbers on a "dimmed" panel.
        this.p2ScoreEl.textContent = '—'
        this.p2LivesEl.textContent = '—'
        this.p2StarEl.textContent = '—'
        this.lastP2Score = -1
        this.lastP2Lives = -1
        this.lastP2Star = -1
      }
    }
    if (p2Active) {
      if (world.score2 !== this.lastP2Score) {
        this.p2ScoreEl.textContent = String(world.score2).padStart(6, '0')
        this.lastP2Score = world.score2
      }
      const p2Lives = stockLives(world.lives2, world.player2)
      if (p2Lives !== this.lastP2Lives) {
        this.p2LivesEl.textContent = iconCount('♥', p2Lives) || '0'
        this.lastP2Lives = p2Lives
      }
      const p2Stars = Math.max(0, world.playerLevel2)
      if (p2Stars !== this.lastP2Star) {
        this.p2StarEl.textContent = iconCount('★', p2Stars) || '--'
        this.lastP2Star = p2Stars
      }
    }

    // ---- Player buffs (last block: show/hide never shifts stats above) ----
    const p1 = world.player
    const p2 = world.player2
    this.updateBuff(this.p1Buffs.shield, 'shield', 'p1', p1?.alive ? (p1.shieldTimer ?? 0) : 0)
    this.updateBuff(this.p1Buffs.boat, 'boat', 'p1', p1?.alive ? (p1.boatTimer ?? 0) : 0)
    this.updateBuff(this.p1Buffs.frenzy, 'frenzy', 'p1', p1?.alive ? (p1.frenzyTimer ?? 0) : 0)
    this.updateBuff(this.p2Buffs.shield, 'shield', 'p2', p2?.alive ? (p2.shieldTimer ?? 0) : 0)
    this.updateBuff(this.p2Buffs.boat, 'boat', 'p2', p2?.alive ? (p2.boatTimer ?? 0) : 0)
    this.updateBuff(this.p2Buffs.frenzy, 'frenzy', 'p2', p2?.alive ? (p2.frenzyTimer ?? 0) : 0)
  }

  /**
   * Render a stock count as one item icon followed by `×N` — always the same
   * compact form, regardless of the quantity (0 shows `×0`).
   */
  private setSuperCount(key: SuperKey, n: number): void {
    const iconsEl = this.superIcons[key]
    iconsEl.textContent = ''
    const img = document.createElement('img')
    img.className = 'hud-side-icon'
    img.src = SPRITE_URLS[`item.${key}`]
    img.alt = ''
    img.draggable = false
    iconsEl.appendChild(img)
    this.superValues[key].textContent = `×${Math.max(0, n)}`
  }

  /** Write one buff chip's remaining whole seconds; hide it at 0. */
  private updateBuff(nodes: BuffNodes, kind: BuffKind, panel: 'p1' | 'p2', ms: number): void {
    const sec = ms > 0 ? Math.ceil(ms / 1000) : 0
    const key = `${kind}-${panel}`
    if (sec === (this.lastBuffSec[key] ?? -1)) return
    this.lastBuffSec[key] = sec
    if (sec > 0) {
      nodes.time.textContent = String(sec)
      nodes.chip.hidden = false
    } else {
      nodes.chip.hidden = true
    }
  }
}

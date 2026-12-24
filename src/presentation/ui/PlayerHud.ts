import type { World } from '../../game/World'
import type { KeyBindings, TankKind } from '../../types'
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

/** Super power-ups owned by a player, in fixed display order. */
const SUPER_KEYS: SuperKey[] = ['guard', 'frenzy', 'sacrifice', 'rewind']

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

/** Per-panel super-inventory UI (P1 left / P2 right). */
interface SuperPanelUI {
  block: HTMLElement
  items: HTMLElement[]
  values: Record<SuperKey, HTMLElement>
  icons: Record<SuperKey, HTMLElement>
  labels: Partial<Record<'guard' | 'frenzy' | 'rewind', HTMLElement | null>>
}

export class PlayerHud {
  readonly leftEl: HTMLElement
  readonly rightEl: HTMLElement

  // ---- P1 elements ----
  private p1ScoreEl: HTMLElement
  private p1LivesEl: HTMLElement
  private p1StarEl: HTMLElement

  // ---- Super inventories (P1 left / P2 right, independent stocks) ----
  private superUI!: Record<'p1' | 'p2', SuperPanelUI>
  /** Last rendered stock counts per panel/kind (change-guard). */
  private lastSuperStock: Record<'p1' | 'p2', Record<SuperKey, number>> = {
    p1: { guard: -1, frenzy: -1, sacrifice: -1, rewind: -1 },
    p2: { guard: -1, frenzy: -1, sacrifice: -1, rewind: -1 },
  }

  // ---- P2 elements ----
  private p2ScoreEl: HTMLElement
  private p2LivesEl: HTMLElement
  private p2StarEl: HTMLElement

  // ---- Stage kill icon strips (bottom of each panel) ----
  private p1KillsEl: HTMLElement
  private p2KillsEl: HTMLElement

  // ---- Duel-bonus medal flight (canvas → winner's SCORE row, 3s) ----
  private flyEl: HTMLElement | null = null

  /** Buff chips per panel (`<which>-p1` / `<which>-p2`). */
  private p1Buffs: Record<BuffKind, BuffNodes>
  private p2Buffs: Record<BuffKind, BuffNodes>

  // ---- last values (avoid redundant DOM writes) ----
  private lastP1Score = -1
  private lastP1Lives = -1
  private lastP1Star = -1
  /** Classic mode (no item drops) hides the super rows entirely. */
  private lastSupersHidden = false
  private lastP2Active = false
  private lastP2Score = -1
  private lastP2Lives = -1
  private lastP2Star = -1
  /** Change-guard signatures for the per-stage kill strips (null = not yet rendered). */
  private lastP1KillsSig: string | null = null
  private lastP2KillsSig: string | null = null
  /** Last written whole-second value per buff chip id ('' = never written). */
  private lastBuffSec: Record<string, number> = {}

  // Score display state (rolling numbers toward the pools).
  private displayScore = 0
  /** P2's independent pool gets the same rolling treatment. */
  private displayScore2 = 0

  constructor() {
    const superRow = (key: SuperKey, suffix = '') => {
      const label =
        key === 'sacrifice'
          ? '<span class="hud-label" data-i18n="hud.sacrifice">同归</span>'
          : `<span class="hud-label" data-hud-super-label="${key}"></span>`
      return `
      <div class="hud-item hud-super">
        ${label}
        <span class="hud-side-count">
          <span class="hud-side-icons" data-player-icons="${key}${suffix}"></span>
          <span class="hud-value" data-player="${key}${suffix}"></span>
        </span>
      </div>`
    }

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
        ${superRow('sacrifice')}
        ${superRow('rewind')}
      </div>
      <div class="hud-side-buffs" data-player="buffs">
        ${buffRow('shield', 'p1')}
        ${buffRow('boat', 'p1')}
        ${buffRow('frenzy', 'p1')}
      </div>
      <div class="hud-side-kills" data-player="kills">
        <span class="hud-side-kills-label" data-i18n="hud.stageKills">本局战绩</span>
        <span class="hud-side-kills-list" data-player="kills-list"></span>
      </div>
    `

    this.rightEl = document.createElement('section')
    this.rightEl.className = 'hud-side hud-side-right is-empty'
    // No P2 → no panel at all. The host flips `hidden` when co-op / dual
    // supervise activates and asks for a re-layout (see onLayoutChange).
    this.rightEl.hidden = true
    this.rightEl.innerHTML = `
      <h3 class="hud-side-title" data-i18n="hud.player2">2UP</h3>
      <div class="hud-item">
        <span class="hud-label" data-i18n="hud.score">SCORE</span>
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
      <div class="hud-side-supers" data-player="supers2">
        ${superRow('guard', '-p2')}
        ${superRow('frenzy', '-p2')}
        ${superRow('sacrifice', '-p2')}
        ${superRow('rewind', '-p2')}
      </div>
      <div class="hud-side-buffs" data-player="buffs2">
        ${buffRow('shield', 'p2')}
        ${buffRow('boat', 'p2')}
        ${buffRow('frenzy', 'p2')}
      </div>
      <div class="hud-side-kills" data-player="kills2">
        <span class="hud-side-kills-label" data-i18n="hud.stageKills">本局战绩</span>
        <span class="hud-side-kills-list" data-player="kills-list2"></span>
      </div>
    `

    const ql = (sel: string) => this.leftEl.querySelector(sel) as HTMLElement
    const qr = (sel: string) => this.rightEl.querySelector(sel) as HTMLElement
    this.p1ScoreEl = ql('[data-player="score"]')
    this.p1LivesEl = ql('[data-player="lives"]')
    this.p1StarEl = ql('[data-player="star"]')
    const buildSuperUI = (root: HTMLElement, suffix: string, blockSel: string): SuperPanelUI => {
      const values = {} as Record<SuperKey, HTMLElement>
      const icons = {} as Record<SuperKey, HTMLElement>
      for (const key of ['guard', 'frenzy', 'sacrifice', 'rewind'] as SuperKey[]) {
        values[key] = root.querySelector(`[data-player="${key}${suffix}"]`) as HTMLElement
        icons[key] = root.querySelector(`[data-player-icons="${key}${suffix}"]`) as HTMLElement
      }
      return {
        block: root.querySelector(blockSel) as HTMLElement,
        items: Array.from(root.querySelectorAll('.hud-super')),
        values,
        icons,
        labels: {
          guard: root.querySelector('[data-hud-super-label="guard"]'),
          frenzy: root.querySelector('[data-hud-super-label="frenzy"]'),
          rewind: root.querySelector('[data-hud-super-label="rewind"]'),
        },
      }
    }
    this.superUI = {
      p1: buildSuperUI(this.leftEl, '', '[data-player="supers"]'),
      p2: buildSuperUI(this.rightEl, '-p2', '[data-player="supers2"]'),
    }

    this.p2ScoreEl = qr('[data-player="score2"]')
    this.p2LivesEl = qr('[data-player="lives2"]')
    this.p2StarEl = qr('[data-player="star2"]')

    this.p1KillsEl = ql('[data-player="kills-list"]')
    this.p2KillsEl = qr('[data-player="kills-list2"]')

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
    const pairs: Array<['guard' | 'frenzy' | 'rewind', keyof KeyBindings, string]> = [
      ['guard', 'guard', t('hud.guard')],
      ['frenzy', 'frenzy', t('hud.frenzy')],
      ['rewind', 'rewind', t('hud.rewind')],
    ]
    for (const panel of ['p1', 'p2'] as const) {
      for (const [key, action, name] of pairs) {
        const el = this.superUI[panel].labels[key]
        if (el) el.textContent = `${name}<${formatKeyCode(parseBinding(bindings[action]).code)}>`
      }
    }
  }

  /**
   * Stage-clear duel bonus: the medal FLIES from the playfield center to the
   * winning player's SCORE number, stamps with a few bounces, then fades.
   * Total runtime 5s; the score then rolls up through the bonus amount.
   * Re-triggering replaces the previous flight.
   */
  showDuelBonus(winner: 1 | 2, amount: number, from: HTMLElement): void {
    const target = winner === 1 ? this.p1ScoreEl : this.p2ScoreEl
    this.flyEl?.remove()

    const start = from.getBoundingClientRect()
    const end = target.getBoundingClientRect()
    const sx = start.left + start.width / 2
    const sy = start.top + start.height / 2
    const dx = end.left + end.width / 2 - sx
    const dy = end.top + end.height / 2 - sy

    const el = document.createElement('div')
    el.className = 'hud-duel-medal'
    const badge = document.createElement('span')
    badge.className = 'hud-medal-badge'
    // 奖牌 emoji 而非 ★：星星 glyph 在侧栏是「星级」道具的语言，会误导。
    badge.textContent = '🏅'
    const amt = document.createElement('span')
    amt.className = 'hud-medal-amount'
    amt.textContent = `+${amount}`
    el.appendChild(badge)
    el.appendChild(amt)
    el.style.left = `${sx}px`
    el.style.top = `${sy}px`
    document.body.appendChild(el)

    // Flight coordinates are absolute pixels inside translate(); (-50%,-50%)
    // keeps the medal centered on the moving point.
    const at = (fx: number, fy: number, liftPx = 0): string =>
      `translate(calc(-50% + ${Math.round(dx * fx)}px), calc(-50% + ${Math.round(
        dy * fy,
      )}px - ${liftPx}px))`

    const anim = el.animate(
      [
        { offset: 0, opacity: 0, transform: `${at(0, 0)} scale(0.4) rotate(-18deg)` },
        { offset: 0.12, opacity: 1, transform: `${at(0.15, 0.08)} scale(1.08) rotate(5deg)` },
        // Arc over the field, overshooting the target for a jumpy entry.
        { offset: 0.3, opacity: 1, transform: `${at(0.72, 0.72, 64)} scale(1.28) rotate(9deg)` },
        { offset: 0.42, opacity: 1, transform: `${at(1.08, 1.08)} scale(1.1) rotate(-6deg)` },
        // Stamp bounces in place.
        { offset: 0.5, opacity: 1, transform: `${at(1, 1)} scale(0.88) rotate(3deg)` },
        { offset: 0.58, opacity: 1, transform: `${at(1, 1)} scale(1.16) rotate(-2deg)` },
        { offset: 0.66, opacity: 1, transform: `${at(1, 1)} scale(0.97) rotate(1deg)` },
        { offset: 0.74, opacity: 1, transform: `${at(1, 1)} scale(1)` },
        { offset: 0.86, opacity: 1, transform: `${at(1, 1)} scale(1)` },
        { offset: 1, opacity: 0, transform: `${at(1, 1, 14)} scale(0.9)` },
      ],
      { duration: 5000, easing: 'cubic-bezier(.22,.68,.26,1)', fill: 'forwards' },
    )
    this.flyEl = el
    anim.onfinish = () => {
      el.remove()
      if (this.flyEl === el) this.flyEl = null
      // Medal done → host settles the bonus into the winner's pool; the
      // normal score chase then counts it up.
      this.onDuelBonusSettled?.(winner, amount)
    }
  }

  /** Host hook: medal animation finished for `winner`; settle the bonus. */
  onDuelBonusSettled: ((winner: 1 | 2, amount: number) => void) | null = null

  /**
   * Advance one panel's rolling score number toward its pool. When the duel
   * bonus settles, `world.score`/`score2` jumps and this chase does the
   * kill-tally style count-up automatically.
   */
  private tickScore(panel: 'p1' | 'p2', target: number): number {
    const display = panel === 'p1' ? this.displayScore : this.displayScore2
    if (display === target) return target
    const diff = target - display
    const next = display + Math.sign(diff) * Math.max(1, Math.abs(diff) * 0.15)
    return Math.abs(target - next) < 1 ? target : next
  }

  /** Per-frame sync from world state (change-guarded). */
  syncWorld(world: World): void {
    // Scores roll toward their pools; after a duel-bonus medal lands, the
    // winner's panel additionally counts up through exactly the bonus amount.
    // On result screens the chase is meaningless (those states are 0-loop and
    // the overlay shows the final number immediately) — snap so the panel can
    // never disagree with 「Final Score」.
    const snap =
      world.state === 'stageclear' || world.state === 'gameover' || world.state === 'victory'
    const d1 = snap ? world.score : this.tickScore('p1', world.score)
    if (d1 !== this.displayScore) this.displayScore = d1
    const scoreVal = Math.round(this.displayScore)
    if (scoreVal !== this.lastP1Score) {
      this.p1ScoreEl.textContent = String(scoreVal).padStart(6, '0')
      this.lastP1Score = scoreVal
    }

    const d2 = snap ? world.score2 : this.tickScore('p2', world.score2)
    if (d2 !== this.displayScore2) this.displayScore2 = d2
    const score2Val = Math.round(this.displayScore2)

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

    // Super power-up inventories (DECISIONS.md §31) — P1 and P2 track their
    // OWN stocks. Modes without item drops (classic) don't even reserve the
    // placeholder rows; every other mode always shows the four fixed rows.
    const hideSuper = world.rules.superDropChance === 0
    if (hideSuper !== this.lastSupersHidden) {
      this.lastSupersHidden = hideSuper
      for (const panel of ['p1', 'p2'] as const) {
        this.superUI[panel].block.hidden = hideSuper
        for (const el of this.superUI[panel].items) el.hidden = hideSuper
      }
    }
    if (!hideSuper) {
      for (const [panel, isP2] of [
        ['p1', false],
        ['p2', true],
      ] as const) {
        const ui = this.superUI[panel]
        for (const key of SUPER_KEYS) {
          const n = world.superStock(key, isP2)
          if (n === this.lastSuperStock[panel][key]) continue
          this.lastSuperStock[panel][key] = n
          this.setSuperCount(ui, key, n)
        }
      }
    }

    // ---- P2 panel ----
    const p2Active = world.coop || world.spectateDual
    if (p2Active !== this.lastP2Active) {
      this.lastP2Active = p2Active
      // No P2 → no panel at all.
      this.rightEl.hidden = !p2Active
      this.rightEl.classList.toggle('is-empty', !p2Active)
      if (p2Active) {
        // Start the rolling number at the current balance, not from zero.
        this.displayScore2 = world.score2
      } else {
        // Don't leave the previous co-op run's numbers on a "dimmed" panel.
        this.p2ScoreEl.textContent = '—'
        this.p2LivesEl.textContent = '—'
        this.p2StarEl.textContent = '—'
        this.p2KillsEl.textContent = ''
        this.lastP2Score = -1
        this.lastP2Lives = -1
        this.lastP2Star = -1
        this.lastP2KillsSig = null
        // Show an all-zero inventory while the partner slot is inactive.
        for (const key of SUPER_KEYS) {
          this.lastSuperStock.p2[key] = 0
          this.setSuperCount(this.superUI.p2, key, 0)
        }
      }
    }
    if (p2Active) {
      if (score2Val !== this.lastP2Score) {
        this.p2ScoreEl.textContent = String(score2Val).padStart(6, '0')
        this.lastP2Score = score2Val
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

    // ---- Stage kill icon strips (bottom of each panel) ----
    const k1 = world.stageKillsP1.join(',')
    if (k1 !== this.lastP1KillsSig) {
      this.lastP1KillsSig = k1
      this.renderKillIcons(this.p1KillsEl, world.stageKillsP1)
    }
    const k2 = world.stageKillsP2.join(',')
    if (k2 !== this.lastP2KillsSig) {
      this.lastP2KillsSig = k2
      this.renderKillIcons(this.p2KillsEl, world.stageKillsP2)
    }
  }

  /**
   * Stage kill summary: ALL four tank types in a fixed order, each shown as
   * `tank icon ×N` (zero-count types render ×0 so the strip never shifts).
   * Bomb / mine kills are excluded upstream.
   */
  private renderKillIcons(el: HTMLElement, kinds: readonly TankKind[]): void {
    const counts = new Map<TankKind, number>()
    for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1)

    el.textContent = ''
    for (const kind of ['basic', 'fast', 'power', 'armor'] as TankKind[]) {
      const n = counts.get(kind) ?? 0
      const entry = document.createElement('span')
      entry.className = 'hud-kill-entry' + (n === 0 ? ' is-empty' : '')
      const img = document.createElement('img')
      img.className = 'hud-side-kill-icon'
      img.src = SPRITE_URLS[`tank.${kind}`]
      img.alt = ''
      img.draggable = false
      const count = document.createElement('span')
      count.className = 'hud-kill-count'
      count.textContent = `×${n}`
      entry.appendChild(img)
      entry.appendChild(count)
      el.appendChild(entry)
    }
  }

  /**
   * Render a stock count as one item icon followed by `×N` — always the same
   * compact form, regardless of the quantity (0 shows `×0`).
   */
  private setSuperCount(ui: SuperPanelUI, key: SuperKey, n: number): void {
    const iconsEl = ui.icons[key]
    iconsEl.textContent = ''
    const img = document.createElement('img')
    img.className = 'hud-side-icon'
    img.src = SPRITE_URLS[`item.${key}`]
    img.alt = ''
    img.draggable = false
    iconsEl.appendChild(img)
    ui.values[key].textContent = `×${Math.max(0, n)}`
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

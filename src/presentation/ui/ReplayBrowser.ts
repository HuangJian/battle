import type { Replay, ReplayID } from '../../replay/types'
import { isReplayFilename, parseReplayFile } from '../../replay/file'
import { t } from '../../i18n'
import { formatBytes, formatCreated } from './helpers'
import { localizedStageName } from '../../config/stages'
import { allVisibleSelected, pruneSelection, toggleSelectAll } from './replaySelection'
import { filterReplays, formatReplayDuration, type ReplayFilterKey } from './replayList'

// ================================================================
// Replay Browser (plan/replay.md §11)
//
// Lists every stored replay (victory / defeat) as a timeline of
// moments — thumbnail, type, stage, score, kills, play time and
// creation time — plus PLAY / FAVORITE / DELETE actions. The square
// thumbnail is the frame captured at the victory/defeat moment.
//
// Entries also carry a checkbox for multi-select: the header bulk bar
// offers Select All + Delete Selected (two-step confirm), so whole
// sets of recordings can be cleaned up in one go.
//
// Pure DOM component: reads replays through a provider callback and
// reports Play / Delete / Favorite intents back to Game. Never
// touches the World.
// ================================================================

export interface ReplayBrowserCallbacks {
  /** Replay list provider (already sorted newest-first). */
  getReplays: () => Replay[]
  /** Play a replay (Game swaps input + drives the sim). */
  onPlay: (id: ReplayID) => void
  /** Delete a replay. */
  onDelete: (id: ReplayID) => void
  /**
   * Delete many replays in one shot (bulk bar). Optional: when absent
   * the browser falls back to calling onDelete per id.
   */
  onDeleteMany?: (ids: ReplayID[]) => void
  /** Toggle favorite. Return value reflects the new state (false = blocked). */
  onToggleFavorite: (id: ReplayID) => boolean
  onClose: () => void
  /** Return estimated storage usage for replays (bytes). */
  getStorageBytes?: () => Promise<number>
  /** Import a .replay file (transient, in-memory only). */
  onImport?: (replay: Replay) => void
  /** Export a replay as .replay file download. */
  onExport?: (id: ReplayID) => void
  /** Export every stored replay as one NDJSON bundle download. */
  onExportAll?: () => void
}

/** Localized label for a replay type / filter tab. */
function filterLabel(key: ReplayFilterKey): string {
  return t(`browser.replay.filter.${key}`)
}

/** Localized `Stage NN · Name` label used by the stage dropdown + empty state. */
function stageLabel(index: number): string {
  return t('browser.replay.stageOption', {
    n: String(index + 1).padStart(2, '0'),
    name: localizedStageName(index),
  })
}

const FILTERS: ReplayFilterKey[] = ['all', 'clear', 'base', 'died', 'timeout', 'favorite']

export class ReplayBrowser {
  readonly screen: HTMLElement
  private listEl: HTMLElement
  private storageEl: HTMLElement | null = null
  private selectAllBtn: HTMLButtonElement | null = null
  private deleteSelectedBtn: HTMLButtonElement | null = null
  private callbacks: ReplayBrowserCallbacks | null = null
  private openFlag = false
  /** Entry pending delete confirmation (two-step delete). */
  private confirmingDelete: ReplayID | null = null
  /** Ids ticked via the per-entry checkboxes (bulk delete bar). */
  private selected = new Set<ReplayID>()
  /** Visible ids of the last render — drives the bulk-bar labels. */
  private visibleIds: ReplayID[] = []
  /** Bulk-delete button pending confirmation (mirrors confirmingDelete). */
  private bulkArmed = false
  /** Active list filter (toggle group). */
  private filter: ReplayFilterKey = 'all'
  /** Active stage filter (null = every stage). */
  private stageFilter: number | null = null
  /** Stage dropdown element (rebuilt only when the stage set changes). */
  private stageFilterEl!: HTMLSelectElement
  /** Comma-joined stage indices of the last-built dropdown options. */
  private stageOptionsKey = ''

  constructor() {
    this.screen = document.createElement('div')
    this.screen.className = 'ui-screen ui-replays'
    this.screen.innerHTML = `
      <div class="snap-panel">
        <div class="snap-header">
          <h2 class="ui-title" data-i18n="browser.replay.title">REPLAY BROWSER</h2>
          <div class="snap-filters" data-replay="filters"></div>
          <select class="snap-stage-filter" data-replay="stage-filter"></select>
          <div class="snap-header-right">
            <span class="snap-storage" data-replay="storage"></span>
            <button class="controls-btn snap-select-all" data-replay="select-all" type="button">Select All</button>
            <button class="controls-btn snap-delete-selected" data-replay="delete-selected" type="button" disabled>Delete Selected (0)</button>
            <button class="controls-btn snap-export-all" data-replay="export-all" type="button">⇩ <span data-i18n="browser.replay.exportAll">Export All</span></button>
            <button class="controls-btn snap-import" data-replay="import" type="button" data-i18n="browser.replay.import">Import</button>
            <button class="controls-btn snap-close" data-replay="close" type="button">✕ <span data-i18n="browser.replay.close">Close</span> <kbd>Esc</kbd></button>
          </div>
        </div>
        <div class="snap-list" data-replay="list"></div>
      </div>
    `
    this.listEl = this.screen.querySelector('[data-replay="list"]')!
    this.storageEl = this.screen.querySelector('[data-replay="storage"]')
    const closeBtn = this.screen.querySelector('[data-replay="close"]') as HTMLElement
    closeBtn.addEventListener('click', () => this.requestClose())

    // Import button — triggers file picker for .replay files
    const importBtn = this.screen.querySelector('[data-replay="import"]') as HTMLElement
    importBtn.addEventListener('click', () => this.triggerImport())

    // Export All button — one NDJSON bundle with every stored replay.
    const exportAllBtn = this.screen.querySelector('[data-replay="export-all"]') as HTMLElement
    exportAllBtn.addEventListener('click', () => this.callbacks?.onExportAll?.())

    // Bulk bar — Select All toggle + two-step Delete Selected.
    this.selectAllBtn = this.screen.querySelector('[data-replay="select-all"]') as HTMLButtonElement
    this.deleteSelectedBtn = this.screen.querySelector(
      '[data-replay="delete-selected"]',
    ) as HTMLButtonElement
    this.selectAllBtn?.addEventListener('click', () => {
      this.selected = toggleSelectAll(this.selected, this.visibleIds)
      this.bulkArmed = false
      this.refresh()
    })
    this.deleteSelectedBtn?.addEventListener('click', () => {
      const ids = [...this.selected]
      if (ids.length === 0) return
      if (!this.bulkArmed) {
        // Two-step: first click arms, second click confirms.
        this.bulkArmed = true
        this.updateBulkControls()
        return
      }
      this.bulkArmed = false
      this.selected = new Set()
      if (this.callbacks?.onDeleteMany) this.callbacks.onDeleteMany(ids)
      else for (const id of ids) this.callbacks?.onDelete(id)
      this.refresh()
    })
    this.updateBulkControls()

    // Drag-and-drop overlay
    this.setupDragDrop()

    // Build the filter toggle group (ALL | CLEAR | BASE DOWN | DIED | TIMEOUT | FAV ★).
    const filtersEl = this.screen.querySelector('[data-replay="filters"]')!
    for (const f of FILTERS) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'snap-filter' + (f === this.filter ? ' active' : '')
      btn.textContent = filterLabel(f)
      btn.dataset.filter = f
      btn.addEventListener('click', () => this.setFilter(f))
      filtersEl.appendChild(btn)
    }

    // Stage dropdown — narrows the same filtered list by level. Options are
    // rebuilt from the replays currently in storage (see refresh()).
    this.stageFilterEl = this.screen.querySelector(
      '[data-replay="stage-filter"]',
    ) as HTMLSelectElement
    this.stageFilterEl.setAttribute('aria-label', t('browser.replay.filter.stage'))
    this.stageFilterEl.addEventListener('change', () => {
      this.stageFilter = this.stageFilterEl.value === '' ? null : Number(this.stageFilterEl.value)
      this.refresh()
    })

    // Own Esc while open (capture phase, before the game Input sees it).
    window.addEventListener(
      'keydown',
      (e) => {
        if (!this.openFlag) return
        e.preventDefault()
        e.stopImmediatePropagation()
        if (e.code === 'Escape') this.requestClose()
      },
      true,
    )
  }

  init(callbacks: ReplayBrowserCallbacks): void {
    this.callbacks = callbacks
  }

  isOpen(): boolean {
    return this.openFlag
  }

  open(): void {
    if (this.openFlag) return
    this.openFlag = true
    this.confirmingDelete = null
    this.selected = new Set()
    this.bulkArmed = false
    this.refresh()
    this.screen.classList.add('active')
  }

  close(): void {
    if (!this.openFlag) return
    this.openFlag = false
    this.confirmingDelete = null
    this.selected = new Set()
    this.bulkArmed = false
    this.screen.classList.remove('active')
  }

  private requestClose(): void {
    this.close()
    this.callbacks?.onClose()
  }

  /** Switch the active filter and re-render the list. */
  private setFilter(key: ReplayFilterKey): void {
    if (this.filter === key) return
    this.filter = key
    this.screen.querySelectorAll<HTMLElement>('.snap-filter').forEach((b) => {
      b.classList.toggle('active', b.dataset.filter === key)
    })
    this.refresh()
  }

  /** Rebuild the replay list from the provider, honouring the active filter. */
  refresh(): void {
    if (!this.callbacks) return
    const all = this.callbacks.getReplays()
    const replays = filterReplays(all, this.filter, this.stageFilter)
    const total = all.length
    const shown = replays.length

    // Selection only ever covers visible entries: prune after every
    // re-render so the bulk bar always counts what is on screen.
    this.visibleIds = replays.map((r) => r.id)
    this.selected = pruneSelection(this.selected, this.visibleIds)
    this.updateBulkControls()

    // Update tab button labels to show per-type counts.
    const countMap = new Map<string, number>()
    countMap.set('all', total)
    for (const r of all) {
      countMap.set(r.type, (countMap.get(r.type) ?? 0) + 1)
    }
    // Also count favorites.
    const favCount = all.filter((r) => r.isFavorite).length
    this.screen.querySelectorAll<HTMLElement>('.snap-filter').forEach((b) => {
      const key = b.dataset.filter!
      const count = key === 'favorite' ? favCount : (countMap.get(key) ?? 0)
      const base = filterLabel(key as ReplayFilterKey)
      b.textContent = count > 0 ? `${base} (${count})` : base
    })

    // Stage dropdown — distinct stages present in storage, ascending.
    this.rebuildStageOptions(all)

    // Update storage size header.
    if (this.storageEl && this.callbacks.getStorageBytes) {
      void this.callbacks.getStorageBytes().then((bytes) => {
        if (!this.storageEl) return
        this.storageEl.textContent = formatBytes(bytes)
      })
    }

    this.listEl.textContent = ''

    if (shown === 0) {
      const empty = document.createElement('div')
      empty.className = 'snap-empty'
      if (total > 0) {
        // Name every active filter, not just the type tab, so a stage
        // selection that matches nothing doesn't read as "no ALL replays".
        const labels: string[] = []
        if (this.filter !== 'all') labels.push(filterLabel(this.filter))
        if (this.stageFilter !== null) labels.push(stageLabel(this.stageFilter))
        const label = labels.join(' · ')
        empty.textContent = label
          ? t('browser.replay.emptyFiltered', { label })
          : t('browser.replay.emptyNoMatch')
      } else {
        empty.textContent = t('browser.replay.empty')
      }
      this.listEl.appendChild(empty)
      return
    }

    for (const replay of replays) {
      this.listEl.appendChild(this.buildEntry(replay))
    }
  }

  /**
   * Rebuild the stage dropdown from the distinct stages present in `all`.
   * The DOM is only touched when that stage set actually changes, so a
   * plain refresh (favorite toggle, storage-size tick) never disturbs an
   * open dropdown or the current selection.
   */
  private rebuildStageOptions(all: readonly Replay[]): void {
    const stages = [...new Set(all.map((r) => r.metadata.stage))].sort((a, b) => a - b)
    const key = stages.join(',')
    if (key === this.stageOptionsKey) {
      this.stageFilterEl.value = this.stageFilter === null ? '' : String(this.stageFilter)
      return
    }
    this.stageOptionsKey = key
    this.stageFilterEl.textContent = ''
    const allOpt = document.createElement('option')
    allOpt.value = ''
    allOpt.textContent = t('browser.replay.filter.stageAll')
    this.stageFilterEl.appendChild(allOpt)
    for (const s of stages) {
      const opt = document.createElement('option')
      opt.value = String(s)
      opt.textContent = stageLabel(s)
      this.stageFilterEl.appendChild(opt)
    }
    // A stored stage filter for a level with no replays left falls back to
    // "all" rather than pinning the dropdown to a value it cannot show.
    if (this.stageFilter !== null && !stages.includes(this.stageFilter)) {
      this.stageFilter = null
    }
    this.stageFilterEl.value = this.stageFilter === null ? '' : String(this.stageFilter)
  }

  /**
   * Sync the bulk bar with the current selection. Labels are dynamic
   * (counts / armed state), so they go through `t()` here rather than
   * the static `data-i18n` pass.
   */
  private updateBulkControls(): void {
    if (!this.selectAllBtn || !this.deleteSelectedBtn) return
    const clearMode = allVisibleSelected(this.selected, this.visibleIds)
    this.selectAllBtn.textContent = clearMode
      ? t('browser.replay.clearSelection')
      : t('browser.replay.selectAll')
    const n = this.selected.size
    this.deleteSelectedBtn.disabled = n === 0
    this.deleteSelectedBtn.textContent = this.bulkArmed
      ? t('browser.replay.confirmBulk', { n })
      : t('browser.replay.deleteSelected', { n })
    this.deleteSelectedBtn.classList.toggle('snap-delete-arm', this.bulkArmed)
  }

  /** Trigger file picker for .replay import. */
  private triggerImport(): void {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.replay'
    input.multiple = true
    input.addEventListener('change', () => {
      for (const file of input.files ?? []) {
        void this.importFile(file)
      }
    })
    input.click()
  }

  /** Handle drag-and-drop overlay for .replay import. */
  private setupDragDrop(): void {
    let dragCount = 0
    const overlay = document.createElement('div')
    overlay.className = 'snap-drag-overlay'
    overlay.textContent = t('browser.replay.dropHint')
    overlay.style.cssText =
      'display:none;position:absolute;inset:0;background:rgba(0,0,0,0.3);color:#fff;font-size:1.2em;display:none;align-items:center;justify-content:center;z-index:10;pointer-events:none;'
    const panel = this.screen.querySelector('.snap-panel')! as HTMLElement
    panel.style.position = 'relative'
    panel.appendChild(overlay)

    panel.addEventListener('dragenter', (e) => {
      e.preventDefault()
      dragCount++
      overlay.style.display = 'flex'
    })
    panel.addEventListener('dragover', (e) => e.preventDefault())
    panel.addEventListener('dragleave', () => {
      dragCount--
      if (dragCount <= 0) {
        dragCount = 0
        overlay.style.display = 'none'
      }
    })
    panel.addEventListener('drop', (e) => {
      e.preventDefault()
      dragCount = 0
      overlay.style.display = 'none'
      for (const file of e.dataTransfer?.files ?? []) {
        if (isReplayFilename(file.name)) void this.importFile(file)
      }
    })
  }

  /** Read and import a .replay file. */
  private async importFile(file: File): Promise<void> {
    try {
      const text = await file.text()
      const result = parseReplayFile(text)
      if ('error' in result) {
        console.warn(`[replay] import failed: ${result.error}`)
        return
      }
      result.replay.transient = true
      this.callbacks?.onImport?.(result.replay)
      this.refresh()
    } catch (err) {
      console.warn('[replay] import error:', err)
    }
  }

  private buildEntry(replay: Replay): HTMLElement {
    const m = replay.metadata
    const entry = document.createElement('div')
    entry.className = 'snap-entry'
    entry.dataset.type = replay.type

    const thumb = document.createElement('div')
    thumb.className = 'snap-thumb'
    if (replay.thumbnail) {
      const img = document.createElement('img')
      img.src = replay.thumbnail
      img.alt = `Stage ${m.stage + 1} replay`
      img.draggable = false
      thumb.appendChild(img)
    } else {
      thumb.classList.add('snap-thumb-empty')
      thumb.textContent = t('browser.replay.noPreview')
    }

    // Multi-select checkbox (bulk delete bar) — overlaid on the thumbnail.
    const check = document.createElement('input')
    check.type = 'checkbox'
    check.className = 'snap-check'
    check.checked = this.selected.has(replay.id)
    check.setAttribute('aria-label', t('browser.replay.selectOne'))
    check.addEventListener('change', () => {
      if (check.checked) this.selected.add(replay.id)
      else this.selected.delete(replay.id)
      entry.classList.toggle('snap-selected', check.checked)
      this.bulkArmed = false
      this.updateBulkControls()
    })
    thumb.appendChild(check)
    entry.classList.toggle('snap-selected', check.checked)

    const info = document.createElement('div')
    info.className = 'snap-info'
    const typeLabel = filterLabel(replay.type)
    const star = m.playerLevel > 0 ? '★'.repeat(m.playerLevel) : '—'
    info.innerHTML = `
      <div class="snap-info-top">
        <span class="snap-type snap-type-${replay.type}">${typeLabel}</span>
        <span class="snap-stage">Stage ${String(m.stage + 1).padStart(2, '0')} · ${localizedStageName(m.stage)}</span>
        <span class="snap-created">${formatCreated(replay.createdAt)}</span>
      </div>
      <div class="snap-stats">
        <span title="${t('browser.replay.info.score')}">⚑ ${m.score}</span>
        <span title="${t('browser.replay.info.kills')}">☠ ${m.killCount}</span>
        <span title="${t('browser.replay.info.star')}">${star}</span>
        <span title="${t('browser.replay.info.lives')}">♥ ${m.lives}</span>
        <span title="${t('browser.replay.info.duration')}">⏱ ${formatReplayDuration(replay.durationMs)}</span>
        ${replay.metadata.coop ? `<span class="snap-commander" title="${t('browser.replay.info.coop')}" style="color:#f0c040">WINGMAN</span>` : ''}
        ${replay.metadata.spectate ? `<span class="snap-commander" title="${t('browser.replay.info.spectate')}" style="color:#7fd0ff">AUTOPILOT</span>` : ''}
        ${replay.isFavorite ? `<span class="snap-commander" title="${t('browser.replay.info.fav')}">★ FAV</span>` : ''}
      </div>
    `

    const actions = document.createElement('div')
    actions.className = 'snap-actions'

    const playBtn = document.createElement('button')
    playBtn.type = 'button'
    playBtn.className = 'controls-btn controls-btn-primary snap-load'
    playBtn.textContent = t('browser.replay.play')
    playBtn.addEventListener('click', () => {
      // Close first (state becomes 'playing' action state), then play so the
      // vsync rAF loop re-arms from inside startPlayback().
      this.close()
      this.callbacks?.onPlay(replay.id)
    })

    const favBtn = document.createElement('button')
    favBtn.type = 'button'
    favBtn.className = 'controls-btn snap-fav' + (replay.isFavorite ? ' snap-fav-on' : '')
    favBtn.textContent = replay.isFavorite ? t('browser.replay.favOn') : t('browser.replay.favOff')
    favBtn.addEventListener('click', () => {
      const nowFav = this.callbacks?.onToggleFavorite(replay.id) ?? false
      replay.isFavorite = nowFav
      favBtn.textContent = nowFav ? t('browser.replay.favOn') : t('browser.replay.favOff')
      favBtn.classList.toggle('snap-fav-on', nowFav)
      // Update the inline badge in the info row.
      const badge = info.querySelector('.snap-commander')
      if (nowFav && !badge) {
        const b = document.createElement('span')
        b.className = 'snap-commander'
        b.title = t('browser.replay.info.fav')
        b.textContent = '★ FAV'
        info.querySelector('.snap-stats')!.appendChild(b)
      } else if (!nowFav && badge) {
        badge.remove()
      }
      // A filter of 'favorite' now hides this entry if unfavorited.
      if (this.filter === 'favorite' && !nowFav) this.refresh()
    })

    const delBtn = document.createElement('button')
    delBtn.type = 'button'
    delBtn.className = 'controls-btn snap-delete'
    delBtn.textContent = t('browser.replay.delete')
    delBtn.addEventListener('click', () => {
      // Two-step: first click arms, second click confirms.
      if (this.confirmingDelete === replay.id) {
        this.confirmingDelete = null
        this.callbacks?.onDelete(replay.id)
        this.refresh()
      } else {
        this.confirmingDelete = replay.id
        delBtn.textContent = t('browser.replay.confirm')
        delBtn.classList.add('snap-delete-arm')
      }
    })

    actions.appendChild(playBtn)

    // Export button (download .replay file) — right after PLAY
    // Imported replays (transient) are also exportable: they live in the
    // same store and serialize identically to native recordings.
    if (this.callbacks?.onExport) {
      const exportBtn = document.createElement('button')
      exportBtn.type = 'button'
      exportBtn.className = 'controls-btn snap-export'
      exportBtn.textContent = t('browser.replay.export')
      exportBtn.title = t('browser.replay.exportTitle')
      exportBtn.addEventListener('click', () => this.callbacks?.onExport!(replay.id))
      actions.appendChild(exportBtn)
    }

    actions.appendChild(favBtn)
    actions.appendChild(delBtn)

    entry.appendChild(thumb)
    entry.appendChild(info)
    entry.appendChild(actions)
    return entry
  }
}

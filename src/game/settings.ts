import { sanitizeVolume, DEFAULT_VOLUME } from '../audio/AudioManager'
import { DEFAULT_KEYS, isModifierCode, parseBinding } from './Input'
import { DEFAULT_THEME } from '../config/theme'
import { isQualityMode } from '../config/quality'
import type { GameSettings, KeyBindings } from '../types'

export const SETTINGS_KEY = 'bc_settings'

/**
 * Load persisted settings, merging over defaults and repairing any corrupt
 * key bindings (a binding whose primary key is a pure modifier can never
 * fire — fall back to its default).
 */
export function loadSettings(): GameSettings {
  const defaults: GameSettings = {
    volume: DEFAULT_VOLUME,
    difficulty: 'classic',
    theme: DEFAULT_THEME,
    screenScale: 1,
    quality: 'balanced',
    keys: { ...DEFAULT_KEYS },
  }

  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw) {
      const saved = JSON.parse(raw)
      const merged = { ...defaults, ...saved, keys: { ...defaults.keys, ...saved.keys } }
      // Repair any previously-saved binding whose primary key is a pure
      // modifier (e.g. the old "Alt+AltLeft" capture bug). Such a binding can
      // never fire, so we fall back to its default.
      merged.keys = sanitizeKeys(merged.keys)
      // Same discipline for the volume: a corrupt value (null / NaN / a string
      // / out of range) must never reach the Web Audio gain — it would throw
      // inside AudioManager.init() and mute the whole session.
      merged.volume = sanitizeVolume(merged.volume)
      // 画质档位迁移：旧存档只有布尔 performanceMode（true=性能 / false=均衡），
      // 新字段缺失或非法时按旧值兜底，绝不把坏值交给渲染层。注意必须读原始
      // saved 值 —— defaults 已经填了合法的 'balanced'，读 merged 会让迁移失效。
      const savedQuality = (saved as { quality?: unknown }).quality
      if (!isQualityMode(savedQuality)) {
        merged.quality =
          (saved as { performanceMode?: unknown }).performanceMode === true
            ? 'performance'
            : 'balanced'
      }
      delete (merged as { performanceMode?: unknown }).performanceMode
      return merged
    }
  } catch {
    /* ignore */
  }
  return defaults
}

/**
 * Reset any binding whose primary key is a pure modifier (Alt/Shift/Ctrl/
 * Meta themselves) — these are un-fireable — back to its default. Guards
 * against the historical rebind bug and any corrupt saved value.
 */
export function sanitizeKeys(keys: KeyBindings): KeyBindings {
  const out: KeyBindings = { ...keys }
  for (const action of Object.keys(DEFAULT_KEYS) as (keyof KeyBindings)[]) {
    const binding = out[action]
    if (!binding || isModifierCode(parseBinding(binding).code)) {
      out[action] = DEFAULT_KEYS[action]
    }
  }
  return out
}

/** Persist the settings object to localStorage (silently ignoring failures). */
export function persistSettings(settings: GameSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    /* ignore */
  }
}

// ================================================================
// High-score persistence (plan/refactor.agy.md §1.3 Phase C — browser
// I/O does not belong on the World; the `highScore` FIELD stays there
// because it is serialized gameplay state).
// ================================================================

export const HIGH_SCORE_KEY = 'bc_highscore'

/** Read the persisted high score (0 when storage is unavailable/corrupt). */
export function loadHighScore(): number {
  try {
    return parseInt(localStorage.getItem(HIGH_SCORE_KEY) || '0', 10) || 0
  } catch {
    return 0
  }
}

/** Persist a high score to localStorage (silently ignoring failures). */
export function persistHighScore(score: number): void {
  try {
    localStorage.setItem(HIGH_SCORE_KEY, String(score))
  } catch {
    /* ignore */
  }
}

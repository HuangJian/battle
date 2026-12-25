/**
 * Source-colour → theme-role mapping for sprite recolouring.
 *
 * Pure data + pure functions (no asset imports), so tests and offline preview
 * tooling can use it without a bundler. {@link recolorSpriteSvg} rewrites a
 * registered sprite's SVG with a theme's role colours; the matching stops are
 * derived as light / base / dark ramps so shading survives the swap.
 */
import type { SpritePalette, SpritePaletteRole } from '../../config/types'

type Stop = 0 | 1 | 2
/** `[role, ramp stop, extra black mix]` — the optional third entry darkens. */
type RoleEntry = [SpritePaletteRole, Stop, number?]

// ── Colour maths ────────────────────────────────────────────────────────────

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0')
  return `#${c(r)}${c(g)}${c(b)}`
}

/** Linear RGB lerp: t=0 → a, t=1 → b. */
function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a)
  const [br, bg, bb] = hexToRgb(b)
  return rgbToHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t)
}

const WHITE = '#ffffff'
const BLACK = '#000000'

/**
 * Three-stop ramp for a role colour. Source gradients use light / base / dark;
 * we keep that structure so sprites stay shaded instead of flattening.
 */
export function rampColor(roleColor: string, stop: Stop, extraBlack = 0): string {
  let color =
    stop === 0 ? mix(roleColor, WHITE, 0.28) : stop === 1 ? roleColor : mix(roleColor, BLACK, 0.22)
  if (extraBlack > 0) color = mix(color, BLACK, extraBlack)
  return color
}

// ── Source colour → role tables ─────────────────────────────────────────────

/** Applied to every sprite; per-key tables below add or override entries. */
const BASE_ROLES: Record<string, RoleEntry> = {
  // Track metal (shared tank template).
  '#8D8D8D': ['tread', 1],
  '#D2D2D2': ['tread', 0],
  '#C6C6C6': ['tread', 0, 0.12],
  // Gold accents: item halos, player star, rank/insignia stars.
  '#FFE97A': ['accent', 0],
  '#FFF3C8': ['accent', 0],
  '#FFC94D': ['accent', 1],
  '#FFD23F': ['accent', 0],
  '#FFD54A': ['accent', 0],
}

const PLAYER_BODY: Record<string, RoleEntry> = {
  '#FBE08A': ['player', 0],
  '#F4C430': ['player', 1],
  '#D9A91E': ['player', 2],
  '#E8B84B': ['player', 1],
  '#B9871C': ['player', 2, 0.1],
}

const PLAYER2_BODY: Record<string, RoleEntry> = {
  '#BFE0FF': ['player2', 0],
  '#3D9BF5': ['player2', 1],
  '#2C6FB8': ['player2', 2],
  '#5BA8F0': ['player2', 1],
  '#21508F': ['player2', 2, 0.1],
}

const ENEMY_BASIC: Record<string, RoleEntry> = {
  '#F2776A': ['enemyBasic', 0],
  '#E23B2C': ['enemyBasic', 1],
  '#A8281C': ['enemyBasic', 2],
  '#C73023': ['enemyBasic', 1],
  '#7E1C14': ['enemyBasic', 2, 0.1],
}

const ENEMY_FAST: Record<string, RoleEntry> = {
  '#BDEEF5': ['enemyFast', 0],
  '#22C3DC': ['enemyFast', 1],
  '#148A9C': ['enemyFast', 2],
  '#3FD0E6': ['enemyFast', 1],
  '#0E6E7E': ['enemyFast', 2, 0.1],
}

const ENEMY_POWER: Record<string, RoleEntry> = {
  '#C4B0F8': ['enemyPower', 0],
  '#8B5CF6': ['enemyPower', 1],
  '#5B34B0': ['enemyPower', 2],
  '#A07CF8': ['enemyPower', 1],
  '#46278F': ['enemyPower', 2, 0.1],
}

const ENEMY_ARMOR: Record<string, RoleEntry> = {
  '#C9D2DA': ['enemyArmor', 0],
  '#9AA3AD': ['enemyArmor', 1],
  '#6B7480': ['enemyArmor', 2],
  '#AEB7C0': ['enemyArmor', 1],
  '#5B636E': ['enemyArmor', 2, 0.1],
}

const ALLY: Record<string, RoleEntry> = {
  '#C9A6FF': ['ally', 0],
  '#A06BE8': ['ally', 1],
  '#5A2E9E': ['ally', 2],
  '#8A4FD8': ['ally', 1],
  '#4A2580': ['ally', 2, 0.1],
}

const DECOY: Record<string, RoleEntry> = {
  '#E9EDF2': ['decoy', 0],
  '#DDE3EA': ['decoy', 1],
  '#C3CAD4': ['decoy', 2],
  '#9AA4AF': ['decoy', 2, 0.05],
}

/** Item badge + emblem template shared by most `item.*` sprites. */
const ITEM_TEMPLATE: Record<string, RoleEntry> = {
  // Emblem gradient + halo.
  '#FFE9A8': ['accent', 0],
  '#F4C430': ['accent', 1],
  '#B8841A': ['accent', 2],
  '#FFF3C8': ['accent', 0],
  '#FFD23F': ['accent', 0],
}

const ITEM_BADGE_BLUE: Record<string, RoleEntry> = {
  '#3A5AD8': ['itemBg', 0],
  '#28409E': ['itemBg', 1],
  '#182668': ['itemBg', 2],
}
const ITEM_BADGE_GREEN: Record<string, RoleEntry> = {
  '#3D9A6B': ['itemBg', 0],
  '#2A7A50': ['itemBg', 1],
  '#155F38': ['itemBg', 2],
}
const ITEM_BADGE_PURPLE: Record<string, RoleEntry> = {
  '#B98CFF': ['itemBg', 0],
  '#8A4FD8': ['itemBg', 1],
  '#5A2E9E': ['itemBg', 2],
}
const ITEM_BADGE_RED: Record<string, RoleEntry> = {
  '#7A1414': ['itemBg', 1],
  '#5E0D0D': ['itemBg', 2],
  '#2A0606': ['itemBg', 2, 0.1],
}
const ITEM_BADGE_ORANGE: Record<string, RoleEntry> = {
  '#FFB347': ['itemBg', 0],
  '#FF7A18': ['itemBg', 1],
  '#C43E0E': ['itemBg', 2],
}

const TERRAIN: Record<string, Record<string, RoleEntry>> = {
  'terrain.brick': {
    '#F2A088': ['brick', 0],
    '#E07A5F': ['brick', 1],
    '#D8C3A8': ['mortar', 1],
  },
  'terrain.forest': {
    '#74C879': ['forest', 0],
    '#4CA653': ['forest', 1],
    '#2C6E33': ['forest', 2],
  },
  'terrain.water': {
    '#4FA8E0': ['water', 0],
    '#2E6FB0': ['water', 2],
  },
}

/** Item sprite key → badge ramp. Items not listed use the blue ramp. */
const ITEM_BADGES: Record<string, Record<string, RoleEntry>> = {
  'item.star': ITEM_BADGE_BLUE,
  'item.repair': ITEM_BADGE_GREEN,
  'item.shield': ITEM_BADGE_BLUE,
  'item.emp': ITEM_BADGE_BLUE,
  'item.freeze': ITEM_BADGE_BLUE,
  'item.tank': ITEM_BADGE_BLUE,
  'item.fence': ITEM_BADGE_BLUE,
  'item.mine': ITEM_BADGE_BLUE,
  'item.decoy': ITEM_BADGE_BLUE,
  'item.rewind': ITEM_BADGE_BLUE,
  'item.boat': ITEM_BADGE_BLUE,
  'item.bomb': ITEM_BADGE_BLUE,
  'item.guard': ITEM_BADGE_PURPLE,
  'item.sacrifice': ITEM_BADGE_RED,
  'item.frenzy': ITEM_BADGE_ORANGE,
}

/** Per-sprite-key role overrides (merged over {@link BASE_ROLES}).
 *  Keys MUST match `SPRITE_URLS` in `./index.ts` (`tank.basic`, `tank.power`, …)
 *  — a typo here silently leaves that sprite in the stock palette. */
const KEY_ROLES: Record<string, Record<string, RoleEntry>> = {
  'tank.player1': PLAYER_BODY,
  'tank.player2': PLAYER2_BODY,
  'tank.basic': ENEMY_BASIC,
  'tank.fast': ENEMY_FAST,
  'tank.power': ENEMY_POWER,
  'tank.armor': ENEMY_ARMOR,
  'tank.ally': { ...ALLY, '#F4C430': ['accent', 1] },
  'tank.decoy': DECOY,
  ...TERRAIN,
  // Every item shares the badge/emblem template; only the badge ramp differs.
  ...Object.fromEntries(
    Object.entries(ITEM_BADGES).map(([key, badge]) => [key, { ...ITEM_TEMPLATE, ...badge }]),
  ),
}

/**
 * Sprite keys that carry role overrides. Exported so the baker can fail fast
 * at boot if a key drifts from the `SPRITE_URLS` registry (a typo would
 * otherwise silently leave that sprite in the stock Modern Retro palette).
 */
export const RECOLORABLE_SPRITE_KEYS = Object.freeze(Object.keys(KEY_ROLES))

function rolesFor(key: string): Record<string, RoleEntry> {
  return KEY_ROLES[key] ?? BASE_ROLES
}

/**
 * Rewrite one sprite's SVG with the theme's role colours. Hexes without a
 * mapping (outlines, whites, signature elements like the cyan base crystal)
 * are left untouched, so contrast details survive.
 */
export function recolorSpriteSvg(raw: string, palette?: SpritePalette, spriteKey?: string): string {
  if (!palette) return raw
  const roles = spriteKey ? rolesFor(spriteKey) : BASE_ROLES
  let out = raw
  for (const [hex, entry] of Object.entries(roles)) {
    const roleColor = palette[entry[0]]
    if (!roleColor) continue
    const target = rampColor(roleColor, entry[1], entry[2])
    out = out.replace(new RegExp(`#${hex.slice(1)}`, 'gi'), target)
  }
  return out
}

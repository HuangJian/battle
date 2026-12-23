import type { ThemeColors, ThemeDefinition } from '../types'

/**
 * Modern Retro theme — the cream canvas from the redesign.
 * Warm, light, playful; matches the Ardot "Modern Presentation" art direction.
 */
export const MODERN_RETRO_THEME: ThemeColors = {
  // ── Modern Retro — warm cream canvas, playful & light ──────────
  bg: '#fbe6c4',
  bgGradient: ['#FFF7E6', '#FCE3B4'],
  // Terrain — muted, earthy tones that complement the cream.
  brick: '#c87a42', // slightly deeper orange for better contrast on cream
  brickDark: '#905028',
  steel: '#b8b8b8', // cooler gray to distinguish from warm cream
  steelDark: '#8a8a8a',
  water: '#4aa8dc', // friendly blue
  waterDark: '#2880b0',
  forest: '#50b860', // fresh green
  forestDark: '#288038',
  ice: '#a0d8f0', // soft ice blue
  base: '#f0b828', // warm amber-gold
  baseDark: '#c08818',

  // Tanks — bold, distinguishable colors on cream.
  playerBody: '#f0b828', // warm amber-gold
  playerTurret: '#fff8ee', // near-white cream
  playerBody2: '#f0b828',
  playerBody3: '#fff8ee',

  enemyBasic: '#d83828', // warm red
  enemyFast: '#18b8d0', // teal
  enemyPower: '#7c4ce0', // violet
  enemyArmor: '#687888', // slate gray
  enemyArmorFlash: '#ffffff',

  // HUD — cream-tinted glass panel.
  hudBg: 'rgba(255, 247, 230, 0.94)',
  hudText: '#282018', // near-black warm brown
  hudAccent: '#d06848', // terracotta accent

  // Effects — warm fire palette.
  explosion1: '#f8c830',
  explosion2: '#e86830',
  explosion3: '#c83820',
  bullet: '#282018', // dark bullet (reads on cream)
  bulletGlow: '#f0b828',
  powerUp: '#d06848',
  powerUpGlow: '#f0b828',
  powerUpFence: '#b8b8b8',
  powerUpFenceGlow: '#f0b828',
  powerUpBoat: '#4aa8dc',
  powerUpBoatGlow: '#f0b828',
  spawn: '#f0b828',

  // HTML UI — warm, light panels with terracotta accents.
  panelBg: 'rgba(255, 248, 232, 0.94)',
  panelBorder: 'rgba(208, 104, 72, 0.35)', // stronger border for definition
  panelShadow: 'rgba(0, 0, 0, 0.12)',
  textPrimary: '#282018', // warm near-black
  textSecondary: '#605040', // warm mid-brown (for cream canvas)
  textMuted: '#988068', // muted tan (for cream canvas)
  accentPrimary: '#f0b828', // amber-gold
  accentSecondary: '#d06848', // terracotta
  buttonBg: 'rgba(208, 104, 72, 0.08)',
  buttonHover: 'rgba(208, 104, 72, 0.18)',
  buttonActive: 'rgba(208, 104, 72, 0.28)',
  // Semi-transparent dark overlay on cream — map shows through,
  // menu text stays sharp with dark-on-dark.
  overlayBg: 'rgba(40, 32, 24, 0.55)',
  danger: '#c83820',
  success: '#38a050',

  // Ambient — very subtle, light feel.
  vignetteColor: 'rgba(40, 32, 24, 0.06)',
}

/**
 * Glacial theme — pale ice-blue field, crisp glass UI, glacier-teal armour.
 * Cool counterpart to Modern Retro's warm cream; full sprite recolouring so
 * terrain, tanks and pickups all follow the palette.
 */
export const GLACIAL_THEME: ThemeColors = {
  bg: '#e9f4fb',
  bgGradient: ['#f7fcff', '#dcedf9'],
  brick: '#c68b7a',
  brickDark: '#9a6a5e',
  steel: '#c3d2df',
  steelDark: '#8ba1b4',
  water: '#54b6e6',
  waterDark: '#2b7fbf',
  forest: '#4fb598',
  forestDark: '#2c8a72',
  ice: '#ffffff',
  base: '#3fc6e0',
  baseDark: '#1d9cba',

  playerBody: '#12b5d6',
  playerTurret: '#eafcff',
  playerBody2: '#5b8df0',
  playerBody3: '#eafcff',

  enemyBasic: '#f2675a',
  enemyFast: '#4aa8f0',
  enemyPower: '#8f72ec',
  enemyArmor: '#7f93a8',
  enemyArmorFlash: '#ffffff',

  hudBg: 'rgba(255, 255, 255, 0.88)',
  hudText: '#10222e',
  hudAccent: '#0d9fc4',

  explosion1: '#ffd166',
  explosion2: '#ff9f43',
  explosion3: '#ef476f',
  bullet: '#0d2b3a',
  bulletGlow: '#38d6f5',
  powerUp: '#2f46c8',
  powerUpGlow: '#7fd8ff',
  powerUpFence: '#8ba1b4',
  powerUpFenceGlow: '#bfe6ff',
  powerUpBoat: '#4aa8f0',
  powerUpBoatGlow: '#bfe6ff',
  spawn: '#38d6f5',

  panelBg: 'rgba(255, 255, 255, 0.90)',
  panelBorder: 'rgba(16, 70, 100, 0.18)',
  panelShadow: 'rgba(30, 60, 90, 0.14)',
  textPrimary: '#10222e',
  textSecondary: '#3f5c6e',
  textMuted: '#7d97a8',
  accentPrimary: '#0da8cc',
  accentSecondary: '#5b8df0',
  buttonBg: 'rgba(13, 168, 204, 0.10)',
  buttonHover: 'rgba(13, 168, 204, 0.20)',
  buttonActive: 'rgba(13, 168, 204, 0.32)',
  overlayBg: 'rgba(16, 34, 46, 0.55)',
  danger: '#e0483c',
  success: '#2fae7a',

  vignetteColor: 'rgba(30, 70, 100, 0.08)',
}

/** Sprite role colours for {@link GLACIAL_THEME}. */
export const GLACIAL_SPRITES = {
  player: '#12b5d6',
  player2: '#5b8df0',
  enemyBasic: '#f2675a',
  enemyFast: '#4aa8f0',
  enemyPower: '#8f72ec',
  enemyArmor: '#7f93a8',
  ally: '#a58cf0',
  decoy: '#dfe7ee',
  itemBg: '#2f46c8',
  accent: '#f5a623',
  tread: '#9fb2c2',
  brick: '#c68b7a',
  mortar: '#e7f0f7',
  forest: '#4fb598',
  water: '#54b6e6',
}

/**
 * Dusk theme — deep plum field, amber armour, teal secondary accents.
 * Dark counterpart to Modern Retro; pearl item badges read as pickups against
 * the night palette.
 */
export const DUSK_THEME: ThemeColors = {
  bg: '#1c1633',
  bgGradient: ['#251c42', '#171128'],
  brick: '#c26a58',
  brickDark: '#8f463c',
  steel: '#93a2b8',
  steelDark: '#5f6d84',
  water: '#2fb8a6',
  waterDark: '#157a70',
  forest: '#4caf82',
  forestDark: '#2c7a5c',
  ice: '#ded8f6',
  base: '#3fc6e0',
  baseDark: '#1d9cba',

  playerBody: '#ffb020',
  playerTurret: '#fff1d6',
  playerBody2: '#3fd9c0',
  playerBody3: '#fff1d6',

  enemyBasic: '#f2545f',
  enemyFast: '#3cc6dd',
  enemyPower: '#a06cf0',
  enemyArmor: '#8b9cb5',
  enemyArmorFlash: '#ffffff',

  hudBg: 'rgba(30, 24, 52, 0.92)',
  hudText: '#f2edff',
  hudAccent: '#ffb020',

  explosion1: '#ffd166',
  explosion2: '#ff8a3d',
  explosion3: '#e0485f',
  bullet: '#ffe9c4',
  bulletGlow: '#ffb020',
  powerUp: '#e8e4f5',
  powerUpGlow: '#ffd166',
  powerUpFence: '#93a2b8',
  powerUpFenceGlow: '#ffe9c4',
  powerUpBoat: '#3cc6dd',
  powerUpBoatGlow: '#ffe9c4',
  spawn: '#ffb020',

  panelBg: 'rgba(34, 27, 58, 0.94)',
  panelBorder: 'rgba(255, 176, 32, 0.28)',
  panelShadow: 'rgba(0, 0, 0, 0.35)',
  textPrimary: '#f4f0ff',
  textSecondary: '#c3b8e0',
  textMuted: '#8d82ad',
  accentPrimary: '#ffb020',
  accentSecondary: '#3cc6dd',
  buttonBg: 'rgba(255, 176, 32, 0.10)',
  buttonHover: 'rgba(255, 176, 32, 0.20)',
  buttonActive: 'rgba(255, 176, 32, 0.32)',
  overlayBg: 'rgba(10, 8, 20, 0.60)',
  danger: '#ff5c6c',
  success: '#43d69a',

  vignetteColor: 'rgba(0, 0, 0, 0.28)',
}

/** Sprite role colours for {@link DUSK_THEME}. */
export const DUSK_SPRITES = {
  player: '#ffb020',
  player2: '#3fd9c0',
  enemyBasic: '#f2545f',
  enemyFast: '#3cc6dd',
  enemyPower: '#a06cf0',
  enemyArmor: '#8b9cb5',
  ally: '#c08bff',
  decoy: '#cfd6e4',
  itemBg: '#e8e4f5',
  accent: '#ffc94d',
  tread: '#7e8ca3',
  brick: '#c26a58',
  mortar: '#3a2c58',
  forest: '#4caf82',
  water: '#2fb8a6',
}

export const THEME_DEFINITIONS: ThemeDefinition[] = [
  {
    key: 'modern',
    name: 'Modern Retro',
    description: 'Warm cream canvas, faithful to the redesign',
    colors: MODERN_RETRO_THEME,
  },
  {
    key: 'glacial',
    name: 'Glacial',
    description: 'Pale ice field, glacier-teal armour',
    colors: GLACIAL_THEME,
    sprite: GLACIAL_SPRITES,
  },
  {
    key: 'dusk',
    name: 'Dusk',
    description: 'Deep plum battlefield, amber armour',
    colors: DUSK_THEME,
    sprite: DUSK_SPRITES,
  },
]

export const THEMES: Record<string, ThemeColors> = {
  modern: MODERN_RETRO_THEME,
  glacial: GLACIAL_THEME,
  dusk: DUSK_THEME,
}

/** All theme keys, in registration order (menu cycling / selection). */
export const THEME_KEYS = Object.keys(THEMES)

export const DEFAULT_THEME = 'modern'

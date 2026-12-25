/**
 * Theme-aware sprite library baking.
 *
 * The registered SVGs (`./index`) are painted in the Modern Retro palette.
 * A theme that declares a {@link SpritePalette} gets its own recoloured sprite
 * library built here — every tank, terrain tile, item badge and decoration is
 * rewritten by {@link recolorSpriteSvg} and rasterised into a fresh
 * {@link SpriteLibrary} the renderer can swap in.
 */
import type { SpritePalette } from '../../config/types'
import { SPRITE_URLS } from './index'
import { RECOLORABLE_SPRITE_KEYS, recolorSpriteSvg } from './spriteRoles'
import { SpriteLibrary } from '../../presentation/renderer/SpriteLibrary'

function loadSvgImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('themed sprite failed to load'))
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  })
}

const pending = new Map<string, Promise<SpriteLibrary>>()

/** 已烘焙完成的主题精灵库（cacheKey = themeKey）。 */
const baked = new Map<string, SpriteLibrary>()

/**
 * 同步取用已烘焙好的主题精灵库。给启动预热用：boot 时提前把当前主题的烘焙
 * 跑起来，首帧 `syncThemeSprites` 直接命中这里，就不会先画一帧程序化兜底
 * （兜底的基地是简化剪影，曾被报告为「右下角残缺」）。
 */
export function getCachedThemedSpriteLibrary(cacheKey: string): SpriteLibrary | undefined {
  return baked.get(cacheKey)
}

/**
 * Data URL of ONE sprite recoloured for a theme palette. Themes without a
 * palette (Modern Retro) get the stock registered URL back. Any failure falls
 * back to the stock URL — callers (e.g. the menu title tanks) must not break
 * because one decoration could not be re-skinned.
 */
export async function themedSpriteDataUrl(key: string, palette?: SpritePalette): Promise<string> {
  const url = SPRITE_URLS[key]
  if (!palette) return url
  try {
    const res = await fetch(url)
    if (!res.ok) return url
    const raw = await res.text()
    const svg = recolorSpriteSvg(raw, palette, key)
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  } catch {
    return url
  }
}

/**
 * Build (and cache) a sprite library recoloured for `palette`. Failures on
 * individual sprites are skipped — the renderer falls back to procedural art
 * for anything missing, matching the stock library's tolerance.
 */
export function themedSpriteLibrary(
  palette: SpritePalette,
  cacheKey: string,
): Promise<SpriteLibrary> {
  const existing = pending.get(cacheKey)
  if (existing) return existing
  const task = (async () => {
    // Fail fast on a key typo: an unmapped sprite would silently keep the
    // stock palette while its neighbours get recoloured.
    const missing = RECOLORABLE_SPRITE_KEYS.filter((k) => !(k in SPRITE_URLS))
    if (missing.length > 0) {
      throw new Error(`spriteRoles: keys missing from SPRITE_URLS registry: ${missing.join(', ')}`)
    }
    const lib = new SpriteLibrary()
    const sources: Record<string, HTMLImageElement> = {}
    await Promise.all(
      Object.entries(SPRITE_URLS).map(async ([key, url]) => {
        try {
          const res = await fetch(url)
          if (!res.ok) return
          const raw = await res.text()
          sources[key] = await loadSvgImage(recolorSpriteSvg(raw, palette, key))
        } catch {
          // Missing/unparseable sprite → skip; procedural fallback covers it.
        }
      }),
    )
    lib.loadFromSources(sources)
    baked.set(cacheKey, lib)
    return lib
  })()
  pending.set(cacheKey, task)
  return task
}

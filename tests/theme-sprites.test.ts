import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { recolorSpriteSvg, rampColor } from '../src/assets/sprites/spriteRoles'
import {
  THEME_DEFINITIONS,
  THEMES,
  DEFAULT_THEME,
  GLACIAL_SPRITES,
  DUSK_SPRITES,
} from '../src/config/theme'

const ROLE_KEYS = [
  'player',
  'player2',
  'enemyBasic',
  'enemyFast',
  'enemyPower',
  'enemyArmor',
  'ally',
  'decoy',
  'itemBg',
  'accent',
  'tread',
  'brick',
  'mortar',
  'forest',
  'water',
] as const

describe('sprite role ramps', () => {
  it('keeps light / base / dark ordering', () => {
    const base = '#3366cc'
    const [light, mid, dark] = [rampColor(base, 0), rampColor(base, 1), rampColor(base, 2)]
    expect(mid).toBe(base)
    expect(light).not.toBe(base)
    expect(dark).not.toBe(base)
    // Light stop must be brighter than base; dark stop darker.
    const lum = (hex: string) => {
      const n = parseInt(hex.slice(1), 16)
      return (n >> 16) & (0xff + ((n >> 8) & 0xff) + (n & 0xff))
    }
    expect(lum(light)).toBeGreaterThan(lum(mid))
    expect(lum(dark)).toBeLessThan(lum(mid))
  })

  it('extra black mix darkens the stop further', () => {
    expect(rampColor('#3366cc', 1, 0.5)).not.toBe(rampColor('#3366cc', 1))
    expect(rampColor('#3366cc', 1, 0.5)).toBe(rampColor('#3366cc', 1, 0.5))
  })
})

describe('recolorSpriteSvg', () => {
  const palette = { ...GLACIAL_SPRITES }

  it('rewrites mapped hexes for the matching sprite only', () => {
    // Player hull gold in player1.svg…
    const player = recolorSpriteSvg('<svg fill="#F4C430"/>', palette, 'tank.player1')
    expect(player).toContain(GLACIAL_SPRITES.player)
    expect(player).not.toContain('#F4C430')

    // …but the same gold is the ally commander star, so it maps to `accent`.
    const ally = recolorSpriteSvg('<svg fill="#F4C430"/>', palette, 'tank.ally')
    expect(ally).toContain(GLACIAL_SPRITES.accent)
  })

  it('leaves unmapped hexes untouched', () => {
    const raw = '<svg><path fill="#123456" stroke="#FFFFFF"/></svg>'
    expect(recolorSpriteSvg(raw, palette, 'tank.player1')).toBe(raw)
  })

  it('is a no-op without a palette', () => {
    const raw = '<svg fill="#F4C430"/>'
    expect(recolorSpriteSvg(raw, undefined, 'tank.player1')).toBe(raw)
  })

  it('skips roles the palette does not define', () => {
    const out = recolorSpriteSvg('<svg fill="#F4C430"/>', {}, 'tank.player1')
    expect(out).toBe('<svg fill="#F4C430"/>')
  })

  // Guards against the key-drift class of bug: the role tables are keyed by
  // SPRITE_URLS names (`tank.basic`, `tank.power`, …), so a typo silently leaves
  // that hull in the stock palette while everything around it is recoloured.
  it('recolors every hull through its exact registry key', () => {
    const cases: Array<[string, string, keyof typeof DUSK_SPRITES]> = [
      ['tank.player1', '#F4C430', 'player'],
      ['tank.player2', '#3D9BF5', 'player2'],
      ['tank.basic', '#E23B2C', 'enemyBasic'],
      ['tank.fast', '#22C3DC', 'enemyFast'],
      ['tank.power', '#8B5CF6', 'enemyPower'],
      ['tank.armor', '#9AA3AD', 'enemyArmor'],
      ['tank.ally', '#A06BE8', 'ally'],
      ['tank.decoy', '#DDE3EA', 'decoy'],
    ]
    for (const [key, sourceHex, role] of cases) {
      const out = recolorSpriteSvg(`<svg fill="${sourceHex}"/>`, DUSK_SPRITES, key)
      expect(out).toContain(DUSK_SPRITES[role])
      expect(out).not.toContain(sourceHex)
    }
  })

  it('recolors item badges through their registry keys', () => {
    // Badge ramps are keyed by their mid stop, which maps 1:1 to `itemBg`.
    const star = recolorSpriteSvg('<svg fill="#28409E"/>', DUSK_SPRITES, 'item.star')
    expect(star).toContain(DUSK_SPRITES.itemBg)
    const repair = recolorSpriteSvg('<svg fill="#2A7A50"/>', DUSK_SPRITES, 'item.repair')
    expect(repair).toContain(DUSK_SPRITES.itemBg)
  })
})

describe('registered themes', () => {
  it('exposes modern plus the two new sprite-themed entries', () => {
    expect(THEME_DEFINITIONS.map((d) => d.key)).toEqual(['modern', 'glacial', 'dusk'])
    expect(Object.keys(THEMES)).toEqual(['modern', 'glacial', 'dusk'])
    expect(DEFAULT_THEME).toBe('modern')
  })

  it('gives every sprite palette all roles used by the recolor tables', () => {
    for (const key of ['glacial', 'dusk']) {
      const def = THEME_DEFINITIONS.find((d) => d.key === key)!
      expect(def.sprite).toBeDefined()
      for (const role of ROLE_KEYS) {
        expect(def.sprite![role]).toMatch(/^#/)
      }
    }
  })
})

/**
 * 启动预热接线守卫：带调色板的主题在 boot 就并行开跑，首帧前等完，
 * 这样第一帧直接画最终主题的 SVG（否则先闪一帧程序化兜底）。
 */
describe('boot 主题精灵预热接线', () => {
  const ROOT = join(import.meta.dir, '..')
  const LOOP = readFileSync(join(ROOT, 'src/game/GameLoop.ts'), 'utf8')
  const PRESENTATION = readFileSync(join(ROOT, 'src/presentation/PresentationLayer.ts'), 'utf8')

  it('GameLoop 并行预热主题精灵并在首帧前等待', () => {
    expect(LOOP).toContain('themedSpriteLibrary(')
    expect(LOOP).toContain('await themedReady')
  })

  it('PresentationLayer 首帧可同步命中已烘焙的主题库', () => {
    expect(PRESENTATION).toContain('getCachedThemedSpriteLibrary(')
  })
})

/**
 * 暂停态切主题的「兜底滞留」守卫。
 *
 * 带调色板的主题（Glacial/Dusk）在切换时才异步烘焙整套 SVG；烘焙期间
 * `skipSvg=true`，画面走程序化兜底。烘焙完成后如果只 `markNeedsRender()`，
 * 0-loop 的静态屏（paused/menu/gameover/victory）没有 rAF 驱动去消费这个
 * 待绘标记 —— 画布会一直停在兜底美术，直到玩家恰好按了某个键。玩家看到
 * 的就是「暂停时切主题，元素渲染很丑」。因此烘焙完成必须主动补绘一次。
 */
describe('暂停态主题切换：异步烘焙完成必须补绘', () => {
  const ROOT = join(import.meta.dir, '..')
  const LOOP = readFileSync(join(ROOT, 'src/game/GameLoop.ts'), 'utf8')
  const PRESENTATION = readFileSync(join(ROOT, 'src/presentation/PresentationLayer.ts'), 'utf8')

  it('PresentationLayer 暴露烘焙完成回调并在 .then 中触发', () => {
    expect(PRESENTATION).toContain('onSpritesReady')
    // 触发点必须在烘焙 resolve 的 .then 里（useSpriteLibrary 之后），
    // 而不是只在同步的缓存命中分支 —— 否则暂停态首次切主题仍会滞留兜底。
    const thenAt = PRESENTATION.indexOf('themedSpriteLibrary(def.sprite, themeKey)')
    const fireAt = PRESENTATION.indexOf('this.onSpritesReady?.()')
    expect(thenAt).toBeGreaterThan(-1)
    expect(fireAt).toBeGreaterThan(thenAt)
  })

  it('GameLoop 把回调接到静态屏刷新（且只在无 loop 驱动时）', () => {
    expect(LOOP).toContain('onSpritesReady')
    // 仅静态屏需要补绘：动作态（playing/recovery/…）与回放由 rAF loop
    // 自己消费待绘标记；回放即使停在 LOW_POWER 态也仍有 loop 保活。
    expect(LOOP).toMatch(
      /onSpritesReady[\s\S]{0,400}LOW_POWER_STATES\.has\(this\.g\.world\.state\)[\s\S]{0,200}refreshStaticScreen\(\)/,
    )
  })
})

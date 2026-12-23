// ================================================================
// EffectSpriteSlice — extracted from the former SpriteArtistEffects.ts mixin
// (plan/refactor.agy.md §1.1 mixin→composition). Bodies moved verbatim:
// `this.<slice-own>` stayed; everything else goes through the owning
// core instance back-reference (`this.r`).
// ================================================================
import type { Direction } from '../../constants'
import { DIR_VECTORS } from '../../utils/direction'
import type { ThemeColors, TankKind } from '../../types'
import {
  POWERUP_GLOW_FREQ,
  paintPowerUpGlow,
  explosionSizeAt,
  explosionAlphaAt,
  BULLET_VISUAL_SCALE,
  paintBullet,
} from './SpriteArtistCore'
import {
  ITEM_KEY_MAP,
  HP_LEVEL_KEYS,
  AURA_CONFIGS,
  auraBucket,
  drawHpLevelAuraPaths,
  drawCommanderAuraPaths,
} from './SpriteArtistCore'
import type { SpriteArtistCore } from './SpriteArtistCore'

/**
 * 双炮口（power 敌人）双弹参数，全部从 `enemy_power.svg` 实测折算：
 * 艺术板 96 中两炮管中心 x=43 / 53（相距 10），精灵按 1.28×TANK 视觉比例
 * 光栅化（96 → 40.96 世界 px，即 0.4267 px/单位）⇒ 世界间距 ≈ 4.27px ≈
 * 0.71×BULLET。弹体宽度对齐炮管口径（6 单位 ≈ 0.43×BULLET）。
 */
const TWIN_BARREL_SPACING_CELLS = 0.71
/** 弹体长度：用户拍板「太长，缩短为 1/4」——2.2 × 1/4 ≈ 0.55 cell。 */
const TWIN_BOLT_LENGTH_CELLS = 0.55
const TWIN_BOLT_WIDTH_CELLS = 0.43

/**
 * 画 power 敌人的平行双弹：两条沿飞行方向的短梭形弹，中心距与双炮管一致。
 * 每条结构同单发炮弹（光晕 → 深色描边 → 主题色弹体 → 白热弹芯），只是尺寸
 * 按炮管口径收敛。纯表现层：弹道 / 命中 / 伤害仍由单个 Bullet 实体决定。
 */
function paintTwinBullets(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  dir: Direction,
  theme: ThemeColors,
): void {
  const sep = size * TWIN_BARREL_SPACING_CELLS
  const len = size * TWIN_BOLT_LENGTH_CELLS
  const w = size * TWIN_BOLT_WIDTH_CELLS
  const v = DIR_VECTORS[dir]
  ctx.save()
  ctx.translate(cx, cy)
  ctx.rotate(Math.atan2(v.dy, v.dx))
  ctx.lineCap = 'round'
  for (const off of [-sep / 2, sep / 2]) {
    // 弹头光晕（随飞行方向前置），让双弹在深色战场上也有存在感。
    ctx.fillStyle = theme.bulletGlow
    ctx.globalAlpha = 0.22
    ctx.beginPath()
    ctx.arc(len * 0.15, off, len * 0.42, 0, Math.PI * 2)
    ctx.fill()
    ctx.globalAlpha = 0.35
    ctx.beginPath()
    ctx.arc(len * 0.15, off, w * 1.6, 0, Math.PI * 2)
    ctx.fill()
    ctx.globalAlpha = 1
    // 深色描边 → 主题色弹体 → 白热弹芯（圆头线段一次成型）。
    const tail = -len / 2 + w * 0.3
    const head = len / 2 - w * 0.15
    // 描边只比弹体宽一点：双弹中心距很小（0.71 cell），厚描边会让两弹
    // 糊在一起；浅色战场上的对比交给外侧光晕 + 主题色弹体本身。
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.38)'
    ctx.lineWidth = w + size * 0.12
    ctx.beginPath()
    ctx.moveTo(tail, off)
    ctx.lineTo(head, off)
    ctx.stroke()
    ctx.strokeStyle = theme.bullet
    ctx.lineWidth = w
    ctx.beginPath()
    ctx.moveTo(tail, off)
    ctx.lineTo(head, off)
    ctx.stroke()
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)'
    ctx.lineWidth = w * 0.42
    ctx.beginPath()
    ctx.moveTo(tail + w * 0.2, off)
    ctx.lineTo(head - w * 0.2, off)
    ctx.stroke()
  }
  ctx.restore()
}

export class EffectSpriteSlice {
  constructor(private r: SpriteArtistCore) {}
  // ================================================================
  // Bullets
  // ================================================================

  drawBullet(x: number, y: number, size: number, dir: Direction, ownerKind?: TankKind): void {
    // Bullets render at 2.5× the logical cell so they stay readable on any
    // field colour. Cached bitmap and direct painter share `paintBullet`,
    // so the two paths are pixel-identical.
    const visual = size * BULLET_VISUAL_SCALE
    const cx = x + size / 2
    const cy = y + size / 2
    const drawOne = (px: number, py: number, d: number): void => {
      const cache = this.r.spriteCache
      if (cache?.built) {
        const sprite = cache.getBulletSprite()
        if (sprite) {
          this.r.ctx.drawImage(sprite, px - d / 2, py - d / 2, d, d)
          return
        }
      }
      // No cache yet: paint directly. The stock gold `bullet.svg` is
      // deliberately NOT used — it ignores the theme and reads as a speck.
      paintBullet(this.r.ctx, px, py, d, this.r.theme)
    }

    // 重型敌人（power）是双炮口：画成与炮管同距的平行双弹。仅表现层处理，
    // 弹道 / 命中 / 伤害仍由单个 Bullet 实体决定（不改平衡、不改回放）。
    if (ownerKind === 'power') {
      paintTwinBullets(this.r.ctx, cx, cy, size, dir, this.r.theme)
      return
    }

    drawOne(cx, cy, visual)
  }

  // ================================================================
  // Placed mines (World.mines)
  // ================================================================

  /**
   * Draw a mine already placed on the field. `armed=false` means the
   * MINE_ARM_MS delay is still running — dim it and add an amber ring so the
   * player can tell it is not live yet. Live mines breathe (alpha pulse), so
   * the SVG's translucent/dashed shell reads as "若隐若现" on the field.
   */
  drawMine(x: number, y: number, size: number, armed: boolean, frame: number): void {
    const ctx = this.r.ctx
    const cache = this.r.spriteCache
    const alpha = armed ? 0.55 : 0.68 + 0.22 * Math.sin(frame * 0.09)
    ctx.save()
    ctx.globalAlpha = alpha
    let drawn = false
    if (cache?.built) {
      const sprite = cache.getMineSprite()
      if (sprite) {
        ctx.drawImage(sprite, x, y, size, size)
        drawn = true
      }
    }
    if (!drawn && !this.r.skipSvg) {
      drawn = this.r.drawSvgCentered('mine', x, y, size)
    }
    if (!drawn) {
      this.drawMineFallback(x, y, size)
    }
    ctx.restore()
    if (armed) {
      ctx.strokeStyle = '#F4C430'
      ctx.lineWidth = Math.max(1, size * 0.06)
      ctx.beginPath()
      ctx.arc(x + size / 2, y + size / 2, size * 0.42, 0, Math.PI * 2)
      ctx.stroke()
    }
  }

  /** Last-resort mine if the SVG/cache is missing — no theme dependency. */
  drawMineFallback(x: number, y: number, size: number): void {
    const ctx = this.r.ctx
    const cx = x + size / 2
    const cy = y + size / 2
    const r = size * 0.3
    ctx.strokeStyle = '#AAB2C0'
    ctx.lineWidth = Math.max(1, size * 0.07)
    ctx.beginPath()
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4
      const dx = Math.cos(a)
      const dy = Math.sin(a)
      ctx.moveTo(cx + dx * r * 0.85, cy + dy * r * 0.85)
      ctx.lineTo(cx + dx * r * 1.35, cy + dy * r * 1.35)
    }
    ctx.stroke()
    ctx.fillStyle = '#20252F'
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#FF4B3E'
    ctx.beginPath()
    ctx.arc(cx + r * 0.28, cy + r * 0.2, Math.max(1, size * 0.07), 0, Math.PI * 2)
    ctx.fill()
  }

  // ================================================================
  // Power-ups
  // ================================================================

  drawPowerUp(
    x: number,
    y: number,
    size: number,
    type: string,
    frame: number,
    lifeTimer?: number,
    maxLife?: number,
  ): void {
    const ctx = this.r.ctx
    const cx = x + size / 2
    const cy = y + size / 2
    const key = ITEM_KEY_MAP[type]

    // --- animated golden halo (the "sparkle / glow" base of the unified look) ---
    // R4-glow: pre-rendered 16-pulse-bucket bitmap replaces per-frame
    // createRadialGradient + 3 addColorStop + arc fill. Pixel-identical.
    const cache = this.r.spriteCache
    if (cache?.built) {
      const glowSprite = cache.getPowerUpGlowSprite(auraBucket(frame, POWERUP_GLOW_FREQ))
      if (glowSprite) {
        const gs = cache.powerUpGlowCanvasSize
        ctx.drawImage(glowSprite, cx - gs / 2, cy - gs / 2, gs, gs)
      } else {
        this.drawPowerUpGlowDirect(cx, cy, size, frame)
      }
    } else {
      this.drawPowerUpGlowDirect(cx, cy, size, frame)
    }

    // --- pre-rasterized (or direct SVG) pentagon-framed item bitmap ---
    let drawn = false
    if (key) {
      const cache = this.r.spriteCache
      if (cache?.built) {
        const sprite = cache.getItemSprite(key)
        if (sprite) {
          ctx.drawImage(sprite, x, y, size, size)
          drawn = true
        }
      }
      if (!drawn && this.r.drawSvgCentered(key, x, y, size)) drawn = true
    }

    // --- fallback: draw a unified pentagon badge so items never go invisible ---
    if (!drawn) {
      this.drawPowerUpFallback(x, y, size, type)
    }

    // --- twinkling sparkles on top (unified "闪闪发光" effect) ---
    this.drawPowerUpSparkles(cx, cy, size, frame)

    // --- countdown timer display ---
    if (lifeTimer !== undefined && maxLife !== undefined && maxLife > 0) {
      this.drawPowerUpCountdown(cx, cy, size, lifeTimer, maxLife)
    }
  }

  /**
   * Direct (non-cached) power-up glow — fallback when SpriteCache is not
   * available (procedural / no-cache themes). Delegates to the shared
   * painter (§2.3) with the frame pulse, so it is pixel-identical to the
   * pre-rendered bitmap path by construction. Power-ups are always
   * CELL-sized (size === CELL).
   */
  drawPowerUpGlowDirect(cx: number, cy: number, size: number, frame: number): void {
    const p = 0.5 + 0.5 * Math.sin(frame * POWERUP_GLOW_FREQ)
    paintPowerUpGlow(this.r.ctx, cx, cy, size, p)
  }

  /** Draw countdown timer on power-up (top-right corner, visible from spawn) */
  drawPowerUpCountdown(
    cx: number,
    cy: number,
    size: number,
    lifeTimer: number,
    maxLife: number,
  ): void {
    const ctx = this.r.ctx
    const remaining = Math.max(0, maxLife - lifeTimer)
    const seconds = Math.ceil(remaining / 1000)

    // Show countdown from the beginning (not just last 10 seconds)
    // Position at top-right corner of the power-up bounding box
    const padding = size * 0.08
    const x = cx + size * 0.5 - padding
    const y = cy - size * 0.5 + padding

    // Font size: reasonable, not covering the power-up shape
    const fontSize = Math.max(9, size * 0.28)
    const prevFont = ctx.font
    const prevAlign = ctx.textAlign
    const prevBaseline = ctx.textBaseline
    const prevFillStyle = ctx.fillStyle
    // P0 GC fix: cache the font string per fontSize (power-ups are always
    // CELL-sized → fontSize is constant → string computed once, reused).
    ctx.font =
      this.r.fontStringCache[fontSize] ??
      (this.r.fontStringCache[fontSize] = `bold ${fontSize}px monospace`)
    ctx.textAlign = 'right'
    ctx.textBaseline = 'top'

    // Background rounded rect for readability (small, top-right)
    // Cache the width: the font is deterministic in `fontSize`, so key on it.
    // P0 GC fix: nested cache (fontSize → text → width) replaces the old
    // `Record<"${fontSize}:${text}", width>` — no template-string key alloc.
    const secStr = String(seconds)
    let sizeCache = this.r.digitWidthCache[fontSize]
    if (!sizeCache) {
      sizeCache = {}
      this.r.digitWidthCache[fontSize] = sizeCache
    }
    const textWidth = sizeCache[secStr] ?? (sizeCache[secStr] = ctx.measureText(secStr).width)
    const bgPadding = fontSize * 0.25
    const bgWidth = textWidth + bgPadding * 2
    const bgHeight = fontSize + bgPadding * 0.8
    const bgX = x - bgWidth + bgPadding
    const bgY = y - bgPadding * 0.4
    const radius = bgHeight * 0.35

    ctx.fillStyle = 'rgba(0, 0, 0, 0.75)'
    ctx.beginPath()
    ctx.roundRect(bgX, bgY, bgWidth, bgHeight, radius)
    ctx.fill()

    // Countdown text - color changes based on urgency
    if (seconds <= 3) {
      ctx.fillStyle = '#ff4444' // Red for urgent
    } else if (seconds <= 5) {
      ctx.fillStyle = '#ffaa00' // Orange for warning
    } else if (seconds <= 10) {
      ctx.fillStyle = '#ffff00' // Yellow for attention
    } else {
      ctx.fillStyle = '#ffffff' // White for normal
    }

    ctx.fillText(secStr, x, y)
    ctx.font = prevFont
    ctx.textAlign = prevAlign
    ctx.textBaseline = prevBaseline
    ctx.fillStyle = prevFillStyle
  }

  /** Twinkling 4-point sparkles orbiting the item — the animated "sparkle". */
  drawPowerUpSparkles(cx: number, cy: number, size: number, frame: number): void {
    const ctx = this.r.ctx
    const n = 4
    const R = size * 0.44
    const prevCap = ctx.lineCap
    const prevAlpha = ctx.globalAlpha
    const prevStroke = ctx.strokeStyle
    const prevLW = ctx.lineWidth
    ctx.lineCap = 'round'
    for (let i = 0; i < n; i++) {
      const ang = (i / n) * Math.PI * 2 + frame * 0.025
      const sx = cx + Math.cos(ang) * R
      const sy = cy + Math.sin(ang) * R * 0.82
      const tw = 0.5 + 0.5 * Math.sin(frame * 0.16 + i * 1.7)
      const len = size * 0.07 * (0.5 + 0.7 * tw)
      ctx.globalAlpha = 0.25 + 0.65 * tw
      ctx.strokeStyle = '#FFF6C8'
      ctx.lineWidth = Math.max(1, size * 0.03)
      ctx.beginPath()
      ctx.moveTo(sx - len, sy)
      ctx.lineTo(sx + len, sy)
      ctx.moveTo(sx, sy - len)
      ctx.lineTo(sx, sy + len)
      ctx.stroke()
    }
    ctx.lineCap = prevCap
    ctx.globalAlpha = prevAlpha
    ctx.strokeStyle = prevStroke
    ctx.lineWidth = prevLW
  }

  /** Last-resort draw if the SVG sprite is missing: a plain gold pentagon + glyph. */
  drawPowerUpFallback(x: number, y: number, size: number, type: string): void {
    const ctx = this.r.ctx
    const cx = x + size / 2
    const cy = y + size / 2
    ctx.beginPath()
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5
      const r = size * 0.46
      const px = cx + Math.cos(a) * r
      const py = cy + Math.sin(a) * r
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()

    // Type-specific colors
    let fillColor = '#28409E'
    let strokeColor = '#F4C430'
    let glyphColor = '#FFE9A8'

    switch (type) {
      case 'fence':
        fillColor = '#808080'
        strokeColor = '#C0C0C0'
        glyphColor = '#E0E0E0'
        break
      case 'boat':
        fillColor = '#2060A0'
        strokeColor = '#40A0FF'
        glyphColor = '#80D0FF'
        break
    }

    ctx.fillStyle = fillColor
    ctx.fill()
    ctx.strokeStyle = strokeColor
    ctx.lineWidth = Math.max(1.5, size * 0.08)
    ctx.stroke()
    ctx.fillStyle = glyphColor
    ctx.beginPath()
    ctx.arc(cx, cy, size * 0.18, 0, Math.PI * 2)
    ctx.fill()
  }

  // ================================================================
  // Spawn Animation
  // ================================================================

  drawSpawn(x: number, y: number, size: number, frame: number): void {
    const ctx = this.r.ctx
    const t = this.r.theme
    const phase = Math.floor(frame / 4) % 4
    const s = size / 2
    const cx = x + size / 2
    const cy = y + size / 2

    ctx.fillStyle = t.spawn
    switch (phase) {
      case 0:
        ctx.fillRect(cx - s, y, s * 2, size)
        break
      case 1:
        ctx.fillRect(x, cy - s, size, s * 2)
        break
      case 2:
        ctx.fillRect(x, y, size, size)
        ctx.fillStyle = t.bg
        ctx.fillRect(cx - s / 2, cy - s / 2, s, s)
        break
      case 3:
        ctx.fillRect(cx - s, y, s * 2, size)
        ctx.fillRect(x, cy - s, size, s * 2)
        break
    }
  }

  // ================================================================
  // Shield Effect
  // ================================================================

  drawShield(x: number, y: number, size: number, frame: number): void {
    // Fast path: pre-rasterized shield bitmap
    const cache = this.r.spriteCache
    if (cache?.built) {
      const sprite = cache.getEffectSprite('fx.shield')
      if (sprite) {
        const cs = cache.canvasSize
        const cx = x + size / 2
        const cy = y + size / 2
        this.r.ctx.drawImage(sprite, cx - cs / 2, cy - cs / 2, cs, cs)
        return
      }
    }
    if (this.r.drawSvgCentered('fx.shield', x, y, size, 0, 1.28)) return
    const ctx = this.r.ctx
    const blink = Math.floor(frame / 4) % 2 === 0
    ctx.strokeStyle = blink ? 'rgba(255,255,255,0.7)' : 'rgba(128,192,255,0.5)'
    ctx.lineWidth = 2
    ctx.strokeRect(x - 2, y - 2, size + 4, size + 4)

    // Inner glow
    ctx.strokeStyle = blink ? 'rgba(128,192,255,0.3)' : 'rgba(255,255,255,0.2)'
    ctx.lineWidth = 1
    ctx.strokeRect(x - 1, y - 1, size + 2, size + 2)
  }

  // ================================================================
  // Boat (amphibious) status overlay
  // ================================================================

  /**
   * Direction-agnostic wave bubble drawn on top of a tank while `boatTimer>0`.
   * Mirrors drawShield's cache → SVG → procedural fallback chain; no animation
   * phase, so the render signature only needs a boolean boat bit.
   */
  drawBoat(x: number, y: number, size: number): void {
    const cache = this.r.spriteCache
    if (cache?.built) {
      const sprite = cache.getEffectSprite('fx.boat')
      if (sprite) {
        const cs = cache.canvasSize
        const cx = x + size / 2
        const cy = y + size / 2
        this.r.ctx.drawImage(sprite, cx - cs / 2, cy - cs / 2, cs, cs)
        return
      }
    }
    if (this.r.drawSvgCentered('fx.boat', x, y, size, 0, 1.28)) return
    const ctx = this.r.ctx
    ctx.strokeStyle = 'rgba(255,166,61,0.9)'
    ctx.lineWidth = 2
    ctx.strokeRect(x - 2, y - 2, size + 4, size + 4)
    ctx.strokeStyle = 'rgba(255,224,163,0.5)'
    ctx.lineWidth = 1
    ctx.strokeRect(x - 1, y - 1, size + 2, size + 2)
  }

  // ================================================================
  // Explosions (enhanced multi-stage)
  // ================================================================

  drawExplosion(x: number, y: number, size: number, progress: number, kind: 'small' | 'big'): void {
    const ctx = this.r.ctx
    const t = this.r.theme

    // Fast path: pre-rasterized explosion bitmap (canvas-to-canvas blit, no SVG rasterize)
    const cache = this.r.spriteCache
    const expSprite = cache?.built ? cache.getExplosionSprite() : null
    if (expSprite) {
      this.blitExplosion(expSprite, x, y, size, progress, kind)
      return
    }

    // SVG fallback
    const img = this.r.lib?.get('fx.explosion')
    if (img) {
      this.blitExplosion(img, x, y, size, progress, kind)
      return
    }

    if (kind === 'big') {
      // Flash phase (0-0.15)
      if (progress < 0.15) {
        const flashAlpha = 1 - progress / 0.15
        ctx.fillStyle = `rgba(255,255,255,${flashAlpha * 0.6})`
        ctx.beginPath()
        ctx.arc(x, y, size * 1.2, 0, Math.PI * 2)
        ctx.fill()
      }

      // Expand phase
      const r = size * (0.2 + progress * 0.8)
      const fadeAlpha = progress < 0.7 ? 1 : 1 - (progress - 0.7) / 0.3

      // Outer
      ctx.globalAlpha = fadeAlpha * 0.7
      ctx.fillStyle = t.explosion3
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()

      // Mid
      ctx.globalAlpha = fadeAlpha * 0.85
      ctx.fillStyle = t.explosion2
      ctx.beginPath()
      ctx.arc(x, y, r * 0.65, 0, Math.PI * 2)
      ctx.fill()

      // Inner
      ctx.globalAlpha = fadeAlpha
      ctx.fillStyle = t.explosion1
      ctx.beginPath()
      ctx.arc(x, y, r * 0.35, 0, Math.PI * 2)
      ctx.fill()

      // Core
      if (progress < 0.5) {
        ctx.globalAlpha = 1 - progress * 2
        ctx.fillStyle = '#ffffff'
        ctx.beginPath()
        ctx.arc(x, y, r * 0.15, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.globalAlpha = 1
    } else {
      const r = size * (0.3 + progress * 0.5)
      const fadeAlpha = progress < 0.7 ? 1 : 1 - (progress - 0.7) / 0.3

      ctx.globalAlpha = fadeAlpha
      ctx.fillStyle = t.explosion1
      ctx.beginPath()
      ctx.arc(x, y, r * 0.5, 0, Math.PI * 2)
      ctx.fill()

      ctx.globalAlpha = fadeAlpha * 0.6
      ctx.fillStyle = t.explosion2
      ctx.beginPath()
      ctx.arc(x, y, r * 0.3, 0, Math.PI * 2)
      ctx.fill()

      ctx.globalAlpha = 1
    }
  }

  /** Blit an explosion source (cached bitmap or SVG image) with the shared
   *  grow/fade math (§2.3) — both drawExplosion fast paths were hand-copies. */
  private blitExplosion(
    src: CanvasImageSource,
    x: number,
    y: number,
    size: number,
    progress: number,
    kind: 'small' | 'big',
  ): void {
    const s2 = explosionSizeAt(size, progress, kind)
    const ctx = this.r.ctx
    ctx.globalAlpha = explosionAlphaAt(progress)
    ctx.drawImage(src, x - s2 / 2, y - s2 / 2, s2, s2)
    ctx.globalAlpha = 1
  }

  /**
   * Draw visual HP Level aura decoration around/under tank.
   * Levels 2~6 each feature a visually distinct ring shape & color.
   *
   * R3: fast path blits a pre-rendered bitmap (16 pulse buckets per level) —
   * 1 drawImage replaces 1–2 path ops + manual property save/restore. Fallback
   * draws paths directly when the SpriteCache is not built.
   */
  drawHpLevelAura(x: number, y: number, size: number, hpLevel: number, frame: number): void {
    if (hpLevel <= 1 || hpLevel > 6) return
    const key = HP_LEVEL_KEYS[hpLevel]
    const cfg = AURA_CONFIGS[key]
    const cache = this.r.spriteCache
    if (cache?.built) {
      const sprite = cache.getAuraSprite(key, auraBucket(frame, cfg.freq))
      if (sprite) {
        this.r.ctx.drawImage(sprite, x - cfg.offset, y - cfg.offset, cfg.canvasSize, cfg.canvasSize)
        return
      }
    }
    const ctx = this.r.ctx
    const pulse = Math.sin(frame * cfg.freq) * 0.5 + 0.5
    const prevStroke = ctx.strokeStyle
    const prevLW = ctx.lineWidth
    const prevAlpha = ctx.globalAlpha
    const prevFill = ctx.fillStyle
    drawHpLevelAuraPaths(ctx, x, y, size, hpLevel, pulse)
    ctx.strokeStyle = prevStroke
    ctx.lineWidth = prevLW
    ctx.globalAlpha = prevAlpha
    ctx.fillStyle = prevFill
  }

  /**
   * Draw elite commander visual decoration — a prominent pulsing aura
   * that makes commanders immediately recognizable on the battlefield.
   *
   * R3: fast path blits a pre-rendered bitmap (16 pulse buckets) — 1 drawImage
   * replaces 7 path ops (2 ring strokes + 4 spike fills + 1 gradient fill) +
   * manual property save/restore + a per-frame `createRadialGradient`. The
   * gradient allocation alone is a measurable cost on software rasterizers.
   * Fallback draws paths directly when the SpriteCache is not built.
   */
  drawCommanderAura(x: number, y: number, size: number, frame: number): void {
    const cfg = AURA_CONFIGS.commander
    const cache = this.r.spriteCache
    if (cache?.built) {
      const sprite = cache.getAuraSprite('commander', auraBucket(frame, cfg.freq))
      if (sprite) {
        this.r.ctx.drawImage(sprite, x - cfg.offset, y - cfg.offset, cfg.canvasSize, cfg.canvasSize)
        return
      }
    }
    const ctx = this.r.ctx
    const pulse = Math.sin(frame * cfg.freq) * 0.5 + 0.5
    const prevStroke = ctx.strokeStyle
    const prevLW = ctx.lineWidth
    const prevAlpha = ctx.globalAlpha
    const prevFill = ctx.fillStyle
    drawCommanderAuraPaths(ctx, x, y, size, pulse)
    ctx.strokeStyle = prevStroke
    ctx.lineWidth = prevLW
    ctx.globalAlpha = prevAlpha
    ctx.fillStyle = prevFill
  }
}

import { describe, it, expect } from 'bun:test'
import { EntityRenderSlice } from '../src/presentation/renderer/GameRendererEntities'
import type { GameRendererCore } from '../src/presentation/renderer/GameRendererCore'
import type { World } from '../src/game/World'
import type { PowerUp, Tank } from '../src/types'

// ================================================================
// 回放暂停时 Tab 调试浮层：坦克 / 道具的 id + 行列坐标（canvas 标签）
//
// 契约（用户报告的需求）：
//  1. 标签文本 = 实体 id + 网格坐标，行 = y 所在格、列 = x 所在格；
//  2. 坦克与道具（power-ups）使用同一格式；死掉的个体不标注；
//  3. 顶部几排翻到实体下方，避免画出界；
//  4. 绘制走「阴影 + 主题强调色」两遍（与分数飘字同一可读性口径）。
//
// 开关门控（仅回放暂停时 Tab 切换）在 GameReplay.handlePlaybackInput，
// 需要完整 Game/DOM，按 §5.5 由门禁与代码评审覆盖；此处钉住纯绘制契约。
// ================================================================

function makeTank(id: number, x: number, y: number, alive = true): Tank {
  return { id, x, y, w: 32, h: 32, alive } as unknown as Tank
}

function makePowerUp(id: number, x: number, y: number, alive = true): PowerUp {
  return { id, type: 'star', x, y, w: 32, h: 32, alive } as unknown as PowerUp
}

interface Op {
  style: string
  text: string
  x: number
  y: number
}

/** 记录 fillText 调用的伪 ctx（足够 renderDebugLabels 使用）。 */
function spyCtx(): { ctx: CanvasRenderingContext2D; ops: Op[] } {
  const ops: Op[] = []
  const ctx = {
    font: '',
    textAlign: '',
    fillStyle: '',
    // 10px Courier：字宽 0.6em = 6px/字符；ascent/descent 为同量级估计。
    measureText: (text: string) => ({
      width: text.length * 6,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 3,
    }),
    fillText: (text: string, x: number, y: number) => {
      ops.push({ style: ctx.fillStyle, text, x, y })
    },
  }
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops }
}

const ACCENT = '#ffe060'

function drawLabels(tanks: Tank[], powerUps: PowerUp[] = []) {
  const { ctx, ops } = spyCtx()
  const slice = new EntityRenderSlice({ ctx } as unknown as GameRendererCore)
  const world = {
    theme: { hudAccent: ACCENT },
    powerUps,
  } as unknown as World
  slice.renderDebugLabels(world, tanks)
  return ops
}

describe('EntityRenderSlice.labelText', () => {
  it('renders #id + r行,c列 (row from y, col from x)', () => {
    // x=80 → col 5, y=48 → row 3（CELL=16）
    expect(EntityRenderSlice.labelText(makeTank(12, 80, 48))).toBe('#12 r3,c5')
    // 原点：row/col 均为 0。
    expect(EntityRenderSlice.labelText(makeTank(1, 0, 0))).toBe('#1 r0,c0')
    // 大 id 与边界格。
    expect(EntityRenderSlice.labelText(makeTank(4096, 415, 415))).toBe('#4096 r25,c25')
  })

  it('is structural — power-ups share the exact same format', () => {
    expect(EntityRenderSlice.labelText(makePowerUp(5, 96, 32))).toBe('#5 r2,c6')
  })
})

describe('EntityRenderSlice.renderDebugLabels', () => {
  it('draws shadow + accent passes, centered on each entity', () => {
    const ops = drawLabels([makeTank(7, 80, 48)], [makePowerUp(5, 96, 32)])
    // 顺序：先坦克后道具（renderDebugLabels 的固定遍历顺序）。
    expect(ops).toEqual([
      { style: 'rgba(0,0,0,0.65)', text: '#7 r3,c5', x: 80 + 16 + 1, y: 48 - 3 + 1 },
      { style: ACCENT, text: '#7 r3,c5', x: 80 + 16, y: 48 - 3 },
      { style: 'rgba(0,0,0,0.65)', text: '#5 r2,c6', x: 96 + 16 + 1, y: 32 - 3 + 1 },
      { style: ACCENT, text: '#5 r2,c6', x: 96 + 16, y: 32 - 3 },
    ])
  })

  it('skips dead tanks and dead power-ups entirely', () => {
    const ops = drawLabels(
      [makeTank(1, 80, 48, false), makeTank(2, 16, 16, true)],
      [makePowerUp(8, 32, 32, false), makePowerUp(9, 48, 48, true)],
    )
    expect(ops.map((o) => o.text)).toEqual(['#2 r1,c1', '#2 r1,c1', '#9 r3,c3', '#9 r3,c3'])
  })

  it('flips below the entity on the top rows so labels stay in-field', () => {
    const topTank = drawLabels([makeTank(3, 32, 8)])
    expect(topTank[1].y).toBe(8 + 32 + 11)
    const normalTank = drawLabels([makeTank(3, 32, 48)])
    expect(normalTank[1].y).toBe(48 - 3)
    const topPu = drawLabels([], [makePowerUp(4, 32, 8)])
    expect(topPu[1].y).toBe(8 + 32 + 11)
  })

  // 边缘钳制：标签盒（含 1px 阴影偏移）必须完整留在 416px 战场内，
  // 距边至少 2px——否则画布边缘会把字裁掉。
  describe('edge clamping (labels never bleed off the canvas)', () => {
    // '#1 r3,c0' = 8 字符 × 6px = 48px 宽 → 半宽 24；钳制区间 [27, 389]。
    it('clamps a left-edge tank label inside the field', () => {
      const ops = drawLabels([makeTank(1, 8, 48)])
      expect(ops[1].x).toBe(27)
      expect(ops[0].x).toBe(28) // 阴影pass整体 +1
    })

    it('clamps a right-edge tank label inside the field', () => {
      // x=400 → col 25，文本 '#2 r3,c25' = 9 字符 × 6px = 54px 宽 → 半宽 27。
      const ops = drawLabels([makeTank(2, 400, 48)])
      expect(ops[1].x).toBe(416 - 27 - 2 - 1)
      expect(ops[0].x).toBe(416 - 27 - 2)
    })

    it('clamps a right-edge power-up label inside the field', () => {
      const ops = drawLabels([], [makePowerUp(6, 400, 48)])
      expect(ops[1].x).toBe(416 - 27 - 2 - 1)
    })

    it('clamps a top-row label baseline down so the glyph box stays in-field', () => {
      // y=12 走上方放置（12 >= 12），理想基线 9 会被抬到 11。
      const ops = drawLabels([makeTank(4, 80, 12)])
      expect(ops[1].y).toBe(11)
      expect(ops[0].y).toBe(12)
    })

    it('leaves a bottom-row label above the tank untouched (no clamp needed)', () => {
      const ops = drawLabels([makeTank(5, 80, 384)])
      expect(ops[1].y).toBe(381)
    })
  })
})

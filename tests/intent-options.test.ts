/**
 * P′-4a：option 联合槽契约（预注册 p4 映射 / 掩码 / target 规则）。
 * 纯函数测试——不依赖 World（nearestBaseAnchor 的几何由 hier-option-executor 的
 * 集成用例覆盖）。
 */
import { describe, expect, it } from 'bun:test'
import {
  INTENT_TO_OPTION_SLOT,
  OPTION_DIM,
  OPTION_INJECT_DIM,
  OPTION_SLOTS,
  OPTION_SLOT_IDS,
  OPTION_SLOT_MASK,
  OPTION_SLOT_SHAPING_MULT,
  baseAnchorCells,
  baseThreatInfo,
  buildOptionCommandFromContext,
  intentIndexToOptionSlot,
  isOptionSlotValid,
  nearestAnchorTo,
  optionSlotId,
  optionSlotShapingMult,
  type OptionCommandContext,
} from '../src/ai/intent/options'
import { INTENT_IDS } from '../src/ai/intent/vocab'
import { BASE_POS, CELL } from '../src/constants'
import { World } from '../src/game/World'
import type { Tank } from '../src/types'

const NO_TARGET: OptionCommandContext = {
  hasEnemy: false,
  hasPowerUp: false,
  threatened: false,
  anchor: null,
}
const ENEMY: OptionCommandContext = { ...NO_TARGET, hasEnemy: true }
const ANCHOR = { col: 6, row: 24 }
const HOLDING: OptionCommandContext = {
  ...NO_TARGET,
  hasEnemy: true,
  threatened: true,
  anchor: ANCHOR,
}
const ANCHOR_ONLY: OptionCommandContext = {
  ...NO_TARGET,
  hasEnemy: true,
  anchor: ANCHOR,
}
const THREAT_ANCHOR = { col: 6, row: 20 }
const DEFENSE_THREAT: OptionCommandContext = {
  ...HOLDING,
  threatEnemyId: 42,
  threatAnchor: THREAT_ANCHOR,
}

describe('P′-4a option slot vocab', () => {
  it('6 槽与注入维/掩码（P-E：槽 1 改为 BREAK；HOLD_break 整槽禁用）', () => {
    expect(OPTION_DIM).toBe(6)
    expect(OPTION_INJECT_DIM).toBe(7)
    expect(OPTION_SLOTS.map((s) => s.id)).toEqual([
      'HUNT_direct',
      'BREAK',
      'INTERCEPT_BASE_direct',
      'INTERCEPT_BASE_break',
      'HOLD_direct',
      'HOLD_break',
    ])
    expect(OPTION_SLOT_IDS[1]).toBe('BREAK')
    expect(OPTION_SLOT_IDS[5]).toBe('HOLD_break')
    expect(OPTION_SLOT_MASK).toEqual([1, 1, 1, 1, 1, 0])
    expect(isOptionSlotValid(1)).toBe(true)
    expect(isOptionSlotValid(5)).toBe(false)
    expect(isOptionSlotValid(4)).toBe(true)
    expect(isOptionSlotValid(-1)).toBe(false)
    expect(isOptionSlotValid(6)).toBe(false)
    expect(optionSlotId(1)).toBe('BREAK')
    expect(optionSlotId(99)).toBe('?')
  })

  it('8 意图 → 槽 = 预注册 option3 映射 + CLEAR→break', () => {
    expect(INTENT_IDS.map((id) => INTENT_TO_OPTION_SLOT[id])).toEqual([2, 2, 0, 4, 1, 0, 0, 4])
    expect(INTENT_IDS.map((_, i) => intentIndexToOptionSlot(i))).toEqual([2, 2, 0, 4, 1, 0, 0, 4])
    expect(intentIndexToOptionSlot(99)).toBe(0)
  })

  it('shaping 权重镜像防守类放大（HOLD 1.6 / IB 1.2 / HUNT 1.0）', () => {
    expect(OPTION_SLOT_SHAPING_MULT).toEqual([1.0, 1.0, 1.2, 1.2, 1.6, 1.0])
    expect(optionSlotShapingMult(4)).toBe(1.6)
    expect(optionSlotShapingMult(99)).toBe(1.0)
  })
})

describe('P′-4a option command rules', () => {
  it('HUNT：**纯委托**（targetKind=none，target 交候选链），不受 P-E BREAK 改动影响', () => {
    // 2026-12-03 变更（§199）：HUNT 不再注入 target。注入会把执行切到 `NNOption` 的
    // 「目标执行」分支（自己 navigateTowards + 开火），绕过 God 的 7 候选链 ——
    // 700 局配对实测 54.29% → 76.43%（+22.14pp，LCB +18.18）。原用例钉的是旧行为。
    const hunt = buildOptionCommandFromContext(0, ENEMY)
    expect(hunt).toMatchObject({
      option: 'HUNT',
      targetKind: 'none',
      pathMode: 'direct',
      param: 0,
    })
    expect(buildOptionCommandFromContext(0, NO_TARGET)).toMatchObject({
      option: 'HUNT',
      targetKind: 'none',
      pathMode: 'direct',
    })
  })

  it('P-E BREAK：有敌即显式敌目标 + break；无敌回落 direct；L0 不拆 anchor', () => {
    const brk = buildOptionCommandFromContext(1, ENEMY)
    expect(brk).toMatchObject({ option: 'INTERCEPT', targetKind: 'enemy', pathMode: 'break' })
    const defense = buildOptionCommandFromContext(1, DEFENSE_THREAT)
    expect(defense).toMatchObject({
      option: 'INTERCEPT',
      targetKind: 'enemy',
      targetId: 42,
      pathMode: 'break',
    })
    const pickup = buildOptionCommandFromContext(1, { ...NO_TARGET, hasPowerUp: true })
    expect(pickup).toMatchObject({ targetKind: 'none', pathMode: 'direct', target: null })
    const none = buildOptionCommandFromContext(1, NO_TARGET)
    expect(none).toMatchObject({ option: 'INTERCEPT', targetKind: 'none', pathMode: 'direct' })
  })

  it('INTERCEPT_BASE：威胁→最近敌（break 槽可拆）；否则基地锚点 direct', () => {
    const ib = buildOptionCommandFromContext(2, HOLDING)
    expect(ib).toMatchObject({ option: 'INTERCEPT', targetKind: 'enemy', pathMode: 'direct' })
    const ibBreak = buildOptionCommandFromContext(3, HOLDING)
    expect(ibBreak).toMatchObject({ targetKind: 'enemy', pathMode: 'break' })
    const guard = buildOptionCommandFromContext(3, ANCHOR_ONLY)
    expect(guard).toMatchObject({
      option: 'INTERCEPT',
      targetKind: 'anchor',
      target: ANCHOR,
      pathMode: 'direct',
    })
    const none = buildOptionCommandFromContext(2, NO_TARGET)
    expect(none).toMatchObject({ option: 'INTERCEPT', targetKind: 'none', pathMode: 'direct' })
  })

  it('HOLD：基地锚点；无锚点纯委托；HOLD_break 恒 direct', () => {
    const hold = buildOptionCommandFromContext(4, { ...NO_TARGET, anchor: ANCHOR })
    expect(hold).toMatchObject({
      option: 'HOLD_LANE',
      targetKind: 'anchor',
      target: ANCHOR,
      pathMode: 'direct',
    })
    const masked = buildOptionCommandFromContext(5, { ...NO_TARGET, anchor: ANCHOR })
    expect(masked.pathMode).toBe('direct')
    const none = buildOptionCommandFromContext(4, NO_TARGET)
    expect(none).toMatchObject({ option: 'HOLD_LANE', targetKind: 'none', pathMode: 'direct' })
  })

  it('越界槽回退 HUNT_direct（mask 已保证不发生，行为必须有定义）', () => {
    const cmd = buildOptionCommandFromContext(99, ENEMY)
    expect(cmd).toMatchObject({ option: 'HUNT', targetKind: 'none', pathMode: 'direct', param: 0 })
  })
})

describe('intent_target=defense target 规则', () => {
  it('nearest：即使 ctx 带 threat 字段也不写 targetId / 不换锚点', () => {
    const ib = buildOptionCommandFromContext(2, HOLDING)
    expect(ib.targetKind).toBe('enemy')
    expect(ib.targetId).toBeUndefined()
    const hold = buildOptionCommandFromContext(4, DEFENSE_THREAT)
    expect(hold.target).toEqual(ANCHOR)
  })

  it('IB 受威胁时用基地最近敌 id（direct/break 都只换目标）', () => {
    const direct = buildOptionCommandFromContext(2, DEFENSE_THREAT, 'defense')
    expect(direct).toMatchObject({
      option: 'INTERCEPT',
      targetKind: 'enemy',
      targetId: 42,
      target: null,
      pathMode: 'direct',
    })
    const brk = buildOptionCommandFromContext(3, DEFENSE_THREAT, 'defense')
    expect(brk).toMatchObject({ targetKind: 'enemy', targetId: 42, pathMode: 'break' })
  })

  it('IB 未受威胁仍守玩家侧 anchor（收窄语义：只换受威胁时的目标）', () => {
    const idle = buildOptionCommandFromContext(
      2,
      { ...DEFENSE_THREAT, threatened: false },
      'defense',
    )
    expect(idle).toMatchObject({ targetKind: 'anchor', target: ANCHOR })
    expect(idle.targetId).toBeUndefined()
  })

  it('IB 受威胁但无 threatEnemyId ⇒ 回退最近敌规则（不伪造 id）', () => {
    const cmd = buildOptionCommandFromContext(2, HOLDING, 'defense')
    expect(cmd).toMatchObject({ targetKind: 'enemy', target: null })
    expect(cmd.targetId).toBeUndefined()
  })

  it('HOLD 用 threatAnchor，缺省回落玩家 anchor；HUNT 不受影响', () => {
    const hold = buildOptionCommandFromContext(4, DEFENSE_THREAT, 'defense')
    expect(hold).toMatchObject({ targetKind: 'anchor', target: THREAT_ANCHOR })
    const fallback = buildOptionCommandFromContext(
      4,
      { ...DEFENSE_THREAT, threatAnchor: null },
      'defense',
    )
    expect(fallback.target).toEqual(ANCHOR)
    const hunt = buildOptionCommandFromContext(0, { ...ENEMY, threatEnemyId: 42 }, 'defense')
    expect(hunt.targetId).toBeUndefined()
  })
})

describe('baseThreatInfo（离基地最近活敌）', () => {
  function tankAt(id: number, col: number, row: number, extra: Partial<Tank> = {}): Tank {
    return {
      id,
      x: col * CELL,
      y: row * CELL,
      w: CELL,
      h: CELL,
      alive: true,
      isPlayer: false,
      spawnTimer: 0,
      ...extra,
    } as Tank
  }

  it('无活敌 ⇒ null', () => {
    expect(baseThreatInfo(new World())).toBeNull()
  })

  it('按到 BASE_POS 的曼哈顿距离选敌，忽略死亡/出生中/玩家', () => {
    const world = new World()
    world.tanks.push(
      tankAt(9, BASE_POS.col, BASE_POS.row - 6),
      tankAt(3, BASE_POS.col + 2, BASE_POS.row - 5),
      tankAt(1, BASE_POS.col, BASE_POS.row - 1, { alive: false }),
      tankAt(2, BASE_POS.col, BASE_POS.row - 1, { spawnTimer: 10 }),
      tankAt(4, BASE_POS.col, BASE_POS.row - 1, { isPlayer: true }),
    )
    const threat = baseThreatInfo(world)
    expect(threat?.enemyId).toBe(9)
    expect(threat?.enemyCell).toEqual({ col: BASE_POS.col, row: BASE_POS.row - 6 })
    expect(threat?.anchor).toEqual(nearestAnchorTo(world, threat!.enemyCell))
  })

  it('等距 tie 取小 id；锚点可站立且来自 6 候选格', () => {
    const world = new World()
    world.tanks.push(
      tankAt(8, BASE_POS.col + 2, BASE_POS.row - 4),
      tankAt(5, BASE_POS.col - 2, BASE_POS.row - 4),
    )
    const threat = baseThreatInfo(world)
    expect(threat?.enemyId).toBe(5)
    expect(threat?.anchor).not.toBeNull()
    expect(baseAnchorCells()).toContainEqual(threat!.anchor!)
  })

  it('所有锚点不可站 ⇒ anchor=null（target 规则回落）', () => {
    const world = new World()
    for (const c of baseAnchorCells()) world.tileMap.set(c.col, c.row, 'brick')
    world.tanks.push(tankAt(1, BASE_POS.col, BASE_POS.row - 6))
    expect(baseThreatInfo(world)?.anchor).toBeNull()
  })
})

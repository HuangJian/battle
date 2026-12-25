import { describe, expect, test } from 'bun:test'
import {
  actionMasksOf,
  actionTriplesOf,
  buildSampleTicks,
  copyIgnoreOf,
  EV_T1,
  EV_T2,
  EV_T3,
  EV_T4,
  EV_T5,
  goalMasksOf,
  type EvLayer,
  type LabelTick,
} from '../../tools/nn/export-goal-corpus-v2'
import type { InputFrame } from '../../src/replay/types'

const idle = (): InputFrame => ({
  direction: null,
  firing: false,
  guard: false,
  frenzy: false,
  hold: false,
  fireBeforeTurn: false,
})

const frame = (patch: Partial<InputFrame>): InputFrame => ({ ...idle(), ...patch })

const ALL: Set<EvLayer> = new Set<EvLayer>(['t1', 't2', 't3', 't4', 't5'])

/**
 * 构造三元组：holdAt 由调用方给（= 前脸能不能走）。
 * `facing` 缺省按「沿用最近一次按过的方向」递推（真人松键后车头不会回正）。
 */
function triples(frames: InputFrame[], holdAt: number[], facing?: string[]) {
  let last = 'up'
  const facingAt = frames.map((f, i) => {
    const dir = f.direction
    if (dir) last = dir
    return facing?.[i] ?? last
  })
  return actionTriplesOf(frames.length, frames, Uint8Array.from(holdAt), facingAt)
}

/** 跨度不变量：任意连续 k+1 拍窗口里必须至少有一个样本（= 最长未采样段 ≤ k）。 */
function assertMaxGap(samples: number[], ticks: number, k: number): void {
  const set = new Set(samples)
  let run = 0
  for (let t = 0; t < ticks; t++) {
    if (set.has(t)) run = 0
    else {
      run++
      expect(run).toBeLessThanOrEqual(k)
    }
  }
}

describe('事件锚点 T1（动作侧）', () => {
  test('hold 由「前脸能不能走」决定，不是「按没按方向键」', () => {
    // 三拍都按着 left：holdAt=[0,1,0] = 能走 / 顶墙 / 又能走。
    const frames = [
      frame({ direction: 'left' }),
      frame({ direction: 'left' }),
      frame({ direction: 'left' }),
    ]
    const act = triples(frames, [0, 1, 0])
    expect([...act.hold]).toEqual([0, 1, 0])
    expect([...act.move4]).toEqual([2, 2, 2]) // left = 2
    const mask = actionMasksOf(3, act, Uint8Array.from([0, 1, 0]), frames)
    // t1: hold 0→1 且前脸被挡 ⇒ HOLD_ON + BLOCKED
    expect(mask[1]).toBe(EV_T1.HOLD_ON | EV_T1.BLOCKED)
    // t2: hold 1→0 ⇒ HOLD_OFF（不再顶墙，无 BLOCKED）
    expect(mask[2]).toBe(EV_T1.HOLD_OFF)
    expect(mask[0]).toBe(0) // t=0 不造边沿
  })

  test('move / fire 边沿 + 同拍复合切换', () => {
    const frames = [
      frame({ direction: 'up' }), // t0: 起始，不造锚点
      frame({ direction: 'up' }), // t1: 无变化
      frame({ direction: 'up', firing: true }), // t2: fire 起
      frame({ direction: 'right', firing: true }), // t3: move 变
      frame({ direction: null, firing: false }), // t4: hold 起 + fire 停 ⇒ 复合
      frame({ direction: null }), // t5: 静止保持（无变化）
    ]
    const act = triples(frames, [0, 0, 0, 0, 1, 1])
    const mask = actionMasksOf(6, act, new Uint8Array(6), frames)
    expect(mask[0]).toBe(0)
    expect(mask[1]).toBe(0)
    expect(mask[2]).toBe(EV_T1.FIRE_ON)
    expect(mask[3]).toBe(EV_T1.MOVE_CHANGE)
    expect(mask[4]).toBe(EV_T1.HOLD_ON | EV_T1.FIRE_OFF | EV_T1.COMPOSITE)
    expect(mask[5]).toBe(0)
  })

  test('没按方向键时 move4 沿用当前朝向（v6 没有 STOP 类）', () => {
    const act = triples([frame({ direction: null })], [1], ['down'])
    expect(act.move4[0]).toBe(1) // down = 1
    expect(act.hold[0]).toBe(1)
    expect(act.fire[0]).toBe(0)
  })

  test('fire 编码成 2（转向后开火，语料口径）', () => {
    const act = triples([frame({ direction: 'up', firing: true })], [0])
    expect(act.fire[0]).toBe(2)
  })

  test('道具键按下单独成锚点', () => {
    const frames = [frame({ guard: true })]
    const act = triples(frames, [1])
    const mask = actionMasksOf(1, act, new Uint8Array(1), frames)
    expect(mask[0]! & EV_T1.ITEM_PRESS).toBe(EV_T1.ITEM_PRESS)
  })

  test('缺帧按 idle 处理，不会造出假变化', () => {
    const act = actionTriplesOf(3, [], new Uint8Array(3), [null, null, null])
    expect([...actionMasksOf(3, act, new Uint8Array(3), [])]).toEqual([0, 0, 0])
  })
})

describe('事件锚点 T4（目标侧）', () => {
  test('goal 签名与 DEFEND 候选分开记位，spawnTick 帧入样', () => {
    const labels: LabelTick[] = [
      { tick: 0, labels: [] },
      { tick: 1, labels: [{ type: 3, targetCol: 2, targetRow: 3 }] },
      { tick: 2, labels: [{ type: 3, targetCol: 2, targetRow: 3 }], defendCandidates: [5, 6] },
      {
        tick: 3,
        labels: [{ type: 6, targetCol: 4, targetRow: 4, meta: { spawnTick: 3 } }],
        defendCandidates: [5, 6],
      },
    ]
    const mask = goalMasksOf(labels.length, labels)
    expect(mask[0]).toBe(0)
    expect(mask[1]).toBe(EV_T4.GOAL_SIG)
    expect(mask[2]).toBe(EV_T4.DEFEND_CAND)
    // t3: 标签 type/target 都换了（GOAL_SIG）+ 候选没变 + spawnTick==t ⇒ SHOOT_SPAWN。
    expect(mask[3]).toBe(EV_T4.GOAL_SIG | EV_T4.SHOOT_SPAWN)
  })
})

describe('事件锚点采样 T1–T5', () => {
  test('只采锚点那一拍（DILATE=0），且 10 拍全局网格已移除', () => {
    const ticks = 100
    const blank = {
      t2: new Uint8Array(ticks),
      t3: new Uint16Array(ticks),
      t4: new Uint8Array(ticks),
    }
    const t1 = new Uint8Array(ticks)
    t1[47] = EV_T1.MOVE_CHANGE
    const plan = buildSampleTicks(ticks, t1, blank.t2, blank.t3, blank.t4, new Set<EvLayer>(['t1']))
    // §256：邻拍不采（±1/±2 环是延迟+抖动伪影，不是决策边界）。
    expect(plan.ticks).toContain(47)
    expect(plan.ticks).not.toContain(45)
    expect(plan.ticks).not.toContain(46)
    expect(plan.ticks).not.toContain(48)
    expect(plan.ticks).not.toContain(49)
    expect(plan.anchors.t1).toBe(1)
    expect(plan.blockTicks).toBe(1)
    // 旧版的 t=0/10/20… 网格点不再无条件存在；只有 K 间隔补样点。
    expect(plan.ticks).not.toContain(0)
    expect(plan.ticks).not.toContain(10)
    assertMaxGap(plan.ticks, ticks, 12)
  })

  test('相邻事件间隔 ≤K 时中间不补样', () => {
    const ticks = 32
    const blank = {
      t2: new Uint8Array(ticks),
      t3: new Uint16Array(ticks),
      t4: new Uint8Array(ticks),
    }
    const t1 = new Uint8Array(ticks)
    t1[8] = EV_T1.MOVE_CHANGE
    t1[16] = EV_T1.FIRE_ON
    const plan = buildSampleTicks(ticks, t1, blank.t2, blank.t3, blank.t4, new Set<EvLayer>(['t1']))
    // 两个锚点拍 8 / 16；中间空洞 9..15 只有 7 拍 < K=12 ⇒ 一个点都不补。
    expect(plan.ticks).toEqual(expect.arrayContaining([8, 16]))
    expect(plan.ticks).not.toContain(11)
    expect(plan.ticks).not.toContain(12)
    expect(plan.ticks).not.toContain(13)
  })

  test('间隔 T>K 时均匀补 floor(T/K) 个点，且间距 ≤K', () => {
    const ticks = 40
    const blank = {
      t2: new Uint8Array(ticks),
      t3: new Uint16Array(ticks),
      t4: new Uint8Array(ticks),
    }
    const t1 = new Uint8Array(ticks)
    t1[12] = EV_T1.MOVE_CHANGE
    const plan = buildSampleTicks(
      ticks,
      t1,
      blank.t2,
      blank.t3,
      blank.t4,
      new Set<EvLayer>(['t1']),
      12,
    )
    // 锚点拍 = {12}；头段 0..11 (T=12) 补 floor(12/12)=1 个；尾段 13..39 (T=27) 补 2 个。
    expect(plan.blockTicks).toBe(1)
    expect(plan.gapTicks).toBe(3)
    expect(plan.ticks).toContain(12)
    expect(plan.maxGap).toBeLessThanOrEqual(12)
  })

  test('头段与尾段按间隔处理：首事件前的开局、末事件后的清场段都要覆盖', () => {
    const ticks = 600
    const blank = {
      t2: new Uint8Array(ticks),
      t3: new Uint16Array(ticks),
      t4: new Uint8Array(ticks),
    }
    const t1 = new Uint8Array(ticks)
    t1[300] = EV_T1.MOVE_CHANGE
    const plan = buildSampleTicks(
      ticks,
      t1,
      blank.t2,
      blank.t3,
      blank.t4,
      new Set<EvLayer>(['t1']),
      12,
    )
    const head = plan.ticks.filter((t) => t < 300)
    const tail = plan.ticks.filter((t) => t > 300)
    expect(head.length).toBeGreaterThan(20)
    expect(tail.length).toBeGreaterThan(20)
    // 跨度不变量：任意 13 拍窗口里至少有一个样本。
    assertMaxGap(plan.ticks, ticks, 12)
  })

  test('BLOCKED 是状态位：不进锚点，不造事件块', () => {
    const ticks = 60
    const blank = {
      t2: new Uint8Array(ticks),
      t3: new Uint16Array(ticks),
      t4: new Uint8Array(ticks),
    }
    const t1 = new Uint8Array(ticks).fill(EV_T1.BLOCKED)
    const plan = buildSampleTicks(ticks, t1, blank.t2, blank.t3, blank.t4, new Set<EvLayer>(['t1']))
    // anchors.t1 的口径是「参与造锚点的位」，BLOCKED 本来就不算 ⇒ 0。
    expect(plan.anchors.t1).toBe(0)
    expect(plan.blockTicks).toBe(0) // 位逐拍落盘供筛选，但一个事件块都不产生
    assertMaxGap(plan.ticks, ticks, 12)
  })

  test('关闭的层不产生锚点', () => {
    const ticks = 50
    const t1 = new Uint8Array(ticks)
    const t2 = new Uint8Array(ticks)
    const t3 = new Uint16Array(ticks)
    const t4 = new Uint8Array(ticks)
    t3[21] = EV_T3.ENEMY_SPAWN
    const plan = buildSampleTicks(ticks, t1, t2, t3, t4, new Set<EvLayer>(['t1']))
    expect(plan.blockTicks).toBe(0)
    // anchors 是「原始锚点计数」，与开关无关，便于对账。
    expect(plan.anchors.t3).toBe(1)
  })

  test('预算超限时放大 K，事件块一个不丢', () => {
    const ticks = 30_000
    const t1 = new Uint8Array(ticks)
    const t2 = new Uint8Array(ticks)
    const t3 = new Uint16Array(ticks)
    const t4 = new Uint8Array(ticks)
    for (let t = 0; t < ticks; t += 13) t1[t] = EV_T1.MOVE_CHANGE
    const plan = buildSampleTicks(ticks, t1, t2, t3, t4, new Set<EvLayer>(['t1']), 12)
    // 2,308 个锚点各 1 拍；空洞 12 拍 ⇒ K=12 时各补 1 个 ⇒ 4,615 > 4,000 预算 ⇒ K 翻倍到 24。
    expect(plan.anchors.t1).toBe(2308)
    expect(plan.blockTicks).toBe(2308)
    for (let t = 0; t < ticks; t += 13) expect(plan.ticks).toContain(t)
    expect(plan.kGap).toBeGreaterThan(12)
    expect(plan.total).toBeLessThanOrEqual(4000)
  })

  test('确定性：同输入两遍完全一致', () => {
    const ticks = 300
    const t1 = new Uint8Array(ticks)
    const t2 = new Uint8Array(ticks)
    const t3 = new Uint16Array(ticks)
    const t4 = new Uint8Array(ticks)
    for (let t = 0; t < ticks; t += 7) t3[t] = EV_T3.ENEMY_SPAWN
    for (let t = 0; t < ticks; t += 23) t1[t] = EV_T1.MOVE_CHANGE
    const a = buildSampleTicks(ticks, t1, t2, t3, t4, ALL)
    const b = buildSampleTicks(ticks, t1, t2, t3, t4, ALL)
    expect(a.ticks).toEqual(b.ticks)
    expect(a.blockTicks).toBe(b.blockTicks)
    expect(a.gapTicks).toBe(b.gapTicks)
    expect(a.maxGap).toBe(b.maxGap)
  })
})

describe('T5 负样本（世界变了但人没动）', () => {
  test('事件拍动作三元组同上拍 ⇒ COPY_OK；动作变了 ⇒ 0；无事件 ⇒ 0', () => {
    const frames = [
      frame({ direction: 'up' }), // t0: 无事件
      frame({ direction: 'up' }), // t1: 无事件
      frame({ direction: 'up' }), // t2: 事件 + 同上拍 ⇒ COPY_OK
      frame({ direction: 'left' }), // t3: 事件 + 动作变了
      frame({ direction: 'left' }), // t4: 事件 + 同上拍 ⇒ COPY_OK
    ]
    const act = triples(frames, [0, 0, 0, 0, 0])
    const t2 = new Uint8Array(frames.length)
    const t3 = new Uint16Array(frames.length)
    t2[2] = EV_T2.HURT
    t3[3] = EV_T3.ENEMY_SPAWN
    t3[4] = EV_T3.POWERUP_SPAWN
    const mask = copyIgnoreOf(frames.length, act, frames, t2, t3)
    expect([...mask]).toEqual([0, 0, EV_T5.COPY_OK, 0, EV_T5.COPY_OK])
  })

  test('hold 位变化也算动作变了（顶墙 vs 前进不是同一个动作）', () => {
    const frames = [frame({ direction: 'up' }), frame({ direction: 'up' })]
    const act = triples(frames, [0, 1])
    const t2 = new Uint8Array(2)
    const t3 = new Uint16Array(2)
    t3[1] = EV_T3.ENEMY_SPAWN
    expect([...copyIgnoreOf(2, act, frames, t2, t3)]).toEqual([0, 0])
  })

  test('t=0 永不标（没有上一拍）', () => {
    const frames = [frame({ firing: true })]
    const act = triples(frames, [0])
    const t2 = new Uint8Array(1)
    const t3 = new Uint16Array(1)
    t2[0] = EV_T2.PLAYER_SHOT
    expect([...copyIgnoreOf(1, act, frames, t2, t3)]).toEqual([0])
  })
})

/**
 * goal-human-map.ts — G3 人类目标流的三处断层转换（纯函数，`tests/nn/goal-human-map.test.ts` 覆盖）。
 *
 * 标签产物：`tools/nn/export-goal-labels-v2.ts`（v2.9，7 类 / 逐 tick / 26×26 格）。
 * 执行器契约：`GoalToken.cell` 是 **25×25 合法 2×2 左上角顶点（0..624）**；实体目标要
 * `matchKey = tier | bonus | cell26`（`src/nn/goal-set.ts`）。
 *
 * 三个已知断层（plan/executor-first-curriculum §2-G3 / gemini P0-2）：
 *   ① 26×26 → 25×25：标签首行实测 `row=25`，直接 `row*25+col` 会静默错行 / 越界；
 *   ② 标签只有 `targetEnemyId`：执行器世界一旦与人类局分叉，`genId()` 立即错位 ⇒ 必须用
 *      人类局该拍的 `(tier, bonus, centerCell26)` 现场构 `matchKey`，**绝不按 id 查执行器世界**；
 *   ③ `FREEZE` 是阶段（`freezeTimer > 0` 的 10 秒清场期），空标签是标签噪声（11% 拍）——
 *      两者都**沿用上一有效目标集**，不清空成 HOLD。
 */
import { CELL } from '../../../src/constants'
import type { TileMap } from '../../../src/game/TileMap'
import type { World } from '../../../src/game/World'
import type { Tank } from '../../../src/types'
import { isPassable } from '../../../src/utils/grid-search'
import { matchKeyOf, tierBits, unpackMatchKey } from '../../../src/nn/goal-set'
import {
  GOAL_CARVE,
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../../../src/nn/goal-controller'

/** 标签 v2 类型（`export-goal-labels-v2.ts::V2_TYPE`）。 */
export const V2 = {
  NONE: 0,
  PICKUP: 1,
  NAVIGATE: 2,
  DEFEND: 3,
  FREEZE: 4,
  CARVE: 5,
  SHOOT: 6,
  HUNT: 7,
} as const

/** 标签类型 → 执行器类型。FREEZE 不在这里：它是阶段，不是目标（G-5）。 */
export const V2_TO_GOAL: Readonly<Record<number, number>> = {
  [V2.PICKUP]: GOAL_PICKUP,
  [V2.NAVIGATE]: GOAL_NAVIGATE,
  [V2.DEFEND]: GOAL_DEFEND,
  [V2.CARVE]: GOAL_CARVE,
  [V2.SHOOT]: GOAL_SHOOT,
  [V2.HUNT]: GOAL_HUNT,
}

/** 紧凑标签表：`mask[tick]` = 类型位掩码；`cells/enemy[tick*8+type]` = 目标格（26 网格）/ 敌 id。 */
export interface GameLabels {
  ticks: number
  mask: Uint8Array
  cells: Uint16Array
  enemy: Int32Array
  /** G3：实体标签的 `packMatchKey`（SHOOT/HUNT；0 = 无）。 */
  match: Int32Array
  /** 玩家中心格（`row*GRID+col`；`0xffff` = 未知）。SHOOT 位置目标的对齐用。 */
  player: Uint16Array
}

/** `labels.ndjson` 的一行（只取本工具用到的字段）。 */
export interface LabelsLine {
  game: number
  stage: number
  tick: number
  player: { col: number; row: number } | null
  labels: GoalLabel[]
}

export interface GoalLabel {
  type: number
  typeName?: string
  targetCol: number
  targetRow: number
  meta?: Record<string, number | string | boolean>
}

export interface MappedGoal extends GoalTokenLike {
  /** 生命周期身份：本臂（人类参考世界）解析出的敌人 id；只用于「同一目标」判定，不交给执行器。 */
  trackId?: number
}

export interface MappedGoals {
  goals: MappedGoal[]
  /** 无法映射到 25×25 顶点 / 找不到目标敌人的标签数（单列，不注入）。 */
  unmappable: number
  /** 按标签类型（0..7）的 unmappable 拆分（诊断用）。 */
  unmappableByType: number[]
  /** 本拍只有 FREEZE 标签（或标签为空）⇒ 调用方沿用上一有效集合。 */
  carryPrevious: boolean
}

const VERTEX_N = 25

/**
 * 26×26 目标格 → 25×25 可覆盖顶点（0..624，`-1` = 无解）。
 *
 * 候选 = `{col-1,col} × {row-1,row} ∩ [0,24]²`（四个顶点都 2×2 覆盖目标格），
 * 顺序固定（先目标本身、再左、再上、再左上）⇒ 确定性；用 `breakBrick` 语义，
 * 砖可以被凿开，钢/水/基地不可站（`isPassable(..., breakBrick=true)`）。
 */
export function mapCell26ToVertex(tm: TileMap, col: number, row: number): number {
  const cands: ReadonlyArray<readonly [number, number]> = [
    [col, row],
    [col - 1, row],
    [col, row - 1],
    [col - 1, row - 1],
  ]
  for (let i = 0; i < cands.length; i++) {
    const [c, r] = cands[i]!
    if (c < 0 || r < 0 || c >= VERTEX_N || r >= VERTEX_N) continue
    if (isPassable(tm, c, r, false, true)) return r * VERTEX_N + c
  }
  return -1
}

/** 敌人按「到玩家像素中心距离升序、平局 id」的槽位（1..4；不在前 4 也返回其名次）。 */
export function enemySlot(world: World, enemy: Tank): number {
  const p = world.player
  const px = p ? p.x + p.w / 2 : 0
  const py = p ? p.y + p.h / 2 : 0
  const all: Tank[] = []
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    all.push(t)
  }
  all.sort((a, b) => {
    const ax = a.x + a.w / 2 - px
    const ay = a.y + a.h / 2 - py
    const bx = b.x + b.w / 2 - px
    const by = b.y + b.h / 2 - py
    return ax * ax + ay * ay - (bx * bx + by * by) || a.id - b.id
  })
  const idx = all.indexOf(enemy)
  return idx >= 0 ? idx + 1 : 4
}

/**
 * 按 `matchKey` 在**当前世界**里重锚目标敌人（A1 同款：tier/bonus 相等、中心格漂移 ≤ maxDrift、
 * 平局取小 id）。这是人类臂的唯一身份来源：标签/进程的 `genId` 序列不同，id 不可跨进程用。
 */
export function resolveEntityByMatchKey(
  world: World,
  matchKey: number,
  from: { col: number; row: number } | null,
  maxDrift = 3,
): Tank | null {
  const key = unpackMatchKey(matchKey)
  const seed = from ?? { col: key.cell26 % 26, row: (key.cell26 / 26) | 0 }
  let best: Tank | null = null
  let bestDist = Infinity
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    if (tierBits(t.aiState?.level) !== key.tier || !!t.bonus !== key.bonus) continue
    const c = { col: Math.floor((t.x + t.w / 2) / CELL), row: Math.floor((t.y + t.h / 2) / CELL) }
    const d = Math.abs(c.col - seed.col) + Math.abs(c.row - seed.row)
    if (d > maxDrift) continue
    if (d < bestDist || (d === bestDist && best !== null && t.id < best.id)) {
      best = t
      bestDist = d
    }
  }
  return best
}

/** 实体目标：用人类局该拍的 `(tier, bonus, 中心格 cell26)` 构 `matchKey`（A1 同源打包口）。 */
export function entityGoal(world: World, enemy: Tank, type: number): GoalTokenLike {
  const col = Math.floor((enemy.x + enemy.w / 2) / CELL)
  const row = Math.floor((enemy.y + enemy.h / 2) / CELL)
  // `GoalToken.cell` 的契约是 **25×25 顶点（0..624）**，不是 26 网格的 `row*26+col`。
  // 旧版直接写 26 网格值 ⇒ 越界/静默错行（row≥24 时落在别的行）。这里按同口径映射；
  // 无合法顶点时退化成「照 25 网格截断」——实体目标的驾驶格本来由 matchKey 给，cell 只是兜底。
  const v = mapCell26ToVertex(world.tileMap, col, row)
  return {
    type,
    targetKind: 2,
    slot: enemySlot(world, enemy),
    cell: v >= 0 ? v : Math.min(VERTEX_N * VERTEX_N - 1, row * VERTEX_N + col),
    matchKey: matchKeyOf(enemy.aiState?.level, !!enemy.bonus, col, row),
    // 同进程内稳定身份：`huntRelaxMatch` 的宽松匹配只在这些目标里退化（单目标场景不抓错人）。
    trackId: enemy.id,
  }
}

/**
 * 一拍标签 → 注入集合。规则：
 *   · FREEZE 跳过（阶段），其余类型按 `V2_TO_GOAL` 映射；
 *   · SHOOT/HUNT 用 `meta.targetEnemyId` 在**人类局当前世界**里取实体（调用方保证是参考世界）；
 *     找不到（已死 / id 非法）⇒ 记 `unmappable`，不注入；
 *   · 空间目标统一走 `mapCell26ToVertex`；无解 ⇒ `unmappable`；
 *   · 同 (type, cell / matchKey) 去重。
 */
export function buildGoalsFromLabels(world: World, labels: readonly GoalLabel[]): MappedGoals {
  const goals: MappedGoal[] = []
  let unmappable = 0
  const unmappableByType = Array.from({ length: 9 }, () => 0)
  const miss = (type: number): void => {
    unmappable += 1
    unmappableByType[type] = (unmappableByType[type] ?? 0) + 1
  }
  let hadNonFreeze = false
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i]!
    const type = V2_TO_GOAL[l.type]
    if (type === undefined) continue // FREEZE / NONE
    hadNonFreeze = true
    if (type === GOAL_SHOOT || type === GOAL_HUNT) {
      // 首选标签自带的 matchKey（v2.9+：子弹出生拍快照的 tier/bonus/cell26）。
      // 这是唯一不依赖进程内 genId 的身份锚；旧标签才回退到 targetEnemyId 反查。
      const mkRaw = l.meta?.matchKey
      const mk = typeof mkRaw === 'number' ? mkRaw : typeof mkRaw === 'string' ? Number(mkRaw) : 0
      if (Number.isFinite(mk) && mk > 0) {
        const key = unpackMatchKey(mk)
        // 生命周期身份：同一敌人的连续标签（matchKey 的 cell26 随子弹变）算同一目标。
        // 解析只在人类参考世界里做；执行器仍用 matchKey 自行重锚，不拿这个 id。
        const enemy = resolveEntityByMatchKey(world, mk, {
          col: key.cell26 % 26,
          row: (key.cell26 / 26) | 0,
        })
        const same = goals.some(
          (x) => x.type === type && (enemy ? x.trackId === enemy.id : x.matchKey === mk),
        )
        if (!same) {
          goals.push({
            type,
            targetKind: 2,
            slot: enemy ? enemySlot(world, enemy) : 1,
            cell: key.cell26,
            matchKey: mk,
            trackId: enemy?.id,
          })
        }
        continue
      }
      // 没有 matchKey 的实体标签 = 不可执行（禁止用 targetEnemyId 反查：跨进程 genId 漂移，
      // 在第一个世界里碰巧能对上只会在第二个世界里静默错杀）。
      miss(type)
      continue
    }
    const cell = mapCell26ToVertex(world.tileMap, l.targetCol, l.targetRow)
    if (cell < 0) {
      miss(type)
      continue
    }
    if (!goals.some((x) => x.type === type && x.targetKind === 1 && x.cell === cell)) {
      goals.push({ type, targetKind: 1, cell })
    }
  }
  return { goals, unmappable, unmappableByType, carryPrevious: !hadNonFreeze }
}

/** 集合签名（锚点判定用；类型 + 目标键）。 */
export function goalSignature(goals: readonly (GoalTokenLike & { trackId?: number })[]): string {
  let s = ''
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (i > 0) s += '|'
    // 实体目标用稳定的 trackId 签签：matchKey 的 cell26 随子弹变，不应触发锚点重注入。
    s +=
      g.trackId !== undefined
        ? `${g.type}:2:t${g.trackId}`
        : `${g.type}:${g.targetKind ?? 1}:${g.cell ?? -1}:${g.matchKey ?? 0}`
  }
  return s
}

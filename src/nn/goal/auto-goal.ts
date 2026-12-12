/**
 * auto-goal.ts — **纯规则的目标识别（人类对齐的最小版）**。读 `World`，输出 `GoalTokenLike[]`。
 *
 * 为什么现在做（2026-12-12 用户裁定）：先不进入 NN 训练，目标识别仍用纯规则表达——
 * 根据地图态势自动分析「现在该打谁 / 该守哪」，先支撑危险段 9 段与人类目标对齐
 * （人类目标臂：9 段基地被拆 9→0）。
 *
 * 规则来源（`tmp/analyze-goals.log`，9 段人类标签时间线）：
 *   · 人类的主目标永远是**最逼近基地的那辆车**（不是离玩家最近的）：g138 先打 (8,24) 的贴家车；
 *     g129 NAV 向西 4 格后打 (6,14)；g97 打 (9,1)；g125 打 (15,22)；
 *   · 基地有压力时并行给一个 **DEFEND 守位**（g138 `DEF@6..11,25`、g125 `DEF@16,23`、
 *     g143 `DEF@13,12..17`），目标格在基地/威胁之间；守位是「空间目标」，到达即完成，
 *     然后自动落到 HUNT；
 *   · 车贴到裸奔弹道上（`laneAhead==='base'`）时，守位取 `sealPlate` 的第一格（车身压弹道）。
 *
 * 契约：零 RNG、只读 `World`、不改任何状态；调用方按决策节拍（缺省 12 拍）重新注入。
 * 目标数 ≤2（主 HUNT + 守位 DEFEND），与执行器的稀疏目标集工作点一致。
 *
 * 2026-12-12 追加 `mergeBaseThreat`：**保留外部目标集与顺序**，只把「能直射基地/裸奔弹道」
 * 的那辆车提到队首（174 段换批 7 段的下一步，见 `reports/hunt-align2-20261212.md §15.7`）。
 */
import { BASE_POS } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { isPassable } from '../../utils/grid-search'
import { matchKeyOf } from '../goal-set'
import { centerCell } from './grid'
import { laneAhead, ringBricksLeft, sealPlate } from './seal'
import { cellShootsBase } from './base-threat'
import { GOAL_DEFEND, GOAL_HUNT, type GoalTokenLike } from './types'

export interface AutoGoalOptions {
  /** 基地危急门：环墙剩余砖 ≤ 该值就给 DEFEND 守位（缺省 6，与兜底的剂量一致）。 */
  ringDanger?: number
  /** 「已贴家」门：主威胁离基地 ≤ 该值就给 DEFEND 守位（缺省 8）。 */
  defendDist?: number
  /** 主威胁的搜索半径（格）：更远的车不参与主目标（缺省 40 = 全场；g143 的 720 dBase=28）。 */
  huntRadius?: number
}

/** 中心格曼哈顿距离。 */
function dBaseOf(t: Tank): number {
  const c = centerCell(t)
  return Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
}

/**
 * 主威胁打分（v8，最终）：**离基地距离**为主（人类口径：先打压过来的车），叠三个强信号：
 * `lane='base'`（裸奔）/ 当前直射基地 / 已进入 8 格；贴身（≤3 格）的车再降一档。
 */
function threatScore(world: World, t: Tank, player: Tank | null): number {
  const c = centerCell(t)
  let score = dBaseOf(t)
  const dBase = dBaseOf(t)
  const lane = laneAhead(world, t)
  if (lane === 'base') score -= 8
  else if (lane === 'ring') score -= 3
  if (cellShootsBase(world, c.col, c.row)) score -= 6
  if (dBase <= 8) score -= 6
  if (player) {
    const pc = centerCell(player)
    if (Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row) <= 3) score -= 6
  }
  if (t.hp <= 150) score -= 2
  return score
}

/** 基地守位：优先封「威胁→基地」的裸奔弹道，否则取威胁同侧、基地上方 2–4 行的可站格。 */
function defendCell(world: World, threat: Tank): { col: number; row: number } | null {
  const lane = laneAhead(world, threat)
  if (lane === 'base') {
    const plate = sealPlate(world, threat, 6)
    if (plate.length > 0) return plate[0]!
  }
  const c = centerCell(threat)
  const side = c.col < BASE_POS.col ? -1 : c.col > BASE_POS.col + 1 ? 1 : 0
  for (let dr = 2; dr <= 4; dr++) {
    const row = BASE_POS.row - dr
    if (row < 1) continue
    for (let dc = 0; dc <= 4; dc++) {
      const cols = dc === 0 ? [c.col] : [c.col - dc, c.col + dc]
      for (const col of cols) {
        if (col < 1 || col > 23) continue
        if (side !== 0 && (col < BASE_POS.col ? -1 : col > BASE_POS.col + 1 ? 1 : 0) !== side)
          continue
        if (!isPassable(world.tileMap, col, row, false)) continue
        return { col, row }
      }
    }
  }
  return null
}

export interface BaseThreatOptions {
  /** 「已贴家」门（格）：`dBase ≤ 该值` 直接算威胁（缺省 6）。 */
  nearBase?: number
}

/**
 * 基地威胁：**当前就能直射基地 / 已在裸奔弹道 / 已贴到 `nearBase` 格内**的敌车里
 * `dBase` 最小的一辆（平局取小 id）。零 RNG、只读。
 *
 * 「能直射」就是现在——子弹不走砖的捷径，距离远近不改变「下一发就能拆家」；
 * 所以不加半径门（与兜底的**前瞻**判据不同）。
 */
export function baseThreatTank(world: World, opts: BaseThreatOptions = {}): Tank | null {
  const nearBase = opts.nearBase ?? 6
  let best: Tank | null = null
  let bestD = Infinity
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
    const urgent =
      d <= nearBase || cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base'
    if (!urgent) continue
    if (d < bestD || (d === bestD && best !== null && t.id < best.id)) {
      bestD = d
      best = t
    }
  }
  return best
}

/**
 * 保留外部目标集与顺序，只把**基地威胁**提到队首：不删除、不重排序其余目标。
 *
 * 174 段 `--danger` 的换批（新增 7 段基地被拆）来自「整体替换目标集」——原计划的目标顺序
 * 被打断。本函数只做人类口径的最小修正：谁现在能拆家，谁先打；其余照旧。
 * 外部集合没有覆盖这辆车（快照之后刷新的）⇒ 插一个 HUNT 队首。
 *
 * **实测否决（2026-12-12）**：外部槽序本身不是人类口径（没有「离基地最近」的主目标、也没有
 * DEFEND），9 段 5/9 清场（4 拆）、174 段 15 拆 ⇒ 只作 `--keep-order` 对照臂，不替换 `inferGoals`。
 */
export function mergeBaseThreat(
  world: World,
  goals: readonly GoalTokenLike[],
  opts: BaseThreatOptions = {},
): GoalTokenLike[] {
  if (goals.length === 0) return []
  const threat = baseThreatTank(world, opts)
  if (!threat) return goals.slice()
  const at = goals.findIndex((g) => g.trackId === threat.id)
  if (at === 0) return goals.slice()
  if (at > 0) {
    const out = goals.slice()
    const [g] = out.splice(at, 1)
    out.unshift(g!)
    return out
  }
  const c = centerCell(threat)
  return [
    {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
      matchKey: matchKeyOf(threat.aiState?.level, !!threat.bonus, c.col, c.row),
      trackId: threat.id,
    },
    ...goals,
  ]
}

/**
 * 纯规则目标识别：主 HUNT（最逼近基地的车） + 可选的 DEFEND 守位。
 * 无存活敌人 ⇒ `[]`（清场/等刷新）；HOLD 由执行器处理。
 */
export function inferGoals(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  const ringDanger = opts.ringDanger ?? 6
  const defendDist = opts.defendDist ?? 8
  const huntRadius = opts.huntRadius ?? 40
  const tanks = world.allTanks
  const player = world.player && world.player.alive ? world.player : null
  // 基地附近有没有车：有 ⇒ 按「离基地」排；没有 ⇒ 允许「先清身边 3 格内的车」
  // （g143：三辆车 dBase 24/36/30，人类先打 (6,0) 的 720）。
  let nearBase = false
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) <= 12) {
      nearBase = true
      break
    }
  }
  let close: Tank | null = null
  if (!nearBase && player) {
    const pc = centerCell(player)
    let closeD = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) > huntRadius) continue
      const c = centerCell(t)
      const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
      // 5 格内（g143：720 中心距玩家 4 格，人类 k=0 就打它）。
      if (d <= 5 && d < closeD) {
        closeD = d
        close = t
      }
    }
  }
  let best: Tank | null = close
  let bestScore = close ? -Infinity : Infinity
  if (!best) {
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) > huntRadius) continue
      const score = threatScore(world, t, player)
      if (score < bestScore) {
        bestScore = score
        best = t
      }
    }
  }
  if (!best) return []
  const c = centerCell(best)
  const goals: GoalTokenLike[] = []
  const lane = laneAhead(world, best)
  if (
    ringBricksLeft(world) <= ringDanger ||
    dBaseOf(best) <= defendDist ||
    lane === 'base' ||
    lane === 'ring'
  ) {
    const cell = defendCell(world, best)
    if (cell) {
      goals.push({
        type: GOAL_DEFEND,
        targetKind: 1,
        cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
        slot: 0,
      })
    }
  }
  goals.push({
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(best.aiState?.level, !!best.bonus, c.col, c.row),
    trackId: best.id,
  })
  return goals
}

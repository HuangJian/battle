/**
 * goal-base-alert.ts — 基地威胁识别与「把能拆家的车提到队首」（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * 两件事：
 *   · `baseThreatTank` —— 现在就能直射基地 / 已在裸奔弹道 / 已贴到 `nearBase` 格内的敌车里
 *     `dBase` 最小的一辆。「能直射」就是现在——子弹不走砖的捷径，距离远近不改变「下一发就能拆家」，
 *     所以不加半径门（与兜底的**前瞻**判据不同）。
 *     **出生闪烁期（`spawnTimer > 0`）也算**：出生位在基地弹道/直射格上时，落地即可拆家
 *     （x202 g14 的 spawn 直射；目标层/执行器与 `defend-threat.ts::isDefendThreat` 同口径）。
 *   · `mergeBaseThreat` —— 保留外部目标集与顺序，只把基地威胁的车提到队首；不删除、不重排其余目标。
 *     外部集合没有覆盖这辆车（快照之后刷新的）⇒ 插一个 HUNT 队首。
 *     **实测否决（2026-12-12）**：外部槽序本身不是人类口径 ⇒ 只作 `--keep-order` 对照臂。
 *
 * 纯函数、只读 `World`、零 RNG。
 */
import { BASE_POS } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import { matchKeyOf } from '../contracts/goal-set'
import { centerCell, centerCol, centerRow } from '../core/grid'
import { laneAhead } from '../core/seal'
import { GOAL_HUNT, type GoalTokenLike } from '../contracts/types'

export interface BaseThreatOptions {
  /** 「已贴家」门（格）：`dBase ≤ 该值` 直接算威胁（缺省 6）。 */
  nearBase?: number
}

export function baseThreatTank(world: World, opts: BaseThreatOptions = {}): Tank | null {
  const nearBase = opts.nearBase ?? 6
  let best: Tank | null = null
  let bestD = Infinity
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const ccol = centerCol(t)
    const crow = centerRow(t)
    const d = Math.abs(ccol - BASE_POS.col) + Math.abs(crow - BASE_POS.row)
    const urgent =
      d <= nearBase || cellShootsBase(world, ccol, crow) || laneAhead(world, t) === 'base'
    if (!urgent) continue
    if (d < bestD || (d === bestD && best !== null && t.id < best.id)) {
      bestD = d
      best = t
    }
  }
  return best
}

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

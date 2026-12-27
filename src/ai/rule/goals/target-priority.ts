/**
 * goals/target-priority.ts — 非冻结普通目标的唯一目标排序（plan §3.3，Q1 B / D2 A）。
 *
 * 单一 tier 总排序：base_now > defend > base_ahead(带门控) > south_lane > close > general。
 * 同 tier 按 score 降序（= 旧 threatScore 升序取负）、id 升序。nearLead 写入准入/打分后置提升。
 * 纯函数、只读 World；候选写入调用方传入的 `out` 数组（复用以避免长期分配）。
 */
import { BASE_POS, CELL, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import {
  bottomRowLaneThreat,
  isHorizontalBaseColumnPasser,
  isNearRetreatingBaseEnemy,
  southLanePriorityThreat,
} from './defend-threat'
import { dBaseOf } from '../core/goal-geom'
import { centerCell, centerCol, centerRow, tankCell } from '../core/grid'
import { walkDistField } from '../core/distance-field'
import { predictEnemyPath } from '../predict/predict'
import { laneAhead } from '../core/seal'
import { threatScore } from './goal-threat-score'
import { SOUTH_BOTTOM_WARN_ROWS } from './south-lane'
import {
  southDeepPriorityThreat,
  southMultiStrikeSouthmost,
  southRowsToBottom,
  southStrikeThreat,
} from './south-lane'

/** 南下直击车进 south_lane tier 的最低中心行（与 SOUTH_LANE_MIN_ROW 同口径：刚进下半区/
 *  还在顶部的车不抢主目标；#688 的 row9 走廊边车会把主 HUNT 从基地旁拉走）。 */
export const SOUTH_STRIKE_MIN_ROW = 9

export type ThreatTier =
  'base_now' | 'defend' | 'base_ahead' | 'south_lane' | 'passer' | 'close' | 'general'

/** tier 从高到低（唯一顺序）。 */
export const THREAT_TIER_ORDER: readonly ThreatTier[] = [
  'base_now',
  'defend',
  'base_ahead',
  'south_lane',
  'passer',
  'close',
  'general',
]

export const THREAT_TIER_RANK: Readonly<Record<ThreatTier, number>> = {
  base_now: 6,
  defend: 5,
  base_ahead: 4,
  south_lane: 3,
  passer: 2,
  close: 1,
  general: 0,
}

export interface TargetCandidate {
  tank: Tank
  tier: ThreatTier
  /** 越大越优先（旧 threatScore 取负，可含残血折扣）。 */
  score: number
  /** 旧 `bestThreatensBase` 口径（lane base/ring、直射基地格、底行横向、南下直射）。 */
  threatensBase: boolean
  defend: boolean
  dBase: number
  dist: number
  id: number
  reasonCode: string
}

export interface TargetContext {
  defendIds?: ReadonlySet<number>
  defending?: boolean
  /** 基地附近有敌车（关闭 close 规则）。 */
  nearBase?: boolean
  closeRadius?: number
  closeBonus?: number
  huntRadius?: number
  /** 残血收口（缺省 0 = 关）。 */
  woundedTargetW?: number
  woundedOk?: boolean
  /** allHunt（终局/冰期）路径：包含出生闪烁期的敌车。 */
  includeSpawning?: boolean
  /** `base_ahead` 门控输入（缺省关；2100 跑台缺省关）。 */
  huntBaseAhead?: boolean
  baseAheadTicks?: number
  baseAheadCells?: number
  baseFlatFace?: number
  playerRow?: number
  /** `base_now` 层（缺省启用；allHunt/orderedEnemies 路径保持旧分层时不启用）。 */
  baseNow?: boolean
  /** nearLead 规则（缺省启用；测试可关）。 */
  nearLead?: boolean
  /**
   * nearLead 滞回（g24 0:34）：上一拍被 nearLead 夺回主目标的 trackId。
   * dBase 阈值（18）回落时不得立刻翻转回远目标，避免「先南再北再南」摇摆。
   * 仍需满足原有资格：存活、未在出生闪烁、比当前 top 更近基地、且
   * `southLanePriorityThreat` 或 d≤12。
   */
  nearLeadStickyId?: number
  /** loose 兜底（southUrgent，仅非 defending 准入）。 */
  southUrgent?: (t: Tank) => boolean
}

/** 当前即可直射基地 / 沿基地列裸奔。 */
export function baseShooterNow(world: World, t: Tank): boolean {
  return laneAhead(world, t) === 'base' || cellShootsBase(world, centerCol(t), centerRow(t))
}

/**
 * 当前正直接威胁基地的敌车（2026-12-27 hard-s28 l3 t29 多车同时直击基地就近接管口径）：
 *   · 当前炮口弹道直击基地（`laneAhead==='base'`）；
 *   · 或贴脸（底行 `centerRow >= GRID - 2`、`dBaseOf <= 2`）且所站格可直射基地
 *     （`cellShootsBase`，即使此刻朝向未对正，一步转向即可开火）。
 * 不把远处仅「站在可直射格上但背向/远离基地」的底行横车算作同时直击（否则会过早抽走守位）。
 */
export function directBaseStriker(world: World, t: Tank): boolean {
  return (
    laneAhead(world, t) === 'base' ||
    (centerRow(t) >= GRID - 2 &&
      dBaseOf(t) <= 2 &&
      cellShootsBase(world, centerCol(t), centerRow(t)))
  )
}

/** 旧 `bestThreatensBase` 口径。 */
export function threatensBaseTank(world: World, t: Tank): boolean {
  const lane = laneAhead(world, t)
  return (
    lane === 'base' ||
    lane === 'ring' ||
    cellShootsBase(world, centerCol(t), centerRow(t)) ||
    bottomRowLaneThreat(world.tileMap, t, world.frame) ||
    southLanePriorityThreat(world, t)
  )
}

/**
 * `base_ahead` 前瞻：敌车按当前速度走 `ticks` 拍，任一时刻站上直射基地的格且离基地 ≤ `cells`。
 */
export function isBaseAheadThreat(world: World, t: Tank, ticks = 30, cells = 12): boolean {
  if ((t.spawnTimer ?? 0) > 0) return false
  const bp = world.tileMap.getBasePos()
  const bc = bp ? (bp.x / CELL) | 0 : BASE_POS.col
  const br = bp ? (bp.y / CELL) | 0 : BASE_POS.row
  const ec = (t.x / CELL) | 0
  const er = (t.y / CELL) | 0
  if (Math.abs(ec - bc) + Math.abs(er - br) > cells) return false
  if (cellShootsBase(world, ec, er)) return true
  const path = predictEnemyPath(t, ticks, world)
  for (let k = 1; k < path.length; k++) {
    const p = path[k]!
    const pc = (p.x / CELL) | 0
    const pr = (p.y / CELL) | 0
    if (Math.abs(pc - bc) + Math.abs(pr - br) > cells) continue
    if (cellShootsBase(world, pc, pr)) return true
  }
  return false
}

function woundDiscount(t: Tank, player: Tank | null, on: boolean, w: number): number {
  if (!on || !player) return 0
  const hitsLeft = Math.ceil(t.hp / Math.max(1, player.damage))
  if (hitsLeft > 2) return 0
  return w * (hitsLeft <= 1 ? 2 : 1)
}

/**
 * 单一 tier 总排序。`out` 被清空并按优先级写入候选后排序（调用方复用数组）。
 * 返回写入数量。
 */
export function rankTargets(
  world: World,
  player: Tank | null,
  ctx: TargetContext,
  out: TargetCandidate[],
): number {
  out.length = 0
  const closeBonus = ctx.closeBonus ?? 6
  const closeRadius = ctx.closeRadius ?? 5
  const huntRadius = ctx.huntRadius ?? 40
  const woundedTargetW = Math.max(0, ctx.woundedTargetW ?? 0)
  const woundedOk = ctx.woundedOk === true
  const includeSpawning = ctx.includeSpawning === true
  const gateAhead =
    ctx.huntBaseAhead === true &&
    (ctx.baseFlatFace ?? 0) <= 0 &&
    (ctx.playerRow ?? (player ? tankCell(player).row : 24)) >= 18
  const defending = ctx.defending === true || (ctx.defendIds?.size ?? 0) > 0
  const pcCol = player ? centerCol(player) : -1
  const pcRow = player ? centerRow(player) : -1
  const pcNull = !player
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const isDef = ctx.defendIds?.has(t.id) === true
    if (!isDef && !includeSpawning && (t.spawnTimer ?? 0) > 0) continue
    const dBase = dBaseOf(t)
    if (!isDef && dBase > huntRadius) continue
    const tc = centerCol(t)
    const tr = centerRow(t)
    const dist = pcNull ? 0 : Math.abs(tc - pcCol) + Math.abs(tr - pcRow)
    // g100 0:27：基地列附近无障碍横穿的「路过车」不得压过南下转直击（south_lane），
    // 但也不该掉到 unrelated 的 close/general 之下 ⇒ 单独 passer 层（south_lane 之下、close 之上）。
    const deepSouth = player ? southDeepPriorityThreat(world, player, t) : false
    const passer = !deepSouth && isHorizontalBaseColumnPasser(world, t)
    let tier: ThreatTier
    if (passer) {
      tier = 'passer'
    } else if (ctx.baseNow !== false && baseShooterNow(world, t)) {
      tier = 'base_now'
    } else if (isDef) {
      tier = 'defend'
    } else if (gateAhead && isBaseAheadThreat(world, t, ctx.baseAheadTicks, ctx.baseAheadCells)) {
      tier = 'base_ahead'
    } else if (
      southLanePriorityThreat(world, t) ||
      (southStrikeThreat(world, t) && tr >= SOUTH_STRIKE_MIN_ROW) ||
      deepSouth
    ) {
      // 用户口径 2026-12-22（hard-s19 0:28）：southStrikeThreat 的 HUNT 优先级高于
      // 其它非 defend 目标。`southStrikeThreat` 是 `southLanePriorityThreat` 的超集
      // （含走廊 ±5/±6 与底行横射位），把中心行 ≥ `SOUTH_STRIKE_MIN_ROW` 的南下直击车
      // 也纳入 south_lane tier，压过 passer / close / general；北端（row < 9）刚出生/还在
      // 顶部的车不抢主目标（#688：row4 的车把主 HUNT 从基地旁拉到地图顶端；#785：row8 的
      // 车在 DEFEND 期抢走主 HUNT 导致守家失位），
      // defend / base_now / base_ahead 仍在 south_lane 之上。
      tier = 'south_lane'
    } else if (!ctx.nearBase && !pcNull && dist <= closeRadius) {
      tier = 'close'
    } else {
      tier = 'general'
    }
    const score = -(
      threatScore(world, t, player, closeBonus) -
      woundDiscount(t, player, woundedOk, woundedTargetW)
    )
    out.push({
      tank: t,
      tier,
      score,
      threatensBase: threatensBaseTank(world, t) || deepSouth,
      defend: isDef,
      dBase,
      dist,
      id: t.id,
      reasonCode: tier,
    })
  }
  out.sort((a, b) => {
    const dt = THREAT_TIER_RANK[b.tier] - THREAT_TIER_RANK[a.tier]
    if (dt !== 0) return dt
    // close 层保留旧「最近优先」语义（近距离目标先清眼前）；其余层按 score。
    if (a.tier === 'close' && b.tier === 'close') {
      return a.dist - b.dist || a.id - b.id
    }
    return b.score - a.score || a.id - b.id
  })
  // R1：south_lane 不让位给「旧口径 pre-south 最佳本身威胁基地」的目标。
  // 旧选取：先取 close（最近）否则 bestThreat（全局最小 threatScore）；若它 threatensBase
  // 则 south 覆盖被阻断。这里在排序后按旧口径找出 preBest 并在需要时提前。
  if (ctx.baseNow !== false && out.length > 0 && out[0]!.tier === 'south_lane') {
    let preTank: Tank | null = null
    let preDist = Infinity
    if (!ctx.nearBase && !pcNull) {
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const d = Math.abs(centerCol(t) - pcCol) + Math.abs(centerRow(t) - pcRow)
        if (d <= closeRadius && d < preDist) {
          preDist = d
          preTank = t
        }
      }
    }
    if (!preTank) {
      let preScore = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const sc = threatScore(world, t, player, closeBonus)
        if (sc < preScore) {
          preScore = sc
          preTank = t
        }
      }
    }
    if (preTank && threatensBaseTank(world, preTank)) {
      for (let i = 0; i < out.length; i++) {
        if (out[i]!.tank.id === preTank.id) {
          if (i > 0) {
            const [pre] = out.splice(i, 1)
            out.unshift(pre!)
          }
          break
        }
      }
    }
  }
  // southUrgent loose 兜底（R1）：仅非 defending、无 south_lane 候选、且当前最佳不威胁基地时。
  if (!defending && ctx.southUrgent && out.length > 0) {
    const top = out[0]!
    const hasSouth = out.some((c) => c.tier === 'south_lane')
    if (!hasSouth && !top.threatensBase) {
      let looseTank: Tank | null = null
      let looseScore = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (!ctx.southUrgent(t)) continue
        const sc = threatScore(world, t, player, closeBonus)
        if (sc < looseScore) {
          looseScore = sc
          looseTank = t
        }
      }
      if (looseTank) {
        for (let i = 0; i < out.length; i++) {
          if (out[i]!.tank.id === looseTank.id) {
            if (i > 0) {
              const [loose] = out.splice(i, 1)
              out.unshift(loose!)
            }
            break
          }
        }
      }
    }
  }
  // nearLead（R1 完整规格）：defending + lowBase + dBase(best)>=18 + !bestThreatensBase 时，
  // 更接近基地的合格活敌夺回主目标（优先于其它 tier）。
  // 滞回（g24 0:34）：`nearLeadStickyId` 是上一拍被夺回的目标 —— 远目标 dBase 从 18 以上
  // 回落到 17 时旧逻辑立刻翻回远目标（玩家先南后北再南摇摆），这里让它保持第一。
  if (ctx.nearLead !== false && out.length > 0) {
    const top = out[0]!
    const lowBase = world.baseHp > 0 && world.baseHp <= 70 && world.baseHp < world.baseMaxHp
    let stickyTank: Tank | null = null
    if (ctx.nearLeadStickyId !== undefined) {
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (t.id !== ctx.nearLeadStickyId) continue
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) break
        const d = dBaseOf(t)
        if (d >= top.dBase) break
        if (!southLanePriorityThreat(world, t) && d > 12) break
        stickyTank = t
        break
      }
    }
    if (defending && lowBase && !top.threatensBase && (top.dBase >= 18 || stickyTank !== null)) {
      const bestD = top.dBase
      let nearTank: Tank | null = stickyTank
      let nearScore = stickyTank ? threatScore(world, stickyTank, player, closeBonus) : Infinity
      if (stickyTank === null) {
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          const d = dBaseOf(t)
          if (d >= bestD) continue
          if (!southLanePriorityThreat(world, t) && d > 12) continue
          const sc = threatScore(world, t, player, closeBonus)
          if (sc < nearScore) {
            nearScore = sc
            nearTank = t
          }
        }
      }
      if (nearTank) {
        for (let i = 0; i < out.length; i++) {
          if (out[i]!.tank.id === nearTank.id) {
            if (i > 0) {
              const [near] = out.splice(i, 1)
              out.unshift(near!)
            }
            break
          }
        }
      }
    }
  }
  // g165 0:36（用户口径）：地图上同时有多辆「南下转直击」敌车时，优先处理最南端的一辆；
  // 必须放在 R1/nearLead 之后，避免 closeBonus / nearLead 把更北端的车顶回第一。
  const topLane = out.length > 0 ? laneAhead(world, out[0]!.tank) : 'none'
  const topLaneBlocks = out.length > 0 && (topLane === 'wall' || topLane === 'base')
  if (player && out.length > 0 && out[0]!.tier !== 'base_now' && !topLaneBlocks) {
    // base_now 优先级最高；south_lane 里当前第一已有实墙弹道（lane='wall'）时也保留旧排序
    // （g217 0:06：col13 下行的 basic 比南边的车更北，但只有它已压在有效弹道上）。
    // `defend` 层（含 lane='ring'）仍允许最南端接管——g165 0:36 的症状正是 defend 车抢主目标。
    // 另外要求最南端比当前第一**明显更逼近底行（≥2 行）**：g217 0:06 两车只差 1 行，
    // 北车在 base 侧车道且 lane='ring'，旧的威胁分排序更优，不能让「最南端」无差别抢主目标。
    const southmost = southMultiStrikeSouthmost(world, player)
    let northSouthRows = 999
    if (southmost) {
      for (let i = 0; i < out.length; i++) {
        const cand = out[i]!
        if (
          cand.id === southmost.id ||
          cand.tier !== 'south_lane' ||
          !southStrikeThreat(world, cand.tank)
        )
          continue
        const rows = southRowsToBottom(cand.tank)
        if (rows < northSouthRows) northSouthRows = rows
      }
    }
    // 一发即死的南下车（g1283 的 fast hp45）不能被更南的厚血车挤掉：先收人头。
    let oneShotPeer = false
    if (southmost && player && player.damage > 0) {
      for (let i = 0; i < out.length; i++) {
        const cand = out[i]!
        if (cand.id === southmost.id || !southStrikeThreat(world, cand.tank)) continue
        if (cand.tank.hp <= player.damage) {
          oneShotPeer = true
          break
        }
      }
    }
    const southmostLane = southmost ? laneAhead(world, southmost) : 'none'
    if (
      southmost &&
      !oneShotPeer &&
      southmostLane !== 'wall' &&
      // 只管真正逼近底行的多车场景（g165 0:36 南车距底行 2–3 行）；中段车辆仍走旧排序，
      // 避免 g217/g1310 这类「北车已压环墙、南车还在半路」的局被无差别抢主目标。
      // 例外：南车因剂量门落在 general 层（被 defend 车抢主目标）时仍接管（g165 k=1665）。
      (southRowsToBottom(southmost) <= SOUTH_BOTTOM_WARN_ROWS * 2 ||
        out.some((c) => c.id === southmost.id && c.tier === 'general')) &&
      southRowsToBottom(southmost) + 2 <= northSouthRows
    ) {
      for (let i = 0; i < out.length; i++) {
        if (out[i]!.tank.id === southmost.id) {
          // 两车都已在 DEFEND 队列时保留既有威胁分排序（g1898 0:12：两辆环墙直击车，
          // 北车分数更低且赢局；无差别让最南端插队会放走它）。
          if (i > 0 && !(out[0]!.defend && out[i]!.defend)) {
            const [sm] = out.splice(i, 1)
            out.unshift(sm!)
          }
          break
        }
      }
    }
  }
  // 用户口径 2026-12-22（hard-s34 0:43）：defend 目标 HUNT 优先级远大于上半区游荡敌车。
  // R1 / nearLead / southmost 等排序后特例不得把上半区非 defend 游荡车顶到 defend 目标之前；
  // 逼近底行的南下直击/底行横向（g165 0:36）仍按既有最南端接管口径。
  if (out.length > 1 && out[0]!.tier !== 'defend' && out[0]!.tier !== 'base_now') {
    const top = out[0]!
    const topRow = centerCell(top.tank).row
    if (!top.threatensBase && topRow < Math.ceil(GRID / 2)) {
      for (let i = 1; i < out.length; i++) {
        if (out[i]!.tier === 'defend' || out[i]!.defend) {
          const [def] = out.splice(i, 1)
          out.unshift(def!)
          break
        }
      }
    }
  }
  // 用户口径 2026-12-25（hard-s28）：defend 目标优先级高于 southStrikeThreat；
  // R1/nearLead/southmost 等特例不得把非 defend 的南下车顶到真 defend 目标之前。
  if (
    out.length > 1 &&
    out[0]!.tier !== 'defend' &&
    out[0]!.tier !== 'base_now' &&
    !out[0]!.defend &&
    southStrikeThreat(world, out[0]!.tank)
  ) {
    for (let i = 1; i < out.length; i++) {
      // 真 defend 目标（威胁基地，或仍在出生闪烁、已被 defendThreats 计入 DEFEND 队列）
      // 不得被非 defend 南下车压住；g165 夹具里的非威胁横向路过 defend 不算
      // （其意图是「多辆南下车最南端优先」，不能反过来让路过车压过最南端 ST）。
      const cand = out[i]!
      if (cand.tier === 'defend' && (cand.threatensBase || (cand.tank.spawnTimer ?? 0) > 0)) {
        const [def] = out.splice(i, 1)
        out.unshift(def!)
        break
      }
    }
  }
  // 用户口径 2026-12-27（hard-s28 l3 t29）：多辆敌车**同时直击基地**（`directBaseStriker`：
  // 当前炮口直击基地，或贴脸 ≤2 格且所站格可直射基地）⇒ 就近处理：按玩家实际步行距离
  // （walkDistField，基地位于玩家与远侧目标之间时绕行代价计入）选最近的直击车当主目标，
  // 而不是只看离基地距离 / 威胁分。仅在 ≥2 辆同时直击基地时触发；步行距离相等或不可达时
  // 保持既有威胁分顺序（确定性）。`baseNow:false`（终局 allHunt）不改。
  if (player && ctx.baseNow !== false && out.length > 1) {
    let strikers = 0
    for (let i = 0; i < out.length; i++) {
      if (directBaseStriker(world, out[i]!.tank)) strikers += 1
    }
    if (strikers >= 2) {
      const pc = tankCell(player)
      const walk = walkDistField(world.tileMap, pc, 24)
      let bestIdx = -1
      let bestWalk = Infinity
      for (let i = 0; i < out.length; i++) {
        const t = out[i]!.tank
        if (!directBaseStriker(world, t)) continue
        const tc = tankCell(t)
        const d = walk[tc.row * 25 + tc.col]!
        if (d >= 0 && d < bestWalk) {
          bestWalk = d
          bestIdx = i
        }
      }
      if (bestIdx > 0) {
        const [near] = out.splice(bestIdx, 1)
        out.unshift(near!)
      }
    }
  }
  // 用户口径 2026-12-27（hard-s24 t1252 问题3）：基地下半带近身向北撤离的车不应被更远目标抢换
  // 而左右摇摆/并行北追；仅在普通 HUNT（close/general）且非 defend 队首时，选步行更近的近身撤离车。
  // 不抢 base_now / defend / south_lane / passer 等更高优先级，避免放走真正逼近基地的敌车。
  if (
    player &&
    ctx.baseNow !== false &&
    out.length > 1 &&
    (out[0]!.tier === 'close' || out[0]!.tier === 'general') &&
    !out[0]!.defend
  ) {
    let anyRet = false
    for (let i = 0; i < out.length; i++) {
      if (isNearRetreatingBaseEnemy(out[i]!.tank, player)) {
        anyRet = true
        break
      }
    }
    if (anyRet) {
      const pc = tankCell(player)
      const walk = walkDistField(world.tileMap, pc, 24)
      const wt = out[0]!.tank
      const wtc = tankCell(wt)
      const topWalk = walk[wtc.row * 25 + wtc.col]!
      let bestIdx = -1
      let bestWalk = Infinity
      for (let i = 0; i < out.length; i++) {
        if (!isNearRetreatingBaseEnemy(out[i]!.tank, player)) continue
        const tc = tankCell(out[i]!.tank)
        const d = walk[tc.row * 25 + tc.col]!
        if (d >= 0 && d < bestWalk) {
          bestWalk = d
          bestIdx = i
        }
      }
      if (bestIdx > 0 && bestWalk >= 0 && (topWalk < 0 || bestWalk < topWalk)) {
        const [near] = out.splice(bestIdx, 1)
        out.unshift(near!)
      }
    }
  }
  return out.length
}

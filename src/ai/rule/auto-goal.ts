/**
 * auto-goal.ts — **Rule AI 的上层目标层（人类对齐的最小版）**。读 `World`，输出 `GoalTokenLike[]`。
 *
 * 本文件是编排器：选主威胁 → 守位 → 顺路拾取 → 多目标槽 → SHOOT。具体规则拆到同目录模块：
 *   · `goal-threat-score.ts` 主威胁打分（离基地近 / 裸奔 / 能直射 / 贴身）
 *   · `goal-defend.ts`       守位的三种口径（能打到威胁 / 覆盖多威胁 / 旧口径兜底）
 *   · `goal-pickup.ts`       顺路拾取（freeze/bomb/fence 近处优先）
 *   · `goal-shoot.ts`        站定狙击与狙击位（`shootMode` 两臂）
 *   · `goal-opening.ts`      开局哨位（`opening` 臂）
 *   · `goal-base-alert.ts`   基地威胁识别与「能拆家的车提前」
 *   · `goal-geom.ts`         共用几何（基地距离 / 朝北长射界 / 从某格能否命中）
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
 * 目标数 ≤3（主 HUNT + 守位 DEFEND + 顺路 PICKUP），与执行器的稀疏目标集工作点一致。
 *
 * v16（2026-12-12，**整局面板** `tools/sim/human-replay/auto-goal-game.ts`）：从人类录像的
 * 开局世界起跑 185 局，旧缺省 84 胜（45.4%）/ 66 拆家；三条规则改动后 **122 胜（65.9%）/ 45 拆**：
 *   · `nearBaseDist` 12→**16**（「先打眼前这辆」只在 16 格内没有敌车时生效）：107 胜 / 44 拆。
 *   · `ringDanger` 6→**2**（环墙门只留急救）：低档 0–2 都在 115–117 胜的平台，8 档崩到 13 胜。
 *   · `defendLos` 缺省**开**（守位必须能打到威胁）：单开 97 胜；与上两条合并 122 胜 / 45 拆。
 * 对照臂（同面板 185 局）：`--open` 109、`--stick 1` 110、`--every 8` 92、`--shoot` 19、
 * `--no-pickup` 72、`--defend-dist 10` 114 / 6 117、`--pickup-radius 6` 113 / 10 90。
 * 全部选项的逐条实测见 `DECISIONS.md §2026-12-12-auto-goal-*`。
 */
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { cellShootsBase } from './base-threat'
import { baseThreatTank } from './goal-base-alert'
import { defendCell, defendCellLos, defendCoverCell } from './goal-defend'
import { dBaseOf } from './goal-geom'
import { pickOpeningCell } from './goal-opening'
import { PICKUP_FIRST_TYPES, nearestPickup, nearestPickupOnWay } from './goal-pickup'
import { matchKeyOf } from './goal-set'
import { anyInLine, duelBlocked, pcCell, pickShootTarget, pickSnipeSpot } from './goal-shoot'
import { threatScore } from './goal-threat-score'
import { centerCell } from './grid'
import { laneAhead, ringBricksLeft } from './seal'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from './types'

export interface AutoGoalOptions {
  /**
   * 基地危急门：环墙剩余砖 ≤ 该值就给 DEFEND 守位（缺省 **2**；整局面板：0–2 同平台 115–117 胜，
   * 6 = 107、8 = 13）。环墙门是「急救」，不是「常态守家」。
   */
  ringDanger?: number
  /** 「已贴家」门：主威胁离基地 ≤ 该值就给 DEFEND 守位（缺省 8；整局面板 10 / 6 都更差）。 */
  defendDist?: number
  /** 主威胁的搜索半径（格）：更远的车不参与主目标（缺省 40 = 全场；g143 的 720 dBase=28）。 */
  huntRadius?: number
  /** 顺路拾取半径（格，缺省 8；0 = 关）：最近存活道具在半径内时给 PICKUP。 */
  pickupRadius?: number
  /**
   * 宽半径（格，缺省 **16**；≤ `pickupRadius` = 关）：「去 HUNT 目标路上」的道具，只要绕路 ≤ `pickupDetour` 也捡。
   * 依据：同世界对比里人类 22% 的标签拍在捡道具，我们 8 格半径漏掉大半；直接放大半径
   * （10 格 = 90 胜）会离基地太远 ⇒ 用绕路上限而不是纯半径。
   */
  pickupWide?: number
  /** 顺路拾取的绕路上限（格，缺省 **6**）：`d(Player,PU) + d(PU,目标) − d(Player,目标)`。
   *  整局面板：宽 16 / 绕 6 = 125 胜（基线 122）、命尽 9（基线 11）、阵亡 226（基线 238）；绕 8 反而 117。 */
  pickupDetour?: number
  /**
   * 「近距离」优先门（格，缺省 6）：freeze/bomb/fence 在 ≤ 该距离时 `priority=1`（先于 DEFEND）；
   * 6–`pickupRadius` 之间仍捡，但排在 DEFEND 后。
   */
  pickupFirstRadius?: number
  /**
   * SHOOT 站定（A/B，缺省 **false=关**）：非 defend 场景下，站定开火打「当前火线上最该打的那辆车」
   * （无距离限制；目标随时切换）。实测 v10/v10.1 均低于基线，不能缺省开。
   */
  shoot?: boolean
  /**
   * SHOOT 目标形态（用户 2026-12-12 口径）：
   *   · `'spot'`（缺省）——**目标 = 狙击位**（空间目标）：站到安全、看得到最多敌人的位置，
   *     敌人进火线就开火，打到就是赚到；不绑定具体敌人。
   *   · `'enemy'`（旧 A/B）——目标 = 火线上第一个进入的敌人（v11）。
   */
  shootMode?: 'spot' | 'enemy'
  /**
   * SHOOT 没目标时**原地观察 / 转移狙击位**（缺省 false = 退回 HUNT 追近）。
   * 面板实测（174 段）105 清场 / 12 拆（不开启时 136 / 6、基线 137 / 7）——终局里「不追」
   * 就是放基地被打，所以缺省关，只作 A/B。
   */
  shootHold?: boolean
  /**
   * 开局窗口（拍，缺省 1200 ≈ 人类开局 SHOOT 段起始拍 p75 509 的两倍余量）：这段时间的狙击位必须
   * 有一条「从站的位置往北打到地图最北端」的通路（敌人从北边下来时会在这条线上暴露）。
   */
  shootOpening?: number
  /**
   * 开局目标（缺省 **false**，`--open` 为实验臂）：场上没有活敌时给一条 `NAVIGATE` 到「中场上方的
   * 哨位」，而不是空目标集（执行器原地 HOLD）。见 `goal-opening.ts`。实测中性/负 ⇒ 缺省关。
   */
  opening?: boolean
  /** 开局窗口（拍，缺省 900）：只在 `world.frame` 小于它时给开局哨位。 */
  openingWindow?: number
  /**
   * 守位必须**能从那里打到威胁**（缺省 **true**；`defendLos:false` 为旧口径臂）。见 `goal-defend.ts`。
   */
  defendLos?: boolean
  /**
   * 目标粘滞（评分余量，缺省 0 = 关）：上一份目标集里的主 HUNT 目标仍然存活、仍在上限内，
   * 且它的威胁分不差于本拍最优超过该余量时，**继续打它**（不因 ±1 分的噪声换人）。
   * 换人会清空执行器路径（`setGoals` 重置 path），整局 trace 里超时局 DEF 注入 109–228 次。
   */
  stick?: number
  /** 上一份目标集（粘滞用；缺省 null = 不粘滞）。只读，调用方持有状态。 */
  prev?: readonly GoalTokenLike[]
  /** 「基地附近」门（格，缺省 16）：没有敌人该距离内时，允许先打玩家身边 5 格内的车（g143 口径）。 */
  nearBaseDist?: number
  /** g143「先打眼前这辆」的半径（格，缺省 5）。 */
  closeRadius?: number
  /**
   * 基地无压力时先打「离玩家最近」的敌车（缺省 **false**，A/B 用）。
   * 依据（同世界对比，命尽局）：人类只有 64.3% 的拍在打「离基地最近」的那辆，我们 85.2%；
   * 双方都在打、但目标不同时 3446 拍里人类选的车离基地更远（p50 5 格）。
   * 「无压力」= 没有任何活敌满足：dBase ≤ 8 / 裸奔弹道 / 能直射基地 / 紧贴环墙。
   */
  nearestWhenSafe?: boolean
  /**
   * 残血退回基地侧（HP ≤ 该值，缺省 0 = 关）：玩家残血且 5 格内还有活敌时，先给一个
   * 「能打到威胁的基地侧格」当 NAVIGATE，而不是继续贴身 HUNT。
   * 依据：整局面板 185 局我们阵亡 226 次（人类 56 次），阵亡现场 74% 在 HUNT、最近敌 p50 4 格。
   */
  lowHpRetreat?: number
  /**
   * 威胁打分里「贴身（≤3 格）」的加分（缺省 **6**；0 = 不看玩家距离）。
   * 同世界对比（命尽局）：双方都在打时目标一致 74.4%，分歧的 3842 拍里 3446 拍人类打的车 dBase 更小
   * （p50 差 5 格）——即我们有时因为「离玩家近」选了更远的车。用 0 / 3 做 A/B。
   */
  closeBonus?: number
  /**
   * 「先打眼前这辆」的基地距离余量（格，缺省 0 = 关）：眼前这辆只有在不比主威胁更远离基地
   * 「超过 slack」时才抢占。防止为了打身边一辆游荡车，放弃一辆正在压向基地的车。
   */
  closeBaseSlack?: number
  /**
   * 多目标 HUNT（追加槽数，缺省 0 = 关）：在多辆敌车同时压家时，按威胁分把后面的车也挂进目标集，
   * 主目标死后执行器**不用等下一次注入**就接着打下一辆。整局面板实测全负（104–120 胜）⇒ 缺省关。
   */
  multiHunt?: number
  /**
   * 多目标 HUNT 的触发带（格，缺省 0 = 不限）：>0 时只在「至少 2 辆活敌 `dBase ≤ band`」才追加，
   * 同时过滤掉带外的车。用来避免中局把远处的车也塞进队列。
   */
  multiHuntBand?: number
  /**
   * 能直射基地的车优先（缺省 false）：任意一辆现在能打到基地 ⇒ 它当主目标，不管评分。
   * 「多辆同时压家」时先掐掉已经架好炮的那一辆。整局面板实测 120 胜 ⇒ 缺省关。
   */
  baseShooterFirst?: boolean
  /**
   * 守位覆盖多威胁（缺省 false）：守位候选按「能打到多少辆压家车」优先，而不是只盯主威胁。
   * 整局面板实测 109 胜 ⇒ 缺省关。
   */
  defendCover?: boolean
}

/**
 * 纯规则目标识别：主 HUNT（最逼近基地的车） + 可选的 DEFEND 守位 + 可选的顺路 PICKUP
 * + 可选的多 HUNT 槽 + 可选的 SHOOT。无存活敌人 ⇒ `[]`（清场/等刷新）；HOLD 由执行器处理。
 */
export function inferGoals(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  const ringDanger = opts.ringDanger ?? 2
  const defendDist = opts.defendDist ?? 8
  const huntRadius = opts.huntRadius ?? 40
  const nearBaseDist = opts.nearBaseDist ?? 16
  const closeRadius = opts.closeRadius ?? 5
  const closeBonus = opts.closeBonus ?? 6
  const lowHpRetreat = opts.lowHpRetreat ?? 0
  const defendLos = opts.defendLos !== false
  const stick = opts.stick ?? 0
  const multiHunt = Math.max(0, opts.multiHunt ?? 0)
  const multiHuntBand = opts.multiHuntBand ?? 0
  const baseShooterFirst = opts.baseShooterFirst === true
  const defendCover = opts.defendCover === true
  const pickupRadius = opts.pickupRadius ?? 8
  // `pickupRadius: 0` = 拾取全关（含顺路）；否则宽半径缺省 16。
  const pickupWide = pickupRadius <= 0 ? 0 : (opts.pickupWide ?? 16)
  const pickupDetour = opts.pickupDetour ?? 6
  const pickupFirstRadius = opts.pickupFirstRadius ?? 6
  const shoot = opts.shoot === true
  const shootMode = opts.shootMode ?? 'spot'
  const shootHold = opts.shootHold === true
  const shootOpening = opts.shootOpening ?? 1200
  const tanks = world.allTanks
  const player = world.player && world.player.alive ? world.player : null
  // 基地附近有没有车：有 ⇒ 按「离基地」排；没有 ⇒ 允许「先清身边 3 格内的车」
  // （g143：三辆车 dBase 24/36/30，人类先打 (6,0) 的 720）。
  let nearBase = false
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) <= nearBaseDist) {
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
      if (d <= closeRadius && d < closeD) {
        closeD = d
        close = t
      }
    }
  }
  // 主威胁（评分最优）总是算：眼前这辆要不要抢占由 `closeBaseSlack` 决定。
  let bestThreat: Tank | null = null
  let bestThreatScore = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) > huntRadius) continue
    const score = threatScore(world, t, player, closeBonus)
    if (score < bestThreatScore) {
      bestThreatScore = score
      bestThreat = t
    }
  }
  // 基地无压力时先打最近的（用户对比读数：人类不总是盯基地最近的那辆）。
  if (opts.nearestWhenSafe === true && player && !close) {
    let pressured = false
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      const tc = centerCell(t)
      const lane = laneAhead(world, t)
      if (
        dBaseOf(t) <= 8 ||
        lane === 'base' ||
        lane === 'ring' ||
        cellShootsBase(world, tc.col, tc.row)
      ) {
        pressured = true
        break
      }
    }
    if (!pressured) {
      const pc = centerCell(player)
      let near: Tank | null = null
      let nearD = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const tc = centerCell(t)
        const d = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
        if (d < nearD) {
          nearD = d
          near = t
        }
      }
      if (near) bestThreat = near
    }
  }
  const closeSlack = opts.closeBaseSlack ?? 0
  let best: Tank | null = bestThreat
  if (close) {
    if (closeSlack <= 0) best = close
    else if (!bestThreat || dBaseOf(close) <= dBaseOf(bestThreat) + closeSlack) best = close
  }
  // 「已经架好炮」优先（用户口径：多辆同时压家时先掐能直射基地的那辆）。
  if (baseShooterFirst) {
    let shooter: Tank | null = null
    let shooterD = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) > huntRadius) continue
      const tc = centerCell(t)
      if (!cellShootsBase(world, tc.col, tc.row)) continue
      const d = dBaseOf(t)
      if (d < shooterD) {
        shooterD = d
        shooter = t
      }
    }
    if (shooter) best = shooter
  }
  // 目标粘滞（`stick`）：上一份目标集的主 HUNT 目标还能打就继续打，避免 ±1 分噪声换人
  // （换人 = `setGoals` 清路径；整局超时局的 DEF 注入量是胜局的 10 倍）。
  if (best && stick > 0 && opts.prev) {
    const prevHunt = opts.prev.find(
      (g) => g.type === GOAL_HUNT && g.trackId !== undefined && g.trackId !== best!.id,
    )
    const prevTank =
      prevHunt?.trackId === undefined
        ? null
        : (tanks.find((t) => t.id === prevHunt.trackId && t.alive && t.spawnTimer <= 0) ?? null)
    if (prevTank && prevTank.allegiance === 'enemy' && dBaseOf(prevTank) <= huntRadius) {
      const prevScore = threatScore(world, prevTank, player, closeBonus)
      if (prevScore <= threatScore(world, best, player, closeBonus) + stick) best = prevTank
    }
  }
  if (!best) {
    // 开局 / 等刷新：没有活敌。人类不会站在出生点——立刻北上到基地带（见 `opening` 的读数）。
    if (opts.opening === true && player && world.frame <= (opts.openingWindow ?? 900)) {
      const cell = pickOpeningCell(world, player)
      if (cell >= 0) return [{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell }]
    }
    return []
  }
  const c = centerCell(best)
  const goals: GoalTokenLike[] = []
  const lane = laneAhead(world, best)
  let defend: GoalTokenLike | null = null
  if (
    ringBricksLeft(world) <= ringDanger ||
    dBaseOf(best) <= defendDist ||
    lane === 'base' ||
    lane === 'ring'
  ) {
    const covered =
      defendCover && player ? defendCoverCell(world, player, tanks, huntRadius, best) : null
    const cell =
      covered ??
      (defendLos && player ? defendCellLos(world, player, best) : null) ??
      defendCell(world, best)
    if (cell) {
      defend = {
        type: GOAL_DEFEND,
        targetKind: 1,
        cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
        slot: 0,
      }
    }
  }
  let pickup: GoalTokenLike | null = null
  if (player) {
    // 先看半径内的；没有则看「去目标路上顺手」的（宽半径 + 绕路上限）。
    const target =
      nearestPickup(world, player, pickupRadius) ??
      (pickupWide > pickupRadius
        ? nearestPickupOnWay(world, player, pickupWide, { col: c.col, row: c.row }, pickupDetour)
        : null)
    if (target) {
      pickup = { type: GOAL_PICKUP, targetKind: 1, cell: target.cell, slot: 0 }
      // 用户口径：freeze / bomb / fence 且距离不远 ⇒ PICKUP 先于 DEFEND。
      if (PICKUP_FIRST_TYPES.has(target.type) && target.d <= pickupFirstRadius) pickup.priority = 1
    }
  }
  // 残血不贴脸：先退到「能打到威胁的基地侧格」，下一份目标集会自然回到 HUNT。
  if (lowHpRetreat > 0 && player && player.hp <= lowHpRetreat) {
    const pc = centerCell(player)
    let near = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      const tc = centerCell(t)
      const d = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
      if (d < near) near = d
    }
    if (near <= 5) {
      const cell = defendCellLos(world, player, best) ?? defendCell(world, best)
      if (cell) {
        goals.unshift({
          type: GOAL_NAVIGATE,
          targetKind: 1,
          slot: 0,
          cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
        })
      }
    }
  }
  if (pickup && pickup.priority === 1) goals.push(pickup)
  if (defend) goals.push(defend)
  if (pickup && pickup.priority !== 1) goals.push(pickup)
  const hunt: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(best.aiState?.level, !!best.bonus, c.col, c.row),
    trackId: best.id,
  }
  // 多目标 HUNT（用户 2026-12-12：「多辆敌车同时压家」的目标排序）：主目标死后执行器直接弹到
  // 下一辆，不用等 12 拍的下一份目标集。候选按威胁分（离基地近 / 裸奔 / 能直射 / 贴身）排，
  // 只在 `multiHuntBand` 门内（0 = 不限）追加。
  const extraHunts: GoalTokenLike[] = []
  if (multiHunt > 0) {
    let inBand = 0
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (multiHuntBand > 0 && dBaseOf(t) <= multiHuntBand) inBand += 1
    }
    if (multiHuntBand <= 0 || inBand >= 2) {
      // 手工取前 multiHunt 个最小分（不 sort 整个数组）。
      const picked: Tank[] = []
      for (let n = 0; n < multiHunt; n++) {
        let pick: Tank | null = null
        let pickScore = Infinity
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (t === best) continue
          if (dBaseOf(t) > huntRadius) continue
          // 带门同时是**过滤**门：只把真正压向基地的车放进追加槽。
          if (multiHuntBand > 0 && dBaseOf(t) > multiHuntBand) continue
          let dup = false
          for (let k = 0; k < picked.length; k++) if (picked[k] === t) dup = true
          if (dup) continue
          const s = threatScore(world, t, player, closeBonus)
          if (s < pickScore) {
            pickScore = s
            pick = t
          }
        }
        if (!pick) break
        picked.push(pick)
      }
      for (let i = 0; i < picked.length; i++) {
        const t = picked[i]!
        const tc = centerCell(t)
        extraHunts.push({
          type: GOAL_HUNT,
          targetKind: 2,
          slot: 2 + i,
          cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
          matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
          trackId: t.id,
        })
      }
    }
  }
  // SHOOT 站定（用户口径 2026-12-12）：**无距离限制**，目标随时切换——
  // 「开火冷却就绪后第一个进入火线的敌人」；多个敌人在不同方向**近乎同时**进入火线时，
  // 按价值选：最可能威胁基地 > 能掉落道具 > 残血 > 其它。
  // 只在非 defend 场景站定（站定会放弃追击；基地有车能拆家必须继续 HUNT）。
  if (shoot && player && !defend && baseThreatTank(world) === null) {
    if (shootMode === 'enemy') {
      // A/B 臂（v11）：目标 = 火线上第一个进入的敌人。
      const pick = pickShootTarget(world, player, tanks)
      if (pick) {
        const sc = centerCell(pick)
        goals.push({
          type: GOAL_SHOOT,
          targetKind: 2,
          slot: 1,
          cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
          matchKey: matchKeyOf(pick.aiState?.level, !!pick.bonus, sc.col, sc.row),
          trackId: pick.id,
        })
        return goals
      }
      // 火线上有车、但对枪无优势（power / 被反压 / 多炮口）⇒ 切 HUNT（用户口径）；
      // 缺省（`shootHold` 关）没目标也退回 HUNT —— 终局里「不追」就是放基地被打（实测 −31 清场）。
      if (!shootHold || anyInLine(world, player, tanks)) {
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      // 有高价值道具顺路可拿（PICKUP 已在 goals 队首）⇒ 先拿，不急着找狙击位。
      if (pickup) return goals
      const spot = pickSnipeSpot(world, player, tanks, world.frame <= shootOpening)
      const pc = centerCell(player)
      goals.push({
        type: GOAL_NAVIGATE,
        targetKind: 1,
        slot: 0,
        cell: spot ? spot.cell : pc.row * 25 + pc.col,
      })
      return goals
    }
    // 缺省（用户 2026-12-12 口径）：**SHOOT 的目标是狙击位，不是具体敌人**——远距离安全狙击，
    // 观察哪辆车会进/停在火线上，预判开火，打到就是赚到。开火由执行器的 SHOOT 分支负责
    // （它自己扫四个方向、按盲射得分挑方向），规则层只管「站哪里、什么时候不站」。
    //
    // 对枪优势（用户 2026-12-12 补充）：敌人进火线时，自己也可能同时在它的火线上。
    // 有优势才继续站定；没优势（power / 被反压 / 多炮口）则走开——优先换一个安全狙击位开新
    // 一段 SHOOT，找不到安全位才切 HUNT。`pickSnipeSpot` 的候选本就不在任何炮口射线上。
    const spot = pickSnipeSpot(world, player, tanks, world.frame <= shootOpening)
    if (spot && (!duelBlocked(world, player, tanks) || spot.cell !== pcCell(player))) {
      goals.push({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: spot.cell })
      return goals
    }
    // 没有（安全的）狙击位：缺省退回 HUNT（穷追）；`shootHold` 则原地观察等敌人进线。
    if (shootHold) {
      const pc = centerCell(player)
      goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: pc.row * 25 + pc.col })
      return goals
    }
    goals.push(hunt)
    for (const g of extraHunts) goals.push(g)
    return goals
  }
  goals.push(hunt)
  for (const g of extraHunts) goals.push(g)
  return goals
}

export { baseThreatTank, mergeBaseThreat, type BaseThreatOptions } from './goal-base-alert'

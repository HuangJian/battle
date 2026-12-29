/**
 * survival/evade.ts — 横扫脱离弹道 + 枪口预判（priority 20，gate='force'）。
 * 只读 baseMove（采样动作/预判偏好方向均取 baseMove.dir，不读前层输出）。
 */
import { BULLET, CELL, GRID, TICK_MS, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { centerCell, isShielded, pixelMoveBlocked, stepStatus, tankCell } from '../core/grid'
import { cellShootsBase } from '../core/base-threat'
import { laneAhead } from '../core/seal'
import { predictHitTick } from '../core/shot-model'
import {
  alignedDuelShotEnemy,
  closeAlignedDuelEnemy,
  duelAlignDir,
  existingBulletWouldHitStep,
  existingBulletWouldHitStay,
  evadeDir,
  facingSingleLaneCover,
  multiLaneEscapeDir,
  muzzleEscapeStillNeeded,
  readyMuzzleDir,
  singleEnemyLaneCoverTank,
  singleNonPowerLaneCover,
  stepEntersMultiLaneHot,
  THREAT_LANE_MAX_CELLS,
} from '../predict/threat'
import { pickSafeEntryDir } from '../predict/safe-entry'
import { bulletAheadRingOrBase } from '../core/seal'
import { DIR_VECTORS } from '../../../utils/direction'
import { fireReady } from '../predict/aim'
import { turnWillCommit } from '../../../utils/turn-gate'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { GOAL_HUNT, GOAL_NAVIGATE, GOAL_PICKUP, GOAL_SHOOT } from '../contracts/types'
import { planDuelShotCancel, planPlayerBulletIntercept } from '../core/bullet-intercept'
import {
  hotMuzzleCoverCountAt,
  muzzleCoverCountAt,
  muzzlePocketEscapeDir,
  powerLaneCoversAt,
  powerLaneThreatAt,
  powerNearAheadAt,
  stepEntersHotMuzzle,
  stepEntersPowerLane,
} from '../predict/duel-timing'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

/** 入口门只防「即将开火」的敌车：离下一次开火 > 该拍数视为冷线，不绕路。 */
const HUNT_ENTRY_HOT_TICKS = 24
/** SHOOT/hop 枪口脱离 latch 的最长保持拍数（≈15px 横移 + 转向余量；超时释放）。 */
const MUZZLE_EVADE_LATCH_TICKS = 30
/** 非致命守位判断来袭弹的单发伤害窗口（拍）：覆盖在飞弹飞抵当前车体的全程。 */
const NON_LETHAL_HOLD_WINDOW_TICKS = 48

/** 当前站位沿当前朝向（不转身）能一炮击杀某辆直击基地的敌车（射击几何解 + 单发伤害 ≥ 目标 HP）。 */
function canOneShotDirectThreatOnFacing(world: World, player: Tank): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (player.damage < t.hp) continue
    const cc = centerCell(t)
    if (laneAhead(world, t) !== 'base' && !cellShootsBase(world, cc.col, cc.row)) continue
    if (
      predictHitTick(world, player, player.bulletSpeed, t, player.dir, world.freezeTimer > 0) >= 0
    )
      return true
  }
  return false
}

/** 未来 horizonTicks 拍内会撞上玩家当前站位的敌弹单发最大伤害（0 表示无弹会打中；只按单发判一击毙命）。 */
function maxIncomingBulletDamageOnStay(world: World, player: Tank, horizonTicks: number): number {
  let maxDmg = 0
  const bullets = world.bullets
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    const v = DIR_VECTORS[b.dir]
    const bs = b.speed > 0.1 ? b.speed : 1
    let bx = b.x
    let by = b.y
    for (let t = 1; t <= horizonTicks; t++) {
      bx += v.dx * bs
      by += v.dy * bs
      if (bx < 0 || by < 0 || bx >= GRID * CELL || by >= GRID * CELL) break
      const tile = world.tileMap.grid[(by / CELL) | 0]![(bx / CELL) | 0]!
      if (tile === 'brick' || tile === 'steel' || tile === 'base') break
      if (
        bx < player.x + player.w &&
        bx + b.w > player.x &&
        by < player.y + player.h &&
        by + b.h > player.y
      ) {
        if (b.damage > maxDmg) maxDmg = b.damage
        break
      }
    }
  }
  return maxDmg
}

export function evadeProposal(
  out: MoveProposal,
  world: World,
  player: Tank,
  baseMove: BaseMove,
  ctx: SurvivalContext,
): void {
  const cfg = ctx.config
  if (!cfg.huntEvade) return
  if (isShielded(player)) return
  if (cfg.baseFlatFace > 0) return
  // hop NAVIGATE 与 SHOOT 在途同语义：只放行闪避，普通 NAVIGATE 仍不进入。
  const isHop = cfg.hopEvade === true && ctx.goalType === GOAL_NAVIGATE && ctx.stanceHop === true
  const isShoot = ctx.goalType === GOAL_SHOOT || isHop
  // 站定 SHOOT 的 latch 只用于 GOAL_SHOOT；hop 在途保持旧 cd45/hold4 口径
  // （hop 本身已经在移动/对齐，持续 latch 会额外取消开火 8+ 拍，像 1524 t843 那样损节奏）。
  const isShootStation = ctx.goalType === GOAL_SHOOT
  // 非基地危亡期（DEFEND 由各分支单独守卫）拾取路上同样要躲敌人火线
  // （hard-s08 问题2：残血追 repair 时在 power 弹带上正面对峙致死）；
  // 普通 NAVIGATE 仍不进入，只有 hop 令牌经 isShoot 放行，保持 hopEvade 开关契约。
  const isCombat = ctx.goalType === GOAL_HUNT || isShoot
  if (!isCombat && ctx.goalType !== GOAL_PICKUP) return
  // 用户口径 2026-12-27（hard-s24 l2 t74 问题2）：player 在回防路上（baseMove.dir !== null）紧急回防
  // （守家期尚未到位）无视炮口威胁；基地未残血时仍可闪避已发出的在飞敌弹，残血时连在飞弹也不停步躲。
  // 只作用于玩家本人行进段（player.isPlayer && baseMove.dir !== null）：站定射击（baseMove.dir===null，
  // s28-t16 ②b 契约）与 AI 守卫（isPlayer=false，s34 guard 契约）保持原有闪避行为。
  const urgentDefendReturn =
    player.isPlayer &&
    baseMove.dir !== null &&
    isCombat &&
    !isShoot &&
    ctx.defendPeriod === true &&
    !ctx.standingAtGoal
  // 用户口径 2026-12-29（hard-s34-l2-t49 t1955）：赶往 defend 路上「没有安全路径就一路猛冲，
  // 不要考虑闪躲」——planPlayerBulletIntercept 仅在横移来不及（无安全路径）时给出计划；
  // 此时不横移/不摇摆（对消一枪由 controller 负责）；仍有安全横移路径时保留原有避弹，避免一刀切掉生存率。
  if (urgentDefendReturn) {
    const plan = planPlayerBulletIntercept(world, player)
    if (plan && !plan.escape) return
  }
  const baseLow = world.baseHp > 0 && world.baseHp <= 70 && world.baseHp < world.baseMaxHp
  // 底行对枪落点模式（g36 0:08）：按落点切入时机对枪，不做横向脱离/躲枪口。
  if (ctx.landingDuel) return
  // 近距行列对齐且被敌车炮口压着（g36 0:17 用户口径）：优先开火对枪，而非横向脱离。
  if (isCombat && !isShoot && closeAlignedDuelEnemy(world, player)) return
  const firingCommit = ctx.firing && !ctx.opfireFired
  if (ctx.turnFireDir || ctx.carveCell) return
  const canStep = (dir: Direction): boolean =>
    stepStatus(world, player, dir) === 'free' && turnWillCommit(world, player, dir)
  // 在飞弹横移躲避按真实像素步（2px + snap 垂直轴）判可走：只剩几像素就能清出弹带时
  // 不被 16px 整格 `stepStatus` 误杀；砖本身挡车，仍算物理阻挡。
  const evadeCanStep = (dir: Direction): boolean =>
    !pixelMoveBlocked(world, player, dir, 2) && turnWillCommit(world, player, dir)
  // 规则 4/5 只在站定（守位/到位）时改写走位：行进中仍由站位选择避开火线，
  // 避免每拍强制横移打断路线/开火节奏（A/B 实测全时触发掉胜率）。
  const atStance = ctx.standingAtGoal || baseMove.dir === null
  // g185 0:13（用户口径）：冰冻期剩余 ≥60 拍时敌人不能开火，不按敌人炮口朝向提前规避
  // （规则 4 对齐 / 规则 5 脱离 / 枪口预判都只看炮口朝向；冰面上再躲只会把射击节奏
  // 拧成上下抖动并烧掉转向冷却）；剩余 <60 拍仍保留预判以防解冻。
  const freezeFarFromThaw = world.freezeTimer >= 60 * TICK_MS
  // 无横向切出位置时，若当前位置存在可行的「等对消窗口」（等冷却/转向冷却后在敌弹命中前撞掉它）⇒
  // 保持弹带位置不横向摇摆/躲离，交给 controller 的 applyDuelShotCancel 按时机停住并开火。
  if (isCombat && !isShoot && !ctx.defendPeriod && planDuelShotCancel(world, player) !== null) {
    return
  }
  // 在飞弹横移方向（纯读，提前算一次供规则 4 让位、冰面口袋门与下方在飞弹闪避复用）。
  let d = evadeDir(world, player, {
    clearancePx: cfg.huntEvadeClearance,
    minTicks: cfg.huntEvadeMinTicks,
    canStep: evadeCanStep,
    noInward: true,
  })
  // 冰面非守家 HUNT：横向口袋逃生先于规则 4 左/右对齐（hard-s28-t89 问题2）。
  // 冰面换轴受残余纵向速度轴锁约束，规则 4 对齐只拧转朝向并烧掉转向冷却、横向位移却回不去；
  // 原 `muzzleAllowed` 又被 `singleNonPowerLaneCover` 排除，导致热炮口袋从未启动。
  const iceHuntPocket =
    (d === null || ctx.state.muzzleEvadeDir !== null) &&
    ctx.goalType === GOAL_HUNT &&
    !ctx.defendPeriod &&
    world.isTankOnIce(player) &&
    cfg.huntEvadeMuzzle &&
    !freezeFarFromThaw
  if (iceHuntPocket) {
    runHuntMuzzlePocket(out, world, player, baseMove, ctx, canStep, THREAT_LANE_MAX_CELLS, true)
    if (out.triggered) return
  }
  // 规则 5：已进入 ≥2 个炮口覆盖 ⇒ 横向脱离（垂直于炮口轴线，优先减少覆盖数）。
  if (isCombat && !ctx.defendPeriod && atStance && !freezeFarFromThaw) {
    const multi = multiLaneEscapeDir(world, player, canStep)
    if (multi) {
      out.triggered = true
      out.dir = multi
      out.gate = 'force'
      out.holdTicks = TURN_HOLD_TICKS
      out.replan = true
      out.cancelFire = isShoot
      out.moveSrc = 'dodge'
      out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
      return
    }
    // 规则 4：单个非 power 敌车炮口覆盖时，先把车体对齐到同一像素列/行（对枪）；
    // 已对齐时返回 null，保持站定对枪。只用于 HUNT（SHOOT 的钢墙/火线门由自身逻辑守卫）。
    if (!isShoot) {
      // 有在飞弹可横向切出时，规则 4 对齐不得抢占闪避（hard-s28-l1 t2965 横摆）。
      const align = d ? null : duelAlignDir(world, player, canStep)
      if (align) {
        out.triggered = true
        out.dir = align
        out.gate = 'force'
        out.holdTicks = TURN_HOLD_TICKS
        out.replan = true
        out.cancelFire = false
        out.moveSrc = 'dodge'
        out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
        return
      }
    }
  }
  // 保命例外（问题 2）：非 DEFEND 站定且背对/侧对唯一敌车火线、残血（≤100，再中一发即死）
  // 且已有在飞弹会命中原地时，不因「定点射击提交」跳过躲弹。只放开这一种；
  // 不加面朝门去改对枪对齐/枪口豁免，也不在行进中触发（满池实测那三处都会掉胜率）。
  if (isCombat && firingCommit && !isShoot) {
    const urgentWrongFacing =
      atStance &&
      !ctx.defendPeriod &&
      player.hp <= 100 &&
      singleEnemyLaneCoverTank(world, player) !== null &&
      !facingSingleLaneCover(world, player) &&
      existingBulletWouldHitStay(world, player)
    if (!urgentWrongFacing) return
  }
  // 入口门（问题 1）：非 DEFEND HUNT 本拍该步会切入 ≥2 辆**即将开火**敌车的火线 ⇒
  // 改走一个不切入热多火线的方向（无备选时维持原路，避免路口活锁）。
  // 放在 firingCommit 之后：射击提交拍不改向，避免打断开火/路线。
  if (
    !ctx.defendPeriod &&
    !firingCommit &&
    !freezeFarFromThaw &&
    ctx.goalType === GOAL_HUNT &&
    !isShoot &&
    baseMove.dir !== null
  ) {
    const entersHotMulti = (d: Direction): boolean =>
      stepEntersMultiLaneHot(world, player, d, HUNT_ENTRY_HOT_TICKS)
    if (entersHotMulti(baseMove.dir)) {
      const goal = ctx.goalCell ?? tankCell(player)
      const alt = pickSafeEntryDir(world, player, baseMove.dir, goal, entersHotMulti)
      if (alt !== null) {
        out.triggered = true
        out.dir = alt
        out.gate = 'force'
        out.holdTicks = TURN_HOLD_TICKS
        out.replan = true
        out.cancelFire = false
        out.moveSrc = 'dodge'
        out.reasonCode = SURVIVAL_REASON.EVADE
        return
      }
    }
  }
  // 守家站定 + 单辆非 power 对齐对枪（s34-t87 t4780 用户口径）：来袭弹躲开会继续飞进
  // 自家环墙/基地 ⇒ 站住与其对枪（冷却赶得及则开枪对消），不横向躲闪。
  if (isCombat && !isShoot && ctx.defendPeriod && atStance && defendDuelHold(world, player)) return
  // g100 0:31（用户口径 2026-12-20）：横向躲避已经来不及（命中前清不出弹丸
  // 命中框）且开火对消也来不及（冷却未就绪 / 朝向转不过去 / 不同弹带）时，不要做
  // 无效躲避动作，继续按目标走位追击。`planPlayerBulletIntercept` 只在
  // 「会命中玩家且横向切不出来」时给计划。
  if (d && ctx.goalType === GOAL_HUNT && !ctx.defendPeriod) {
    const plan = planPlayerBulletIntercept(world, player)
    if (plan && !plan.escape) {
      const canCancel =
        plan.fireTick > 0 && fireReady(world, player) && turnWillCommit(world, player, plan.faceDir)
      // g100 0:31：横向切不出来且开火对消也来不及 ⇒ 无效躲避，继续走位追击目标。
      if (!canCancel) d = null
    }
  }
  // 用户口径 2026-12-26（s28-t16 方案2b）：DEFEND 时段当前站位（当前朝向）能一炮击杀直击基地敌车时，
  // 只要来袭在飞弹单发不足以致死（非一击毙命）就不横向闪躲、不放弃已架好的击杀位置与炮口
  // （s28-t16 t942：玩家已停在 x=96 朝南对上 #7、冷却 f945 转好即可秒杀，若被北侧 #118 的非致命弹
  // B131 往西闪开并拧转炮口，f945 便打不到东移的 #7，基地 f966 挨第二炮爆）。一击毙命仍照常闪避。
  if (d !== null && ctx.defendPeriod && canOneShotDirectThreatOnFacing(world, player)) {
    const incomingMax = maxIncomingBulletDamageOnStay(world, player, NON_LETHAL_HOLD_WINDOW_TICKS)
    if (incomingMax > 0 && incomingMax < player.hp) return
  }
  // 规则 4：单辆非 power 对枪时，不因「快开火」而提前横向躲开其炮口（已有的在飞弹仍会躲）。
  // hard-s08 问题1 t649 深层根因（2026-12-25 复审）：上一版对 isShoot 无限免 `muzzleEvadeAt`
  // 冷却并按住 32px 净空，导致 SHOOT/hop 持续横移 + cancelFire 7–15 拍（满池 beHit −11.8%、
  // 负翻转 133 局拆家，胜率 −9）。真正机制是「1px 横移被 SHOOT forceMove 覆写 + 转向 snap
  // 回弹带」：现在只在真实命中框（当前或 snap 后足迹落在 6px 弹带）触发——顺带过滤
  // 19..31px 擦边假警报；触发后 SHOOT/hop 用 latch 按住脱离方向直到两者都不再被覆盖
  // （≈24px snap-safe），之后释放并恢复 45 拍冷却。非 isShoot 保持旧口径（hold4 + cd45）。
  const muzzleAllowed =
    cfg.huntEvadeMuzzle &&
    !freezeFarFromThaw &&
    !urgentDefendReturn &&
    !(isCombat && atStance && !isShoot && singleNonPowerLaneCover(world, player))
  if (!d && muzzleAllowed) {
    // P1′（HUNT 专用；SHOOT/hop 保持原 latch）：清到 0 覆盖安全口袋即松、clearHeld 不留保持尾，
    // 并在短暂窗口内阻止 drive 立刻走回热炮口弹带。
    if (ctx.goalType === GOAL_HUNT) {
      if (!iceHuntPocket) runHuntMuzzlePocket(out, world, player, baseMove, ctx, canStep)
      return
    }
    let muzzleDir: Direction | null = null
    if (
      isShootStation &&
      ctx.state.muzzleEvadeDir !== null &&
      world.frame <= ctx.state.muzzleEvadeUntil &&
      canStep(ctx.state.muzzleEvadeDir) &&
      muzzleEscapeStillNeeded(world, player, ctx.state.muzzleEvadeDir, cfg.huntEvadeMuzzleCells)
    ) {
      muzzleDir = ctx.state.muzzleEvadeDir
    } else {
      ctx.state.muzzleEvadeDir = null
      ctx.state.muzzleEvadeUntil = -1
      if (world.frame >= ctx.state.muzzleEvadeAt) {
        muzzleDir = readyMuzzleDir(world, player, {
          clearancePx: cfg.huntEvadeClearance,
          readyTicks: cfg.huntEvadeMuzzleReady,
          moveDir: baseMove.dir,
          moveMode: cfg.huntEvadeMuzzleMode,
          minCells: cfg.huntEvadeMuzzleMinDist,
          maxCells: cfg.huntEvadeMuzzleCells,
          requireBox: true,
          canStep,
        })
        if (muzzleDir && isShootStation) {
          ctx.state.muzzleEvadeDir = muzzleDir
          ctx.state.muzzleEvadeUntil = world.frame + MUZZLE_EVADE_LATCH_TICKS
        }
      }
    }
    if (muzzleDir) {
      ctx.state.muzzleEvadeAt = world.frame + cfg.huntEvadeMuzzleCd
      out.triggered = true
      out.dir = muzzleDir
      out.gate = 'force'
      out.holdTicks = cfg.huntEvadeMuzzleHold
      out.replan = false
      out.cancelFire = isShoot
      out.moveSrc = 'dodge'
      out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
      return
    }
  }
  if (!d || (urgentDefendReturn && baseLow)) return
  out.triggered = true
  out.dir = d
  out.gate = 'force'
  out.holdTicks = TURN_HOLD_TICKS
  out.replan = true
  out.cancelFire = isShoot
  out.moveSrc = baseMove.moveSrc === '' ? '' : baseMove.moveSrc
  out.reasonCode = SURVIVAL_REASON.EVADE
}

/** HUNT 热炮口袋逃生与出袋防回踩（原 `evadeProposal` 内联块原样提取，供冰面提前仲裁与非冰面原位置复用）。 */
function runHuntMuzzlePocket(
  out: MoveProposal,
  world: World,
  player: Tank,
  baseMove: BaseMove,
  ctx: SurvivalContext,
  canStep: (dir: Direction) => boolean,
  maxCellsOverride?: number,
  withIncomingBullets = false,
): void {
  const cfg = ctx.config
  const st = ctx.state
  const maxCells = maxCellsOverride ?? cfg.huntEvadeMuzzleCells
  // power 横向清出火线到 clearance 安全口袋（hard-s34-base-l2-t47 问题2）：
  // 旧口袋只要求 0 覆盖，x=173 仅擦边离开弹带，转向 snap 后马上又回到火线。
  // 守家期（DEFEND）保基地优先：power 专用 clear/hold 一律不启用，走回旧 P1′ 契约。
  const powerClearance = ctx.defendPeriod ? 0 : cfg.huntEvadeClearance
  const coverCount = muzzleCoverCountAt(world, player, player.x, player.y, maxCells)
  const powerCoverNow =
    powerClearance > 0 && powerLaneCoversAt(world, player, player.x, player.y, maxCells)
  if (
    st.muzzlePowerHold &&
    (powerClearance <= 0 ||
      !powerNearAheadAt(world, player, player.x, player.y, maxCells, powerClearance))
  ) {
    st.muzzlePowerHold = false
  }
  const powerThreat =
    st.muzzlePowerHold &&
    powerLaneThreatAt(world, player, player.x, player.y, maxCells, powerClearance)
  const pocketSafe = coverCount === 0 && !powerThreat
  let pocketDir: Direction | null = null
  if (st.muzzleEvadeDir !== null && world.frame <= st.muzzleEvadeUntil) {
    if (pocketSafe || !canStep(st.muzzleEvadeDir)) {
      st.muzzleEvadeDir = null
      st.muzzleEvadeUntil = -1
    } else {
      pocketDir = st.muzzleEvadeDir
    }
  } else {
    st.muzzleEvadeDir = null
    st.muzzleEvadeUntil = -1
  }
  if (
    pocketDir === null &&
    world.frame >= st.muzzleEvadeAt &&
    (hotMuzzleCoverCountAt(world, player, player.x, player.y, maxCells, cfg.huntEvadeMuzzleReady) >
      0 ||
      (withIncomingBullets && existingBulletWouldHitStay(world, player, 60)))
  ) {
    const cand = muzzlePocketEscapeDir(world, player, maxCells, 40, canStep, {
      powerClearancePx: powerCoverNow ? powerClearance : 0,
    })
    if (cand !== null) {
      pocketDir = cand
      st.muzzleEvadeDir = cand
      st.muzzleEvadeUntil = world.frame + MUZZLE_EVADE_LATCH_TICKS
      st.muzzlePowerHold = powerCoverNow
    }
  }
  if (pocketDir !== null) {
    st.muzzleEvadeAt = world.frame + cfg.huntEvadeMuzzleCd
    st.muzzleSafeUntil = world.frame + 45
    out.triggered = true
    out.dir = pocketDir
    out.gate = 'force'
    out.holdTicks = 0
    out.clearHeld = true
    out.replan = true
    out.cancelFire = false
    out.moveSrc = 'dodge'
    out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
    return
  }
  if (
    baseMove.dir !== null &&
    coverCount === 0 &&
    !existingBulletWouldHitStay(world, player, 20) &&
    ((world.frame <= st.muzzleSafeUntil &&
      (stepEntersHotMuzzle(world, player, baseMove.dir, maxCells, cfg.huntEvadeMuzzleReady, 20) ||
        existingBulletWouldHitStep(world, player, baseMove.dir, 20))) ||
      (st.muzzlePowerHold && stepEntersPowerLane(world, player, baseMove.dir, maxCells, 20)))
  ) {
    out.triggered = true
    out.dir = null
    out.gate = 'force'
    out.holdTicks = 0
    out.clearHeld = true
    out.replan = false
    out.cancelFire = false
    out.moveSrc = 'dodge'
    out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
  }
}

/** 守家站定对枪豁免：来袭弹来自对齐的单辆非 power 敌车、且不躲会打进环墙/基地，且冷却赶得及。 */
function defendDuelHold(world: World, player: Tank): boolean {
  const cover = alignedDuelShotEnemy(world, player)
  if (!cover) return false
  const bullets = world.bullets
  if (bullets.length === 0) return false
  const iv = player.nextFireInterval ?? 0
  const since = world.frame * TICK_MS - (player.lastFire ?? -9999)
  const readyTicks = iv > 0 && since < iv ? Math.ceil((iv - since) / TICK_MS) : 0
  const pCx = player.x + player.w / 2
  const pCy = player.y + player.h / 2
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    if (b.ownerId !== cover.id) continue
    if (!bulletAheadRingOrBase(world, b)) continue
    const v = DIR_VECTORS[b.dir]
    const bCx = b.x + BULLET / 2
    const bCy = b.y + BULLET / 2
    const fwd = v.dx === 0 ? (pCy - bCy) * v.dy : (pCx - bCx) * v.dx
    if (fwd <= 0) continue
    const speed = b.speed > 0.1 ? b.speed : 1
    const arrival = fwd / speed
    if (readyTicks <= arrival) return true
  }
  return false
}

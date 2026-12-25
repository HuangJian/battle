/**
 * survival/evade.ts — 横扫脱离弹道 + 枪口预判（priority 20，gate='force'）。
 * 只读 baseMove（采样动作/预判偏好方向均取 baseMove.dir，不读前层输出）。
 */
import { BULLET, TICK_MS, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isShielded, pixelMoveBlocked, stepStatus, tankCell } from '../core/grid'
import {
  alignedDuelShotEnemy,
  closeAlignedDuelEnemy,
  duelAlignDir,
  existingBulletWouldHitStay,
  evadeDir,
  facingSingleLaneCover,
  multiLaneEscapeDir,
  readyMuzzleDir,
  singleEnemyLaneCoverTank,
  singleNonPowerLaneCover,
  stepEntersMultiLaneHot,
} from '../predict/threat'
import { pickSafeEntryDir } from '../predict/safe-entry'
import { bulletAheadRingOrBase } from '../core/seal'
import { DIR_VECTORS } from '../../../utils/direction'
import { fireReady } from '../predict/aim'
import { turnWillCommit } from '../../../utils/turn-gate'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { GOAL_HUNT, GOAL_NAVIGATE, GOAL_SHOOT } from '../contracts/types'
import { planPlayerBulletIntercept } from '../core/bullet-intercept'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

/** 入口门只防「即将开火」的敌车：离下一次开火 > 该拍数视为冷线，不绕路。 */
const HUNT_ENTRY_HOT_TICKS = 24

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
  if (ctx.goalType !== GOAL_HUNT && !isShoot) return
  // 底行对枪落点模式（g36 0:08）：按落点切入时机对枪，不做横向脱离/躲枪口。
  if (ctx.landingDuel) return
  // 近距行列对齐且被敌车炮口压着（g36 0:17 用户口径）：优先开火对枪，而非横向脱离。
  if (!isShoot && closeAlignedDuelEnemy(world, player)) return
  const firingCommit = ctx.firing && !ctx.opfireFired
  if (ctx.turnFireDir || ctx.carveCell) return
  const canStep = (dir: Direction): boolean =>
    stepStatus(world, player, dir) === 'free' && turnWillCommit(world, player, dir)
  // 规则 4/5 只在站定（守位/到位）时改写走位：行进中仍由站位选择避开火线，
  // 避免每拍强制横移打断路线/开火节奏（A/B 实测全时触发掉胜率）。
  const atStance = ctx.standingAtGoal || baseMove.dir === null
  // g185 0:13（用户口径）：冰冻期剩余 ≥60 拍时敌人不能开火，不按敌人炮口朝向提前规避
  // （规则 4 对齐 / 规则 5 脱离 / 枪口预判都只看炮口朝向；冰面上再躲只会把射击节奏
  // 拧成上下抖动并烧掉转向冷却）；剩余 <60 拍仍保留预判以防解冻。
  const freezeFarFromThaw = world.freezeTimer >= 60 * TICK_MS
  // 规则 5：已进入 ≥2 个炮口覆盖 ⇒ 横向脱离（垂直于炮口轴线，优先减少覆盖数）。
  if (!ctx.defendPeriod && atStance && !freezeFarFromThaw) {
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
      const align = duelAlignDir(world, player, canStep)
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
  if (firingCommit && !isShoot) {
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
  if (!isShoot && ctx.defendPeriod && atStance && defendDuelHold(world, player)) return
  // 在飞弹横移躲避按真实像素步（2px + snap 垂直轴）判可走：只剩几像素就能清出弹带时
  // 不被 16px 整格 `stepStatus` 误杀；砖本身挡车，仍算物理阻挡。
  const evadeCanStep = (dir: Direction): boolean =>
    !pixelMoveBlocked(world, player, dir, 2) && turnWillCommit(world, player, dir)
  let d = evadeDir(world, player, {
    clearancePx: cfg.huntEvadeClearance,
    minTicks: cfg.huntEvadeMinTicks,
    canStep: evadeCanStep,
    noInward: true,
  })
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
  // 规则 4：单辆非 power 对枪时，不因「快开火」而提前横向躲开其炮口（已有的在飞弹仍会躲）。
  if (
    !d &&
    cfg.huntEvadeMuzzle &&
    !freezeFarFromThaw &&
    !(atStance && !isShoot && singleNonPowerLaneCover(world, player)) &&
    world.frame >= ctx.state.muzzleEvadeAt
  ) {
    d = readyMuzzleDir(world, player, {
      clearancePx: cfg.huntEvadeClearance,
      readyTicks: cfg.huntEvadeMuzzleReady,
      moveDir: baseMove.dir,
      moveMode: cfg.huntEvadeMuzzleMode,
      minCells: cfg.huntEvadeMuzzleMinDist,
      maxCells: cfg.huntEvadeMuzzleCells,
      canStep,
    })
    if (d) {
      ctx.state.muzzleEvadeAt = world.frame + cfg.huntEvadeMuzzleCd
      out.triggered = true
      out.dir = d
      out.gate = 'force'
      out.holdTicks = cfg.huntEvadeMuzzleHold
      out.replan = false
      out.cancelFire = isShoot
      out.moveSrc = 'dodge'
      out.reasonCode = SURVIVAL_REASON.MUZZLE_EVADE
      return
    }
  }
  if (!d) return
  out.triggered = true
  out.dir = d
  out.gate = 'force'
  out.holdTicks = TURN_HOLD_TICKS
  out.replan = true
  out.cancelFire = isShoot
  out.moveSrc = baseMove.moveSrc === '' ? '' : baseMove.moveSrc
  out.reasonCode = SURVIVAL_REASON.EVADE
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

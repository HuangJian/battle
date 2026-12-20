/**
 * survival/evade.ts — 横扫脱离弹道 + 枪口预判（priority 20，gate='force'）。
 * 只读 baseMove（采样动作/预判偏好方向均取 baseMove.dir，不读前层输出）。
 */
import { TICK_MS, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isShielded, stepStatus } from '../core/grid'
import {
  closeAlignedDuelEnemy,
  duelAlignDir,
  evadeDir,
  multiLaneEscapeDir,
  readyMuzzleDir,
  singleNonPowerLaneCover,
} from '../predict/threat'
import { fireReady } from '../predict/aim'
import { turnWillCommit } from '../../../utils/turn-gate'
import { TURN_HOLD_TICKS } from '../contracts/tuning'
import { GOAL_HUNT, GOAL_SHOOT } from '../contracts/types'
import { planPlayerBulletIntercept } from '../core/bullet-intercept'
import { type BaseMove, type MoveProposal, type SurvivalContext, SURVIVAL_REASON } from './proposal'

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
  const isShoot = ctx.goalType === GOAL_SHOOT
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
  if (firingCommit && !isShoot) return
  let d = evadeDir(world, player, {
    clearancePx: cfg.huntEvadeClearance,
    minTicks: cfg.huntEvadeMinTicks,
    canStep,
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

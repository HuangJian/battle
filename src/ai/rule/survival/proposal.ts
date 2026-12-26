/**
 * survival/proposal.ts — 绿色共享契约（类型/常量/proposal 池），避免 survival.ts ↔ layers 循环。
 */
import type { Direction } from '../../../constants'
import type { Cell } from '../../../utils/grid-search'

export type SurvivalSource =
  'base-seal' | 'evade' | 'ice-commit' | 'dodge' | 'base-intercept' | 'corner-overlap'
export type MoveSrc = '' | 'step' | 'align' | 'dodge' | 'force' | 'super' | 'drive'

export const SURVIVAL_PRIORITY: Readonly<Record<SurvivalSource, number>> = {
  'base-seal': 10,
  evade: 20,
  'ice-commit': 30,
  dodge: 40,
  'base-intercept': 45,
  'corner-overlap': 50,
}

export const SURVIVAL_ORDER: readonly SurvivalSource[] = [
  'base-seal',
  'evade',
  'ice-commit',
  'dodge',
  'base-intercept',
  'corner-overlap',
]

export const SURVIVAL_REASON = {
  SEAL_HOLD: 1,
  SEAL_STEP: 2,
  EVADE: 3,
  MUZZLE_EVADE: 4,
  DODGE_PERP: 5,
  DODGE_RETREAT: 6,
  ICE_COMMIT: 7,
  CORNER_OVERLAP: 8,
  CORNER_GATE_AWAY: 9,
  CORNER_GATE_STOP: 10,
  BASE_INTERCEPT_STEP: 11,
  BASE_INTERCEPT_HOLD: 12,
} as const

export interface MoveProposal {
  source: SurvivalSource
  triggered: boolean
  dir: Direction | null
  priority: number
  gate: 'hold' | 'force'
  holdTicks: number
  replan: boolean
  cancelFire: boolean
  moveSrc?: MoveSrc
  applyHoldGate?: boolean
  clearHeld?: boolean
  heldDir?: Direction | null
  reasonCode?: number
  reason?: string
}

export interface SurvivalDecision {
  moveDir: Direction | null
  source: SurvivalSource | 'base'
  moveSrc: MoveSrc
  heldDir: Direction | null
  heldTicks: number
  replan: boolean
  cancelFire: boolean
  gate: 'hold' | 'force' | 'base'
  holdTicks: number
  applyHoldGate: boolean
  clearHeld: boolean
  heldDirOverride?: Direction | null
  force?: boolean
  reasonCode?: number
  reason?: string
}

/** drive 只产出草稿 BaseMove，不调用 setMove/forceMove 写 heldDir/heldTicks。 */
export interface BaseMove {
  dir: Direction | null
  moveSrc: MoveSrc
  /** setMove 请求（需要执行器套 deferTurn + 方向保持闸） */
  applyHoldGate?: boolean
  /** drive 内 forceMove 请求（绕过保持闸，写 heldDir=dir, heldTicks=TURN_HOLD_TICKS） */
  force?: boolean
}

export interface SurvivalState {
  iceCommitDir: Direction | null
  iceCommitUntil: number
  muzzleEvadeAt: number
  /** 就绪枪口脱离 latch（SHOOT/hop）：按住的方向与截止拍；null = 无。 */
  muzzleEvadeDir: Direction | null
  muzzleEvadeUntil: number
  /** P1′：到达 0 覆盖口袋后阻止 drive 立刻走回热炮口弹带的截止拍（敌车开火即失效）。 */
  muzzleSafeUntil: number
  /** power 专用：P1′ 从 power 火线撤出后，保持等待它南下越过的护栏（越过/远离后清除）。 */
  muzzlePowerHold: boolean
  heldDir: Direction | null
  heldTicks: number
}

export function emptySurvivalState(): SurvivalState {
  return {
    iceCommitDir: null,
    iceCommitUntil: -1,
    muzzleEvadeAt: -1,
    muzzleEvadeDir: null,
    muzzleEvadeUntil: -1,
    muzzleSafeUntil: -1,
    muzzlePowerHold: false,
    heldDir: null,
    heldTicks: 0,
  }
}

export interface SurvivalConfig {
  /** 在飞直击基地弹拦截（缺省 true）：移入弹道 / 开枪对消 / 车身硬扛。 */
  baseIntercept: boolean
  baseSeal: boolean
  baseSealCells: number
  baseSealRing: number
  baseSealNear: number
  baseSealMaxRun: number
  huntEvade: boolean
  huntEvadeClearance: number
  huntEvadeMinTicks: number
  huntEvadeMuzzle: boolean
  huntEvadeMuzzleReady: number
  huntEvadeMuzzleCd: number
  huntEvadeMuzzleMode: 'any' | 'along' | 'stand'
  huntEvadeMuzzleMinDist: number
  huntEvadeMuzzleCells: number
  huntEvadeMuzzleHold: number
  huntIceCommit: boolean
  dodge: boolean
  baseFlatFace: number
  /** 允许 V3 SHOOT 在途 `stanceHop` NAVIGATE 走 SHOOT 同口径的 `evadeProposal` 闪避（缺省 false）。 */
  hopEvade?: boolean
}

export interface SurvivalContext {
  /** 子集执行：两条 !goalCell 早退跑 ['base-intercept', 'dodge']；缺省全层。 */
  stages?: readonly SurvivalSource[]
  firing: boolean
  opfireFired: boolean
  turnFireDir: Direction | null
  carveCell: Cell | null
  goalCell: Cell | null
  stanceCell: Cell | null
  goalType: number
  goalTargetKind: number
  /** 当前槽是 SHOOT V3 在途小挪（`NAVIGATE` + `stanceHop`）时置 true，供 `evadeProposal` 识别。 */
  stanceHop?: boolean
  standingAtGoal: boolean
  baseFallbackActive: boolean
  fenceActive: boolean
  /** 当前是否处于 DEFEND 目标集/守位阶段（规则 1/4/5 只在非 DEFEND 时改写走位）。 */
  defendPeriod?: boolean
  /** 底行对枪落点模式（g36 0:08）：不横向脱离/不躲枪口，按落点切入时机对枪。 */
  landingDuel?: boolean
  config: SurvivalConfig
  state: SurvivalState
}

export function resetProposalSlot(
  out: MoveProposal[],
  index: number,
  source: SurvivalSource,
): MoveProposal {
  const out2 = out[index] ?? {
    source,
    triggered: false,
    dir: null,
    priority: SURVIVAL_PRIORITY[source],
    gate: 'force',
    holdTicks: 0,
    replan: false,
    cancelFire: false,
  }
  out2.source = source
  out2.triggered = false
  out2.dir = null
  out2.priority = SURVIVAL_PRIORITY[source]
  out2.gate = source === 'base-seal' ? 'hold' : 'force'
  out2.holdTicks = 0
  out2.replan = false
  out2.cancelFire = false
  out2.moveSrc = undefined
  out2.applyHoldGate = false
  out2.clearHeld = false
  out2.heldDir = undefined
  out2.reasonCode = 0
  out2.reason = undefined
  out[index] = out2
  return out2
}

/** 纯投票：高 priority 胜（同分后定义者胜）；cancelFire 取所有 triggered 的 OR。 */
export function voteProposals(
  proposals: readonly MoveProposal[],
  baseMove: BaseMove,
  state: SurvivalState,
): SurvivalDecision {
  let cancelFire = false
  let winner: MoveProposal | null = null
  for (let i = 0; i < proposals.length; i++) {
    const p = proposals[i]!
    if (!p.triggered) continue
    if (p.cancelFire) cancelFire = true
    if (!winner || p.priority >= winner.priority) winner = p
  }
  if (!winner) {
    return {
      moveDir: baseMove.dir,
      source: 'base',
      moveSrc: baseMove.moveSrc,
      heldDir: state.heldDir,
      heldTicks: state.heldTicks,
      replan: false,
      cancelFire,
      gate: 'base',
      holdTicks: 0,
      applyHoldGate: baseMove.applyHoldGate === true,
      clearHeld: false,
      force: baseMove.force === true || baseMove.moveSrc === 'force',
    }
  }
  return {
    moveDir: winner.dir,
    source: winner.source,
    moveSrc: winner.moveSrc ?? baseMove.moveSrc,
    heldDir: state.heldDir,
    heldTicks: state.heldTicks,
    replan: winner.replan,
    cancelFire,
    gate: winner.gate,
    holdTicks: winner.holdTicks,
    applyHoldGate: winner.gate === 'hold' && winner.dir !== null,
    clearHeld: winner.clearHeld === true || (winner.gate === 'hold' && winner.dir === null),
    heldDirOverride: winner.heldDir,
    reasonCode: winner.reasonCode,
    reason: winner.reason,
  }
}

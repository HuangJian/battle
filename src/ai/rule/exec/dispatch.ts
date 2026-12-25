/**
 * dispatch.ts — 冰期执行器的调度层（Stage 1.2，`tests/nn/goal-dispatch.test.ts`）。
 *
 * 职责（与跑台 `tools/sim/human-replay/freeze-gap.ts` 同一份实现，跑台只做臂参数覆盖）：
 *   · 逐拍取 `planFreezeGoals` 的计划，**签名变了才重注入**（defend1 的 dispatch(tail) 教训：
 *     中途换人会把进度扔掉）；
 *   · 目标槽被弹空但目标还活着（unreachable/invalid）⇒ 记进 `skip` 集，下一次换下一个；
 *   · 顺路拾取（`plan.detour`，并行）与冷却期顺路捡（A/B，缺省关）。
 *
 * **相位切分**（2026-12-12 配对实测，`DECISIONS §2026-12-12-freeze-phase-split`）：
 * 冰期用固定优先级（`near`），解冻后用 `score`（A* 打击成本 + 密度/火线/道具折扣）。
 * 83/127 段两套语料：x121 472 杀 / 1,291 中 / 193 拾取（全程 near 458/1,259/187），
 * x185 720/1,986/293（全程 near 700/1,942/288）—— 解冻后 score 同时涨击杀与拾取。
 * 反向组合（冰期 score → 解冻 near）实测更差，见报告 §5.6。
 *
 * 状态（`lastSig` / `skip` / `injects`）**按模式各持一份**：冰期与解冻后互不继承，
 * 与配对口径一致（`n2s` 臂就是两个独立调度器；合并状态会改变读数）。
 */
import { GRID } from '../../../constants'
import type { World } from '../../../game/World'
import { fireReady } from '../predict/aim'
import type { GoalController } from './controller'
import { freezeCooldownItem, type FreezePolicyOptions } from '../goals/freeze-goals'
import { planGoals } from '../goals/goal-planner'
import { GOAL_HUNT } from '../contracts/types'

export type FreezeMode = NonNullable<FreezePolicyOptions['mode']>

export interface GoalDispatcherOptions {
  /** 传给 `planFreezeGoals` 的策略选项（模式由 `freezeMode` / `thawMode` 决定）。 */
  policy?: FreezePolicyOptions
  /** 冰期模式。缺省 = `policy.mode ?? 'near'`。 */
  freezeMode?: FreezeMode
  /** 解冻后模式。缺省 `'score'`；`null` = 不切（沿用冰期模式，旧臂复现用）。 */
  thawMode?: FreezeMode | null
  /** 冷却期沿火线顺路捡（缺省 false；实测中性偏负，只作 A/B）。 */
  cooldownDetour?: boolean
}

interface ModeState {
  lastSig: string
  lastPrimary: number | undefined
  skip: Set<number>
}

export class GoalDispatcher {
  /** 累计注入次数（诊断：异常升高 = 「选中 → A* 失败 → 弹槽 → 再选中」热循环）。 */
  injects = 0
  private readonly policy: FreezePolicyOptions
  private readonly freezeMode: FreezeMode
  private readonly thawMode: FreezeMode | null
  private readonly cooldownDetour: boolean
  private readonly states = new Map<FreezeMode, ModeState>()

  constructor(opts: GoalDispatcherOptions = {}) {
    this.policy = opts.policy ?? {}
    this.freezeMode = opts.freezeMode ?? opts.policy?.mode ?? 'near'
    this.thawMode = opts.thawMode === undefined ? 'score' : opts.thawMode
    this.cooldownDetour = opts.cooldownDetour === true
  }

  /** 本拍用哪个编排模式：冰期 → `freezeMode`；解冻 → `thawMode`（null ⇒ 沿用）。 */
  modeFor(world: World): FreezeMode {
    if (world.freezeTimer > 0 || this.thawMode === null) return this.freezeMode
    return this.thawMode
  }

  tick(ctl: GoalController, world: World): void {
    const mode = this.modeFor(world)
    const st = this.stateFor(mode)
    // 槽位被弹空但目标还活着 ⇒ 判不可达、记 skip，下一次换下一个（否则会反复选中同一辆）。
    const exhausted = ctl.activeIndex >= ctl.goalCount
    if (exhausted && st.lastPrimary !== undefined) {
      const id = st.lastPrimary
      const t = world.allTanks.find((x) => x.id === id)
      if (t && t.alive) st.skip.add(id)
      else st.skip.delete(id)
    }
    const plan = planGoals(
      world,
      {},
      {
        planner: 'singlePrimary',
        freezePolicy: { ...this.policy, mode, skipEnemyIds: st.skip },
        tank: ctl.selfTank(),
      },
    )
    const changed = plan.signature !== st.lastSig
    if (plan.goals.length === 0) {
      st.lastSig = plan.signature
      st.lastPrimary = undefined
      return
    }
    if (changed || exhausted) {
      ctl.setGoals(plan.goals)
      this.injects += 1
      st.lastSig = plan.signature
      st.lastPrimary = plan.goals[0]?.trackId
    }
    // 顺路拾取（并行）：没有在进行的顺路任务时才挂新的；捡到/消失后控制器自动清空。
    if (ctl.detourItem === null && plan.detour) {
      const n = GRID - 1
      ctl.setDetour(
        { col: plan.detour.cell % n, row: Math.floor(plan.detour.cell / n) },
        plan.detour.itemId,
      )
    }
    // 冷却期沿火线顺路捡（用户 2026-12-12）：缺省关（实测中性偏负：击杀 468→463、拾取 176→177；
    // 只在「朝向射线上 ≤4 格有道具」时触发，开火间隔 ≈1.2 格，够不到还能回来的道具）。
    if (
      this.cooldownDetour &&
      ctl.detourItem === null &&
      ctl.activeGoal?.type === GOAL_HUNT &&
      ctl.selfTank() &&
      !fireReady(world, ctl.selfTank()!)
    ) {
      const d = freezeCooldownItem(world, 4, ctl.selfTank())
      if (d) {
        const n = GRID - 1
        ctl.setDetour({ col: d.cell % n, row: Math.floor(d.cell / n) }, d.itemId)
      }
    }
  }

  private stateFor(mode: FreezeMode): ModeState {
    let st = this.states.get(mode)
    if (!st) {
      st = { lastSig: '', lastPrimary: undefined, skip: new Set<number>() }
      this.states.set(mode, st)
    }
    return st
  }
}

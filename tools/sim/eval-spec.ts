/**
 * eval-spec.ts — 评估「生效规格」指纹（postmortem P-A，2026-12-03）。
 *
 * 为什么需要：2026-12-03 一整天 700 局读数按 `nearest` 跑，而权重是 `defense` 训的
 * （54.29% vs 真值 75.43%）。错配不崩、只掉读数；行里只有 `targetMode` 且**仅 defense 才写**，
 * 于是「nearest 是因为没给 flag」与「nearest 是本来就要」在账上无法区分。
 *
 * 契约：
 *   · `evalSpecFingerprint` = **决定行为**的旋钮的规范化字符串（固定顺序、只列非缺省值）。
 *     权重身份**不进**指纹：一次 `--weights a --weights b` 是合法多臂，`wver` 已在行里；
 *     把 sha 掺进来会让多臂运行被误判成「跨口径混合」。
 *   · TS 是唯一实现；Python 只透传 manifest 里的字符串（不重算，避免两份算法漂移）。
 *   · 聚合器按指纹拒绝跨口径合并；缺键 = 旧行（legacy），不参与拒绝。
 */

export type EvalTargetMode = 'nearest' | 'defense'

/**
 * 消费 `targetMode` 的 policy。其余 policy 上该旋钮没有语义，不要求显式声明。
 * （`hier-option-residual` / `option-low` 复用同一 `HierOptionExecutor`。）
 */
export const TARGET_MODE_POLICIES: ReadonlySet<string> = new Set([
  'hier-option',
  'hier-option-residual',
  'option-low',
])

export function consumesTargetMode(policy: string): boolean {
  return TARGET_MODE_POLICIES.has(policy)
}

export interface EvalSpecKnobs {
  policy: string
  /** 仅对 `consumesTargetMode(policy)` 有语义；缺省按 nearest 归一（调用方已 fail-closed）。 */
  targetMode?: EvalTargetMode
  replanTicks?: number
  decisionEvents?: boolean
  decisionK?: number
  openingConnect?: boolean
  openingAll?: boolean
  openingMoveOnly?: boolean
  openingStuck?: number
  pressureGate?: number
  pressureWarmup?: number
  optionDelegate?: boolean
  forceSlotWhen?: string
  forceIntentWhen?: string
  oracleNoFilter?: boolean
  oracleFixedIntent?: string
  killTrace?: boolean
}

/** 数字的规范化：去掉浮点尾噪声，`0.30` 与 `0.3` 必须同指纹。 */
function num(v: number): string {
  return String(Number(v.toFixed(6)))
}

/**
 * 生效规格指纹（canonical string）。例：
 *   `policy=hier-option;tm=defense`
 *   `policy=hier-option;tm=nearest;replan=240;delegate=1`
 *   `policy=nn`
 *
 * 顺序固定在此处（改顺序 = 换指纹 = 历史行与未来行不可同账；需要改就升 `v2` 前缀）。
 */
export function evalSpecFingerprint(k: EvalSpecKnobs): string {
  const p: string[] = [`policy=${k.policy}`]
  if (consumesTargetMode(k.policy)) p.push(`tm=${k.targetMode ?? 'nearest'}`)
  if (k.replanTicks !== undefined && k.replanTicks > 0) p.push(`replan=${k.replanTicks}`)
  if (k.decisionEvents) p.push('de=1')
  if (k.decisionK !== undefined && k.decisionK !== 10) p.push(`k=${k.decisionK}`)
  if (k.openingConnect) p.push('opening=1')
  if (k.openingAll) p.push('openall=1')
  if (k.openingMoveOnly) p.push('openmove=1')
  if (k.openingStuck !== undefined && k.openingStuck > 0) p.push(`opstuck=${k.openingStuck}`)
  if (k.pressureGate !== undefined && k.pressureGate > 0) p.push(`pg=${num(k.pressureGate)}`)
  if (k.pressureWarmup !== undefined && k.pressureWarmup > 0) p.push(`pw=${k.pressureWarmup}`)
  if (k.optionDelegate) p.push('delegate=1')
  if (k.forceSlotWhen) p.push(`fs=${k.forceSlotWhen}`)
  if (k.forceIntentWhen) p.push(`fi=${k.forceIntentWhen}`)
  if (k.oracleNoFilter) p.push('of=1')
  if (k.oracleFixedIntent) p.push(`ofi=${k.oracleFixedIntent}`)
  if (k.killTrace) p.push('kt=1')
  return p.join(';')
}

/**
 * 课程 JSONC 的 `intent_target`（**只认显式键**）。
 *
 * 缺键返回 `undefined`（而不是缺省 nearest）：这正是 fail-closed 要区分的两件事 —
 * 「课程声明了 nearest」与「课程什么都没说」。旧课程/level-only 课程必须由调用方
 * 显式给 `--target-mode`，不能静默落回 nearest。
 */
export function courseIntentTarget(course: unknown): EvalTargetMode | undefined {
  if (!course || typeof course !== 'object') return undefined
  const v = (course as Record<string, unknown>).intent_target
  return v === 'defense' || v === 'nearest' ? v : undefined
}

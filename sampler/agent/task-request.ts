/**
 * 任务请求契约（W2a）：把 `/v1/task` 的 query 解析、纯 400 校验与 taskKey 配方
 * 从 `sampler-agent.ts` 的 handler 闭包里搬出来。
 *
 * 纪律：
 *  - 只搬运，不收紧：`mode`/`kind`/`policy` 保持 string；数值仍用 parseInt
 *    （`'12abc'` → 12）；`heartbeat` 非法值仍是 NaN（既有 bug，记录不修）。
 *  - 依赖权重表的两条 409（`wver not cached here` / `option weights not cached`）
 *    不在这里：parser 只收 URLSearchParams，409 仍由 handler 判定。
 *  - 400 文案逐字不变；为了保持「409 先于后段 400」的既有顺序，后段校验单独导出
 *    （`validateTaskRequestLate`），由 handler 在权重 409 之后调用。
 *  - taskKey 是跨端契约：提交端/轮询端各一个 mapper，字段必须复刻各端当前字节。
 */

import { createHash } from 'node:crypto'
import { DEFAULT_DECISION_K } from '../../src/nn/decision-gate'

/** P′-4c 集群 rollout：第二层（冻结 option 策略）的权重桶引用。 */
export interface OptionLayer {
  kind: string
  wver: string
}

/** `/v1/task` 的完整任务参数（字段与旧 handler 的局部变量一一对应）。 */
export interface TaskRequest {
  readonly iterId: string
  readonly wver: string
  readonly stage: number
  readonly seed: number
  readonly maxTicks: number
  readonly difficulty: string
  readonly mode: string
  readonly kind: string
  readonly policy: string
  readonly replan: number
  readonly replanTicks: number
  readonly heartbeat: number
  readonly goalCoarse: boolean
  readonly dodge: string
  readonly labelMode: string
  readonly wins: string
  readonly nearMiss: string
  readonly course: string
  readonly stageJson: string
  readonly livesOverride: string
  readonly playerLevel: string
  readonly courseFp: string
  readonly decisionEvents: boolean
  readonly decisionK: number
  readonly decisionKRaw: string | null
  readonly skipSteelOnlyShots: boolean
  readonly breakBricksOnPath: boolean
  readonly suppressUselessFire: boolean
  readonly suppressLeadMissFire: boolean
  readonly openingConnect: boolean
  readonly corpusFmt: 'full' | 'replay'
  readonly corpusFmtRaw: string | null
  /** `defense` 或 ''（非法值由 late 校验拒绝，不会进 runGame）。 */
  readonly targetMode: string
  readonly targetModeRaw: string | null
  /** option-low/eval-gate 的第二层权重；其它任务为 null。 */
  readonly optionLayer: OptionLayer | null
  readonly optionAlpha: number
  /** α 的原始 query 字节（键后缀用；缺席 = ''）。 */
  readonly optionAlphaRaw: string
}

/** taskKey 的 20 个组成部分；所有字段 required，新增开关必须同时改两处 mapper。 */
export interface TaskKeyParts {
  iterId: string
  mode: string
  kind: string
  stage: number
  seed: number
  sjHash: string
  courseFp: string
  de: string
  dk: string
  lm: string
  sso: string
  bbo: string
  suf: string
  slm: string
  oc: string
  cf: string
  tm: string
  ow: string
  oa: string
  rp: string
}

export type TaskQueryParse = { ok: true; request: TaskRequest } | { ok: false; error: string }

function jsonParseSafe(t: string): unknown {
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

function stageJsonHash(stageJson: string): string {
  return stageJson ? createHash('sha256').update(stageJson).digest('hex').slice(0, 16) : ''
}

/**
 * 解析 `/v1/task` query 并完成「权重 409 之前」的纯 400 校验。
 * 顺序与旧 handler 逐行一致；`validateTaskRequestLate` 负责 409 之后的后段。
 */
export function parseTaskQuery(sp: URLSearchParams): TaskQueryParse {
  const iterId = sp.get('iterId') ?? ''
  const wver = sp.get('wver') ?? ''
  const stage = parseInt(sp.get('stage') ?? '', 10)
  const seed = parseInt(sp.get('seed') ?? '', 10)
  const maxTicks = parseInt(sp.get('maxTicks') ?? '', 10)
  const difficulty = sp.get('difficulty') ?? 'hard'
  const mode = sp.get('mode') ?? 'rollout'
  const isEvalGate = mode === 'eval-gate'
  const isBcV6 = mode === 'bc-v6'
  const labelMode = sp.get('labelMode') ?? (isBcV6 ? 'argmax' : '')
  if (labelMode && !['argmax', 'sampled', 'greedy'].includes(labelMode))
    return { ok: false, error: `labelMode invalid: ${labelMode}` }
  if (isBcV6 && labelMode !== 'argmax' && labelMode !== 'sampled')
    return { ok: false, error: `labelMode invalid for bc-v6: ${labelMode}` }
  if (
    !iterId ||
    !wver ||
    !Number.isInteger(stage) ||
    !Number.isInteger(seed) ||
    !Number.isInteger(maxTicks)
  )
    return { ok: false, error: 'missing/invalid query params' }

  const kind = sp.get('kind') ?? 'rollout'
  const policy = sp.get('policy') ?? 'nn'
  const replan = parseInt(sp.get('replan') ?? '0', 10)
  const replanTicks = parseInt(sp.get('replanTicks') ?? '0', 10)
  if (replanTicks < 0 || replanTicks > 3600)
    return { ok: false, error: `replanTicks invalid: ${replanTicks}` }

  const wins = sp.get('wins') ?? '1'
  const nearMiss = sp.get('nearMissTimes') ?? '3'
  const course = sp.get('course') ?? ''
  const optionWver = sp.get('optionWver') ?? ''
  const optionKind = sp.get('optionKind') ?? 'option'
  const optionAlphaRaw = sp.get('optionAlpha')
  const optionAlpha = optionAlphaRaw === null ? 0.5 : Number(optionAlphaRaw)
  if (isEvalGate && !(Number.isFinite(optionAlpha) && optionAlpha >= 0 && optionAlpha <= 1))
    return { ok: false, error: `optionAlpha invalid: ${optionAlphaRaw}` }
  if (isEvalGate && kind !== 'eval') return { ok: false, error: 'eval-gate requires kind=eval' }
  if ((kind === 'option-low' || isEvalGate) && !optionWver)
    return { ok: false, error: `${mode} requires optionWver` }
  if (isEvalGate && optionKind !== 'option')
    return { ok: false, error: 'eval-gate requires optionKind=option' }
  if (kind === 'option-low' && !optionKind)
    return { ok: false, error: 'option-low requires optionKind' }

  const stageJson = sp.get('stageJson') ?? ''
  const livesOverride = sp.get('livesOverride') ?? ''
  const playerLevel = sp.get('playerLevel') ?? ''
  const courseFp = sp.get('courseFp') ?? ''
  const decisionEvents = sp.get('decisionEvents') === '1'
  const dkRaw = sp.get('decisionK')
  const decisionK = dkRaw === null ? DEFAULT_DECISION_K : Number.parseInt(dkRaw, 10)
  const skipSteelOnlyShots = sp.get('skipSteelOnlyShots') === '1'
  const breakBricksOnPath = sp.get('breakBricksOnPath') === '1'
  const suppressUselessFire = sp.get('suppressUselessFire') === '1'
  const suppressLeadMissFire = sp.get('suppressLeadMissFire') === '1'
  const openingConnect = sp.get('openingConnect') === '1'
  const tmRaw = sp.get('targetMode')
  const targetMode = tmRaw === 'defense' ? 'defense' : ''
  const cfRaw = sp.get('corpusFmt')
  const corpusFmt: 'full' | 'replay' = cfRaw === 'replay' ? 'replay' : 'full'

  return {
    ok: true,
    request: {
      iterId,
      wver,
      stage,
      seed,
      maxTicks,
      difficulty,
      mode,
      kind,
      policy,
      replan,
      replanTicks,
      heartbeat: parseInt(sp.get('heartbeat') ?? '240', 10),
      goalCoarse: sp.get('goalCoarse') === '1',
      dodge: sp.get('dodge') ?? '',
      labelMode,
      wins,
      nearMiss,
      course,
      stageJson,
      livesOverride,
      playerLevel,
      courseFp,
      decisionEvents,
      decisionK,
      decisionKRaw: dkRaw,
      skipSteelOnlyShots,
      breakBricksOnPath,
      suppressUselessFire,
      suppressLeadMissFire,
      openingConnect,
      corpusFmt,
      corpusFmtRaw: cfRaw,
      targetMode,
      targetModeRaw: tmRaw,
      optionLayer: optionWver ? { kind: optionKind, wver: optionWver } : null,
      optionAlpha,
      optionAlphaRaw: optionAlphaRaw ?? '',
    },
  }
}

/**
 * 权重 409 之后的后段纯 400 校验。顺序/文案与旧 handler 逐行一致。
 * 返回 null = 通过。
 */
export function validateTaskRequestLate(req: TaskRequest): string | null {
  if (!Number.isInteger(req.decisionK) || req.decisionK < 1)
    return `decisionK invalid: ${req.decisionKRaw}`
  if (req.targetModeRaw !== null && req.targetModeRaw !== 'defense')
    return `targetMode invalid: ${req.targetModeRaw}`
  if (
    req.targetMode &&
    !(
      (req.mode !== 'eval' && (req.kind === 'intent' || req.kind === 'option-low')) ||
      (req.mode === 'eval' && req.policy === 'hier-option')
    )
  )
    return 'targetMode=defense 只支持 mode=rollout & kind=intent|option-low（或 mode=eval & policy=hier-option）'
  if (req.corpusFmtRaw !== null && req.corpusFmtRaw !== 'full' && req.corpusFmtRaw !== 'replay')
    return `corpusFmt invalid: ${req.corpusFmtRaw}`
  if (
    req.corpusFmt === 'replay' &&
    (req.mode === 'eval' ||
      req.mode === 'eval-gate' ||
      req.mode === 'bc' ||
      req.mode === 'bc-v6' ||
      req.kind === 'goal')
  )
    return 'corpusFmt=replay 只支持 RL rollout（eval/BC/goal 强制 full）'
  if (req.suppressUselessFire && req.suppressLeadMissFire)
    return 'suppressUselessFire 与 suppressLeadMissFire 同机制，不得同时开启'
  if (req.stageJson && (req.stageJson.length > 16384 || !jsonParseSafe(req.stageJson)))
    return 'stageJson invalid/oversized'
  return null
}

/** 提交端 mapper：TaskRequest → taskKey 组件（每个字段复刻旧 `taskKey(...)` 实参）。 */
export function taskKeyPartsOf(req: TaskRequest): TaskKeyParts {
  return {
    iterId: req.iterId,
    mode: req.mode,
    kind: req.kind,
    stage: req.stage,
    seed: req.seed,
    sjHash: stageJsonHash(req.stageJson),
    courseFp: req.courseFp,
    de: req.decisionEvents ? 'de1' : '',
    dk: req.decisionK !== DEFAULT_DECISION_K ? String(req.decisionK) : '',
    lm: req.labelMode,
    sso: req.skipSteelOnlyShots ? '1' : '',
    bbo: req.breakBricksOnPath ? '1' : '',
    suf: req.suppressUselessFire ? '1' : '',
    slm: req.suppressLeadMissFire ? '1' : '',
    oc: req.openingConnect ? '1' : '',
    cf: req.corpusFmt === 'replay' ? 'replay' : '',
    tm: req.targetMode,
    ow: req.optionLayer?.wver ?? '',
    oa: req.optionAlphaRaw,
    rp: replanKey(req.replanTicks),
  }
}

/** 提交/轮询共用的 rp 键规范：parseInt 后只保留 >0 的十进制串（旧提交端语义）。 */
function replanKey(raw: number | string | null): string {
  const n = typeof raw === 'number' ? raw : parseInt(raw ?? '0', 10)
  return n > 0 ? String(n) : ''
}

/**
 * 轮询端 mapper：`/v1/result` query → taskKey 组件。
 *
 * `replanTicks` 与提交端共用 `replanKey()` 规范化（2026-12-07 修）：旧提交端已写
 * `rp120`，轮询若读原始 `0120` 会 404；规范化后两端同键，且旧任务键不变。
 * `optionAlpha` 仍保留原始字节（两端本来就一致）。
 */
export function pollTaskKeyParts(sp: URLSearchParams): TaskKeyParts {
  const dk = Number.parseInt(sp.get('decisionK') ?? '', 10)
  return {
    iterId: sp.get('iterId') ?? '',
    mode: sp.get('mode') ?? 'rollout',
    kind: sp.get('kind') ?? 'rollout',
    stage: parseInt(sp.get('stage') ?? '', 10),
    seed: parseInt(sp.get('seed') ?? '', 10),
    sjHash: sp.get('stageJsonHash') ?? '',
    courseFp: sp.get('courseFp') ?? '',
    de: sp.get('decisionEvents') === '1' ? 'de1' : '',
    dk: Number.isInteger(dk) && dk !== DEFAULT_DECISION_K ? String(dk) : '',
    lm: sp.get('labelMode') ?? '',
    sso: sp.get('skipSteelOnlyShots') === '1' ? '1' : '',
    bbo: sp.get('breakBricksOnPath') === '1' ? '1' : '',
    suf: sp.get('suppressUselessFire') === '1' ? '1' : '',
    slm: sp.get('suppressLeadMissFire') === '1' ? '1' : '',
    oc: sp.get('openingConnect') === '1' ? '1' : '',
    cf: sp.get('corpusFmt') === 'replay' ? 'replay' : '',
    tm: sp.get('targetMode') === 'defense' ? 'defense' : '',
    ow: sp.get('optionWver') ?? '',
    oa: sp.get('optionAlpha') ?? '',
    rp: replanKey(sp.get('replanTicks')),
  }
}

/** taskKey 纯函数：与旧 `taskKey(...)` 的键串逐字节一致。 */
export function taskKeyOf(p: TaskKeyParts): string {
  let base: string
  if (p.sjHash && p.courseFp)
    base = `${p.iterId}:${p.mode}:${p.kind}:${p.stage}:${p.seed}:${p.sjHash}:${p.courseFp.slice(0, 16)}`
  else if (p.sjHash) base = `${p.iterId}:${p.mode}:${p.kind}:${p.stage}:${p.seed}:${p.sjHash}`
  else if (p.courseFp)
    base = `${p.iterId}:${p.mode}:${p.kind}:${p.stage}:${p.seed}:c${p.courseFp.slice(0, 16)}`
  else base = `${p.iterId}:${p.mode}:${p.kind}:${p.stage}:${p.seed}`
  return `${base}${p.de ? ':de1' : ''}${p.dk ? `:k${p.dk}` : ''}${p.lm ? `:lm${p.lm}` : ''}${p.sso ? ':skipSteelShots' : ''}${p.bbo ? ':breakBricks' : ''}${p.suf ? ':suppressUselessFire' : ''}${p.slm ? ':suppressLeadMissFire' : ''}${p.oc ? ':hybridOpen' : ''}${p.cf ? ':cfr' : ''}${p.tm ? `:tm${p.tm}` : ''}${p.ow ? `:ow${p.ow.slice(0, 16)}` : ''}${p.oa ? `:oa${p.oa}` : ''}${p.rp ? `:rp${p.rp}` : ''}`
}

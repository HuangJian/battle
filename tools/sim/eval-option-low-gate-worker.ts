/**
 * eval-option-low-gate-worker.ts — P′-4c G1/G2 门：一局跑**两臂**（executor / option-low）。
 *
 * 每个 job 用同一 (stage, seed)：先 `hier-option`（执行器臂），再 `option-low`
 * （option 执行器 + 低层 head + 显式混合物 μ）。两臂各自 fresh World；God-AI RNG
 * 种子同源 ⇒ 配对可比。返回两条精简读数（门只需要 outcome/win/ticks/核心计数）。
 */
import { readFileSync } from 'node:fs'
import { decodeStageGrid, type StageJson } from '../../src/nn/config-stage'
import { runEvalOne } from './export-eval-game'

// 与主进程同规：两臂必须同一推理后端（见 eval-option-low-gate.ts 的同名说明）。
process.env.NN_NATIVE = '0'

export interface GateTask {
  id: number
  stageLocal: number
  /** 关卡文件里的 stage 对象（grid/forces/count；decodeStageGrid 直接吃对象）。 */
  stage: StageJson
  stageName: string
  seed: number
  difficulty: string
  maxTicks: number
  lives: number | null
  level: number | null
  optionWeightsPath: string
  lowWeightsPath: string
  alpha: number
  /** 诊断：低臂用 α=0 + 强制 v6 契约（归因 v6 vs head/采样）。 */
  forceV6: boolean
  /** 诊断（配合 forceV6）：hold=1 走 legacy 观测量，只留移动拍的 v6 开火门。 */
  holdNull: boolean
}

export interface ArmReadout {
  outcome: string
  win: boolean
  ticks: number
  kills: number
  enemyHits: number
  playerHits: number
  playerDamageTaken: number
  playerShots: number
  score: number
  /** option 线诊断（每槽承诺的 replan 窗口数；两臂策略层是否分叉）。 */
  slotWindows: number[]
}

export interface GateRow {
  id: number
  stageId: number
  stageName: string
  seed: number
  exec: ArmReadout
  low: ArmReadout
}

const textCache = new Map<string, string>()
function textOf(path: string): string {
  let t = textCache.get(path)
  if (t === undefined) {
    t = readFileSync(path, 'utf8')
    textCache.set(path, t)
  }
  return t
}

function arm(
  stage: ReturnType<typeof decodeStageGrid>,
  p: GateTask,
  policy: 'hier-option' | 'option-low',
  lowText: string,
): ArmReadout {
  const intentText = textOf(p.optionWeightsPath)
  const res = runEvalOne(
    0,
    stage,
    p.seed,
    p.difficulty,
    p.maxTicks,
    '',
    policy,
    intentText,
    '',
    0,
    0,
    p.lives,
    p.level,
    '',
    null,
    false,
    10, // DEFAULT_DECISION_K：两臂同值
    false,
    true,
    0,
    2,
    4,
    'defense',
    true,
    '',
    'residual',
    0.5,
    policy === 'option-low' ? lowText : '',
    p.alpha,
    p.forceV6,
    p.holdNull,
  )
  return {
    outcome: res.outcome,
    win: res.win,
    ticks: res.ticks,
    kills: res.kills,
    enemyHits: res.enemyHits,
    playerHits: res.playerHits,
    playerDamageTaken: res.playerDamageTaken,
    playerShots: res.playerShots,
    score: res.score,
    slotWindows: res.optionTelemetry?.slotWindows ?? [],
  }
}

self.onmessage = (ev: MessageEvent<GateTask>): void => {
  const p = ev.data
  try {
    const stage = decodeStageGrid(p.stage, 2000 + p.stageLocal, p.seed)
    const lowText = textOf(p.lowWeightsPath)
    const exec = arm(stage, p, 'hier-option', '')
    const low = arm(stage, p, 'option-low', lowText)
    const row: GateRow = {
      id: p.id,
      stageId: 2000 + p.stageLocal,
      stageName: p.stageName,
      seed: p.seed,
      exec,
      low,
    }
    self.postMessage(row)
  } catch (e) {
    const msg = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)
    self.postMessage({ id: p.id, error: msg })
  }
}

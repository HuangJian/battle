#!/usr/bin/env bun
/**
 * eval-course-ckpt-worker.ts — worker half of eval-course-ckpt.ts.
 *
 * Receives one chunk payload:
 *   {
 *     weightsPath: string        // nn-weights JSON (student/bc/god arch); '' for god
 *     label: string              // row tag (usually the weights file name, or 'god')
 *     policy: string             // EVAL_POLICIES 之一 — passed through to runEvalOne
 *     difficulty, maxTicks, lives, level,
 *     stages: Array<{ name: string; json: string }>,   // single-stage JSON payloads
 *     jobs: Array<{ id: number; stageLocal: number; seed: number }>
 *   }
 * and posts back { results: Row[] } once. Each job is a pure greedy
 * evaluation (fresh World, seeded RNG — AGENTS §2.2/§2.3) through
 * export-eval-game.runEvalOne, so parallel == serial. Stage JSON is decoded
 * per (stageLocal, seed) via decodeStageGrid (spawn_variants seed-hash).
 */
import { decodeStageGrid } from '../../src/nn/config-stage'
import { readFileSync } from 'fs'
import { runEvalOne, setRuleGoalOverride, setRuleExecOverride } from './export-eval-game'
import type { OptionTelemetry } from '../../src/nn/hier-option-executor'

export interface EvalJob {
  id: number
  stageLocal: number
  seed: number
}

export interface EvalCourseWorkerPayload {
  weightsPath: string
  label: string
  policy: string
  difficulty: string
  maxTicks: number
  lives: number
  level: number
  /** nn-goal 的外部目标源（god|heuristic）；其余 policy 忽略。 */
  goalSource?: string
  /** nn-goal 的 1b-posthoc 软偏置强度（正数）；缺省 = 1a 硬掩码。 */
  goalBias?: string
  /** Rule AI 目标层参数覆盖 JSON（--rule-goal-json 透传，跨 worker 显式传递不依赖 env）。 */
  ruleGoalJson?: string
  /** Rule AI 执行器参数覆盖 JSON（--rule-exec-json 透传，跨 worker 显式传递不依赖 env）。 */
  ruleExecJson?: string
  stages: Array<{ name: string; json: string }>
  jobs: EvalJob[]
}

/**
 * 本机常驻池的分片任务：在 payload 之上带一个 `id`（= 分片序号），worker 原样回带，
 * 让 `WorkerPool` 能按 id 重排结果（与 sim-pool 的 batch-local slot 同机制）。
 * 短命 chunk 路径（nn-goal）不传 id，行为逐字节不变。
 */
export interface EvalCourseChunkPayload extends EvalCourseWorkerPayload {
  id: number
}

export interface EvalCourseRow {
  label: string
  id: number
  stageId: number
  stageName: string
  seed: number
  /** 本局执行者（`node:<id>` / `local`）——参与度账的唯一依据（Python 侧逐单元也打）。
   *  本地 worker 路径不填（该路径没有节点语义）；分布式路径的行必有值。 */
  node?: string | null
  /** intent target 实验臂（2026-11-29）：只有 defense 行才有；旧行无键。 */
  targetMode?: 'nearest' | 'defense'
  /** option 线每局诊断（仅 policy=hier-option 的新报告；旧行无键）。 */
  optionTelemetry?: OptionTelemetry
  outcome: string
  win: boolean
  cleared: boolean
  ticks: number
  kills: number
  enemyHits: number
  playerHits: number
  playerDamageTaken: number
  playerShots: number
  powerUpsCollected: number
  /** 场上出现的道具总数（拾取率分母；缺席时报告列显示 —）。 */
  powerUpsSpawned?: number
  /** 玩家坦克被击毁次数（真实死亡事件计数，含 tank 道具加命后的额外命消耗）。 */
  playerDeaths?: number
  score: number
  /** metrics v8 危险暴露（可选：远端/旧 bundle 的行没有这些字段，汇总侧按缺省处理）。
   *  `dmgFirst600 === 0` 即「前 600 tick 零承伤」（plan §1 T2 的读数）。 */
  playerHpRatio?: number
  dangerTicks?: number
  threatTicks?: number
  dmgFirst600?: number
  /** metrics v9 命中方位 + 穿越税观测族（可选：远端/旧 bundle 的行没有这些字段）。
   *  与 rollout metrics 行同名同义（同一实现 `src/nn/hit-geometry.ts` / `danger-metrics.ts`）。 */
  backHits?: number
  sideHits?: number
  frontHitsExempt?: number
  farHits?: number
  geoFallback?: number
  onLaneTicks?: number
  onLaneExemptTicks?: number
  onLaneMoveTicks?: number
  onLaneHoldFireTicks?: number
  /** metrics v10 差距四族（可选：远端/旧 bundle 的行没有这些字段，汇总侧按 0 计）。
   *  与 rollout metrics 行同名同义（同一实现 `src/nn/danger-metrics.ts`）。 */
  stopTicks?: number
  /** 撞墙压制拍 / 存活拍（wallPress/千 的分子与分母；与 export-eval-game 同源）。 */
  wallPressTicks?: number
  aliveTicks?: number
  fireHeldTicks?: number
  nearEnemy4Ticks?: number
  damageBursts?: number
  maxDamage120?: number
  damageWhileLow?: number
  encl1Ticks?: number
  encl2Ticks?: number
  encl3pTicks?: number
  enclMax?: number
  /** aim-dodge-levers 8 列（可选：旧 bundle 的行缺席按 0 计）。 */
  aimHits?: number
  aimHitDistSum?: number
  aimBricks?: number
  aimIgnited?: number
  aimMisses?: number
  hurtWeight?: number
  enclWeightTicks?: number
  cornerWeightTicks?: number
  /** metrics v11（idx74–75；可选：mixed-version 窗口期旧 bundle 的行整键缺席，汇总侧走
   *  **known 计数**——缺席整局不入分母，不伪造 0）。 */
  nearSqSum?: number
  postHitLaneTicks?: number
  /** Phase 0 逐敌种画像（T3）：索引 = ENEMY_KIND_ORDER = [basic, fast, power, armor]。
   *  `exposureByKind` = 存活×接战 tick 积分（④ 的归一化分母）。 */
  hitsByKind: number[]
  killsByKind: number[]
  exposureByKind: number[]
  firstHitKind: string | null
  firstKillKind: string | null
  killOrder: string[]
  killerKinds: (string | null)[]
  /** 新纪元死刑通道（可选：旧 bundle 的行没有这些字段，读数方按缺席处理）。 */
  moveHist?: number[]
  decisions?: number
  idleTicks?: number
  stopRuns?: number[]
  /** EV 标定用（B3）：本局访问格数；旧行缺席即无。 */
  cellsVisited?: number
  /** 环内拦截（2026-11-22）：环半径（格）/ 进环次数 / 环内击杀 / 活着离开 / 终局仍在环内 /
   *  「进环→死亡」均值（无击杀 = -1）/ 环外击杀。旧 bundle 的行缺席 = 无信号。 */
  ringCells?: number
  ringIntruders?: number
  ringKills?: number
  ringEscaped?: number
  ringAlive?: number
  ringTtkMean?: number
  killsOuter?: number
  /** metrics v14（plan/o1-eval-metrics-remediation §6 S1）：与 rollout `METRICS` 同名的
   *  16 列。此前只在 eval 报告顶层 / Python 账本里，本行契约缺席。旧 bundle 的行缺席 =
   *  无信号（与 v8–v13 同约：不伪造 0）。`clearTick` 统一为 `-1` 哨兵。 */
  lives?: number
  baseAlive?: number
  baseWallTotal?: number
  baseWallIntact?: number
  basePressureSum?: number
  basePressureSamples?: number
  clearTick?: number
  enemyDist?: number
  killsBasic?: number
  killsFast?: number
  killsPower?: number
  killsArmor?: number
  hitsBasic?: number
  hitsFast?: number
  hitsPower?: number
  hitsArmor?: number
  /** metrics v13（切片 5）：`pickupDist` + 基地威胁四轴/成本流/发射累计。
   *  与 Python `eval_rows.eval_extra_fields` 同源同义；`pickupDist` 无读数 = -1 哨兵。 */
  pickupDist?: number
  thBreach?: number
  thBreachAimed?: number
  thDirect?: number
  thDirectAimed?: number
  thShotsAtBaseCum?: number
  thBulletsAtBase?: number
  thCostBreach?: number
  thCostBreachAimed?: number
  thCostDirect?: number
  thCostDirectAimed?: number
}

self.onmessage = (ev: MessageEvent<EvalCourseWorkerPayload & { id?: number }>): void => {
  const p = ev.data
  try {
    // nn-goal 的目标源/软偏置显式透传（不依赖 Worker env 继承语义）。
    if (p.goalSource) process.env.GOAL_SOURCE = p.goalSource
    if (p.goalBias) process.env.GOAL_BIAS = p.goalBias
    setRuleGoalOverride(p.ruleGoalJson ? JSON.parse(p.ruleGoalJson) : null)
    setRuleExecOverride(p.ruleExecJson ? JSON.parse(p.ruleExecJson) : null)
    // 统一 eval 入口的权重通道（2026-11-29）：同一份 --weights 快照按 policy 进
    // runEvalOne 的对应槽位——nn/nn-goal → NN 模型，intent-exec/hier-option →
    // intent 执行器，goal/goal-god → goal 执行器。god 无权重（导出的 else 分支
    // 不读文件，避免空路径触发 ENOENT）。与 sampler-agent 的 mode=eval 同口径。
    // god 与 rule 都是无权重规则系统（God AI / Rule AI）；其余 policy 都要权重快照。
    const needWeights = p.policy !== 'god' && p.policy !== 'rule' && p.policy !== ''
    const weightsText = needWeights ? readFileSync(p.weightsPath, 'utf8') : ''
    const intentWeightsText =
      p.policy === 'intent-exec' || p.policy === 'hier-option' ? weightsText : ''
    const goalWeightsText = p.policy === 'goal' || p.policy === 'goal-god' ? weightsText : ''
    const rows: EvalCourseRow[] = []
    for (const job of p.jobs) {
      const s = p.stages[job.stageLocal]
      const stageId = 2000 + job.stageLocal
      const stage = decodeStageGrid(s.json, stageId, job.seed)
      const res = runEvalOne(
        0,
        stage,
        job.seed,
        p.difficulty,
        p.maxTicks,
        weightsText,
        p.policy,
        intentWeightsText,
        goalWeightsText,
        0,
        0,
        p.lives,
        p.level,
      )
      rows.push({
        label: p.label,
        id: job.id,
        stageId,
        stageName: s.name,
        // 本路径就是本机 in-process 执行（nn-goal，无分布式）：来源自证。
        node: 'local',
        seed: job.seed,
        outcome: res.outcome,
        win: res.win,
        cleared: res.cleared,
        ticks: res.ticks,
        kills: res.kills,
        killsOuter: res.killsOuter,
        ringCells: res.ringCells,
        ringIntruders: res.ringIntruders,
        ringKills: res.ringKills,
        ringEscaped: res.ringEscaped,
        ringAlive: res.ringAlive,
        ringTtkMean: res.ringTtkMean,
        enemyHits: res.enemyHits,
        playerHits: res.playerHits,
        playerDamageTaken: res.playerDamageTaken,
        playerShots: res.playerShots,
        powerUpsCollected: res.powerUpsCollected,
        powerUpsSpawned: res.powerUpsSpawned,
        playerDeaths: res.playerDeaths,
        score: res.score,
        playerHpRatio: res.playerHpRatio,
        dangerTicks: res.dangerTicks,
        threatTicks: res.threatTicks,
        dmgFirst600: res.dmgFirst600,
        backHits: res.backHits,
        sideHits: res.sideHits,
        frontHitsExempt: res.frontHitsExempt,
        farHits: res.farHits,
        geoFallback: res.geoFallback,
        onLaneTicks: res.onLaneTicks,
        onLaneExemptTicks: res.onLaneExemptTicks,
        onLaneMoveTicks: res.onLaneMoveTicks,
        onLaneHoldFireTicks: res.onLaneHoldFireTicks,
        stopTicks: res.stopTicks,
        wallPressTicks: res.wallPressTicks,
        aliveTicks: res.aliveTicks,
        fireHeldTicks: res.fireHeldTicks,
        nearEnemy4Ticks: res.nearEnemy4Ticks,
        damageBursts: res.damageBursts,
        maxDamage120: res.maxDamage120,
        damageWhileLow: res.damageWhileLow,
        encl1Ticks: res.encl1Ticks,
        encl2Ticks: res.encl2Ticks,
        encl3pTicks: res.encl3pTicks,
        enclMax: res.enclMax,
        aimHits: res.aimHits,
        aimHitDistSum: res.aimHitDistSum,
        aimBricks: res.aimBricks,
        aimIgnited: res.aimIgnited,
        aimMisses: res.aimMisses,
        hurtWeight: res.hurtWeight,
        enclWeightTicks: res.enclWeightTicks,
        cornerWeightTicks: res.cornerWeightTicks,
        nearSqSum: res.nearSqSum,
        postHitLaneTicks: res.postHitLaneTicks,
        hitsByKind: res.hitsByKind,
        killsByKind: res.killsByKind,
        exposureByKind: res.exposureByKind,
        firstHitKind: res.firstHitKind,
        firstKillKind: res.firstKillKind,
        killOrder: res.killOrder,
        killerKinds: res.killerKinds,
        moveHist: res.moveHist,
        decisions: res.decisions,
        idleTicks: res.idleTicks,
        stopRuns: res.stopRuns,
        cellsVisited: res.cellsVisited,
        // metrics v14（plan/o1-eval-metrics-remediation §6 S1）：与 Python
        // `eval_rows.eval_extra_fields` 同源同义；`clearTick` 的 null 统一成 -1 哨兵
        // （值仍是**终局** tick，只能判 presence，不得当 first-clear 用）。
        lives: res.lives,
        baseAlive: res.baseAlive === undefined ? undefined : res.baseAlive ? 1 : 0,
        baseWallTotal: res.baseWallTotal,
        baseWallIntact: res.baseWallIntact,
        basePressureSum:
          res.basePressureMean === undefined || res.basePressureSamples === undefined
            ? undefined
            : res.basePressureMean * res.basePressureSamples,
        basePressureSamples: res.basePressureSamples,
        clearTick: res.clearTick === undefined ? undefined : (res.clearTick ?? -1),
        enemyDist: res.enemyDist,
        killsBasic: res.killsByKind[0],
        killsFast: res.killsByKind[1],
        killsPower: res.killsByKind[2],
        killsArmor: res.killsByKind[3],
        hitsBasic: res.hitsByKind[0],
        hitsFast: res.hitsByKind[1],
        hitsPower: res.hitsByKind[2],
        hitsArmor: res.hitsByKind[3],
        pickupDist: res.pickupDist,
        thBreach: res.thBreach,
        thBreachAimed: res.thBreachAimed,
        thDirect: res.thDirect,
        thDirectAimed: res.thDirectAimed,
        thShotsAtBaseCum: res.thShotsAtBaseCum,
        thBulletsAtBase: res.thBulletsAtBase,
        thCostBreach: res.thCostBreach,
        thCostBreachAimed: res.thCostBreachAimed,
        thCostDirect: res.thCostDirect,
        thCostDirectAimed: res.thCostDirectAimed,
      })
    }
    setRuleGoalOverride(null)
    setRuleExecOverride(null)
    self.postMessage({ results: rows, ...(p.id !== undefined ? { id: p.id } : {}) })
  } catch (e) {
    setRuleGoalOverride(null)
    setRuleExecOverride(null)
    self.postMessage({
      results: [],
      error: `${p.label}: ${(e as Error).message}`,
      ...(p.id !== undefined ? { id: p.id } : {}),
    })
  }
}

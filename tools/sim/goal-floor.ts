/**
 * goal-floor.ts — **P2 执行器地板**：确定性目标下的 goal completion 率（plan §5.3 步骤 3）。
 *
 * 口径（prereg 未定的部分先按这里记，别偷偷改）：
 *   · 目标 = **确定性采样**的可达空格/道具格（不来自 NN，也不来自 God）；不可达的目标单独计数，
 *     不进完成率分母（plan：「目标不可达率 <10%」是独立闸）。
 *   · 主判 = **goal completion**（目标格进入 2×2 足迹）；胜率/存活只记录、不判。
 *   · 面板 = `--stages` × `--seeds` × `--goals-per-stage`；默认 35×2×3 = 210 局。
 *   · 每局从真关卡起局（敌人在场、会开火），中间死亡照记录——v1 无躲弹，死亡数会偏高。
 *
 * 用法：
 *   bun tools/sim/goal-floor.ts --stages 35 --seeds 2 --out tmp/p2
 *   bun tools/sim/goal-floor.ts --policy-flat <weights.json> --stages 35 --seeds 2 \
 *     --policy-ticks 6000 --out tmp/p2-policy
 */
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { CELL, GRID } from '../../src/constants'
import { genId } from '../../src/game/World'
import {
  GoalController,
  GOAL_DEFEND,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  type GoalTokenLike,
} from '../../src/nn/goal-controller'
import { findPath } from '../../src/utils/pathfind'
import { isPassable } from '../../src/utils/grid-search'
import { ObsEncoder } from '../../src/nn/obs-encoder'
import { GOAL_SLOTS, matchKeyOf } from '../../src/nn/goal-set'
import { PolicyV6Input } from '../../src/nn/policy-v6-input'
import {
  createHitMeter,
  consumeHitEvents,
  hitsPer1kAliveTicks,
  meterAliveTick,
  mergeHitMeters,
  type HitMeter,
} from './hit-meter'

import type { Tank } from '../../src/types'
import { join as pathJoin } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const N = 25

/** canonical 序：DEFEND > PICKUP > SHOOT > HUNT > ATTACK > CARVE > NAVIGATE > HOLD（与 `goal-controller.ts` 同源）。 */
const CANON_RANK: Record<number, number> = { 1: 0, 3: 1, 7: 2, 8: 3, 2: 4, 4: 5, 5: 6, 6: 7 }
/** GoalController 的 type 名（直方图用；索引 = type 数值）。 */
const GOAL_TYPE_NAMES = [
  'NONE',
  'DEFEND',
  'ATTACK',
  'PICKUP',
  'CARVE',
  'NAVIGATE',
  'HOLD',
  'SHOOT',
  'HUNT',
]

interface PredictedGoal {
  type: number
  targetKind: number
  cell: number
  slot: number
  p: number
  rawType: string
}

/** S2 外部 goal token（4 槽；与 `p1d_predict_server.py::goal_tensors` 的请求契约一致）。 */
interface ExtGoalToken {
  /** 4 槽语料 v2 类号（0 空）。 */
  type: number[]
  /** 4×8 连续特征，行优先。 */
  feat: number[][]
  /** 4 槽 valid（0/1）。 */
  valid: number[]
}

/** 一个被注入过的目标与它的最终去向；`pending` = 局终时仍未结算（不计入完成率分子）。 */
type GoalStatus =
  'pending' | 'completed' | 'unreachable' | 'expired' | 'invalid' | 'targetGone' | 'superseded'

interface InjectedGoal extends PredictedGoal {
  status: GoalStatus
  /** 实体目标（ATTACK）：注入时命中的敌人 id 与格（用于漂移/身份读数）。 */
  enemyId: number | null
  enemyCell: number | null
  /** A1：`packMatchKey(tier, bonus, cell26)`；空间目标 / 槽指针指空 = undefined。 */
  matchKey?: number
  /** 目标持久化：模型这次没再给时，剩下的 TTL（拍）。只在决策点结算。 */
  ttlLeft?: number
}

interface PredictReport {
  injections: number
  setSizes: number[]
  injected: number
  completed: number
  unreachable: number
  expired: number
  superseded: number
  pending: number
  /** 与 §3b 单目标臂可直接比较的口径：第一次注入的首目标是否完成（到达/命中/击杀）。 */
  firstGoalCompleted: boolean
  /** 首目标按「目标」归因：被 30 拍重注入顶掉后，它的敌人后来被命中/击杀仍算。 */
  firstGoalHit: boolean
  firstGoalKilled: boolean
  fallbackRounds: number
  /** OOD 空场注入次数（obs ch7..16 全零；P1d 训练分布外 ⇒ 模型返回空集）。 */
  oodInjections: number
  slotInjected: number[]
  /** 控制器命中跟踪目标的次数（现阶段 SHOOT/HUNT 的完成判据；击杀另计）。 */
  hits: number
  slotCompleted: number[]
  /** 注入目标的 GoalController type 直方图（0..8；用来确认集合只含 gated 类型）。 */
  typeInjected: number[]
  /** 注入目标的 P1d 原始类名直方图（PICKUP/.../HUNT；确认没有 NAVIGATE/CARVE）。 */
  rawTypeInjected: Record<string, number>
  entityTargets: number
  entityDrift: number
  /** A1：实体目标正在被跟踪的总拍数。 */
  /** 槽指针指空（模型给的 slot 上没有敌人）：不入集合，不算失配也不算不可达。 */
  noTarget: number
  /** 持久化命中次数：一个未完成目标在模型新集合里缺席后又被保留一轮。 */
  persisted: number
  /** 持久化后仍在 TTL 内完成的目标数（= 持久化真正赚到的完成数）。 */
  ttlCompleted: number
  entityTicks: number
  /** A1：其中跟踪目标丢失（id 解析不到/已死）的拍数；HUNT 站位后不再拿驾驶格比距离。 */
  entityStaleTicks: number
  /** A1：valid=0 弹槽的目标数（敌人活着但认不出）。 */
  invalid: number
  /** A1：跟踪中的敌人已死/消失而作废的目标数（ATTACK 多半 = 已打死）。 */
  targetGone: number
  reanchors: number
  mismatches: number
  idSwitches: number
  /** 与上一集合「同一个目标」而续用的槽次（不算新目标、也不算被顶掉）。 */
  carried: number
  /** 不变式破坏次数（switches ≠ completed+expired+unreachable）；正常应恒为 0。 */
  statMismatch: number
  /** 退化诊断：被注入过的不同目标格数量（≤2 ⇒ 模型恒指同一处，读数作废）。 */
  uniqueCells: number[]
  /** 退化诊断：heat top1-top2 的均值（越小越像平厥）。 */
  heatMargins: number[]
}

interface EpisodeResult {
  stage: number
  seed: number
  goalCell: number
  completed: boolean
  ticks: number
  reason: 'complete' | 'timeout' | 'dead' | 'stageclear' | 'lose' | 'unreachable'
  livesLost: number
  unreachable: number
  predictedType?: number | null
  predDistMean?: number | null
  /** 本次 episode 注入过的不同目标格数（≤2 视为模型退化，completion 不可解读）。 */
  predUniqueCells?: number | null
  predict?: PredictReport
  /** G4：受击计量（跨复活累计；`hitsPer1k` = 每千存活拍受击率）。 */
  hitsTaken: number
  damageTaken: number
  aliveTicks: number
  hitsPer1k: number
}

function argNum(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v > 0 ? v : dflt
}

/** 确定性目标格：在 25×25 顶点里按步长扫，取前 `k` 个「从出生点可达」的空格。 */
/** P1d 预测臂：常驻 Python 预测服务（stdin/stdout JSONL，一次前向一拍）。 */
class Predictor {
  private readonly proc: ReturnType<typeof Bun.spawn>
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly decoder = new TextDecoder()
  private buf = ''
  /** 预测间隔（拍）= plan §3.3.5 的最小重规划间隔 δ（默认 30；`--predict-every` 可改）。 */
  readonly every: number
  /** 上一次下发的动作：head-split 权重的 switch 解码需要它（复制分支）。 */
  private lastAction: [number, number, number] | null = null

  constructor(weights: string, every: number) {
    this.every = Math.max(1, every)
    const root = process.cwd()
    const py =
      process.platform === 'win32'
        ? pathJoin(root, 'nn-training', '.venv', 'Scripts', 'python.exe')
        : pathJoin(root, 'nn-training', '.venv', 'bin', 'python')
    this.proc = Bun.spawn(
      [
        py,
        '-u',
        pathJoin(root, 'nn-training', 'probes', 'p1d_predict_server.py'),
        '--weights',
        weights,
      ],
      { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', windowsHide: true },
    )
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader()
  }

  private async nextLine(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf('\n')
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (line) return line
        continue
      }
      const { value, done } = await this.reader.read()
      if (done) throw new Error('predictor stdout 关闭')
      this.buf += this.decoder.decode(value as Uint8Array)
    }
  }

  /**
   * 返回**目标集合**（已由 Python 侧按 canonical 序排好）；模型前向在 Python 侧，TS 只编码观测。
   * `enemy_cells` 必须与 obs 敌槽 1..4 **同序**（像素中心距离升序、平局 id）—— 顺序错了
   * 实体指针就会指错敌人（2026-12-08 发现：之前用的是 `world.tanks` 原始顺序）。
   */
  /**
   * C9 扁手臂 / S2 goal_cond：直接要动作（move4 / fire3 / hold2），不经过目标层。
   * `goal` 只在 goal_cond 权重时传；flat 权重传了也会被 Python 侧忽略（架构由权重决定）。
   */
  async predictAction(
    encoder: ObsEncoder,
    goal?: ExtGoalToken | null,
  ): Promise<{
    move: number
    fire: number
    hold: number
    diag?: {
      type_probs?: number[]
      type_argmax?: number
      heat_cell?: number
      heat_margin?: number
      slot_probs?: number[]
    }
  }> {
    const f32 = (a: Float32Array): string =>
      Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64')
    const u8 = (a: Uint8Array): string => Buffer.from(a).toString('base64')
    const req: Record<string, unknown> = {
      mode: 'action',
      obs: u8(encoder.obs),
      scalars: f32(encoder.scalars),
      ent: f32(encoder.entities),
      mask: u8(encoder.entityMask),
      prev_action: this.lastAction ?? [0, 0, 0],
    }
    if (goal) {
      req.goal_type = goal.type
      req.goal_feat = goal.feat
      req.goal_valid = goal.valid
    }
    ;(this.proc.stdin as { write: (s: string) => void }).write(`${JSON.stringify(req)}\n`)
    const out = JSON.parse(await this.nextLine()) as {
      action?: { move: number; fire: number; hold: number; diag?: Record<string, unknown> }
      error?: string
    }
    if (out.error) throw new Error(`predictor: ${out.error}`)
    this.lastAction = [out.action!.move, out.action!.fire, out.action!.hold]
    return out.action!
  }

  async predict(
    encoder: ObsEncoder,
    world: World,
  ): Promise<{ goals: PredictedGoal[]; fallback: boolean; heatMargin: number; ood: boolean }> {
    const f32 = (a: Float32Array): string =>
      Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64')
    const u8 = (a: Uint8Array): string => Buffer.from(a).toString('base64')
    const enemyCells: number[][] = enemySlotList(world).map((t) => [
      Math.floor(t.x / CELL),
      Math.floor(t.y / CELL),
    ])
    ;(this.proc.stdin as { write: (s: string) => void }).write(
      `${JSON.stringify({
        obs: u8(encoder.obs),
        scalars: f32(encoder.scalars),
        ent: f32(encoder.entities),
        mask: u8(encoder.entityMask),
        enemy_cells: enemyCells,
      })}\n`,
    )
    const out = JSON.parse(await this.nextLine()) as {
      goals?: {
        type: number
        targetKind: number
        cell: number
        slot: number
        p: number
        raw_type: string
      }[]
      fallback?: boolean
      heat_margin?: number
      /** P1d 训练分布外的空场（obs ch7..16 全零）⇒ goals 必为空。 */
      ood?: boolean
      error?: string
    }
    if (out.error) throw new Error(`predictor: ${out.error}`)
    const goals: PredictedGoal[] = (out.goals ?? []).map((g) => ({
      type: g.type,
      targetKind: g.targetKind,
      cell: g.cell,
      slot: g.slot,
      p: g.p,
      rawType: g.raw_type,
    }))
    return {
      goals: normalizeGoals(goals),
      fallback: out.fallback === true,
      heatMargin: out.heat_margin ?? 0,
      ood: out.ood === true,
    }
  }

  close(): void {
    try {
      ;(this.proc.stdin as { end: () => void }).end()
      this.proc.kill()
    } catch {
      /* 退出时无副作用 */
    }
  }
}

/** 与 obs 敌槽 1..4 同序的存活敌人（像素中心距离升序、平局 id）；最多 4 个。 */
/** 方向 → (dc, dr) */
const DIR_DELTA: Record<string, [number, number]> = {
  up: [0, -1],
  down: [0, 1],
  left: [-1, 0],
  right: [1, 0],
}

/** 该格是否可凿（砖墙；钢/水/基地都不动）。 */
function isBrickCell(world: World, col: number, row: number): boolean {
  const tile = world.tileMap.get(col, row)
  return tile === 'brick'
}

/** S1 归一化分母：该关从出生点出发、**不凿砖**能到达的 2×2 空格数。 */
function countReachableNoCarve(stage: number): number {
  const world = new World()
  world.rng.reseed(1)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? 3
  world.loadStageData(STAGES[stage]!, stage)
  const p = world.player
  const spawn = p ? { col: (p.x / CELL) | 0, row: (p.y / CELL) | 0 } : { col: 8, row: 24 }
  let n = 0
  for (let r = 0; r < N; r++) {
    for (let c = 0; c < N; c++) {
      if (!isPassable(world.tileMap, c, r, false)) continue
      if (findPath(world.tileMap, spawn, { col: c, row: r }, { breakBrick: false })) n++
    }
  }
  return n
}

/** S1：场上砖块数（carve 产出的粗代理；局末相对局初的减少量）。 */
function countBricks(world: World): number {
  let n = 0
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) {
      if (world.tileMap.get(c, r) === 'brick') n++
    }
  }
  return n
}

/**
 * 规则解码层（2026-12-09，plan §5.3.5 路线①）：给 BC 输出加三条"该干什么"的规则。
 *
 * 为什么需要：纯 BC 在自身状态上只开火 8.9%（人类 48.1%），而凿墙=hold+fire ⇒ 永远凿不开墙、
 * 走不出被围区域（覆盖 40 格）。目标通道缺失时，用规则补"这一格该干什么"。
 *
 * 优先级：同轴敌人（瞄准打）> 正前砖墙（凿墙）> 前进（模型给的 move，模型想 hold 时按当前朝向推）。
 */
function applyRules(
  world: World,
  act: { move: number; fire: number; hold: number; diag?: Record<string, unknown> },
  /** `full` = ①同轴敌 + ②正前砖 + ③寻路；`nav` = 只 ③寻路（复现旧 rulesnav 臂）。 */
  mode: 'full' | 'nav' = 'full',
): { move: number; fire: number; hold: number; diag?: Record<string, unknown> } {
  const p = world.player
  if (!p) return act
  const col = (p.x / CELL) | 0
  const row = (p.y / CELL) | 0

  const enemies = world.allTanks.filter(
    (tk) => tk.alive && tk.allegiance === 'enemy' && tk.spawnTimer <= 0,
  )
  if (mode === 'full') {
    // ① 同轴敌人（12 格内、同一行/列）⇒ 转向它 + 开火
    for (const e of enemies) {
      const ec = (e.x / CELL) | 0
      const er = (e.y / CELL) | 0
      if (ec === col && Math.abs(er - row) <= 12) {
        const dir = er < row ? 0 : 2
        return { move: dir, fire: 2, hold: 1, diag: act.diag }
      }
      if (er === row && Math.abs(ec - col) <= 12) {
        const dir = ec < col ? 1 : 3
        return { move: dir, fire: 2, hold: 1, diag: act.diag }
      }
    }

    // ② 正前是砖墙 ⇒ 原地凿（hold + fire）
    const cur = String(p.dir ?? 'up')
    const d = DIR_DELTA[cur] ?? [0, -1]
    if (isBrickCell(world, col + d[0], row + d[1])) {
      return { move: act.move, fire: 2, hold: 1, diag: act.diag }
    }
  }

  // ③ 导航：用现成 findPath（允许破砖）走向最近敌人；下一格是砖就原地凿
  const DIR_INDEX: Record<string, number> = { up: 0, left: 1, down: 2, right: 3 }
  if (enemies.length) {
    let best = enemies[0]!
    let bestD = Number.POSITIVE_INFINITY
    for (const e of enemies) {
      const ec = (e.x / CELL) | 0
      const er = (e.y / CELL) | 0
      const d = Math.abs(ec - col) + Math.abs(er - row)
      if (d < bestD) {
        bestD = d
        best = e
      }
    }
    const path = findPath(
      world.tileMap,
      { col, row },
      { col: (best.x / CELL) | 0, row: (best.y / CELL) | 0 },
      {
        breakBrick: true,
      },
    )
    const step = path && path.length ? path[0]! : null
    if (step) {
      const d = DIR_DELTA[step] ?? [0, 0]
      const tile = world.tileMap.get(col + d[0], row + d[1])
      if (tile === 'brick') {
        return { move: DIR_INDEX[step] ?? act.move, fire: 2, hold: 1, diag: act.diag }
      }
      return { move: DIR_INDEX[step] ?? act.move, fire: 0, hold: 0, diag: act.diag }
    }
  }

  // ④ 兜底：前进（模型想 hold 时也往前推）
  return { ...act, hold: 0 }
}

function enemySlotList(world: World): Tank[] {
  const p = world.player
  const out: Tank[] = []
  if (!p) return out
  const px = p.x + p.w / 2
  const py = p.y + p.h / 2
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    out.push(t)
  }
  out.sort((a, b) => {
    const ax = a.x + a.w / 2 - px
    const ay = a.y + a.h / 2 - py
    const bx = b.x + b.w / 2 - px
    const by = b.y + b.h / 2 - py
    return ax * ax + ay * ay - (bx * bx + by * by) || a.id - b.id
  })
  return out.slice(0, 4)
}

/**
 * C8 复合误差诊断的污染规格（`--c8 <kind> --c8-arg N`）。
 * 只污染注入副本，成功标准始终是「到达原正确格」。
 */
function c8Spec(argv: string[]): { kind: string; arg: number } | null {
  const i = argv.indexOf('--c8')
  if (i < 0) return null
  const kind = argv[i + 1] ?? ''
  if (!['shift', 'type', 'empty', 'deadline'].includes(kind)) return null
  return { kind, arg: Math.max(0, Math.floor(argNum(argv, '--c8-arg', 0))) }
}

/** policy 面板的规则模式（`--policy-rules` 全规则 / `--policy-rules-nav` 只导航）。 */
function policyRulesMode(argv: string[]): 'none' | 'full' | 'nav' {
  if (argv.includes('--policy-rules')) return 'full'
  if (argv.includes('--policy-rules-nav')) return 'nav'
  return 'none'
}

/** 集合规范化：canonical 序（稳定）+ 截前 4 个（`GOAL_SLOTS`），与控制器内部排序逐字一致。 */
function normalizeGoals(goals: PredictedGoal[]): PredictedGoal[] {
  const rank = (t: number): number => CANON_RANK[t] ?? 9
  return goals
    .slice()
    .sort((a, b) => rank(a.type) - rank(b.type))
    .slice(0, 4)
}

function predictDegenerate(uniquePerEpisode: number[], marginMean: number | null): boolean {
  // 空集（OOD 空场 / 模型明确不给目标）不是「退化」：没有目标就没有格子可数。
  // OOD 单独由 `oodInjections` 报；这里只判「给过目标但目标格几乎不变」。
  const withGoals = uniquePerEpisode.filter((n) => n > 0)
  if (withGoals.length === 0) return false
  const maxUnique = Math.max(...withGoals)
  return maxUnique <= 2 || (marginMean !== null && marginMean < 0.5)
}

function pickGoals(
  world: World,
  spawn: { col: number; row: number },
  k: number,
  noCarveGoals: boolean,
): number[] {
  const out: number[] = []
  for (let i = 0; i < N * N && out.length < k; i++) {
    // 只取**远离边界**的格：坦克是 2×2 足迹，贴 row/col 0 或 25 的格它根本摆不下
    // （`isPassable` 只看地形，不看「从哪边进得来」）。实测：采到 (0,0) 会让整局面
    // 原地振荡到超时——那不是执行器的问题，是目标采样的问题。
    const col = 2 + ((i * 7) % (N - 5))
    const row = 2 + ((i * 11) % (N - 6))
    // 目标必须是**坦克站得下的格**（2×2 足迹全空；不借 breakBrick，否则会采到
    // 只能凿进去、却站不进去的角落）。
    if (!isPassable(world.tileMap, col, row, false)) continue
    const path = findPath(world.tileMap, spawn, { col, row }, { breakBrick: !noCarveGoals })
    if (!path) continue
    const dist = Math.abs(col - spawn.col) + Math.abs(row - spawn.row)
    // plan §5.3 的 oracle 口径是「短前瞻」：目标在 6..12 格内，不是半张图。
    if (dist < 6 || dist > 12) continue
    out.push(row * N + col)
  }
  return out
}

async function runEpisode(
  stage: number,
  seed: number,
  goalCell: number,
  ticks: number,
  withEnemies: boolean,
  pickupGoals: boolean,
  predictor: Predictor | null,
): Promise<EpisodeResult> {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? 3
  world.loadStageData(STAGES[stage]!, stage)
  if (!withEnemies) {
    // oracle 口径（plan §5.3 步骤 3）：只测「执行器能不能把目标做完」，把战斗拿掉。
    // 带敌人的臂留给「躲弹缺失」单独一轮——否则死亡重生会把进度清零，读数变成
    // 「没有躲弹层」的同义反复，而不是执行器地板。
    world.spawnQueue = []
    world.tanks = []
    world.enemiesSpawned = 0
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
  }

  // 拾取臂：把道具放到目标格，主判改为「道具真的被吃掉」。
  let pickupId = -1
  if (pickupGoals) {
    pickupId = genId()
    const gc = goalCell % N
    const gr = (goalCell / N) | 0
    world.addPowerUp({
      id: pickupId,
      type: 'star',
      x: gc * CELL,
      y: gr * CELL,
      w: CELL,
      h: CELL,
      alive: true,
      blinkTimer: 0,
      lifeTimer: 0, // 这是「已存活毫秒」；写 1e9 会让引擎首拍就判超时消失（假阳性）
    })
  }
  // A/B 开关：`--no-a1` 关掉实体重锚（目标格冻结在注入时那一刻 = 旧行为）。
  const noA1 = process.argv.includes('--no-a1')
  // G1 配对零点：`--no-dodge` 关掉保命层（Stage 0 探针的「无 dodge」臂）。
  const noDodge = process.argv.includes('--no-dodge')
  // **C8 复合误差诊断**：对 oracle 目标做可控污染，主判仍是「到达原正确格」。
  //   shift  偏格：目标格向右移 N 格（越界则向左）
  //   type   换类：目标类型换成 --c8-arg（1=DEFEND / 4=CARVE）
  //   empty  空集：模型什么都不输出 ⇒ 执行器 HOLD
  //   deadline 过期：注入后 remainingTicks=N 拍就弹槽
  const c8 = c8Spec(process.argv.slice(2))
  // 目标持久化 TTL（0 = 旧行为）；只在预测臂有意义。
  const goalTtl = Math.max(0, Math.floor(argNum(process.argv.slice(2), '--goal-ttl', 0)))
  const goalTtlTail = process.argv.includes('--goal-ttl-tail')
  const controller = new GoalController(world, {
    replanEvery: 30,
    a1: !noA1,
    dodge: !noDodge,
  })
  const sim = new Simulation(world, controller)
  const baseType = pickupGoals ? GOAL_PICKUP : GOAL_NAVIGATE
  /** 原正确的目标集（oracle）；C8 只污染注入副本，主判仍用它。 */
  const goals: GoalTokenLike[] = [{ type: baseType, targetKind: 1, cell: goalCell }]
  const injectGoals: GoalTokenLike[] = (() => {
    if (!c8) return goals
    if (c8.kind === 'empty') return []
    if (c8.kind === 'type') return [{ ...goals[0]!, type: c8.arg || GOAL_DEFEND }]
    if (c8.kind === 'shift') {
      const col = goalCell % N
      const row = (goalCell / N) | 0
      const nc = col + c8.arg <= N - 1 ? col + c8.arg : Math.max(0, col - c8.arg)
      return [{ ...goals[0]!, cell: row * N + nc }]
    }
    return goals // deadline：格子不变，只改存活预算
  })()
  // 预测臂不用采样目标：第一拍就用预测集合，避免头 30 拍追一个无关的随机格。
  if (!predictor) controller.setGoals(injectGoals, c8?.kind === 'deadline' ? c8.arg : 0)

  const debug = process.argv.includes('--debug')
  const encoder = new ObsEncoder()
  const predDists: number[] = []
  const predictReport: PredictReport | null = predictor
    ? {
        injections: 0,
        setSizes: [],
        injected: 0,
        completed: 0,
        unreachable: 0,
        expired: 0,
        superseded: 0,
        pending: 0,
        firstGoalCompleted: false,
        firstGoalHit: false,
        firstGoalKilled: false,
        fallbackRounds: 0,
        oodInjections: 0,
        slotInjected: [0, 0, 0, 0],
        hits: 0,
        slotCompleted: [0, 0, 0, 0],
        typeInjected: [0, 0, 0, 0, 0, 0, 0, 0, 0],
        rawTypeInjected: {},
        entityTargets: 0,
        entityDrift: 0,
        noTarget: 0,
        persisted: 0,
        ttlCompleted: 0,
        entityTicks: 0,
        entityStaleTicks: 0,
        invalid: 0,
        targetGone: 0,
        reanchors: 0,
        mismatches: 0,
        idSwitches: 0,
        carried: 0,
        statMismatch: 0,
        uniqueCells: [],
        heatMargins: [],
      }
    : null
  /** 当前注入的集合（canonical 排序后，下标与控制器内部一致）。 */
  let curGoals: InjectedGoal[] = []
  /** 第一次注入的首目标：判「与 §3b 单目标口径可比的首目标完成率」。 */
  let firstGoal: InjectedGoal | null = null
  /** 首目标按目标归因（30 拍重注入后仍能判断它后来有没有被命中/击杀）。 */
  let firstGoalEnemyId: number | null = null
  let firstGoalHp0 = 0
  let firstGoalHit = false
  let firstGoalKilled = false
  /** 统计快照：把相对快照的弹槽增量归到具体目标上。 */
  let snapStats = {
    switches: 0,
    completed: 0,
    expired: 0,
    unreachable: 0,
    invalid: 0,
    targetGone: 0,
  }
  let snapIndex = 0
  let predictedFirstType: number | null = null

  /** 实体目标漂移 proxy：注入时的敌人 id 是否还能在原格 ±2 内解析到（只量不锚）。 */
  const checkDrift = (g: InjectedGoal): void => {
    if (!predictReport || g.targetKind !== 2 || g.enemyId === null || g.enemyCell === null) return
    predictReport.entityTargets += 1
    const enemy = world.allTanks.find((tk) => tk.id === g.enemyId)
    if (!enemy || !enemy.alive) {
      predictReport.entityDrift += 1
      return
    }
    const dc = Math.abs(((enemy.x / CELL) | 0) - (g.enemyCell % N))
    const dr = Math.abs(((enemy.y / CELL) | 0) - ((g.enemyCell / N) | 0))
    if (dc + dr > 2) predictReport.entityDrift += 1
  }

  const settle = (g: InjectedGoal, status: GoalStatus): void => {
    if (g.status !== 'pending') return
    g.status = status
    if (!predictReport) return
    if (status === 'completed') {
      predictReport.completed += 1
      if (g.ttlLeft !== undefined) predictReport.ttlCompleted += 1
      const idx = curGoals.indexOf(g)
      if (idx >= 0 && idx < 4) predictReport.slotCompleted[idx] += 1
    } else if (status === 'unreachable') predictReport.unreachable += 1
    else if (status === 'expired') predictReport.expired += 1
    else if (status === 'invalid') predictReport.invalid += 1
    else if (status === 'targetGone') predictReport.targetGone += 1
    else if (status === 'superseded') predictReport.superseded += 1
    checkDrift(g)
  }

  /** 把控制器自上次快照以来弹的槽逐个归因（不变式：switches = completed + expired + unreachable）。 */
  const reconcile = (): void => {
    if (!predictReport) return
    const dS = controller.stats.switches - snapStats.switches
    const dC = controller.stats.completed - snapStats.completed
    const dE = controller.stats.expired - snapStats.expired
    const dU = controller.stats.unreachable - snapStats.unreachable
    const dI = controller.stats.invalid - snapStats.invalid
    const dG = controller.stats.targetGone - snapStats.targetGone
    if (dS !== dC + dE + dU + dI + dG) predictReport.statMismatch += 1
    let c = dC
    let e = dE
    let i0 = dI
    let g0 = dG
    for (let i = 0; i < dS; i++) {
      const status: GoalStatus =
        c > 0
          ? 'completed'
          : e > 0
            ? 'expired'
            : i0 > 0
              ? 'invalid'
              : g0 > 0
                ? 'targetGone'
                : 'unreachable'
      if (status === 'completed') c -= 1
      else if (status === 'expired') e -= 1
      else if (status === 'invalid') i0 -= 1
      else if (status === 'targetGone') g0 -= 1
      const g = curGoals[snapIndex + i]
      if (g) settle(g, status)
    }
    snapStats = {
      switches: controller.stats.switches,
      completed: controller.stats.completed,
      expired: controller.stats.expired,
      unreachable: controller.stats.unreachable,
      invalid: controller.stats.invalid,
      targetGone: controller.stats.targetGone,
    }
    snapIndex = controller.activeIndex
  }

  const lives0 = world.lives
  const gc = goalCell % N
  const gr = (goalCell / N) | 0
  let reason: EpisodeResult['reason'] = 'timeout'
  const meter: HitMeter = createHitMeter()
  let t = 0
  for (; t < ticks; t++) {
    meterAliveTick(world, meter)
    sim.tick()
    controller.endFrame()
    consumeHitEvents(world, meter)
    // 首目标按「目标」归因：被重注入顶掉后，它的敌人后来被命中/击杀仍算首目标命中。
    if (firstGoalEnemyId !== null && !firstGoalHit) {
      const e = world.allTanks.find((tk) => tk.id === firstGoalEnemyId)
      if (!e || !e.alive) {
        firstGoalHit = true
        firstGoalKilled = true
      } else if (e.hp < firstGoalHp0) {
        firstGoalHit = true
      }
    }
    if (predictor && predictReport && t % predictor.every === 0) {
      reconcile()
      encoder.encode(world)
      const out = await predictor.predict(encoder, world)
      const pl = world.player!
      const slotList = enemySlotList(world)
      // **同一目标续用**：模型下一拍还预测同一个 (type/kind/cell/slot) 时，沿用同一目标对象——
      // 否则每 30 拍重注入会把「还没走到的目标」反复记成被顶掉，完成永远记不上（口径 bug，不是执行器问题）。
      const prevPending = curGoals.filter((g) => g.status === 'pending')
      const used = new Set<InjectedGoal>()
      curGoals = out.goals
        .map((g): InjectedGoal | null => {
          const target = g.targetKind === 2 ? slotList[g.slot - 1] : undefined
          if (g.targetKind === 2 && !target) {
            // 指向不存在的敌槽：执行器无法执行、也无法计完成/失配。单独记账后不入集合。
            predictReport.noTarget += 1
            return null
          }
          const enemyId = target ? target.id : null
          // 续用判据：空间目标按格；实体目标按「同一个敌人 id」（敌人的格会动，不能拿格比）。
          const same = prevPending.find(
            (p) =>
              !used.has(p) &&
              p.type === g.type &&
              p.targetKind === g.targetKind &&
              (g.targetKind === 2 ? p.enemyId === enemyId : p.cell === g.cell),
          )
          if (same) {
            used.add(same)
            predictReport.carried += 1
            return same
          }
          const centerCol = target ? Math.floor((target.x + target.w / 2) / CELL) : 0
          const centerRow = target ? Math.floor((target.y + target.h / 2) / CELL) : 0
          return {
            ...g,
            status: 'pending' as GoalStatus,
            enemyId,
            enemyCell: target ? ((target.y / CELL) | 0) * N + ((target.x / CELL) | 0) : null,
            matchKey: target
              ? matchKeyOf(target.aiState?.level, !!target.bonus, centerCol, centerRow)
              : undefined,
          }
        })
        .filter((g): g is InjectedGoal => g !== null)
      // **目标持久化（TTL）**：模型这次没再给、但还没完成的旧目标，不立刻判被顶掉，
      // 而是留在集合里直到完成 / 失效 / TTL 用尽。TTL 只在决策点结算（semi-MDP 语义：
      // 集合沿用到下一个决策点，中途不改），所以这里是「每轮扣一个 predictEvery」。
      const kept: InjectedGoal[] = []
      for (const p of prevPending) {
        if (used.has(p)) continue
        if (goalTtl <= 0) {
          settle(p, 'superseded')
          continue
        }
        const left = (p.ttlLeft ?? goalTtl) - (p.ttlLeft === undefined ? 0 : predictor.every)
        if (left <= 0) {
          settle(p, 'superseded')
          continue
        }
        p.ttlLeft = left
        kept.push(p)
        predictReport.persisted += 1
      }
      // 保留目标的排序：`--goal-ttl-tail` = 排在模型新集合之后（只记账、不改执行优先级）；
      // 缺省排在前（canonical 同排名时它先执行，真持久化）。
      const merged = goalTtlTail ? [...curGoals, ...kept] : [...kept, ...curGoals]
      for (const g of merged.slice(GOAL_SLOTS)) if (g.status === 'pending') settle(g, 'superseded')
      curGoals = merged.slice(0, GOAL_SLOTS)
      if (debug) {
        let nz = 0
        for (let i = 0; i < encoder.obs.length; i++) if (encoder.obs[i] !== 0) nz += 1
        console.log(
          `  [pred] t=${t} set=${curGoals.length} margin=${out.heatMargin.toFixed(3)} ` +
            `obsNz=${(nz / encoder.obs.length).toFixed(4)} entN=${encoder.entityMask.reduce(
              (a: number, b: number) => a + (b ? 1 : 0),
              0,
            )} ` +
            curGoals.map((g) => `${g.rawType}:${g.p.toFixed(2)}@${g.cell}`).join(' ') +
            (out.fallback ? ' (fallback)' : ''),
        )
      }
      const seen = new Set<number>()
      for (const g of curGoals) seen.add(g.cell)
      for (const c of seen)
        if (!predictReport.uniqueCells.includes(c)) predictReport.uniqueCells.push(c)
      predictReport.heatMargins.push(out.ood ? Number.NaN : out.heatMargin)
      predictReport.injections += 1
      predictReport.setSizes.push(curGoals.length)
      // 只统计模型实际给出的槽次（保留的旧目标不算新目标，否则完成率分母被持久化虚高）。
      predictReport.injected += curGoals.length - kept.length
      for (const g of curGoals) {
        predictReport.typeInjected[g.type] = (predictReport.typeInjected[g.type] ?? 0) + 1
        predictReport.rawTypeInjected[g.rawType] =
          (predictReport.rawTypeInjected[g.rawType] ?? 0) + 1
      }
      if (out.ood) predictReport.oodInjections += 1
      if (out.fallback) predictReport.fallbackRounds += 1
      for (let i = 0; i < curGoals.length && i < 4; i++) predictReport.slotInjected[i] += 1
      if (!firstGoal && curGoals[0]) {
        firstGoal = curGoals[0]
        if (firstGoal.enemyId !== null) {
          const e = world.allTanks.find((t) => t.id === firstGoal!.enemyId)
          if (e) {
            firstGoalEnemyId = e.id
            firstGoalHp0 = e.hp
          }
        }
      }
      predictedFirstType = curGoals[0]?.type ?? null
      if (curGoals[0]) {
        const gc0 = curGoals[0].cell % N
        const gr0 = (curGoals[0].cell / N) | 0
        predDists.push(
          Math.abs(gc0 - Math.floor(pl.x / CELL)) + Math.abs(gr0 - Math.floor(pl.y / CELL)),
        )
      }
      // 快照放在 setGoals 之前：它内部可能即时弹掉非法目标，这部分要归因到新集合。
      snapIndex = 0
      snapStats = {
        switches: controller.stats.switches,
        completed: controller.stats.completed,
        expired: controller.stats.expired,
        unreachable: controller.stats.unreachable,
        invalid: controller.stats.invalid,
        targetGone: controller.stats.targetGone,
      }
      controller.setGoals(
        curGoals.map((g) => ({
          type: g.type,
          targetKind: g.targetKind,
          cell: g.cell,
          slot: g.slot,
          matchKey: g.matchKey,
        })),
      )
      reconcile()
    }
    const p = world.player
    if (world.state !== 'playing') {
      reason =
        world.state === 'stageclear'
          ? 'stageclear'
          : world.state === 'recovery' || world.state === 'victory'
            ? 'lose'
            : 'dead'
      break
    }
    if (!p || !p.alive) {
      reason = 'dead'
      break
    }
    const c = (p.x / CELL) | 0
    const r = (p.y / CELL) | 0
    if (debug && t % 300 === 0) {
      const anyc = controller as unknown as { path: unknown[]; stuck: number; goalCell: unknown }
      console.log(
        `    [dbg] t=${t} cell=${c},${r} dir=${controller.getMoveDirection()} path=${anyc.path.length} stuck=${anyc.stuck} goal=${JSON.stringify(anyc.goalCell)} ${JSON.stringify(controller.stats)}`,
      )
    }
    if (predictor) {
      reconcile()
      // A1 读数：跟踪目标是否还在（HUNT 会去站位，驾驶格不再等于敌人格，故不比距离）。
      if (predictReport && controller.activeGoal?.targetKind === 2) {
        predictReport.entityTicks += 1
        const tracked = controller.trackedEnemyId
        const enemy = tracked !== null ? world.allTanks.find((t) => t.id === tracked) : undefined
        if (!enemy || !enemy.alive) predictReport.entityStaleTicks += 1
      }
    } else if (pickupGoals) {
      const stillThere = world.powerUps.some((pu) => pu.id === pickupId && pu.alive)
      if (!stillThere) {
        reason = 'complete'
        break
      }
    } else if (c8) {
      // C8：只有到达**原正确格**才算完成；到达被污染的格不算（否则污染越狠分越高）。
      if (gc >= c && gc <= c + 1 && gr >= r && gr <= r + 1) {
        reason = 'complete'
        break
      }
    } else if (gc >= c && gc <= c + 1 && gr >= r && gr <= r + 1) {
      reason = 'complete'
      break
    }
  }
  if (predictReport) {
    for (const g of curGoals) if (g.status === 'pending') predictReport.pending += 1
    predictReport.firstGoalCompleted =
      firstGoal?.status === 'completed' || firstGoal?.status === 'targetGone' || firstGoalHit
    predictReport.firstGoalHit = firstGoalHit
    predictReport.firstGoalKilled = firstGoalKilled
    predictReport.hits = controller.stats.hits
    // A1 的执行器侧计数（控制器内部不变式，直接抄）。
    predictReport.reanchors = controller.stats.reanchors
    predictReport.mismatches = controller.stats.mismatches
    predictReport.invalid = Math.max(predictReport.invalid, controller.stats.invalid)
    predictReport.targetGone = Math.max(predictReport.targetGone, controller.stats.targetGone)
    predictReport.idSwitches = controller.stats.idSwitches
  }

  return {
    stage,
    seed,
    goalCell,
    // 预测臂用「首目标是否完成」当 `completed`：与 §3b 单目标臂同义、可直接比。
    completed: predictReport ? predictReport.firstGoalCompleted : reason === 'complete',
    ticks: t,
    reason,
    livesLost: Math.max(0, lives0 - world.lives),
    unreachable: controller.stats.unreachable,
    predictedType: predictedFirstType,
    predUniqueCells: predictReport ? predictReport.uniqueCells.length : null,
    predDistMean: predDists.length ? predDists.reduce((a, b) => a + b, 0) / predDists.length : null,
    predict: predictReport ?? undefined,
    hitsTaken: meter.hitsTaken,
    damageTaken: meter.damageTaken,
    aliveTicks: meter.aliveTicks,
    hitsPer1k: hitsPer1kAliveTicks(meter),
  }
}

/** C9 BC-only 扁手臂的一局：模型直接给动作，无目标层。 */
interface PolicyResult {
  stage: number
  seed: number
  outcome: 'win' | 'lose' | 'timeout'
  ticks: number
  kills: number
  livesLost: number
  baseHp: number
  /** 结束时存活敌人数（含未刷出的波次不计；卡点归因主量）。 */
  enemiesLeft: number
  /** 整局累计「连续 ≥20 拍格子没变」的拍数 —— 卡住/贴墙的诊断量。 */
  stuckTicks: number
  /** 走过的不同格子数（探索面积）。 */
  coverage: number
  /** 第一次击杀的拍数（-1 = 没杀过）。 */
  firstKillTick: number
  /** 死亡时（outcome=lose）的拍数与格子。 */
  deathTick: number
  deathCell: number
  /** 结束时玩家格子（便于看停在哪）。 */
  endCell: number
  /** 决策里 hold=1（只转向不前进）的占比 —— 自锁的直接证据。 */
  holdRate: number
  /** 决策里 fire≠0 的占比。 */
  fireRate: number
  /** S1：该关不凿砖可达格数（归一化分母；stage 级重复到每局）。 */
  reachNoCarve: number
  /** S1：min(coverage / reachNoCarve, 1)。 */
  coverageRatio: number
  /** S1：逃出出生袋（coverage > reachNoCarve + 10）。 */
  escapedPocket: boolean
  /** S1：决策时正前方是砖的次数 / 其中 fire≠0 的次数。 */
  blockedDecisions: number
  blockedFire: number
  /** S1：局内砖块减少量（含敌人炮火；carve 产出的粗代理）。 */
  carveEvents: number
  /** 决策序列（仅 --policy-trace 时填）：拍号/格子/朝向/动作/模型给的 goal。 */
  trace?: Array<Record<string, unknown>>
}

async function runPolicyEpisode(
  stage: number,
  seed: number,
  ticks: number,
  reachNoCarve: number,
  predictor: Predictor,
  decideEvery: number,
  nudgeTicks: number,
  trace: boolean,
  holdGuard: boolean,
  wantObs: boolean,
): Promise<PolicyResult> {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? 3
  world.loadStageData(STAGES[stage]!, stage)

  const encoder = new ObsEncoder()
  const input = new PolicyV6Input()
  const sim = new Simulation(world, input)
  const lives0 = world.lives
  const bricks0 = countBricks(world)
  let t = 0
  // S1：墙前开火/凿墙产出；只统计决策拍，不逐拍扫图。
  let blockedDecisions = 0
  let blockedFire = 0
  // 卡点归因埋点（2026-12-08）：敌人余量、卡住拍数、探索面积、首杀、死亡点。
  let stuckTicks = 0
  let stillStreak = 0
  let lastCell = -1
  let firstKillTick = -1
  let deathTick = -1
  let deathCell = -1
  const traceOut: Array<Record<string, unknown>> = []
  let decisions = 0
  let holdCount = 0
  let fireCount = 0
  const rulesMode = policyRulesMode(process.argv.slice(2))
  const seenCells = new Set<number>()
  for (; t < ticks; t++) {
    sim.tick()
    input.endFrame()
    // 出生动画期间不决策：语料的决策点都在玩家已落地之后，出生帧喂进去是 OOD，
    // 实测（2026-12-08）扁手臂会在这里学到「一直 hold」并永远卡在出生点。
    const pNow = world.player
    if (nudgeTicks > 0 && t < nudgeTicks) {
      // nudge：先手动向上推 n 拍，把坦克从出生点推出去。纯 BC 在 idle 状态会自锁
      // （模型把「站着不动」当最优），nudge 用于区分「模型差」与「状态自锁」。
      input.apply({ move: 0, fire: 0, hold: 0 })
    } else if (t % decideEvery === 0 && pNow && pNow.spawnTimer <= 0) {
      encoder.encode(world)
      let act = await predictor.predictAction(encoder)
      // 部署期兜底（2026-12-08 诊断）：模型自报 goal 类型 = SHOOT(5，NN 标签无 HOLD) 且
      // 身边 8 格无敌人时，强行前进（hold=0）——用于区分「站桩开火是唯一锁」与「动了也没用」。
      if (rulesMode !== 'none') act = applyRules(world, act, rulesMode)
      if (holdGuard && act.diag?.type_argmax === 5) {
        const near = enemySlotList(world).some((e) => {
          const dc = Math.abs(((e.x / CELL) | 0) - (((pNow?.x ?? 0) / CELL) | 0))
          const dr = Math.abs(((e.y / CELL) | 0) - (((pNow?.y ?? 0) / CELL) | 0))
          return dc + dr <= 8
        })
        if (!near) act = { ...act, hold: 0 }
      }
      // S1：正前方是砖的决策里，最终动作有没有开火（规则层/守卫层之后）。
      const pdir = DIR_DELTA[String(pNow.dir ?? 'up')] ?? [0, -1]
      if (isBrickCell(world, ((pNow.x / CELL) | 0) + pdir[0], ((pNow.y / CELL) | 0) + pdir[1])) {
        blockedDecisions += 1
        if (act.fire !== 0) blockedFire += 1
      }
      decisions += 1
      if (act.hold === 1) holdCount += 1
      if (act.fire !== 0) fireCount += 1
      if (trace && pNow) {
        traceOut.push({
          t,
          row: (pNow.y / CELL) | 0,
          col: (pNow.x / CELL) | 0,
          dir: pNow.dir,
          move: act.move,
          fire: act.fire,
          hold: act.hold,
          type: act.diag?.type_argmax ?? -1,
          ptype: act.diag?.type_probs ?? null,
          heatCell: act.diag?.heat_cell ?? -1,
          heatMargin: act.diag?.heat_margin ?? null,
          enemiesAlive: world.allTanks.filter((tk) => tk.alive && tk.allegiance === 'enemy').length,
          enemiesNear: enemySlotList(world).length,
          stage,
          seed,
          scalars: Array.from(encoder.scalars),
          ...(wantObs ? { obs: Buffer.from(encoder.obs).toString('base64') } : {}),
        })
      }
      input.apply(act)
    }
    // 卡点埋点：格子级停留 + 探索面积 + 首杀
    const pTrack = world.player
    if (pTrack) {
      const cell = ((pTrack.y / CELL) | 0) * 1000 + ((pTrack.x / CELL) | 0)
      seenCells.add(cell)
      if (cell === lastCell) {
        stillStreak += 1
        if (stillStreak >= 20) stuckTicks += 1
      } else {
        stillStreak = 0
        lastCell = cell
      }
      if (firstKillTick < 0 && (world.killCount ?? 0) > 0) firstKillTick = t
    }
    if (world.state !== 'playing') break
    const p = world.player
    if (!p || !p.alive) {
      deathTick = t
      deathCell = (((p?.y ?? 0) / CELL) | 0) * N + (((p?.x ?? 0) / CELL) | 0)
      break
    }
  }
  const outcome: PolicyResult['outcome'] =
    world.state === 'stageclear' ? 'win' : t >= ticks ? 'timeout' : 'lose'
  const enemiesLeft = world.allTanks.filter((tk) => tk.alive && tk.allegiance === 'enemy').length
  const pEnd = world.player
  return {
    stage,
    seed,
    outcome,
    ticks: t,
    kills: world.killCount ?? 0,
    livesLost: Math.max(0, lives0 - world.lives),
    baseHp: world.baseHp,
    enemiesLeft,
    stuckTicks,
    coverage: seenCells.size,
    firstKillTick,
    deathTick,
    deathCell,
    endCell: pEnd ? ((pEnd.y / CELL) | 0) * N + ((pEnd.x / CELL) | 0) : -1,
    holdRate: decisions ? holdCount / decisions : 0,
    fireRate: decisions ? fireCount / decisions : 0,
    reachNoCarve,
    coverageRatio: reachNoCarve > 0 ? Math.min(seenCells.size / reachNoCarve, 1) : 0,
    escapedPocket: seenCells.size > reachNoCarve + 10,
    blockedDecisions,
    blockedFire,
    carveEvents: Math.max(0, bricks0 - countBricks(world)),
    ...(trace ? { trace: traceOut } : {}),
  }
}

/** 语料 v2 的类号（1 PICKUP / 2 NAVIGATE / 3 DEFEND / 4 FREEZE / 5 CARVE / 6 SHOOT / 7 HUNT）。
 *  注意：**不是**执行器 `GOAL_*` 的 5/1/4 那套编号。 */
const CORPUS_NAVIGATE = 2
const CORPUS_CARVE = 5

/** 玩家中心格 → 目标格的直线 LOS（与 `export-goal-corpus-v2.ts::goalLos` 同口径：
 *  目标格本身是砖/钢/基地不算遮挡）。 */
function oracleLos(world: World, c0: number, r0: number, c1: number, r1: number): boolean {
  const steps = Math.max(Math.abs(c1 - c0), Math.abs(r1 - r0)) * 2
  if (steps <= 0) return true
  for (let s = 1; s < steps; s++) {
    const f = s / steps
    const c = Math.round(c0 + (c1 - c0) * f)
    const r = Math.round(r0 + (r1 - r0) * f)
    if (c === c1 && r === r1) continue
    const tile = world.tileMap.grid[r]?.[c]
    if (tile === 'brick' || tile === 'steel' || tile === 'base') return false
  }
  return true
}

/** 2×2 足迹能否**直接**打中砖 (bc,br)：同轴且紧贴（中间没有空格/墙）。 */
function canShootBrick(pc: number, pr: number, bc: number, br: number): boolean {
  // 竖打：砖在足迹正上/正下，且列落在足迹两列内。
  if (bc >= pc && bc <= pc + 1 && (br === pr - 1 || br === pr + 2)) return true
  // 横打：砖在足迹正左/正右，且行落在足迹两行内。
  if (br >= pr && br <= pr + 1 && (bc === pc - 1 || bc === pc + 2)) return true
  return false
}

/** 砖的四向射击站位（坦克左上角，含 2×2 足迹）。 */
function brickStances(bc: number, br: number): Array<{ col: number; row: number }> {
  return [
    { col: bc, row: br + 1 }, // 向上打
    { col: bc, row: br - 2 }, // 向下打
    { col: bc - 2, row: br }, // 向右打
    { col: bc + 1, row: br }, // 向左打
  ]
}

interface OracleSubgoal {
  type: number
  cell: number
  /** 要凿的砖格（CARVE / 去 CARVE 站位的 NAVIGATE 才有）；用于卡住黑名单。 */
  brick: number | null
}

interface FrontierCandidate {
  brick: number
  /** 可站立的射击位（坦克左上角，25×25）。 */
  stance: number
}

/**
 * 出生袋/封闭区的**边界砖**规划：先 BFS 当前不凿砖可达的坦克格，再找这些格能直接打中的砖，
 * 取「砖离 oracle 目标最近」的那块。
 *
 * 为什么不只看 A* 路径第一块砖：breakBrick A* 可能为了少凿砖绕很远，第一块砖在袋外十几格，
 * 低层还没走到就先在墙前停住。边界砖是「现在就能站到、立刻能打」的那一层墙，
 * 才是 pocket escape 的第一步。
 */
function frontierCarve(
  world: World,
  goalCell: number,
  blacklist: Set<number>,
): FrontierCandidate | null {
  const p = world.player
  if (!p) return null
  const start = { col: (p.x / CELL) | 0, row: (p.y / CELL) | 0 }
  const dist = new Int16Array(N * N)
  dist.fill(-1)
  const queue = new Int32Array(N * N)
  let head = 0
  let tail = 0
  const si = start.row * N + start.col
  dist[si] = 0
  queue[tail++] = si
  while (head < tail) {
    const cur = queue[head++]!
    const cc = cur % N
    const cr = (cur / N) | 0
    const d = dist[cur]!
    // 四邻（2×2 足迹；不借 breakBrick）。
    for (let k = 0; k < 4; k++) {
      const nc = cc + (k === 2 ? -1 : k === 3 ? 1 : 0)
      const nr = cr + (k === 0 ? -1 : k === 1 ? 1 : 0)
      if (nc < 0 || nr < 0 || nc >= N || nr >= N) continue
      const ni = nr * N + nc
      if (dist[ni] !== -1) continue
      if (!isPassable(world.tileMap, nc, nr, false)) continue
      dist[ni] = d + 1
      queue[tail++] = ni
    }
  }
  const gc = goalCell % N
  const gr = (goalCell / N) | 0
  let best: FrontierCandidate | null = null
  let bestScore = Number.POSITIVE_INFINITY
  for (let i = 0; i < N * N; i++) {
    if (dist[i]! < 0) continue
    const cc = i % N
    const cr = (i / N) | 0
    // 从站位的 2×2 足迹四向找紧贴的砖。
    const side: Array<[number, number]> = [
      [cc, cr - 1],
      [cc + 1, cr - 1],
      [cc, cr + 2],
      [cc + 1, cr + 2],
      [cc - 1, cr],
      [cc - 1, cr + 1],
      [cc + 2, cr],
      [cc + 2, cr + 1],
    ]
    for (const [bc, br] of side) {
      if (bc < 0 || br < 0 || bc >= N || br >= N) continue
      if (!canShootBrick(cc, cr, bc, br)) continue
      if (world.tileMap.get(bc, br) !== 'brick') continue
      const brick = br * N + bc
      if (blacklist.has(brick)) continue
      // pocket escape 先出**最近的**袋口（低层能走到的那一层墙）；同距再朝目标方向。
      // 反过来（goal 优先）会选中袋外十几格的砖，低层还没到就先在墙前停住。
      const toGoal = Math.abs(bc - gc) + Math.abs(br - gr)
      const score = dist[i]! * 1000 + toGoal
      if (score < bestScore) {
        bestScore = score
        best = { brick, stance: i }
      }
    }
  }
  return best
}

/**
 * oracle 的**当前子目标**：把「路径上第一块砖」升级成**可射击的凿墙站位**规划。
 *
 * 规则（2026-12-09，S2 pocket escape）：
 *   1. 沿 breakBrick A* 路径收集砖；跳过本局已黑名单的砖。
 *   2. 若当前 2×2 足迹已同轴贴脸（`canShootBrick`）⇒ CARVE 指砖格。
 *   3. 否则找该砖四个方向的可站立位（`brickStances`），优先**不凿砖就能走到**的站位，
 *      取路径最短者 ⇒ NAVIGATE 到站位；到位后下一轮自然转成 CARVE。
 *   4. 路径上没砖 / 所有候选都黑名单 ⇒ NAVIGATE 目标格（A* 的绕行路线）。
 *
 * 为什么不是「走到砖前随便一格」：斜对砖打不中，低层会在「看着像到了」的状态里转圈；
 * 站位必须让砖落在足迹的同一列/行且紧贴，CARVE 才是可执行的。`blacklist` 由调用方在
 * 「CARVE 90 拍砖还在」时加入 ⇒ 下一轮换砖/换路，避免对一块打不掉的砖死循环。
 */
function oracleSubgoal(
  world: World,
  goalCell: number,
  blacklist: Set<number>,
): OracleSubgoal | null {
  const p = world.player
  if (!p) return null
  const from = { col: (p.x / CELL) | 0, row: (p.y / CELL) | 0 }
  const to = { col: goalCell % N, row: (goalCell / N) | 0 }
  // 绕行优先：不凿砖能到目标就不凿（省砖、且训练里 NAVIGATE 的 98% 是前进）。
  if (findPath(world.tileMap, from, to, { breakBrick: false })) {
    return { type: CORPUS_NAVIGATE, cell: goalCell, brick: null }
  }
  // 被困在袋里：先打「可达边界上离目标最近的那块砖」；站位不在脚下就先去站位。
  const front = frontierCarve(world, goalCell, blacklist)
  if (front) {
    const bc = front.brick % N
    const br = (front.brick / N) | 0
    if (canShootBrick(from.col, from.row, bc, br)) {
      return { type: CORPUS_CARVE, cell: front.brick, brick: front.brick }
    }
    return { type: CORPUS_NAVIGATE, cell: front.stance, brick: front.brick }
  }
  // 兜底：沿 breakBrick A* 路径逐块凿（边界规划没有候选时，例如袋口不在四邻）。
  const path = findPath(world.tileMap, from, to, { breakBrick: true })
  if (!path) return null
  // `findPath` 返回方向序列（与 GoalController 一致），沿路收集砖（保持路径序）。
  const bricks: number[] = []
  let c = from.col
  let r = from.row
  for (const d of path) {
    const delta = DIR_DELTA[d]
    if (!delta) break
    c += delta[0]
    r += delta[1]
    if (c === to.col && r === to.row) break
    if (world.tileMap.get(c, r) === 'brick') {
      const b = r * N + c
      if (bricks[bricks.length - 1] !== b) bricks.push(b)
    }
  }
  for (const b of bricks) {
    if (blacklist.has(b)) continue
    const bc = b % N
    const br = (b / N) | 0
    if (canShootBrick(from.col, from.row, bc, br)) {
      return { type: CORPUS_CARVE, cell: b, brick: b }
    }
    let best: { cell: number; len: number } | null = null
    for (const st of brickStances(bc, br)) {
      if (st.col < 0 || st.col >= N || st.row < 0 || st.row >= N) continue
      // 站位必须停得下 2×2（不借 breakBrick），且从当前位置不凿砖可达；
      // 否则会把「凿 A 才能到凿 B 的站位」变成隐式递归。
      if (!isPassable(world.tileMap, st.col, st.row, false)) continue
      const stancePath = findPath(
        world.tileMap,
        from,
        { col: st.col, row: st.row },
        { breakBrick: false },
      )
      if (!stancePath) continue
      if (!best || stancePath.length < best.len) {
        best = { cell: st.row * N + st.col, len: stancePath.length }
      }
    }
    if (best) return { type: CORPUS_NAVIGATE, cell: best.cell, brick: b }
  }
  return { type: CORPUS_NAVIGATE, cell: goalCell, brick: null }
}

/**
 * 把一个 oracle 目标格编成外部 goal token（S2 闭环）。
 *
 * 逐拍重算 dx/dy/dist/remaining：特征是**相对当前位置**的，训练语料也是逐拍算的；
 * 目标格本身保持不变（oracle 不随模型漂移）。`remaining` 按语料的 10 拍边界相位回绕。
 */
function buildOracleToken(
  world: World,
  goalCell: number,
  tick: number,
  type: number,
): ExtGoalToken {
  const p = world.player
  const gc = goalCell % N
  const gr = (goalCell / N) | 0
  const feat: number[][] = [
    [0, 0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0],
  ]
  if (!p) return { type: [0, 0, 0, 0], feat, valid: [0, 0, 0, 0] }
  const pc = Math.floor((p.x + p.w / 2) / CELL)
  const pr = Math.floor((p.y + p.h / 2) / CELL)
  const dx = gc - pc
  const dy = gr - pr
  const remaining = 10 - (((tick % 10) + 10) % 10)
  // LOS 必须按标签口径：语料里 CARVE 目标 100% 是砖 ⇒ 视线被砖挡往 ⇒ los=0；
  // NAVIGATE 目标 100% los=1。把前方砖算成 los=1 是分布外输入（实测模型会当导航继续走）。
  const los = type === CORPUS_CARVE ? 0 : oracleLos(world, pc, pr, gc, gr) ? 1 : 0
  feat[0] = [
    dx / 25,
    dy / 25,
    (Math.abs(dx) + Math.abs(dy)) / 25,
    -1, // 空间目标无实体槽
    1 / 2, // kind = cell(1)
    los,
    remaining / 10,
    1, // valid
  ]
  return { type: [type, 0, 0, 0], feat, valid: [1, 0, 0, 0] }
}

interface OracleGoalResult {
  stage: number
  seed: number
  goalCell: number
  /** 不凿砖无路可达 ⇒ 完成它就算「逃出出生袋」。 */
  needsCarve: boolean
  completed: boolean
  ticks: number
  reason: 'complete' | 'timeout' | 'dead' | 'unreachable'
  coverage: number
  holdRate: number
  fireRate: number
  endCell: number
  /** 带敌人臂的存活读数（无敌人臂恒 0）。 */
  kills: number
  livesLost: number
  /** 凿墙规划：CARVE 子目标计划次数 / 90 拍未破被拉黑的砖数。 */
  carvePlans: number
  blacklisted: number
  trace?: Array<Record<string, unknown>>
}

/** S2 oracle-goal 闭环：逐拍（K=1）发动作，外部 goal token 指固定目标格。 */
async function runOracleGoalEpisode(
  stage: number,
  seed: number,
  goalCell: number,
  ticks: number,
  predictor: Predictor,
  withEnemies: boolean,
  trace: boolean,
  wantObs: boolean,
): Promise<OracleGoalResult> {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? DEFAULT_RULES
  world.playerLevel = 0
  world.lives = world.difficulty?.startLives ?? 3
  world.loadStageData(STAGES[stage]!, stage)
  if (!withEnemies) {
    // plan §5.3 的 oracle-goal 门就是无敌人面板：只测「token → 动作 → 到达」。
    world.spawnQueue = []
    world.tanks = []
    world.enemiesSpawned = 0
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
  }
  const p0 = world.player
  const spawn = p0 ? { col: (p0.x / CELL) | 0, row: (p0.y / CELL) | 0 } : { col: 8, row: 22 }
  const needsCarve = !findPath(
    world.tileMap,
    spawn,
    { col: goalCell % N, row: (goalCell / N) | 0 },
    {
      breakBrick: false,
    },
  )
  // oracle 采样已按 breakBrick 路径过滤；这里再守一次，把几何不可达单独计数。
  if (
    !findPath(
      world.tileMap,
      spawn,
      { col: goalCell % N, row: (goalCell / N) | 0 },
      { breakBrick: true },
    )
  ) {
    return {
      stage,
      seed,
      goalCell,
      needsCarve,
      completed: false,
      ticks: 0,
      reason: 'unreachable',
      coverage: 0,
      holdRate: 0,
      fireRate: 0,
      endCell: -1,
      kills: 0,
      livesLost: 0,
      carvePlans: 0,
      blacklisted: 0,
    }
  }
  const encoder = new ObsEncoder()
  const input = new PolicyV6Input()
  const sim = new Simulation(world, input)
  const lives0 = world.lives
  const gc = goalCell % N
  const gr = (goalCell / N) | 0
  const seen = new Set<number>()
  let decisions = 0
  let holds = 0
  let fires = 0
  let completed = false
  let subCell = goalCell
  let subType = CORPUS_NAVIGATE
  let subBrick: number | null = null
  let subSince = 0
  let carvePlans = 0
  const brickBlacklist = new Set<number>()
  const traceOut: Array<Record<string, unknown>> = []
  let t = 0
  for (; t < ticks; t++) {
    // 先落地再决策：出生动画帧在语料里不存在，喂进去是 OOD。
    const pNow = world.player
    if (pNow && pNow.spawnTimer <= 0) {
      const pc = (pNow.x / CELL) | 0
      const pr = (pNow.y / CELL) | 0
      if (gc >= pc && gc <= pc + 1 && gr >= pr && gr <= pr + 1) {
        completed = true
        break
      }
      // 外部 goal token 与训练语料同节奏：10 拍边界重选子目标，逐拍持有。
      if (t % 10 === 0) {
        // 一块砖在 CARVE 下 90 拍还没破 ⇒ 拉黑，下一轮换下一块砖或 A* 绕行。
        if (subType === CORPUS_CARVE && subBrick !== null && t - subSince >= 90) {
          const bc = subBrick % N
          const br = (subBrick / N) | 0
          if (world.tileMap.get(bc, br) === 'brick') brickBlacklist.add(subBrick)
        }
        const sub = oracleSubgoal(world, goalCell, brickBlacklist)
        if (sub) {
          if (sub.type !== subType || sub.cell !== subCell) subSince = t
          subType = sub.type
          subCell = sub.cell
          subBrick = sub.brick
          if (subType === CORPUS_CARVE) carvePlans += 1
        }
      }
      encoder.encode(world)
      const token = buildOracleToken(world, subCell, t, subType)
      const act = await predictor.predictAction(encoder, token)
      input.apply(act)
      decisions += 1
      if (act.hold === 1) holds += 1
      if (act.fire !== 0) fires += 1
      if (trace) {
        traceOut.push({
          t,
          stage,
          seed,
          row: pr,
          col: pc,
          dir: pNow.dir,
          move: act.move,
          fire: act.fire,
          hold: act.hold,
          goalCell,
          subCell,
          subType,
          subBrick,
          token,
          ...(wantObs && t % 50 === 0
            ? {
                obs: Buffer.from(encoder.obs).toString('base64'),
                scalars: Array.from(encoder.scalars),
                ent: Buffer.from(
                  encoder.entities.buffer,
                  encoder.entities.byteOffset,
                  encoder.entities.byteLength,
                ).toString('base64'),
                mask: Buffer.from(encoder.entityMask).toString('base64'),
              }
            : {}),
        })
      }
    }
    sim.tick()
    input.endFrame()
    const pTrack = world.player
    if (pTrack) seen.add(((pTrack.y / CELL) | 0) * N + ((pTrack.x / CELL) | 0))
    if (world.state !== 'playing') break
    if (!pTrack || !pTrack.alive) break
  }
  const pEnd = world.player
  return {
    stage,
    seed,
    goalCell,
    needsCarve,
    completed,
    ticks: t,
    reason: completed ? 'complete' : t >= ticks ? 'timeout' : 'dead',
    coverage: seen.size,
    holdRate: decisions ? holds / decisions : 0,
    fireRate: decisions ? fires / decisions : 0,
    endCell: pEnd ? ((pEnd.y / CELL) | 0) * N + ((pEnd.x / CELL) | 0) : -1,
    kills: world.killCount ?? 0,
    livesLost: Math.max(0, lives0 - world.lives),
    carvePlans,
    blacklisted: brickBlacklist.size,
    ...(trace ? { trace: traceOut } : {}),
  }
}

async function runOracleGoalPanel(
  predictor: Predictor,
  stages: number,
  seeds: number,
  goalsPerStage: number,
  ticks: number,
  outDir: string,
  weights: string,
  withEnemies: boolean,
): Promise<void> {
  const results: OracleGoalResult[] = []
  const wantTrace = process.argv.includes('--policy-trace')
  const allTraces: Array<Record<string, unknown>> = []
  for (let stage = 0; stage < stages; stage++) {
    for (let s = 0; s < seeds; s++) {
      const seed = 20261207 + s
      const probe = new World()
      probe.rng.reseed(seed)
      probe.difficultyKey = 'hard'
      probe.difficulty = DIFFICULTIES['hard']
      probe.rules = RULES['hard'] ?? DEFAULT_RULES
      probe.loadStageData(STAGES[stage]!, stage)
      const p = probe.player
      const spawn = p ? { col: (p.x / CELL) | 0, row: (p.y / CELL) | 0 } : { col: 8, row: 22 }
      const goals = pickGoals(
        probe,
        spawn,
        goalsPerStage,
        process.argv.includes('--goals-no-carve'),
      )
      for (const g of goals) {
        const r = await runOracleGoalEpisode(
          stage,
          seed,
          g,
          ticks,
          predictor,
          withEnemies,
          wantTrace,
          process.argv.includes('--policy-trace-obs'),
        )
        results.push(r)
        if (wantTrace && r.trace) allTraces.push(...r.trace)
      }
    }
  }
  const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
  const completed = results.filter((r) => r.completed)
  const unreachable = results.filter((r) => r.reason === 'unreachable')
  const ran = results.length - unreachable.length
  const carveGoals = results.filter((r) => r.needsCarve && r.reason !== 'unreachable')
  const carveDone = carveGoals.filter((r) => r.completed)
  const completion = ran > 0 ? completed.length / ran : 0
  const unreachableRate = results.length ? unreachable.length / results.length : 0
  const pocketEscape = carveGoals.length ? carveDone.length / carveGoals.length : null
  const byReason: Record<string, number> = {}
  for (const r of results) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1
  const perStage = Array.from({ length: stages }, (_, stage) => {
    const rs = results.filter((r) => r.stage === stage)
    const run = rs.filter((r) => r.reason !== 'unreachable')
    return {
      meanKills: mean(rs.map((r) => r.kills)),
      deaths: rs.filter((r) => r.reason === 'dead').length,
      stage,
      n: rs.length,
      completed: rs.filter((r) => r.completed).length,
      completion: run.length ? rs.filter((r) => r.completed).length / run.length : 0,
      needsCarve: rs.filter((r) => r.needsCarve).length,
      needsCarveCompleted: rs.filter((r) => r.needsCarve && r.completed).length,
      meanTicks: mean(rs.map((r) => r.ticks)),
    }
  })
  const report = {
    generatedAt: new Date().toISOString(),
    kind: 'policy-goal-cond-oracle',
    weights,
    panel: {
      stages,
      seeds,
      goalsPerStage,
      ticks,
      withEnemies,
      decideEvery: 1,
      token: 'external NAVIGATE cell (4 slots: 1 valid, remaining 10-tick phase)',
    },
    episodes: results.length,
    completed: completed.length,
    completionRate: completion,
    unreachable: unreachable.length,
    unreachableRate,
    pocketGoals: carveGoals.length,
    pocketEscaped: carveDone.length,
    pocketEscapeRate: pocketEscape,
    byReason,
    meanTicks: mean(results.map((r) => r.ticks)),
    meanCoverage: mean(results.map((r) => r.coverage)),
    meanHoldRate: mean(results.map((r) => r.holdRate)),
    meanFireRate: mean(results.map((r) => r.fireRate)),
    deaths: results.filter((r) => r.reason === 'dead').length,
    meanKills: mean(results.map((r) => r.kills)),
    meanLivesLost: mean(results.map((r) => r.livesLost)),
    carvePlans: results.reduce((a, r) => a + r.carvePlans, 0),
    blacklisted: results.reduce((a, r) => a + r.blacklisted, 0),
    gate: {
      completion: completion >= 0.8,
      unreachable: unreachableRate < 0.1,
      pocketEscape: pocketEscape !== null && pocketEscape >= 0.7,
    },
    perStage,
    results,
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'oracle-goal.json'), JSON.stringify(report, null, 2), 'utf8')
  if (wantTrace && allTraces.length) {
    writeFileSync(join(outDir, 'oracle-goal-trace.json'), JSON.stringify(allTraces), 'utf8')
  }
  const md = [
    '# S2 oracle-goal 闭环（外部 goal token → 逐拍动作）',
    '',
    `面板：${stages} 关 × ${seeds} seed × ${goalsPerStage} 目标 = ${results.length} 局（每局 ≤${ticks} 拍，K=1；敌人：${withEnemies ? '有' : '无'}）`,
    '',
    `- **oracle goal completion：${(completion * 100).toFixed(1)}%**（${completed.length}/${ran}；门 ≥80%）`,
    `- **目标不可达率：${(unreachableRate * 100).toFixed(1)}%**（${unreachable.length}/${results.length}；oracle 采样已按 breakBrick 路径过滤；门 <10%）`,
    `- **逃出出生袋（需凿砖目标）：${pocketEscape === null ? 'n/a' : `${(pocketEscape * 100).toFixed(1)}%`}**（${carveDone.length}/${carveGoals.length}；门 ≥70%）`,
    `- 结局：${JSON.stringify(byReason)}；完成局到达拍数均值 ${mean(completed.map((r) => r.ticks)).toFixed(0)}`,
    `- 决策：hold ${(report.meanHoldRate * 100).toFixed(1)}% · fire ${(report.meanFireRate * 100).toFixed(1)}%；探索格子均值 ${report.meanCoverage.toFixed(0)}`,
    `- 凿墙规划：CARVE 子目标计划 ${report.carvePlans} 次；90 拍未破拉黑 ${report.blacklisted} 块（换砖/绕行）`,
    `- 带敌人臂存活（无敌人臂恒 0）：死亡 ${report.deaths}/${results.length} · 击杀均值 ${report.meanKills.toFixed(2)} · 掉命均值 ${report.meanLivesLost.toFixed(2)}`,
    `- 门判定：completion ${report.gate.completion ? 'PASS' : 'FAIL'} · unreachable ${report.gate.unreachable ? 'PASS' : 'FAIL'} · pocket escape ${pocketEscape === null ? 'n/a（本面板未采到需凿砖目标）' : report.gate.pocketEscape ? 'PASS' : 'FAIL'}`,
    '',
    '> 口径：oracle 面板只测「外部 token → 逐拍动作 → 到达」；若本次权重不是 x117 全量 stream，读数只能算**接线烟测**，不作能力门结论。',
  ].join('\n')
  writeFileSync(join(outDir, 'oracle-goal.md'), md, 'utf8')
  console.log(md)
}

async function runPolicyPanel(
  predictor: Predictor,
  stages: number,
  seeds: number,
  ticks: number,
  decideEvery: number,
  nudgeTicks: number,
  outDir: string,
  weights: string,
): Promise<void> {
  const results: PolicyResult[] = []
  const allTraces: Array<Record<string, unknown>> = []
  const wantTrace = process.argv.includes('--policy-trace')
  // S1：每关不凿砖可达格数只算一次；归一化分母不随 episode 变。
  const reachByStage = new Map<number, number>()
  for (let stage = 0; stage < stages; stage++) reachByStage.set(stage, countReachableNoCarve(stage))
  for (let stage = 0; stage < stages; stage++) {
    for (let s = 0; s < seeds; s++) {
      const rec = wantTrace
      const r = await runPolicyEpisode(
        stage,
        20261207 + s,
        ticks,
        reachByStage.get(stage) ?? 0,
        predictor,
        decideEvery,
        nudgeTicks,
        rec,
        process.argv.includes('--policy-hold-guard'),
        process.argv.includes('--policy-trace-obs'),
      )
      results.push(r)
      if (rec && r.trace) {
        allTraces.push(...r.trace)
      }
    }
  }
  const win = results.filter((r) => r.outcome === 'win').length
  const lose = results.filter((r) => r.outcome === 'lose').length
  const timeout = results.filter((r) => r.outcome === 'timeout').length
  const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
  // S1：按关归一化（分母 = 不凿砖可达格），跨关不再被大图/封锁关的绝对格数带偏。
  const perStage = Array.from({ length: stages }, (_, stage) => {
    const rs = results.filter((r) => r.stage === stage)
    const reach = reachByStage.get(stage) ?? 0
    const coverage = mean(rs.map((r) => r.coverage))
    const blocked = rs.reduce((a, r) => a + r.blockedDecisions, 0)
    const blockedFire = rs.reduce((a, r) => a + r.blockedFire, 0)
    return {
      stage,
      n: rs.length,
      win: rs.filter((r) => r.outcome === 'win').length,
      kills: mean(rs.map((r) => r.kills)),
      coverage,
      reachNoCarve: reach,
      coverageRatio: reach > 0 ? Math.min(coverage / reach, 1) : 0,
      escapedPocketRate: rs.length ? rs.filter((r) => r.escapedPocket).length / rs.length : 0,
      blockedDecisions: blocked,
      fireWhenBlocked: blocked > 0 ? blockedFire / blocked : 0,
      carveEvents: mean(rs.map((r) => r.carveEvents)),
    }
  })
  const coverageRatioMean = mean(perStage.map((p) => p.coverageRatio))
  const escapedPocketRate = results.length
    ? results.filter((r) => r.escapedPocket).length / results.length
    : 0
  const blockedTotal = results.reduce((a, r) => a + r.blockedDecisions, 0)
  const blockedFireTotal = results.reduce((a, r) => a + r.blockedFire, 0)
  const fireWhenBlocked = blockedTotal > 0 ? blockedFireTotal / blockedTotal : 0
  const carveEventsTotal = results.reduce((a, r) => a + r.carveEvents, 0)
  const report = {
    generatedAt: new Date().toISOString(),
    kind: 'policy-flat',
    weights,
    panel: {
      stages,
      seeds,
      ticks,
      decideEvery,
      nudgeTicks,
      rules: policyRulesMode(process.argv.slice(2)),
      holdGuard: process.argv.includes('--policy-hold-guard'),
    },
    episodes: results.length,
    win,
    lose,
    timeout,
    winRate: results.length ? win / results.length : 0,
    meanKills: mean(results.map((r) => r.kills)),
    meanTicks: mean(results.map((r) => r.ticks)),
    meanLivesLost: mean(results.map((r) => r.livesLost)),
    // S1 汇总：按关均值，不是总格数。
    coverageRatioMean,
    escapedPocketRate,
    blockedDecisions: blockedTotal,
    blockedFire: blockedFireTotal,
    fireWhenBlocked,
    carveEvents: carveEventsTotal,
    perStage,
    results,
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'policy.json'), JSON.stringify(report, null, 2), 'utf8')
  if (wantTrace && allTraces.length) {
    writeFileSync(join(outDir, 'policy-trace.json'), JSON.stringify(allTraces), 'utf8')
  }
  const md = [
    '# C9 BC-only 扁手臂（无 goal 层）',
    '',
    `面板：${stages} 关 × ${seeds} seed = ${results.length} 局（每局 ≤${ticks} 拍，决策间隔 ${decideEvery} 拍）`,
    '',
    `- **胜率：${(report.winRate * 100).toFixed(1)}%**（${win}/${results.length}）；负 ${lose}、超时 ${timeout}`,
    `- 均值击杀 ${report.meanKills.toFixed(2)}、存活拍数 ${report.meanTicks.toFixed(0)}、掉命 ${report.meanLivesLost.toFixed(2)}`,
    `- 卡点：结束剩余敌人均值 ${mean(results.map((r) => r.enemiesLeft)).toFixed(1)}、卡住拍数 ${mean(results.map((r) => r.stuckTicks)).toFixed(0)}、探索格子 ${mean(results.map((r) => r.coverage)).toFixed(0)}`,
    `- **按关归一化 coverage：${(coverageRatioMean * 100).toFixed(1)}%**（每关 min(coverage/reachNoCarve, 1) 的均值；分母见 perStage.reachNoCarve）`,
    `- **逃出出生袋：${(escapedPocketRate * 100).toFixed(1)}%**（coverage > reachNoCarve+10 的局；绝对 coverage≥100 在封锁关不可达，plan D15）`,
    `- **墙前开火：${(fireWhenBlocked * 100).toFixed(1)}%**（${blockedFireTotal}/${blockedTotal} 次「正前是砖」决策）；carve 事件 ${carveEventsTotal} 块（含敌人炮火）`,
    `- nudge：前 ${nudgeTicks} 拍手动向上推（0 = 纯策略从出生点起）；规则：${policyRulesMode(process.argv.slice(2))}`,
    '- 口径：plan §5.3 C9「机制不判胜率」，本读数只作 goal-set 路线的**对照基线**；horizon 见 panel.ticks。',
  ].join('\n')
  writeFileSync(join(outDir, 'policy.md'), md, 'utf8')
  console.log(md)
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const stages = Math.min(STAGES.length, argNum(argv, '--stages', 35))
  const seeds = argNum(argv, '--seeds', 2)
  const perStage = argNum(argv, '--goals-per-stage', 3)
  const ticks = argNum(argv, '--ticks', 3000)
  const withEnemies = argv.includes('--enemies')
  const noCarveGoals = argv.includes('--goals-no-carve')
  const pickupGoals = argv.includes('--goals-pickup')
  const predictorArg = (() => {
    const i = argv.indexOf('--predictor')
    return i >= 0 ? (argv[i + 1] ?? '') : ''
  })()
  const outDir = (() => {
    const i = argv.indexOf('--out')
    return i >= 0 && argv[i + 1] ? argv[i + 1]! : 'tmp/p2'
  })()

  const predictEvery = Math.max(1, Math.floor(argNum(argv, '--predict-every', 30)))
  // 目标持久化：未完成目标在模型新集合里缺席后还能活多少拍（0 = 旧行为，立刻判被顶掉）。
  const goalTtl = Math.max(0, Math.floor(argNum(argv, '--goal-ttl', 0)))
  const goalTtlTail = argv.includes('--goal-ttl-tail')
  const flatArg = (() => {
    const i = argv.indexOf('--policy-flat')
    return i >= 0 ? (argv[i + 1] ?? '') : ''
  })()
  const goalCondArg = (() => {
    const i = argv.indexOf('--policy-goal-cond')
    return i >= 0 ? (argv[i + 1] ?? '') : ''
  })()
  if (goalCondArg) {
    if (flatArg) {
      console.error('--policy-flat 与 --policy-goal-cond 只能二选一')
      process.exit(1)
    }
    const oracleTicks = Math.max(1, Math.floor(argNum(argv, '--oracle-ticks', 600)))
    const oracleGoals = Math.max(1, Math.floor(argNum(argv, '--oracle-goals-per-stage', 1)))
    // 这里是 **S2 机制探针口径（K=1 逐拍）**，与部署口径（K=12，`--policy-flat` 的
    // `--decide-every` 默认值）不是一回事：S2 的 41.2%/38.2% 只能与同为 K=1 的读数比。
    const oraclePredictor = new Predictor(goalCondArg, 1)
    try {
      await runOracleGoalPanel(
        oraclePredictor,
        stages,
        seeds,
        oracleGoals,
        oracleTicks,
        outDir,
        goalCondArg,
        withEnemies,
      )
    } finally {
      oraclePredictor.close()
    }
    return
  }
  if (flatArg) {
    // 决策周期 12 拍 = 语料 K-gap（`DEFAULT_K_GAP`）= `turnCooldownMs` 200ms = 人类游程中位 12 拍。
    // 三条是同一个物理量：一次决策持锁一拍转向冷却。改这里必须同步改语料 K-gap，否则
    // 「训练按 12 拍一条、执行按别的周期问」会重新引入分布错配。
    const decideEvery = Math.max(1, Math.floor(argNum(argv, '--decide-every', 12)))
    // S1：policy 面板默认 6,000 拍（人类均值 6,131）；显式 --ticks 仍可覆盖。
    const policyTicks = Math.max(
      1,
      Math.floor(argNum(argv, '--policy-ticks', argv.includes('--ticks') ? ticks : 6000)),
    )
    const flatPredictor = new Predictor(flatArg, decideEvery)
    try {
      await runPolicyPanel(
        flatPredictor,
        stages,
        seeds,
        policyTicks,
        decideEvery,
        Math.max(0, Math.floor(argNum(argv, '--policy-nudge', 0))),
        outDir,
        flatArg,
      )
    } finally {
      flatPredictor.close()
    }
    return
  }
  const predictor = predictorArg ? new Predictor(predictorArg, predictEvery) : null
  const results: EpisodeResult[] = []
  let skipped = 0
  for (let stage = 0; stage < stages; stage++) {
    for (let s = 0; s < seeds; s++) {
      const seed = 20261207 + s
      // 采样目标要先有一份「不跑」的 world 来读地形与出生点
      const probe = new World()
      probe.rng.reseed(seed)
      probe.difficultyKey = 'hard'
      probe.difficulty = DIFFICULTIES['hard']
      probe.rules = RULES['hard'] ?? DEFAULT_RULES
      probe.loadStageData(STAGES[stage]!, stage)
      const p = probe.player
      const spawn = p ? { col: (p.x / CELL) | 0, row: (p.y / CELL) | 0 } : { col: 8, row: 22 }
      const goals = pickGoals(probe, spawn, perStage, noCarveGoals)
      if (goals.length === 0) skipped++
      for (const g of goals) {
        results.push(await runEpisode(stage, seed, g, ticks, withEnemies, pickupGoals, predictor))
      }
    }
  }

  const byReason: Record<string, number> = {}
  for (const r of results) byReason[r.reason] = (byReason[r.reason] ?? 0) + 1
  // 非预测臂：`reason==='complete'` ⇔ `completed`；预测臂：首目标完成（口径见 §3c）。
  const done = results.filter((r) => r.completed)
  const attempted = results.length
  const completion = attempted > 0 ? done.length / attempted : 0
  const ticksToDone = done.map((r) => r.ticks)
  const deaths = results.reduce((a, r) => a + (r.livesLost > 0 ? 1 : 0), 0)
  const unreachableEpisodes = results.filter((r) => r.unreachable > 0).length
  // 预测臂防假阳性：模型若总预测「脚边 1–3 格」，completion 会虚高。
  const dists = results.map((r) => r.predDistMean).filter((v): v is number => v != null)
  const distMean = dists.length ? dists.reduce((a, b) => a + b, 0) / dists.length : null
  const nontrivial = results.filter((r) => r.predDistMean != null && r.predDistMean >= 6)
  const nontrivialDone = nontrivial.filter((r) => r.completed).length
  const stageStats = new Map<number, { done: number; n: number }>()
  for (const r of results) {
    const s = stageStats.get(r.stage) ?? { done: 0, n: 0 }
    s.n += 1
    if (r.completed) s.done += 1
    stageStats.set(r.stage, s)
  }

  // 多目标集合的聚合（只预测臂有）。口径：注入/完成/不可达/超时/被新一次注入顶掉/局终未结算。
  const preds = results.map((r) => r.predict).filter((v): v is PredictReport => v != null)
  const predSum = (pick: (p: PredictReport) => number): number =>
    preds.reduce((a, p) => a + pick(p), 0)
  const predAgg = preds.length
    ? (() => {
        const injections = predSum((p) => p.injections)
        const injected = predSum((p) => p.injected)
        const carried = predSum((p) => p.carried)
        // 新目标 = 注入槽次 − 续用槽次；完成率的分母用它，避免长目标被重注入摊薄。
        const newGoals = injected - carried
        const completed = predSum((p) => p.completed)
        // plan §5.3：goal completion = 已到达目标格 / 拾取成功 / **目标消失（被打死）**。
        // targetGone 单列在弹槽桶里（不变式用），但完成率必须把它算进去。
        const killed = predSum((p) => p.targetGone)
        // G2 三口径：判门主体 = completion_incl_kill（分母含顶掉）。
        //   completion_of_closed = (完成+击杀)/已结算（也含顶掉，诊断）；
        //   completion_excl_churn = 分母去顶掉（**只报不判**——延长 TTL 就能刷高）。
        const superseded = predSum((p) => p.superseded)
        const unreachable = predSum((p) => p.unreachable)
        const exclChurnBase = newGoals - superseded
        // 已结算 = 完成 + 不可达 + 超时 + 被顶掉（pending 不算，局终未结算单列）。
        const closed = predSum(
          (p) => p.completed + p.unreachable + p.expired + p.invalid + p.targetGone + p.superseded,
        )
        const multi = preds.reduce((a, p) => a + p.setSizes.filter((s) => s > 1).length, 0)
        const typeInjected = GOAL_TYPE_NAMES.map((_, i) => predSum((p) => p.typeInjected[i] ?? 0))
        const rawTypeInjected: Record<string, number> = {}
        for (const p of preds) {
          for (const [k, v] of Object.entries(p.rawTypeInjected)) {
            rawTypeInjected[k] = (rawTypeInjected[k] ?? 0) + v
          }
        }
        return {
          episodes: preds.length,
          injections,
          injected,
          carried,
          newGoals,
          completed,
          killed,
          unreachable: predSum((p) => p.unreachable),
          expired: predSum((p) => p.expired),
          superseded: predSum((p) => p.superseded),
          pending: predSum((p) => p.pending),
          hits: predSum((p) => p.hits),
          completionRate: newGoals > 0 ? completed / newGoals : 0,
          completionInclKillRate: newGoals > 0 ? (completed + killed) / newGoals : 0,
          completionOfClosed: closed > 0 ? (completed + killed) / closed : 0,
          completionExclChurn: exclChurnBase > 0 ? (completed + killed) / exclChurnBase : 0,
          churnRate: newGoals > 0 ? superseded / newGoals : 0,
          unreachableRate: newGoals > 0 ? unreachable / newGoals : 0,
          avgSetSize: injections > 0 ? injected / injections : 0,
          multiInjectionRate: injections > 0 ? multi / injections : 0,
          firstGoalCompletionRate: completion,
          firstGoalHits: predSum((p) => (p.firstGoalHit ? 1 : 0)),
          firstGoalKills: predSum((p) => (p.firstGoalKilled ? 1 : 0)),
          fallbackRate: injections > 0 ? predSum((p) => p.fallbackRounds) / injections : 0,
          oodInjections: predSum((p) => p.oodInjections),
          slotInjected: [0, 1, 2, 3].map((i) => predSum((p) => p.slotInjected[i] ?? 0)),
          slotCompleted: [0, 1, 2, 3].map((i) => predSum((p) => p.slotCompleted[i] ?? 0)),
          typeInjected,
          rawTypeInjected,
          entityTargets: predSum((p) => p.entityTargets),
          entityDrift: predSum((p) => p.entityDrift),
          entityTicks: predSum((p) => p.entityTicks),
          entityStaleTicks: predSum((p) => p.entityStaleTicks),
          invalid: predSum((p) => p.invalid),
          targetGone: predSum((p) => p.targetGone),
          noTarget: predSum((p) => p.noTarget),
          persisted: predSum((p) => p.persisted),
          ttlCompleted: predSum((p) => p.ttlCompleted),
          goalTtl,
          goalTtlTail,
          reanchors: predSum((p) => p.reanchors),
          mismatches: predSum((p) => p.mismatches),
          idSwitches: predSum((p) => p.idSwitches),
          statMismatch: predSum((p) => p.statMismatch),
        }
      })()
    : null

  // 退化诊断：模型若恒指同一格（实测 cell=0），completion 是「走到那个固定角」的读数，
  // 不能当作预测臂结论。唯一格数 ≤2 或 margin 均值 < 0.5 ⇒ 标记 degenerate。
  const marginVals = results
    .map((r) => r.predict?.heatMargins ?? [])
    .flat()
    .filter((v) => Number.isFinite(v))
  const marginMean = marginVals.length
    ? marginVals.reduce((a, b) => a + b, 0) / marginVals.length
    : null
  const episodesWithGoals = results.filter((r) => r.predict?.setSizes.some((s) => s > 0)).length
  const noGoalEpisodes = preds.length - episodesWithGoals
  const oodInjections = predAgg?.oodInjections ?? 0
  const allOod = predAgg !== null && predAgg.injections > 0 && oodInjections === predAgg.injections
  const noGoal = predAgg !== null && preds.length > 0 && episodesWithGoals === 0 && !allOod
  const degenerate = predictDegenerate(
    results.map((r) => r.predUniqueCells ?? 0),
    marginMean,
  )
  // G4：受击主判（池化 = Σhits / Σ存活拍；另报按局均值，防长局权重过大）。
  const hitPooled = mergeHitMeters(
    results.map((r) => ({
      hitsTaken: r.hitsTaken,
      damageTaken: r.damageTaken,
      aliveTicks: r.aliveTicks,
    })),
  )
  const hitMeanPerEpisode = results.length
    ? results.reduce((a, r) => a + r.hitsPer1k, 0) / results.length
    : 0
  const report = {
    generatedAt: new Date().toISOString(),
    panel: {
      stages,
      seeds,
      perStage,
      ticks,
      withEnemies,
      noCarveGoals,
      pickupGoals,
      predictor: predictorArg,
      predictEvery,
      goalTtl,
      goalTtlTail: argv.includes('--goal-ttl-tail'),
      c8: c8Spec(argv)?.kind ?? null,
      c8Arg: c8Spec(argv)?.arg ?? 0,
      a1: !argv.includes('--no-a1'),
      dodge: !argv.includes('--no-dodge'),
    },
    episodes: attempted,
    skippedStages: skipped,
    goalCompletion: completion,
    byReason,
    deaths,
    unreachableEpisodes,
    predictedGoalDistance: distMean,
    nontrivial: {
      n: nontrivial.length,
      done: nontrivialDone,
      completion: nontrivial.length ? nontrivialDone / nontrivial.length : null,
    },
    ticksToDone: {
      mean: ticksToDone.length ? ticksToDone.reduce((a, b) => a + b, 0) / ticksToDone.length : null,
      max: ticksToDone.length ? Math.max(...ticksToDone) : null,
    },
    hits: {
      hitsPer1kPooled: hitsPer1kAliveTicks(hitPooled),
      hitsPer1kMeanPerEpisode: hitMeanPerEpisode,
      hitsTaken: hitPooled.hitsTaken,
      damageTaken: hitPooled.damageTaken,
      aliveTicks: hitPooled.aliveTicks,
    },
    predict: predAgg,
    degeneracy: {
      uniqueCellsPerEpisode: [...new Set(results.map((r) => r.predUniqueCells ?? -1))],
      heatMarginMean: marginMean,
      episodesWithGoals,
      noGoalEpisodes,
      oodInjections,
      ood: allOod,
      noGoal,
      degenerate,
    },
    perStage: [...stageStats.entries()].map(([stage, v]) => ({ stage, ...v })),
    results,
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'floor.json'), JSON.stringify(report, null, 2), 'utf8')
  const md = [
    '# P2 执行器地板（goal completion）',
    '',
    `面板：${stages} 关 × ${seeds} seed × ${perStage} 目标 = ${attempted} 局（每局 ≤${ticks} 拍）`,
    '',
    `- **goal completion：${(completion * 100).toFixed(1)}%**（${done.length}/${attempted}）`,
    `- 结局分布：${JSON.stringify(byReason)}`,
    `- 中途至少掉一条命：${deaths} 局；控制器判不可达：${unreachableEpisodes} 局`,
    `- 完成局到达拍数：均值 ${report.ticksToDone.mean ?? '—'} / 最慢 ${report.ticksToDone.max ?? '—'}`,
    `- **受击（G4）：hitsPer1kAliveTicks = ${report.hits.hitsPer1kPooled.toFixed(2)}**（池化：${report.hits.hitsTaken} 次受击 / ${report.hits.aliveTicks} 存活拍；按局均值 ${report.hits.hitsPer1kMeanPerEpisode.toFixed(2)}）· damageTaken ${report.hits.damageTaken}`,
    ...(predictor
      ? [
          ...(allOod
            ? [
                `- ⚠ **输入 OOD（预测臂空场）**：${oodInjections}/${predAgg?.injections ?? 0} 次注入的 obs ch7..16 全零；人类 x104 语料仅 3/223,257 帧。模型按设计返回空集，此臂**不是模型目标判断读数**；模型测试请加 \`--enemies\`。`,
              ]
            : []),
          ...(noGoal
            ? [
                `- ⚠ **模型未给出任何目标**：空集局 ${noGoalEpisodes}/${preds.length}；0% 不是目标格读数，先查输入分布/阈值（合成状态也可能是 OOD）。`,
              ]
            : []),
          ...(!allOod && degenerate
            ? [
                `- ⚠ **预测退化（读数作废）**：每局不同目标格数 ${JSON.stringify(report.degeneracy.uniqueCellsPerEpisode)}、heat margin 均值 ${marginMean?.toFixed(3) ?? '—'} —— 给了目标但几乎不变，下面的 completion 不能当结论。`,
              ]
            : []),
          `- OOD 注入：${oodInjections}/${predAgg?.injections ?? 0}；有目标局 ${episodesWithGoals}/${preds.length}（空集局 ${noGoalEpisodes}）`,
          `- 预测目标距玩家均值：${distMean?.toFixed(2) ?? '—'} 格（<6 格算短目标，易虚高）`,
          `- **非平凡目标（≥6 格）completion：${nontrivial.length ? ((nontrivialDone / nontrivial.length) * 100).toFixed(1) : '—'}%**（${nontrivialDone}/${nontrivial.length}）`,
        ]
      : []),
    ...(predAgg
      ? [
          '',
          '## 多目标集合（预测臂）',
          '',
          `- 注入 ${predAgg.injections} 次 / 槽次 ${predAgg.injected}（其中续用 ${predAgg.carried}）⇒ 新目标 **${predAgg.newGoals}**；平均集合 **${predAgg.avgSetSize.toFixed(2)}** 个，多目标注入占比 **${(predAgg.multiInjectionRate * 100).toFixed(1)}%**`,
          `- 目标类型直方图（GoalToken）：${predAgg.typeInjected.map((n, i) => `${GOAL_TYPE_NAMES[i]} ${n}`).join(' · ')}`,
          `- P1d 原始类直方图：${
            Object.entries(predAgg.rawTypeInjected)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, n]) => `${k} ${n}`)
              .join(' · ') || '—'
          }`,
          `- **completion_incl_kill（判门主体）：${(predAgg.completionInclKillRate * 100).toFixed(1)}%**（到达 ${predAgg.completed} + 击杀 ${predAgg.killed} / ${predAgg.newGoals}，分母含顶掉）`,
          `- completion_of_closed（诊断）：${(predAgg.completionOfClosed * 100).toFixed(1)}% · completion_excl_churn（**只报不判**：分母去顶掉）：${(predAgg.completionExclChurn * 100).toFixed(1)}%`,
          `- 顶掉率：${(predAgg.churnRate * 100).toFixed(1)}%（${predAgg.superseded}/${predAgg.newGoals}）· 不可达率：${(predAgg.unreachableRate * 100).toFixed(1)}%（${predAgg.unreachable}/${predAgg.newGoals}）`,
          `- 到达口径（不含击杀）：${(predAgg.completionRate * 100).toFixed(1)}%（${predAgg.completed}/${predAgg.newGoals}）`,
          `- 弹槽拆分：完成 ${predAgg.completed} / 不可达 ${predAgg.unreachable} / 超时 ${predAgg.expired} / A1失效 ${predAgg.invalid} / 目标已消灭 ${predAgg.targetGone} / 被下次注入顶掉 ${predAgg.superseded} / 局终未结算 ${predAgg.pending}`,
          `- **命中 ${predAgg.hits} 次 / 击杀 ${predAgg.targetGone} 次**（现阶段 SHOOT/HUNT 以命中为完成，不要求击杀）`,
          `- **首目标完成率（到达/命中/击杀）：${(predAgg.firstGoalCompletionRate * 100).toFixed(1)}%**（${done.length}/${attempted}）`,
          `- 首目标按目标归因：命中 **${predAgg.firstGoalHits}** / 击杀 **${predAgg.firstGoalKills}**（被下次注入顶掉后仍算）`,
          `- 槽位 注入/完成：slot0 ${predAgg.slotInjected[0]}/${predAgg.slotCompleted[0]} · slot1 ${predAgg.slotInjected[1]}/${predAgg.slotCompleted[1]} · slot2 ${predAgg.slotInjected[2]}/${predAgg.slotCompleted[2]} · slot3 ${predAgg.slotInjected[3]}/${predAgg.slotCompleted[3]}`,
          `- 低置信兜底（无类过阈值 ⇒ 只退到有敌可指的实体目标）：${(predAgg.fallbackRate * 100).toFixed(1)}% 次注入`,
          `- **A1 实体跟踪**：跟踪 ${predAgg.entityTicks} 拍，其中跟踪目标丢失（id 解析不到）**${(predAgg.entityTicks ? (predAgg.entityStaleTicks / predAgg.entityTicks) * 100 : 0).toFixed(1)}%**（${predAgg.entityStaleTicks} 拍）；重锚 ${predAgg.reanchors} 次 / 单拍失配 ${predAgg.mismatches} 次（${(predAgg.entityTicks ? (predAgg.mismatches / predAgg.entityTicks) * 100 : 0).toFixed(2)}%）/ valid=0 ${predAgg.invalid} 个 / 目标已消灭 ${predAgg.targetGone} 个 / id 切换 ${predAgg.idSwitches} 次`,
          `- 实体目标「注入格漂移」（settle 时旧口径）：${predAgg.entityDrift}/${predAgg.entityTargets}`,
          `- 槽指针指空（未入集合）：${predAgg.noTarget}`,
          `- **目标持久化（TTL=${predAgg.goalTtl} 拍）**：保留 ${predAgg.persisted} 次，其中 TTL 内完成 **${predAgg.ttlCompleted}** 个`,
          `- 弹槽计数不变式破坏：${predAgg.statMismatch} 次（应恒为 0）`,
        ]
      : []),
    '',
    '> 躲弹层（dodge-l0）默认开启，A/B 用 `--no-dodge`（G1 配对零点）；死亡数偏高是预期，主判只看 completion。',
  ].join('\n')
  writeFileSync(join(outDir, 'floor.md'), md, 'utf8')
  console.log(md)
  predictor?.close()
}

void main()

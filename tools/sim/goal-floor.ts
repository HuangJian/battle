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
 */
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { CELL } from '../../src/constants'
import { genId } from '../../src/game/World'
import {
  GoalController,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  type GoalTokenLike,
} from '../../src/nn/goal-controller'
import { findPath } from '../../src/utils/pathfind'
import { isPassable } from '../../src/utils/grid-search'
import { ObsEncoder } from '../../src/nn/obs-encoder'
import { join as pathJoin } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const N = 25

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
  /** 预测间隔（拍）= plan §3.3.5 的最小重规划间隔 δ。 */
  readonly every = 30

  constructor(weights: string) {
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

  /** 返回 GoalToken 的 (type, cell)；模型前向在 Python 侧，TS 只编码观测。 */
  async predict(encoder: ObsEncoder, world: World): Promise<{ type: number; cell: number }> {
    const f32 = (a: Float32Array): string =>
      Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64')
    const u8 = (a: Uint8Array): string => Buffer.from(a).toString('base64')
    const tanks = world.allTanks
    const enemyCells: number[][] = []
    for (let i = 0; i < tanks.length && enemyCells.length < 4; i++) {
      const tk = tanks[i]!
      if (!tk.alive || tk.kind === 'player') continue
      enemyCells.push([Math.floor(tk.x / CELL), Math.floor(tk.y / CELL)])
    }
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
      type?: number
      cell?: number
      error?: string
    }
    if (out.error) throw new Error(`predictor: ${out.error}`)
    return { type: out.type!, cell: out.cell! }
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
  const controller = new GoalController(world, { replanEvery: 10000 })
  const sim = new Simulation(world, controller)
  const goals: GoalTokenLike[] = [
    { type: pickupGoals ? GOAL_PICKUP : GOAL_NAVIGATE, targetKind: 1, cell: goalCell },
  ]
  controller.setGoals(goals)

  const debug = process.argv.includes('--debug')
  const encoder = new ObsEncoder()
  let predicted: { type: number; cell: number } | null = null
  const predDists: number[] = []
  const lives0 = world.lives
  const gc = goalCell % N
  const gr = (goalCell / N) | 0
  let reason: EpisodeResult['reason'] = 'timeout'
  let t = 0
  for (; t < ticks; t++) {
    sim.tick()
    controller.endFrame()
    if (predictor && t % predictor.every === 0) {
      encoder.encode(world)
      predicted = await predictor.predict(encoder, world)
      const pl = world.player!
      predDists.push(
        Math.abs((predicted.cell % N) - Math.floor(pl.x / CELL)) +
          Math.abs(Math.floor(predicted.cell / N) - Math.floor(pl.y / CELL)),
      )
      controller.setGoals(
        predicted.type === 6 ? [] : [{ type: predicted.type, targetKind: 1, cell: predicted.cell }],
      )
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
      // 预测臂口径：判「模型当前命令的那个目标」有没有被走到，不是采样目标。
      if (predicted && predicted.type !== 6) {
        const pc = predicted.cell % N
        const pr = (predicted.cell / N) | 0
        if (pc >= c && pc <= c + 1 && pr >= r && pr <= r + 1) {
          reason = 'complete'
          break
        }
      }
    } else if (pickupGoals) {
      const stillThere = world.powerUps.some((pu) => pu.id === pickupId && pu.alive)
      if (!stillThere) {
        reason = 'complete'
        break
      }
    } else if (gc >= c && gc <= c + 1 && gr >= r && gr <= r + 1) {
      reason = 'complete'
      break
    }
  }
  return {
    stage,
    seed,
    goalCell,
    completed: reason === 'complete',
    ticks: t,
    reason,
    livesLost: Math.max(0, lives0 - world.lives),
    unreachable: controller.stats.unreachable,
    predictedType: predicted?.type ?? null,
    predDistMean: predDists.length ? predDists.reduce((a, b) => a + b, 0) / predDists.length : null,
  }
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

  const predictor = predictorArg ? new Predictor(predictorArg) : null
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
  const done = results.filter((r) => r.reason === 'complete')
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
    ...(predictor
      ? [
          `- 预测目标距玩家均值：${distMean?.toFixed(2) ?? '—'} 格（<6 格算短目标，易虚高）`,
          `- **非平凡目标（≥6 格）completion：${nontrivial.length ? ((nontrivialDone / nontrivial.length) * 100).toFixed(1) : '—'}%**（${nontrivialDone}/${nontrivial.length}）`,
        ]
      : []),
    '',
    '> v1 无躲弹层（见 `docs/nn/p2-executor.md §4`），死亡数偏高是预期；主判只看 completion。',
  ].join('\n')
  writeFileSync(join(outDir, 'floor.md'), md, 'utf8')
  console.log(md)
  predictor?.close()
}

void main()

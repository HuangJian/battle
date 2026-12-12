/**
 * human-goal-game-run.ts — 「重放人类目标」整局臂的单局执行体（CLI / worker 共用）。
 *
 * 与 `human-goal-base.ts` 的区别：不从危险段快照起跑，而是从**人类录像的开局世界**
 * （`replay.initialSnapshot`）起跑；目标来自人类标签（每 `every` 拍注入一次），
 * 执行器 = Rule AI 面板缺省（`auto-goal-game-run.ts::makeCtl`），一直到
 * `stageclear` / 基地被拆 / 玩家阵亡 / 预算用尽。
 *
 * 用途：把「目标层缺口」与「执行层缺口」分开量 —— 若人类目标能让同一执行器赢到人类水平，
 * 剩余差距就在目标层；否则在执行层。标签的实体目标用 `matchKey` 在**执行器世界**重锚
 * （`buildGoalsFromLabels`），不拿人类局的 `genId`。
 */
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_SHOOT, GOAL_PICKUP } from '../../../src/ai/rule'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import { centerCell } from '../../../src/ai/rule/grid'
import { matchKeyOf, unpackMatchKey } from '../../../src/ai/rule/goal-set'
import type { GoalTokenLike } from '../../../src/ai/rule/types'
import type { Tank } from '../../../src/types'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import {
  goalOptionsOf,
  makeCtl,
  defaultGameTask,
  TYPE_NAMES,
  type GameTask,
} from './auto-goal-game-run'
import {
  buildSpecs,
  emptyGameLabels,
  ingestLabelsFile,
  labelsAt,
  setupWorld,
  type GameInput,
  type TokenSpec,
} from './goal-human-floor'
import { resolveEntityByMatchKey, type GameLabels } from './goal-human-map'

export interface HumanGoalTask extends GameTask {
  /** 该局标签文件（`labels.ndjson` 按 game 切好的一行一 tick）。 */
  labelsFile: string
  /** 目标过滤：`all` = 标签全集；`combat` = 只留 HUNT/DEFEND/SHOOT/PICKUP；
   *  `primary` = 每拍只取一个主目标；`oracle` = **只借人类的目标选择**（主 HUNT 换成人类在打的敌人），
   *  其余（守位/拾取/兜底）仍走 `inferGoals`，用来分离「选谁」与「怎么打」。 */
  goalMode: 'all' | 'combat' | 'primary' | 'oracle'
}

export interface HumanGoalRow {
  id: number
  game: number
  stage: number
  win: boolean
  baseDead: boolean
  dead: boolean
  endState: string
  ticks: number
  kills: number
  playerDeaths: number
  injects: number
  unmappable: number
  /** 每种目标类型的注入次数（诊断）。 */
  goalTypes: Record<string, number>
  trace: string[]
}

const COMBAT = new Set([GOAL_HUNT, GOAL_DEFEND, GOAL_SHOOT, GOAL_PICKUP])
const PRIMARY_ORDER = [GOAL_DEFEND, GOAL_PICKUP, GOAL_SHOOT, GOAL_HUNT, 5, 4]

function filterSpecs(specs: TokenSpec[], mode: HumanGoalTask['goalMode']): TokenSpec[] {
  if (mode === 'all') return specs
  return specs.map((s) => {
    if (mode === 'combat') return { ...s, goals: s.goals.filter((g) => COMBAT.has(g.type)) }
    let pick: TokenSpec['goals'][number] | null = null
    for (const type of PRIMARY_ORDER) {
      const hit = s.goals.find((x) => x.type === type)
      if (hit) {
        pick = hit
        break
      }
    }
    return { ...s, goals: pick ? [pick] : [] }
  })
}

export function runHumanGoalTask(task: HumanGoalTask): HumanGoalRow {
  const parsed = parseReplayFile(task.line)
  if ('error' in parsed) throw new Error(`game ${task.game}: ${parsed.error}`)
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const maxTicks = Math.min(task.ticks, frames + 2400)
  const game: GameInput = {
    game: task.game,
    stage: replay.initialSnapshot.stageIndex ?? replay.metadata?.stage ?? 0,
    replay,
    lines: task.line,
  }
  // 标签：只读该局切片，避免每局解析 294MB 全量文件。
  const gl = emptyGameLabels(Math.min(task.ticks, frames))
  const byGame = new Map<number, GameLabels>([[task.game, gl]])
  ingestLabelsFile(task.labelsFile, byGame)
  const w = setupWorld(replay)
  const total = w.enemiesTotal
  const ctl = makeCtl(w, task)
  const sim = new Simulation(w, ctl)
  const goalTypes: Record<string, number> = {}
  let playerDeaths = 0
  let injects = 0
  let unmappable = 0
  let k = 0
  if (task.goalMode === 'oracle') {
    // 目标层 oracle：主 HUNT 换成人类当时在打的那辆车（在本世界重锚），其余仍由 inferGoals 决定。
    let lastSig = ''
    let lastDecision = -1000
    let prevGoals: GoalTokenLike[] = []
    for (k = 1; k <= maxTicks; k++) {
      if (k === 1 || k - lastDecision >= task.every) {
        const goals = oracleGoals(w, gl, Math.min(k - 1, gl.ticks - 1), task, prevGoals)
        const sig = goals
          .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
          .join('|')
        if (goals.length > 0 && !ctl.baseFallbackActive && (sig !== lastSig || k === 1)) {
          ctl.setGoals(goals)
          prevGoals = goals
          lastDecision = k
          lastSig = sig
          injects += 1
          for (const g of goals) {
            const name = TYPE_NAMES[g.type] ?? String(g.type)
            goalTypes[name] = (goalTypes[name] ?? 0) + 1
          }
        }
      }
      sim.tick()
      ctl.endFrame()
      for (const ev of w.consumeEvents()) {
        if (ev.type === 'tank_destroyed' && ev.tank.isPlayer && ev.by === 'enemy') playerDeaths += 1
      }
      if (w.state !== 'playing') break
    }
    return {
      id: task.id,
      game: task.game,
      stage: game.stage,
      win: w.state === 'stageclear',
      baseDead: w.tileMap.isBaseDestroyed(),
      dead: !w.player?.alive,
      endState: w.state,
      ticks: k,
      kills: total - w.enemiesRemaining,
      playerDeaths,
      injects,
      unmappable,
      goalTypes,
      trace: [],
    }
  }
  const build = buildSpecs(game, gl, maxTicks, task.every)
  const specs =
    task.goalMode === 'all'
      ? build.specs
      : filterSpecs(build.specs, task.goalMode).filter((s) => s.goals.length > 0)
  unmappable = build.unmappable
  let specIdx = 0
  for (k = 1; k <= maxTicks; k++) {
    if (k - 1 === specs[specIdx]?.tick) {
      const spec = specs[specIdx]!
      specIdx += 1
      ctl.setGoals(
        spec.goals.map((g) => ({
          type: g.type,
          targetKind: g.targetKind,
          cell: g.cell,
          slot: g.slot,
          matchKey: g.matchKey,
        })),
      )
      for (const g of spec.goals) {
        const name = TYPE_NAMES[g.type] ?? String(g.type)
        goalTypes[name] = (goalTypes[name] ?? 0) + 1
      }
    }
    sim.tick()
    ctl.endFrame()
    for (const ev of w.consumeEvents()) {
      if (ev.type === 'tank_destroyed' && ev.tank.isPlayer && ev.by === 'enemy') playerDeaths += 1
    }
    if (w.state !== 'playing') break
  }
  return {
    id: task.id,
    game: task.game,
    stage: game.stage,
    win: w.state === 'stageclear',
    baseDead: w.tileMap.isBaseDestroyed(),
    dead: !w.player?.alive,
    endState: w.state,
    ticks: k,
    kills: total - w.enemiesRemaining,
    playerDeaths,
    injects: specIdx,
    unmappable: build.unmappable,
    goalTypes,
    trace: [],
  }
}

/** 人类在该拍打的那辆车（SHOOT 优先、其次 HUNT），在执行器世界里按 matchKey 重锚；找不到 ⇒ null。 */
function humanTargetAt(w: World, gl: GameLabels, tick: number): Tank | null {
  if (tick < 0 || tick >= gl.ticks) return null
  const labels = labelsAt(gl, tick)
  for (const type of [6, 7] as const) {
    for (const l of labels) {
      if (l.type !== type) continue
      const raw = l.meta?.matchKey
      const mk = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : 0
      if (!Number.isFinite(mk) || mk <= 0) continue
      const key = unpackMatchKey(mk)
      const t = resolveEntityByMatchKey(
        w,
        mk,
        { col: key.cell26 % 26, row: (key.cell26 / 26) | 0 },
        3,
      )
      if (t) return t
    }
  }
  return null
}

/** oracle 目标集：`inferGoals` 的结果里，把主 HUNT 换成人类在打的那辆车。 */
function oracleGoals(
  w: World,
  gl: GameLabels,
  tick: number,
  task: HumanGoalTask,
  prev: GoalTokenLike[],
): GoalTokenLike[] {
  const base = inferGoals(w, { ...goalOptionsOf(task), prev })
  const hum = humanTargetAt(w, gl, tick)
  if (!hum) return base
  const c = centerCell(hum)
  const hunt: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(hum.aiState?.level, !!hum.bonus, c.col, c.row),
    trackId: hum.id,
  }
  const idx = base.findIndex((g) => g.type === GOAL_HUNT)
  if (idx < 0) return [...base, hunt]
  const out = base.slice()
  out[idx] = hunt
  return out
}

/** 供诊断脚本复用：直接给一个标签文件 + 录像行跑一局（不做 worker 包装）。 */
export function runHumanGoalOnce(
  game: number,
  line: string,
  labelsFile: string,
  opts: { every?: number; ticks?: number; goalMode?: HumanGoalTask['goalMode'] } = {},
): HumanGoalRow {
  const base = defaultGameTask(game, line, 0)
  return runHumanGoalTask({
    ...base,
    ticks: opts.ticks ?? base.ticks,
    every: opts.every ?? base.every,
    labelsFile,
    goalMode: opts.goalMode ?? 'all',
  })
}

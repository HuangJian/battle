/**
 * auto-goal-game-run.ts — 整局面板的单局执行体（CLI 与 Worker 共用）。
 *
 * 一局 = 从人类录像的开局世界（`initialSnapshot`）起跑，目标每 `every` 拍由
 * `inferGoals(world)` 重算，其余交给 `GoalController`。纯函数：fresh World + 录像输入，
 * 无跨局共享状态（AGENTS §2.2/§2.3）⇒ 并行与串行结果一致（唯一差别是进程级 id 计数）。
 */
import { Simulation } from '../../../src/game/Simulation'
import { GoalController } from '../../../src/nn/goal-controller'
import { inferGoals } from '../../../src/nn/goal/auto-goal'
import { centerCell } from '../../../src/nn/goal/grid'
import type { GoalTokenLike } from '../../../src/nn/goal/types'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/nn/goal/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/nn/goal/threat'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import type { World } from '../../../src/game/World'
import { setupWorld } from './goal-human-floor'

export interface GameTask {
  id: number
  game: number
  /** 录像 NDJSON 的整行（worker 自己解析，避免把 Replay 对象搬来搬去）。 */
  line: string
  every: number
  ticks: number
  pickupRadius: number
  pickupFirstRadius: number
  shoot: boolean
  shootMode: 'spot' | 'enemy'
  shootHold: boolean
  opening: boolean
  openingWindow: number
  baseFallback: boolean
  iceCommit: boolean
  defendLos: boolean
  stick: number
  nearBaseDist: number
  closeRadius: number
  closeBaseSlack: number
  defendDist: number
  ringDanger: number
  /** 逐拍打印（只在串行 CLI 里用；worker 恒为 -1）。 */
  traceEvery: number
}

export interface GameRow {
  id: number
  game: number
  stage: number
  win: boolean
  baseDead: boolean
  dead: boolean
  endState: string
  ticks: number
  kills: number
  shots: number
  firstKill: number
  injects: number
  defInj: number
  openGoal: string
  baseHp: number
  humanWin: boolean
  humanBaseDead: boolean
  humanTicks: number
  /** 基地第一次挨打的拍（-1 = 没挨打）与被打掉时的现场。 */
  firstBaseHit: number
  lossTick: number
  /** 基地被拆那一拍：玩家离基地几格 / 8 格内活敌数 / 距上次 DEFEND 注入多少拍。 */
  lossPlayerD: number
  lossNear: number
  lossDefAge: number
  /** 逐拍轨迹（只有 `traceEvery > 0` 时非空）。 */
  trace: string[]
}

export const TYPE_NAMES: Record<number, string> = {
  1: 'DEFEND',
  2: 'ATTACK',
  3: 'PICKUP',
  4: 'CARVE',
  5: 'NAVIGATE',
  6: 'HOLD',
  7: 'SHOOT',
  8: 'HUNT',
}

export function makeCtl(w: World, task: GameTask): GoalController {
  return new GoalController(w, {
    replanEvery: 30,
    stallAbandonTicks: 0,
    dodge: false,
    shootMinScore: BLIND_MIN_PROB,
    leadMinProb: LEAD_MIN_PROB,
    crossWait: true,
    turnFire: true,
    turnFireRelease: false,
    threatAvoid: true,
    threatLanePenalty: THREAT_LANE_PENALTY,
    threatLaneCells: THREAT_LANE_MAX_CELLS,
    threatHold: false,
    threatStep: true,
    stopFire: false,
    holdFire: true,
    turnDefer: true,
    holdFireSafe: false,
    holdFireSlackExit: false,
    holdFireOpen: false,
    fireStep: true,
    fireStepToward: true,
    laneStep: false,
    laneWait: false,
    coverStop: false,
    laneTiming: false,
    routeClear: false,
    fireRoute: true,
    coverRoute: false,
    slackCombat: true,
    breachFire: false,
    huntLoose: false,
    baseFlatFace: 0,
    stanceHold: 0,
    stanceHoldRange: 0,
    huntAnyTarget: true,
    threatStepHunt: false,
    muzzleGate: false,
    muzzleGateTicks: 12,
    huntRelaxMatch: true,
    huntSafeStance: false,
    turnFireHunt: false,
    huntEscort: false,
    blockAim: false,
    faceWaitBreak: false,
    opfireHunt: false,
    huntNearStance: true,
    huntSoloTune: true,
    huntEvade: true,
    huntBaseFallback: task.baseFallback,
    huntIceCommit: task.iceCommit,
  })
}

export function runGameTask(task: GameTask): GameRow {
  const parsed = parseReplayFile(task.line)
  if ('error' in parsed) throw new Error(`game ${task.game}: ${parsed.error}`)
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const budget = Math.min(task.ticks, frames + 2400)
  // --- 人类臂：同一初始世界，原始录像输入。结局是同世界对照。
  let humanWin = false
  let humanBaseDead = false
  let humanTicks = 0
  const humanTrace: { col: number; row: number; hp: number }[] = []
  {
    const hw = setupWorld(replay)
    const hi = new ReplayInput(replay.frames)
    const hsim = new Simulation(hw, hi)
    hsim.input2 = hi.input2 ?? null
    for (humanTicks = 0; humanTicks < budget; humanTicks++) {
      hsim.tick()
      hi.advance()
      hw.consumeEvents()
      if (task.traceEvery > 0) {
        const p = hw.player
        humanTrace.push({
          col: p ? Math.floor((p.x + p.w / 2) / 16) : -1,
          row: p ? Math.floor((p.y + p.h / 2) / 16) : -1,
          hp: hw.baseHp,
        })
      }
      if (hw.state !== 'playing') break
    }
    humanWin = hw.state === 'stageclear'
    humanBaseDead = hw.tileMap.isBaseDestroyed()
  }
  // --- 规则目标臂。
  const w = setupWorld(replay)
  const total = w.enemiesTotal
  const ctl = makeCtl(w, task)
  const sim = new Simulation(w, ctl)
  let injects = 0
  let defInj = 0
  let lastSig = ''
  let lastDecision = -1000
  let lastDefTick = -1
  let openGoal = '-'
  let firstKill = -1
  let firstBaseHit = -1
  let lossTick = -1
  let lossPlayerD = -1
  let lossNear = -1
  let lossDefAge = -1
  let prevGoals: GoalTokenLike[] = []
  const trace: string[] = []
  let k = 0
  for (k = 1; k <= budget; k++) {
    if (k === 1 || k - lastDecision >= task.every) {
      const goals = inferGoals(w, {
        pickupRadius: task.pickupRadius,
        pickupFirstRadius: task.pickupFirstRadius,
        shoot: task.shoot,
        shootMode: task.shootMode,
        shootHold: task.shootHold,
        opening: task.opening,
        openingWindow: task.openingWindow,
        defendLos: task.defendLos,
        stick: task.stick,
        nearBaseDist: task.nearBaseDist,
        closeRadius: task.closeRadius,
        closeBaseSlack: task.closeBaseSlack,
        defendDist: task.defendDist,
        ringDanger: task.ringDanger,
        prev: prevGoals,
      })
      const sig = goals
        .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
        .join('|')
      if (goals.length > 0 && !ctl.baseFallbackActive && (sig !== lastSig || k === 1)) {
        if (openGoal === '-') {
          openGoal = goals.map((g) => TYPE_NAMES[g.type] ?? String(g.type)).join('+')
        }
        if (goals.some((g) => g.type === 1)) {
          defInj += 1
          lastDefTick = k
        }
        ctl.setGoals(goals)
        prevGoals = goals.slice()
        injects += 1
        lastDecision = k
        lastSig = sig
      }
    }
    if (task.traceEvery > 0 && k % task.traceEvery === 0) {
      const p = w.player
      const pc = p ? `${Math.floor((p.x + p.w / 2) / 16)},${Math.floor((p.y + p.h / 2) / 16)}` : '-'
      const h = humanTrace[k - 1]
      const act = ctl.activeGoal
      const gs = ctl.goals
        .map(
          (g) =>
            `${TYPE_NAMES[g.type] ?? g.type}${
              g.trackId !== undefined
                ? `#${g.trackId}`
                : g.cell !== undefined
                  ? `@${g.cell % 25},${Math.floor(g.cell / 25)}`
                  : ''
            }`,
        )
        .join(' ')
      const en = w.allTanks
        .filter((t) => t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0)
        .map((t) => {
          const c = Math.floor((t.x + t.w / 2) / 16)
          const r = Math.floor((t.y + t.h / 2) / 16)
          return `${t.id}@${c},${r}(d${Math.abs(c - 12) + Math.abs(r - 24)},hp${t.hp})`
        })
        .join(' ')
      trace.push(
        `k=${k} p=${pc} hp=${w.baseHp} act=${
          act ? `${TYPE_NAMES[act.type] ?? act.type}:${act.trackId ?? act.cell ?? '-'}` : 'HOLD'
        } goals=[${gs}] human=${h ? `${h.col},${h.row}/hp${h.hp}` : '-'} E=${en}`,
      )
    }
    const hpBefore = w.baseHp
    sim.tick()
    ctl.endFrame()
    if (firstBaseHit < 0 && w.baseHp < hpBefore) firstBaseHit = k
    for (const ev of w.consumeEvents()) {
      if (
        firstKill < 0 &&
        ev.type === 'tank_destroyed' &&
        ev.by === 'player' &&
        ev.tank.allegiance === 'enemy'
      ) {
        firstKill = k
      } else if (ev.type === 'base_destroyed' && lossTick < 0) {
        lossTick = k
        const p = w.player
        lossPlayerD = p ? Math.abs(centerCell(p).col - 12) + Math.abs(centerCell(p).row - 24) : -1
        let near = 0
        for (const t of w.allTanks) {
          if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
          const c = centerCell(t)
          if (Math.abs(c.col - 12) + Math.abs(c.row - 24) <= 8) near += 1
        }
        lossNear = near
        lossDefAge = lastDefTick < 0 ? -1 : k - lastDefTick
      }
    }
    if (w.state !== 'playing') break
  }
  return {
    id: task.id,
    game: task.game,
    stage: w.stageIndex,
    win: w.state === 'stageclear',
    baseDead: w.tileMap.isBaseDestroyed(),
    dead: !w.player?.alive,
    endState: w.state,
    ticks: k,
    kills: total - w.enemiesRemaining,
    shots: ctl.stats.shots,
    firstKill,
    injects,
    defInj,
    openGoal,
    baseHp: w.baseHp,
    humanWin,
    humanBaseDead,
    humanTicks,
    firstBaseHit,
    lossTick,
    lossPlayerD,
    lossNear,
    lossDefAge,
    trace,
  }
}

/**
 * last-shoot-cmp-run.ts — 每局**最后一段 SHOOT 段首**接管 → 终局的逐阶段对照。
 *
 * 两条臂（同一世界快照、同一预算）：
 *   · 人类臂 = 原始录像继续输入到终局；
 *   · 规则臂 = 段内注入人类 SHOOT 目标（玩家当前格），段后交回 `inferGoals` 自己打。
 *
 * 逐 tick 记两个「目标集签名」：人类 = 该拍 v2 标签的类型集合（FREEZE/空标签沿用上一拍），
 * 规则 = 该拍 `inferGoals` 输出的类型集合。签名变化即一个新阶段；每阶段记拍数 / 击杀 /
 * 基地掉血 / 玩家掉血 / 玩家离基地距离，供 `last-shoot-cmp.ts` 汇总。
 */
import { readFileSync } from 'node:fs'
import { Simulation } from '../../../src/game/Simulation'
import { GOAL_DEFEND, GOAL_SHOOT, type GoalController } from '../../../src/ai/rule'
import { inferGoals } from '../../../src/ai/rule/auto-goal'
import { tankCell } from '../../../src/ai/rule/grid'
import type { GoalTokenLike } from '../../../src/ai/rule/types'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { World } from '../../../src/game/World'
import { makeCtl, defaultGameTask, goalOptionsOf, TYPE_NAMES } from './auto-goal-game-run'
import { V2_TO_GOAL } from './goal-human-map'
import { setupWorld } from './goal-human-floor'
import { shootSegmentsOf } from './last-shoot-cmp-labels'

export interface CmpTask {
  id: number
  game: number
  line: string
  labelsFile: string
  over?: Record<string, number | boolean>
  every?: number
  /** 从倒数第几段 SHOOT 接管（0 = 最后一段，1 = 倒数第二段）。 */
  segBack?: number
}

export interface Phase {
  /** `DEFEND+HUNT` 这类类型集合签名。 */
  sig: string
  ticks: number
  kills: number
  baseDmg: number
  hpDmg: number
  /** 规则臂开火次数（人类臂没有这个读数，恒 0）。 */
  shots: number
  /** 玩家离基地的平均曼哈顿格距。 */
  dBase: number
}

export interface CmpRow {
  game: number
  start: number
  end: number
  aliveAtStart: number
  baseHpAtStart: number
  playerHpAtStart: number
  enemiesLeftAtStart: number
  hWin: boolean
  hBaseDead: boolean
  hDead: boolean
  hTicks: number
  hKills: number
  hBaseHpEnd: number
  hHpEnd: number
  rWin: boolean
  rBaseDead: boolean
  rDead: boolean
  rTicks: number
  rKills: number
  rBaseHp: number
  rHp: number
  /** 两个臂的目标集阶段（从段首起）。 */
  hPhases: Phase[]
  rPhases: Phase[]
  /** 逐 tick 目标集一致率（仅两边都有签名的拍）。 */
  agreeSet: number
  agreePrimary: number
  cmpTicks: number
  rShots: number
  rShootTicks: number
  rExitAtStart: string
  hDBase: number
  rDBase: number
  hFirstBaseHit: number
  rFirstBaseHit: number
}

/** v2 标签类型 → 执行器类型；FREEZE 不入集。 */
function mappedTypes(types: number[]): number[] {
  const out: number[] = []
  for (const t of types) {
    const g = V2_TO_GOAL[t]
    if (g !== undefined && !out.includes(g)) out.push(g)
  }
  return out.sort((a, b) => a - b)
}

export function sigOf(types: number[]): string {
  if (types.length === 0) return 'HOLD'
  return types.map((t) => TYPE_NAMES[t] ?? `T${t}`).join('+')
}

function primaryOf(sig: string): string {
  const i = sig.indexOf('+')
  return i < 0 ? sig : sig.slice(0, i)
}

/** 每拍的人类目标集签名（空标签 / 只有 FREEZE ⇒ 沿用上一拍）。 */
function loadHumanSigs(path: string): Map<number, string> {
  const out = new Map<number, string>()
  let prev = 'HOLD'
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return out
  }
  for (const line of text.split(/\r?\n/)) {
    if (line.length < 10) continue
    let rec: { tick?: number; labels?: Array<{ type?: number }> }
    try {
      rec = JSON.parse(line) as { tick?: number; labels?: Array<{ type?: number }> }
    } catch {
      continue
    }
    if (typeof rec.tick !== 'number' || !Array.isArray(rec.labels)) continue
    const types: number[] = []
    for (const l of rec.labels) if (typeof l.type === 'number') types.push(l.type)
    const mapped = mappedTypes(types)
    if (mapped.length > 0) prev = sigOf(mapped)
    out.set(rec.tick, prev)
  }
  return out
}

class PhaseRec {
  list: Phase[] = []
  private cur: Phase | null = null
  private dBaseSum = 0
  add(
    sig: string,
    d: { kills: number; baseDmg: number; hpDmg: number; shots: number; dBase: number },
  ): void {
    if (!this.cur || this.cur.sig !== sig) {
      this.cur = { sig, ticks: 0, kills: 0, baseDmg: 0, hpDmg: 0, shots: 0, dBase: 0 }
      this.list.push(this.cur)
      this.dBaseSum = 0
    }
    this.cur.ticks += 1
    this.cur.kills += d.kills
    this.cur.baseDmg += d.baseDmg
    this.cur.hpDmg += d.hpDmg
    this.cur.shots += d.shots
    this.dBaseSum += d.dBase
    this.cur.dBase = this.dBaseSum / this.cur.ticks
  }
}

function dBaseOfPlayer(world: World): number {
  const p = world.player
  if (!p) return 0
  return Math.abs(Math.floor((p.x + 16) / 16) - 12) + Math.abs(Math.floor((p.y + 16) / 16) - 24)
}

export function runCmp(task: CmpTask): CmpRow | null {
  const parsed = parseReplayFile(task.line)
  if ('error' in parsed) return null
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const segs = shootSegmentsOf(task.labelsFile, frames - 80)
  if (segs.length === 0) return null
  const segIdx = segs.length - 1 - (task.segBack ?? 0)
  if (segIdx < 0) return null
  const seg = segs[segIdx]!
  const budget = frames + 2400
  const hSigs = loadHumanSigs(task.labelsFile)

  // ---- 人类臂：原录像打到终局，同时逐阶段记账 ----
  const hw = setupWorld(replay)
  const hi = new ReplayInput(replay.frames)
  const hsim = new Simulation(hw, hi)
  hsim.input2 = hi.input2 ?? null
  let aliveAtStart = -1
  let baseHpAtStart = -1
  let playerHpAtStart = -1
  let enemiesLeftAtStart = -1
  let snap: ReturnType<typeof cloneWorld> | null = null
  let hTicks = 0
  let hDBaseSum = 0
  let hDBaseN = 0
  let hFirstBaseHit = -1
  let hKilled = 0
  let hPrevKilled = 0
  let hPrevBase = 0
  let hPrevHp = 0
  const hPhases = new PhaseRec()
  for (hTicks = 1; hTicks <= budget; hTicks++) {
    hsim.tick()
    hi.advance()
    if (hTicks === seg.start) {
      const p = hw.player
      aliveAtStart = hw.allTanks.filter(
        (e) => e.alive && e.allegiance === 'enemy' && (e.spawnTimer ?? 0) <= 0,
      ).length
      baseHpAtStart = hw.baseHp
      playerHpAtStart = p?.hp ?? -1
      enemiesLeftAtStart = hw.enemiesRemaining
      snap = cloneWorld(hw)
      hKilled = hw.enemiesTotal - hw.enemiesRemaining
      hPrevKilled = hKilled
      hPrevBase = hw.baseHp
      hPrevHp = p?.hp ?? 0
    }
    if (hTicks >= seg.start) {
      const p = hw.player
      const d = dBaseOfPlayer(hw)
      hDBaseSum += d
      hDBaseN += 1
      if (hFirstBaseHit < 0 && hw.baseHp < baseHpAtStart) hFirstBaseHit = hTicks - seg.start
      const killed = hw.enemiesTotal - hw.enemiesRemaining
      const sig = hSigs.get(hTicks) ?? 'HOLD'
      hPhases.add(sig, {
        kills: killed - hPrevKilled,
        baseDmg: hPrevBase - hw.baseHp,
        hpDmg: hPrevHp - (p?.hp ?? 0),
        shots: 0,
        dBase: d,
      })
      hPrevKilled = killed
      hPrevBase = hw.baseHp
      hPrevHp = p?.hp ?? 0
    }
    if (hw.state !== 'playing') break
  }
  const hWin = (hw.state as string) === 'stageclear'
  const hBaseDead = hw.tileMap.isBaseDestroyed()
  const hDead = !hw.player?.alive
  if (!snap) return null
  const hBaseHpEnd = hw.baseHp
  const hHpEnd = hw.player?.hp ?? 0

  // ---- 规则臂：段首接管，注入人类 SHOOT，段后自己打到底 ----
  const w = setupWorld(replay)
  restoreWorld(w, snap)
  w.state = 'playing'
  const gameTask = defaultGameTask(task.game, task.line)
  gameTask.ticks = budget
  if (task.over) Object.assign(gameTask, task.over)
  // 接管面板：段首注入人类 SHOOT ⇒ 对齐参数（`shootAlignTakeoverOnly`）在此上下文生效。
  gameTask.takeover = true
  if (task.every) gameTask.every = task.every
  const ctl: GoalController = makeCtl(w, gameTask)
  const sim = new Simulation(w, ctl)
  let lastSig = ''
  let lastDecision = -1000
  let prevGoals: GoalTokenLike[] = []
  /** 上次目标集里带 DEFEND / defend 的拍（供 `inferGoals` 开「防守刚结束」窗口）。 */
  let lastDefendFrame = -1
  let rExitAtStart = '-'
  let rShootTicks = 0
  let rDBaseSum = 0
  let rDBaseN = 0
  let rFirstBaseHit = -1
  const baseHp0 = w.baseHp
  let rKilled = w.enemiesTotal - w.enemiesRemaining
  let rPrevKilled = rKilled
  let rPrevBase = w.baseHp
  let rPrevHp = w.player?.hp ?? 0
  let rPrevShots = ctl.stats.shots
  const rPhases = new PhaseRec()
  let ruleSig = 'HOLD'
  let agreeSet = 0
  let agreePrimary = 0
  let cmpTicks = 0
  let k = 0
  for (k = 1; k <= budget; k++) {
    const t = seg.start + k
    const inSeg = t <= seg.end
    const wantReplan = ctl.consumeReplan()
    if (k === 1 || k - lastDecision >= gameTask.every || wantReplan) {
      let goals: GoalTokenLike[]
      if (inSeg) {
        const cur = ctl.activeGoal
        const p = w.player
        const cell = p ? tankCell(p).col + 25 * tankCell(p).row : 0
        goals = [
          { type: GOAL_SHOOT, targetKind: 1, slot: 0, cell, untilFrame: 999999 } as GoalTokenLike,
        ]
        const stale = !cur || cur.type !== GOAL_SHOOT || (cur.cell ?? -1) !== cell
        if (goals.length > 0 && !ctl.baseFallbackActive && (stale || k === 1)) {
          ctl.setGoals(goals)
          lastDecision = k
          lastSig = `shoot:${cell}`
        }
      } else {
        goals = inferGoals(w, {
          ...goalOptionsOf(gameTask),
          prev: prevGoals,
          lastDefendFrame,
        })
        for (let gi = 0; gi < goals.length; gi++) {
          const g = goals[gi]!
          if (g.defend === true || g.type === GOAL_DEFEND) {
            lastDefendFrame = w.frame
            break
          }
        }
        const sig = goals
          .map((g) => `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}`)
          .join('|')
        if (goals.length > 0 && !ctl.baseFallbackActive && (sig !== lastSig || k === 1)) {
          ctl.setGoals(goals)
          lastDecision = k
          lastSig = sig
        }
      }
      prevGoals = goals
      const types = [...new Set(goals.map((g) => g.type))].sort((a, b) => a - b)
      ruleSig = sigOf(types)
    }
    sim.tick()
    ctl.endFrame()
    if (k === 1) {
      const g = ctl.activeGoal
      rExitAtStart = g ? (TYPE_NAMES[g.type] ?? '?') : 'HOLD'
    }
    if (ctl.activeGoal?.type === GOAL_SHOOT) rShootTicks += 1
    const p = w.player
    const d = dBaseOfPlayer(w)
    rDBaseSum += d
    rDBaseN += 1
    if (rFirstBaseHit < 0 && w.baseHp < baseHp0) rFirstBaseHit = k
    const killed = w.enemiesTotal - w.enemiesRemaining
    const hSig = hSigs.get(t)
    if (hSig !== undefined) {
      cmpTicks += 1
      if (hSig === ruleSig) agreeSet += 1
      if (primaryOf(hSig) === primaryOf(ruleSig)) agreePrimary += 1
    }
    rPhases.add(ruleSig, {
      kills: killed - rPrevKilled,
      baseDmg: rPrevBase - w.baseHp,
      hpDmg: rPrevHp - (p?.hp ?? 0),
      shots: ctl.stats.shots - rPrevShots,
      dBase: d,
    })
    rPrevKilled = killed
    rPrevBase = w.baseHp
    rPrevHp = p?.hp ?? 0
    rPrevShots = ctl.stats.shots
    w.consumeEvents()
    if (w.state !== 'playing') break
  }
  return {
    game: task.game,
    start: seg.start,
    end: seg.end,
    aliveAtStart,
    baseHpAtStart,
    playerHpAtStart,
    enemiesLeftAtStart,
    hWin,
    hBaseDead,
    hDead,
    hTicks: hTicks - seg.start,
    hKills: enemiesLeftAtStart - hw.enemiesRemaining,
    hBaseHpEnd,
    hHpEnd,
    rWin: (w.state as string) === 'stageclear',
    rBaseDead: w.tileMap.isBaseDestroyed(),
    rDead: !w.player?.alive,
    rTicks: k,
    rKills: enemiesLeftAtStart - w.enemiesRemaining,
    rBaseHp: w.baseHp,
    rHp: w.player?.hp ?? 0,
    hPhases: hPhases.list,
    rPhases: rPhases.list,
    agreeSet,
    agreePrimary,
    cmpTicks,
    rShots: ctl.stats.shots,
    rShootTicks,
    rExitAtStart,
    hDBase: hDBaseSum / Math.max(1, hDBaseN),
    rDBase: rDBaseSum / Math.max(1, rDBaseN),
    hFirstBaseHit,
    rFirstBaseHit,
  }
}

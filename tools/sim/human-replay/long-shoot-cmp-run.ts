/**
 * long-shoot-cmp-run.ts —— **每一段**长 SHOOT（人类标签延续 ≥ minLen 拍）的接管对照。
 *
 * 口径（用户 2026-12-15）：
 *   · 段 = 人类 v2 标签里 SHOOT(type 6) 的连续段（间隔 ≤2 拍合并）；只取 `end-start+1 ≥ minLen`；
 *   · 接管点 `t0 = start − back`（缺省 back=15）：世界重放到 t0 取快照；
 *   · 人类臂 = 同一快照继续播原始输入到段尾，窗口 [start, end] 记账；
 *   · 规则臂 = 同一快照，注入 t0 那一刻的人类目标集（SHOOT 归一为「玩家当前格」位置目标），
 *     之后每 `every` 拍由 `inferGoals` 自己重算，跑到段尾；
 *   · 主读数：规则**多快进入 SHOOT**（rEnterLag）、窗口内 SHOOT 拍数 / 最长连续段（对齐人类时长）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import {
  GOAL_DEFEND,
  GOAL_NAVIGATE,
  GOAL_SHOOT,
  type GoalController,
  type GoalTokenLike,
} from '../../../src/ai/rule'
import { inferGoals, baseThreatTank } from '../../../src/ai/rule/auto-goal'
import { defendThreats } from '../../../src/ai/rule/defend-threat'
import {
  anyInLine,
  basePressure,
  expectAtCell,
  uncoveredMuzzles,
} from '../../../src/ai/rule/goal-shoot'
import { dBaseOf } from '../../../src/ai/rule/goal-geom'
import { enemyLaneCovers } from '../../../src/ai/rule/threat'
import { tankCell } from '../../../src/ai/rule/grid'
import { HOLD_REINJECT_TICKS } from '../../../src/ai/rule/tuning'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import {
  defaultGameTask,
  goalOptionsOf,
  makeCtl,
  TYPE_NAMES,
  type GameTask,
} from './auto-goal-game-run'
import { buildGoalsFromLabels, V2, V2_TO_GOAL, type GoalLabel } from './goal-human-map'
import { setupWorld } from './goal-human-floor'
import { shootSegmentsOf } from './last-shoot-cmp-labels'
import { InputRecorder } from '../../../src/replay/InputRecorder'
import { TICK_MS } from '../../../src/constants'
import { serializeReplayFile } from '../../../src/replay/file'

export interface LongShootTask {
  id: number
  game: number
  line: string
  labelsFile: string
  segIndex: number
  /** SHOOT 段首（绝对 tick）。 */
  start: number
  /** SHOOT 段尾（绝对 tick，含）。 */
  end: number
  /** 提前接管拍数（t0 = start − back）。 */
  back: number
  /**
   * 胜率口径：规则臂从 t0 一直跑到关卡终局（state !== 'playing'），而不是段尾；
   * `end` 仍只用于窗口记账/持续比。缺省 false = 段尾。
   */
  untilEnd?: boolean
  /** untilEnd 时给规则臂的超帧余量（缺省 2400，与整局面板 frames+2400 同口径）。 */
  tail?: number
  every?: number
  over?: Record<string, number | boolean>
  trace?: boolean
  replayOut?: string
}

export interface Phase {
  sig: string
  ticks: number
  kills: number
  shots: number
  hits: number
  hitDmg: number
  dBase: number
}

export interface LongShootRow {
  game: number
  segIndex: number
  start: number
  end: number
  len: number
  t0: number
  /** t0 拍的人类标签签名（空/FREEZE 沿用上一拍）。 */
  preSig: string
  injectedSig: string
  injectedKept: boolean
  injectedActive: string
  /** 首次 activeGoal=SHOOT 的绝对 tick − start；负值 = 段首前就进了；-1 = 没进。 */
  rEnterLag: number
  rEnterK: number
  /** 窗口内 SHOOT 拍数 / 最长连续 SHOOT 拍数 / SHOOT 区间数。 */
  rShootTicks: number
  rLongestRun: number
  rRuns: number
  hShootTicks: number
  durRatio: number
  longestRatio: number
  rExitAtStart: string
  rFirstSwitchK: number
  hShots: number
  hHits: number
  hKills: number
  hDmg: number
  hBaseDmg: number
  hHpDmg: number
  /** 人类在 [1,end] 内首次出现 SHOOT 标签的绝对 tick；-1 = 没出现过。 */
  hSwitchTick?: number
  /** rEnterAbs − hSwitchTick：>0 = 比人类晚切进 SHOOT，<0 = 比人类早；NaN = 缺项。 */
  switchDelta?: number
  /** 窗口内「规则执行器 activeGoal=SHOOT」且「人类同拍标签含 SHOOT」的拍数（精确率分子）。 */
  shootBoth?: number
  /** 窗口实际记账拍数（双方臂可能提前结束）。 */
  hWinTicks?: number
  rWinTicks?: number
  hPressMean?: number
  hPressMax?: number
  hPressHigh?: number
  rPressMean?: number
  rPressMax?: number
  rPressHigh?: number
  /** SHOOT 拍上的基地掉血（人类按标签、规则按执行器 activeGoal）。 */
  hShootBaseDmg?: number
  rShootBaseDmg?: number
  rShots: number
  rHits: number
  rKills: number
  rDmg: number
  rBaseDmg: number
  rHpDmg: number
  agreeSet: number
  agreePrimary: number
  cmpTicks: number
  rEndState: string
  rTicks: number
  /** 终局口径：stageclear=clear；gameover=base（基地被拆）/died；其余=timeout。 */
  rOutcome: 'clear' | 'base' | 'died' | 'timeout'
  hEndState: string
  hOutcome: 'clear' | 'base' | 'died' | 'timeout'
  /** 规则臂终局时剩余敌车数（timeout 时 >0 = 未清场，用于分辨「慢」与「僵持」）。 */
  rLeft: number
  rBaseHpEnd: number
  /** 人类段首（task.start）玩家 2×2 左上格；-1 = 未知。 */
  hHoldCol: number
  hHoldRow: number
  /** 规则首次进入 SHOOT 时的据守格；-1 = 没进。 */
  rEntryHoldCol: number
  rEntryHoldRow: number
  /** 规则首次据守落点与人类段首落点的曼哈顿格距（-1 = 没进或缺项）。 */
  entryHoldDist: number
  /** 规则 SHOOT 且人类同拍 SHOOT 时，双方玩家格距（逐拍，诊断用）。 */
  stanceDists: number[]
  hPhases: Phase[]
  rPhases: Phase[]
  /** 执行器**实际** activeGoal 的阶段（窗口内；HOLD = 无目标）。 */
  actPhases: Phase[]
  /** 执行器统计增量（窗口内）。 */
  st: {
    switches: number
    targetGone: number
    unreachable: number
    invalid: number
    blockedShots: number
    blockedNoLane: number
    blockedNoSolution: number
    silentNoLane: number
    readyTicks: number
    shootIdleTicks: number
    firingTicks: number
  }
  /** 每次 replan 的「为什么不在/不续 SHOOT」门计数（诊断）。 */
  gates: Record<string, number>
  /** SHOOT→非 SHOOT 转换的原因分布（窗口内；按当拍世界状态回溯，诊断用）。 */
  exits: Record<string, number>
  trace?: string[]
}

function sigOfTypes(types: number[]): string {
  if (types.length === 0) return 'HOLD'
  const uniq = [...new Set(types)].sort((a, b) => a - b)
  return uniq.map((t) => TYPE_NAMES[t] ?? `T${t}`).join('+')
}

function mappedTypes(labels: readonly GoalLabel[]): number[] {
  const out: number[] = []
  for (const l of labels) {
    const g = V2_TO_GOAL[l.type]
    if (g !== undefined && !out.includes(g)) out.push(g)
  }
  return out.sort((a, b) => a - b)
}

function primaryOf(sig: string): string {
  const i = sig.indexOf('+')
  return i < 0 ? sig : sig.slice(0, i)
}

interface HumanLabels {
  sigs: string[]
  inject: GoalLabel[]
  injectSig: string
}

/** 逐拍人类签名 + 接管拍为止最后一份非 FREEZE 标签（注入用）。同 `last100-cmp-run` 口径。 */
function loadLabels(path: string, frames: number, start: number): HumanLabels | null {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const sigs = Array.from({ length: frames + 2 }, () => '')
  let prev = 'HOLD'
  let inject: GoalLabel[] = []
  let injectSig = 'HOLD'
  for (const line of text.split(/\r?\n/)) {
    if (line.length < 10) continue
    let rec: {
      tick?: number
      labels?: Array<{ type?: number; targetCol?: number; targetRow?: number; meta?: unknown }>
    }
    try {
      rec = JSON.parse(line) as typeof rec
    } catch {
      continue
    }
    if (typeof rec.tick !== 'number' || !Array.isArray(rec.labels)) continue
    const labels: GoalLabel[] = []
    for (const l of rec.labels) {
      if (typeof l.type !== 'number') continue
      labels.push({
        type: l.type,
        targetCol: l.targetCol ?? 0,
        targetRow: l.targetRow ?? 0,
        meta: l.meta as Record<string, number | string | boolean> | undefined,
      })
    }
    // 人类标签严格互斥：同一拍同时有 DEFEND 与 SHOOT 时，去掉 SHOOT。
    if (labels.some((l) => l.type === V2.DEFEND)) {
      for (let i = labels.length - 1; i >= 0; i--) {
        if (labels[i]!.type === V2.SHOOT) labels.splice(i, 1)
      }
    }
    const types = mappedTypes(labels)
    if (types.length > 0) {
      prev = sigOfTypes(types)
      if (rec.tick <= start) {
        inject = labels
        injectSig = prev
      }
    }
    if (rec.tick >= 0 && rec.tick < sigs.length) sigs[rec.tick] = prev
  }
  let last = 'HOLD'
  for (let t = 0; t < sigs.length; t++) {
    if (!sigs[t]) sigs[t] = last
    last = sigs[t]!
  }
  return { sigs, inject, injectSig }
}

/**
 * 注入前归一（与 `last100-cmp-run::normalizeInjected` 同口径）：v2 SHOOT 标签是狙击**位置**，
 * 但 `buildGoalsFromLabels` 会把它当实体目标映射；这里改成「玩家当前格」的位置目标。
 */
function normalizeInjected(
  world: World,
  goals: readonly GoalTokenLike[],
  labels: readonly GoalLabel[],
): GoalTokenLike[] {
  const p = world.player
  const out: GoalTokenLike[] = []
  let hasShoot = false
  for (const g of goals) {
    if (g.type === GOAL_SHOOT) {
      hasShoot = true
      continue
    }
    out.push(g)
  }
  if (p && (hasShoot || labels.some((l) => V2_TO_GOAL[l.type] === GOAL_SHOOT))) {
    const c = tankCell(p)
    out.unshift({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: c.col + 25 * c.row })
  }
  return out
}

class PhaseRec {
  list: Phase[] = []
  private cur: Phase | null = null
  private dSum = 0
  add(
    sig: string,
    d: { kills: number; shots: number; hits: number; hitDmg: number; dBase: number },
  ): void {
    if (!this.cur || this.cur.sig !== sig) {
      this.cur = { sig, ticks: 0, kills: 0, shots: 0, hits: 0, hitDmg: 0, dBase: 0 }
      this.list.push(this.cur)
      this.dSum = 0
    }
    this.cur.ticks += 1
    this.cur.kills += d.kills
    this.cur.shots += d.shots
    this.cur.hits += d.hits
    this.cur.hitDmg += d.hitDmg
    this.dSum += d.dBase
    this.cur.dBase = this.dSum / this.cur.ticks
  }
}

function playerDBase(world: World): number {
  const p = world.player
  if (!p) return 0
  return Math.abs(Math.floor((p.x + 16) / 16) - 12) + Math.abs(Math.floor((p.y + 16) / 16) - 24)
}

function cellText(t: { x: number; y: number; w: number; h: number }): string {
  return `${Math.floor((t.x + t.w / 2) / 16)},${Math.floor((t.y + t.h / 2) / 16)}`
}

function aliveEnemies(world: World): number {
  let n = 0
  for (const t of world.allTanks) {
    if (t.alive && t.allegiance === 'enemy' && (t.spawnTimer ?? 0) <= 0) n += 1
  }
  return n
}

export function runLongShoot(task: LongShootTask): LongShootRow | null {
  const parsed = parseReplayFile(task.line)
  if ('error' in parsed) return null
  const replay = parsed.replay
  const frames = unpackFrames(replay.frames)?.p1.length ?? 0
  const t0 = Math.max(1, task.start - Math.max(0, task.back))
  const segEnd = Math.min(task.end, frames)
  // untilEnd：跑到关卡终局；否则段尾。窗口统计始终按段 [start, segEnd] 记账。
  const end = task.untilEnd ? frames + Math.max(0, task.tail ?? 2400) : segEnd
  const len = segEnd - task.start + 1
  if (len < 1 || t0 >= end) return null
  const labels = loadLabels(task.labelsFile, frames, t0)
  if (!labels) return null
  /** 基地压力口径与面板缺省一致（band=40，见 DECISIONS §压力门）。 */
  const pressBand =
    typeof task.over?.shootPressureBand === 'number' ? (task.over.shootPressureBand as number) : 40

  // ---- 人类臂：重放到 t0 取快照，再继续播到段尾 ----
  const hw = setupWorld(replay)
  const hi = new ReplayInput(replay.frames)
  const hsim = new Simulation(hw, hi)
  hsim.input2 = hi.input2 ?? null
  let snap: ReturnType<typeof cloneWorld> | null = null
  let hShots = 0
  let hHits = 0
  let hKills = 0
  let hDmg = 0
  let hBasePrev = 0
  let hHpPrev = 0
  let hBaseDmg = 0
  let hHpDmg = 0
  let hShootTicks = 0
  let hLast = t0
  let hSwitchTick = -1
  let hWin = 0
  let hPressSum = 0
  let hPressMax = 0
  let hPressHigh = 0
  let hShootBaseDmg = 0
  let hHoldCol = -1
  let hHoldRow = -1
  const hColAt = new Int16Array(segEnd + 2).fill(-1)
  const hRowAt = new Int16Array(segEnd + 2).fill(-1)
  const hPhases = new PhaseRec()
  let hPrevKilled = 0
  const trace: string[] = []
  // 人类臂最多播到录像末尾；untilEnd 的超帧余量只给规则臂。
  const hEnd = Math.min(end, frames)
  for (let t = 1; t <= hEnd; t++) {
    const hMove = hi.getMoveDirection()
    const hFire = hi.isFiring()
    hsim.tick()
    if (t === t0) {
      snap = cloneWorld(hw)
      hBasePrev = hw.baseHp
      hHpPrev = hw.player?.hp ?? 0
      hPrevKilled = hw.enemiesTotal - hw.enemiesRemaining
    }
    let shotsTick = 0
    let hitsTick = 0
    let dmgTick = 0
    for (const ev of hw.consumeEvents()) {
      if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) shotsTick += 1
      if (ev.type === 'enemy_hit') {
        hitsTick += 1
        dmgTick += ev.damage
      }
      if (ev.type === 'tank_destroyed' && ev.by === 'player' && ev.tank.allegiance === 'enemy') {
        hKills += 1
      }
    }
    hi.advance()
    if (t >= t0 && hSwitchTick < 0 && (labels.sigs[t] ?? '').includes('SHOOT')) hSwitchTick = t
    if (t >= task.start && t <= segEnd) {
      const killed = hw.enemiesTotal - hw.enemiesRemaining
      const p = hw.player
      if (p) {
        const hc = tankCell(p)
        hColAt[t] = hc.col
        hRowAt[t] = hc.row
        if (t === task.start) {
          hHoldCol = hc.col
          hHoldRow = hc.row
        }
      }
      const sig = labels.sigs[t] ?? 'HOLD'
      if (sig.includes('SHOOT')) hShootTicks += 1
      hShots += shotsTick
      hHits += hitsTick
      hDmg += dmgTick
      const dB = hBasePrev - hw.baseHp
      hBaseDmg += dB
      if (sig.includes('SHOOT')) hShootBaseDmg += dB
      const pr = basePressure(hw, hw.allTanks, pressBand)
      hPressSum += pr
      if (pr > hPressMax) hPressMax = pr
      if (pr > 0.2) hPressHigh += 1
      hWin += 1
      hHpDmg += hHpPrev - (p?.hp ?? 0)
      hPhases.add(sig, {
        kills: killed - hPrevKilled,
        shots: shotsTick,
        hits: hitsTick,
        hitDmg: dmgTick,
        dBase: playerDBase(hw),
      })
      hPrevKilled = killed
      hBasePrev = hw.baseHp
      hHpPrev = p?.hp ?? 0
      if (task.trace === true) {
        const enemies = hw.allTanks
          .filter((e) => e.alive && e.allegiance === 'enemy' && (e.spawnTimer ?? 0) <= 0)
          .map((e) => `${e.id}@${cellText(e)}`)
          .join(' ')
        trace.push(
          `H k=${t - t0} t=${t} p=${hw.player ? cellText(hw.player) : '-'} dir=${hw.player?.dir ?? '?'} mv=${hMove ?? '-'} fire=${hFire ? 1 : 0} hp=${hw.player?.hp ?? 0} base=${hw.baseHp} kill=${killed} goal=${sig} E=[${enemies}] q=${hw.enemiesRemaining}`,
        )
      }
    }
    hLast = t
    if (hw.state !== 'playing') break
  }
  if (!snap) return null
  void hLast

  // ---- 规则臂：同一快照，注入 t0 的人类目标集，跑到段尾 ----
  const w = setupWorld(replay)
  restoreWorld(w, snap)
  w.state = 'playing'
  const gameTask: GameTask = defaultGameTask(task.game, task.line)
  gameTask.ticks = end - t0 + 4000
  if (task.over) Object.assign(gameTask, task.over)
  // 接管面板：t0 注入了人类目标集 ⇒ 对齐参数（`shootAlignTakeoverOnly`）在此上下文生效。
  gameTask.takeover = true
  if (task.every) gameTask.every = task.every
  const every = gameTask.every
  const ctl: GoalController = makeCtl(w, gameTask)
  const sim = new Simulation(w, ctl)

  const mapped = buildGoalsFromLabels(w, labels.inject)
  const injectGoals = normalizeInjected(w, mapped.goals, labels.inject)
  let injectedKept = false
  let injectedActive = 'HOLD'
  if (injectGoals.length > 0) {
    ctl.setGoals(injectGoals)
    injectedKept = ctl.activeGoal !== null
    injectedActive = ctl.activeGoal ? (TYPE_NAMES[ctl.activeGoal.type] ?? '?') : 'HOLD'
  }
  let ruleSig = injectGoals.length > 0 ? sigOfTypes(injectGoals.map((g) => g.type)) : 'HOLD'
  let prevGoals: GoalTokenLike[] = injectGoals
  let lastDefendFrame = -1
  let lastShootFrame = -1
  let lastShotFrame = w.frame
  let lastHitFrame = w.frame
  let fireDoneSeen = w.fireDone
  let lastSig = ''
  let lastDecision = 1
  let firstSwitchK = -1
  let rFirstSwitchK = -1
  let holdRun = 0
  let rEnterAbs = -1
  let rEnterK = -1
  let rShootTicks = 0
  let rRun = 0
  let rLongestRun = 0
  let rRuns = 0
  let prevActShoot = false
  let rEntryHoldCol = -1
  let rEntryHoldRow = -1
  let entryHoldDist = -1
  const stanceDists: number[] = []
  let rExitAtStart = '-'
  let rShots = 0
  let rHits = 0
  let rKills = 0
  let rDmg = 0
  let rBasePrev = w.baseHp
  let rHpPrev = w.player?.hp ?? 0
  let rBaseDmg = 0
  let rHpDmg = 0
  let rShootBaseDmg = 0
  let rWin = 0
  let rPressSum = 0
  let rPressMax = 0
  let rPressHigh = 0
  let shootBoth = 0
  let rPrevKilled = w.enemiesTotal - w.enemiesRemaining
  let agreeSet = 0
  let agreePrimary = 0
  let cmpTicks = 0
  const gates: Record<string, number> = {}
  const exits: Record<string, number> = {}
  /** SHOOT→非 SHOOT 的当拍归因：按与 `auto-goal.ts` 同序的门回溯（近似，用于分桶）。 */
  const bumpExit = (): void => {
    const pl = w.player
    if (!pl) {
      exits.noPlayer = (exits.noPlayer ?? 0) + 1
      return
    }
    const tanksNow = w.allTanks.filter(
      (e) => e.alive && e.allegiance === 'enemy' && (e.spawnTimer ?? 0) <= 0,
    )
    let reason = 'other'
    if (defendThreats(w).length > 0) reason = 'defend'
    else if (baseThreatTank(w) !== null) reason = 'baseThreat'
    else {
      const tcX = tankCell(pl)
      const pcC = {
        col: Math.floor((pl.x + pl.w / 2) / 16),
        row: Math.floor((pl.y + pl.h / 2) / 16),
      }
      const muz =
        gameTask.shootDuel === true
          ? uncoveredMuzzles(w, pl, tanksNow, gameTask.shootDuelAligned === true) > 0
          : tanksNow.some((t) => enemyLaneCovers(w, t, pcC))
      const quietBase = gameTask.shootQuietBase ?? 12
      const baseBusy = tanksNow.some((t) => dBaseOf(t) <= quietBase)
      if (muz) reason = 'muzzled'
      else if (baseBusy) reason = 'baseBusy'
      else if (
        expectAtCell(w, pl, tanksNow, tcX.col, tcX.row, gameTask.shootHoldHorizon ?? 240) <
        (gameTask.shootHoldMin ?? 0.5)
      )
        reason = 'holdExpectLow'
    }
    exits[reason] = (exits[reason] ?? 0) + 1
  }
  const bumpGate = (k: string): void => {
    gates[k] = (gates[k] ?? 0) + 1
  }
  const rPhases = new PhaseRec()
  const actPhases = new PhaseRec()
  const st = {
    switches: 0,
    targetGone: 0,
    unreachable: 0,
    invalid: 0,
    blockedShots: 0,
    blockedNoLane: 0,
    blockedNoSolution: 0,
    silentNoLane: 0,
    readyTicks: 0,
    shootIdleTicks: 0,
    firingTicks: 0,
  }
  const recorder = task.replayOut ? new InputRecorder() : null
  if (recorder) recorder.startNew(w)
  const budget = end - t0
  let k = 0
  for (k = 1; k <= budget; k++) {
    const t = t0 + k
    if (w.fireDone > fireDoneSeen) {
      fireDoneSeen = w.fireDone
      lastShotFrame = w.frame
    }
    const wantReplan = ctl.consumeReplan()
    if (k > 1 && (wantReplan || k - lastDecision >= every)) {
      // --- 诊断：这一刻为什么没在 SHOOT / 没续上（只记账，不影响决策） ---
      const plNow = w.player
      if (plNow) {
        bumpGate('replan')
        const tanksNow = w.allTanks.filter(
          (e) => e.alive && e.allegiance === 'enemy' && (e.spawnTimer ?? 0) <= 0,
        )
        const tcN = tankCell(plNow)
        const pcC = {
          col: Math.floor((plNow.x + plNow.w / 2) / 16),
          row: Math.floor((plNow.y + plNow.h / 2) / 16),
        }
        const prevShoot = prevGoals.find((g) => g.type === GOAL_SHOOT)
        const prevHop = prevGoals.find((g) => g.type === GOAL_NAVIGATE && g.stanceHop === true)
        const spotCell = prevHop?.cell ?? prevShoot?.cell ?? -1
        const covered =
          spotCell >= 0 &&
          spotCell % 25 >= tcN.col &&
          spotCell % 25 <= tcN.col + 1 &&
          ((spotCell / 25) | 0) >= tcN.row &&
          ((spotCell / 25) | 0) <= tcN.row + 1
        if (defendThreats(w).length > 0) bumpGate('outerDefend')
        if (baseThreatTank(w) !== null) bumpGate('outerBaseThreat')
        const pressureMax = gameTask.shootPressureMax ?? 0
        if (
          pressureMax > 0 &&
          basePressure(w, w.allTanks, gameTask.shootPressureBand ?? 40) > pressureMax
        )
          bumpGate('outerPressure')
        const muzzled =
          gameTask.shootDuel === true
            ? uncoveredMuzzles(w, plNow, tanksNow, gameTask.shootDuelAligned === true) > 0
            : tanksNow.some((t) => enemyLaneCovers(w, t, pcC))
        if (muzzled) bumpGate('muzzled')
        if (tanksNow.some((t) => dBaseOf(t) <= (gameTask.shootQuietBase ?? 12)))
          bumpGate('baseBusy')
        const holdHorizon = gameTask.shootHoldHorizon ?? 240
        const holdMin = gameTask.shootHoldMin ?? 0.5
        const stale = w.frame - lastShotFrame > Number(process.env.RULE_SHOOT_STALE ?? 180)
        if (covered) {
          const exp = expectAtCell(
            w,
            plNow,
            tanksNow,
            spotCell % 25,
            (spotCell / 25) | 0,
            holdHorizon,
          )
          if (exp < holdMin) bumpGate('holdExpectLow')
          if (stale) bumpGate('staleNoShot')
        } else {
          const horizon = gameTask.shootHorizon ?? 120
          const expHere = expectAtCell(w, plNow, tanksNow, tcN.col, tcN.row, horizon)
          if (expHere < (gameTask.shootExpectMin ?? 0.9)) bumpGate('entryExpectLow')
          if (!anyInLine(w, plNow, tanksNow)) bumpGate('entryNoLine')
        }
        if (dBaseOf(plNow) > (gameTask.shootStandMaxBase ?? 16)) bumpGate('tooFarFromBase')
        if (task.trace === true) {
          trace.push(
            `G k=${k} t=${t} rep=1 shoot=${prevShoot ? 'Y' : 'N'} covered=${covered ? 1 : 0} spot=${spotCell} def=${defendThreats(w).length} bt=${baseThreatTank(w) !== null ? 1 : 0} muz=${muzzled ? 1 : 0} quiet=${tanksNow.some((t) => dBaseOf(t) <= (gameTask.shootQuietBase ?? 12)) ? 0 : 1} stale=${stale ? 1 : 0} exp=${
              covered
                ? expectAtCell(
                    w,
                    plNow,
                    tanksNow,
                    spotCell % 25,
                    (spotCell / 25) | 0,
                    holdHorizon,
                  ).toFixed(2)
                : expectAtCell(
                    w,
                    plNow,
                    tanksNow,
                    tcN.col,
                    tcN.row,
                    gameTask.shootHorizon ?? 120,
                  ).toFixed(2)
            } line=${anyInLine(w, plNow, tanksNow) ? 1 : 0} dBase=${dBaseOf(plNow)}`,
          )
        }
      }
      const goals = inferGoals(w, {
        ...goalOptionsOf(gameTask),
        prev: prevGoals,
        lastDefendFrame,
        lastShootFrame,
        lastShotFrame,
        lastHitFrame,
      })
      for (let gi = 0; gi < goals.length; gi++) {
        const g = goals[gi]!
        if (g.defend === true || g.type === GOAL_DEFEND) {
          lastDefendFrame = w.frame
          break
        }
      }
      if (goals.some((g) => g.type === GOAL_SHOOT)) lastShootFrame = w.frame
      const sig = goals
        .map(
          (g) =>
            `${g.type}:${g.trackId ?? g.cell ?? '?'}:${g.priority ?? 0}:${g.defend === true ? 'D' : '-'}`,
        )
        .join('|')
      const frozen = holdRun >= HOLD_REINJECT_TICKS
      const frozenLoose = holdRun >= Number(process.env.RULE_FALLBACK_HOLD ?? HOLD_REINJECT_TICKS)
      const fbOk = !ctl.baseFallbackActive || frozenLoose
      if (goals.length > 0 && fbOk && (sig !== lastSig || frozen)) {
        ctl.setGoals(goals)
        lastDecision = k
        lastSig = sig
        holdRun = 0
      } else if (goals.length === 0) {
        lastSig = sig
      }
      const types = [...new Set(goals.map((g) => g.type))].sort((a, b) => a - b)
      const newSig = sigOfTypes(types)
      if (firstSwitchK < 0 && newSig !== ruleSig) {
        firstSwitchK = k
        rFirstSwitchK = k
      }
      ruleSig = newSig
      prevGoals = goals
      if (task.trace === true) {
        trace.push(
          `D k=${k} t=${t} sig=${newSig} goals=[${goals
            .map(
              (g) =>
                `${TYPE_NAMES[g.type] ?? g.type}:${g.cell ?? g.trackId ?? '?'}${g.untilFrame ? `@${g.untilFrame - w.frame}` : ''}`,
            )
            .join(',')}]`,
        )
      }
    }
    const sPrev = {
      shots: ctl.stats.shots,
      firingTicks: ctl.stats.firingTicks,
      shootTicks: ctl.stats.shootTicks,
      switches: ctl.stats.switches,
      targetGone: ctl.stats.targetGone,
      unreachable: ctl.stats.unreachable,
      invalid: ctl.stats.invalid,
      blockedShots: ctl.stats.blockedShots,
      blockedNoLane: ctl.stats.blockedNoLane,
      blockedNoSolution: ctl.stats.blockedNoSolution,
      silentNoLane: ctl.stats.silentNoLane,
      readyTicks: ctl.stats.readyTicks,
      shootIdleTicks: ctl.stats.shootIdleTicks,
    }
    sim.tick()
    if (recorder) recorder.recordFrame(ctl, null)
    ctl.endFrame()
    holdRun = ctl.activeGoal === null ? holdRun + 1 : 0
    let shotsTick = 0
    let hitsTick = 0
    let dmgTick = 0
    for (const ev of w.consumeEvents()) {
      if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) shotsTick += 1
      if (ev.type === 'enemy_hit') {
        hitsTick += 1
        dmgTick += ev.damage
        lastHitFrame = w.frame
      }
      if (ev.type === 'tank_destroyed' && ev.by === 'player' && ev.tank.allegiance === 'enemy') {
        rKills += 1
      }
    }
    const ag = ctl.activeGoal
    if (t >= task.start && prevActShoot && ag?.type !== GOAL_SHOOT) bumpExit()
    prevActShoot = ag?.type === GOAL_SHOOT
    if (ag?.type === GOAL_SHOOT) {
      if (rEnterAbs < 0) {
        rEnterAbs = t
        rEnterK = k
        const hold = w.player ? tankCell(w.player) : ctl.activeGoalCell
        if (hold) {
          rEntryHoldCol = hold.col
          rEntryHoldRow = hold.row
          if (hHoldCol >= 0) {
            entryHoldDist = Math.abs(hold.col - hHoldCol) + Math.abs(hold.row - hHoldRow)
          }
        }
      }
      rRun += 1
      if (rRun > rLongestRun) rLongestRun = rRun
    } else {
      if (rRun > 0) rRuns += 1
      rRun = 0
    }
    if (k === 1) rExitAtStart = ag ? (TYPE_NAMES[ag.type] ?? '?') : 'HOLD'
    const p = w.player
    if (t >= task.start && t <= segEnd) {
      rShootTicks += ag?.type === GOAL_SHOOT ? 1 : 0
      if (ag?.type === GOAL_SHOOT && (labels.sigs[t] ?? '').includes('SHOOT') && p) {
        const hc = hColAt[t] ?? -1
        const hr = hRowAt[t] ?? -1
        if (hc >= 0 && hr >= 0) {
          const rc = tankCell(p)
          stanceDists.push(Math.abs(rc.col - hc) + Math.abs(rc.row - hr))
        }
      }
      rShots += shotsTick
      rHits += hitsTick
      rDmg += dmgTick
      const dB = rBasePrev - w.baseHp
      rBaseDmg += dB
      if (ag?.type === GOAL_SHOOT) {
        rShootBaseDmg += dB
        if ((labels.sigs[t] ?? '').includes('SHOOT')) shootBoth += 1
      }
      const pr = basePressure(w, w.allTanks, pressBand)
      rPressSum += pr
      if (pr > rPressMax) rPressMax = pr
      if (pr > 0.2) rPressHigh += 1
      rWin += 1
      rHpDmg += rHpPrev - (p?.hp ?? 0)
      const killed = w.enemiesTotal - w.enemiesRemaining
      rPhases.add(ruleSig, {
        kills: killed - rPrevKilled,
        shots: shotsTick,
        hits: hitsTick,
        hitDmg: dmgTick,
        dBase: playerDBase(w),
      })
      actPhases.add(ag ? (TYPE_NAMES[ag.type] ?? '?') : 'HOLD', {
        kills: 0,
        shots: shotsTick,
        hits: hitsTick,
        hitDmg: dmgTick,
        dBase: playerDBase(w),
      })
      st.switches += ctl.stats.switches - sPrev.switches
      st.targetGone += ctl.stats.targetGone - sPrev.targetGone
      st.unreachable += ctl.stats.unreachable - sPrev.unreachable
      st.invalid += ctl.stats.invalid - sPrev.invalid
      st.blockedShots += ctl.stats.blockedShots - sPrev.blockedShots
      st.blockedNoLane += ctl.stats.blockedNoLane - sPrev.blockedNoLane
      st.blockedNoSolution += ctl.stats.blockedNoSolution - sPrev.blockedNoSolution
      st.silentNoLane += ctl.stats.silentNoLane - sPrev.silentNoLane
      st.readyTicks += ctl.stats.readyTicks - sPrev.readyTicks
      st.shootIdleTicks += ctl.stats.shootIdleTicks - sPrev.shootIdleTicks
      st.firingTicks += ctl.stats.firingTicks - sPrev.firingTicks
      rPrevKilled = killed
      const hSig = labels.sigs[t]
      if (hSig !== undefined) {
        cmpTicks += 1
        if (hSig === ruleSig) agreeSet += 1
        if (primaryOf(hSig) === primaryOf(ruleSig)) agreePrimary += 1
      }
    }
    rBasePrev = w.baseHp
    rHpPrev = p?.hp ?? 0
    void sPrev
    if (task.trace === true && t >= task.start) {
      const enemies = w.allTanks
        .filter((e) => e.alive && e.allegiance === 'enemy' && (e.spawnTimer ?? 0) <= 0)
        .map((e) => `${e.id}@${cellText(e)}[${e.x.toFixed(1)},${e.y.toFixed(1)}]/${e.dir}/${e.hp}`)
        .join(' ')
      trace.push(
        `R k=${k} t=${t} p=${p ? cellText(p) : '-'} xy=${p ? `${p.x.toFixed(1)},${p.y.toFixed(1)}` : '-'} dir=${p?.dir ?? '?'} hp=${p?.hp ?? 0} base=${w.baseHp} kill=${w.enemiesTotal - w.enemiesRemaining} goal=${ruleSig} act=${ag ? (TYPE_NAMES[ag.type] ?? '?') : 'HOLD'}:${ag?.trackId ?? -1} cell=${ctl.activeGoalCell ? `${ctl.activeGoalCell.col},${ctl.activeGoalCell.row}` : '-'} shots=${ctl.stats.shots}(+${ctl.stats.shots - sPrev.shots}) st=+${ctl.stats.shootTicks - sPrev.shootTicks} ft=+${ctl.stats.firingTicks - sPrev.firingTicks} E=[${enemies}] q=${w.enemiesRemaining}`,
      )
    }
    if ((w.state as string) !== 'playing') break
  }
  if (recorder && task.replayOut) {
    const rec = recorder.finalize()
    if (rec) {
      const meta = replay.metadata
      writeFileSync(
        task.replayOut,
        serializeReplayFile({
          source: 'sim',
          seed: replay.seed,
          sim: {
            seed: replay.seed,
            difficulty: meta?.difficulty ?? 'hard',
            stageIndex: meta?.stage ?? 0,
            stageName: meta?.stageName ?? '',
            outcome: w.state,
            status:
              (w.state as string) === 'stageclear'
                ? 'clear'
                : (w.state as string) === 'gameover'
                  ? w.tileMap.isBaseDestroyed()
                    ? 'base'
                    : 'died'
                  : 'timeout',
            maxTicks: budget,
          },
          finalState: {
            score: w.score,
            lives: w.lives,
            killCount: w.killCount,
            ticks: rec.tickCount,
          },
          initialSnapshot: rec.snapshot,
          frames: rec.frames,
          totalTicks: rec.tickCount,
          metadata: {
            stage: meta?.stage ?? 0,
            stageName: meta?.stageName ?? '',
            difficulty: meta?.difficulty ?? 'hard',
            lives: w.lives,
            playerLevel: w.playerLevel,
            score: w.score,
            killCount: w.killCount,
            enemiesTotal: w.enemiesTotal,
            playTimeMs: rec.tickCount * TICK_MS,
          },
          tickHashes: rec.tickHashes,
        }),
      )
    }
  }
  if (rRun > 0) rRuns += 1
  const outcomeOf = (state: string, baseDead: boolean): 'clear' | 'base' | 'died' | 'timeout' =>
    state === 'stageclear'
      ? 'clear'
      : state === 'gameover'
        ? baseDead
          ? 'base'
          : 'died'
        : 'timeout'
  const hLen = Math.max(1, hShootTicks)
  return {
    game: task.game,
    segIndex: task.segIndex,
    start: task.start,
    end,
    len,
    t0,
    preSig: labels.sigs[t0] ?? 'HOLD',
    injectedSig: labels.injectSig,
    injectedKept,
    injectedActive,
    rEnterLag: rEnterAbs < 0 ? -1 : rEnterAbs - task.start,
    rEnterK,
    rShootTicks,
    rLongestRun,
    rRuns,
    hShootTicks,
    durRatio: rShootTicks / hLen,
    longestRatio: rLongestRun / hLen,
    rExitAtStart,
    rFirstSwitchK,
    hShots,
    hHits,
    hKills,
    hDmg,
    hBaseDmg,
    hHpDmg,
    rShots,
    rHits,
    rKills,
    rDmg,
    rBaseDmg,
    rHpDmg,
    hSwitchTick,
    switchDelta: rEnterAbs < 0 || hSwitchTick < 0 ? Number.NaN : rEnterAbs - hSwitchTick,
    shootBoth,
    hWinTicks: hWin,
    rWinTicks: rWin,
    hPressMean: hWin > 0 ? hPressSum / hWin : 0,
    hPressMax,
    hPressHigh,
    rPressMean: rWin > 0 ? rPressSum / rWin : 0,
    rPressMax,
    rPressHigh,
    hShootBaseDmg,
    rShootBaseDmg,
    agreeSet,
    agreePrimary,
    cmpTicks,
    rEndState: w.state as string,
    rTicks: k,
    rOutcome: outcomeOf(w.state as string, w.tileMap.isBaseDestroyed()),
    hEndState: hw.state as string,
    hOutcome: outcomeOf(hw.state as string, hw.tileMap.isBaseDestroyed()),
    rLeft: w.enemiesRemaining,
    rBaseHpEnd: w.baseHp,
    hHoldCol,
    hHoldRow,
    rEntryHoldCol,
    rEntryHoldRow,
    entryHoldDist,
    stanceDists,
    hPhases: hPhases.list,
    rPhases: rPhases.list,
    actPhases: actPhases.list,
    st,
    gates,
    exits,
    trace: task.trace === true ? trace : undefined,
  }
}

/** 供 CLI 枚举长段用（与 worker 同进程时也可用）。 */
export function longShootSegmentsOf(
  labelsFile: string,
  maxTick: number,
  minLen: number,
): { start: number; end: number }[] {
  return shootSegmentsOf(labelsFile, maxTick).filter((s) => s.end - s.start + 1 >= minLen)
}

export { aliveEnemies }

/**
 * freeze-gap.ts — FREEZE 阶段（冰冻清场）的配对跑台（Stage 1.2，零训练）。
 *
 * 口径（用户 2026-12-11）：FREEZE 是阶段不是目标；冰期要「消除隐患（defend）/ 扩大战果
 * （hunt·shoot）/ 拾取道具（pickup）」。本工具在**同一次冻结的起点**克隆世界，分别让
 * 人类 / 规则执行器 / 反事实空转 开车，比开火·命中·拾取·击杀·效率·受击。
 *
 * 窗口：冻结段本身 + `--post` 拍（缺省 180）—— 后者量「冰后受击」，即冰期是否真的消除了隐患。
 *
 * 臂（`--arms`）：
 *   · `human`      续播人类输入（锚）；
 *   · `hunt`       总是 HUNT 最近敌（单目标基线）；
 *   · `freeze`     冰期编排 `planFreezeGoals`（缺省 `combat`：有敌先打、敌远才捡）；
 *   · `underfoot`  同上但「脚边 ≤2 格道具先捡」；
 *   · `item`       同上但「道具优先」；
 *   · `fi`         同上（combat）+ **冻结道具优先**（捡到 = 冰期 +20s）；
 *   · `fiu`        `fi` + 到期紧急道具插队（`--urgency`，缺省 60 拍）；
 *   · `itemI`      `item` + 冻结道具优先 + 到期紧急；
 *   · `label`      人类自己的标签集（oracle 目标流；量「执行器天花板」）；
 *   · `s2n` / `n2s` 冰期/解冻相位切分（`score`↔`near`，两段各用一套编排器）；
 *   · `idle`       原地不动（反事实）。
 *
 * 用法：
 *   bun tools/sim/human-replay/freeze-gap.ts --out tmp/freeze-gap
 *   bun tools/sim/human-replay/freeze-gap.ts --arms human,hunt,freeze --limit 20
 *   bun tools/sim/human-replay/freeze-gap.ts --arms freeze,item --post 300
 *   bun tools/sim/human-replay/freeze-gap.ts --trace --only g12-2063        # 逐 8 拍一行
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL, GRID, POWERUP_DURATION_MS } from '../../../src/constants'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { GOAL_HUNT, GoalController, type GoalTokenLike } from '../../../src/nn/goal-controller'
import { GoalDispatcher, type FreezeMode, type FreezePolicyOptions } from '../../../src/nn/goal'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { Replay } from '../../../src/replay/types'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import type { Tank } from '../../../src/types'
import { buildGoalsFromLabels, type GameLabels } from './goal-human-map'
import {
  emptyGameLabels,
  ingestLabelsFile,
  labelsAt,
  setupWorld,
  type GameInput,
} from './goal-human-floor'
import { entityGoal } from './goal-human-map'

const GRID_N = GRID

const cellOfPx = (x: number, y: number): number => ((y / CELL) | 0) * GRID_N + ((x / CELL) | 0)

const distC = (a: number, b: number): number =>
  Math.abs((a % GRID_N) - (b % GRID_N)) + Math.abs(((a / GRID_N) | 0) - ((b / GRID_N) | 0))

// ------------------------------------------------------------------ args

interface Args {
  replays: string
  labels: string
  out: string
  arms: Set<string>
  limit: number
  ticks: number
  post: number
  only: string
  trace: boolean
  quiet: boolean
  /** 到期紧急度（拍），只被带 `I` 后缀的臂使用。 */
  urgency: number
  /** 冷却期沿火线顺路捡（默认关，A/B 用）。 */
  cooldownDetour: boolean
  policy: FreezePolicyOptions
  controller: Record<string, unknown>
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function str(argv: string[], flag: string, dflt: string): string {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1]! : dflt
}

function parseArgs(argv: string[]): Args {
  return {
    replays: argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    labels: str(argv, '--labels', 'tmp/goal-labels-v2-x121'),
    out: str(argv, '--out', 'tmp/freeze-gap'),
    arms: new Set(str(argv, '--arms', 'human,hunt,freeze,idle').split(',')),
    limit: Math.floor(num(argv, '--limit', 0)),
    ticks: Math.floor(num(argv, '--ticks', 12000)),
    post: Math.floor(num(argv, '--post', 180)),
    only: str(argv, '--only', ''),
    trace: argv.includes('--trace'),
    quiet: argv.includes('--quiet'),
    urgency: num(argv, '--urgency', 60),
    cooldownDetour: argv.includes('--cooldown-detour'),
    policy: (() => {
      // 只在显式给了 flag 时覆盖 —— 否则用 `goal/freeze.ts` 的缺省工作点（`def` 臂 = 缺省）。
      const p: FreezePolicyOptions = {}
      if (argv.includes('--mode'))
        p.mode = str(argv, '--mode', 'near') as FreezePolicyOptions['mode']
      if (argv.includes('--engage')) p.engageCells = num(argv, '--engage', 10)
      if (argv.includes('--late-engage')) p.lateEngageCells = num(argv, '--late-engage', 0)
      if (argv.includes('--pickup-cells')) p.pickupCells = num(argv, '--pickup-cells', 14)
      if (argv.includes('--pickup-near')) p.pickupNearCells = num(argv, '--pickup-near', 3)
      if (argv.includes('--secondary-pickup'))
        p.secondaryPickupCells = num(argv, '--secondary-pickup', 2)
      if (argv.includes('--secondary-hunt')) p.secondaryHuntCells = num(argv, '--secondary-hunt', 6)
      if (argv.includes('--onroute')) p.onRoutePickupCells = num(argv, '--onroute', 0)
      return p
    })(),
    controller: {
      dodge: argv.includes('--dodge'),
      holdFire: !argv.includes('--no-hold-fire'),
      fireStep: !argv.includes('--no-fire-step'),
      turnFire: argv.includes('--turn-fire'),
      avoidTankBody: argv.includes('--avoid-tank-body'),
      // 沿火线推进（缺省开，2026-12-12 用户口径；`--no-fire-advance` 回旧臂）。
      fireAdvance: !argv.includes('--no-fire-advance'),
      // HUNT 停滞放弃（缺省 120 拍，2026-12-11 A/B：击杀 440→452、命中 1,220→1,241、拾取 173→179）；
      // `--stall-abandon 0` 回旧臂。
      stallAbandonTicks: num(argv, '--stall-abandon', 120),
    },
  }
}

// ------------------------------------------------------------------ world

function worldFromSnap(snap: WorldSnapshot, stageIndex: number): World {
  const world = new World()
  const dkey = snap.difficultyKey || 'classic'
  world.difficultyKey = dkey
  world.difficulty = DIFFICULTIES[dkey] ?? DIFFICULTIES['classic']!
  world.rules = RULES[dkey] ?? DEFAULT_RULES
  world.loadStageData(STAGES[stageIndex] ?? STAGES[0]!, stageIndex)
  restoreWorld(world, snap)
  world.state = 'playing'
  return world
}

class IdleInput {
  getMoveDirection(): null {
    return null
  }
  isFiring(): boolean {
    return false
  }
  wasItemPressed(): boolean {
    return false
  }
}

// ------------------------------------------------------------------ windows

interface Win {
  id: string
  game: number
  stage: number
  start: number
  len: number
  /** 起点状态（只用于分层）。 */
  enemies: number
  dEnemy: number
  items: number
  snap: WorldSnapshot
}

function collectWindows(games: GameInput[], args: Args): { wins: Win[]; runs: number } {
  const wins: Win[] = []
  let runs = 0
  for (const g of games) {
    const world = setupWorld(g.replay)
    const input = new ReplayInput(g.replay.frames)
    const sim = new Simulation(world, input)
    sim.input2 = input.input2 ?? null
    let inRun = false
    let start = -1
    for (let t = 0; t < args.ticks && !input.isFinished && world.state === 'playing'; t++) {
      const f = world.freezeTimer > 0
      if (f && !inRun) {
        inRun = true
        start = t
        const player = world.player
        let n = 0
        let dE = -1
        if (player) {
          const pc = cellOfPx(player.x + player.w / 2, player.y + player.h / 2)
          for (const e of world.allTanks) {
            if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
            n += 1
            const d = distC(pc, cellOfPx(e.x + e.w / 2, e.y + e.h / 2))
            if (dE < 0 || d < dE) dE = d
          }
        }
        let items = 0
        for (const pu of world.powerUps) if (pu.alive) items += 1
        wins.push({
          id: `g${g.game}-${t}`,
          game: g.game,
          stage: g.stage,
          start: t,
          len: 0,
          enemies: n,
          dEnemy: dE,
          items,
          snap: cloneWorld(world),
        })
        runs += 1
      } else if (!f && inRun) {
        inRun = false
        const w = wins[wins.length - 1]
        if (w) w.len = t - start
      }
      sim.tick()
      input.advance()
      world.consumeEvents()
    }
    if (inRun) {
      const w = wins[wins.length - 1]
      if (w) w.len = Math.max(1, world.frame - start)
    }
  }
  return { wins, runs }
}

// ------------------------------------------------------------------ arm run

interface ArmResult {
  arm: string
  ticks: number
  freezeTicks: number
  kills: number
  hits: number
  pickups: number
  /** 拾取拆分：冻结道具（延长冰期）vs 其它。 */
  pickFreeze: number
  pickOther: number
  /** 窗口内新生成的道具数（击杀掉落）。 */
  itemsSpawned: number
  /** 冻结道具账：生成 / 过期未捡 / 生成时到玩家的格距和（诊断「捡不到」还是「没刷」）。 */
  freezeSpawned: number
  freezeExpired: number
  freezeSpawnDist: number
  /** 窗口开始/结束时的存活道具数；`itemsExpired` = 冰期内过期/漏掉（start+spawned−pickups−end）。 */
  itemsStart: number
  itemsEnd: number
  itemsExpired: number
  damage: number
  hitsTaken: number
  bricks: number
  shots: number
  postDamage: number
  postHits: number
  died: boolean
  baseDown: boolean
  /** 冻结结束时的击杀数（冰期产出）。 */
  freezeKills: number
  freezeHits: number
  freezePickups: number
  /** 冰期分段（early >66% / mid 25–66% / late ≤25%，按归一化剩余）的拍数与产出。 */
  phaseTicks: number[]
  phaseKills: number[]
  phaseHits: number[]
  phasePickups: number[]
  phaseShots: number[]
  phaseTaken: number[]
  injects: number
  trace?: string[]
}

function emptyArm(arm: string): ArmResult {
  return {
    arm,
    ticks: 0,
    freezeTicks: 0,
    kills: 0,
    hits: 0,
    pickups: 0,
    pickFreeze: 0,
    pickOther: 0,
    itemsSpawned: 0,
    itemsStart: 0,
    itemsEnd: 0,
    itemsExpired: 0,
    freezeSpawned: 0,
    freezeExpired: 0,
    freezeSpawnDist: 0,
    damage: 0,
    hitsTaken: 0,
    bricks: 0,
    shots: 0,
    postDamage: 0,
    postHits: 0,
    died: false,
    baseDown: false,
    freezeKills: 0,
    freezeHits: 0,
    freezePickups: 0,
    phaseTicks: [0, 0, 0],
    phaseKills: [0, 0, 0],
    phaseHits: [0, 0, 0],
    phasePickups: [0, 0, 0],
    phaseShots: [0, 0, 0],
    phaseTaken: [0, 0, 0],
    injects: 0,
  }
}

interface Drive {
  pre?: (k: number) => void
  post?: (k: number) => void
}

function runArm(
  world: World,
  sim: Simulation,
  win: Win,
  arm: string,
  drive: Drive,
  trace: boolean,
): ArmResult {
  const m = emptyArm(arm)
  if (trace) m.trace = []
  const budget = Math.max(1, win.len)
  let freezeEnded = false
  // 道具账：初始存活 → 新生成（击杀掉落）→ 拾取/过期。
  const aliveItems = new Set<number>()
  const itemTypes = new Map<number, string>()
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    aliveItems.add(pu.id)
    itemTypes.set(pu.id, pu.type)
    m.itemsStart += 1
  }
  for (let k = 1; k <= budget; k++) {
    const rem = world.freezeTimer > 0 ? Math.min(1, world.freezeTimer / POWERUP_DURATION_MS) : 0
    const pi = rem > 0.66 ? 0 : rem > 0.25 ? 1 : rem > 0 ? 2 : -1
    if (pi >= 0) m.phaseTicks[pi]! += 1
    if (world.freezeTimer <= 0 && !freezeEnded) {
      freezeEnded = true
      m.freezeKills = m.kills
      m.freezeHits = m.hits
      m.freezePickups = m.pickups
    }
    if (drive.pre) drive.pre(k)
    if (world.state !== 'playing') break
    sim.tick()
    if (drive.post) drive.post(k)
    m.ticks += 1
    if (world.freezeTimer > 0) m.freezeTicks += 1
    const ev = world.consumeEvents()
    let pickedTick = 0
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i]!
      if (e.type === 'bullet_fired') {
        if (e.bullet.isPlayer) {
          m.shots += 1
          if (pi >= 0) m.phaseShots[pi]! += 1
        }
      } else if (e.type === 'enemy_hit') {
        m.hits += 1
        if (pi >= 0) m.phaseHits[pi]! += 1
      } else if (e.type === 'tank_destroyed') {
        if (e.tank.allegiance === 'enemy') {
          m.kills += 1
          if (pi >= 0) m.phaseKills[pi]! += 1
        } else if (e.tank.allegiance === 'player') m.died = true
      } else if (e.type === 'powerup_collected') {
        m.pickups += 1
        pickedTick += 1
        if (pi >= 0) m.phasePickups[pi]! += 1
        if (e.powerUp === 'freeze') m.pickFreeze += 1
        else m.pickOther += 1
      } else if (e.type === 'player_damage') {
        m.damage += e.damage
      } else if (e.type === 'player_hit') {
        m.hitsTaken += 1
        if (pi >= 0) m.phaseTaken[pi]! += 1
      } else if (e.type === 'terrain_destroyed') {
        m.bricks += 1
      } else if (e.type === 'base_destroyed') {
        m.baseDown = true
      }
    }
    // 道具消失：本拍拾取事件之外的消失 = 过期。新 id = 击杀掉落。
    const nextAlive = new Set<number>()
    for (let i = 0; i < world.powerUps.length; i++) {
      const pu = world.powerUps[i]!
      if (!pu.alive) continue
      nextAlive.add(pu.id)
      if (!aliveItems.has(pu.id)) {
        m.itemsSpawned += 1
        itemTypes.set(pu.id, pu.type)
        if (pu.type === 'freeze') {
          m.freezeSpawned += 1
          const p = world.player
          if (p) {
            const pc = Math.floor((p.x + p.w / 2) / CELL)
            const pr = Math.floor((p.y + p.h / 2) / CELL)
            const ic = Math.floor((pu.x + pu.w / 2) / CELL)
            const ir = Math.floor((pu.y + pu.h / 2) / CELL)
            m.freezeSpawnDist += Math.abs(pc - ic) + Math.abs(pr - ir)
          }
        }
      }
    }
    let missing = 0
    let remainingPicks = pickedTick
    for (const id of aliveItems) {
      if (nextAlive.has(id)) continue
      missing += 1
      if (itemTypes.get(id) === 'freeze') {
        if (remainingPicks > 0) remainingPicks -= 1
        else m.freezeExpired += 1
      }
      itemTypes.delete(id)
    }
    const expiredNow = missing - pickedTick
    if (expiredNow > 0) m.itemsExpired += expiredNow
    aliveItems.clear()
    for (const id of nextAlive) aliveItems.add(id)
    if (trace && k % 8 === 0) {
      const p = world.player
      m.trace!.push(
        `k=${k} fz=${world.freezeTimer.toFixed(0)} p=${p ? `${p.x.toFixed(0)},${p.y.toFixed(0)}` : '-'} k=${m.kills} h=${m.hits} pk=${m.pickups} dmg=${m.damage}`,
      )
    }
  }
  for (let i = 0; i < world.powerUps.length; i++) {
    if (world.powerUps[i]!.alive) m.itemsEnd += 1
  }
  if (!freezeEnded) {
    m.freezeKills = m.kills
    m.freezeHits = m.hits
    m.freezePickups = m.pickups
  }
  return m
}

/** 冰后窗口单独跑（所有臂同样预算，人类续播）。 */
function runPost(
  world: World,
  sim: Simulation,
  _arm: string,
  m: ArmResult,
  post: number,
  drive: Drive,
  trace: boolean,
): void {
  const seenItems = new Set<number>()
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (pu.alive) seenItems.add(pu.id)
  }
  for (let k = 1; k <= post; k++) {
    if (world.state !== 'playing') break
    if (drive.pre) drive.pre(k)
    sim.tick()
    if (drive.post) drive.post(k)
    m.ticks += 1
    const ev = world.consumeEvents()
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i]!
      if (e.type === 'bullet_fired') {
        if (e.bullet.isPlayer) m.shots += 1
      } else if (e.type === 'enemy_hit') m.hits += 1
      else if (e.type === 'tank_destroyed') {
        if (e.tank.allegiance === 'enemy') m.kills += 1
        else if (e.tank.allegiance === 'player') m.died = true
      } else if (e.type === 'powerup_collected') {
        m.pickups += 1
        if (e.powerUp === 'freeze') m.pickFreeze += 1
        else m.pickOther += 1
      } else if (e.type === 'player_damage') {
        m.damage += e.damage
        m.postDamage += e.damage
      } else if (e.type === 'player_hit') {
        m.hitsTaken += 1
        m.postHits += 1
      } else if (e.type === 'terrain_destroyed') {
        m.bricks += 1
      } else if (e.type === 'base_destroyed') m.baseDown = true
    }
    for (let i = 0; i < world.powerUps.length; i++) {
      const pu = world.powerUps[i]!
      if (pu.alive && !seenItems.has(pu.id)) {
        seenItems.add(pu.id)
        m.itemsSpawned += 1
      }
    }
    if (trace && k % 8 === 0) {
      m.trace!.push(`post k=${k} dmg=${m.damage} hit=${m.hits}`)
    }
  }
}

// ------------------------------------------------------------------ dispatcher

/**
 * 调度器（「计划变了才重注入」/ 弹槽 skip / 相位切分 / 顺路拾取）已收进
 * `src/nn/goal/dispatch.ts::GoalDispatcher`；跑台只负责臂的模式覆盖（见 `ARM_MODES`）。
 */

/**
 * 臂的冰期/解冻模式：`[冰期, 解冻后]`。不在表里的臂沿用自身 `mode`（两端相同），
 * 保持 2026-12-11 的旧读数不变。两个相位切分方向各一臂（`n2s` = 采用的工作点）。
 */
const ARM_MODES: Record<string, [FreezeMode, FreezeMode]> = {
  def: ['near', 'near'],
  scoreArm: ['score', 'score'],
  s2n: ['score', 'near'],
  n2s: ['near', 'score'],
}

// ------------------------------------------------------------------ main

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const t0 = Date.now()
  const raw = readFileSync(args.replays, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
  const games: GameInput[] = []
  for (let g = 0; g < raw.length; g++) {
    if (args.limit > 0 && games.length >= args.limit) break
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    const snap = parsed.replay.initialSnapshot
    const stage = snap.stageIndex ?? parsed.replay.metadata?.stage ?? 0
    games.push({ game: g, stage, replay: parsed.replay as Replay, lines: raw[g]! })
  }
  const byGame = new Map<number, GameLabels>()
  if (args.arms.has('label')) {
    for (const g of games) byGame.set(g.game, emptyGameLabels(args.ticks))
    ingestLabelsFile(join(args.labels, 'labels.ndjson'), byGame)
  }
  const { wins } = collectWindows(games, args)
  const picked = args.only ? wins.filter((w) => w.id === args.only) : wins
  console.log(`冻结段 ${wins.length} · 参与 ${picked.length} · 臂 ${[...args.arms].join(',')}`)

  const rows: Array<{
    id: string
    game: number
    stage: number
    len: number
    enemies: number
    dEnemy: number
    items: number
    arms: ArmResult[]
  }> = []

  for (let wi = 0; wi < picked.length; wi++) {
    const win = picked[wi]!
    const arms: ArmResult[] = []
    const trace = args.trace && picked.length === 1

    // human
    if (args.arms.has('human')) {
      const w = worldFromSnap(win.snap, win.stage)
      const hIn = new ReplayInput(games.find((g) => g.game === win.game)!.replay.frames)
      hIn.seekTo(win.start + 1)
      const sim = new Simulation(w, hIn)
      sim.input2 = hIn.input2 ?? null
      const res = runArm(w, sim, win, 'human', { post: () => hIn.advance() }, trace)
      runPost(w, sim, 'human', res, args.post, { post: () => hIn.advance() }, trace)
      arms.push(res)
    }

    // idle
    if (args.arms.has('idle')) {
      const w = worldFromSnap(win.snap, win.stage)
      const sim = new Simulation(w, new IdleInput() as never)
      const res = runArm(w, sim, win, 'idle', {}, trace)
      runPost(w, sim, 'idle', res, args.post, {}, trace)
      arms.push(res)
    }

    // hunt（单目标基线）
    if (args.arms.has('hunt')) {
      const w = worldFromSnap(win.snap, win.stage)
      const ctl = new GoalController(w, args.controller as never)
      const sim = new Simulation(w, ctl)
      let lastSig = ''
      const inject = (): void => {
        const p = w.player
        if (!p) return
        const enemies: Tank[] = []
        for (const t of w.allTanks) {
          if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) enemies.push(t)
        }
        if (enemies.length === 0) return
        enemies.sort(
          (a, b) =>
            distC(cellOfPx(a.x + a.w / 2, a.y + a.h / 2), cellOfPx(p.x + p.w / 2, p.y + p.h / 2)) -
            distC(cellOfPx(b.x + b.w / 2, b.y + b.h / 2), cellOfPx(p.x + p.w / 2, p.y + p.h / 2)),
        )
        const goal = entityGoal(w, enemies[0]!, GOAL_HUNT)
        const sig = `e${enemies[0]!.id}`
        const exhausted = ctl.activeIndex >= ctl.goalCount
        if (sig === lastSig && !exhausted) return
        ctl.setGoals([goal])
        lastSig = sig
      }
      const res = runArm(
        w,
        sim,
        win,
        'hunt',
        {
          pre: () => {
            if (w.freezeTimer > 0) inject()
          },
          post: () => ctl.endFrame(),
        },
        trace,
      )
      runPost(
        w,
        sim,
        'hunt',
        res,
        args.post,
        {
          pre: () => {
            if (w.freezeTimer > 0) inject()
          },
          post: () => ctl.endFrame(),
        },
        trace,
      )
      arms.push(res)
    }

    // freeze / underfoot / item（同一编排器，不同 mode）；fi/fiu/itemI 是冻结道具优先臂。
    const ARM_POLICY: Record<
      string,
      {
        mode?: NonNullable<FreezePolicyOptions['mode']>
        freezeItemFirst?: boolean
        itemUrgencyTicks?: number
        onRoutePickupCells?: number
        pickupNearCells?: number
        midPickupNearCells?: number
        pickupCells?: number
        lateEngageCells?: number
        densityToleranceCells?: number
        baseThreatBonusCells?: number
        specialItemBonusCells?: number
        freezeItemBonusCells?: number
        lateEnemyMaxCells?: number
        lateItemBonusCells?: number
        lineBonusCells?: number
        enemyLenDiscountCells?: number
        boomEliteMarginCells?: number
      }
    > = {
      def: {},
      scoreArm: { mode: 'score' },
      // 冰期/解冻双策略（见 `PHASE_MODES`）。
      s2n: {},
      n2s: {},
      scoreNoFz: { freezeItemBonusCells: 0 },
      scoreFz8: { freezeItemBonusCells: 8 },
      scoreFz12: { freezeItemBonusCells: 12 },
      scoreL3: { lateItemBonusCells: 3 },
      scoreL5: { lateItemBonusCells: 5 },
      // 后期交战硬闸（`lateEnemyMaxCells`）：晚期只打 N 格内的敌人，其余时间扫道具。
      scoreLate4: { lateEnemyMaxCells: 4 },
      scoreLate6: { lateEnemyMaxCells: 6 },
      scoreLate6L3: { lateEnemyMaxCells: 6, lateItemBonusCells: 3 },
      scoreLine2: { lineBonusCells: 2 },
      scoreL3Line2: { lateItemBonusCells: 3, lineBonusCells: 2 },
      scoreAgg8: { lateItemBonusCells: 8, baseThreatBonusCells: 14, lineBonusCells: 2 },
      scoreAgg12: { lateItemBonusCells: 12, baseThreatBonusCells: 18, lineBonusCells: 2 },
      scoreE2: { enemyLenDiscountCells: 2, lineBonusCells: 2 },
      scoreE3: { enemyLenDiscountCells: 3, lineBonusCells: 2 },
      scoreAgg8E2: {
        lateItemBonusCells: 8,
        baseThreatBonusCells: 14,
        lineBonusCells: 2,
        enemyLenDiscountCells: 2,
      },
      scorePure: {
        densityToleranceCells: 0,
        lineBonusCells: 0,
        enemyLenDiscountCells: 0,
        freezeItemBonusCells: 0,
        specialItemBonusCells: 0,
        baseThreatBonusCells: 0,
        lateItemBonusCells: 0,
      },
      scoreNoBase: { baseThreatBonusCells: 0 },
      scoreTol0: { densityToleranceCells: 0 },
      scoreNoSpecial: { specialItemBonusCells: 0 },
      // 历史臂：显式钉住当轮配置，缺省改值后仍能复现旧读数。
      freeze: { mode: 'combat', lateEngageCells: 8, pickupCells: 10 },
      underfoot: { mode: 'underfoot', lateEngageCells: 8, pickupCells: 10 },
      item: { mode: 'item', lateEngageCells: 8, pickupCells: 10 },
      fi: { mode: 'combat', freezeItemFirst: true, lateEngageCells: 8, pickupCells: 10 },
      // 冻结道具优先的反事实臂（关闭）：与 `fi` 只差冻结道具这一条。
      nofi: { mode: 'combat', freezeItemFirst: false, lateEngageCells: 8, pickupCells: 10 },
      fiu: {
        mode: 'combat',
        freezeItemFirst: true,
        itemUrgencyTicks: args.urgency,
        lateEngageCells: 8,
        pickupCells: 10,
      },
      itemI: {
        mode: 'item',
        freezeItemFirst: true,
        itemUrgencyTicks: args.urgency,
        lateEngageCells: 8,
        pickupCells: 10,
      },
      detour2: {
        mode: 'combat',
        freezeItemFirst: true,
        onRoutePickupCells: 2,
        lateEngageCells: 8,
        pickupCells: 10,
      },
      detour4: {
        mode: 'combat',
        freezeItemFirst: true,
        onRoutePickupCells: 4,
        lateEngageCells: 8,
        pickupCells: 10,
      },
      near3: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 8,
        pickupCells: 10,
      },
      near4: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 4,
        lateEngageCells: 8,
        pickupCells: 10,
      },
      near3late6: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 6,
        pickupCells: 10,
      },
      late3: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 3,
        pickupCells: 10,
      },
      late0: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 0,
        pickupCells: 10,
      },
      late0w: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 0,
        pickupCells: 14,
      },
      mid4: { mode: 'near', freezeItemFirst: true, midPickupNearCells: 4 },
      mid5: { mode: 'near', freezeItemFirst: true, midPickupNearCells: 5 },
      mid6: { mode: 'near', freezeItemFirst: true, midPickupNearCells: 6 },
      late2w: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 2,
        pickupCells: 14,
      },
      late3w: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 3,
        pickupCells: 14,
      },
      late4w: {
        mode: 'near',
        freezeItemFirst: true,
        pickupNearCells: 3,
        lateEngageCells: 4,
        pickupCells: 14,
      },
    }
    for (const arm of Object.keys(ARM_POLICY)) {
      if (!args.arms.has(arm)) continue
      const w = worldFromSnap(win.snap, win.stage)
      const ctl = new GoalController(w, args.controller as never)
      const pol: FreezePolicyOptions = { ...args.policy, ...ARM_POLICY[arm]! }
      // `score*` 臂一律跑 score 编排器：早期只有 `scoreArm` 写了 `mode`，其余臂静默跑了缺省
      // 固定优先级（2026-12-12 发现：scoreL3/scoreL5/scoreAgg8 的读数与 def 逐字节相同）。
      if (arm.startsWith('score') && pol.mode === undefined) pol.mode = 'score'
      // 相位切分：表里的臂显式给两端；其余臂两端同模式（保持旧读数）。
      const modes = ARM_MODES[arm]
      const freezeMode: FreezeMode = modes ? modes[0] : (pol.mode ?? 'near')
      const thawMode: FreezeMode = modes ? modes[1] : freezeMode
      const disp = new GoalDispatcher({
        policy: pol,
        freezeMode,
        thawMode,
        cooldownDetour: args.cooldownDetour,
      })
      const sim = new Simulation(w, ctl)
      const res = runArm(
        w,
        sim,
        win,
        arm,
        {
          pre: () => disp.tick(ctl, w),
          post: () => ctl.endFrame(),
        },
        trace,
      )
      runPost(
        w,
        sim,
        arm,
        res,
        args.post,
        {
          pre: () => disp.tick(ctl, w),
          post: () => ctl.endFrame(),
        },
        trace,
      )
      res.injects = disp.injects
      arms.push(res)
    }

    // label（oracle 人类目标流）
    if (args.arms.has('label')) {
      const gl = byGame.get(win.game)
      const w = worldFromSnap(win.snap, win.stage)
      const ctl = new GoalController(w, args.controller as never)
      const sim = new Simulation(w, ctl)
      let prev: GoalTokenLike[] = []
      let lastSig = ''
      let lastInject = -999
      const inject = (k: number): void => {
        if (!gl) return
        if (w.freezeTimer <= 0) return
        const labels = labelsAt(gl, win.start + k)
        const mapped = buildGoalsFromLabels(w, labels)
        const goals = mapped.goals.length > 0 ? mapped.goals : prev
        if (mapped.goals.length > 0) prev = mapped.goals
        if (goals.length === 0) return
        let sig = ''
        for (const g of goals) sig += `${g.type}:${g.trackId ?? g.cell ?? -1}|`
        const exhausted = ctl.activeIndex >= ctl.goalCount
        if (sig === lastSig && !exhausted && k - lastInject < 60) return
        ctl.setGoals(goals)
        lastSig = sig
        lastInject = k
      }
      const res = runArm(
        w,
        sim,
        win,
        'label',
        {
          pre: (k) => inject(k),
          post: () => ctl.endFrame(),
        },
        trace,
      )
      runPost(
        w,
        sim,
        'label',
        res,
        args.post,
        {
          pre: (k) => inject(win.len + k),
          post: () => ctl.endFrame(),
        },
        trace,
      )
      arms.push(res)
    }

    rows.push({
      id: win.id,
      game: win.game,
      stage: win.stage,
      len: win.len,
      enemies: win.enemies,
      dEnemy: win.dEnemy,
      items: win.items,
      arms,
    })
    if (!args.quiet && (wi + 1) % 20 === 0) console.log(`… ${wi + 1}/${picked.length}`)
  }

  // ---- 汇总
  const names = [...new Set(rows.flatMap((r) => r.arms.map((a) => a.arm)))]
  const agg = (name: string): ArmResult => {
    const out = emptyArm(name)
    for (const r of rows) {
      const a = r.arms.find((x) => x.arm === name)
      if (!a) continue
      out.ticks += a.ticks
      out.freezeTicks += a.freezeTicks
      out.kills += a.kills
      out.hits += a.hits
      out.pickups += a.pickups
      out.pickFreeze += a.pickFreeze
      out.pickOther += a.pickOther
      out.itemsSpawned += a.itemsSpawned
      out.itemsStart += a.itemsStart
      out.itemsEnd += a.itemsEnd
      out.itemsExpired += a.itemsExpired
      out.freezeSpawned += a.freezeSpawned
      out.freezeExpired += a.freezeExpired
      out.freezeSpawnDist += a.freezeSpawnDist
      out.damage += a.damage
      out.hitsTaken += a.hitsTaken
      out.bricks += a.bricks
      out.shots += a.shots
      out.postDamage += a.postDamage
      out.postHits += a.postHits
      out.freezeKills += a.freezeKills
      out.freezeHits += a.freezeHits
      out.freezePickups += a.freezePickups
      for (let i = 0; i < 3; i++) {
        out.phaseTicks[i]! += a.phaseTicks[i]!
        out.phaseKills[i]! += a.phaseKills[i]!
        out.phaseHits[i]! += a.phaseHits[i]!
        out.phasePickups[i]! += a.phasePickups[i]!
        out.phaseShots[i]! += a.phaseShots[i]!
        out.phaseTaken[i]! += a.phaseTaken[i]!
      }
      out.injects += a.injects
      if (a.died) out.died = true
      if (a.baseDown) out.baseDown = true
    }
    return out
  }
  const per = (n: number, d: number): string => (d > 0 ? (n / d).toFixed(2) : '-')
  const p1k = (n: number, d: number): string => (d > 0 ? ((n * 1000) / d).toFixed(2) : '-')
  console.log(
    '\n臂 | 段 | 拍 | 冰拍 | 击杀 | 命中 | 拾取 | 冰道具 | 其它 | 生成 | 过期 | 冰生成 | 冰过期 | 冰均距 | 开火 | 命中率 | 击杀/段 | 命中/段 | 拾取/段 | 受击 | 冰后受击 | 砖',
  )
  for (const name of names) {
    const a = agg(name)
    const expired = a.itemsExpired
    console.log(
      [
        name,
        rows.length,
        a.ticks,
        a.freezeTicks,
        a.kills,
        a.hits,
        a.pickups,
        a.pickFreeze,
        a.pickOther,
        a.itemsSpawned,
        expired,
        a.freezeSpawned,
        a.freezeExpired,
        a.freezeSpawned > 0 ? (a.freezeSpawnDist / a.freezeSpawned).toFixed(1) : '-',
        a.shots,
        a.shots > 0 ? `${((a.hits * 100) / a.shots).toFixed(1)}%` : '-',
        per(a.freezeKills, rows.length),
        per(a.freezeHits, rows.length),
        per(a.freezePickups, rows.length),
        p1k(a.hitsTaken, a.ticks),
        p1k(a.postHits, a.ticks),
        a.bricks,
      ].join(' | '),
    )
  }

  // 冰期分段（early >66% / mid 25–66% / late ≤25%）
  console.log('\n冰期分段：臂 | 段 | 拍 | 击杀/千 | 命中/千 | 拾取/千 | 开火/千 | 受击/千')
  const PHASE_NAMES = ['early', 'mid', 'late']
  for (const name of names) {
    const a = agg(name)
    for (let i = 0; i < 3; i++) {
      const d = a.phaseTicks[i]!
      if (d === 0) continue
      console.log(
        [
          name,
          PHASE_NAMES[i],
          d,
          p1k(a.phaseKills[i]!, d),
          p1k(a.phaseHits[i]!, d),
          p1k(a.phasePickups[i]!, d),
          p1k(a.phaseShots[i]!, d),
          p1k(a.phaseTaken[i]!, d),
        ].join(' | '),
      )
    }
  }

  // 配对（vs human）
  const human = (r: (typeof rows)[number]): ArmResult | undefined =>
    r.arms.find((a) => a.arm === 'human')
  if (rows.some(human)) {
    console.log('\n配对差（vs human，按段）')
    console.log('臂 | Δ击杀 | Δ命中 | Δ拾取 | Δ受击 | 赢/平/输（击杀）')
    for (const name of names) {
      if (name === 'human') continue
      let dk = 0
      let dh = 0
      let dp = 0
      let dt = 0
      let win = 0
      let tie = 0
      let lose = 0
      for (const r of rows) {
        const h = human(r)
        const a = r.arms.find((x) => x.arm === name)
        if (!h || !a) continue
        dk += a.freezeKills - h.freezeKills
        dh += a.freezeHits - h.freezeHits
        dp += a.freezePickups - h.freezePickups
        dt += a.hitsTaken - h.hitsTaken
        if (a.freezeKills > h.freezeKills) win += 1
        else if (a.freezeKills < h.freezeKills) lose += 1
        else tie += 1
      }
      console.log([name, dk, dh, dp, dt, `${win}/${tie}/${lose}`].join(' | '))
    }
  }

  // 分层：按起点敌距
  console.log('\n分层（起点最近敌距）：臂 | 档 | 段 | 击杀/段 | 命中/段 | 拾取/段 | 受击/千拍')
  const buckets: Array<[string, (d: number) => boolean]> = [
    ['≤4', (d) => d >= 0 && d <= 4],
    ['5-8', (d) => d >= 5 && d <= 8],
    ['9-12', (d) => d >= 9 && d <= 12],
    ['13+', (d) => d >= 13],
    ['无', (d) => d < 0],
  ]
  for (const name of names) {
    for (const [label, test] of buckets) {
      const rs = rows.filter((r) => test(r.dEnemy))
      if (rs.length === 0) continue
      let k = 0
      let h = 0
      let p = 0
      let t = 0
      let ticks = 0
      for (const r of rs) {
        const a = r.arms.find((x) => x.arm === name)
        if (!a) continue
        k += a.freezeKills
        h += a.freezeHits
        p += a.freezePickups
        t += a.hitsTaken
        ticks += a.ticks
      }
      console.log(
        [
          name,
          label,
          rs.length,
          per(k, rs.length),
          per(h, rs.length),
          per(p, rs.length),
          p1k(t, ticks),
        ].join(' | '),
      )
    }
  }

  mkdirSync(args.out, { recursive: true })
  writeFileSync(join(args.out, 'rows.json'), JSON.stringify(rows, null, 2))
  console.log(
    `\n写出 ${join(args.out, 'rows.json')} · 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  )
}

main()

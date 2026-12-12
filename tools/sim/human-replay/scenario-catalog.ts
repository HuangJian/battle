/**
 * scenario-catalog.ts — 把人类录像拆成「单目标场景」快照目录（用户 2026-12-10 口径）。
 *
 * 五类场景，各按人类实际完成的事件切段；每段存一拍世界快照（含 RNG），执行器从该拍接管：
 *   · pickup   ：道具进入玩家 K 格（3/5/7/10）→ 人类拾取；成功 = 该道具消失；
 *   · hunt     ：最后 N 个敌人（1/2/3，全部已刷出）→ 人类清场；成功 = N 个目标全死；
 *   · hunt1    ：**非终局单目标猎杀**——任意阶段「玩家击杀某敌车」前 B 拍（60/120/240）接管，
 *               目标 = 那一辆；成功 = 该目标死亡（用户 2026-12-11：「终局清场之外的其它单 HUNT 场景」）；
 *   · shoot    ：人类子弹命中敌人前 T 拍（12/30/90）；成功 = 新开火的弹命中同一条敌人；
 *   · navigate ：人类纯走位（整段不开火）抵达目标格；成功 = 2×2 足迹覆盖；
 *   · carve    ：人类连续开墙 M 块（1/3/6）；成功 = 这些格不再有砖。
 *
 * 两遍扫描：① 只记候选（起点拍 / 预算 / 目标），② 重放到起点拍克隆世界并写档。
 * 快照按 `<out>/<class>/<tier>/<id>.json.gz` 分类。
 *
 * 用法：
 *   bun tools/sim/human-replay/scenario-catalog.ts --replays nn-demo/human-classic35-hard-x121.ndjson \
 *     --labels tmp/goal-labels-v2-x121 --ticks 2000 --out tmp/scenarios-x121 --cap 400
 */
import { mkdirSync, readFileSync, readdirSync, unlinkSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import type { World } from '../../../src/game/World'
import { withFrozenIdCounterForDiagnostics } from '../../../src/game/ids'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { unpackFrames } from '../../../src/replay/pack'
import { cloneWorld } from '../../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import {
  GOAL_CARVE,
  GOAL_HUNT,
  GOAL_SHOOT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
} from '../../../src/nn/goal-controller'
import { entityGoal, goalSignature, mapCell26ToVertex, V2 } from './goal-human-map'
import { emptyGameLabels, ingestLabelsFile, setupWorld, type GameInput } from './goal-human-floor'
import type { GameLabels } from './goal-human-map'
import {
  SCENARIO_CLASSES,
  SCENARIO_VERSION,
  aliveEnemies,
  cell25Of,
  cell26Of,
  footprint,
  scenarioPath,
  writeScenario,
  type ScenarioClass,
  type ScenarioFile,
  type ScenarioGoal,
  type ScenarioMeta,
  type ScenarioSuccess,
  classifyShot,
  rayHitsEnemy,
} from './scenario-common'

const GRID = 26
const MAX_BUDGET = 1500
// shoot 长片段（2026-12-10 用户口径，最终版）：
//   · **不设长度上限**；起点是「火线通了」的第一枪，终点是**位移 ≥ 半格（8px）**那一刻；
//   · 位移 < 8px 视为没动（按键肌肉抖动），仍属同一个 shoot 场景；
//   · 位移 ≥ 8px = 火线位置变了 ⇒ **新的 shoot 场景**（旧段收尾、锚点重设）；
//   · 打砖的枪归 carve，不算 shoot，也不推进场景状态。

// ------------------------------------------------------------------ args

interface Args {
  replays: string
  labels: string
  out: string
  ticks: number
  cap: number
  games: number
  classes: Set<ScenarioClass> | null
  fresh: boolean
  quiet: boolean
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const classesRaw = argv.includes('--classes') ? argv[argv.indexOf('--classes') + 1]! : ''
  return {
    replays: argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x121.ndjson',
    labels: argv.includes('--labels')
      ? argv[argv.indexOf('--labels') + 1]!
      : 'tmp/goal-labels-v2-x121',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/scenarios',
    ticks: Math.floor(num(argv, '--ticks', 2000)),
    cap: Math.floor(num(argv, '--cap', 400)),
    games: Math.floor(num(argv, '--games', 0)),
    classes:
      classesRaw.trim().length > 0
        ? new Set(
            classesRaw
              .split(',')
              .map((s) => s.trim())
              .filter((s): s is ScenarioClass =>
                (SCENARIO_CLASSES as readonly string[]).includes(s),
              ),
          )
        : null,
    quiet: argv.includes('--quiet'),
    fresh: argv.includes('--fresh'),
  }
}

function loadGames(path: string, limit: number): GameInput[] {
  const raw = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
  const out: GameInput[] = []
  for (let g = 0; g < raw.length; g++) {
    if (limit > 0 && out.length >= limit) break
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    const snap = parsed.replay.initialSnapshot
    out.push({
      game: g,
      stage: snap.stageIndex ?? parsed.replay.metadata?.stage ?? 0,
      replay: parsed.replay,
      lines: raw[g]!,
    })
  }
  return out
}

// ------------------------------------------------------------------ pass 1: candidates

interface Candidate {
  cls: ScenarioClass
  tier: string
  game: number
  stage: number
  startTick: number
  endTick: number
  budget: number
  powerUpId?: number
  enemyId?: number
  enemyIds?: number[]
  cell26s?: number[]
  distance?: number
  /** shoot：人类自己在同一窗口内有没有打中（对比基线）。 */
  humanHit?: boolean
  /** shoot 长片段：从快照拍到「火线通了」的偏移（判分窗口起点）。 */
  shootAt?: number
  /** shoot 长片段：人类这一段开了几枪 / 击中几次。 */
  humanShots?: number
  humanHits?: number
  /** 其中来自狂暴宣泄弹幕（`frenzyTimer>0`，不受 `nextFireInterval` 管）的枪数。 */
  humanFrenzy?: number
  /** 其中射线先遇到敌人的「瞄准枪」；以及它们命中的次数（与执行器同口径）。 */
  humanAimed?: number
  humanAimedHits?: number
  note?: string
}

function tierForPickup(d: number): string {
  return d <= 3 ? 'k03' : d <= 5 ? 'k05' : d <= 7 ? 'k07' : 'k10'
}

function tierForHunt(n: number): string {
  return `n0${n}`
}

/** hunt1（非终局单目标猎杀）的回合预算档：击杀前 B 拍接管。 */
const HUNT1_BUDGETS = [60, 120, 240] as const

/** shoot 长片段按「人类这一段开了几枪」分档：1 / 2 / ≥3。 */
function tierForEpisode(shots: number): string {
  return shots >= 3 ? 's3plus' : shots === 2 ? 's2' : 's1'
}

function tierForNav(d: number): string {
  return d <= 8 ? 'd-near' : d <= 16 ? 'd-mid' : 'd-far'
}

function tierForCarve(m: number): string {
  return m >= 6 ? 'm06' : m >= 3 ? 'm03' : 'm01'
}

/** 人类逐拍世界扫描：只记候选，不克隆。 */
function collectCandidates(
  game: GameInput,
  glMask: Uint8Array,
  glCells: Uint16Array,
  maxTicks: number,
): Candidate[] {
  const world = setupWorld(game.replay)
  const input = new ReplayInput(game.replay.frames)
  const sim = new Simulation(world, input)
  sim.input2 = input.input2 ?? null
  const out: Candidate[] = []
  /** 人类子弹 id → 开火拍（`bullet_fired` 事件）。shoot 场景要按**开火拍**回退，不能按命中拍。 */
  const bulletFireTick = new Map<number, number>()
  /** 逐拍玩家在场（死亡/复活间隙 = 0）。执行器接管的前提；不在场的片段一律不产场景。 */
  const aliveAt = new Uint8Array(Math.max(1, maxTicks))

  interface PickTrack {
    tick: number
    cell: number
    dist: number
    lastCell: number
  }
  const pickTrack = new Map<number, PickTrack>()
  interface Hit {
    tick: number
    enemyId: number
    bulletId: number
  }
  const hits: Hit[] = []
  /** 子弹 id → 开火拍（player）。shoot 片段按**开火拍**回退，且命中/打空都要建场景。 */
  const playerFireTick = new Map<number, number>()
  /** shoot 长片段检测（2026-12-10 用户口径）：站定 → 开火 → 离开位置。 */
  let ep: { start: number; shots: number[]; end: number; stillAt: number; carveAt: number } | null =
    null
  /** 射击位锚点（像素）。用户口径：位移 < 半格（8px）算没动；≥ 半格就是**新的 shoot 场景**。 */
  let anchorX = Number.NaN
  let anchorY = Number.NaN
  let anchorTick = -1
  const episodes: {
    start: number
    end: number
    shots: number[]
    stillAt: number
    carveAt: number
  }[] = []
  /** 当前站定区间里第一发拆墙子弹的拍（-1 = 没有）。 */
  let carveMark = -1
  /** 子弹 id → 归类（shoot / carve / none）。片段只数 shoot 枪。 */
  const shotClass = new Map<number, 'shoot' | 'carve' | 'none'>()
  /** 子弹 id → 是否狂暴宣泄弹幕（`lastFire` 该拍没变 ⇒ 不是 `tryFire` 打出来的）。 */
  const frenzyFired = new Map<number, boolean>()
  /** 子弹 id → 射线先遇到敌人（= 瞄准枪，与执行器 `rayHitsEnemy` 同口径）。 */
  const shotAimed = new Map<number, boolean>()
  let prevLastFire = Number.NaN
  let huntStart: number | null = null
  let huntIds: number[] | null = null
  let huntTier = ''
  let nav: { start: number; cell26: number; fired: boolean; dist: number } | null = null
  let carve: { start: number; cells: Set<number>; end: number } | null = null
  let lastTick = 0

  const playerCell26 = (): number => {
    const p = world.player
    return p ? cell26Of(p.x, p.y, p.w, p.h) : -1
  }

  for (let t = 0; t < maxTicks; t++) {
    sim.tick()
    input.advance()
    const p = world.player
    // 狂暴宣泄弹幕不受 `nextFireInterval` 管，`tryFire` 也不会更新 `lastFire`。
    // 所以「这一拍玩家 `lastFire` 没变却出了玩家子弹」就是 frenzy 枪。
    const frenzyTick =
      !!p &&
      ((p.frenzyTimer ?? 0) > 0 ||
        (p.frenzyShotsLeft ?? 0) > 0 ||
        (Number.isFinite(prevLastFire) && p.lastFire === prevLastFire))
    prevLastFire = p?.lastFire ?? Number.NaN
    const pc26 = playerCell26()
    if (t < aliveAt.length) aliveAt[t] = p && p.alive ? 1 : 0
    // 射击位检测（用户 2026-12-10 口径）：以「锚点像素」为准——
    //   · 位移 < 半格（8px）⇒ 视作没动（按键肌肉抖动），同一个 shoot 场景；
    //   · 位移 ≥ 半格 ⇒ 火线位置变了，**这是一个新的 shoot 场景**：旧段收尾、锚点重设。
    if (p && p.alive) {
      if (!Number.isFinite(anchorX)) {
        anchorX = p.x
        anchorY = p.y
        anchorTick = t
      }
      if (Math.abs(p.x - anchorX) >= 8 || Math.abs(p.y - anchorY) >= 8) {
        if (ep) {
          episodes.push(ep)
          ep = null
        }
        anchorX = p.x
        anchorY = p.y
        anchorTick = t
        carveMark = -1
      }
    } else {
      if (ep) {
        episodes.push(ep)
        ep = null
      }
      anchorX = Number.NaN
      anchorY = Number.NaN
      anchorTick = -1
      carveMark = -1
    }

    for (const ev of world.consumeEvents()) {
      if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        bulletFireTick.set(ev.bullet.id, t)
        playerFireTick.set(ev.bullet.id, t)
        const cls = classifyShot(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir)
        shotClass.set(ev.bullet.id, cls)
        frenzyFired.set(ev.bullet.id, frenzyTick)
        shotAimed.set(ev.bullet.id, rayHitsEnemy(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir))
        // 只有「火线通了、够得到敌人」的那一枪才开启 shoot 片段；打砖的枪归 carve，不开启。
        // 有拆墙 ⇒ 快照回退到「拆墙那一发后 10 拍」；否则用站定起点。
        if (anchorTick >= 0 && cls === 'carve' && ep === null) {
          carveMark = t
        }
        if (anchorTick >= 0 && cls === 'shoot') {
          if (!ep) {
            ep = {
              start: t,
              shots: [],
              end: t,
              stillAt: anchorTick,
              carveAt: carveMark >= 0 ? carveMark + 10 : anchorTick,
            }
          }
          ep.shots.push(ev.bullet.id)
          ep.end = t
        }
      } else if (
        ev.type === 'enemy_hit' &&
        ev.bulletId !== undefined &&
        bulletFireTick.has(ev.bulletId)
      ) {
        if (hits.length < 8000) hits.push({ tick: t, enemyId: ev.targetId, bulletId: ev.bulletId })
      } else if (
        ev.type === 'tank_destroyed' &&
        ev.by === 'player' &&
        ev.tank.allegiance === 'enemy'
      ) {
        // hunt1（非终局单目标猎杀）：以「玩家击杀该敌车」为完成事件，回退 B 拍建段。
        for (const B of HUNT1_BUDGETS) {
          const start = t - B
          if (start < 0) continue
          out.push({
            cls: 'hunt1',
            tier: `b${B}`,
            game: game.game,
            stage: game.stage,
            startTick: start,
            endTick: t,
            budget: B,
            enemyIds: [ev.tank.id],
            note: `kill #${ev.tank.id} within ${B}`,
          })
        }
      }
    }

    // --- pickup：道具首次进入 K 格，到消失（且玩家在附近）为一个完成片段
    const live = new Set<number>()
    for (const pu of world.powerUps) {
      if (!pu.alive) continue
      live.add(pu.id)
      const c = cell26Of(pu.x, pu.y, pu.w, pu.h)
      const rec = pickTrack.get(pu.id)
      const d =
        pc26 >= 0
          ? Math.abs((c % GRID) - (pc26 % GRID)) + Math.abs(((c / GRID) | 0) - ((pc26 / GRID) | 0))
          : 99
      if (!rec) {
        if (d <= 10) pickTrack.set(pu.id, { tick: t, cell: c, dist: d, lastCell: c })
      } else {
        rec.lastCell = c
      }
    }
    for (const [id, rec] of pickTrack) {
      if (live.has(id)) continue
      pickTrack.delete(id)
      if (t - rec.tick < 12) continue
      const near =
        pc26 >= 0 &&
        Math.abs((rec.lastCell % GRID) - (pc26 % GRID)) +
          Math.abs(((rec.lastCell / GRID) | 0) - ((pc26 / GRID) | 0)) <=
          2
      if (!near) continue // 过期消失，不是人类拾取
      out.push({
        cls: 'pickup',
        tier: tierForPickup(rec.dist),
        game: game.game,
        stage: game.stage,
        startTick: rec.tick,
        endTick: t,
        budget: Math.min(MAX_BUDGET, t - rec.tick),
        powerUpId: id,
        distance: rec.dist,
      })
    }

    // --- hunt：全部敌人已刷出、只剩 N 个，到清场
    const spawnedAll = world.enemiesSpawned >= world.enemiesTotal && world.spawnQueue.length === 0
    const alive = aliveEnemies(world)
    if (spawnedAll && huntStart === null && alive.length >= 1 && alive.length <= 3) {
      huntStart = t
      huntIds = alive.map((e) => e.id)
      huntTier = tierForHunt(alive.length)
    }
    if (huntStart !== null && alive.length === 0) {
      const budget = t - huntStart
      if (budget >= 24 && huntIds) {
        out.push({
          cls: 'hunt',
          tier: huntTier,
          game: game.game,
          stage: game.stage,
          startTick: huntStart,
          endTick: t,
          budget: Math.min(MAX_BUDGET, budget),
          enemyIds: huntIds,
        })
      }
      huntStart = null
      huntIds = null
    }

    // --- navigate：标签连续 NAVIGATE、整段不开火、最后确实到达
    const hasNav = (glMask[t]! & (1 << V2.NAVIGATE)) !== 0
    if (hasNav && !nav) {
      const c = glCells[t * 8 + V2.NAVIGATE] ?? 0
      const dist =
        pc26 >= 0
          ? Math.abs((c % GRID) - (pc26 % GRID)) + Math.abs(((c / GRID) | 0) - ((pc26 / GRID) | 0))
          : 99
      nav = { start: t, cell26: c, fired: input.isFiring(), dist }
    } else if (hasNav && nav) {
      nav.fired ||= input.isFiring()
    }
    if (nav && !hasNav) {
      const v = mapCell26ToVertex(world.tileMap, nav.cell26 % GRID, (nav.cell26 / GRID) | 0)
      const ok = v >= 0 && p !== undefined && p !== null && footprint(v, p.x, p.y)
      const budget = t - nav.start
      if (!nav.fired && ok && budget >= 10) {
        out.push({
          cls: 'navigate',
          tier: tierForNav(nav.dist),
          game: game.game,
          stage: game.stage,
          startTick: nav.start,
          endTick: t,
          budget: Math.min(MAX_BUDGET, budget),
          cell26s: [nav.cell26],
          distance: nav.dist,
        })
      }
      nav = null
    }

    // --- carve：标签连续 CARVE 的墙格集合
    const hasCarve = (glMask[t]! & (1 << V2.CARVE)) !== 0
    lastTick = t
    if (hasCarve) {
      const c = glCells[t * 8 + V2.CARVE] ?? 0
      if (!carve) carve = { start: t, cells: new Set([c]), end: t }
      else {
        carve.cells.add(c)
        carve.end = t
      }
    } else if (carve) {
      const cells = [...carve.cells]
      const budget = carve.end - carve.start
      let cleared = 0
      for (const c of cells) {
        const v = mapCell26ToVertex(world.tileMap, c % GRID, (c / GRID) | 0)
        if (v < 0) continue
        if (world.tileMap.grid[(v / 25) | 0]![v % 25] !== 'brick') cleared += 1
      }
      if (budget >= 8 && cleared >= 1) {
        out.push({
          cls: 'carve',
          tier: tierForCarve(cleared),
          game: game.game,
          stage: game.stage,
          startTick: carve.start,
          endTick: carve.end,
          budget: Math.min(MAX_BUDGET, budget),
          cell26s: cells,
        })
      }
      carve = null
    }
    if (world.state !== 'playing' || input.isFinished) break
  }

  // 收尾：标签跑到录像末尾仍开着的走位/开墙片段，用最后一拍结算。
  if (nav) {
    const v = mapCell26ToVertex(world.tileMap, nav.cell26 % GRID, (nav.cell26 / GRID) | 0)
    const p = world.player
    const budget = lastTick - nav.start
    if (!nav.fired && v >= 0 && p && footprint(v, p.x, p.y) && budget >= 10) {
      out.push({
        cls: 'navigate',
        tier: tierForNav(nav.dist),
        game: game.game,
        stage: game.stage,
        startTick: nav.start,
        endTick: lastTick,
        budget: Math.min(MAX_BUDGET, budget),
        cell26s: [nav.cell26],
        distance: nav.dist,
      })
    }
  }
  if (carve) {
    const cells = [...carve.cells]
    const budget = lastTick - carve.start
    let cleared = 0
    for (const c of cells) {
      const v = mapCell26ToVertex(world.tileMap, c % GRID, (c / GRID) | 0)
      if (v < 0) continue
      if (world.tileMap.grid[(v / 25) | 0]![v % 25] !== 'brick') cleared += 1
    }
    if (budget >= 8 && cleared >= 1) {
      out.push({
        cls: 'carve',
        tier: tierForCarve(cleared),
        game: game.game,
        stage: game.stage,
        startTick: carve.start,
        endTick: lastTick,
        budget: Math.min(MAX_BUDGET, budget),
        cell26s: cells,
      })
    }
  }

  // --- shoot：按**人类开火拍**回退 T 拍，预算 = T + 弹道飞行拍数 + 余量
  //
  // 旧版按「命中拍 − T」切，实测结构性不可能完成：人类命中前 T 拍的坦克还在开火冷却里
  // （`nextFireInterval` ≈ 800ms ≈ 49 拍，远大于 T=12），执行器在预算内**一枪都发不出**
  // （x121·12k：t012 失败局 150/170 是 fired=0）。改为回到开火拍前 T 拍：那时冷却刚好
  // 走完，执行器有同样的开火机会，判据「新弹命中同一敌人」才有意义。
  if (ep) {
    episodes.push(ep)
    ep = null
  }
  const hitOf = new Map<number, Hit>()
  for (const h of hits) hitOf.set(h.bulletId, h)
  for (const e of episodes) {
    // 不截断：整段就是预算（用户 2026-12-10 口径）。
    const len = e.end - e.start + 1
    if (len < 12 || e.shots.length === 0) continue
    // 人类这一段：开了几枪 / 击中几次。**只数窗口内的开火**（片段可能被 600 拍上限截断，
    // 不截会让人类按 3000 拍的战绩对比执行器 600 拍的战绩）。命中按 bulletId 全量对账。
    const endTick = e.start + len - 1
    const windowShots = e.shots.filter((id) => (playerFireTick.get(id) ?? -1) <= endTick)
    const humanShots = windowShots.filter((id) => shotClass.get(id) === 'shoot').length
    const humanHits = windowShots.filter((id) => hitOf.has(id)).length
    const humanFrenzy = windowShots.filter(
      (id) => shotClass.get(id) === 'shoot' && frenzyFired.get(id) === true,
    ).length
    const humanAimed = windowShots.filter(
      (id) => shotClass.get(id) === 'shoot' && shotAimed.get(id) === true,
    ).length
    const humanAimedHits = windowShots.filter(
      (id) => shotClass.get(id) === 'shoot' && shotAimed.get(id) === true && hitOf.has(id),
    ).length
    out.push({
      cls: 'shoot',
      tier: tierForEpisode(humanShots),
      game: game.game,
      stage: game.stage,
      // 快照拍 = 站定起点；判分窗口 = [shootAt, 段末]，执行器与人类同窗口。
      startTick: Math.min(e.carveAt, e.start),
      shootAt: e.start - Math.min(e.carveAt, e.start),
      endTick,
      budget: e.end - Math.min(e.carveAt, e.start) + 1,
      humanShots,
      humanHits,
      humanFrenzy,
      humanAimed,
      humanAimedHits,
      note: `${len} 拍 · 人类 ${humanShots} 枪 ${humanHits} 中${
        humanFrenzy > 0 ? `（frenzy ${humanFrenzy}）` : ''
      }`,
    })
  }

  // 同 (cls, start, target) 去重；起点拍玩家必须在场（否则执行器接管时没有坦克）。
  const seen = new Set<string>()
  return out.filter((c) => {
    if (!aliveAt[c.startTick]) return false
    const key = `${c.cls}:${c.startTick}:${c.powerUpId ?? c.enemyId ?? (c.cell26s ?? []).join('.')}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** 每 (class,tier) 等步长抽样到 cap 条（跨局均匀）。 */
function capCandidates(all: Candidate[], cap: number): Candidate[] {
  const by = new Map<string, Candidate[]>()
  for (const c of all) {
    const k = `${c.cls}/${c.tier}`
    const list = by.get(k)
    if (list) list.push(c)
    else by.set(k, [c])
  }
  const out: Candidate[] = []
  for (const list of by.values()) {
    list.sort((a, b) => a.game - b.game || a.startTick - b.startTick)
    if (list.length <= cap) {
      out.push(...list)
      continue
    }
    const step = list.length / cap
    for (let i = 0; i < cap; i++) out.push(list[Math.floor(i * step)]!)
  }
  return out
}

// ------------------------------------------------------------------ pass 2: snapshot + goals

function buildAndWrite(
  root: string,
  c: Candidate,
  world: World,
  snap: WorldSnapshot,
  humanPath: number[],
): string | null {
  const goals: ScenarioGoal[] = []
  let success: ScenarioSuccess | null = null
  let tier = c.tier
  let note: string | undefined

  if (c.cls === 'pickup') {
    const pu = world.powerUps.find((p) => p.id === c.powerUpId && p.alive)
    if (!pu) return null
    const v = mapCell26ToVertex(
      world.tileMap,
      Math.floor((pu.x + pu.w / 2) / CELL) % GRID,
      Math.floor((pu.y + pu.h / 2) / CELL),
    )
    if (v < 0) return null
    goals.push({ type: GOAL_PICKUP, targetKind: 1, cell: v })
    success = { kind: 'pickup', powerUpId: pu.id }
    note = `dist ${c.distance ?? '?'} cells`
  } else if (c.cls === 'shoot') {
    // 片段里人类可能对着不同方向开火 ⇒ 给**全部活敌**都挂 SHOOT 目标（近的先），
    // 执行器打谁、什么时候转向由它自己决定；判据只看「这段里打中几次」。
    const alive = aliveEnemies(world)
    if (alive.length === 0) return null
    for (const e of alive) goals.push(entityGoal(world, e, GOAL_SHOOT))
    success = { kind: 'episode' }
    // 保留在途玩家子弹：执行器要根据 world 数据预判「这发弹会拆掉挡路的砖，火线将打开」。
    note = c.note
  } else if (c.cls === 'hunt') {
    const alive = aliveEnemies(world).filter((e) => (c.enemyIds ?? []).includes(e.id))
    if (alive.length === 0) return null
    // 近的先打（entityGoal.slot 就是按到玩家距离排的槽位）：同类型目标按注入序执行。
    const huntGoals = alive.map((e) => entityGoal(world, e, GOAL_HUNT))
    huntGoals.sort((a, b) => (a.slot ?? 9) - (b.slot ?? 9))
    for (const g of huntGoals) goals.push(g)
    success = { kind: 'clear', enemyIds: alive.map((e) => e.id) }
    if (alive.length !== (c.enemyIds ?? []).length) tier = tierForHunt(alive.length)
    note = `${alive.length} enemies left`
  } else if (c.cls === 'hunt1') {
    // 非终局单目标猎杀：只挂**指定那一辆**（其余敌车仍在场上，是环境的一部分）。
    const id = (c.enemyIds ?? [])[0]
    const tank = id === undefined ? undefined : world.allTanks.find((e) => e.id === id)
    if (!tank || !tank.alive || tank.spawnTimer > 0) return null
    const pl = world.player
    if (!pl || !pl.alive) return null
    goals.push(entityGoal(world, tank, GOAL_HUNT))
    success = { kind: 'kill', enemyIds: [tank.id] }
    note = c.note ?? `kill #${tank.id}`
  } else if (c.cls === 'navigate') {
    const cell26 = (c.cell26s ?? [])[0]
    if (cell26 === undefined) return null
    const v = mapCell26ToVertex(world.tileMap, cell26 % GRID, (cell26 / GRID) | 0)
    if (v < 0) return null
    goals.push({ type: GOAL_NAVIGATE, targetKind: 1, cell: v })
    success = { kind: 'cell', cell: v }
  } else {
    const cells: number[] = []
    for (const cell26 of c.cell26s ?? []) {
      const col = cell26 % GRID
      const row = (cell26 / GRID) | 0
      const v = mapCell26ToVertex(world.tileMap, col, row)
      if (v < 0) continue
      if (world.tileMap.grid[(v / 25) | 0]![v % 25] !== 'brick') continue // 这格本来就没砖
      if (!cells.includes(v)) cells.push(v)
    }
    if (cells.length === 0) return null
    // 顺序 = 从玩家起点出发的**贪心最近链**（≤6 面墙，近似 TSP）。
    // 旧版只按「到起点的距离」单点排序：凿完第 1 面墙后，第 2 面常在反方向 ⇒ 预算全花在路上
    // （x121·12k 的 m03/m06 失败局里 19/25 是「只剩 1 面墙没凿」）。
    const pc = world.player
      ? cell25Of(world.player.x, world.player.y, world.player.w, world.player.h)
      : 0
    let cx = pc % 25
    let cy = (pc / 25) | 0
    const ordered: number[] = []
    const pool = cells.slice()
    while (pool.length > 0) {
      let bi = 0
      let bd = Infinity
      for (let i = 0; i < pool.length; i++) {
        const v = pool[i]!
        const d = Math.abs((v % 25) - cx) + Math.abs(((v / 25) | 0) - cy)
        if (d < bd) {
          bd = d
          bi = i
        }
      }
      const next = pool.splice(bi, 1)[0]!
      ordered.push(next)
      cx = next % 25
      cy = (next / 25) | 0
    }
    for (const v of ordered) goals.push({ type: GOAL_CARVE, targetKind: 1, cell: v })
    success = { kind: 'carve', cells: ordered }
    tier = tierForCarve(cells.length)
    note = `${cells.length} walls`
  }

  const goalKey = goalSignature(goals)
  const id = `${c.cls}-g${c.game}-t${c.startTick}-${goalKey.replace(/[^\w.-]/g, '_')}`.slice(0, 180)
  const meta: ScenarioMeta = {
    id,
    cls: c.cls,
    tier,
    game: c.game,
    stage: c.stage,
    startTick: c.startTick,
    budget: c.budget,
    humanEndTick: c.endTick,
    goals,
    success: success!,
    humanPath,
    ...(c.cls === 'shoot'
      ? {
          shootAt: c.shootAt ?? 0,
          humanShots: c.humanShots ?? 0,
          humanHits: c.humanHits ?? 0,
          humanFrenzy: c.humanFrenzy ?? 0,
          humanAimed: c.humanAimed ?? 0,
          humanAimedHits: c.humanAimedHits ?? 0,
          ...(c.humanHit === undefined ? {} : { humanHit: c.humanHit }),
        }
      : {}),
    ...(note ? { note } : {}),
  }
  const file: ScenarioFile = { version: SCENARIO_VERSION, meta, world: snap }
  writeScenario(root, file)
  return scenarioPath(root, meta)
}

function runPass2(
  root: string,
  games: GameInput[],
  picked: Candidate[],
  maxTicks: number,
  quiet: boolean,
): number {
  const byGame = new Map<number, Candidate[]>()
  for (const c of picked) {
    const list = byGame.get(c.game)
    if (list) list.push(c)
    else byGame.set(c.game, [c])
  }
  let written = 0
  for (const game of games) {
    const cs = byGame.get(game.game)
    if (!cs || cs.length === 0) continue
    // 同一局在两遍扫描里必须拿到同一串 id（genId 是进程级单调计数器）。
    // 只用于诊断克隆：实体在函数结束时全部丢弃，冻结/回滚是安全的。
    written += withFrozenIdCounterForDiagnostics(() =>
      runPass2Game(root, game, cs, maxTicks, quiet),
    )
  }
  return written
}

function runPass2Game(
  root: string,
  game: GameInput,
  cs: Candidate[],
  maxTicks: number,
  quiet: boolean,
): number {
  let written = 0
  {
    const want = new Map<number, Candidate[]>()
    for (const c of cs) {
      const list = want.get(c.startTick)
      if (list) list.push(c)
      else want.set(c.startTick, [c])
    }
    const world = setupWorld(game.replay)
    const input = new ReplayInput(game.replay.frames)
    const sim = new Simulation(world, input)
    sim.input2 = input.input2 ?? null
    const cells25: number[] = []
    const aliveTick: number[] = []
    let maxStart = 0
    // 人类轨迹要覆盖到**最后一个片段的结束拍**；旧版只跑到 maxStart，后面全是 `-1`
    // （快照 startTick 到完成之间的人工轨迹整段丢失 ⇒ 没法对照「人类怎么走」）。
    let maxEnd = 0
    for (const c of cs) {
      maxStart = Math.max(maxStart, c.startTick)
      maxEnd = Math.max(maxEnd, Math.min(c.endTick, c.startTick + c.budget))
    }
    const until = Math.min(Math.max(maxStart, maxEnd), maxTicks - 1)
    for (let t = 0; t <= until; t++) {
      sim.tick()
      input.advance()
      world.consumeEvents()
      const p = world.player
      cells25.push(p ? cell25Of(p.x, p.y, p.w, p.h) : -1)
      aliveTick.push(p && p.alive ? 1 : 0)
      const list = want.get(t)
      if (!list) continue
      for (const c of list) {
        if (!aliveTick[t]) continue // 快照拍玩家不在场（死亡/复活间隙）⇒ 执行器无从接管
        const snap = cloneWorld(world)
        // 人类轨迹：起点到完成，每 4 拍一个格
        const end = Math.min(c.endTick, t + c.budget)
        const path: number[] = []
        for (let k = t; k <= end; k += 4) path.push(cells25[k] ?? -1)
        const p2 = buildAndWrite(root, c, world, snap, path)
        if (p2) written += 1
      }
    }
    if (!quiet)
      console.log(`[pass2] game ${game.game}: ${cs.length} candidates -> ${written} written`)
  }
  return written
}

// ------------------------------------------------------------------ main

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  mkdirSync(args.out, { recursive: true })
  if (args.fresh) {
    // 只删本工具自己的产物（`*.json.gz`），不碰目录里的 README/manifest 之外的任何东西；
    // 带 `--classes` 时只清这些 class 的子目录（分班重生成不动别的档）。
    let removed = 0
    const rec = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        const st = statSync(p)
        if (st.isDirectory()) rec(p)
        else if (name.endsWith('.json.gz')) {
          unlinkSync(p)
          removed += 1
        }
      }
    }
    for (const name of readdirSync(args.out)) {
      const p = join(args.out, name)
      if (!statSync(p).isDirectory()) continue
      if (args.classes && !args.classes.has(name as ScenarioClass)) continue
      rec(p)
    }
    if (!args.quiet)
      console.log(`[fresh] removed ${removed} stale scenario files under ${args.out}`)
  }
  const games = loadGames(args.replays, args.games)
  const glFull = new Map<number, GameLabels>()
  for (const g of games) {
    const frames = unpackFrames(g.replay.frames)?.p1.length ?? 0
    const n = Math.max(1, Math.min(args.ticks, Math.max(frames, 1)))
    glFull.set(g.game, emptyGameLabels(n))
  }
  ingestLabelsFile(join(args.labels, 'labels.ndjson'), glFull)

  const all: Candidate[] = []
  for (const g of games) {
    const gl = glFull.get(g.game)!
    const maxTicks = Math.min(args.ticks, gl.ticks)
    const cs = withFrozenIdCounterForDiagnostics(() =>
      collectCandidates(g, gl.mask, gl.cells, maxTicks),
    )
    for (const c of cs) if (!args.classes || args.classes.has(c.cls)) all.push(c)
  }
  const picked = capCandidates(all, args.cap)
  mkdirSync(args.out, { recursive: true })
  const written = runPass2(args.out, games, picked, args.ticks, args.quiet)

  // manifest：按磁盘上的实际文件清点（多次分 class 跑进同一目录也能得到全量账）。
  const counts: Record<string, Record<string, number>> = {}
  for (const cls of readdirSync(args.out)) {
    const clsDir = join(args.out, cls)
    let tiers: string[] = []
    try {
      tiers = readdirSync(clsDir)
    } catch {
      continue
    }
    for (const tier of tiers) {
      let n = 0
      try {
        n = readdirSync(join(clsDir, tier)).filter((f) => f.endsWith('.json.gz')).length
      } catch {
        continue
      }
      if (n === 0) continue
      const t = counts[cls] ?? (counts[cls] = {})
      t[tier] = n
    }
  }
  const manifest = {
    version: SCENARIO_VERSION,
    generatedAt: new Date().toISOString(),
    source: {
      replays: args.replays,
      labels: args.labels,
      games: games.length,
      ticks: args.ticks,
      cap: args.cap,
      classes: args.classes ? [...args.classes] : SCENARIO_CLASSES,
    },
    candidates: all.length,
    sampled: picked.length,
    written,
    counts,
  }
  writeFileSync(join(args.out, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  const lines = [
    '# 场景目录',
    '',
    `来源：${args.replays} · ${games.length} 局 × ≤${args.ticks} 拍`,
    '',
    '| class | tier | n |',
    '|---|---|---:|',
  ]
  for (const cls of SCENARIO_CLASSES) {
    const byTier = counts[cls]
    if (!byTier) continue
    for (const [tier, n] of Object.entries(byTier).sort()) lines.push(`| ${cls} | ${tier} | ${n} |`)
  }
  lines.push('', `候选 ${all.length} 条，抽样 ${picked.length} 条，写档 ${written} 个。`)
  writeFileSync(join(args.out, 'README.md'), lines.join('\n'), 'utf8')
  console.log(lines.join('\n'))
}

main()

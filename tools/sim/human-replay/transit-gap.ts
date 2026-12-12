/**
 * transit-gap.ts — 「转场」场景族的配对跑台（2026-12-12，零训练）。
 *
 * 背景：x185 语料里 10.5% 的拍没有任何 aligned 标签（PICKUP/DEFEND/HUNT/SHOOT/FREEZE），
 * 另有 6.1% 只有 NAVIGATE/CARVE。这些拍多数是「玩家在移动、没在打」的转场段
 * （见 tmp/uncovered-context.ts：未覆盖拍 75.6% 在移动）。本工具把这类段归纳成
 * **TRANSIT 目标**（从 A 格移动到 B 格），用配对双臂量执行器是否接近人类。
 *
 * 口径：
 *   · 段 = 未覆盖 run 内的「持续移动」子段（input 有方向 ≥70% 拍、开火 ≤30% 拍、长度 ≥10 拍）；
 *   · 起点 = 子段开始拍的世界快照（回放重建）；目标 = 子段结束拍玩家中心格（25 网格）；
 *   · 人类预算 = 子段长度；执行器预算 = 人类 × `--budget-mult`（缺省 4，封顶 3000）；
 *   · 判据 = 到达（`footprint(dest, x, y)`，与 NAVIGATE 场景同款）；
 *   · 并报：耗时比中位、受击/千存活拍、damageTaken、失败归类（走不到/卡死/超时）。
 *
 * 用法：
 *   bun tools/sim/human-replay/transit-gap.ts --labels tmp/goal-labels-v2-x185 [--replays nn-demo/…] \
 *     [--out tmp/transit-gap-x185] [--min-len 10] [--limit N]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DIFFICULTIES } from '../../../src/config/difficulty'
import { DEFAULT_RULES, RULES } from '../../../src/config/rules'
import { STAGES } from '../../../src/config/stages'
import { World } from '../../../src/game/World'
import { Simulation } from '../../../src/game/Simulation'
import { GoalController } from '../../../src/nn/goal-controller'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import { cloneWorld, restoreWorld } from '../../../src/snapshot/WorldSerializer'
import type { WorldSnapshot } from '../../../src/snapshot/types'
import { cell25Of, footprint } from './scenario-common'

// ------------------------------------------------------------------ args

interface Args {
  labels: string
  replays: string
  out: string
  minLen: number
  moveFrac: number
  fireFrac: number
  budgetMult: number
  maxBudget: number
  limit: number
  quiet: boolean
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  return {
    labels: argv.includes('--labels')
      ? argv[argv.indexOf('--labels') + 1]!
      : 'tmp/goal-labels-v2-x185',
    replays: argv.find((a) => a.endsWith('.ndjson')) ?? 'nn-demo/human-classic35-hard-x185.ndjson',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/transit-gap',
    minLen: Math.floor(num(argv, '--min-len', 10)),
    moveFrac: num(argv, '--move-frac', 0.7),
    fireFrac: num(argv, '--fire-frac', 0.3),
    budgetMult: (() => {
      const v = num(argv, '--budget-mult', 4)
      return v >= 1 ? v : 4
    })(),
    maxBudget: Math.floor(num(argv, '--max-budget', 3000)),
    limit: Math.floor(num(argv, '--limit', 0)),
    quiet: argv.includes('--quiet'),
  }
}

// ------------------------------------------------------------------ 段

const ALIGNED = new Set([1, 3, 4, 6, 7])

interface Seg {
  id: string
  game: number
  stage: number
  start: number
  end: number
  len: number
  dest: number
  /** 分层：人类该段位移的曼哈顿格数 */
  dist: number
}

function loadMasks(labelsPath: string): {
  masks: Map<number, Uint8Array>
  ticks: Map<number, number>
} {
  const masks = new Map<number, Uint8Array>()
  const ticks = new Map<number, number>()
  for (const l of readFileSync(labelsPath, 'utf8').split('\n')) {
    if (!l) continue
    const o = JSON.parse(l) as { game: number; tick: number; labels: Array<{ type: number }> }
    let m = masks.get(o.game)
    if (!m) {
      m = new Uint8Array(20000)
      masks.set(o.game, m)
    }
    let bits = 0
    for (const x of o.labels) if (ALIGNED.has(x.type)) bits |= 1 << x.type
    m[o.tick] = bits
    ticks.set(o.game, Math.max(ticks.get(o.game) ?? 0, o.tick + 1))
  }
  return { masks, ticks }
}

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

interface TickRec {
  moving: boolean
  firing: boolean
  cell: number
}

/** 第一遍：重放，找未覆盖 run 里的持续移动子段。 */
function collectSegs(
  replaysPath: string,
  masks: Map<number, Uint8Array>,
  ticks: Map<number, number>,
  args: Args,
): { segs: Seg[]; totalRunTicks: number; segTicks: number } {
  const segs: Seg[] = []
  const raw = readFileSync(replaysPath, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
  let totalRunTicks = 0
  let segTicks = 0
  for (let gi = 0; gi < raw.length; gi++) {
    const m = masks.get(gi)
    if (!m) continue
    const parsed = parseReplayFile(raw[gi]!)
    if ('error' in parsed) continue
    const replay = parsed.replay
    const stage = replay.initialSnapshot.stageIndex ?? replay.metadata?.stage ?? 0
    const world = worldFromSnap(replay.initialSnapshot, stage)
    const input = new ReplayInput(replay.frames)
    const sim = new Simulation(world, input)
    sim.input2 = input.input2 ?? null
    const n = ticks.get(gi)!
    const recs: TickRec[] = Array.from({ length: n })
    for (let t = 0; t < n && !input.isFinished && world.state === 'playing'; t++) {
      const p = world.player
      const dir = input.getMoveDirection()
      recs[t] = {
        moving: !!dir,
        firing: input.isFiring(),
        cell: p ? cell25Of(p.x, p.y, p.w, p.h) : -1,
      }
      sim.tick()
      input.advance()
      world.consumeEvents()
    }
    // 未覆盖 run
    let i = 0
    while (i < n) {
      if (m[i] !== 0) {
        i++
        continue
      }
      let j = i
      while (j < n && m[j] === 0) j++
      totalRunTicks += j - i
      // run 内找持续移动子段
      let s = -1
      for (let t = i; t <= j; t++) {
        const mv = t < j && recs[t]!.moving
        if (mv && s < 0) s = t
        if (!mv && s >= 0) {
          const e = t
          const len = e - s
          if (len >= args.minLen) {
            let fires = 0
            for (let k = s; k < e; k++) if (recs[k]!.firing) fires++
            const frac = fires / len
            if (frac <= args.fireFrac && countMove(recs, s, e) / len >= args.moveFrac) {
              const dest = recs[e - 1]!.cell
              const start = recs[s]!.cell
              const dist =
                dest >= 0 && start >= 0
                  ? Math.abs((dest % 25) - (start % 25)) +
                    Math.abs(((dest / 25) | 0) - ((start / 25) | 0))
                  : 0
              segs.push({
                id: `tr-g${gi}-t${s}`,
                game: gi,
                stage,
                start: s,
                end: e,
                len,
                dest,
                dist,
              })
              segTicks += len
            }
          }
          s = -1
        }
      }
      i = j
    }
    if (!args.quiet) console.log(`  game ${gi + 1}/${raw.length} · segs ${segs.length}`)
  }
  return { segs, totalRunTicks, segTicks }
}
function countMove(recs: TickRec[], s: number, e: number): number {
  let c = 0
  for (let k = s; k < e; k++) if (recs[k]!.moving) c++
  return c
}

// ------------------------------------------------------------------ 臂

interface ArmRes {
  arrived: boolean
  ticks: number
  timeout: boolean
  stuck: number
  hitsTaken: number
  damage: number
  dead: boolean
  pathCells: number
}

function runHuman(
  w: World,
  frames: ConstructorParameters<typeof ReplayInput>[0],
  start: number,
  budget: number,
  dest: number,
): ArmRes {
  const input = new ReplayInput(frames)
  input.seekTo(start + 1)
  const sim = new Simulation(w, input)
  sim.input2 = input.input2 ?? null
  return runArm(w, sim, budget, dest, () => input.advance())
}

function runExec(w: World, dest: number, budget: number): ArmRes {
  const ctl = new GoalController(w, {})
  ctl.setGoals([{ type: 5, targetKind: 1, cell: dest }]) // GOAL_NAVIGATE
  const sim = new Simulation(w, ctl)
  return runArm(w, sim, budget, dest, () => ctl.endFrame())
}

function runArm(
  w: World,
  sim: Simulation,
  budget: number,
  dest: number,
  afterTick: () => void,
): ArmRes {
  const r: ArmRes = {
    arrived: false,
    ticks: 0,
    timeout: false,
    stuck: 0,
    hitsTaken: 0,
    damage: 0,
    dead: false,
    pathCells: 0,
  }
  let lastCell = -1
  let hold = 0
  for (let k = 1; k <= budget; k++) {
    sim.tick()
    afterTick()
    for (const ev of w.consumeEvents()) {
      if (ev.type === 'player_hit') r.hitsTaken += 1
      if (ev.type === 'player_damage') r.damage += (ev as { damage?: number }).damage ?? 0
    }
    const p = w.player
    if (!p) {
      r.dead = true
      r.ticks = k
      break
    }
    r.ticks = k
    if (footprint(dest, p.x, p.y)) {
      r.arrived = true
      break
    }
    const c = cell25Of(p.x, p.y, p.w, p.h)
    if (c === lastCell) hold++
    else {
      lastCell = c
      hold = 0
      r.pathCells++
    }
  }
  r.stuck = hold
  if (!r.arrived && !r.dead) r.timeout = true
  return r
}

// ------------------------------------------------------------------ main

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const t0 = Date.now()
  const { masks, ticks } = loadMasks(join(args.labels, 'labels.ndjson'))
  console.log(`未覆盖判定载入：${masks.size} 局`)
  const { segs, totalRunTicks, segTicks } = collectSegs(args.replays, masks, ticks, args)
  console.log(
    `转场段 ${segs.length} 条 · 覆盖未覆盖拍 ${segTicks}/${totalRunTicks}（${((100 * segTicks) / Math.max(1, totalRunTicks)).toFixed(1)}%）`,
  )
  const picked = args.limit > 0 ? segs.slice(0, args.limit) : segs

  // 第二遍：重建起点快照 + 跑双臂
  const raw = readFileSync(args.replays, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
  const worlds = new Map<
    number,
    { snap: WorldSnapshot; stage: number; frames: ConstructorParameters<typeof ReplayInput>[0] }
  >()
  for (let gi = 0; gi < raw.length; gi++) {
    const parsed = parseReplayFile(raw[gi]!)
    if ('error' in parsed) continue
    if (!picked.some((s) => s.game === gi)) continue
    worlds.set(gi, {
      snap: parsed.replay.initialSnapshot,
      stage: parsed.replay.initialSnapshot.stageIndex ?? parsed.replay.metadata?.stage ?? 0,
      frames: parsed.replay.frames,
    })
  }

  const rows: Array<{
    id: string
    game: number
    stage: number
    len: number
    dist: number
    dest: number
    h: ArmRes
    e: ArmRes
  }> = []
  // 需要逐 tick 重放到 start；按 game 分组顺序处理
  const byGame = new Map<number, typeof picked>()
  for (const s of picked) {
    const arr = byGame.get(s.game) ?? []
    arr.push(s)
    byGame.set(s.game, arr)
  }
  for (const [gi, list] of byGame) {
    const info = worlds.get(gi)!
    const w0 = worldFromSnap(info.snap, info.stage)
    const input = new ReplayInput(info.frames)
    const sim = new Simulation(w0, input)
    sim.input2 = input.input2 ?? null
    const want = new Map<number, (typeof list)[number]>()
    for (const s of list) want.set(s.start, s)
    const snaps = new Map<number, WorldSnapshot>()
    const maxEnd = Math.max(...list.map((s) => s.end))
    for (let t = 0; t <= maxEnd && !input.isFinished && w0.state === 'playing'; t++) {
      if (want.has(t)) snaps.set(t, cloneWorld(w0))
      sim.tick()
      input.advance()
      w0.consumeEvents()
    }
    for (const s of list) {
      const snap = snaps.get(s.start)
      if (!snap) continue
      const frames = info.frames
      const wH = worldFromSnap(snap, s.stage)
      const h = runHuman(wH, frames, s.start, s.len, s.dest)
      const wE = worldFromSnap(snap, s.stage)
      const e = runExec(wE, s.dest, Math.min(Math.round(s.len * args.budgetMult), args.maxBudget))
      rows.push({
        id: s.id,
        game: s.game,
        stage: s.stage,
        len: s.len,
        dist: s.dist,
        dest: s.dest,
        h,
        e,
      })
    }
    if (!args.quiet) console.log(`  arms ${gi + 1}/${raw.length} · rows ${rows.length}`)
  }

  // ---- 汇总
  const buckets = new Map<
    string,
    { n: number; eArr: number; hArr: number; ratio: number[]; hits: number[]; dmg: number[] }
  >()
  const add = (k: string, row: (typeof rows)[number]) => {
    const b = buckets.get(k) ?? { n: 0, eArr: 0, hArr: 0, ratio: [], hits: [], dmg: [] }
    b.n++
    if (row.e.arrived) b.eArr++
    if (row.h.arrived) b.hArr++
    if (row.e.arrived && row.h.arrived) b.ratio.push(row.e.ticks / Math.max(1, row.h.ticks))
    b.hits.push(row.e.hitsTaken)
    b.dmg.push(row.e.damage)
    buckets.set(k, b)
  }
  for (const r of rows) {
    const k = r.dist >= 12 ? 'd12+' : r.dist >= 6 ? 'd06-11' : r.dist >= 3 ? 'd03-05' : 'd00-02'
    add(k, r)
  }
  const med = (a: number[]) => {
    if (!a.length) return 0
    const s = [...a].sort((x, y) => x - y)
    return s[s.length >> 1]!
  }
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
  console.log('\n## 主表（按位移距离档）')
  console.log('| 档 | n | exec 到达 | human 到达 | 耗时比中位 | 受击/千拍 | damage | 超时 | 死亡 |')
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
  const order = ['d00-02', 'd03-05', 'd06-11', 'd12+']
  let tn = 0,
    teA = 0,
    thA = 0,
    tRatio: number[] = [],
    tHits: number[] = [],
    tDmg: number[] = [],
    tTo = 0,
    tDead = 0
  for (const k of order) {
    const b = buckets.get(k)
    if (!b) continue
    const to = rows.filter(
      (r) =>
        (r.dist >= 12 ? 'd12+' : r.dist >= 6 ? 'd06-11' : r.dist >= 3 ? 'd03-05' : 'd00-02') ===
          k && r.e.timeout,
    ).length
    const dead = rows.filter(
      (r) =>
        (r.dist >= 12 ? 'd12+' : r.dist >= 6 ? 'd06-11' : r.dist >= 3 ? 'd03-05' : 'd00-02') ===
          k && r.e.dead,
    ).length
    console.log(
      `| ${k} | ${b.n} | ${((100 * b.eArr) / b.n).toFixed(1)}% | ${((100 * b.hArr) / b.n).toFixed(1)}% | ${med(b.ratio).toFixed(2)} | ${(
        (sum(b.hits) /
          Math.max(
            1,
            rows
              .filter(
                (r) =>
                  (r.dist >= 12
                    ? 'd12+'
                    : r.dist >= 6
                      ? 'd06-11'
                      : r.dist >= 3
                        ? 'd03-05'
                        : 'd00-02') === k,
              )
              .reduce((a, r) => a + r.e.ticks, 0),
          )) *
        1000
      ).toFixed(2)} | ${sum(b.dmg)} | ${to} | ${dead} |`,
    )
    tn += b.n
    teA += b.eArr
    thA += b.hArr
    tRatio = tRatio.concat(b.ratio)
    tHits = tHits.concat(b.hits)
    tDmg = tDmg.concat(b.dmg)
    tTo += to
    tDead += dead
  }
  const totAlive = rows.reduce((a, r) => a + r.e.ticks, 0)
  console.log(
    `| ALL | ${tn} | ${((100 * teA) / Math.max(1, tn)).toFixed(1)}% | ${((100 * thA) / Math.max(1, tn)).toFixed(1)}% | ${med(tRatio).toFixed(2)} | ${(
      (sum(tHits) / Math.max(1, totAlive)) *
      1000
    ).toFixed(2)} | ${sum(tDmg)} | ${tTo} | ${tDead} |`,
  )

  mkdirSync(args.out, { recursive: true })
  writeFileSync(join(args.out, 'rows.json'), JSON.stringify(rows, null, 1))
  console.log(
    `\n写出 ${join(args.out, 'rows.json')} · 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  )
}

main()

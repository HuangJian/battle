/**
 * scenario-run.ts — 场景目录跑台：逐快照重建 World、注入单个目标、执行器接管、对照人类。
 *
 * 父进程把场景文件轮询分片给 K 个常驻 bun worker（各自处理一整片，不为每个场景冷启动），
 * worker 输出每场景一行 JSON。报告按 class × tier 汇总成功率/失败原因/完成拍数。
 *
 * 用法：
 *   bun tools/sim/human-replay/scenario-run.ts --catalog tmp/scenarios-x121 --workers 8 --dodge
 *   bun tools/sim/human-replay/scenario-run.ts --catalog tmp/scenarios-x121 --class pickup --tier k05 --trace 5
 *   bun tools/sim/human-replay/scenario-run.ts --catalog tmp/scenarios-x121 --limit 50 --workers 4
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { GoalController, GOAL_SHOOT, type GoalTokenLike } from '../../../src/ai/rule'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/ai/rule/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/ai/rule/threat'
import {
  cell25Of,
  classifyShot,
  footprint,
  rayHitsEnemy,
  readScenario,
  worldFromScenario,
  type ScenarioClass,
  type ScenarioFile,
} from './scenario-common'
import { entityGoal } from './goal-human-map'

const CELLS = 25

// ------------------------------------------------------------------ args

interface Args {
  catalog: string
  out: string
  workers: number
  classes: Set<ScenarioClass> | null
  tiers: Set<string> | null
  limit: number
  dodge: boolean
  replanEvery: number
  maxBudget: number
  /** 执行器预算 = 人类预算 × mult（用户 2026-12-10：1.5× 内算完成，但耗时比要记录）。 */
  budgetMult: number
  /** SHOOT 空放枪门（`blindShotScore` 下限；0 = 关）。只用于 A/B。 */
  shootMin: number
  /** 长提前量放行门（`leadProbability` 下限；1 = 只接受敌人无法转向）。 */
  leadMin: number
  /** 横穿时机模型开关（默认关；A/B 用）。 */
  crossWait: boolean
  /** 转向开火（侧/背面顺路射击）开关，A/B 用。 */
  turnFire: boolean
  /** 转向开火 A/B 臂：打完即收（默认保持侧/背朝向满冷却再转回）。 */
  turnFireRelease: boolean
  /** 威胁感知 A* 开关（A/B 用；缺省开）。 */
  threatAvoid: boolean
  /** 选路偏向交火（缺省开；`--no-fire-route` = 纯最短路）。 */
  fireRoute: boolean
  /** 路线层掩体（A/B 用；缺省关，R13）。 */
  coverRoute: boolean
  /** 掩体折扣的冷却中剂量（0 = 用 tuning 缺省）。 */
  coverBonus: number
  /** 火线格罚上限（tuning 缺省 1.2；扫描用）。 */
  lanePenalty: number
  /** 火线投影长度（格；tuning 缺省 14）。 */
  laneCells: number
  /** 动态威胁门（A/B 用；缺省关）。 */
  threatHold: boolean
  /** 提前规避（A/B 用；缺省开）：落点有炮弹就换一步走。 */
  threatStep: boolean
  /** 站定射击（A/B 用；缺省关）。 */
  stopFire: boolean
  /** 交火站定（缺省开；`--no-hold-fire` 为配对旧臂）。 */
  holdFire: boolean
  /** 转向预判（缺省开；`--no-turn-defer` 为配对旧臂）。 */
  turnDefer: boolean
  /** 站定安全闸（A/B 用；缺省关）。 */
  holdFireSafe: boolean
  /** 站定余量退出（A/B 用；缺省关）。 */
  holdFireSlackExit: boolean
  /** 开放档（A/B 用；缺省关）。 */
  holdFireOpen: boolean
  /** 选位开火（缺省开；`--no-fire-step` = 配对旧臂）。 */
  fireStep: boolean
  /** 选位开火的路线保护（缺省开；`--fire-step-back` = 旧版四方向任选）。 */
  fireStepToward: boolean
  /** 一步横向脱离火线（A/B 用；缺省关）。 */
  laneStep: boolean
  /** 进火线前等安全窗口（A/B 用；缺省关）。 */
  laneWait: boolean
  /** 掩体停顿（A/B 用；缺省关，R13）。 */
  coverStop: boolean
  /** 定时火线定价（A/B 用；缺省关）。 */
  laneTiming: boolean
  /** 清路优先（A/B 用；缺省关）。 */
  routeClear: boolean
  /** 顺路开火的横向容差（格；0 = 用 tuning 缺省）。 */
  opfireLateral: number
  /** 提前规避的敌弹时间窗口（拍；0 = 用 tuning 缺省）。 */
  threatWindow: number
  trace: number
  quiet: boolean
  worker: boolean
  /** 上一轮的报告目录（`--compare`），只用于在报告里打 Δrate，不参与判定。 */
  compare: string | null
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function parseArgs(argv: string[]): Args {
  const csv = (flag: string): string[] | null => {
    const i = argv.indexOf(flag)
    if (i < 0) return null
    const s = argv[i + 1] ?? ''
    return s.trim().length ? s.split(',').map((x) => x.trim()) : null
  }
  return {
    catalog: argv.includes('--catalog') ? argv[argv.indexOf('--catalog') + 1]! : 'tmp/scenarios',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/scenario-report',
    workers: Math.floor(num(argv, '--workers', 8)),
    classes: (() => {
      const list = csv('--class')
      return list ? new Set(list as ScenarioClass[]) : null
    })(),
    tiers: csv('--tier') ? new Set(csv('--tier')!) : null,
    limit: Math.floor(num(argv, '--limit', 0)),
    dodge: argv.includes('--dodge'),
    replanEvery: Math.max(1, Math.floor(num(argv, '--replan', 30))),
    budgetMult: (() => {
      const i = argv.indexOf('--budget-mult')
      const v = i >= 0 ? Number(argv[i + 1]) : 1.5
      return Number.isFinite(v) && v >= 1 ? v : 1.5
    })(),
    shootMin: (() => {
      const i = argv.indexOf('--shoot-min')
      const v = i >= 0 ? Number(argv[i + 1]) : BLIND_MIN_PROB
      return Number.isFinite(v) && v >= 0 ? v : BLIND_MIN_PROB
    })(),
    leadMin: (() => {
      const i = argv.indexOf('--lead-min')
      const v = i >= 0 ? Number(argv[i + 1]) : LEAD_MIN_PROB
      return Number.isFinite(v) && v >= 0 && v <= 1 ? v : LEAD_MIN_PROB
    })(),
    crossWait: !argv.includes('--cross-wait') || argv[argv.indexOf('--cross-wait') + 1] !== '0',
    // 缺省开（执行器缺省即开）；`--no-turn-fire` = 配对旧臂。
    turnFire: !argv.includes('--no-turn-fire'),
    turnFireRelease: argv.includes('--turn-fire-release'),
    threatAvoid: !argv.includes('--no-threat'),
    fireRoute: !argv.includes('--no-fire-route'),
    coverRoute: argv.includes('--cover-route'),
    coverBonus: num(argv, '--cover-bonus', 0),
    lanePenalty: num(argv, '--lane-penalty', THREAT_LANE_PENALTY),
    laneCells: Math.max(1, Math.floor(num(argv, '--lane-cells', THREAT_LANE_MAX_CELLS))),
    threatHold: argv.includes('--threat-hold'),
    threatStep: !argv.includes('--no-threat-step'),
    stopFire: argv.includes('--stop-fire'),
    holdFire: !argv.includes('--no-hold-fire'),
    turnDefer: !argv.includes('--no-turn-defer'),
    holdFireSafe: argv.includes('--hf-safe'),
    holdFireSlackExit: argv.includes('--hf-slack-exit'),
    holdFireOpen: argv.includes('--hf-open'),
    fireStep: !argv.includes('--no-fire-step'),
    fireStepToward: !argv.includes('--fire-step-back'),
    laneStep: argv.includes('--lane-step'),
    laneWait: argv.includes('--lane-wait'),
    coverStop: argv.includes('--cover-stop'),
    laneTiming: argv.includes('--lane-timing'),
    routeClear: argv.includes('--route-clear'),
    opfireLateral: num(argv, '--opfire-lateral', 0),
    threatWindow: num(argv, '--threat-window', 0),
    // 执行器预算上限（安全帽）；1.5× 下人类预算封顶 1500 ⇒ 2250，留余量到 3000。
    maxBudget: Math.floor(num(argv, '--max-budget', 3000)),
    trace: Math.floor(num(argv, '--trace', 0)),
    quiet: argv.includes('--quiet'),
    worker: argv.includes('--worker'),
    compare: argv.includes('--compare') ? argv[argv.indexOf('--compare') + 1]! : null,
  }
}

// ------------------------------------------------------------------ catalog walk

function walkFiles(root: string): string[] {
  const out: string[] = []
  const rec = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) rec(p)
      else if (name.endsWith('.json.gz')) out.push(p)
    }
  }
  rec(root)
  return out.sort()
}

/** `<root>/<class>/<tier>/<id>.json.gz` → class / tier。 */
function classTierOf(root: string, path: string): { cls: string; tier: string } {
  const rel = relative(root, path).split(/[\\/]/)
  return { cls: rel[0] ?? '?', tier: rel[1] ?? '?' }
}

function pickFiles(root: string, args: Args): string[] {
  let files = walkFiles(root)
  if (args.classes) {
    const set = new Set(args.classes)
    files = files.filter((p) => set.has(classTierOf(root, p).cls as ScenarioClass))
  }
  if (args.tiers) {
    files = files.filter((p) => args.tiers!.has(classTierOf(root, p).tier))
  }
  if (args.limit > 0) {
    // 每 class/tier 取前 limit 个，便于快速迭代
    const per = new Map<string, number>()
    files = files.filter((p) => {
      const { cls, tier } = classTierOf(root, p)
      const k = `${cls}/${tier}`
      const n = per.get(k) ?? 0
      if (n >= args.limit) return false
      per.set(k, n + 1)
      return true
    })
  }
  return files
}

// ------------------------------------------------------------------ one scenario

interface TraceRow {
  t: number
  pc: number
  goal: number
  goalCell: number
  dist: number | null
  targetHp: number | null
  fire: boolean
}

interface ShotLog {
  t: number
  dir: string
  x: number
  y: number
  /** 开火瞬间目标敌车左上角（找不到 = null）。 */
  tx: number | null
  ty: number | null
}

interface HitLog {
  t: number
  targetId: number
  bulletId: number
}

interface Result {
  id: string
  cls: string
  tier: string
  game: number
  stage: number
  startTick: number
  /** 执行器实际可用预算（= 人类预算 × mult，封顶 max-budget）。 */
  budget: number
  /** 人类原始预算（拍）。 */
  humanBudget: number
  ok: boolean
  /** shoot 类：人类自己在同窗口内打中了没有（对比基线，不参与判据）。 */
  humanHit: boolean
  fail: string
  doneTick: number
  /** 完成耗时 / 人类耗时（>1 = 比人类慢；只对成功局有值）。 */
  ratio?: number
  /** 是否在严格人类预算内完成（口径对照，不影响 ok）。 */
  withinHuman: boolean
  invalid: number
  unreachable: number
  targetGone: number
  shots: number
  /** 提前量射击的标定：放行次数 / 命中次数（`lead.ts` 概率模型的实测命中率）。 */
  silentNoGoal: number
  silentNoLane: number
  firingTicks: number
  readyTicks: number
  /** 引擎侧开火口径（玩家）：想开火 / 被冷却挡 / 被换向取消 / 被弹数挡 / 真发出。 */
  engAttempts: number
  engBlockedCd: number
  engBlockedTurn: number
  engBlockedCap: number
  engDone: number
  /** 判分窗口内玩家发出的全部子弹（不分归类）。 */
  engWindowFire: number
  /** 其中「先撞砖」被判 carve 的（即不在窗口总账里的 shoot 缺口）。 */
  engCarveFire: number
  /** 窗口前（快照 → 判分窗口之间）玩家发出的全部子弹。 */
  engPreWindow: number
  /** 其中按同一口径判 shoot / carve 的。 */
  engPreShoot: number
  engPreCarve: number
  /** 窗口前的 shoot 类子弹打中敌人的次数（把窗口提前到快照时的对照）。 */
  engPreHits: number
  /** 窗口内/前：射线先遇到敌人（= 真的瞄了一辆车）的枪数。 */
  engAimedFire: number
  engPreAimedFire: number
  /** 其中命中的次数。 */
  engAimedHits: number
  engPreAimedHits: number
  leadShots: number
  leadHits: number
  leadProbSum: number
  /** 横穿时机模型主动持火的拍数。 */
  crossWaits: number
  /** CARVE 失败局：还剩几面目标墙没清。 */
  remaining?: number
  /** 本场景玩家实际发射的子弹数（`bullet_fired` 事件；`shots` 只数控制器自判 ready 的决策）。 */
  fired: number
  /** 本场景玩家实际打中的敌人数（`enemy_hit` 事件，按弹去重）。 */
  hitsLanded: number
  /** shoot 长片段：人类那一段开了几枪 / 击中几次。 */
  humanShots: number
  humanHits: number
  /** 每一枪（方向/起点/当时目标位置）；只用于失败归因。 */
  shotLog?: ShotLog[]
  /** 本场景所有弹→敌命中（含打错目标）。 */
  hitLog?: HitLog[]
  finalDist: number | null
  humanEndTick: number
  trace?: TraceRow[]
  error?: string
}

function traceRow(
  world: ReturnType<typeof worldFromScenario>,
  ctl: GoalController,
  t: number,
): TraceRow {
  const p = world.player
  const pc = p ? cell25Of(p.x, p.y, p.w, p.h) : -1
  const g = ctl.activeGoal
  const gc = ctl.activeGoalCell
  const gcell = gc ? gc.row * CELLS + gc.col : -1
  let dist: number | null = null
  if (gc && p) dist = Math.abs(gc.col - ((p.x / CELL) | 0)) + Math.abs(gc.row - ((p.y / CELL) | 0))
  return { t, pc, goal: g?.type ?? -1, goalCell: gcell, dist, targetHp: null, fire: ctl.isFiring() }
}

function runOne(file: string, args: Args, root: string): Result {
  const { cls, tier } = classTierOf(root, file)
  const sc: ScenarioFile = readScenario(file)
  const meta = sc.meta
  const humanBudget = meta.budget
  const budget = Math.min(Math.round(humanBudget * args.budgetMult), args.maxBudget)
  const base: Result = {
    id: meta.id,
    cls,
    tier,
    game: meta.game,
    stage: meta.stage,
    startTick: meta.startTick,
    budget,
    humanBudget,
    ok: false,
    humanHit: meta.humanHit === true,
    fail: 'timeout',
    doneTick: -1,
    withinHuman: false,
    invalid: 0,
    unreachable: 0,
    targetGone: 0,
    shots: 0,
    silentNoGoal: 0,
    silentNoLane: 0,
    firingTicks: 0,
    readyTicks: 0,
    engAttempts: 0,
    engBlockedCd: 0,
    engBlockedTurn: 0,
    engBlockedCap: 0,
    engDone: 0,
    engWindowFire: 0,
    engCarveFire: 0,
    engPreWindow: 0,
    engPreShoot: 0,
    engPreCarve: 0,
    engPreHits: 0,
    engAimedFire: 0,
    engPreAimedFire: 0,
    engAimedHits: 0,
    engPreAimedHits: 0,
    leadShots: 0,
    leadHits: 0,
    leadProbSum: 0,
    crossWaits: 0,
    fired: 0,
    hitsLanded: 0,
    humanShots: 0,
    humanHits: 0,
    finalDist: null,
    humanEndTick: meta.humanEndTick,
  }
  base.humanShots = meta.humanShots ?? 0
  base.humanHits = meta.humanHits ?? 0
  try {
    const world = worldFromScenario(sc)
    if (!world.player || !world.player.alive) {
      base.fail = 'no_player'
      return base
    }
    const eng0 = {
      a: world.fireAttempts,
      cd: world.fireBlockedCooldown,
      turn: world.fireBlockedTurn,
      cap: world.fireBlockedCap,
      done: world.fireDone,
    }
    const ctl = new GoalController(world, {
      replanEvery: args.replanEvery,
      dodge: args.dodge,
      shootMinScore: args.shootMin,
      leadMinProb: args.leadMin,
      crossWait: args.crossWait,
      turnFire: args.turnFire,
      turnFireRelease: args.turnFireRelease,
      threatAvoid: args.threatAvoid,
      fireRoute: args.fireRoute,
      coverRoute: args.coverRoute,
      coverRouteBonus: args.coverBonus > 0 ? args.coverBonus : undefined,
      threatLanePenalty: args.lanePenalty,
      threatLaneCells: args.laneCells,
      threatHold: args.threatHold,
      threatStep: args.threatStep,
      stopFire: args.stopFire,
      holdFire: args.holdFire,
      turnDefer: args.turnDefer,
      holdFireSafe: args.holdFireSafe,
      holdFireSlackExit: args.holdFireSlackExit,
      holdFireOpen: args.holdFireOpen,
      fireStep: args.fireStep,
      fireStepToward: args.fireStepToward,
      laneStep: args.laneStep,
      laneWait: args.laneWait,
      coverStop: args.coverStop,
      laneTiming: args.laneTiming,
      routeClear: args.routeClear,
      opfireLateral: args.opfireLateral > 0 ? args.opfireLateral : undefined,
      threatStepWindow: args.threatWindow > 0 ? args.threatWindow : undefined,
    })
    const sim = new Simulation(world, ctl)
    const goals = meta.goals
    ctl.setGoals(goals)
    // 快照必须**拷贝**：`ctl.stats` 是同一个对象引用，直接相减恒等于 0
    // （2026-12-10 发现的报告 bug：`shots`/`invalid`/`unreachable` 在 results.ndjson 里一直是 0）。
    const shootAt = meta.shootAt ?? 0
    const s0 = { ...ctl.stats }
    const playerBullets = new Set<number>()
    /** 只在判分窗口内发出、且归类为 shoot 的子弹（命中按 bulletId 去重计数）。 */
    const windowBullets = new Set<number>()
    /** 窗口前发出的 shoot 类子弹（只用于「窗口提前到快照」的对照）。 */
    const preBullets = new Set<number>()
    /** 窗口内 / 窗口前：射线先遇到敌人的子弹（命中按子集统计）。 */
    const aimedBullets = new Set<number>()
    const preAimedBullets = new Set<number>()
    const hitIds = new Set<number>()
    const shotLog: ShotLog[] = []
    const hitLog: HitLog[] = []
    const success = meta.success
    const targetId = success.kind === 'enemy_hit' ? success.enemyId : -1
    const trace: TraceRow[] = []
    const enemyAlive = (id: number): boolean => {
      const e = world.allTanks.find((t) => t.id === id)
      return !!e && e.alive
    }

    for (let k = 1; k <= base.budget; k++) {
      if (args.trace > 0) trace.push(traceRow(world, ctl, k - 1))
      sim.tick()
      ctl.endFrame()
      for (const ev of world.consumeEvents()) {
        if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
          playerBullets.add(ev.bullet.id)
          // 与建目录同一口径：先撞砖 ⇒ carve（不计入 shoot 的开枪数），先够到敌人 ⇒ shoot。
          const aimed = rayHitsEnemy(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir)
          if (k - 1 >= shootAt) {
            base.engWindowFire += 1
            if (classifyShot(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir) === 'shoot') {
              base.fired += 1
              windowBullets.add(ev.bullet.id)
              if (aimed) {
                base.engAimedFire += 1
                aimedBullets.add(ev.bullet.id)
              }
            } else {
              base.engCarveFire += 1
            }
          } else {
            base.engPreWindow += 1
            if (classifyShot(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir) === 'shoot') {
              base.engPreShoot += 1
              preBullets.add(ev.bullet.id)
              if (aimed) {
                base.engPreAimedFire += 1
                preAimedBullets.add(ev.bullet.id)
              }
            } else {
              base.engPreCarve += 1
            }
          }
          const te = targetId >= 0 ? world.allTanks.find((t) => t.id === targetId) : undefined
          shotLog.push({
            t: k,
            dir: ev.bullet.dir,
            x: Math.round(ev.bullet.x),
            y: Math.round(ev.bullet.y),
            tx: te ? Math.round(te.x) : null,
            ty: te ? Math.round(te.y) : null,
          })
        } else if (
          ev.type === 'enemy_hit' &&
          ev.bulletId !== undefined &&
          preBullets.has(ev.bulletId)
        ) {
          base.engPreHits += 1
          if (preAimedBullets.has(ev.bulletId)) base.engPreAimedHits += 1
        } else if (
          ev.type === 'enemy_hit' &&
          ev.bulletId !== undefined &&
          windowBullets.has(ev.bulletId)
        ) {
          hitIds.add(ev.targetId)
          if (aimedBullets.has(ev.bulletId)) base.engAimedHits += 1
          hitLog.push({ t: k, targetId: ev.targetId, bulletId: ev.bulletId })
        }
      }
      const p = world.player
      let ok = false
      if (success.kind === 'cell') ok = !!p && footprint(success.cell, p.x, p.y)
      else if (success.kind === 'pickup')
        ok = !world.powerUps.some((pu) => pu.id === success.powerUpId && pu.alive)
      else if (success.kind === 'enemy_hit') ok = hitIds.has(success.enemyId)
      else if (success.kind === 'hit_any') ok = hitIds.size > 0
      else if (success.kind === 'episode') ok = hitIds.size > 0
      else if (success.kind === 'carve')
        ok = success.cells.every((c) => world.tileMap.grid[(c / 25) | 0]![c % 25] !== 'brick')
      else if (success.kind === 'clear' || success.kind === 'kill')
        ok = success.enemyIds.every((id) => !enemyAlive(id))
      if (ok) {
        base.ok = true
        base.fail = ''
        base.doneTick = k
        base.ratio = k / humanBudget
        base.withinHuman = k <= humanBudget
        // shoot 长片段的判据是「整段命中数」，不是「第一次命中」。
        // 旧版在这里 break ⇒ 执行器一命中就收工，人类还在同一条火线上继续打了 20 枪
        // （g68 人类 22 中、执行器 1 枪的全部原因）；episode 必须跑完整段预算。
        if (success.kind !== 'episode') break
      }
      base.doneTick = k
      if (!p || !p.alive) {
        base.fail = 'dead'
        break
      }
      if (world.state !== 'playing') {
        base.fail = 'state_end'
        break
      }
      // 固定目标任务：控制器弹槽后重新注入，整段预算都有人执行（判完成的是本工具）。
      if (!ctl.activeGoal) {
        if (success.kind === 'episode') {
          // SHOOT 长片段的目标是「向场上的敌人开火」，不是一张快照里冻结的 matchKey。
          // 片段可长达数千拍，旧 matchKey 的 cell26 早就不对了（A1 漂移封顶 12 格）
          // ⇒ 重锚连续失配、目标被弹光、重注入的还是同一批陈旧目标 ⇒ 整段不开枪
          // （取证：差距最大的片段 3239/3960 拍无 activeGoal）。按当前 world 重建实体目标。
          const alive: GoalTokenLike[] = []
          for (const t of world.allTanks) {
            if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
            alive.push(entityGoal(world, t, GOAL_SHOOT))
          }
          ctl.setGoals(alive.length > 0 ? alive : goals)
        } else {
          ctl.setGoals(goals)
        }
      }
    }
    // 尾流（2026-12-10）：人类命中是「窗口内开的枪」在整个录像里追到底（`hitOf` 全量对账），
    // 我们的跑台到窗口末就停 ⇒ 末尾几拍打出的弹命中被丢。窗口后继续空跑 ≤120 拍
    // （HOLD、不开火），只把窗口内子弹的命中补进来；不延长 budget/ratio。
    if (success.kind === 'episode') {
      ctl.setGoals([])
      for (let k = 1; k <= 120; k++) {
        sim.tick()
        ctl.endFrame()
        for (const ev of world.consumeEvents()) {
          if (
            ev.type === 'enemy_hit' &&
            ev.bulletId !== undefined &&
            windowBullets.has(ev.bulletId)
          ) {
            hitIds.add(ev.targetId)
            if (aimedBullets.has(ev.bulletId)) base.engAimedHits += 1
            hitLog.push({ t: base.budget + k, targetId: ev.targetId, bulletId: ev.bulletId })
          }
        }
      }
      base.ok = hitIds.size > 0
      base.fail = base.ok ? '' : 'timeout'
      base.doneTick = base.budget
      base.ratio = base.budget / Math.max(1, humanBudget)
      base.withinHuman = false
    }
    base.invalid = ctl.stats.invalid - s0.invalid
    base.unreachable = ctl.stats.unreachable - s0.unreachable
    base.targetGone = ctl.stats.targetGone - s0.targetGone
    base.shots = ctl.stats.shots - s0.shots
    base.silentNoGoal = ctl.stats.silentNoGoal - s0.silentNoGoal
    base.silentNoLane = ctl.stats.silentNoLane - s0.silentNoLane
    base.firingTicks = ctl.stats.firingTicks - s0.firingTicks
    base.readyTicks = ctl.stats.readyTicks - s0.readyTicks
    base.engAttempts = world.fireAttempts - eng0.a
    base.engBlockedCd = world.fireBlockedCooldown - eng0.cd
    base.engBlockedTurn = world.fireBlockedTurn - eng0.turn
    base.engBlockedCap = world.fireBlockedCap - eng0.cap
    base.engDone = world.fireDone - eng0.done
    base.leadShots = ctl.stats.leadShots - s0.leadShots
    base.leadHits = ctl.stats.leadHits - s0.leadHits
    base.leadProbSum = ctl.stats.leadProbSum - s0.leadProbSum
    base.crossWaits = ctl.stats.crossWaits - s0.crossWaits
    base.hitsLanded = hitLog.length
    if (!base.ok) {
      if (shotLog.length > 0) base.shotLog = shotLog
      if (hitLog.length > 0) base.hitLog = hitLog
      if (success.kind === 'carve') {
        base.remaining = success.cells.filter(
          (c) => world.tileMap.grid[(c / 25) | 0]![c % 25] === 'brick',
        ).length
      }
    }
    const p = world.player
    const gc = ctl.activeGoalCell
    if (p && gc)
      base.finalDist = Math.abs(gc.col - ((p.x / CELL) | 0)) + Math.abs(gc.row - ((p.y / CELL) | 0))
    if (args.trace > 0 && !base.ok) base.trace = trace
  } catch (err) {
    base.fail = 'error'
    base.error = err instanceof Error ? err.message : String(err)
  }
  return base
}

// ------------------------------------------------------------------ worker / parent

async function workerMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const lines = (await Bun.stdin.text()).split(/\r?\n/).filter((l) => l.trim().length > 0)
  const root = args.catalog
  for (const file of lines) {
    const r = runOne(file, args, root)
    process.stdout.write(JSON.stringify(r) + '\n')
  }
}

function splitRoundRobin<T>(items: T[], n: number): T[][] {
  const out: T[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < items.length; i++) out[i % n]!.push(items[i]!)
  return out
}

interface ReportRow {
  cls: string
  tier: string
  n: number
  ok: number
  rate: number
  meanDone: number | null
  meanBudget: number
  meanHumanBudget: number
  /** 严格人类预算内的完成数/率（对照口径）。 */
  strictOk: number
  strictRate: number
  /** 完成局里「严格 <= 人类预算」的占比。 */
  withinHumanRate: number | null
  /** shoot 类：同一批场景里人类自己的命中率（对比基线）。 */
  humanRate: number | null
  /** shoot 长片段：执行器总命中数 / 总开枪数（按段汇总）。 */
  hits: number
  shotsFired: number
  hitRate: number | null
  humanHits: number
  humanShots: number
  meanRatio: number | null
  /** 耗时比分桶：<=1 / 1–1.25 / 1.25–1.5 / >1.5。 */
  ratioBuckets: Record<string, number>
  fails: Record<string, number>
}

function summarize(results: Result[]): ReportRow[] {
  const by = new Map<string, Result[]>()
  for (const r of results) {
    const k = `${r.cls}/${r.tier}`
    const list = by.get(k)
    if (list) list.push(r)
    else by.set(k, [r])
  }
  const rows: ReportRow[] = []
  for (const [k, rs] of [...by.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [cls, tier] = k.split('/')
    const ok = rs.filter((r) => r.ok)
    const fails: Record<string, number> = {}
    for (const r of rs) if (!r.ok) fails[r.fail] = (fails[r.fail] ?? 0) + 1
    const ratioBuckets: Record<string, number> = { '<=1': 0, '1-1.25': 0, '1.25-1.5': 0, '>1.5': 0 }
    for (const r of ok) {
      const q = r.ratio ?? 0
      const key = q <= 1 ? '<=1' : q <= 1.25 ? '1-1.25' : q <= 1.5 ? '1.25-1.5' : '>1.5'
      ratioBuckets[key] = (ratioBuckets[key] ?? 0) + 1
    }
    rows.push({
      cls: cls!,
      tier: tier!,
      n: rs.length,
      ok: ok.length,
      rate: ok.length / rs.length,
      meanDone: ok.length ? ok.reduce((a, r) => a + r.doneTick, 0) / ok.length : null,
      meanBudget: rs.reduce((a, r) => a + r.budget, 0) / rs.length,
      meanHumanBudget: rs.reduce((a, r) => a + r.humanBudget, 0) / rs.length,
      strictOk: ok.filter((r) => r.withinHuman).length,
      strictRate: ok.filter((r) => r.withinHuman).length / rs.length,
      withinHumanRate: ok.length ? ok.filter((r) => r.withinHuman).length / ok.length : null,
      humanRate: rs[0]?.cls === 'shoot' ? rs.filter((r) => r.humanHit).length / rs.length : null,
      hits: rs.reduce((a, r) => a + r.hitsLanded, 0),
      shotsFired: rs.reduce((a, r) => a + r.fired, 0),
      hitRate: (() => {
        const sh = rs.reduce((a, r) => a + r.fired, 0)
        return rs[0]?.cls === 'shoot' && sh > 0
          ? rs.reduce((a, r) => a + r.hitsLanded, 0) / sh
          : null
      })(),
      humanHits: rs.reduce((a, r) => a + r.humanHits, 0),
      humanShots: rs.reduce((a, r) => a + r.humanShots, 0),
      meanRatio: ok.length ? ok.reduce((a, r) => a + (r.ratio ?? 0), 0) / ok.length : null,
      ratioBuckets,
      fails,
    })
  }
  return rows
}

async function parentMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = pickFiles(args.catalog, args)
  if (files.length === 0) {
    console.log(`no scenarios under ${args.catalog}`)
    return
  }
  const workers = Math.max(1, Math.min(args.workers, files.length))
  const chunks = splitRoundRobin(files, workers)
  const started = Date.now()
  const procs = chunks.map((chunk) => {
    const cmd = [
      'bun',
      import.meta.path,
      '--worker',
      '--catalog',
      args.catalog,
      '--max-budget',
      String(args.maxBudget),
      '--replan',
      String(args.replanEvery),
      '--budget-mult',
      String(args.budgetMult),
      '--shoot-min',
      String(args.shootMin),
      '--lead-min',
      String(args.leadMin),
      '--cross-wait',
      args.crossWait ? '1' : '0',
      '--trace',
      String(args.trace),
    ]
    if (!args.turnFire) cmd.push('--no-turn-fire')
    if (args.turnFireRelease) cmd.push('--turn-fire-release')
    if (!args.threatAvoid) cmd.push('--no-threat')
    if (!args.fireRoute) cmd.push('--no-fire-route')
    cmd.push('--lane-penalty', String(args.lanePenalty), '--lane-cells', String(args.laneCells))
    if (args.threatHold) cmd.push('--threat-hold')
    if (!args.threatStep) cmd.push('--no-threat-step')
    if (args.stopFire) cmd.push('--stop-fire')
    if (!args.holdFire) cmd.push('--no-hold-fire')
    if (!args.turnDefer) cmd.push('--no-turn-defer')
    if (args.holdFireSafe) cmd.push('--hf-safe')
    if (args.holdFireSlackExit) cmd.push('--hf-slack-exit')
    if (args.holdFireOpen) cmd.push('--hf-open')
    if (!args.fireStep) cmd.push('--no-fire-step')
    if (!args.fireStepToward) cmd.push('--fire-step-back')
    if (args.laneStep) cmd.push('--lane-step')
    if (args.laneWait) cmd.push('--lane-wait')
    if (args.coverStop) cmd.push('--cover-stop')
    if (args.coverRoute) cmd.push('--cover-route')
    if (args.coverBonus > 0) cmd.push('--cover-bonus', String(args.coverBonus))
    if (args.laneTiming) cmd.push('--lane-timing')
    if (args.routeClear) cmd.push('--route-clear')
    if (args.opfireLateral > 0) cmd.push('--opfire-lateral', String(args.opfireLateral))
    if (args.threatWindow > 0) cmd.push('--threat-window', String(args.threatWindow))
    if (args.dodge) cmd.push('--dodge')
    const proc = Bun.spawn({
      cmd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      windowsHide: true,
    })
    void proc.stdin.write(chunk.join('\n') + '\n')
    void proc.stdin.end()
    return proc
  })
  const texts = await Promise.all(procs.map((p) => new Response(p.stdout).text()))
  const codes = await Promise.all(procs.map((p) => p.exited))
  const results: Result[] = []
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        results.push(JSON.parse(line) as Result)
      } catch {
        // 忽略 worker 的噪声行
      }
    }
  }
  const elapsed = (Date.now() - started) / 1000
  if (results.length < files.length) {
    console.log(
      `warning: ${files.length - results.length}/${files.length} scenarios missing (exit ${codes.join(',')})`,
    )
  }
  const rows = summarize(results)
  // 上一轮读数（同一 class/tier 的完成率）⇒ 报告里直接出 Δrate，打磨循环不用手抄数字。
  let prevRows: Map<string, number> | null = null
  if (args.compare) {
    try {
      const prev = JSON.parse(readFileSync(join(args.compare, 'report.json'), 'utf8')) as {
        rows: { cls: string; tier: string; rate: number }[]
      }
      prevRows = new Map(prev.rows.map((r) => [`${r.cls}/${r.tier}`, r.rate]))
    } catch {
      prevRows = null
    }
  }
  mkdirSync(args.out, { recursive: true })
  writeFileSync(
    join(args.out, 'results.ndjson'),
    results.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )
  writeFileSync(
    join(args.out, 'report.json'),
    JSON.stringify(
      {
        catalog: args.catalog,
        files: files.length,
        results: results.length,
        workers,
        dodge: args.dodge,
        budgetMult: args.budgetMult,
        elapsedSec: elapsed,
        rows,
      },
      null,
      2,
    ),
    'utf8',
  )
  const md = [
    '# 场景跑台报告',
    '',
    `目录：${args.catalog} · 场景 ${files.length} 个 · ${workers} workers · ${elapsed.toFixed(1)}s · dodge=${args.dodge} · 预算=${args.budgetMult}×人类 · shootMin=${args.shootMin} · leadMin=${args.leadMin} · crossWait=${args.crossWait}`,
    '',
    `| class | tier | n | ok | rate | ${prevRows ? 'Δrate | ' : ''}命中/开枪 | 命中率 | 人类命中/开枪 | 人类率 | ok@1x | ≤人类% | mean ratio | ratio 分布 | mean done | mean budget | fail |`,
    `|---|---|---:|---:|---:|---:${prevRows ? '---:' : ''}|---|---:|---|---:|---:|---:|---:|---|---:|---:|---|`,
    ...rows.map((r) => {
      const prev = prevRows?.get(`${r.cls}/${r.tier}`)
      const delta =
        prev === undefined
          ? ''
          : `${((r.rate - prev) * 100 >= 0 ? '+' : '') + ((r.rate - prev) * 100).toFixed(1)}pp | `
      const hitCell = r.cls === 'shoot' ? `${r.hits}/${r.shotsFired}` : '—'
      const hitRateCell = r.hitRate === null ? '—' : (r.hitRate * 100).toFixed(1) + '%'
      const humanCell = r.cls === 'shoot' ? `${r.humanHits}/${r.humanShots}` : '—'
      const humanRateCell =
        r.cls === 'shoot' && r.humanShots > 0
          ? ((r.humanHits / r.humanShots) * 100).toFixed(1) + '%'
          : '—'
      return `| ${r.cls} | ${r.tier} | ${r.n} | ${r.ok} | ${(r.rate * 100).toFixed(1)}% | ${delta}${hitCell} | ${hitRateCell} | ${humanCell} | ${humanRateCell} | ${r.strictOk} (${(
        r.strictRate * 100
      ).toFixed(1)}%) | ${
        r.withinHumanRate === null ? '—' : (r.withinHumanRate * 100).toFixed(1)
      } | ${r.meanRatio === null ? '—' : r.meanRatio.toFixed(2)} | ${
        Object.entries(r.ratioBuckets)
          .filter(([, v]) => v > 0)
          .map(([k, v]) => `${k}:${v}`)
          .join(' ') || '—'
      } | ${r.meanDone === null ? '—' : r.meanDone.toFixed(1)} | ${r.meanBudget.toFixed(1)} | ${
        Object.entries(r.fails)
          .map(([k, v]) => `${k} ${v}`)
          .join(' · ') || '—'
      } |`
    }),
    '',
    '> 场景 = 人类世界快照（含 RNG）+ 单个目标 + 人类预算；成功判据与目录一致。',
    `> 预算 = 人类 × ${args.budgetMult}；\`≤人类%\` = 成功局里严格不超过人类耗时的占比；\`ratio\` = 完成拍 / 人类拍。`,
    prevRows
      ? `> \`Δrate\` 对比 ${args.compare}（同 class/tier 的完成率差；场景集不同时只作方向参考）。`
      : '',
    '> 每场景的 humanBudget / doneTick / ratio / withinHuman 都在 results.ndjson。',
  ]
  // 对齐快照窗口（命中数优先的判据）：窗口前首枪 + 窗口后 120 拍尾流。
  // 表里的「命中/开枪」仍是旧窗口（从 shootAt 起）；这一行是对齐人类 `hitOf` 全量追击的读数。
  const shootRs = results.filter((r) => r.cls === 'shoot')
  if (shootRs.length > 0) {
    const sum = (f: (r: Result) => number): number => shootRs.reduce((a, r) => a + f(r), 0)
    const af = sum((r) => r.fired + r.engPreShoot)
    const ah = sum((r) => r.hitsLanded + r.engPreHits)
    const hf = sum((r) => r.humanShots)
    const hh = sum((r) => r.humanHits)
    md.push(
      '',
      `**shoot 对齐快照窗口**（窗口前首枪 + 窗口后 ≤120 拍尾流）：${af} 枪 / ${ah} 中 / ${(
        (ah / Math.max(1, af)) *
        100
      ).toFixed(1)}%；人类 ${hf} / ${hh} / ${((hh / Math.max(1, hf)) * 100).toFixed(1)}%。`,
      `> 旧窗口（从 shootAt 起）${sum((r) => r.fired)} / ${sum((r) => r.hitsLanded)}；尾流与窗口前命中另计，不再丢弃。`,
    )
  }
  const text = md.join('\n')
  writeFileSync(join(args.out, 'report.md'), text, 'utf8')
  console.log(text)
}

if (parseArgs(process.argv.slice(2)).worker) {
  await workerMain()
} else {
  await parentMain()
}

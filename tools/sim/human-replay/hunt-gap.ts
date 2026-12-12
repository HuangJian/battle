/**
 * hunt-gap.ts — hunt 类的「执行器 vs 人类」配对差距计量（Stage 1 hunt 打磨入口，2026-12-11）。
 *
 * 与 `pickup-gap.ts` 同构：同一拍快照起跑两条臂，唯一差别是谁在开车：
 *   · **exec**  = `GoalController` 接管（场景注入的 HUNT 实体目标集）；
 *   · **human** = `ReplayInput` 从 `startTick + 1` 续播人类的真实输入。
 * 两条臂的世界（含 RNG）逐字节相同 ⇒ 差值归因给「执行器 vs 人类」，不是关卡差异。
 *
 * 口径（2026-12-11 修正，见 DECISIONS §2026-12-11-hunt-target-set）：
 *   · 完成 = 快照处**全部敌车**死亡（含 `spawnTimer>0` 的落地中坦克），与建目录的
 *     「`alive.length === 0`」清场语义一致。`meta.success.enemyIds` 只含已落地目标
 *      （`aliveEnemies` 排除生成中），实测 106/112 场景有遗漏 ⇒ 本工具目标集取
 *     `enemyIds ∪ 快照处 alive 敌车`，两条臂同一目标集。
 *   · 拍数从快照起算；执行器预算 = 人类预算 × `--budget-mult`（封顶 `--max-budget`）；
 *   · 自检：人类臂应复现 `humanBudget`；两类已知偏差——`MAX_BUDGET=1500` 截断
 *     （真实耗时 > 1500）与人类中途死亡重生（耗时变长）。其余不等即链路坏。
 *
 * 指标：清场/拍数、开枪数（`fired`）、瞄准枪（射线先够到敌人）、命中（`enemy_hit` 按子弹归因）、
 * 击杀、受击（致死 `player_hit` + 非致死 `damageTaken`）、走格/卡住/反转。
 *
 * 用法：
 *   bun tools/sim/human-replay/hunt-gap.ts --catalog tmp/scenarios-x121d --workers 8 --out tmp/hunt-gap
 *   bun tools/sim/human-replay/hunt-gap.ts --tier n01 --trace --out tmp/hunt-gap-n01
 *   bun tools/sim/human-replay/hunt-gap.ts --only g68-... --trace
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { CELL } from '../../../src/constants'
import { Simulation } from '../../../src/game/Simulation'
import { GOAL_HUNT, GoalController } from '../../../src/nn/goal-controller'
import { BLIND_MIN_PROB, LEAD_MIN_PROB } from '../../../src/nn/goal/tuning'
import { THREAT_LANE_MAX_CELLS, THREAT_LANE_PENALTY } from '../../../src/nn/goal/threat'
import { ReplayInput } from '../../../src/replay/ReplayInput'
import { parseReplayFile } from '../../../src/replay/file'
import type { Replay } from '../../../src/replay/types'
import type { Tank } from '../../../src/types'
import type { World } from '../../../src/game/World'
import {
  cell25Of,
  rayHitsEnemy,
  readScenario,
  worldFromScenario,
  type ScenarioFile,
} from './scenario-common'
import { entityGoal, mapCell26ToVertex } from './goal-human-map'

const CELLS = 25

// ------------------------------------------------------------------ args

interface Args {
  catalog: string
  out: string
  workers: number
  tiers: Set<string> | null
  /** 场景类别（缺省 hunt+hunt1；hunt=终局清场，hunt1=非终局单目标猎杀）。 */
  classes: Set<string> | null
  /** 严格模式：目标集 = enemyIds 原样（hunt1 需要；hunt 缺省会并入快照处全部敌车）。 */
  strictTargets: boolean
  only: string | null
  limit: number
  baseFlatFace: number
  stanceHold: number
  stanceHoldRange: number
  entryGate: boolean
  gateWindow: number
  muzzleGate: boolean
  muzzleTicks: number
  replays: string
  /** 执行器预算 = 人类预算 × mult（判据线仍按 1.5× 另行切片）。 */
  budgetMult: number
  maxBudget: number
  dodge: boolean
  replanEvery: number
  /** HUNT 停滞放弃拍数（0 = 关；A/B 用）。 */
  stallAbandon: number
  shootMin: number
  leadMin: number
  crossWait: boolean
  turnFire: boolean
  turnFireRelease: boolean
  threatAvoid: boolean
  lanePenalty: number
  laneCells: number
  threatHold: boolean
  threatStep: boolean
  stopFire: boolean
  holdFire: boolean
  turnDefer: boolean
  holdFireSafe: boolean
  holdFireSlackExit: boolean
  holdFireOpen: boolean
  fireStep: boolean
  fireStepToward: boolean
  laneStep: boolean
  laneWait: boolean
  coverStop: boolean
  laneTiming: boolean
  routeClear: boolean
  opfireLateral: number
  threatWindow: number
  fireRoute: boolean
  coverRoute: boolean
  coverBonus: number
  slackCombat: boolean
  breachFire: boolean
  /** HUNT 远程松射击（A/B，缺省关）。 */
  huntLoose: boolean
  /** HUNT 「见到谁好打就打谁」（A/B，缺省关）。 */
  huntAnyTarget: boolean
  huntHoldAim: boolean
  huntLocalCover: boolean
  huntSoloTune: boolean
  baseRescue: boolean
  lowHp: boolean
  stanceEta: boolean
  stancePath: boolean
  pixelAlign: boolean
  huntLaneGate: boolean
  huntStanceLock: boolean
  multiCover: boolean
  multiCoverOff: boolean
  multiCoverW: number
  /** 基地前瞻威胁（`huntBaseAhead`）：预测前进方向会不会架到基地射界。 */
  baseAhead: boolean
  baseAheadLock: boolean
  baseAheadTicks: number
  baseAheadCells: number
  /** 站位粘滞（A/B）：上一拍站位仍能打中同一目标就继续用。 */
  stanceStick: boolean
  /** 命中面 ETA 闸（A/B）：为更好命中面走位的耗时不得超过现在这一枪的命中拍。 */
  faceEta: boolean
  /** HUNT 开火前转向提交检查（A/B）。 */
  turnGate: boolean
  /** 贴脸无射界侧移（A/B）。 */
  noLosStep: boolean
  /** 基地威胁兜底（A/B）。 */
  baseFallback: boolean
  /** 兜底门：目标数上限 / 环墙砖上限 / tracked 距基地格距 / 严格判据的目标数上限。 */
  fallbackGoals: number
  fallbackWide: number
  fallbackStrict: boolean
  fallbackRing: number
  fallbackTracked: number
  /** 绕基地换侧（A/B）。 */
  sideSwitch: boolean
  /** 冰面横向提交（A/B）。 */
  iceCommit: boolean
  /** 危险门控（环墙砖上限 / 目标离基地格距）。 */
  dangerRing: number
  dangerDist: number
  /** 站位可达性（A/B）：候选距离用可走 BFS 步数。 */
  walkStance: boolean
  walkCap: number
  /** 拦截站位（A/B）：走到敌人未来位置等它进线。 */
  intercept: boolean
  interceptWait: number
  /** 目标重注入口径（A/B）：true = 目标全部弹完才重注入（旧口径 = HOLD 期间每拍重注入）。 */
  refillConsumed: boolean
  /** 目标顺序用**人类臂的击杀顺序**（诊断：分离「排序」与「执行」两层缺口）。 */
  orderHuman: boolean
  /** 危险段回归集（`base-danger.json`）：只跑固定段，新增基地被拆 ⇒ 退出码 1。 */
  danger: boolean
  dangerFile: string
  fireWorth: boolean
  muzzleAim: boolean
  aimBox: boolean
  baseLock: boolean
  evadeMuzzleToward: boolean
  evadeMuzzleMinDist: number
  evadeMuzzleCells: number
  evadeMuzzleHold: number
  huntWait: boolean
  crossWaitMax: number
  huntFaceWeight: number
  huntStanceMax: number
  huntStanceDist: number
  /** HUNT 也走提前规避一步（A/B，缺省关）。 */
  threatStepHunt: boolean
  /** HUNT 宽松匹配（A/B，缺省关）。 */
  relaxMatch: boolean
  /** HUNT 站位避暴露（A/B，缺省关）。 */
  safeStance: boolean
  /** HUNT 也允许转向开火（A/B，缺省关）。 */
  turnFireHunt: boolean
  /** HUNT 平行伴行（A/B，缺省关）。 */
  escort: boolean
  /** 挡路敌车有射击解时不盲目顶射（A/B，缺省关）。 */
  blockAim: boolean
  /** 「等更好面」无进展上限（A/B，缺省关）。 */
  faceWaitBreak: boolean
  /** HUNT 顺路开火（A/B，缺省关）。 */
  opfireHunt: boolean
  /** HUNT 近开火位（A/B，缺省关）。 */
  nearStance: boolean
  /** HUNT 横扫脱离弹道（A/B，缺省开；`--no-hunt-evade` 关）。 */
  evade: boolean
  /** 横扫净空剂量（px，0 = 用缺省）。 */
  evadeClearance: number
  /** 横扫最小到达拍数剂量（0 = 用缺省）。 */
  evadeMinTicks: number
  /** 枪口预判（A/B，缺省关）。 */
  evadeMuzzle: boolean
  evadeMuzzleOff: boolean
  /** 枪口预判就绪窗口（拍，-1 = 用缺省）。 */
  evadeMuzzleReady: number
  /** 枪口预判复躲冷却（拍，-1 = 用缺省）。 */
  evadeMuzzleCd: number
  /** 枪口预判走位门（'' = 用缺省 along）。 */
  evadeMuzzleMode: string
  /** 执行器目标排序（A/B，缺省 = 建目录的槽序）：nearest = 开局离玩家最近优先；hp = 残血优先；base = 离基地最近优先。 */
  orderNearest: boolean
  orderHp: boolean
  orderBase: boolean
  /** 动态基地防御：每拍把「与基地同列」的敌车提到目标队首（A/B，缺省关；实测负收益）。 */
  baseFirst: boolean
  trace: boolean
  /** `--trace-enemies`：逐拍额外记录全部敌车几何（只用于单段诊断）。 */
  traceEnemies: boolean
  quiet: boolean
  worker: boolean
}

function num(argv: string[], flag: string, dflt: number): number {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const v = Number(argv[i + 1])
  return Number.isFinite(v) && v >= 0 ? v : dflt
}

function str(argv: string[], flag: string, dflt: string): string {
  const i = argv.indexOf(flag)
  return i >= 0 ? (argv[i + 1] ?? dflt) : dflt
}

/** `--evade-muzzle-mode` 取值校验（未知值落回缺省）。 */
function modeArg(v: string): 'any' | 'along' | 'stand' | undefined {
  return v === 'any' || v === 'along' || v === 'stand' ? v : undefined
}

function boolFlag(argv: string[], flag: string, dflt: boolean): boolean {
  // 支持 `--flag 0|1` 与 `--no-flag` 两种写法（与 pickup-gap 一致）。
  const i = argv.indexOf(flag)
  if (i >= 0) {
    const v = argv[i + 1]
    if (v === '0') return false
    if (v === '1') return true
    return true
  }
  return dflt
}

function parseArgs(argv: string[]): Args {
  const csv = (flag: string): string[] | null => {
    const i = argv.indexOf(flag)
    if (i < 0) return null
    const s = argv[i + 1] ?? ''
    return s.trim().length ? s.split(',').map((x) => x.trim()) : null
  }
  return {
    catalog: argv.includes('--catalog')
      ? argv[argv.indexOf('--catalog') + 1]!
      : 'tmp/scenarios-x121d',
    out: argv.includes('--out') ? argv[argv.indexOf('--out') + 1]! : 'tmp/hunt-gap',
    workers: Math.floor(num(argv, '--workers', 8)),
    tiers: csv('--tier') ? new Set(csv('--tier')!) : null,
    classes: csv('--class') ? new Set(csv('--class')!) : null,
    strictTargets: argv.includes('--strict-targets'),
    only: argv.includes('--only') ? argv[argv.indexOf('--only') + 1]! : null,
    limit: Math.floor(num(argv, '--limit', 0)),
    baseFlatFace: Math.floor(num(argv, '--flat-face', 0)),
    stanceHold: Math.floor(num(argv, '--stance-hold', 0)),
    stanceHoldRange: Math.floor(num(argv, '--stance-range', 0)),
    entryGate: argv.includes('--entry-gate'),
    gateWindow: num(argv, '--gate-window', 0),
    muzzleGate: argv.includes('--muzzle-gate'),
    muzzleTicks: num(argv, '--muzzle-ticks', 12),
    replays: argv.includes('--replays')
      ? argv[argv.indexOf('--replays') + 1]!
      : 'nn-demo/human-classic35-hard-x121.ndjson',
    budgetMult: (() => {
      const i = argv.indexOf('--budget-mult')
      const v = i >= 0 ? Number(argv[i + 1]) : 4
      return Number.isFinite(v) && v >= 1 ? v : 4
    })(),
    maxBudget: Math.floor(num(argv, '--max-budget', 3000)),
    dodge: argv.includes('--dodge'),
    replanEvery: Math.max(1, Math.floor(num(argv, '--replan', 30))),
    stallAbandon: Math.floor(num(argv, '--stall-abandon', 0)),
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
    crossWait: boolFlag(argv, '--cross-wait', true),
    turnFire: !argv.includes('--no-turn-fire'),
    turnFireRelease: argv.includes('--turn-fire-release'),
    threatAvoid: !argv.includes('--no-threat'),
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
    fireRoute: !argv.includes('--no-fire-route'),
    coverRoute: argv.includes('--cover-route'),
    coverBonus: num(argv, '--cover-bonus', 0),
    slackCombat: !argv.includes('--no-slack-combat'),
    breachFire: argv.includes('--breach-fire'),
    huntLoose: argv.includes('--hunt-loose'),
    // 与控制器缺省保持一致（2026-12-11 起两者缺省开）：负开关做配对旧臂。
    huntAnyTarget: !argv.includes('--no-hunt-any'),
    threatStepHunt: argv.includes('--threat-step-hunt'),
    relaxMatch: !argv.includes('--no-relax-match'),
    safeStance: argv.includes('--safe-stance'),
    turnFireHunt: argv.includes('--turn-fire-hunt'),
    escort: argv.includes('--escort'),
    blockAim: argv.includes('--block-aim'),
    faceWaitBreak: argv.includes('--face-wait-break'),
    opfireHunt: argv.includes('--opfire-hunt'),
    nearStance: !argv.includes('--no-near-stance'),
    huntHoldAim: argv.includes('--hunt-hold-aim'),
    huntLocalCover: argv.includes('--local-cover'),
    huntSoloTune: !argv.includes('--no-solo-tune'),
    baseRescue: argv.includes('--base-rescue'),
    lowHp: argv.includes('--evade-low-hp'),
    stanceEta: argv.includes('--stance-eta'),
    stancePath: argv.includes('--stance-path'),
    pixelAlign: !argv.includes('--no-hunt-align'),
    huntLaneGate: argv.includes('--hunt-lane-gate'),
    huntStanceLock: argv.includes('--stance-lock'),
    multiCover: argv.includes('--multi-cover'),
    multiCoverOff: argv.includes('--no-multi-cover'),
    multiCoverW: num(argv, '--multi-cover-w', 0),
    baseAhead: argv.includes('--base-ahead'),
    baseAheadLock: argv.includes('--base-ahead-lock'),
    baseAheadTicks: num(argv, '--base-ahead-ticks', 0),
    baseAheadCells: num(argv, '--base-ahead-cells', 0),
    stanceStick: argv.includes('--stance-stick'),
    faceEta: argv.includes('--face-eta'),
    turnGate: argv.includes('--turn-gate'),
    noLosStep: argv.includes('--no-los-step'),
    baseFallback: !argv.includes('--no-base-fallback'),
    fallbackGoals: num(argv, '--fallback-goals', 2),
    fallbackWide: num(argv, '--fallback-wide', 2),
    fallbackStrict: !argv.includes('--no-fallback-strict'),
    fallbackRing: num(argv, '--fallback-ring', 6),
    fallbackTracked: num(argv, '--fallback-tracked', 14),
    sideSwitch: argv.includes('--side-switch'),
    iceCommit: !argv.includes('--no-ice-commit'),
    dangerRing: num(argv, '--danger-ring', 2),
    dangerDist: num(argv, '--danger-dist', 3),
    walkStance: argv.includes('--walk-stance'),
    walkCap: num(argv, '--walk-cap', 12),
    intercept: argv.includes('--intercept'),
    interceptWait: num(argv, '--intercept-wait', 40),
    refillConsumed: argv.includes('--refill-consumed'),
    orderHuman: argv.includes('--order-human'),
    danger: argv.includes('--danger'),
    dangerFile: argv.includes('--danger-file')
      ? argv[argv.indexOf('--danger-file') + 1]!
      : join(import.meta.dir, 'base-danger.json'),
    fireWorth: argv.includes('--fire-worth'),
    muzzleAim: argv.includes('--muzzle-aim'),
    aimBox: argv.includes('--aim-box'),
    baseLock: argv.includes('--base-lock'),
    evadeMuzzleToward: argv.includes('--evade-toward'),
    evadeMuzzleMinDist: num(argv, '--evade-min-dist', 0),
    evadeMuzzleCells: num(argv, '--evade-cells', 0),
    evadeMuzzleHold: num(argv, '--evade-hold', 0),
    huntWait: argv.includes('--hunt-wait'),
    crossWaitMax: num(argv, '--cross-wait-max', 12),
    huntFaceWeight: num(argv, '--face-weight', 100),
    huntStanceMax: Math.max(0, Math.floor(num(argv, '--stance-max', 0))),
    huntStanceDist: num(argv, '--stance-dist', 1),
    // 与控制器缺省一致（2026-12-11 起缺省开）：`--no-hunt-evade` 为配对旧臂。
    evade: !argv.includes('--no-hunt-evade'),
    evadeClearance: num(argv, '--evade-clearance', 0),
    evadeMinTicks: num(argv, '--evade-min-ticks', 0),
    evadeMuzzle: argv.includes('--evade-muzzle'),
    evadeMuzzleOff: argv.includes('--no-evade-muzzle'),
    evadeMuzzleReady: num(argv, '--evade-muzzle-ready', -1),
    evadeMuzzleCd: num(argv, '--evade-muzzle-cd', -1),
    evadeMuzzleMode: str(argv, '--evade-muzzle-mode', ''),
    orderNearest: argv.includes('--order-nearest'),
    orderHp: argv.includes('--order-hp'),
    orderBase: argv.includes('--order-base'),
    baseFirst: argv.includes('--base-first'),
    trace: argv.includes('--trace'),
    traceEnemies: argv.includes('--trace-enemies'),
    quiet: argv.includes('--quiet'),
    worker: argv.includes('--worker'),
  }
}

// ------------------------------------------------------------------ geometry helpers

function dist25(a: number, b: number): number {
  return Math.abs((a % CELLS) - (b % CELLS)) + Math.abs(((a / CELLS) | 0) - ((b / CELLS) | 0))
}

function playerCell(w: World): number {
  const p = w.player
  if (!p || !p.alive) return -1
  return cell25Of(p.x, p.y, p.w, p.h)
}

/** 朝 dir 迈 1px 后的矩形是否被另一辆活坦克占着（引擎 `tankHitsTank` 同款 aabb）。 */
function blockedByTank(w: World, self: Tank, dir: string): { blocked: boolean; spawning: boolean } {
  const dx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  if (dx === 0 && dy === 0) return { blocked: false, spawning: false }
  const nx = self.x + dx
  const ny = self.y + dy
  for (const o of w.allTanks) {
    if (o === self || !o.alive) continue
    if (o.isDecoy) continue
    if (nx >= o.x + o.w || nx + self.w <= o.x || ny >= o.y + o.h || ny + self.h <= o.y) continue
    return { blocked: true, spawning: o.spawnTimer > 0 }
  }
  return { blocked: false, spawning: false }
}

// ------------------------------------------------------------------ metrics

interface HuntMetrics {
  /** N 个目标全死（= 场景成功判据）。 */
  cleared: boolean
  /** 完成/终止时的拍数（从快照起算）。 */
  ticks: number
  dead: boolean
  stateEnd: boolean
  timeout: boolean
  /** 结束时世界状态（playing / gameover / stageclear…）。 */
  endState: string
  /** 结束时基地（eagle）是否已被摧毁。 */
  baseDead: boolean
  /** 最长连续未开火拍数（「追着目标但一枪不开」的指纹）。 */
  maxDryTicks: number
  kills: number
  fired: number
  aimed: number
  aimedSameDir: number
  hitsLanded: number
  hitsTaken: number
  damageTaken: number
  damageEvents: number
  /** 移动中（|v|>0.5px/拍）受到的 damage；其余为站立时受击。 */
  dmgMoving: number
  dmgStill: number
  aliveTicks: number
  pathCells: number
  stuckTicks: number
  tankBlockedTicks: number
  spawnBlockedTicks: number
  dirFlips: number
  /** 过程中离最近存活目标的曼哈顿格数最小值；结束时该值（无存活目标 = 0）。 */
  minTgtDist: number
  endTgtDist: number
  /** 诊断：基地被拆时 `base_destroyed.by`（TankKind）。 */
  baseBy?: string
  /** 击杀顺序（敌 id，按发生先后）——`--order-human` 的排序依据。 */
  killOrder?: number[]
}

function emptyHunt(): HuntMetrics {
  return {
    cleared: false,
    ticks: 0,
    dead: false,
    stateEnd: false,
    timeout: false,
    endState: 'playing',
    baseDead: false,
    maxDryTicks: 0,
    kills: 0,
    fired: 0,
    aimed: 0,
    aimedSameDir: 0,
    hitsLanded: 0,
    hitsTaken: 0,
    damageTaken: 0,
    damageEvents: 0,
    dmgMoving: 0,
    dmgStill: 0,
    aliveTicks: 0,
    pathCells: 0,
    stuckTicks: 0,
    tankBlockedTicks: 0,
    spawnBlockedTicks: 0,
    dirFlips: 0,
    minTgtDist: 99,
    endTgtDist: 99,
  }
}

interface TraceRow {
  t: number
  pc: number
  px: number
  py: number
  tgt: { id: number; c: number; hp: number; alive: boolean }[]
  fired: number
  hits: number
  dmg: number
  /** `--trace-enemies`：本拍全部存活敌车的几何（诊断「谁在哪拆家」）。 */
  en?: { id: number; kind: string; c: number; dir: string; hp: number; spawn: number }[]
  /** 本拍事件（诊断用）：BASE/PHIT/PDMG/EHIT/KILL/FIRE。 */
  ev?: string[]
  /** 基地 8 环墙剩余砖数（诊断用）。 */
  ring?: number
  /** 执行器目标层状态（`--trace`，仅 exec 臂）：目标数 / tracked / 兜底生效 / 站位格。 */
  gc?: number
  trk?: number | null
  fb?: boolean
  st?: number
}

/**
 * 跑一条臂。`afterTick` 由调用方提供（执行器 `endFrame()` / 回放 `advance()`），
 * 事件在本函数内一次性消费（`world.consumeEvents()` 是排他的）。
 */
function runArmHunt(
  world: World,
  sim: Simulation,
  budget: number,
  targetIds: number[],
  afterTick: () => void,
  drive?: { dir: () => string | null; refill?: () => boolean },
  trace?: TraceRow[],
  traceEnemies = false,
): HuntMetrics {
  const m = emptyHunt()
  m.killOrder = []
  const playerBullets = new Set<number>()
  let prevCell = playerCell(world)
  let lastSignX = 0
  let lastSignY = 0
  let dry = 0
  let k = 0
  const finalize = (): HuntMetrics => {
    m.endState = world.state
    m.baseDead = world.tileMap.isBaseDestroyed()
    return m
  }
  for (k = 1; k <= budget; k++) {
    const p0 = world.player
    if (p0 && p0.alive && (p0.spawnTimer ?? 0) <= 0) m.aliveTicks += 1
    if (drive?.refill && drive.refill()) {
      /* 目标被弹槽后重注入（固定目标语义） */
    }
    const wantDir = drive?.dir() ?? null
    const beforeX = p0 ? p0.x : 0
    const beforeY = p0 ? p0.y : 0
    sim.tick()
    afterTick()
    const evs = world.consumeEvents()
    let firedNow = false
    const evNow: string[] = []
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i]!
      if (ev.type === 'base_destroyed') {
        m.baseBy = ev.by
        evNow.push(`BASE:${ev.by}`)
      } else if (ev.type === 'player_hit') {
        m.hitsTaken += 1
        evNow.push('PHIT')
      } else if (ev.type === 'player_damage') {
        m.damageTaken += ev.damage
        m.damageEvents += 1
        evNow.push(`PDMG${ev.damage}`)
        const pv = world.player ? Math.hypot(world.player.vx, world.player.vy) : 0
        if (pv > 0.5) m.dmgMoving += ev.damage
        else m.dmgStill += ev.damage
      } else if (ev.type === 'bullet_fired' && ev.bullet.isPlayer) {
        m.fired += 1
        firedNow = true
        evNow.push(`FIRE:${ev.bullet.dir}`)
        playerBullets.add(ev.bullet.id)
        if (rayHitsEnemy(world, ev.bullet.x, ev.bullet.y, ev.bullet.dir)) {
          m.aimed += 1
          if (wantDir !== null && ev.bullet.dir === wantDir) m.aimedSameDir += 1
        }
      } else if (
        ev.type === 'enemy_hit' &&
        ev.bulletId !== undefined &&
        playerBullets.has(ev.bulletId)
      ) {
        m.hitsLanded += 1
        evNow.push(`EHIT:${ev.targetId}`)
      } else if (
        ev.type === 'tank_destroyed' &&
        ev.by === 'player' &&
        ev.tank.allegiance === 'enemy'
      ) {
        m.kills += 1
        m.killOrder.push(ev.tank.id)
        evNow.push(`KILL:${ev.tank.id}`)
      }
    }
    // 目标全死 ⇒ 完成
    let anyAlive = false
    let nearest = 99
    const pc = playerCell(world)
    for (const id of targetIds) {
      const t = world.allTanks.find((x) => x.id === id)
      const alive = !!t && t.alive
      if (alive) {
        anyAlive = true
        if (pc >= 0 && t) {
          const d = dist25(pc, cell25Of(t.x, t.y, t.w, t.h))
          if (d < nearest) nearest = d
        }
      }
    }
    if (trace) {
      const row: TraceRow = {
        t: k,
        pc,
        px: Math.round(world.player?.x ?? 0),
        py: Math.round(world.player?.y ?? 0),
        tgt: [],
        fired: m.fired,
        hits: m.hitsLanded,
        dmg: m.damageTaken,
        ev: evNow,
      }
      const bp = world.tileMap.getBasePos()
      if (bp) {
        const bc = (bp.x / CELL) | 0
        const br = (bp.y / CELL) | 0
        let ring = 0
        for (let c = bc - 1; c <= bc + 2; c++) {
          if (world.tileMap.grid[br - 1]?.[c] === 'brick') ring += 1
          if (c === bc - 1 || c === bc + 2) {
            if (world.tileMap.grid[br]?.[c] === 'brick') ring += 1
            if (world.tileMap.grid[br + 1]?.[c] === 'brick') ring += 1
          }
        }
        row.ring = ring
      }
      // 执行器目标层状态（ReplayInput 没有这些字段 ⇒ 人类臂自动跳过）。
      const ci = sim.input as unknown as {
        trackedId?: number | null
        goals?: unknown[]
        baseFallbackActive?: boolean
        stanceCell?: { col: number; row: number } | null
      }
      if (ci && 'baseFallbackActive' in ci) {
        row.gc = ci.goals?.length ?? 0
        row.trk = ci.trackedId ?? null
        row.fb = ci.baseFallbackActive
        row.st = ci.stanceCell ? ci.stanceCell.col + 25 * ci.stanceCell.row : -1
      }
      for (const id of targetIds) {
        const t = world.allTanks.find((x) => x.id === id)
        row.tgt.push({
          id,
          c: t ? cell25Of(t.x, t.y, t.w, t.h) : -1,
          hp: t ? t.hp : 0,
          alive: !!t && t.alive,
        })
      }
      if (traceEnemies) {
        row.en = []
        for (const t of world.allTanks) {
          if (!t.alive || t.allegiance !== 'enemy') continue
          row.en.push({
            id: t.id,
            kind: t.kind,
            c: cell25Of(t.x, t.y, t.w, t.h),
            dir: t.dir,
            hp: t.hp,
            spawn: t.spawnTimer,
          })
        }
      }
      trace.push(row)
    }
    if (firedNow) dry = 0
    else {
      dry += 1
      if (dry > m.maxDryTicks) m.maxDryTicks = dry
    }
    if (!anyAlive) {
      m.cleared = true
      m.ticks = k
      m.endTgtDist = 0
      return finalize()
    }
    if (nearest < m.minTgtDist) m.minTgtDist = nearest
    m.endTgtDist = nearest
    // 移动跟踪
    if (pc >= 0) {
      const pNow = world.player
      if (pNow) {
        const dx = pNow.x - beforeX
        const dy = pNow.y - beforeY
        if (Math.abs(dx) > 1e-6) {
          const s = Math.sign(dx)
          if (lastSignX !== 0 && s !== lastSignX) m.dirFlips += 1
          lastSignX = s
        }
        if (Math.abs(dy) > 1e-6) {
          const s = Math.sign(dy)
          if (lastSignY !== 0 && s !== lastSignY) m.dirFlips += 1
          lastSignY = s
        }
      }
      if (pc !== prevCell) {
        m.pathCells += 1
        prevCell = pc
      } else if (world.player?.alive) {
        m.stuckTicks += 1
        const p = world.player
        if (p && wantDir && Math.abs(p.x - beforeX) < 1e-9 && Math.abs(p.y - beforeY) < 1e-9) {
          const b = blockedByTank(world, p, wantDir)
          if (b.blocked) {
            m.tankBlockedTicks += 1
            if (b.spawning) m.spawnBlockedTicks += 1
          }
        }
      }
    }
    if (!world.player || !world.player.alive) {
      m.dead = true
      m.ticks = k
      return finalize()
    }
    if (world.state !== 'playing') {
      m.stateEnd = true
      m.ticks = k
      return finalize()
    }
  }
  m.timeout = true
  m.ticks = Math.max(0, k - 1)
  return finalize()
}

// ------------------------------------------------------------------ rows

interface Row {
  id: string
  tier: string
  game: number
  stage: number
  startTick: number
  humanBudget: number
  budget: number
  /** 建目录记录的目标集（只含已落地目标）。 */
  enemyIds: number[]
  /** 本工具实际使用的目标集 = enemyIds ∪ 快照处 alive 敌车（含生成中）。 */
  targetIds: number[]
  extraTargets: number
  exec: HuntMetrics
  human: HuntMetrics
  ctl: {
    invalid: number
    unreachable: number
    targetGone: number
    carves: number
    turnFires: number
    stepHolds: number
    laneSteps: number
    laneWaits: number
    coverSteps: number
    /** 无拦截解的拍数（「看得见但打不了」）。 */
    blockedShots: number
    /** 冷却好且未开火的拍数（节奏浪费的指纹）。 */
    readyTicks: number
    /** 实际开枪拍。 */
    firingTicks: number
    huntLaneHolds?: number
    stanceLocks?: number
  }
  traceExec?: TraceRow[]
  traceHuman?: TraceRow[]
}

function runOne(file: string, root: string, args: Args, replays: Map<number, Replay>): Row | null {
  const rel = relative(root, file).split(/[\\/]/)
  const tier = rel[1] ?? '?'
  const sc: ScenarioFile = readScenario(file)
  const meta = sc.meta
  // `clear` = 终局清场（全部目标死）；`kill` = 单目标猎杀（只指定那一辆，hunt1）。
  if (meta.success.kind !== 'clear' && meta.success.kind !== 'kill') return null
  const isKill = meta.success.kind === 'kill'
  const enemyIds = meta.success.enemyIds
  const humanBudget = meta.budget
  const budget = Math.min(Math.round(humanBudget * args.budgetMult), args.maxBudget)
  const world0 = worldFromScenario(sc)
  if (!world0.player || !world0.player.alive) return null
  // 目标集修正：快照处所有敌车（含 `spawnTimer>0` 的落地中坦克）。建目录的
  // `aliveEnemies` 排除生成中 ⇒ 106/112 场景漏掉一辆正在落地的车，
  // 导致「清场」判据提前、人类预算虚高。两条臂用同一目标集。
  // `kill`（hunt1）严格按 enemyIds：其余敌车是环境，不是任务目标。
  const strict = args.strictTargets || isKill
  const extraIds = strict
    ? []
    : world0.allTanks.filter((t) => t.alive && t.allegiance === 'enemy').map((t) => t.id)
  const targetIds = [...new Set([...enemyIds, ...extraIds])]
  const extraTargets = targetIds.length - enemyIds.length
  const goalTanks = world0.allTanks.filter((t) => targetIds.includes(t.id))
  // 基地格（eagle）位置：扫 grid 找 'base'（26 网格坐标，供排序/基地防御用）。
  let baseCol = -1
  let baseRow = -1
  const grid0 = world0.tileMap.grid
  for (let r = 0; r < grid0.length && baseCol < 0; r++) {
    for (let c = 0; c < grid0[r]!.length; c++) {
      if (grid0[r]![c] === 'base') {
        baseCol = c
        baseRow = r
        break
      }
    }
  }
  // A/B：目标顺序。缺省 = 槽序（建目录口径）；nearest = 开局离玩家最近优先；hp = 残血优先。
  // `orderHuman`（诊断）：用人类臂在**同一快照/同一预算**下的击杀顺序 —— 分离「排序」与「执行」。
  if (args.orderHuman) {
    const replayPre = replays.get(meta.game)
    if (replayPre) {
      const wPre = worldFromScenario(sc)
      const inPre = new ReplayInput(replayPre.frames)
      inPre.seekTo(meta.startTick + 1)
      const simPre = new Simulation(wPre, inPre)
      simPre.input2 = inPre.input2 ?? null
      const pre = runArmHunt(wPre, simPre, budget, targetIds, () => inPre.advance())
      const order = pre.killOrder ?? []
      const rank = (t: Tank): number => {
        const i = order.indexOf(t.id)
        return i < 0 ? 1000 : i
      }
      goalTanks.sort((a, b) => rank(a) - rank(b))
    }
  }
  if (args.orderHp) goalTanks.sort((a, b) => a.hp - b.hp)
  if (args.orderBase && baseCol >= 0) {
    // 离基地最近的敌人先打（人类先清家门口的）。
    const bc = mapCell26ToVertex(world0.tileMap, baseCol, baseRow)
    goalTanks.sort(
      (a, b) => dist25(bc, cell25Of(a.x, a.y, a.w, a.h)) - dist25(bc, cell25Of(b.x, b.y, b.w, b.h)),
    )
  }
  if (args.orderNearest) {
    const pc0 = cell25Of(world0.player!.x, world0.player!.y, world0.player!.w, world0.player!.h)
    goalTanks.sort(
      (a, b) =>
        dist25(pc0, cell25Of(a.x, a.y, a.w, a.h)) - dist25(pc0, cell25Of(b.x, b.y, b.w, b.h)),
    )
  }
  const goals = goalTanks.map((t) => entityGoal(world0, t, GOAL_HUNT))
  // 槽序只是建目录的整理口径；控制器按数组顺序处理，A/B 排序时保持上面的顺序。
  if (!args.orderNearest && !args.orderHp && !args.orderBase && !args.orderHuman)
    goals.sort((a, b) => (a.slot ?? 9) - (b.slot ?? 9))

  // ---- exec 臂
  const wE = worldFromScenario(sc)
  const ctl = new GoalController(wE, {
    replanEvery: args.replanEvery,
    stallAbandonTicks: args.stallAbandon,
    dodge: args.dodge,
    shootMinScore: args.shootMin,
    leadMinProb: args.leadMin,
    crossWait: args.crossWait,
    turnFire: args.turnFire,
    turnFireRelease: args.turnFireRelease,
    threatAvoid: args.threatAvoid,
    threatLanePenalty: args.lanePenalty,
    threatLaneCells: args.laneCells,
    threatHold: args.threatHold,
    threatStep: args.threatStep || args.entryGate,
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
    threatStepWindow:
      args.gateWindow > 0 ? args.gateWindow : args.threatWindow > 0 ? args.threatWindow : undefined,
    fireRoute: args.fireRoute,
    coverRoute: args.coverRoute,
    coverRouteBonus: args.coverBonus > 0 ? args.coverBonus : undefined,
    slackCombat: args.slackCombat,
    breachFire: args.breachFire,
    huntLoose: args.huntLoose,
    baseFlatFace: args.baseFlatFace,
    stanceHold: args.stanceHold,
    stanceHoldRange: args.stanceHoldRange,
    // `kill`（单目标猎杀）：只许打指定目标——场上有别的车时「见到谁打谁」会拖慢/带偏。
    huntAnyTarget: args.huntAnyTarget && !isKill,
    threatStepHunt: args.threatStepHunt || args.entryGate || args.muzzleGate,
    muzzleGate: args.muzzleGate,
    muzzleGateTicks: args.muzzleTicks,
    huntRelaxMatch: args.relaxMatch,
    huntSafeStance: args.safeStance,
    turnFireHunt: args.turnFireHunt,
    huntEscort: args.escort,
    blockAim: args.blockAim,
    faceWaitBreak: args.faceWaitBreak,
    opfireHunt: args.opfireHunt,
    huntNearStance: args.nearStance,
    huntHoldAim: args.huntHoldAim,
    huntLocalCover: args.huntLocalCover,
    huntSoloTune: args.huntSoloTune,
    baseRescue: args.baseRescue,
    huntEvadeLowHp: args.lowHp,
    huntStanceEta: args.stanceEta,
    huntStancePath: args.stancePath,
    huntPixelAlign: args.pixelAlign,
    huntWait: args.huntWait,
    crossWaitMax: args.crossWaitMax,
    huntFaceWeight: args.huntFaceWeight,
    huntStanceMax: args.huntStanceMax,
    huntStanceDist: args.huntStanceDist,
    huntEvade: args.evade,
    huntEvadeClearance: args.evadeClearance > 0 ? args.evadeClearance : undefined,
    huntEvadeMinTicks: args.evadeMinTicks > 0 ? args.evadeMinTicks : undefined,
    // 与控制器缺省一致（2026-12-12 起缺省开）：`--no-evade-muzzle` 为配对旧臂。
    huntEvadeMuzzle: args.evadeMuzzleOff ? false : args.evadeMuzzle ? true : undefined,
    huntEvadeMuzzleReady: args.evadeMuzzleReady >= 0 ? args.evadeMuzzleReady : undefined,
    huntEvadeMuzzleCd: args.evadeMuzzleCd >= 0 ? args.evadeMuzzleCd : undefined,
    huntEvadeMuzzleMode: modeArg(args.evadeMuzzleMode),
    huntLaneGate: args.huntLaneGate,
    huntStanceLock: args.huntStanceLock,
    huntMultiCover: args.multiCoverOff ? false : args.multiCover ? true : undefined,
    huntMultiCoverW: args.multiCoverW > 0 ? args.multiCoverW : undefined,
    huntBaseAhead: args.baseAhead,
    huntBaseAheadLock: args.baseAheadLock,
    huntBaseAheadTicks: args.baseAheadTicks > 0 ? args.baseAheadTicks : undefined,
    huntBaseAheadCells: args.baseAheadCells > 0 ? args.baseAheadCells : undefined,
    huntStanceStick: args.stanceStick,
    huntFaceEta: args.faceEta,
    huntTurnGate: args.turnGate,
    huntNoLosStep: args.noLosStep,
    huntBaseFallback: args.baseFallback,
    huntBaseFallbackMaxGoals: args.fallbackGoals,
    huntBaseFallbackWideGoals: args.fallbackWide,
    huntBaseFallbackStrict: args.fallbackStrict,
    huntBaseFallbackRing: args.fallbackRing,
    huntBaseFallbackTrackedDist: args.fallbackTracked,
    huntSideSwitch: args.sideSwitch,
    huntIceCommit: args.iceCommit,
    huntDangerRing: args.dangerRing,
    huntDangerDist: args.dangerDist,
    huntWalkStance: args.walkStance,
    huntWalkCap: args.walkCap,
    huntIntercept: args.intercept,
    huntInterceptWait: args.interceptWait,
    huntFireWorth: args.fireWorth,
    muzzleAim: args.muzzleAim,
    aimBox: args.aimBox,
    baseThreatLock: args.baseLock,
    huntEvadeMuzzleToward: args.evadeMuzzleToward,
    huntEvadeMuzzleMinDist: args.evadeMuzzleMinDist > 0 ? args.evadeMuzzleMinDist : undefined,
    huntEvadeMuzzleCells: args.evadeMuzzleCells > 0 ? args.evadeMuzzleCells : undefined,
    huntEvadeMuzzleHold: args.evadeMuzzleHold > 0 ? args.evadeMuzzleHold : undefined,
  })
  ctl.setGoals(goals)
  const simE = new Simulation(wE, ctl)
  const c0 = { ...ctl.stats }
  const traceExec = args.trace ? [] : undefined
  const exec = runArmHunt(
    wE,
    simE,
    budget,
    targetIds,
    () => ctl.endFrame(),
    {
      dir: () => ctl.getMoveDirection(),
      refill: () => {
        // A/B「基地防御」：与基地同列的存活敌车提到目标队首（人类先清家门口的）。
        if (args.baseFirst && baseCol >= 0) {
          let threat: Tank | null = null
          for (const id of targetIds) {
            const t = wE.allTanks.find((x) => x.id === id)
            if (!t || !t.alive) continue
            const c = Math.floor((t.x + t.w / 2) / CELL)
            if (Math.abs(c - baseCol) <= 1) {
              threat = t
              break
            }
          }
          if (threat) {
            const key = entityGoal(wE, threat, GOAL_HUNT).matchKey ?? 0
            if ((goals[0]?.matchKey ?? 0) !== key) {
              const i = goals.findIndex((g) => (g.matchKey ?? 0) === key)
              if (i > 0) {
                const next = [goals[i]!, ...goals.slice(0, i), ...goals.slice(i + 1)]
                goals.length = 0
                goals.push(...next)
                ctl.setGoals(goals)
              }
            }
          }
        }
        // 还有目标活着但控制器没目标 ⇒ 重新注入（固定目标语义）。
        const aliveLeft = targetIds.some((id) => {
          const t = wE.allTanks.find((x) => x.id === id)
          return !!t && t.alive
        })
        if (!aliveLeft) return false
        // 两种注入口径（A/B）：
        //   · `hold`（旧口径）= `!activeGoal`（没有可执行格就重注入）—— HOLD 期间每拍 setGoals，
        //     会把 path/replanTimer/holdFireRun/turnFire 每拍清掉；
        //   · `consumed` = 目标全部弹完才重注入。
        const exhausted = ctl.activeIndex >= ctl.goalCount
        if (args.refillConsumed ? !exhausted : ctl.activeGoal) return false
        ctl.setGoals(goals)
        return true
      },
    },
    traceExec,
    args.traceEnemies,
  )

  // ---- human 臂（同一快照 + 人类输入续播）
  const wH = worldFromScenario(sc)
  const replay = replays.get(meta.game)
  let human = emptyHunt()
  const traceHuman = args.trace ? [] : undefined
  if (replay) {
    const input = new ReplayInput(replay.frames)
    input.seekTo(meta.startTick + 1)
    const simH = new Simulation(wH, input)
    simH.input2 = input.input2 ?? null
    human = runArmHunt(
      wH,
      simH,
      budget,
      targetIds,
      () => input.advance(),
      { dir: () => input.getMoveDirection() },
      traceHuman,
      args.traceEnemies,
    )
  }

  return {
    id: meta.id,
    tier,
    game: meta.game,
    stage: meta.stage,
    startTick: meta.startTick,
    humanBudget,
    budget,
    enemyIds,
    targetIds,
    extraTargets,
    exec,
    human,
    ctl: {
      invalid: ctl.stats.invalid - c0.invalid,
      unreachable: ctl.stats.unreachable - c0.unreachable,
      targetGone: ctl.stats.targetGone - c0.targetGone,
      carves: ctl.stats.carves - c0.carves,
      turnFires: ctl.stats.turnFires - c0.turnFires,
      stepHolds: ctl.stats.stepHolds - c0.stepHolds,
      laneSteps: ctl.stats.laneSteps - c0.laneSteps,
      laneWaits: ctl.stats.laneWaits - c0.laneWaits,
      coverSteps: ctl.stats.coverSteps - c0.coverSteps,
      blockedShots: ctl.stats.blockedShots - c0.blockedShots,
      readyTicks: ctl.stats.readyTicks - c0.readyTicks,
      firingTicks: ctl.stats.firingTicks - c0.firingTicks,
      huntLaneHolds: ctl.stats.huntLaneHolds - c0.huntLaneHolds,
      stanceLocks: ctl.stats.stanceLocks - c0.stanceLocks,
    },
    ...(traceExec && traceExec.length ? { traceExec } : {}),
    ...(traceHuman && traceHuman.length ? { traceHuman } : {}),
  }
}

// ------------------------------------------------------------------ worker / parent

function loadReplays(path: string): Map<number, Replay> {
  const raw = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
  const out = new Map<number, Replay>()
  for (let g = 0; g < raw.length; g++) {
    const parsed = parseReplayFile(raw[g]!)
    if ('error' in parsed) throw new Error(`replay ${g}: ${parsed.error}`)
    out.set(g, parsed.replay)
  }
  return out
}

interface DangerSet {
  version: number
  baseline?: { execBaseDead?: number; humanBaseDead?: number; execCleared?: number }
  execBaseDeadIds: string[]
}

let DANGER: DangerSet | null = null
function dangerSet(file: string): DangerSet {
  if (DANGER) return DANGER
  DANGER = JSON.parse(readFileSync(file, 'utf8')) as DangerSet
  return DANGER
}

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

function pickFiles(root: string, args: Args): string[] {
  const classes = args.classes ?? new Set(['hunt', 'hunt1'])
  let files = walkFiles(root).filter((p) =>
    classes.has(relative(root, p).split(/[\\/]/)[0] as string),
  )
  if (args.tiers) {
    files = files.filter((p) => args.tiers!.has(relative(root, p).split(/[\\/]/)[1] ?? '?'))
  }
  if (args.only) files = files.filter((p) => p.includes(args.only!))
  if (args.limit > 0) {
    const per = new Map<string, number>()
    files = files.filter((p) => {
      const seg = relative(root, p).split(/[\\/]/)
      const k = `${seg[0]}/${seg[1]}`
      const n = per.get(k) ?? 0
      if (n >= args.limit) return false
      per.set(k, n + 1)
      return true
    })
  }
  return files
}

async function workerMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const lines = (await Bun.stdin.text()).split(/\r?\n/).filter((l) => l.trim().length > 0)
  const replays = loadReplays(args.replays)
  for (const file of lines) {
    try {
      const r = runOne(file, args.catalog, args, replays)
      if (r) process.stdout.write(JSON.stringify(r) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({ id: file, error: err instanceof Error ? err.message : String(err) }) +
          '\n',
      )
    }
  }
}

function splitRoundRobin<T>(items: T[], n: number): T[][] {
  const out: T[][] = Array.from({ length: n }, () => [])
  for (let i = 0; i < items.length; i++) out[i % n]!.push(items[i]!)
  return out
}

// ------------------------------------------------------------------ report

function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [0, 0]
  const z = 1.96
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return [Math.max(0, (c - s) / d), Math.min(1, (c + s) / d)]
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = xs.slice().sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

function classifyFail(r: Row): string {
  const e = r.exec
  if (e.dead) return 'dead'
  if (e.stateEnd) return 'state_end'
  if (e.tankBlockedTicks >= Math.max(8, e.ticks * 0.3)) return 'tank_blocked'
  if (e.dirFlips >= 8) return 'oscillation'
  if (e.pathCells === 0) return 'frozen'
  return 'timeout_slow'
}

interface TierView {
  tier: string
  n: number
  execCleared: number
  humanCleared: number
  execWithin1x: number
  execWithin15x: number
  execMeanTicks: number | null
  humanMeanTicks: number | null
  ratioMedian: number | null
  execFired: number
  humanFired: number
  execAimed: number
  humanAimed: number
  execHitsPer1k: number
  humanHitsPer1k: number
  execAcc: number | null
  humanAcc: number | null
  execDamage: number
  humanDamage: number
  execContactsPer1k: number
  humanContactsPer1k: number
  execKills: number
  humanKills: number
  execDead: number
  humanDead: number
  /** 执行器 state_end 中「基地被拆」与「命数耗尽/其它」的拆分。 */
  execBaseDead: number
  execGameover: number
  execMaxDryMean: number | null
  fails: Record<string, number>
}

function per1k(x: number, alive: number): number {
  return alive > 0 ? (x * 1000) / alive : 0
}

function acc(hits: number, aimed: number): number | null {
  return aimed > 0 ? hits / aimed : null
}

function view(tier: string, rows: Row[]): TierView {
  const n = rows.length
  const sum = (f: (r: Row) => HuntMetrics, k: keyof HuntMetrics): number =>
    rows.reduce((a, r) => a + (f(r)[k] as number), 0)
  const aliveSum = (f: (r: Row) => HuntMetrics): number => sum(f, 'aliveTicks')
  const paired = rows.filter((r) => r.exec.cleared && r.human.cleared && r.human.ticks > 0)
  const ratios = paired.map((r) => r.exec.ticks / r.human.ticks)
  const fails: Record<string, number> = {}
  for (const r of rows) {
    if (r.exec.cleared) continue
    const f = classifyFail(r)
    fails[f] = (fails[f] ?? 0) + 1
  }
  const within = (mult: number): number =>
    rows.filter((r) => r.exec.cleared && r.exec.ticks <= r.humanBudget * mult).length
  return {
    tier,
    n,
    execCleared: rows.filter((r) => r.exec.cleared).length,
    humanCleared: rows.filter((r) => r.human.cleared).length,
    execWithin1x: within(1),
    execWithin15x: within(1.5),
    execMeanTicks: mean(rows.filter((r) => r.exec.cleared).map((r) => r.exec.ticks)),
    humanMeanTicks: mean(rows.filter((r) => r.human.cleared).map((r) => r.human.ticks)),
    ratioMedian: median(ratios),
    execFired: sum((r) => r.exec, 'fired'),
    humanFired: sum((r) => r.human, 'fired'),
    execAimed: sum((r) => r.exec, 'aimed'),
    humanAimed: sum((r) => r.human, 'aimed'),
    execHitsPer1k: per1k(
      sum((r) => r.exec, 'hitsLanded'),
      aliveSum((r) => r.exec),
    ),
    humanHitsPer1k: per1k(
      sum((r) => r.human, 'hitsLanded'),
      aliveSum((r) => r.human),
    ),
    execAcc: acc(
      sum((r) => r.exec, 'hitsLanded'),
      sum((r) => r.exec, 'aimed'),
    ),
    humanAcc: acc(
      sum((r) => r.human, 'hitsLanded'),
      sum((r) => r.human, 'aimed'),
    ),
    execDamage: sum((r) => r.exec, 'damageTaken'),
    humanDamage: sum((r) => r.human, 'damageTaken'),
    execContactsPer1k: per1k(
      sum((r) => r.exec, 'hitsTaken') + sum((r) => r.exec, 'damageEvents'),
      aliveSum((r) => r.exec),
    ),
    humanContactsPer1k: per1k(
      sum((r) => r.human, 'hitsTaken') + sum((r) => r.human, 'damageEvents'),
      aliveSum((r) => r.human),
    ),
    execKills: sum((r) => r.exec, 'kills'),
    humanKills: sum((r) => r.human, 'kills'),
    execDead: rows.filter((r) => r.exec.dead).length,
    humanDead: rows.filter((r) => r.human.dead).length,
    execBaseDead: rows.filter((r) => r.exec.stateEnd && r.exec.baseDead).length,
    execGameover: rows.filter((r) => r.exec.stateEnd && !r.exec.baseDead).length,
    execMaxDryMean: mean(rows.map((r) => r.exec.maxDryTicks)),
    fails,
  }
}

function fmt(x: number | null, d = 2): string {
  return x === null || !Number.isFinite(x) ? '—' : x.toFixed(d)
}

function pct(k: number, n: number): string {
  if (n === 0) return '—'
  const [lo, hi] = wilson(k, n)
  return `${((k / n) * 100).toFixed(1)}% [${(lo * 100).toFixed(0)}–${(hi * 100).toFixed(0)}]`
}

async function parentMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const files = pickFiles(args.catalog, args)
  if (files.length === 0) {
    console.log(`no hunt scenarios under ${args.catalog}`)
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
      '--replays',
      args.replays,
      ...(args.classes ? ['--class', [...args.classes].join(',')] : []),
      ...(args.strictTargets ? ['--strict-targets'] : []),
      '--budget-mult',
      String(args.budgetMult),
      '--max-budget',
      String(args.maxBudget),
      '--replan',
      String(args.replanEvery),
      '--shoot-min',
      String(args.shootMin),
      '--lead-min',
      String(args.leadMin),
      '--cross-wait',
      args.crossWait ? '1' : '0',
    ]
    if (!args.turnFire) cmd.push('--no-turn-fire')
    if (args.turnFireRelease) cmd.push('--turn-fire-release')
    if (!args.threatAvoid) cmd.push('--no-threat')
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
    if (!args.fireRoute) cmd.push('--no-fire-route')
    if (!args.slackCombat) cmd.push('--no-slack-combat')
    if (args.breachFire) cmd.push('--breach-fire')
    if (args.huntLoose) cmd.push('--hunt-loose')
    if (!args.huntAnyTarget) cmd.push('--no-hunt-any')
    if (args.threatStepHunt) cmd.push('--threat-step-hunt')
    if (!args.relaxMatch) cmd.push('--no-relax-match')
    if (args.safeStance) cmd.push('--safe-stance')
    if (args.turnFireHunt) cmd.push('--turn-fire-hunt')
    if (args.escort) cmd.push('--escort')
    if (args.blockAim) cmd.push('--block-aim')
    if (args.faceWaitBreak) cmd.push('--face-wait-break')
    if (args.opfireHunt) cmd.push('--opfire-hunt')
    if (!args.nearStance) cmd.push('--no-near-stance')
    if (args.huntHoldAim) cmd.push('--hunt-hold-aim')
    if (args.huntLocalCover) cmd.push('--local-cover')
    if (!args.huntSoloTune) cmd.push('--no-solo-tune')
    if (args.baseRescue) cmd.push('--base-rescue')
    if (args.lowHp) cmd.push('--evade-low-hp')
    if (args.stanceEta) cmd.push('--stance-eta')
    if (args.stancePath) cmd.push('--stance-path')
    if (!args.pixelAlign) cmd.push('--no-hunt-align')
    if (args.huntWait) cmd.push('--hunt-wait')
    if (args.crossWaitMax !== 12) cmd.push('--cross-wait-max', String(args.crossWaitMax))
    if (args.huntFaceWeight !== 100) cmd.push('--face-weight', String(args.huntFaceWeight))
    if (args.huntStanceMax > 0) cmd.push('--stance-max', String(args.huntStanceMax))
    if (args.huntStanceDist !== 1) cmd.push('--stance-dist', String(args.huntStanceDist))
    // ⚠ 2026-12-12 第三次踩到「父进程不转发 ⇒ 开关静默空转」：stance-hold/range 一直没转发。
    if (args.stanceHold > 0) cmd.push('--stance-hold', String(args.stanceHold))
    if (args.stanceHoldRange > 0) cmd.push('--stance-range', String(args.stanceHoldRange))
    if (!args.evade) cmd.push('--no-hunt-evade')
    if (args.evadeClearance > 0) cmd.push('--evade-clearance', String(args.evadeClearance))
    if (args.evadeMinTicks > 0) cmd.push('--evade-min-ticks', String(args.evadeMinTicks))
    if (args.evadeMuzzle) cmd.push('--evade-muzzle')
    if (args.evadeMuzzleToward) cmd.push('--evade-toward')
    if (args.evadeMuzzleMinDist > 0) cmd.push('--evade-min-dist', String(args.evadeMuzzleMinDist))
    if (args.evadeMuzzleCells > 0) cmd.push('--evade-cells', String(args.evadeMuzzleCells))
    if (args.evadeMuzzleHold > 0) cmd.push('--evade-hold', String(args.evadeMuzzleHold))
    if (args.evadeMuzzleReady >= 0) cmd.push('--evade-muzzle-ready', String(args.evadeMuzzleReady))
    if (args.evadeMuzzleCd >= 0) cmd.push('--evade-muzzle-cd', String(args.evadeMuzzleCd))
    if (args.evadeMuzzleMode !== '') cmd.push('--evade-muzzle-mode', args.evadeMuzzleMode)
    if (args.huntLaneGate) cmd.push('--hunt-lane-gate')
    if (args.huntStanceLock) cmd.push('--stance-lock')
    if (args.multiCover) cmd.push('--multi-cover')
    if (args.multiCoverOff) cmd.push('--no-multi-cover')
    if (args.multiCoverW > 0) cmd.push('--multi-cover-w', String(args.multiCoverW))
    if (args.baseAhead) cmd.push('--base-ahead')
    if (args.baseAheadLock) cmd.push('--base-ahead-lock')
    if (args.baseAheadTicks > 0) cmd.push('--base-ahead-ticks', String(args.baseAheadTicks))
    if (args.baseAheadCells > 0) cmd.push('--base-ahead-cells', String(args.baseAheadCells))
    if (args.stanceStick) cmd.push('--stance-stick')
    if (args.faceEta) cmd.push('--face-eta')
    if (args.turnGate) cmd.push('--turn-gate')
    if (args.noLosStep) cmd.push('--no-los-step')
    if (!args.baseFallback) cmd.push('--no-base-fallback')
    if (args.fallbackGoals !== 2) cmd.push('--fallback-goals', String(args.fallbackGoals))
    if (args.fallbackWide !== 2) cmd.push('--fallback-wide', String(args.fallbackWide))
    if (!args.fallbackStrict) cmd.push('--no-fallback-strict')
    if (args.fallbackRing !== 6) cmd.push('--fallback-ring', String(args.fallbackRing))
    if (args.fallbackTracked !== 14) cmd.push('--fallback-tracked', String(args.fallbackTracked))
    if (args.sideSwitch) cmd.push('--side-switch')
    if (!args.iceCommit) cmd.push('--no-ice-commit')
    if (args.dangerRing !== 2) cmd.push('--danger-ring', String(args.dangerRing))
    if (args.dangerDist !== 3) cmd.push('--danger-dist', String(args.dangerDist))
    if (args.walkStance) cmd.push('--walk-stance')
    if (args.walkCap !== 12) cmd.push('--walk-cap', String(args.walkCap))
    if (args.intercept) cmd.push('--intercept')
    if (args.interceptWait !== 40) cmd.push('--intercept-wait', String(args.interceptWait))
    if (args.refillConsumed) cmd.push('--refill-consumed')
    if (args.orderHuman) cmd.push('--order-human')
    if (args.fireWorth) cmd.push('--fire-worth')
    if (args.muzzleAim) cmd.push('--muzzle-aim')
    if (args.aimBox) cmd.push('--aim-box')
    if (args.baseLock) cmd.push('--base-lock')
    if (args.orderNearest) cmd.push('--order-nearest')
    if (args.orderHp) cmd.push('--order-hp')
    if (args.orderBase) cmd.push('--order-base')
    if (args.baseFirst) cmd.push('--base-first')
    if (args.dodge) cmd.push('--dodge')
    // 门控开关必须转发给 worker，否则父进程的 `--entry-gate/--muzzle-gate` 静默失效
    // （2026-12-12 在 x185 上发现：两臂逐字节相同）。
    if (args.entryGate) cmd.push('--entry-gate')
    if (args.muzzleGate) cmd.push('--muzzle-gate')
    if (args.gateWindow > 0) cmd.push('--gate-window', String(args.gateWindow))
    if (args.muzzleTicks !== 12) cmd.push('--muzzle-ticks', String(args.muzzleTicks))
    if (args.trace) cmd.push('--trace')
    if (args.traceEnemies) cmd.push('--trace-enemies')
    if (args.only) cmd.push('--only', args.only)
    const proc = Bun.spawn({
      cmd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      windowsHide: true,
    })
    proc.stdin.write(chunk.join('\n') + '\n')
    proc.stdin.end()
    return proc
  })
  const texts = await Promise.all(procs.map((p) => new Response(p.stdout).text()))
  const codes = await Promise.all(procs.map((p) => p.exited))
  const rows: Row[] = []
  const errors: string[] = []
  for (const text of texts) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        const o = JSON.parse(line) as Row & { error?: string }
        if (o.error) errors.push(`${o.id}: ${o.error}`)
        else rows.push(o)
      } catch {
        // 噪声行
      }
    }
  }
  const elapsed = (Date.now() - started) / 1000
  if (rows.length < files.length) {
    console.log(
      `warning: ${files.length - rows.length}/${files.length} scenarios missing (exit ${codes.join(',')})`,
    )
  }

  // ---- 自检：人类臂应逐场景复现人类预算（两类已知偏差：1500 截断 / 中途死亡）
  const humanOk = rows.filter((r) => r.human.cleared)
  const exact = rows.filter((r) => r.human.cleared && r.human.ticks === r.humanBudget)
  const capped = rows.filter(
    (r) => r.human.cleared && r.human.ticks > r.humanBudget && r.humanBudget >= 1500,
  )
  const diedMid = rows.filter((r) => r.human.cleared && r.human.hitsTaken > 0)
  const offBy = rows
    .filter(
      (r) =>
        r.human.cleared &&
        r.human.ticks !== r.humanBudget &&
        !(r.human.ticks > r.humanBudget && r.humanBudget >= 1500),
    )
    .map((r) => ({ id: r.id, got: r.human.ticks, want: r.humanBudget }))
  const noReplay = rows.filter((r) => !r.human.cleared && r.human.ticks === 0)
  const extraScenes = rows.filter((r) => r.extraTargets > 0).length

  const tiers = [...new Set(rows.map((r) => r.tier))].sort()
  const views = tiers.map((t) =>
    view(
      t,
      rows.filter((r) => r.tier === t),
    ),
  )
  const all = view('ALL', rows)

  mkdirSync(args.out, { recursive: true })
  writeFileSync(
    join(args.out, 'rows.ndjson'),
    rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8',
  )
  writeFileSync(
    join(args.out, 'report.json'),
    JSON.stringify(
      {
        catalog: args.catalog,
        files: files.length,
        rows: rows.length,
        workers,
        elapsedSec: elapsed,
        budgetMult: args.budgetMult,
        selfCheck: {
          humanCleared: humanOk.length,
          exactTicks: exact.length,
          cappedAt1500: capped.length,
          diedMidSegment: diedMid.length,
          extraTargetScenes: extraScenes,
          offBy: offBy.slice(0, 20),
          noReplay: noReplay.length,
        },
        tiers: views,
        all,
        errors,
      },
      null,
      2,
    ),
    'utf8',
  )

  const md: string[] = []
  md.push('# hunt 执行器 vs 人类 — 配对差距')
  md.push('')
  md.push(
    `目录 \`${args.catalog}\` · ${rows.length} 场景 / ${files.length} 文件 · ${workers} workers · ${elapsed.toFixed(1)}s · 执行器预算 = 人类 × ${args.budgetMult}（封顶 ${args.maxBudget}）`,
  )
  md.push('')
  md.push('## 自检：人类臂复现')
  md.push('')
  md.push(
    `- 人类臂清场 **${humanOk.length}/${rows.length}**；其中耗时与人类预算**逐拍相等** ${exact.length}/${humanOk.length}` +
      (offBy.length
        ? `（不等 ${offBy.length} 例：${offBy
            .slice(0, 5)
            .map((o) => `${o.id} got ${o.got} want ${o.want}`)
            .join(' · ')}）`
        : ''),
  )
  md.push(
    `- 已知偏差：\`MAX_BUDGET=1500\` 截断 ${capped.length} 例（真实耗时 > 1500，human 臂按真实耗时记）；人类中途致死 ${diedMid.length} 例。`,
  )
  md.push(
    `- 目标集修正：${extraScenes}/${rows.length} 场景快照里有「生成中（spawnTimer>0）」的敌车未被 \`enemyIds\` 收录，本工具两条臂统一按 **快照处全部敌车** 判清场（= 建目录的 \`alive.length===0\` 语义）。`,
  )
  if (noReplay.length) md.push(`- 无回放数据 ${noReplay.length} 例（human 臂未跑）。`)
  md.push('')
  md.push('## 主表（按档位）')
  md.push('')
  md.push(
    '| tier | n | 执行器清场 | 人类清场 | ≤1× | ≤1.5× | 拍 执/人 | 耗时比中位 | 命中/千拍 执 vs 人 | 瞄准命中率 执 vs 人 | 受击/千拍 执 vs 人 | damage 执 vs 人 | 击杀 执/人 | 死亡 执/人 | 失败 |',
  )
  md.push('|---|---:|---|---:|---:|---:|---:|---:|---|---|---|---:|---:|---:|---|')
  const rowLine = (v: TierView): string =>
    `| ${v.tier} | ${v.n} | ${pct(v.execCleared, v.n)} | ${pct(v.humanCleared, v.n)} | ${pct(
      v.execWithin1x,
      v.n,
    )} | ${pct(v.execWithin15x, v.n)} | ${fmt(v.execMeanTicks, 1)} / ${fmt(
      v.humanMeanTicks,
      1,
    )} | ${fmt(v.ratioMedian)} | ${fmt(v.execHitsPer1k)} vs ${fmt(
      v.humanHitsPer1k,
    )} | ${fmt(v.execAcc)} vs ${fmt(v.humanAcc)} | ${fmt(v.execContactsPer1k)} vs ${fmt(
      v.humanContactsPer1k,
    )} | ${v.execDamage.toFixed(0)} vs ${v.humanDamage.toFixed(0)} | ${
      v.execKills
    }/${v.humanKills} | ${v.execDead}/${v.humanDead} | ${
      Object.entries(v.fails)
        .map(([k, c]) => `${k} ${c}`)
        .join(' · ') || '—'
    } |`
  for (const v of views) md.push(rowLine(v))
  md.push(rowLine(all))
  md.push('')
  md.push(
    '> `命中/千拍` 只数玩家子弹的 `enemy_hit`；`瞄准命中率` = 命中 / 瞄准枪（射线先够到敌人的枪）。',
  )
  md.push(
    '> `受击/千拍` = （致死 `player_hit` + 非致死 `player_damage` 次数）/ 1k 存活拍；damage 为扣血合计。',
  )
  md.push('> `耗时比中位` 只统计两臂都完成的场景（同一快照同一目标集）；`>1` = 执行器比人类慢。')
  md.push('')
  md.push('## 失败归因（执行器）')
  md.push('')
  md.push(
    '| tier | n | 基地被拆 | 命数/其它 | 致死 | 振荡 | 卡住(坦克) | 超时 | 最长未开火拍(均值) |',
  )
  md.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const v of views) {
    md.push(
      `| ${v.tier} | ${v.n} | ${v.execBaseDead} | ${v.execGameover} | ${v.execDead} | ${
        v.fails['oscillation'] ?? 0
      } | ${v.fails['tank_blocked'] ?? 0} | ${v.fails['timeout_slow'] ?? 0} | ${fmt(
        v.execMaxDryMean,
        0,
      )} |`,
    )
  }
  md.push(
    `| ALL | ${all.n} | ${all.execBaseDead} | ${all.execGameover} | ${all.execDead} | ${
      all.fails['oscillation'] ?? 0
    } | ${all.fails['tank_blocked'] ?? 0} | ${all.fails['timeout_slow'] ?? 0} | ${fmt(
      all.execMaxDryMean,
      0,
    )} |`,
  )

  // ---- 差距排序：受击差 + 拍数比 + 命中差
  const ranked = rows
    .map((r) => ({
      r,
      dmgGap: r.exec.damageTaken - r.human.damageTaken,
      hitGap: r.exec.hitsLanded - r.human.hitsLanded,
      tickRatio: r.human.ticks > 0 ? r.exec.ticks / r.human.ticks : null,
    }))
    .sort((a, b) => b.dmgGap - a.dmgGap || b.hitGap - a.hitGap)
  md.push('')
  md.push('## 差距最大的片段（按受击差排序，前 25）')
  md.push('')
  md.push(
    '| 场景 | tier | game:start | 人类拍 | 执行器拍 | 拍比 | damage 执/人 | 命中 执/人 | 瞄准 执/人 | 击杀 执/人 | 归类 |',
  )
  md.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|')
  for (const { r, dmgGap, hitGap, tickRatio } of ranked.slice(0, 25)) {
    md.push(
      `| ${r.id} | ${r.tier} | ${r.game}:${r.startTick} | ${r.humanBudget} | ${r.exec.ticks} | ${fmt(
        tickRatio,
      )} | ${r.exec.damageTaken}/${r.human.damageTaken} (${dmgGap >= 0 ? '+' : ''}${dmgGap}) | ${
        r.exec.hitsLanded
      }/${r.human.hitsLanded} (${hitGap >= 0 ? '+' : ''}${hitGap}) | ${r.exec.aimed}/${r.human.aimed} | ${
        r.exec.kills
      }/${r.human.kills} | ${r.exec.cleared ? 'ok' : classifyFail(r)} |`,
    )
  }

  // ---- 翻转局（人类完成 vs 执行器完成）
  const flipped = rows.filter((r) => r.human.cleared !== r.exec.cleared)
  if (flipped.length) {
    md.push('')
    md.push('## 完成翻转局')
    md.push('')
    md.push('| 场景 | tier | 人类拍 | 执行器拍 | 执行器结局 | damage 执/人 |')
    md.push('|---|---|---:|---:|---|---:|')
    for (const r of flipped.slice(0, 30)) {
      md.push(
        `| ${r.id} | ${r.tier} | ${r.humanBudget} | ${r.exec.ticks} | ${
          r.exec.cleared ? 'cleared' : classifyFail(r)
        } | ${r.exec.damageTaken}/${r.human.damageTaken} |`,
      )
    }
  }

  md.push('')
  const text = md.join('\n')
  writeFileSync(join(args.out, 'report.md'), text, 'utf8')
  if (!args.quiet) console.log(text)
  if (errors.length) {
    console.log(`\n${errors.length} 个场景报错（前 5）：`)
    for (const e of errors.slice(0, 5)) console.log('  ' + e)
  }

  // ---- 危险段回归集（`--danger`）：棘轮 —— 跑完整目录，实际「基地被拆」必须是固定集合的子集。
  // 只跑固定段只能证明「这 9 段还会死」，抓不到「救 9 段、新死 7 段」的换批（实测 `--no-hunt-evade`），
  // 所以门禁必须覆盖完整目录。
  if (args.danger) {
    const d = dangerSet(args.dangerFile)
    const pinned = new Set(d.execBaseDeadIds)
    const got = rows.filter((r) => r.exec.baseDead).map((r) => r.id)
    const extra = got.filter((id) => !pinned.has(id))
    const humanDead = rows.filter((r) => r.human.baseDead).map((r) => r.id)
    const missing = [...pinned].filter((id) => !rows.some((r) => r.id === id))
    const short = (id: string): string => id.slice(5, 16)
    console.log('\n## 危险段回归（基地被拆）')
    console.log(
      `- 集合 ${d.execBaseDeadIds.length} 段（基线：执行器 ${d.baseline?.execBaseDead ?? '?'} 段、人类 ${d.baseline?.humanBaseDead ?? '?'} 段）`,
    )
    console.log(`- 本次执行器基地被拆 ${got.length} 段：${got.map(short).join(' · ') || '—'}`)
    console.log(
      `- 本次人类臂基地被拆 ${humanDead.length} 段：${humanDead.map(short).join(' · ') || '—'}`,
    )
    if (missing.length) {
      console.log(
        `✗ 集合里有 ${missing.length} 段没跑到（目录/回放缺失）：${missing.map(short).join(' · ')}`,
      )
      process.exitCode = 1
    }
    if (extra.length) {
      console.log(`✗ 新增基地被拆 ${extra.length} 段：${extra.map(short).join(' · ')}`)
      process.exitCode = 1
    } else {
      console.log('✓ 无新增基地被拆（棘轮通过）')
    }
  }
}

if (parseArgs(process.argv.slice(2)).worker) {
  await workerMain()
} else {
  await parentMain()
}
